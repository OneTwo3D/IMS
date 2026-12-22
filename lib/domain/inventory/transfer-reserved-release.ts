import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { releaseReservationsForRemovalInTx } from '@/lib/fulfillment/overallocation-rebalancer'
import { lockSalesOrder, lockStockLevels } from '@/lib/domain/sales/allocation-service'
import { provesNoRemoteWmsCall } from '@/lib/domain/wms/order-push-sweep'
import { findOrderWarehouseShadowRecords, warehouseCreateObligationUnrecorded } from '@/lib/connectors/wms/producer-seam'
import { toDecimal } from '@/lib/domain/math/decimal'
import { raiseWmsOperatorTask, stockMovedQuery } from '@/lib/domain/wms/operator-tasks'
import { sentToWarehouseLine } from '@/lib/domain/inventory/transfer-reserved-types'
import type { ConfirmedRelease, ReservedRelease, ReservedShortfall, ReservedStockPolicy, ReservedStockWarning } from '@/lib/domain/inventory/transfer-reserved-types'

// A warehouse transfer may take units that are reserved for sales orders, as long as they are on hand: the reservations are released (newest order
// first, pegged last) in the dispatch transaction, after the operator has confirmed exactly which orders lose how many units. The release itself is
// releaseReservationsForRemovalInTx (the same one a stock removal uses); this module adds the confirmation. Orders the warehouse system may already
// hold are released last, are named as such in the warning, and get an operator task that holds them (moved-stock-hold.ts) until a person has
// changed or cancelled the warehouse order. IMS changes nothing in the warehouse.

const EPSILON = 1e-6

export type TransferDemandLine = { productId: string; sku: string; qty: number }

export class TransferNeedsReservedConfirmation extends Error {
  constructor(readonly warning: ReservedStockWarning) {
    super(
      `${warning.shortfalls.map((s) => `Insufficient stock for ${s.sku}: ${toDecimal(s.onHand).sub(s.reserved).toString()} available, ${s.requested} requested`).join('; ')}. `
      + `The other units are on hand but reserved for order(s) ${[...new Set(warning.releases.map((r) => r.orderRef))].join(', ')}: confirm releasing those reservations to transfer them.`
      + [...new Set(warning.releases.filter((r) => r.sentToWarehouse).map((r) => r.orderRef))].map((ref) => ` ${sentToWarehouseLine(ref)}`).join(''), // wms-connector-boundary-ok: 2026-12-22: order references and fixed English only
    )
    this.name = 'TransferNeedsReservedConfirmation'
  }
}

export class TransferReservedBlockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TransferReservedBlockedError'
  }
}

function demandByProduct(lines: TransferDemandLine[]): Map<string, { qty: number; sku: string }> {
  const demand = new Map<string, { qty: number; sku: string }>()
  for (const line of lines) {
    const existing = demand.get(line.productId)
    demand.set(line.productId, { qty: toDecimal(existing?.qty ?? 0).add(line.qty).toNumber(), sku: existing?.sku ?? line.sku })
  }
  return demand
}

/** Products asking for more than is available but no more than is on hand: the only case a release can help. */
async function findShortfalls(tx: Prisma.TransactionClient, warehouseId: string, demand: Map<string, { qty: number; sku: string }>): Promise<ReservedShortfall[]> {
  const shortfalls: ReservedShortfall[] = []
  for (const [productId, { qty, sku }] of demand) {
    const level = await tx.stockLevel.findUnique({
      where: { productId_warehouseId: { productId, warehouseId } },
      select: { quantity: true, reservedQty: true },
    })
    if (!level) continue
    const onHand = Number(level.quantity)
    const reserved = Number(level.reservedQty)
    const unitsShort = toDecimal(qty).sub(toDecimal(level.quantity).sub(level.reservedQty)).toNumber()
    if (unitsShort > EPSILON && qty <= onHand + EPSILON) shortfalls.push({ productId, sku, requested: qty, onHand, reserved, unitsShort })
  }
  return shortfalls
}

