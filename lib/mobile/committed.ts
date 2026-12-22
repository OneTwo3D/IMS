import { db } from '@/lib/db'
import { requestOnceStockAdjustmentMovementKey } from '@/lib/domain/inventory/stock-movement-idempotency'
import { MobileApiError } from '@/lib/mobile/route'

export type MobileWriteKind = 'move' | 'scrap' | 'receipt'

export function requestIdConflict(): MobileApiError {
  return new MobileApiError(409, 'conflict', 'This requestId was already used for a different request. Nothing was booked.')
}

/**
 * A requestId belongs to one action: one that already booked something of ANOTHER kind is a conflict. (The same kind with
 * other content is each route's own comparison.)
 */
export async function assertRequestIdUnusedElsewhere(requestId: string, kind: MobileWriteKind): Promise<void> {
  const used = await Promise.all([
    kind !== 'move' && db.stockTransfer.findUnique({ where: { requestKey: requestId }, select: { id: true } }),
    kind !== 'scrap' && db.stockMovement.findUnique({ where: { idempotencyKey: requestOnceStockAdjustmentMovementKey(requestId) }, select: { id: true } }),
    kind !== 'receipt' && db.stockMovement.findFirst({ where: { idempotencyKey: { startsWith: `purchase-receipt:${requestId}:` } }, select: { id: true } }),
  ])
  if (used.some(Boolean)) throw requestIdConflict()
}
