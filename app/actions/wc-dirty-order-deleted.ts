'use server'

import { db } from '@/lib/db'
import { revalidatePath } from 'next/cache'
import { freshAuthFailureResult, requireFreshAdmin, requirePermission } from '@/lib/auth/server'
import type { FreshAuthFailureResult } from '@/lib/auth/session-gates'
import { confirmWcDirtyOrderDeleted } from '@/lib/connectors/woocommerce/sync/stock-dirty-orders'
import { WC_SETTINGS_VERSION_KEY } from '@/lib/connectors/woocommerce/sync-lock'

/**
 * SYNC > EXCEPTIONS: WOOCOMMERCE ORDERS THE STOCK GUARD CANNOT CLEAR BECAUSE WOOCOMMERCE NO LONGER HAS THEM.
 *
 * A released or deleted IMS order stays on the stock guard's list until WooCommerce no longer holds it. When WooCommerce answers a read by id
 * with "no such order" the order was deleted there, but that looks the same as a failed read to the guard, so the entry keeps stopping positive
 * stock pushes to the store. IMS records the confirmed answer and lists the entry here; an administrator confirms the deletion and the entry clears.
 * Nothing clears it automatically.
 */

export type WcDeletedOrderHoldRow = { id: string; wcOrderId: string; orderId: string; releasedAt: string; confirmedAt: string }
export type WcDeletedOrderHoldPage = { rows: WcDeletedOrderHoldRow[]; total: number; shown: number }

const PAGE_SIZE = 100

async function currentWhere() {
  const version = (await db.setting.findUnique({ where: { key: WC_SETTINGS_VERSION_KEY }, select: { value: true } }))?.value ?? '0'
  return { syncVersion: version, deletedConfirmedAt: { not: null } } as const
}

export async function listWcDeletedOrderHolds(): Promise<WcDeletedOrderHoldPage> {
  await requirePermission('sync')
  const where = await currentWhere()
  const [total, found] = await Promise.all([
    db.wcStockDirtyOrder.count({ where }),
    db.wcStockDirtyOrder.findMany({ where, orderBy: [{ deletedConfirmedAt: 'asc' }, { id: 'asc' }], take: PAGE_SIZE }),
  ])
  const rows = found.map((r): WcDeletedOrderHoldRow => ({
    id: r.id, wcOrderId: r.wcOrderId, orderId: r.orderId, releasedAt: r.releasedAt.toISOString(), confirmedAt: (r.deletedConfirmedAt as Date).toISOString(),
  }))
  return { rows, total, shown: rows.length }
}

export type ConfirmWcOrderDeletedResult = { success: true; notice: string } | { success: false; error: string } | FreshAuthFailureResult

/** "Confirmed deleted in WooCommerce": administrators only, recent sign-in required, audited in the activity log. */
export async function confirmWcOrderDeletedAction(id: string): Promise<ConfirmWcOrderDeletedResult> {
  try {
    const session = await requireFreshAdmin()
    if (typeof id !== 'string' || id === '') return { success: false, error: 'No entry was named.' }
    const outcome = await confirmWcDirtyOrderDeleted(db, { id, actor: { id: session.user.id, role: session.user.role } })
    revalidatePath('/sync/exceptions')
    return outcome.ok
      ? { success: true, notice: `WooCommerce order ${outcome.wcOrderId} confirmed deleted. Stock pushes no longer wait on it.` }
      : { success: false, error: outcome.error }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}