type WarehouseHold = { ref: string; connector: string; externalOrderId: string | null; externalOrderNumber: string | null }

/**
 * Orders the warehouse system may already be picking from `warehouseId`: a push link that does not prove nothing was sent, or a warehouse order seen
 * by the status sweep (orders sent by the store's own bridge). A cancelled push link means the warehouse order was withdrawn; a mixed-warehouse push
 * for ANOTHER warehouse did not send this warehouse's units. For a warehouse a warehouse system serves, the same two shadow rules as the order
 * delete guard apply: while writes to it are held, "no push link" does not prove nothing was sent.
 */
async function loadWarehouseHeldOrders(tx: Prisma.TransactionClient, orderIds: string[], warehouseId: string): Promise<Map<string, WarehouseHold>> {
  const held = new Map<string, WarehouseHold>()
  const links = await tx.wmsOrderPushLink.findMany({
    where: { orderId: { in: orderIds } },
    select: { orderId: true, connector: true, state: true, externalOrderId: true, externalOrderNumber: true, dispatchedCallFloor: true, pushedAt: true, scopeMode: true, pushWarehouseId: true },
  })
  const settled = new Set<string>()
  for (const link of links) {
    if (link.state === 'CANCELLED' || (link.scopeMode === 'MIXED' && link.pushWarehouseId && link.pushWarehouseId !== warehouseId)) {
      settled.add(link.orderId)
    } else if (!provesNoRemoteWmsCall(link)) {
      held.set(link.orderId, { ref: link.externalOrderNumber ?? link.externalOrderId ?? `push ${link.state}`, connector: link.connector, externalOrderId: link.externalOrderId, externalOrderNumber: link.externalOrderNumber })
    }
  }
  const snapshots = await tx.wmsOrderStatusSnapshot.findMany({
    where: { orderId: { in: orderIds } },
    select: { orderId: true, connector: true, externalOrderId: true, externalOrderNumber: true, connectorLabel: true },
  })
  for (const snapshot of snapshots) {
    if (!snapshot.externalOrderId || settled.has(snapshot.orderId) || held.has(snapshot.orderId)) continue
    held.set(snapshot.orderId, { ref: `${snapshot.connectorLabel} ${snapshot.externalOrderNumber || snapshot.externalOrderId}`, connector: snapshot.connector, externalOrderId: snapshot.externalOrderId, externalOrderNumber: snapshot.externalOrderNumber || null })
  }
  const binding = await tx.externalWmsBinding.findFirst({ where: { warehouseId, active: true }, select: { connector: true } })
  if (binding) {
    const unlinked = (ref: string): WarehouseHold => ({ ref, connector: binding.connector, externalOrderId: null, externalOrderNumber: null })
    const linked = new Set(links.map((link) => link.orderId))
    for (const orderId of orderIds) {
      if (held.has(orderId) || linked.has(orderId)) continue
      if ((await findOrderWarehouseShadowRecords(tx, orderId)).length > 0) {
        held.set(orderId, unlinked('a held push that the store bridge may have sent'))
      } else if (await warehouseCreateObligationUnrecorded(tx as never, orderId)) {
        held.set(orderId, unlinked('a paid order whose warehouse writes are held, so the store bridge may have sent it'))
      }
    }
  }
  return held
}

