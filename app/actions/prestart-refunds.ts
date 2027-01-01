'use server'

import { revalidatePath } from 'next/cache'
import { freshAuthFailureResult, requireFreshPermission, requirePermission } from '@/lib/auth/server'
import type { FreshAuthFailureResult } from '@/lib/auth/session-gates'
import { readOpeningStockCutoff } from '@/lib/connectors/woocommerce/sync/opening-stock-cutoff'
import { db } from '@/lib/db'
import { runStockAdjustmentFollowUps } from '@/lib/domain/inventory/stock-adjustment-followups'
import { bookPrestartRefund, loadPrestartRefundBookingForm, readPrestartRefundBookingEnabled, type PrestartBookingForm, type PrestartBookingInput } from '@/lib/domain/prestart-refunds/booking'
import { hasPermission } from '@/lib/permissions'
import { canViewDashboardCostFigures } from '@/lib/security/dashboard-cost-redaction'

/**
 * THE GUIDED BOOKING OF A SHOP REFUND TASK (lib/domain/prestart-refunds/booking.ts). It adds stock, so it needs the stock adjustment permission as
 * well as the one of the task it sits on.
 */

/** Null while the switch is off, or for a role that may not adjust stock: the record page then shows no form. */
export async function getPrestartRefundBookingForm(recordId: string): Promise<PrestartBookingForm | null> {
  const session = await requirePermission('sync')
  if (typeof recordId !== 'string' || !(await readPrestartRefundBookingEnabled(db))) return null
  if (!hasPermission(session.user.role, 'stock_control.adjust')) return null
  return loadPrestartRefundBookingForm(db, recordId, { showCosts: canViewDashboardCostFigures(session.user.role) })
}

export type BookPrestartRefundActionResult = { success: boolean; error?: string } | FreshAuthFailureResult

export async function bookPrestartRefundAction(input: PrestartBookingInput): Promise<BookPrestartRefundActionResult> {
  try {
    const session = await requireFreshPermission('sync')
    await requirePermission('stock_control.adjust')
    if (!input || typeof input !== 'object' || typeof input.recordId !== 'string' || !Array.isArray(input.lines)
      || input.lines.some((line) => !line || typeof line.lineId !== 'string' || (line.items !== undefined && (!Array.isArray(line.items) || line.items.some((item) => !item || typeof item !== 'object'))))) {
      return { success: false, error: 'Reload the page and try again.' }
    }
    const result = await bookPrestartRefund(db, input, { userId: session.user.id, openingStockCutoff: await readOpeningStockCutoff() })
    if (!result.success) return result
    // After the commit, as for any stock adjustment: waiting orders, the shop's stock figure. Never throws.
    for (const item of result.booked) {
      await runStockAdjustmentFollowUps({ productId: item.productId, warehouseId: item.warehouseId, qty: item.quantity, warehouseName: item.warehouseName })
      revalidatePath(`/inventory/${item.productId}`)
    }
    revalidatePath('/stock-control')
    revalidatePath('/sync/exceptions')
    revalidatePath(`/sync/exceptions/shop-refunds/${input.recordId}`)
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}
