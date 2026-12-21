import { db } from '@/lib/db'
import { hasPermission } from '@/lib/permissions'
import { createTtlCache } from '@/lib/domain/needs-attention/ttl-cache'

/**
 * The three header status pills (Needs action / Warnings / In progress).
 *
 * Sources (all existing, all cheap, shared across users for 60 s):
 *   needs action = the dashboard's "Needs attention" total (sync exception inbox, failed accounting rows, paused
 *                  receipts, stock discrepancies), already filtered to what the role may act on. It links to the dashboard, whose Needs attention card lists exactly
 *                  these categories (not the exception inbox, which holds only the first of them);
 *   warnings     = sales orders that are On Hold or Pending Payment (something is blocking them);
 *   in progress  = sales orders being processed, allocated, picked or packed.
 * A pill the role has no permission to act on is null and is not drawn.
 */
export type ShellPill = { count: number; href: string }
export type ShellStatusSummary = {
  needsAction: ShellPill | null
  warnings: ShellPill | null
  inProgress: ShellPill | null
}

export const WARNING_STATUSES = ['ON_HOLD', 'PENDING_PAYMENT'] as const
export const IN_PROGRESS_STATUSES = ['PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING'] as const
/** Jumps straight to the dashboard's Needs attention card (id set on the card), so the click visibly lands on the items. */
export const NEEDS_ACTION_HREF = '/dashboard#needs-attention'
export const SHELL_SUMMARY_TTL_MS = 60_000

const orderCounts = createTtlCache(async () => {
  const where = { archived: false, isQuote: false }
  const [warnings, inProgress] = await Promise.all([
    db.salesOrder.count({ where: { ...where, status: { in: [...WARNING_STATUSES] } } }),
    db.salesOrder.count({ where: { ...where, status: { in: [...IN_PROGRESS_STATUSES] } } }),
  ])
  return { warnings, inProgress }
}, SHELL_SUMMARY_TTL_MS)

export function ordersHref(statuses: readonly string[]): string {
  return `/sales?status=${statuses.join(',')}`
}

/** `loadNeedsAttentionTotal` is injected (the caller passes the permission-checked server action). */
export async function getShellStatusSummary(
  role: string,
  loadNeedsAttentionTotal: () => Promise<number>,
): Promise<ShellStatusSummary> {
  if (!hasPermission(role, 'internal')) return { needsAction: null, warnings: null, inProgress: null }
  const canSales = hasPermission(role, 'sales')
  // The same test the Needs attention loader uses: a role that cannot act on sync rows or company-level reviews has nothing to count.
  const canAttention = hasPermission(role, 'dashboard') && (hasPermission(role, 'sync') || hasPermission(role, 'settings.company'))
  const [needs, orders] = await Promise.all([
    canAttention ? loadNeedsAttentionTotal().catch(() => null) : Promise.resolve(null),
    canSales ? orderCounts.get().catch(() => null) : Promise.resolve(null),
  ])
  return {
    needsAction: needs === null ? null : { count: needs, href: NEEDS_ACTION_HREF },
    warnings: orders ? { count: orders.warnings, href: ordersHref(WARNING_STATUSES) } : null,
    inProgress: orders ? { count: orders.inProgress, href: ordersHref(IN_PROGRESS_STATUSES) } : null,
  }
}