/** Says which orders keep the units reserved, for the refusal. */
async function describeBlockers(
  tx: Prisma.TransactionClient,
  productId: string,
  warehouseId: string,
): Promise<string> {
  const allocations = await tx.orderAllocation.findMany({
    where: { productId, warehouseId, order: { status: { notIn: ['SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED'] } } },
    select: {
      orderId: true, lineId: true,
      order: { select: { orderNumber: true, externalOrderNumber: true, status: true, inventoryAllocatedDate: true, shipments: { select: { shipmentJournalDate: true } } } },
    },
  })
  const committed = new Set(
    (await tx.shipmentLine.findMany({
      where: { productId, shipment: { warehouseId, status: { not: 'PENDING' } } },
      select: { lineId: true },
    })).map((line) => line.lineId),
  )
  const reasons = new Map<string, string>()
  for (const allocation of allocations) {
    const { order } = allocation
    const ref = order.orderNumber ?? order.externalOrderNumber ?? allocation.orderId.slice(0, 8)
    const reason = committed.has(allocation.lineId) ? 'has a picked, packed or shipped shipment'
        : order.inventoryAllocatedDate && order.shipments.some((s) => s.shipmentJournalDate) ? 'already posted to the accounts'
          : order.status !== 'PROCESSING' && order.status !== 'ALLOCATED' ? `is ${order.status}`
            : null
    if (reason) reasons.set(ref, reason)
  }
  return reasons.size > 0
    ? [...reasons].map(([ref, reason]) => `order ${ref} (${reason})`).join(', ')
    : 'the remaining reservations are not on an order that can be released (for example a production order)'
}

function sameReleases(confirmed: ConfirmedRelease[], actual: ReservedRelease[]): boolean {
  const total = (rows: ConfirmedRelease[]) => {
    const sums = new Map<string, number>()
    for (const row of rows) {
      // An order that reached the warehouse since it was confirmed is a different thing to agree to.
      const key = `${row.orderId}|${row.productId}|${row.sentToWarehouse ? 'sent' : 'unsent'}`
      sums.set(key, (sums.get(key) ?? 0) + row.qty)
    }
    return sums
  }
  const a = total(confirmed)
  const b = total(actual.map((r) => ({ orderId: r.orderId, productId: r.productId, qty: r.qty, sentToWarehouse: Boolean(r.sentToWarehouse) })))
  return a.size === b.size && [...b].every(([key, qty]) => Math.abs((a.get(key) ?? Number.NaN) - qty) <= EPSILON)
}

/**
 * Releases just enough reservations for the transfer's lines to fit inside available stock, on the caller's transaction, BEFORE the caller takes the
 * stock-level lock (sales_orders are locked first, as everywhere). Does nothing when nothing is short, or when a line asks for more than is on hand
 * (the caller's own check refuses that). Throws TransferReservedBlockedError when the releasable orders cannot cover the shortfall, and
 * TransferNeedsReservedConfirmation when the releases differ from what `policy` confirmed: in both cases the caller's transaction must roll back.
 */
