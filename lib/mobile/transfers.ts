import { db } from '@/lib/db'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { claimRequestId, RequestIdClaimedError } from '@/lib/domain/inventory/request-claim'
import { NegativeCostSnapshotEntryError, UncostedBookedQuantityError } from '@/lib/domain/inventory/transfer-cost-layer-recreation'
import { receiveTransferPartialInTx, TransferReceiptRefusal } from '@/lib/domain/inventory/transfer-execution'
import { loadTransferLineLandedQty, requireLandedQty, transferLineOutstandingQty } from '@/lib/domain/inventory/transfer-landed-quantity'
import { matchCommittedTransferReceipt } from '@/lib/domain/inventory/transfer-receipt-replay'
import { runTransferReceiptFollowUps } from '@/lib/domain/inventory/transfer-receipt-followups'
import { getInventoryConstraintMessage } from '@/lib/domain/inventory/prisma-errors'
import { NegativeMovementCostError } from '@/lib/domain/inventory/stock-movement-value'
import { floorQuantity, toDecimal } from '@/lib/domain/math/decimal'
import { assertRequestIdUnusedElsewhere, requestIdConflict } from '@/lib/mobile/committed'
import { externalWmsWarehouseIds, type ExpectedTransfer, type TransferForReceipt } from '@/lib/mobile/dto'
import { MobileApiError } from '@/lib/mobile/route'

/**
 * Receiving a transfer with the handheld scanner: the transfers page's partial receipt, into the transfer's own destination, with one
 * difference: more than is outstanding is refused, never cut down (docs/mobile-api.md). Permission is the caller's.
 */

const TX_OPTIONS = { maxWait: 5000, timeout: 20000 }

export type TransferReceiptInput = { requestId: string; lines: Array<{ lineId: string; qty: number }> }
export type TransferReceiptAnswer = { requestId: string; complete: boolean }

const DESTINATION_EXTERNAL =
  'This transfer goes to a warehouse run by an external warehouse system, so it cannot be received with a scanner.'
const DESTINATION_INACTIVE = 'The destination warehouse of this transfer is not active.'
const NOT_IN_TRANSIT = 'This transfer is not in transit, so there is nothing to receive.'

const TRANSFER_HEADER = {
  id: true,
  reference: true,
  status: true,
  dispatchedAt: true,
  courier: true,
  trackingNumber: true,
  fromWarehouse: { select: { id: true, code: true, name: true } },
  toWarehouse: { select: { id: true, code: true, name: true, active: true } },
  lines: { select: { id: true, productId: true, sku: true, productName: true, qty: true, qtyReceived: true } },
} as const

async function loadTransfers(where: NonNullable<Parameters<typeof db.stockTransfer.findMany>[0]>['where']) {
  const transfers = await db.stockTransfer.findMany({ where, select: TRANSFER_HEADER })
  // What has landed by any route, so that units a warehouse sync booked in are not offered again.
  const landed = await loadTransferLineLandedQty(db, transfers.flatMap((t) => t.lines))
  return transfers.map((t) => {
    // Cut (never rounded up) to the 4 decimals a receipt takes, so that the figure shown can be received.
    const lines = t.lines.map((line) => ({ ...line, outstanding: floorQuantity(transferLineOutstandingQty(line.qty, requireLandedQty(landed, line.id)), 4) }))
    const summary: ExpectedTransfer = {
      id: t.id,
      reference: t.reference,
      from: t.fromWarehouse,
      to: { id: t.toWarehouse.id, code: t.toWarehouse.code, name: t.toWarehouse.name },
      dispatchedAt: t.dispatchedAt?.toISOString() ?? null,
      courier: t.courier,
      trackingNumber: t.trackingNumber,
      linesOpen: lines.filter((line) => line.outstanding.greaterThan(0)).length,
    }
    return { transfer: t, lines, summary }
  })
}

