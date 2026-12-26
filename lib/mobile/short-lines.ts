import { db } from '@/lib/db'
import { logActivityInTransaction } from '@/lib/activity-log'
import { claimRequestId, RequestIdClaimedError } from '@/lib/domain/inventory/request-claim'
import {
  hasPoOutstandingQty,
  loadPurchaseOrderLineOutstandingQty,
  requirePoLineOutstandingQty,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import { isShortNoteOver, loadCurrentShortNotes } from '@/lib/domain/purchasing/po-line-short-note'
import { addMoney, floorQuantity, toDecimal } from '@/lib/domain/math/decimal'
import { lockPurchaseOrders } from '@/lib/domain/wms/transfer-asn-lock-order'
import { assertRequestIdUnusedElsewhere, requestIdConflict } from '@/lib/mobile/committed'
import { externalWmsWarehouseIds, type ShortLine, type ShortResolution } from '@/lib/mobile/dto'
import { MobileApiError } from '@/lib/mobile/route'

/**
 * Incomplete purchase orders on the handheld scanner, and "the rest is coming later" (docs/mobile-api.md). A note only: it closes
 * nothing, moves no stock and posts nothing. Permission is the caller's.
 */

export type ShortNoteInput = { requestId: string; qty: number; resolution: ShortResolution; note: string | null }

const DESTINATION_EXTERNAL =
  'This purchase order goes to a warehouse run by an external warehouse system, so it is not handled on the scanner.'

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
      if (!po.destinationWarehouse?.active) throw new MobileApiError(422, 'refused', 'The destination warehouse of this purchase order is not active.')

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
