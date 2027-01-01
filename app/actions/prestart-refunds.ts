'use server'

import { revalidatePath } from 'next/cache'
import { freshAuthFailureResult, requireFreshPermission, requireInternalUser, requirePermission } from '@/lib/auth/server'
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

export type SalesOrderShopRefund = {
  recordId: string
  shopRefundId: string
  refundedOn: string | null
  amount: string | null
  currency: string | null
  open: boolean
  /** The record page needs the sync permission. */
  canOpen: boolean
}

/** The shop refunds of an order held as history that were left to a task and are therefore not among its IMS refunds. */
export async function getShopRefundsLeftToTasks(salesOrderId: string): Promise<SalesOrderShopRefund[]> {
  const session = await requireInternalUser()
  if (typeof salesOrderId !== 'string' || salesOrderId === '') return []
  const links = await db.shoppingOrderLink.findMany({ where: { orderId: salesOrderId }, select: { connector: true, externalOrderId: true } })
  if (links.length === 0) return []
  const records = await db.prestartRefund.findMany({
    where: { divertedAt: { not: null }, OR: links.map((link) => ({ connector: link.connector, externalOrderId: link.externalOrderId })) },
    orderBy: { createdAt: 'asc' },
  })
  const canOpen = hasPermission(session.user.role, 'sync')
  return records.map((record) => ({
    recordId: record.id,
    shopRefundId: record.externalRefundId,
    refundedOn: record.refundedOn?.toISOString().slice(0, 10) ?? null,
    amount: record.amount?.toString() ?? null,
    currency: record.currency,
    open: record.state === 'OPEN',
    canOpen,
  }))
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