/** Transfers in transit with something outstanding, into an active warehouse the IMS runs itself: oldest dispatch first. */
export async function loadExpectedTransfers(): Promise<ExpectedTransfer[]> {
  const bound = await externalWmsWarehouseIds()
  const rows = await loadTransfers({ status: 'IN_TRANSIT', toWarehouseId: { notIn: bound }, toWarehouse: { active: true } })
  const time = (value: string | null) => (value ? Date.parse(value) : Number.POSITIVE_INFINITY)
  return rows
    .map((row) => row.summary)
    .filter((summary) => summary.linesOpen > 0)
    .sort((a, b) => (time(a.dispatchedAt) - time(b.dispatchedAt)) || (a.reference < b.reference ? -1 : 1))
}

export async function loadTransferForReceipt(id: string): Promise<TransferForReceipt> {
  const [row] = await loadTransfers({ id })
  if (!row) throw new MobileApiError(404, 'not_found', 'Transfer not found.')
  const { transfer, lines, summary } = row
  if ((await externalWmsWarehouseIds()).includes(transfer.toWarehouse.id)) throw new MobileApiError(422, 'refused', DESTINATION_EXTERNAL)
  if (!transfer.toWarehouse.active) throw new MobileApiError(422, 'refused', DESTINATION_INACTIVE)
  if (transfer.status !== 'IN_TRANSIT') throw new MobileApiError(422, 'refused', NOT_IN_TRANSIT)

  // A transfer line keeps its SKU and name but has no product relation.
  const products = await db.product.findMany({
    where: { id: { in: lines.map((line) => line.productId) } },
    select: { id: true, barcode: true, imageUrl: true },
  })
  const productById = new Map(products.map((p) => [p.id, p]))
  return {
    ...summary,
    lines: [...lines]
      .sort((a, b) => (a.sku === b.sku ? (a.id < b.id ? -1 : 1) : a.sku < b.sku ? -1 : 1))
      .map((line) => ({
        id: line.id,
        productId: line.productId,
        sku: line.sku,
        name: line.productName,
        barcode: productById.get(line.productId)?.barcode ?? null,
        imageUrl: productById.get(line.productId)?.imageUrl ?? null,
        qtySent: line.qty.toString(),
        qtyOutstanding: line.outstanding.toString(),
      })),
  }
}

/** The answer for a receipt already booked, finishing its follow-up work unless writes are refused just then. */
async function answerCommitted(
  input: TransferReceiptInput, transferId: string, productIds: string[], writesAllowed: boolean,
): Promise<TransferReceiptAnswer> {
  const transfer = await db.stockTransfer.findUnique({ where: { id: transferId }, select: { reference: true, status: true } })
  if (writesAllowed) await runTransferReceiptFollowUps({ transferId, reference: transfer?.reference ?? transferId, productIds })
  // The state of the transfer now.
  return { requestId: input.requestId, complete: transfer?.status === 'RECEIVED' }
}

/** A repeat's answer; null when nothing was booked under this requestId; 409 when something else was. */
export async function findTransferReceipt(
  transferId: string, input: TransferReceiptInput, writesAllowed: boolean,
): Promise<TransferReceiptAnswer | null> {
  const match = await matchCommittedTransferReceipt(db, { token: input.requestId, transferId, lines: input.lines })
  if (match.result === 'conflict') throw requestIdConflict()
  if (match.result === 'none') {
    await assertRequestIdUnusedElsewhere(input.requestId, 'transfer_receipt')
    return null
  }
  return answerCommitted(input, transferId, match.productIds, writesAllowed)
}

/** What the scanner is told about a booking that failed; anything unknown is rethrown and becomes 500 `server_error`. */
function asMobileError(error: unknown): unknown {
  if (error instanceof RequestIdClaimedError) return requestIdConflict()
  if (error instanceof TransferReceiptRefusal) {
    return new MobileApiError(error.reason === 'not_found' ? 404 : 422, error.reason, `${error.message.replace(/\.$/, '')}.`)
  }
  // Their own text names unit costs.
  if (error instanceof NegativeCostSnapshotEntryError || error instanceof NegativeMovementCostError || error instanceof UncostedBookedQuantityError) {
    return new MobileApiError(422, 'refused', 'The IMS cannot work out the cost of this transfer. Nothing was booked; tell an administrator.')
  }
  const constraint = getInventoryConstraintMessage(error)
  return constraint ? new MobileApiError(422, 'refused', constraint) : error
}

