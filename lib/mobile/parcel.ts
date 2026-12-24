/**
 * The next parcel to the 3PL, packed and sent with the handheld scanner (app/api/mobile/v1/parcel).
 *
 * The parcel is an ordinary draft stock transfer from the Restock warehouse to the 3PL warehouse, marked `scannerParcel` and, while
 * open, carrying `parcelOpenKey` (unique, so two scanners cannot make two). Drafts made in the IMS pages carry neither and are
 * never picked up. Dispatch is the ordinary transfer dispatch; the goods-in notice goes through the generic ASN facade.
 *
 * LOCK ORDER is the transfer code's own: the transfer row, then the source stock levels.
 */
import { revalidatePath } from 'next/cache'
import { Prisma } from '@/app/generated/prisma/client'
import { createWmsTransferAsn } from '@/app/actions/wms-asn'
import { db } from '@/lib/db'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { resolveActiveWmsConnector } from '@/lib/connectors/wms/active-connector'
import { lockStockLevelRow } from '@/lib/cost-layers'
import { uniqueViolationTargetsField } from '@/lib/db/prisma-unique-violation'
import { parcelOpenKey } from '@/lib/domain/inventory/parcel-open-key'
import { toInventoryConstraintMessage } from '@/lib/domain/inventory/prisma-errors'
import { makeTransferReference } from '@/lib/domain/inventory/quick-move'
import { claimRequestId, RequestIdClaimedError } from '@/lib/domain/inventory/request-claim'
import { dispatchTransferInTx } from '@/lib/domain/inventory/transfer-execution'
import { transferAsnSendRefusal } from '@/lib/domain/wms/transfer-asn-send-refusal'
import { toDecimal } from '@/lib/domain/math/decimal'
import { releaseOverallocations } from '@/lib/fulfillment/overallocation-rebalancer'
import { requestIdConflict } from '@/lib/mobile/committed'
import { externalWmsWarehouseIds, type CountWarehouse, type ParcelNotice, type ParcelSent, type ParcelView } from '@/lib/mobile/dto'
import { refusedByAction } from '@/lib/mobile/refusal'
import { MobileApiError } from '@/lib/mobile/route'
import { isOperationalProductStatus } from '@/lib/products/lifecycle'
import { enqueueStockSync } from '@/lib/shopping'

const TX_OPTIONS = { maxWait: 5000, timeout: 20000 }
const MAX_ATTEMPTS = 5
const RECENT_SENT = 5
/** ASN rows the warehouse system has confirmed; a reservation that is pending or being sent is not one. */
const CONFIRMED_ASN_STATUSES = ['OPEN', 'PARTIALLY_BOOKED_IN', 'BOOKED_IN'] as const

const NOT_AVAILABLE = 'Sending parcels to the 3PL is not available on this IMS.'
const NOT_CONFIRMED = 'The notice has not been confirmed by the 3PL.'
const UNFINISHED = 'A notice for this parcel is being sent, or an earlier attempt did not finish. Try again later, or check the transfer in the IMS.'

const refused = (message: string) => new MobileApiError(422, 'refused', message)
const changed = () => new MobileApiError(409, 'changed', 'The parcel has changed since it was shown. Nothing was done. Look again.')
/** For a repeat of a save that WAS applied: `saved` tells the app so. */
const savedThenChanged = () => new MobileApiError(409, 'changed', 'Your change was saved, but the parcel has changed since. Look again.', { saved: true })

export type ParcelRoute = { from: CountWarehouse; to: CountWarehouse; connector: string }

/**
 * From Restock to the 3PL: null unless there is exactly one active Restock warehouse that no warehouse system runs, exactly one
 * connected 3PL warehouse of the active connector, and this installation would send a notice to it.
 */
