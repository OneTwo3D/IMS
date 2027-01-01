import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * The dashboard's work queues against a real database: each count selects the same records as the list behind its link, read
 * through the list's own action. The database is shared, so every count is narrowed to the rows made here.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/dashboard-needs-attention.test.ts would have been skipped')
}

const session = async () => ({ user: { id: 'u1', role: 'ADMIN' } })
mock.module('@/lib/auth/server', {
  namedExports: { requirePermission: session, requireInternalUser: session, requireAuth: session, requireFreshPermission: session, freshAuthFailureResult: () => null },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

test('a work queue counts what its link lists', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { getSalesOrders } = await import('@/app/actions/sales')
  const { getStockCounts } = await import('@/app/actions/stock-counts')
  const { filterCountsByStatus, parseStockCountListFilter } = await import('@/lib/domain/inventory/stock-count-plan')
  const { loadWorkRows } = await import('@/lib/domain/needs-attention/work-counts')
  const { WORK_ITEMS } = await import('@/lib/domain/needs-attention/work-items')

  const RUN = `NA-${process.pid}-${randomUUID().slice(0, 8)}`
  const warehouse = await db.warehouse.create({ data: { code: RUN, name: RUN, type: 'STANDARD' }, select: { id: true } })
  // Far in the future, so these are on the first page of the newest-first order list whatever else the database holds.
  const createdAt = new Date('2199-01-01T00:00:00Z')
  const order = (suffix: string, status: 'PROCESSING' | 'ALLOCATED' | 'PICKING' | 'PACKING' | 'SHIPPED' | 'ON_HOLD', archived = false) =>
    db.salesOrder.create({ data: { orderNumber: `${RUN}-${suffix}`, status, archived, createdAt, currency: 'GBP', subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1, fxRateToBase: 1 }, select: { id: true } })
  const orders = await Promise.all([
    order('P1', 'PROCESSING'), order('P2', 'PROCESSING'), order('PX', 'PROCESSING', true),
    order('A', 'ALLOCATED'), order('PI', 'PICKING'), order('PA', 'PACKING'), order('SH', 'SHIPPED'), order('H', 'ON_HOLD'),
  ])
  const count = (suffix: string, status: 'DRAFT' | 'IN_PROGRESS' | 'COMPLETED', at: Date) =>
    db.stockCount.create({ data: { reference: `${RUN}-${suffix}`, warehouseId: warehouse.id, status, createdAt: at }, select: { id: true } })
  // One in progress far older than anything the newest-first list page holds.
  const counts = await Promise.all([
    count('OLD', 'IN_PROGRESS', new Date('1999-01-01T00:00:00Z')), count('NEW', 'IN_PROGRESS', createdAt), count('D', 'DRAFT', createdAt), count('C', 'COMPLETED', createdAt),
  ])
  t.after(async () => {
    await db.salesOrder.deleteMany({ where: { id: { in: orders.map((o) => o.id) } } })
    await db.stockCount.deleteMany({ where: { warehouseId: warehouse.id } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
  })

  const mineOrders = new Set(orders.map((o) => o.id))
  const mineCounts = new Set(counts.map((c) => c.id))
  const rows = await loadWorkRows({
    salesOrder: { count: ({ where }) => db.salesOrder.count({ where: { AND: [where, { id: { in: [...mineOrders] } }] } }) },
    stockCount: { count: ({ where }) => db.stockCount.count({ where: { AND: [where, { id: { in: [...mineCounts] } }] } }) },
  }, 'ADMIN')
  const counted = Object.fromEntries(rows.map((row) => [row.key, row.count]))

  const param = (key: string) => new URL(WORK_ITEMS.find((item) => item.key === key)!.href, 'http://x').searchParams.get('status')!
  const listedOrders = async (key: string) => (await getSalesOrders({ status: param(key) })).rows.filter((row) => mineOrders.has(row.id)).length
  // A page of one: the older count in progress must still be on the list.
  const listedCounts = filterCountsByStatus(await getStockCounts(1), parseStockCountListFilter(param('stockCountsInProgress'))).filter((row) => mineCounts.has(row.id))

  assert.deepEqual(counted, { ordersToAllocate: 2, ordersToShip: 3, stockCountsInProgress: 2 })
  assert.equal(await listedOrders('ordersToAllocate'), counted.ordersToAllocate)
  assert.equal(await listedOrders('ordersToShip'), counted.ordersToShip)
  assert.equal(listedCounts.length, counted.stockCountsInProgress)
})
