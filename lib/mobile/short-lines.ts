import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { logActivityInTransaction } from '@/lib/activity-log'
import { claimRequestId, RequestIdClaimedError } from '@/lib/domain/inventory/request-claim'
import { readStockReceiptAccountsTx } from '@/lib/accounting'
import { chartOrThrow, tryReadLandedCostChartBeforeTx } from '@/lib/domain/purchasing/landed-cost-service'
import { closePoLineShort, closingDraftedCredit } from '@/lib/domain/purchasing/po-line-short-closing'
import { PoShortClosingRefusal } from '@/lib/domain/purchasing/po-short-closing-refusal'
import { PoShortJournalRefused } from '@/lib/domain/purchasing/po-short-write-off-journal'
import { readPoShortWriteOffReason } from '@/lib/domain/purchasing/po-short-write-off-setup'
import { hasPermission } from '@/lib/permissions'
import {
  hasPoOutstandingQty,
  loadPurchaseOrderLineOutstandingQty,
  requirePoLineOutstandingQty,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import { isShortNoteOver, loadCurrentShortNotes } from '@/lib/domain/purchasing/po-line-short-note'
import { addMoney, floorQuantity, toDecimal } from '@/lib/domain/math/decimal'
import { lockPurchaseOrders } from '@/lib/domain/wms/transfer-asn-lock-order'
import { assertRequestIdUnusedElsewhere, requestIdConflict } from '@/lib/mobile/committed'
import { externalWmsWarehouseIds, type ShortAnswer, type ShortLine, type ShortResolution } from '@/lib/mobile/dto'
import { MobileApiError } from '@/lib/mobile/route'

/**
 * Incomplete purchase orders on the handheld scanner, and what is done with a short line (docs/mobile-api.md). "Coming later" is a
 * note: it closes nothing, moves no stock and posts nothing. A supplier refund or a write-off closes the units, as on the order page
 * (lib/domain/purchasing/po-line-short-closing.ts). Permission is the caller's.
 */

export type ShortNoteInput = {
  requestId: string
  qty: number
  resolution: ShortResolution
  note: string | null
  /** A closing only: what the scanner showed as closable. Not part of what a repeat must match. */
  qtyMissing?: number
}

const DESTINATION_EXTERNAL =
  'This purchase order goes to a warehouse run by an external warehouse system, so it is not handled on the scanner.'
const DESTINATION_INACTIVE = 'The destination warehouse of this purchase order is not active.'

/**
 * What is outstanding on lines of goods orders that are partly received into an active warehouse the IMS runs itself. The order with
 * the oldest last receipt first, orders without a receipt last.
 */
export async function loadIncompleteLines(): Promise<ShortLine[]> {
  const bound = await externalWmsWarehouseIds()
  const orders = await db.purchaseOrder.findMany({
    where: {
      type: 'GOODS',
      status: 'PARTIALLY_RECEIVED',
      destinationWarehouseId: { not: null, notIn: bound },
      destinationWarehouse: { active: true },
    },
    select: {
      id: true,
      reference: true,
      status: true,
      supplier: { select: { name: true } },
      receipts: { select: { receivedAt: true }, orderBy: { receivedAt: 'desc' }, take: 1 },
      lines: {
        select: {
          id: true,
          productId: true,
          qty: true,
          qtyReceived: true,
          qtyReopened: true,
          qtyReplaced: true,
          qtyClosedShort: true,
          qtyClosedBilled: true,
          description: true,
          product: { select: { sku: true, name: true, barcode: true, imageUrl: true } },
        },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      },
    },
  })
  const lines = orders.flatMap((po) => po.lines.map((line) => ({ po, line })))
  const [outstanding, notes] = await Promise.all([
    loadPurchaseOrderLineOutstandingQty(db, lines.map(({ po, line }) => ({ id: line.id, qty: line.qty, qtyReopened: line.qtyReopened, qtyReplaced: line.qtyReplaced, qtyClosedShort: line.qtyClosedShort, qtyClosedBilled: line.qtyClosedBilled, qtyReceived: line.qtyReceived, poStatus: po.status }))),
    loadCurrentShortNotes(db, lines.map(({ line }) => line.id)),
  ])
  const time = (value: string | null) => (value ? Date.parse(value) : Number.POSITIVE_INFINITY)
  return lines
    .flatMap(({ po, line }): ShortLine[] => {
      const short = requirePoLineOutstandingQty(outstanding, line.id)
      if (!hasPoOutstandingQty(short)) return []
      const found = notes.get(line.id)
      const note = found && !isShortNoteOver(found, short.landed.qty) ? found : null
      return [{
        poId: po.id,
        poLineId: line.id,
        reference: po.reference,
        supplier: po.supplier.name,
        productId: line.productId,
        sku: line.product.sku,
        name: line.description?.trim() || line.product.name,
        barcode: line.product.barcode,
        imageUrl: line.product.imageUrl,
        qtyOrdered: line.qty.toString(),
        qtyReceived: line.qtyReceived.toString(),
        qtyShort: floorQuantity(short.total, 4).toString(),
        qtyAwaitingReplacement: floorQuantity(short.awaitingReplacement, 4).toString(),
        since: po.receipts[0]?.receivedAt.toISOString() ?? null,
        comingLater: note ? { qty: note.qty.toString(), note: note.note, at: note.createdAt.toISOString() } : null,
      }]
    })
    // Stable: the lines of one order stay in the order's own line order.
    .sort((a, b) => (time(a.since) - time(b.since)) || (a.reference < b.reference ? -1 : a.reference > b.reference ? 1 : 0))
}

type NoteClient = Pick<typeof db, 'purchaseOrderLineShortNote'>

/** Whether this request has been carried out, or was used for something else. */
async function matchShortNote(client: NoteClient, poLineId: string, input: ShortNoteInput): Promise<'none' | 'same' | 'conflict'> {
  const row = await client.purchaseOrderLineShortNote.findUnique({
    where: { requestId: input.requestId },
    select: { poLineId: true, qty: true, note: true },
  })
  if (!row) return 'none'
  const same = input.resolution === 'COMING_LATER' && row.poLineId === poLineId && row.qty.equals(toDecimal(input.qty)) && row.note === input.note
  return same ? 'same' : 'conflict'
}

/** A repeat's answer; null when nothing was noted under this requestId; 409 when something else was done under it. */
export async function findShortNote(poLineId: string, input: ShortNoteInput): Promise<{ requestId: string } | null> {
  const match = await matchShortNote(db, poLineId, input)
  if (match === 'conflict') throw requestIdConflict()
  if (match === 'same') return { requestId: input.requestId }
  await assertRequestIdUnusedElsewhere(input.requestId, 'short')
  return null
}

/** Notes the rest of a line as coming later. The quantity is checked against what is outstanding under the order's row lock. */
export async function saveComingLater(poLineId: string, input: ShortNoteInput, userId: string): Promise<{ requestId: string }> {
  const { requestId, qty, note } = input
  const notFound = () => new MobileApiError(404, 'not_found', 'Purchase order line not found.')
  try {
    await db.$transaction(async (tx) => {
      await claimRequestId(tx, requestId, 'short')
      const earlier = await matchShortNote(tx, poLineId, input)
      if (earlier === 'conflict') throw requestIdConflict()
      if (earlier === 'same') return

      const owner = await tx.purchaseOrderLine.findUnique({ where: { id: poLineId }, select: { poId: true } })
      if (!owner) throw notFound()
      // Every receipt and edit of the order takes this row first, so what is read below cannot change before the commit.
      await lockPurchaseOrders(tx, [owner.poId])
      const line = await tx.purchaseOrderLine.findUnique({
        where: { id: poLineId },
        select: {
          id: true,
          qty: true,
          qtyReceived: true,
          qtyReopened: true,
          qtyReplaced: true,
          qtyClosedShort: true,
          qtyClosedBilled: true,
          product: { select: { sku: true } },
          po: { select: { id: true, reference: true, type: true, status: true, destinationWarehouseId: true, destinationWarehouse: { select: { active: true } } } },
        },
      })
      if (!line) throw notFound()
      const { po } = line
      if (po.destinationWarehouseId && (await externalWmsWarehouseIds(tx)).includes(po.destinationWarehouseId)) {
        throw new MobileApiError(422, 'refused', DESTINATION_EXTERNAL)
      }
      const outstanding = requirePoLineOutstandingQty(
        await loadPurchaseOrderLineOutstandingQty(tx, [{ id: line.id, qty: line.qty, qtyReopened: line.qtyReopened, qtyReplaced: line.qtyReplaced, qtyClosedShort: line.qtyClosedShort, qtyClosedBilled: line.qtyClosedBilled, qtyReceived: line.qtyReceived, poStatus: po.status }]),
        line.id,
      )
      if (!hasPoOutstandingQty(outstanding) || !toDecimal(qty).equals(floorQuantity(outstanding.total, 4))) {
        throw new MobileApiError(409, 'changed', 'What is short on this line has changed. Look again.')
      }
      if (po.type !== 'GOODS' || po.status !== 'PARTIALLY_RECEIVED') {
        throw new MobileApiError(422, 'refused', 'This purchase order is not partly received, so nothing on it can be marked as coming later.')
      }
      if (!po.destinationWarehouse?.active) throw new MobileApiError(422, 'refused', DESTINATION_INACTIVE)

      // The time of writing, under the lock, and not of the transaction's start: the newest row is the note shown.
      await tx.purchaseOrderLineShortNote.create({ data: { requestId, poLineId, qty: toDecimal(qty), coversLandedQty: addMoney(outstanding.landed.qty, toDecimal(qty)), note, createdById: userId, createdAt: new Date() } })
      await logActivityInTransaction(tx, {
        userId,
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        action: 'marked_coming_later',
        tag: 'purchase',
        description: `Marked ${qty} of ${line.product.sku} on ${po.reference} as coming later`,
      })
    }, { maxWait: 5000, timeout: 20000 })
  } catch (error) {
    if (error instanceof RequestIdClaimedError) throw requestIdConflict()
    throw error
  }
  return { requestId }
}

/**
 * What the person on the scanner may choose. Closing needs both permissions (ADMIN and MANAGER); a write-off also a usable write-off
 * reason, the same test the closing makes.
 */
export async function shortResolutionsFor(role: string): Promise<ShortResolution[]> {
  if (!hasPermission(role, 'purchasing.receive')) return []
  if (!hasPermission(role, 'purchasing.create')) return ['COMING_LATER']
  return (await canWriteOff()) ? ['COMING_LATER', 'SUPPLIER_REFUND', 'WRITTEN_OFF'] : ['COMING_LATER', 'SUPPLIER_REFUND']
}

/** False also when the accounting settings cannot be read: the rest of /meta must still answer. */
async function canWriteOff(): Promise<boolean> {
  try {
    const connector = chartOrThrow(await tryReadLandedCostChartBeforeTx()).connector
    const transit = connector ? (await readStockReceiptAccountsTx(db, connector)).transitAccount : null
    return (await readPoShortWriteOffReason(db, transit)).ok
  } catch (error) {
    console.error('[mobile-api] write-off reason not read', error instanceof Error ? error.name : typeof error)
    return false
  }
}

/** The answer for a closing, read from what it keeps, so the first answer and a repeat are the same (`undone` apart). */
async function closingAnswer(requestId: string) {
  const row = await db.purchaseOrderLineShortClosing.findUnique({
    where: { requestId },
    select: {
      id: true, poLineId: true, resolution: true, qty: true, billedQty: true, note: true, source: true, undoneAt: true, warnings: true,
      bills: { select: { netForeign: true, purchaseInvoice: { include: { lines: true } } } },
      poLine: { select: { po: { select: { currency: true } } } },
    },
  })
  if (!row) return null
  const answer: ShortAnswer = {
    requestId,
    closing: {
      id: row.id,
      resolution: row.resolution,
      qty: row.qty.toString(),
      billedQty: row.billedQty.toString(),
      creditNoteDrafted: closingDraftedCredit({ ...row, currency: row.poLine.po.currency }),
      undone: row.undoneAt !== null,
    },
  }
  return { row, answer }
}

/**
 * A repeat's answer, for any resolution; null when nothing was done under this requestId; 409 when something else was. A closing made
 * on the order page is something else.
 */
export async function findShortRequest(poLineId: string, input: ShortNoteInput): Promise<ShortAnswer | null> {
  const found = await closingAnswer(input.requestId)
  if (found) {
    const { row, answer } = found
    const same = row.source === 'SCANNER' && row.poLineId === poLineId && row.resolution === input.resolution
      && row.qty.equals(toDecimal(input.qty)) && row.note === input.note
    if (!same) throw requestIdConflict()
    return answer
  }
  if (input.resolution === 'COMING_LATER') return findShortNote(poLineId, input)
  // A note under this id is another kind too.
  await assertRequestIdUnusedElsewhere(input.requestId, 'short_closing')
  return null
}

/** The scanner's own refusals about where the order goes, as for "coming later". */
async function assertScannerDestination(tx: Prisma.TransactionClient, poId: string): Promise<void> {
  const po = await tx.purchaseOrder.findUniqueOrThrow({
    where: { id: poId },
    select: { destinationWarehouseId: true, destinationWarehouse: { select: { active: true } } },
  })
  if (po.destinationWarehouseId && (await externalWmsWarehouseIds(tx)).includes(po.destinationWarehouseId)) {
    throw new PoShortClosingRefusal(DESTINATION_EXTERNAL)
  }
  if (!po.destinationWarehouse?.active) throw new PoShortClosingRefusal(DESTINATION_INACTIVE)
}

/** Closes missing units as a supplier refund or as written off. Permission is the caller's. */
export async function closeFromScanner(
  poLineId: string,
  input: ShortNoteInput & { resolution: Exclude<ShortResolution, 'COMING_LATER'>; qtyMissing: number },
  userId: string,
): Promise<{ poId: string; answer: ShortAnswer }> {
  let poId: string
  try {
    const result = await closePoLineShort({
      requestId: input.requestId,
      poLineId,
      qty: input.qty,
      resolution: input.resolution,
      note: input.note,
      // Closing part of a line twice over, by two people or by a repeat under a new id, finds another figure here.
      expectedMissing: input.qtyMissing,
      source: 'SCANNER',
      userId,
      chart: await tryReadLandedCostChartBeforeTx(),
      extraChecks: assertScannerDestination,
    })
    poId = result.poId
  } catch (error) {
    if (error instanceof RequestIdClaimedError) throw requestIdConflict()
    if (error instanceof PoShortJournalRefused) throw new MobileApiError(422, 'refused', error.message)
    if (error instanceof PoShortClosingRefusal) {
      // The service's words for a reused id, with its status.
      if (error.message === new RequestIdClaimedError().message) throw requestIdConflict()
      throw new MobileApiError(error.status, error.status === 404 ? 'not_found' : error.status === 409 ? 'changed' : 'refused', error.message)
    }
    throw error
  }
  const found = await closingAnswer(input.requestId)
  return { poId, answer: found!.answer }
}