export async function releaseReservedForTransferInTx(
  tx: Prisma.TransactionClient,
  transfer: { id: string; reference: string; fromWarehouseId: string; lines: TransferDemandLine[] },
  policy: ReservedStockPolicy,
): Promise<ReservedRelease[]> {
  const warehouseId = transfer.fromWarehouseId
  const demand = demandByProduct(transfer.lines)
  const candidates = await findShortfalls(tx, warehouseId, demand)
  if (candidates.length === 0) return []

  const allocations = await tx.orderAllocation.findMany({
    where: { productId: { in: candidates.map((s) => s.productId) }, warehouseId, order: { status: { in: ['PROCESSING', 'ALLOCATED'] } } },
    select: { orderId: true },
  })
  const orderIds = [...new Set(allocations.map((a) => a.orderId))].sort()
  for (const orderId of orderIds) await lockSalesOrder(tx, orderId)
  await lockStockLevels(tx, [...demand.keys()], [warehouseId])

  // Re-read under the locks. The warehouse check is made under the order lock too: the push sweep claims an order under that lock before it sends it.
  const shortfalls = await findShortfalls(tx, warehouseId, demand)
  if (shortfalls.length === 0) return []
  const held = await loadWarehouseHeldOrders(tx, orderIds, warehouseId)
  // Orders the warehouse does not hold are released first; a held one only for what those cannot cover.
  const passes = [orderIds.filter((id) => !held.has(id)), orderIds.filter((id) => held.has(id))]

  const releases: ReservedRelease[] = []
  for (const shortfall of shortfalls) {
    const stillShort = async () => (await findShortfalls(tx, warehouseId, new Map([[shortfall.productId, demand.get(shortfall.productId)!]]))).length > 0
    for (const [pass, only] of passes.entries()) {
      if (only.length === 0 || (pass > 0 && !(await stillShort()))) continue
      const outcome = await releaseReservationsForRemovalInTx(
        tx,
        { productId: shortfall.productId, warehouseId },
        shortfall.requested,
        { source: 'transfer_dispatch', referenceId: transfer.id, referenceLabel: `transfer ${transfer.reference}` },
        only,
      )
      for (const r of outcome.releases) {
        const sent = held.get(r.orderId)?.ref
        releases.push({ orderId: r.orderId, orderRef: r.orderRef, productId: r.productId, sku: shortfall.sku, qty: r.qty, ...(sent ? { sentToWarehouse: sent } : {}) })
      }
    }
    if (await stillShort()) {
      throw new TransferReservedBlockedError(
        `Cannot transfer ${shortfall.requested} of ${shortfall.sku}: ${shortfall.unitsShort} unit(s) are reserved and cannot be released: `
        + await describeBlockers(tx, shortfall.productId, warehouseId),
      )
    }
  }

  if ('confirmed' in policy && !sameReleases(policy.confirmed, releases)) throw new TransferNeedsReservedConfirmation({ shortfalls, releases })
  await raiseStockMovedTasks(tx, transfer, releases, held)
  return releases
}

/** One task per released order the warehouse may hold; raising it again for the same transfer is a no-op. */
async function raiseStockMovedTasks(
  tx: Prisma.TransactionClient,
  transfer: { id: string; reference: string },
  releases: ReservedRelease[],
  held: ReadonlyMap<string, WarehouseHold>,
): Promise<void> {
  for (const orderId of new Set(releases.filter((r) => r.sentToWarehouse).map((r) => r.orderId))) {
    const hold = held.get(orderId)!
    const mine = releases.filter((r) => r.orderId === orderId)
    const imsOrder = mine[0]!.orderRef
    const wmsOrder = hold.externalOrderNumber || hold.externalOrderId
    await raiseWmsOperatorTask(tx, {
      connector: hold.connector,
      orderId,
      // No warehouse order id is known: the IMS order id stands in, as for other such tasks.
      externalOrderId: hold.externalOrderId ?? orderId,
      reason: 'STOCK_MOVED',
      queryText: stockMovedQuery(wmsOrder, imsOrder, mine.map((r) => ({ sku: r.sku, quantity: r.qty })), transfer.reference),
      payload: { orderNumber: imsOrder, externalOrderNumber: hold.externalOrderNumber },
      dedupeBasis: `transfer:${transfer.id}`,
    })
  }
}

const ROLLBACK = Symbol('transfer-reserved-preview')

/** What a dispatch would release right now, by doing it and rolling it back. Empty when nothing is reserved in the way; throws when it is blocked. */
export async function previewReservedRelease(
  fromWarehouseId: string,
  lines: TransferDemandLine[],
  txOptions: { maxWait: number; timeout: number },
): Promise<ReservedStockWarning | null> {
  let warning: ReservedStockWarning | null = null
  try {
    await db.$transaction(async (tx) => {
      try {
        await releaseReservedForTransferInTx(tx, { id: 'preview', reference: 'preview', fromWarehouseId, lines }, { confirmed: [] })
      } catch (error) {
        if (!(error instanceof TransferNeedsReservedConfirmation)) throw error
        warning = error.warning
      }
      throw ROLLBACK
    }, txOptions)
  } catch (error) {
    if (error !== ROLLBACK) throw error
  }
  return warning
}

export function warningMatches(confirmed: ConfirmedRelease[], warning: ReservedStockWarning): boolean {
  return sameReleases(confirmed, warning.releases)
}
