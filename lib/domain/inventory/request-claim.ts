import type { Prisma } from '@/app/generated/prisma/client'
import { REQUEST_ID_CLAIM_LOCK_NAMESPACE } from '@/lib/db/advisory-locks'
import { requestOnceStockAdjustmentMovementKey, requestOnceStockChangeMovementKey } from '@/lib/domain/inventory/stock-movement-idempotency'
import { transferReceiptMovementPrefix } from '@/lib/domain/inventory/transfer-receipt-replay'
import { manualReceiptKey } from '@/lib/domain/purchasing/receipt-replay'
import { RETURN_BOOKING_CONNECTORS, scannedReturnIdPrefix } from '@/lib/domain/inventory/scanned-return-source'

/**
 * A request id (the scanner's `requestId`) belongs to ONE stock write. Each kind of write records it in a different place, so no
 * unique index stops two kinds from both committing under one id. Each booking transaction therefore claims the id here.
 */
export type RequestWriteKind = 'move' | 'scrap' | 'change' | 'receipt' | 'count' | 'count_line' | 'hold' | 'return' | 'parcel' | 'parcel_line' | 'transfer_receipt' | 'short' | 'short_closing' | 'short_undo' | 'short_credit' | 'supplier_return'

type ClaimClient = Pick<Prisma.TransactionClient, 'stockTransfer' | 'stockMovement' | 'purchaseReceipt' | 'stockCount' | 'stockCountLineSave' | 'quarantineHold' | 'wmsReturnsInbox' | 'parcelLineSave' | 'purchaseOrderLineShortNote' | 'purchaseOrderLineShortClosing' | 'purchaseReturn' | 'poShortCreditRequest'>

/** Whether a write of ANOTHER kind has already committed under this id. */
export async function isRequestIdUsedByAnotherKind(client: ClaimClient, requestId: string, kind: RequestWriteKind): Promise<boolean> {
  // One after another: an interactive transaction has one connection.
  if (kind !== 'move' && await client.stockTransfer.findUnique({ where: { requestKey: requestId }, select: { id: true } })) return true
  if (kind !== 'parcel' && await client.stockTransfer.findUnique({ where: { parcelDispatchRequestId: requestId }, select: { id: true } })) return true
  if (kind !== 'parcel_line' && await client.parcelLineSave.findUnique({ where: { requestId }, select: { requestId: true } })) return true
  if (kind !== 'scrap' && await client.stockMovement.findUnique({ where: { idempotencyKey: requestOnceStockAdjustmentMovementKey(requestId) }, select: { id: true } })) return true
  if (kind !== 'change' && await client.stockMovement.findUnique({ where: { idempotencyKey: requestOnceStockChangeMovementKey(requestId) }, select: { id: true } })) return true
  if (kind !== 'count' && await client.stockCount.findUnique({ where: { requestId }, select: { id: true } })) return true
  if (kind !== 'count_line' && await client.stockCountLineSave.findUnique({ where: { requestId }, select: { id: true } })) return true
  if (kind !== 'hold' && await client.quarantineHold.findUnique({ where: { requestId }, select: { id: true } })) return true
  if (kind !== 'return' && await client.wmsReturnsInbox.findFirst({ where: { connector: { in: RETURN_BOOKING_CONNECTORS }, externalReturnId: { startsWith: scannedReturnIdPrefix(requestId) } }, select: { id: true } })) return true
  if (kind !== 'transfer_receipt' && await client.stockMovement.findFirst({ where: { idempotencyKey: { startsWith: transferReceiptMovementPrefix(requestId) } }, select: { id: true } })) return true
  if (kind !== 'short' && await client.purchaseOrderLineShortNote.findUnique({ where: { requestId }, select: { id: true } })) return true
  if (kind !== 'short_closing' && await client.purchaseOrderLineShortClosing.findUnique({ where: { requestId }, select: { id: true } })) return true
  if (kind !== 'short_undo' && await client.purchaseOrderLineShortClosing.findUnique({ where: { undoRequestId: requestId }, select: { id: true } })) return true
  const credit = await client.poShortCreditRequest.findUnique({ where: { requestId }, select: { kind: true } })
  if (credit && credit.kind !== kind) return true
  if (kind !== 'supplier_return' && await client.purchaseReturn.findUnique({ where: { idempotencyKey: requestId }, select: { id: true } })) return true
  if (kind === 'receipt') return false
  return Boolean(
    await client.stockMovement.findFirst({ where: { idempotencyKey: { startsWith: `purchase-receipt:${requestId}:` } }, select: { id: true } })
    // A receipt of lines that hold no stock writes no movement.
    ?? await client.purchaseReceipt.findUnique({ where: { externalKey: manualReceiptKey(requestId) }, select: { id: true } }),
  )
}

export class RequestIdClaimedError extends Error {
  constructor() {
    super('This request id was already used for a different request. Nothing was booked.')
    this.name = 'RequestIdClaimedError'
  }
}

/**
 * Call FIRST in the booking transaction, before any other lock: writes under one id then run one after another, and the later one
 * of a different kind throws. A transaction waiting here holds nothing, so this cannot be part of a deadlock. Needs READ COMMITTED.
 */
export async function claimRequestId(
  tx: ClaimClient & Pick<Prisma.TransactionClient, '$executeRaw'>,
  requestId: string,
  kind: RequestWriteKind,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REQUEST_ID_CLAIM_LOCK_NAMESPACE}::int4, hashtext(${requestId})::int4)`
  if (await isRequestIdUsedByAnotherKind(tx, requestId, kind)) throw new RequestIdClaimedError()
}
