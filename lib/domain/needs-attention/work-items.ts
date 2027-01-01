/**
 * The work-waiting rows of the dashboard's "Needs attention" card: ordinary queues, not failures (those are in categories.ts).
 * Only queues whose own list can be opened already filtered are here. The count (work-counts.ts) and the link are built from the
 * same status values and the same list helper, so the number and the list behind it cannot disagree.
 *
 * Browser-safe: the dashboard client imports from here.
 */
import { EMPTY_ORDER_LIST_URL_STATE, orderListHref } from '@/lib/domain/lists/order-list-url'
import type { SoListStatus } from '@/lib/domain/lists/order-list-query'
import { hasPermission, type Permission } from '@/lib/permissions'

export const SALES_TO_ALLOCATE_STATUSES: SoListStatus[] = ['PROCESSING']
export const SALES_TO_SHIP_STATUSES: SoListStatus[] = ['ALLOCATED', 'PICKING', 'PACKING']
/** The dashboard's Open Orders tile. */
export const OPEN_SALES_STATUSES: SoListStatus[] = ['DRAFT', 'PENDING_PAYMENT', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING']

export function salesListHref(statuses: readonly SoListStatus[]): string {
  return orderListHref('/sales', { ...EMPTY_ORDER_LIST_URL_STATE, statuses: [...statuses] })
}

export const STOCK_COUNTS_IN_PROGRESS_HREF = '/stock-control/stock-counts?status=IN_PROGRESS'

export type WorkItemKey = 'ordersToAllocate' | 'ordersToShip' | 'stockCountsInProgress'

export type WorkItem = {
  key: WorkItemKey
  label: string
  detail: string
  href: string
  /** Held by the roles that can open `href`. */
  permission: Permission
}

export const WORK_ITEMS: readonly WorkItem[] = [
  { key: 'ordersToAllocate', label: 'Orders to allocate', detail: 'Sales orders in Processing.', href: salesListHref(SALES_TO_ALLOCATE_STATUSES), permission: 'sales' },
  { key: 'ordersToShip', label: 'Orders to ship', detail: 'Sales orders allocated, picking or packing.', href: salesListHref(SALES_TO_SHIP_STATUSES), permission: 'sales' },
  { key: 'stockCountsInProgress', label: 'Stock counts in progress', detail: 'Counts started and not yet posted.', href: STOCK_COUNTS_IN_PROGRESS_HREF, permission: 'stock_control.adjust' },
]

export type WorkRow = WorkItem & { count: number }

export function workItemsForRole(role: string): WorkItem[] {
  return WORK_ITEMS.filter((item) => hasPermission(role, item.permission))
}