/**
 * Books a scanner receipt: the request id is claimed first, a repeat is told apart under that claim, and the destination and the
 * outstanding quantities are checked under the transfer's locks, all in the booking transaction.
 */
export async function receiveTransferFromScanner(transferId: string, input: TransferReceiptInput, userId: string): Promise<TransferReceiptAnswer> {
  const { requestId, lines } = input
  let outcome: { replayed: true; productIds: string[] } | { replayed: false; productIds: string[]; reference: string; completed: boolean }
  try {
    outcome = await db.$transaction(async (tx) => {
      await claimRequestId(tx, requestId, 'transfer_receipt')
      const earlier = await matchCommittedTransferReceipt(tx, { token: requestId, transferId, lines })
      if (earlier.result === 'conflict') throw requestIdConflict()
      if (earlier.result === 'same') return { replayed: true as const, productIds: earlier.productIds }

      const result = await receiveTransferPartialInTx(tx, {
        id: transferId,
        requested: lines,
        token: requestId,
        check: async (state) => {
          const destination = await tx.warehouse.findUnique({ where: { id: state.toWarehouseId }, select: { active: true } })
          if ((await externalWmsWarehouseIds(tx)).includes(state.toWarehouseId)) throw new TransferReceiptRefusal(DESTINATION_EXTERNAL)
          if (!destination?.active) throw new TransferReceiptRefusal(DESTINATION_INACTIVE)
          const lineById = new Map(state.lines.map((line) => [line.id, line]))
          const over = lines.flatMap((item) => {
            const line = lineById.get(item.lineId)!
            return toDecimal(item.qty).gt(line.outstanding)
              ? [`${line.sku}: ${item.qty} entered, ${floorQuantity(line.outstanding, 4).toString()} still outstanding`]
              : []
          })
          if (over.length > 0) throw new TransferReceiptRefusal(`More than is still outstanding, so nothing was booked (${over.join('; ')})`)
        },
      })
      // Every line was checked, so every line books: anything else must not commit as part of this request.
      if (result.bookedCount !== lines.length) throw new Error('scanner transfer receipt booked a different number of lines')

      const transfer = await tx.stockTransfer.findUniqueOrThrow({
        where: { id: transferId },
        select: { reference: true, toWarehouse: { select: { name: true } } },
      })
      // Commits or rolls back with the receipt: a repeat writes nothing, so an entry written afterwards could be lost for good.
      await logActivityInTransaction(tx, {
        userId,
        entityType: 'STOCK_TRANSFER',
        entityId: transferId,
        action: result.completed ? 'received' : 'partially_received',
        tag: 'stock',
        description: `${result.completed ? 'Received' : 'Partially received'} transfer ${transfer.reference} at ${transfer.toWarehouse.name}`,
      })
      return { replayed: false as const, productIds: result.receivedProductIds, reference: transfer.reference, completed: result.completed }
    }, TX_OPTIONS)
  } catch (error) {
    const known = asMobileError(error)
    if (!(known instanceof MobileApiError)) {
      await logActivity({
        entityType: 'STOCK_TRANSFER',
        entityId: transferId,
        action: 'receive_failed',
        tag: 'stock',
        level: 'ERROR',
        description: error instanceof Error ? error.message : 'Failed to receive transfer.',
      })
    }
    throw known
  }

  if (outcome.replayed) return answerCommitted(input, transferId, outcome.productIds, true)
  await runTransferReceiptFollowUps({ transferId, reference: outcome.reference, productIds: outcome.productIds })
  return { requestId, complete: outcome.completed }
}