export async function findParcelRoute(): Promise<ParcelRoute | null> {
  const external = await externalWmsWarehouseIds()
  const [restock, bindings, resolution] = await Promise.all([
    db.warehouse.findMany({ where: { active: true, type: 'RESTOCK', id: { notIn: external } }, select: { id: true, code: true, name: true }, take: 2 }),
    db.externalWmsBinding.findMany({
      where: { active: true, connection: { active: true }, warehouse: { active: true } },
      select: { connector: true, warehouse: { select: { id: true, code: true, name: true } } },
      take: 2,
    }),
    resolveActiveWmsConnector(),
  ])
  if (restock.length !== 1 || bindings.length !== 1) return null
  const [{ connector, warehouse }] = bindings
  if (resolution.kind !== 'one' || resolution.id !== connector) return null
  if (await transferAsnSendRefusal(connector)) return null
  return { from: restock[0], to: warehouse, connector }
}

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

const PRODUCT_SELECT = { id: true, sku: true, name: true, barcode: true, imageUrl: true } as const

/** Quantities of a transfer's lines per product (an edit in the IMS pages may split one product over two lines). */
function byProduct(lines: ReadonlyArray<{ productId: string; qty: Prisma.Decimal | number | string }>): Map<string, Prisma.Decimal> {
  const totals = new Map<string, Prisma.Decimal>()
  for (const line of lines) totals.set(line.productId, (totals.get(line.productId) ?? new Prisma.Decimal(0)).plus(line.qty))
  return totals
}

const bySku = <T extends { sku: string }>(a: T, b: T) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0)

async function confirmedNoticeIds(transferIds: string[]): Promise<Set<string>> {
  const rows = await db.wmsAsnMap.findMany({
    where: { sourceType: 'STOCK_TRANSFER', sourceId: { in: transferIds }, status: { in: [...CONFIRMED_ASN_STATUSES] } },
    select: { sourceId: true },
  })
  return new Set(rows.map((row) => row.sourceId))
}

/** The last dispatched parcels, and every older one still on its way whose notice is missing. Newest first. */
async function loadSent(): Promise<ParcelSent[]> {
  const select = {
    id: true, reference: true, status: true, dispatchedAt: true, parcelNoticeError: true, lines: { select: { qty: true } },
  } as const
  // A transfer booked "no goods-in notice" never has one: the goods are at the 3PL already, so it is no parcel on its way.
  const where = { scannerParcel: true, skipWmsGoodsIn: false, dispatchedAt: { not: null } }
  const [recent, inTransit] = await Promise.all([
    db.stockTransfer.findMany({ where: { ...where, status: { in: ['IN_TRANSIT', 'RECEIVED'] } }, select, orderBy: [{ dispatchedAt: 'desc' }, { id: 'desc' }], take: RECENT_SENT }),
    db.stockTransfer.findMany({ where: { ...where, status: 'IN_TRANSIT' }, select }),
  ])
  const rows = [...new Map([...recent, ...inTransit].map((row) => [row.id, row])).values()]
  const confirmed = await confirmedNoticeIds(rows.map((row) => row.id))
  const recentIds = new Set(recent.map((row) => row.id))
  return rows
    .filter((row) => recentIds.has(row.id) || !confirmed.has(row.id))
    .sort((a, b) => b.dispatchedAt!.getTime() - a.dispatchedAt!.getTime() || (a.id < b.id ? 1 : -1))
    .map((row) => ({
      id: row.id,
      reference: row.reference,
      dispatchedAt: row.dispatchedAt!.toISOString(),
      units: row.lines.reduce((sum, line) => sum.plus(line.qty), new Prisma.Decimal(0)).toString(),
      notice: confirmed.has(row.id) ? 'SENT' : 'MISSING',
      message: confirmed.has(row.id)
        ? null
        : row.parcelNoticeError ?? (row.status === 'RECEIVED' ? 'Received in the IMS without a confirmed notice.' : NOT_CONFIRMED),
    }))
}

