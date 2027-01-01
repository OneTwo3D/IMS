import { buildSalesOrderListWhere } from '@/lib/domain/lists/order-list-query'
import { stockCountStatusWhere } from '@/lib/domain/inventory/stock-count-plan'
import { SALES_TO_ALLOCATE_STATUSES, SALES_TO_SHIP_STATUSES, workItemsForRole, type WorkItemKey, type WorkRow } from './work-items'

/** The slice of the Prisma client the counts use, so tests can supply a fake. */
export type WorkCountDb = {
  salesOrder: { count(args: { where: ReturnType<typeof buildSalesOrderListWhere> }): Promise<number> }
  stockCount: { count(args: { where: ReturnType<typeof stockCountStatusWhere> }): Promise<number> }
}

export const WORK_COUNT_QUERIES: Record<WorkItemKey, (db: WorkCountDb) => Promise<number>> = {
  ordersToAllocate: (db) => db.salesOrder.count({ where: buildSalesOrderListWhere({ statuses: SALES_TO_ALLOCATE_STATUSES }) }),
  ordersToShip: (db) => db.salesOrder.count({ where: buildSalesOrderListWhere({ statuses: SALES_TO_SHIP_STATUSES }) }),
  stockCountsInProgress: (db) => db.stockCount.count({ where: stockCountStatusWhere('IN_PROGRESS') }),
}

/** Only the queues the role can open are counted at all; empty queues are left out. Never cached: the list behind a link is not. */
export async function loadWorkRows(db: WorkCountDb, role: string): Promise<WorkRow[]> {
  const rows = await Promise.all(workItemsForRole(role).map(async (item) => ({ ...item, count: await WORK_COUNT_QUERIES[item.key](db) })))
  return rows.filter((row) => row.count > 0)
}
