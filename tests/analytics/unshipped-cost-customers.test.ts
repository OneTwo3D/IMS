import assert from 'node:assert/strict'
import test from 'node:test'
import { book, fakeDb, type FakeLine, type FakeOrder } from './unshipped-cost-fixture'
import { getCustomerAnalyticsReport, type SalesFulfillmentAnalyticsClient } from '@/lib/domain/sales/sales-fulfillment-analytics'

/** Customer Mix measures by order date, so units not shipped yet are estimated there too. */

const NOW = new Date('2026-12-15T12:00:00Z')
const line = (id: string, productId: string, over: Partial<FakeLine> = {}): FakeLine => ({ id, productId, qty: 2, totalBase: 100, cogsBase: null, ...over })
const order = (id: string, lines: FakeLine[], over: Partial<FakeOrder> = {}): FakeOrder => ({ id, createdAt: NOW, lines, ...over })

async function report() {
  const reads = fakeDb as unknown as { salesOrder: { findMany: (args: unknown) => Promise<Array<Record<string, unknown> & { lines: Array<Record<string, unknown> & { productId: string }> }>> } }
  const client = {
    ...fakeDb,
    salesOrder: {
      findMany: async (args: unknown) => (await reads.salesOrder.findMany(args)).map((row) => ({
        ...row, taxBase: 0, lines: row.lines.map((l) => ({ ...l, taxBase: 0, product: { id: l.productId, sku: l.productId, name: l.productId, type: book.products[l.productId]?.type ?? 'SIMPLE', category: null } })),
      })),
    },
    cogsEntry: { findMany: async () => [] },
  } as unknown as SalesFulfillmentAnalyticsClient
  return getCustomerAnalyticsReport({ dateFrom: '2026-12-01', dateTo: '2026-12-31' }, { client, now: () => NOW, baseCurrency: async () => 'GBP' })
}

test.beforeEach(() => {
  book.products = { a: {}, b: {} }
  book.layers = [{ productId: 'a', remainingQty: 10, unitCostBase: 20 }]
})

test('an unshipped order is estimated instead of withholding the profit', async () => {
  book.orders = [order('open', [line('l1', 'a')])]
  const { totals, notices } = await report()
  assert.equal(Number(totals.grossProfitBase), 60)
  assert.ok(notices.includes('Includes estimated cost for 1 order not shipped yet.'), notices.join('\n'))
})

test('an order with no known cost is left out of the profit and counted', async () => {
  book.orders = [order('open', [line('l1', 'a')]), order('unknown', [line('l2', 'b')])]
  const { totals, rows, notices } = await report()
  assert.equal(Number(totals.netRevenueBase), 200)
  assert.equal(Number(totals.netRevenueExVatBase), 100)
  assert.equal(Number(totals.grossProfitBase), 60)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.costEvidence, 'complete')
  assert.ok(notices.includes('Includes estimated cost for 1 order not shipped yet. 1 order left out: no cost known.'), notices.join('\n'))
})