export async function loadParcel(): Promise<ParcelView> {
  const [route, sent] = await Promise.all([findParcelRoute(), loadSent()])
  if (!route) return { parcel: null, stock: [], sent }
  const draft = await db.stockTransfer.findFirst({
    where: { parcelOpenKey: parcelOpenKey(route.from.id, route.to.id), status: 'DRAFT', fromWarehouseId: route.from.id, toWarehouseId: route.to.id },
    select: { id: true, reference: true, lines: { select: { productId: true, sku: true, productName: true, qty: true } } },
  })
  const packed = byProduct(draft?.lines ?? [])
  const [levels, products] = await Promise.all([
    db.stockLevel.findMany({ where: { warehouseId: route.from.id, quantity: { gt: 0 } }, select: { productId: true, quantity: true, reservedQty: true } }),
    db.product.findMany({
      where: { OR: [{ stockLevels: { some: { warehouseId: route.from.id, quantity: { gt: 0 } } } }, { id: { in: [...packed.keys()] } }] },
      select: PRODUCT_SELECT,
    }),
  ])
  const productById = new Map(products.map((p) => [p.id, p]))
  const lines = [...packed].map(([productId, qty]) => {
    const product = productById.get(productId)
    const line = draft!.lines.find((l) => l.productId === productId)!
    return {
      productId,
      sku: product?.sku ?? line.sku,
      name: product?.name ?? line.productName,
      barcode: product?.barcode ?? null,
      imageUrl: product?.imageUrl ?? null,
      qty: qty.toString(),
    }
  }).sort(bySku)
  const stock = levels.flatMap((level) => {
    const product = productById.get(level.productId)
    const inParcel = packed.get(level.productId) ?? new Prisma.Decimal(0)
    if (!product || !level.quantity.greaterThan(inParcel)) return []
    const free = level.quantity.minus(level.reservedQty).minus(inParcel)
    return [{
      productId: product.id,
      sku: product.sku,
      name: product.name,
      barcode: product.barcode,
      imageUrl: product.imageUrl,
      qty: level.quantity.toString(),
      available: Prisma.Decimal.max(free, 0).toString(),
    }]
  }).sort(bySku)
  return { parcel: draft && lines.length > 0 ? { id: draft.id, reference: draft.reference, lines } : null, stock, sent }
}

// ---------------------------------------------------------------------------
// Packing
// ---------------------------------------------------------------------------

export type ParcelLineInput = { requestId: string; productId: string; qty: number; expectedQty: number }

const lineQty = (qty: number) => new Prisma.Decimal(qty).toDecimalPlaces(4)

type ParcelReadClient = Pick<typeof db, 'parcelLineSave' | 'stockTransferLine'>

/**
 * Whether this requestId has already saved a line. It never writes: true when that parcel still holds the saved figure (also after
 * it was sent or cancelled), 409 `changed` with `saved` when it no longer does, 409 `conflict` when the id saved something else,
 * and false when the id has saved nothing. A repeat is so never applied a second time.
 */
export async function isParcelLineSaved(input: ParcelLineInput, client: ParcelReadClient = db): Promise<boolean> {
  const save = await client.parcelLineSave.findUnique({ where: { requestId: input.requestId } })
  if (!save) return false
  if (save.productId !== input.productId || !save.qty.equals(lineQty(input.qty)) || !save.expectedQty.equals(lineQty(input.expectedQty))) {
    throw requestIdConflict()
  }
  const lines = await client.stockTransferLine.findMany({
    where: { transferId: save.transferId, productId: save.productId },
    select: { productId: true, qty: true },
  })
  if (!(byProduct(lines).get(save.productId) ?? new Prisma.Decimal(0)).equals(save.qty)) throw savedThenChanged()
  return true
}

/**
 * Sets the new total of one product in the parcel, in this order: this requestId saved it already: nothing is written; the figure
 * is not the one the operator was shown: 409 `changed`, also when it happens to be the new figure; otherwise it is set. The first
 * line makes the draft. Every save on a parcel is remembered by its requestId, in the same transaction.
 */
export async function setParcelLine(input: ParcelLineInput, userId: string): Promise<void> {
  const route = await findParcelRoute()
  if (!route) throw refused(NOT_AVAILABLE)
  for (let attempt = 1; ; attempt++) {
    try {
      await db.$transaction(async (tx) => {
        try {
          await claimRequestId(tx, input.requestId, 'parcel_line')
        } catch (error) {
          throw error instanceof RequestIdClaimedError ? requestIdConflict() : error
        }
        // Another copy of this request may have saved it while this one waited.
        if (await isParcelLineSaved(input, tx)) return
        await setParcelLineInTx(tx, route, input, userId)
      }, TX_OPTIONS)
      return
    } catch (error) {
      // Another scanner made the draft in the meantime (or the generated reference was taken): look again.
      if (attempt < MAX_ATTEMPTS && uniqueViolationTargetsField(error, ['parcelOpenKey', 'reference'])) continue
      throw error
    }
  }
}

