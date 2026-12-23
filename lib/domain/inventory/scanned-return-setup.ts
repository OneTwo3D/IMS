import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { getSettingValue } from '@/lib/settings-store'
import { canAddStock } from '@/lib/domain/inventory/adjustment-reason-direction'
import { getGoodsInWarehouse, type GoodsInWarehouse } from '@/lib/domain/inventory/goods-in-warehouse'
import { readReturnConditionCheckEnabled } from '@/lib/domain/inventory/quarantine-warehouse'

/**
 * Whether returns can be booked with the scanner, and into what. One reader for `GET /meta` and `POST /returns`, so the app is never offered what
 * the server would refuse.
 */

/** The stock adjustment reason whose account takes the value of a scanned return no refund covers. Written only by saveScannedReturnReason. */
export const SCANNED_RETURN_REASON_KEY = 'scanned_return_adjustment_reason_id'

/** Null when this adjustment reason can value scanned returns; otherwise why not. */
export async function validateScannedReturnReason(
  client: Pick<Prisma.TransactionClient, 'adjustmentReason'>,
  reasonId: string,
): Promise<string | null> {
  const reason = await client.adjustmentReason.findUnique({ where: { id: reasonId }, select: { name: true, active: true, direction: true, accountCode: true } })
  if (!reason) return 'That adjustment reason does not exist.'
  if (!reason.active) return `The reason "${reason.name}" is inactive.`
  if (!canAddStock(reason.direction)) return `The reason "${reason.name}" only removes stock. Choose one that may add stock.`
  if (!reason.accountCode?.trim()) return `The reason "${reason.name}" has no GL account. Give it one under Settings → Inventory → Stock Adjustment Reasons, or choose another reason.`
  return null
}

export type ScannedReturnSetup =
  | { ok: true; warehouse: GoodsInWarehouse; adjustmentReasonId: string }
  | { ok: false; message: string }

export async function getScannedReturnSetup(): Promise<ScannedReturnSetup> {
  if (await readReturnConditionCheckEnabled(db)) {
    return { ok: false, message: 'The return condition check is switched on in the IMS. Book returns in the IMS until the scanner supports it.' }
  }
  const warehouse = await getGoodsInWarehouse()
  if (!warehouse) return { ok: false, message: 'No goods-in warehouse is set. Choose one under Settings → Inventory → Goods-in warehouse.' }
  const reasons = await getReturnBookingReasons()
  return reasons.ok ? { ok: true, warehouse, adjustmentReasonId: reasons.adjustmentReasonId } : reasons
}

export type ReturnBookingReasons = { ok: true; adjustmentReasonId: string } | { ok: false; message: string }

/** The reasons every return booked into stock needs, by scanner or by hand: a return reason, and the adjustment reason for units no refund covers. */
export async function getReturnBookingReasons(): Promise<ReturnBookingReasons> {
  if ((await db.returnReason.count({ where: { active: true } })) === 0) {
    return { ok: false, message: 'There is no active return reason. Add one under Settings → Inventory → Return Reasons.' }
  }
  const adjustmentReasonId = await getSettingValue(SCANNED_RETURN_REASON_KEY)
  if (!adjustmentReasonId) return { ok: false, message: 'No adjustment reason is set for scanned returns and booked arrivals. Choose one under Settings → Inventory → Goods-in warehouse.' }
  const problem = await validateScannedReturnReason(db, adjustmentReasonId)
  if (problem) return { ok: false, message: `The adjustment reason for scanned returns and booked arrivals is no longer suitable. ${problem}` }
  return { ok: true, adjustmentReasonId }
}
