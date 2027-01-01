import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/** THE SALES LIST'S SORT COVERS EVERY ORDER, NOT THE PAGE SHOWN, AGAINST A REAL POSTGRES: each sort key is a query Prisma accepts. */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'sls-op-1', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'sls-op-1', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'sls-op-1' } }),
    freshAuthFailureResult: () => null,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

test('sorting is done over the whole list, with blanks last and no order on two pages', { skip }, async () => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('../../lib/db/index.ts')
  const { getSalesOrders } = await import('../../app/actions/sales.ts')
  const { SO_SORT_FIELDS } = await import('../../lib/domain/lists/order-list-query.ts')
  const tag = `SLS${randomUUID().slice(0, 8).toUpperCase()}`
  // 53 orders: more than a page. Totals run against creation order, three of them tie, and one has no customer.
  const total = (i: number) => (i < 3 ? 999 : 60 - i)
  await db.salesOrder.createMany({
    data: Array.from({ length: 53 }, (_, i) => ({
      orderNumber: `${tag}-${String(i).padStart(2, '0')}`, customerName: i === 10 ? null : `Name ${String(i).padStart(2, '0')}`,
      status: 'PROCESSING' as const, currency: 'GBP', fxRateToBase: 1, subtotalForeign: 0, subtotalBase: 0, taxForeign: 0, taxBase: 0,
      totalForeign: total(i), totalBase: total(i), createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
    })),
  })
  try {
    const page = (params: Record<string, unknown>) => getSalesOrders({ q: tag, ...params })
    const all = async (params: Record<string, unknown>) => [...(await page({ ...params, page: 1 })).rows, ...(await page({ ...params, page: 2 })).rows]

    const byTotal = await all({ sort: 'total', dir: 'asc' })
    assert.equal(new Set(byTotal.map((r) => r.id)).size, 53, 'no order is repeated or lost between the pages')
    assert.deepEqual(byTotal.map((r) => r.totalBase), byTotal.map((r) => r.totalBase).toSorted((a, b) => a - b))
    assert.equal(byTotal[0]!.totalBase, 8, 'the smallest total is on page 1 although it is the newest order but for none')
    assert.deepEqual(byTotal.slice(-3).map((r) => r.totalBase), [999, 999, 999])

    for (const dir of ['asc', 'desc']) {
      const byCustomer = await all({ sort: 'customer', dir })
      assert.equal(byCustomer.at(-1)!.customerName, null, `a blank customer is last (${dir})`)
    }
    for (const sort of SO_SORT_FIELDS) {
      const rows = await all({ sort, dir: 'desc' })
      assert.equal(new Set(rows.map((r) => r.id)).size, 53, sort)
    }
  } finally {
    await db.salesOrder.deleteMany({ where: { orderNumber: { startsWith: tag } } })
    await db.$disconnect()
  }
})