async function setParcelLineInTx(
  tx: Prisma.TransactionClient,
  route: ParcelRoute,
  input: ParcelLineInput,
  userId: string,
): Promise<void> {
  const key = parcelOpenKey(route.from.id, route.to.id)
  const qty = lineQty(input.qty)
  // A dispatch or cancel clears the key, so a row locked after waiting for one of those is not returned.
  const [open] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM stock_transfers WHERE "parcelOpenKey" = ${key} FOR UPDATE`
  let draft = open
    ? await tx.stockTransfer.findUniqueOrThrow({
      where: { id: open.id },
      select: { id: true, reference: true, status: true, fromWarehouseId: true, toWarehouseId: true, lines: { select: { id: true, productId: true, qty: true } } },
    })
    : null
  // A key left on something that is no longer this pair's draft would block every new parcel.
  if (draft && (draft.status !== 'DRAFT' || draft.fromWarehouseId !== route.from.id || draft.toWarehouseId !== route.to.id)) {
    await tx.stockTransfer.update({ where: { id: draft.id }, data: { parcelOpenKey: null } })
    draft = null
  }

  const own = draft?.lines.filter((line) => line.productId === input.productId) ?? []
  const current = byProduct(own).get(input.productId) ?? new Prisma.Decimal(0)
  const product = await tx.product.findUnique({
    where: { id: input.productId },
    select: { sku: true, name: true, lifecycleStatus: true, wmsProductLinks: { where: { connector: route.connector }, select: { id: true }, take: 1 } },
  })
  if (!product) throw new MobileApiError(404, 'not_found', 'Product not found.')

  if (!current.equals(lineQty(input.expectedQty))) throw changed()
  const remember = (transferId: string) => tx.parcelLineSave.create({
    data: { requestId: input.requestId, transferId, productId: input.productId, qty, expectedQty: lineQty(input.expectedQty) },
  })
  if (current.equals(qty)) {
    if (draft) await remember(draft.id)
    return
  }

  // Taking units out is always allowed; putting more in needs a product the 3PL knows and stock that is free.
  if (qty.greaterThan(current)) {
    if (!isOperationalProductStatus(product.lifecycleStatus)) throw refused(`${product.sku} is archived and cannot be transferred.`)
    if (product.wmsProductLinks.length === 0) throw refused(`The 3PL does not know ${product.sku} yet (it is not linked to a 3PL product).`)
    const level = await lockStockLevelRow(tx, input.productId, route.from.id)
    const free = toDecimal(level.quantity).minus(toDecimal(level.reservedQty))
    if (qty.greaterThan(free)) throw refused(`${route.from.code} has only ${Prisma.Decimal.max(free, 0).toString()} × ${product.sku} free.`)
  }

  if (!draft) {
    const created = await tx.stockTransfer.create({
      data: {
        reference: makeTransferReference(),
        fromWarehouseId: route.from.id,
        toWarehouseId: route.to.id,
        scannerParcel: true,
        parcelOpenKey: key,
        lines: { create: [{ productId: input.productId, sku: product.sku, productName: product.name, qty }] },
      },
      select: { id: true, reference: true },
    })
    await remember(created.id)
    await logActivityInTransaction(tx, {
      userId, entityType: 'STOCK_TRANSFER', entityId: created.id, action: 'created', tag: 'stock',
      description: `Started parcel ${created.reference} from ${route.from.name} to ${route.to.name} on the scanner`,
    })
  } else {
    const [first, ...others] = own
    if (qty.isZero()) {
      await tx.stockTransferLine.deleteMany({ where: { id: { in: own.map((line) => line.id) } } })
    } else if (first) {
      await tx.stockTransferLine.update({ where: { id: first.id }, data: { qty } })
      if (others.length > 0) await tx.stockTransferLine.deleteMany({ where: { id: { in: others.map((line) => line.id) } } })
    } else {
      await tx.stockTransferLine.create({ data: { transferId: draft.id, productId: input.productId, sku: product.sku, productName: product.name, qty } })
    }
    await tx.stockTransfer.update({ where: { id: draft.id }, data: { updatedAt: new Date() } })
    await remember(draft.id)
  }
  await logActivityInTransaction(tx, {
    userId, entityType: 'PRODUCT', entityId: input.productId, action: 'parcel_line_set', tag: 'stock',
    description: `Set ${product.sku} in the parcel to ${qty.toString()} (was ${current.toString()})`,
    metadata: { qty: qty.toString(), was: current.toString(), fromWarehouseId: route.from.id, toWarehouseId: route.to.id },
  })
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export type ParcelDispatchInput = {
  requestId: string
  parcelId: string
  lines: { productId: string; qty: number }[]
  carrier: string | null
  trackingNumber: string | null
}

export type ParcelDispatchAnswer = { requestId: string; reference: string; notice: ParcelNotice; message: string | null }

const DISPATCHED_SELECT = {
  id: true,
  reference: true,
  courier: true,
  trackingNumber: true,
  fromWarehouseId: true,
  parcelNoticeError: true,
  lines: { select: { productId: true, qty: true } },
} as const
type Dispatched = Prisma.StockTransferGetPayload<{ select: typeof DISPATCHED_SELECT }>

function sameContent(lines: ReadonlyArray<{ productId: string; qty: Prisma.Decimal }>, shown: ParcelDispatchInput['lines']): boolean {
  const have = byProduct(lines)
  const want = byProduct(shown.map((line) => ({ productId: line.productId, qty: lineQty(line.qty) })))
  return have.size === want.size && [...have].every(([productId, qty]) => want.get(productId)?.equals(qty) === true)
}

/** The transfer this request id already dispatched; 409 when it dispatched other content; null when it dispatched nothing. */
async function findDispatched(
  input: ParcelDispatchInput,
  client: Pick<typeof db, 'stockTransfer'> = db,
): Promise<Dispatched | null> {
  const transfer = await client.stockTransfer.findUnique({ where: { parcelDispatchRequestId: input.requestId }, select: DISPATCHED_SELECT })
  if (!transfer) return null
  if (transfer.id !== input.parcelId || !sameContent(transfer.lines, input.lines)
    || transfer.courier !== input.carrier || transfer.trackingNumber !== input.trackingNumber) {
    throw requestIdConflict()
  }
  return transfer
}

export async function noticeState(transferId: string): Promise<{ notice: ParcelNotice; message: string | null }> {
  if ((await confirmedNoticeIds([transferId])).has(transferId)) return { notice: 'SENT', message: null }
  const row = await db.stockTransfer.findUnique({ where: { id: transferId }, select: { parcelNoticeError: true } })
  return { notice: 'MISSING', message: row?.parcelNoticeError ?? NOT_CONFIRMED }
}

/** What follows any dispatch: orders that can no longer be covered from Restock, and the stores' stock. A repeat runs it again. */
async function dispatchFollowUps(transfer: Dispatched): Promise<void> {
  const productIds = [...new Set(transfer.lines.map((line) => line.productId))]
  try {
    await releaseOverallocations(
      productIds.map((productId) => ({ productId, warehouseId: transfer.fromWarehouseId })),
      { source: 'transfer_dispatch', referenceId: transfer.id, referenceLabel: `transfer dispatch ${transfer.reference}` },
    )
  } catch (error) {
    console.error(error)
  }
  try {
    await enqueueStockSync(productIds, 'IMS_CHANGE')
  } catch (error) {
    console.error(error)
  }
}

/** The answer to a repeat of a dispatch: the present state of its notice. It never starts one. */
export async function findDispatchAnswer(input: ParcelDispatchInput, writesAllowed: boolean): Promise<ParcelDispatchAnswer | null> {
  const transfer = await findDispatched(input)
  if (!transfer) return null
  if (writesAllowed) await dispatchFollowUps(transfer)
  return { requestId: input.requestId, reference: transfer.reference, ...await noticeState(transfer.id) }
}

export async function dispatchParcel(input: ParcelDispatchInput, userId: string): Promise<ParcelDispatchAnswer> {
  const route = await findParcelRoute()
  if (!route) throw refused(NOT_AVAILABLE)
  const { transfer, replayed } = await db.$transaction(async (tx) => {
    try {
      await claimRequestId(tx, input.requestId, 'parcel')
    } catch (error) {
      throw error instanceof RequestIdClaimedError ? requestIdConflict() : error
    }
    const earlier = await findDispatched(input, tx)
    if (earlier) return { transfer: earlier, replayed: true }
    return { transfer: await dispatchParcelInTx(tx, route, input, userId), replayed: false }
  }, TX_OPTIONS)

  // Another copy of this request dispatched it while this one waited: that copy sends the notice.
  if (replayed) return { requestId: input.requestId, reference: transfer.reference, ...await noticeState(transfer.id) }

  revalidatePath('/stock-control/transfers')
  revalidatePath('/inventory')
  await dispatchFollowUps(transfer)
  return { requestId: input.requestId, reference: transfer.reference, ...await sendNotice(transfer.id) }
}

async function dispatchParcelInTx(
  tx: Prisma.TransactionClient,
  route: ParcelRoute,
  input: ParcelDispatchInput,
  userId: string,
): Promise<Dispatched> {
  // The transfer row first, as every dispatch and edit takes it: what is read below cannot change until commit.
  await tx.$queryRaw`SELECT id FROM stock_transfers WHERE id = ${input.parcelId} FOR UPDATE`
  const transfer = await tx.stockTransfer.findUnique({
    where: { id: input.parcelId },
    select: {
      status: true, parcelOpenKey: true, fromWarehouseId: true, toWarehouseId: true, skipWmsGoodsIn: true,
      lines: { select: { productId: true, sku: true, qty: true } },
    },
  })
  if (!transfer) throw new MobileApiError(404, 'not_found', 'Parcel not found.')
  if (transfer.status !== 'DRAFT' || transfer.parcelOpenKey !== parcelOpenKey(route.from.id, route.to.id)
    || transfer.fromWarehouseId !== route.from.id || transfer.toWarehouseId !== route.to.id
    || !sameContent(transfer.lines, input.lines)) {
    throw changed()
  }
  const totals = byProduct(transfer.lines)
  if (totals.size === 0) throw refused('The parcel is empty.')
  if (transfer.skipWmsGoodsIn) throw refused('This transfer is set to "Book only, no goods-in notice" in the IMS. Untick that there, or dispatch it in the IMS.')

  const products = await tx.product.findMany({
    where: { id: { in: [...totals.keys()] } },
    select: { id: true, sku: true, wmsProductLinks: { where: { connector: route.connector }, select: { id: true }, take: 1 } },
  })
  const productById = new Map(products.map((p) => [p.id, p]))
  const skuOf = (productId: string) => productById.get(productId)?.sku ?? transfer.lines.find((l) => l.productId === productId)!.sku
  for (const [productId, qty] of totals) {
    if (!qty.isInteger()) throw refused(`The 3PL takes whole units only: the parcel has ${qty.toString()} × ${skuOf(productId)}.`)
    if (!productById.get(productId)?.wmsProductLinks.length) throw refused(`The 3PL does not know ${skuOf(productId)} yet (it is not linked to a 3PL product).`)
  }

  // The same rows in the same order as dispatchTransferInTx takes them, so these figures hold until commit.
  await tx.$queryRaw`SELECT "productId", "warehouseId" FROM stock_levels WHERE "productId" = ANY(${[...totals.keys()]}::text[]) AND "warehouseId" = ${route.from.id} ORDER BY "productId", "warehouseId" FOR UPDATE`
  const levels = await tx.stockLevel.findMany({
    where: { warehouseId: route.from.id, productId: { in: [...totals.keys()] } },
    select: { productId: true, quantity: true, reservedQty: true },
  })
  for (const [productId, qty] of totals) {
    const level = levels.find((l) => l.productId === productId)
    const onHand = toDecimal(level?.quantity ?? 0)
    if (qty.greaterThan(onHand)) throw refused(`${route.from.code} no longer has ${qty.toString()} × ${skuOf(productId)} (it has ${onHand.toString()}).`)
    if (qty.greaterThan(onHand.minus(toDecimal(level?.reservedQty ?? 0)))) {
      throw refused(`Some of the ${skuOf(productId)} in ${route.from.code} is reserved for an order. Release it in the IMS first.`)
    }
  }

  try {
    await dispatchTransferInTx(tx, input.parcelId)
  } catch (error) {
    // A database failure stays a 500; a rule of the dispatch is a refusal with its own text. Either way nothing is kept.
    if (error instanceof Error && error.name.startsWith('Prisma')) throw error
    throw refusedByAction(toInventoryConstraintMessage(error, 'Failed to dispatch transfer.'))
  }
  const dispatched = await tx.stockTransfer.update({
    where: { id: input.parcelId },
    data: { parcelDispatchRequestId: input.requestId, courier: input.carrier, trackingNumber: input.trackingNumber },
    select: { ...DISPATCHED_SELECT, fromWarehouse: { select: { name: true } }, toWarehouse: { select: { name: true } } },
  })
  await logActivityInTransaction(tx, {
    userId, entityType: 'STOCK_TRANSFER', entityId: input.parcelId, action: 'dispatched', tag: 'stock',
    description: `Dispatched parcel ${dispatched.reference} from ${dispatched.fromWarehouse.name} to ${dispatched.toWarehouse.name} on the scanner`,
    metadata: { courier: input.carrier, trackingNumber: input.trackingNumber },
  })
  await logActivityInTransaction(tx, {
    userId, entityType: 'STOCK_ADJUSTMENT', entityId: input.parcelId, action: 'transfer_out', tag: 'stock',
    description: `Transfer ${dispatched.reference}: dispatched ${dispatched.lines.length} items from ${dispatched.fromWarehouse.name}`,
  })
  return dispatched
}

// ---------------------------------------------------------------------------
// The goods-in notice
// ---------------------------------------------------------------------------

/** Connector text is shown to the operator; the text of a technical failure is not. */
function operatorText(message: string | undefined): string {
  const answer = refusedByAction(message)
  return answer instanceof MobileApiError ? answer.message.slice(0, 500) : NOT_CONFIRMED
}

/**
 * Asks the warehouse connector for the parcel's notice, unless it is confirmed already or this installation must not send. It never
 * fails: the stock has left whatever happens here. The connector itself guards against a second notice (it claims the attempt and
 * looks for an earlier one at the warehouse before creating). SENT means IMS holds the confirmed notice, never that a call returned.
 */
export async function sendNotice(transferId: string): Promise<{ notice: ParcelNotice; message: string | null }> {
  let message = NOT_CONFIRMED
  try {
    if ((await confirmedNoticeIds([transferId])).has(transferId)) return { notice: 'SENT', message: null }
    const held = await transferAsnSendRefusal()
    if (held) {
      message = held
    } else {
      const transfer = await db.stockTransfer.findUniqueOrThrow({ where: { id: transferId }, select: { courier: true } })
      const result = await createWmsTransferAsn(transferId, { packagingType: 'PARCEL', packageCount: 1, carrier: transfer.courier, autoCallback: true })
      message = result.success ? UNFINISHED : operatorText(result.error)
    }
  } catch (error) {
    console.error('[mobile-api] parcel notice failed', error instanceof Error ? error.name : typeof error)
    message = operatorText(error instanceof Error ? error.message : undefined)
  }
  try {
    if ((await confirmedNoticeIds([transferId])).has(transferId)) return { notice: 'SENT', message: null }
    await db.stockTransfer.updateMany({ where: { id: transferId }, data: { parcelNoticeError: message } })
  } catch (error) {
    console.error(error)
    await logActivity({
      entityType: 'STOCK_TRANSFER', entityId: transferId, action: 'parcel_notice_state_unknown', tag: 'sync', level: 'WARNING',
      description: 'The state of the parcel notice could not be read or saved; check the transfer in the IMS',
    })
  }
  return { notice: 'MISSING', message }
}

export async function findScannerParcel(id: string): Promise<{ id: string; status: string } | null> {
  return db.stockTransfer.findFirst({ where: { id, scannerParcel: true }, select: { id: true, status: true } })
}
