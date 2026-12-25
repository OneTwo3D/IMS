import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * The AR aging scan's real query against a real database: read in pages by id, only the orders still owing count toward the row limit,
 * and the figures do not depend on the page size. Dated in 1999 so no other test's orders are in range. Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/ar-aging-paged-scan.test.ts would have been skipped.')
}

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const mod = await import('../../lib/domain/finance/finance-period-analytics')
  return { db, mod }
}

test('[db] AR aging: settled orders do not count toward the row limit and paging changes no figure', { skip }, async (t) => {
  const { db, mod } = await load()
  const name = `AR-${randomUUID().slice(0, 8)}`
  const at = new Date('1999-05-01T10:00:00Z')
  const mkOrder = (paid: string) => db.salesOrder.create({
    data: {
      orderNumber: `AR-${randomUUID().slice(0, 8)}`, status: 'PROCESSING', accountingInvoiceId: `inv-${randomUUID()}`, customerName: name, currency: 'GBP', fxRateToBase: '1',
      subtotalForeign: '100', totalForeign: '100', subtotalBase: '100', taxBase: '0', totalBase: '100', invoicedAt: at,
      ...(paid === '0' ? {} : { payments: { create: [{ amount: paid, currency: 'GBP', paidAt: at }] } }),
    },
    select: { id: true },
  })
  const ids: string[] = []
  t.after(async () => {
    await db.payment.deleteMany({ where: { orderId: { in: ids } } })
    await db.salesOrder.deleteMany({ where: { id: { in: ids } } })
  })
  for (const paid of ['100', '100', '100', '100', '100', '40', '130']) ids.push((await mkOrder(paid)).id)

  const run = (pageSize: number) => mod.getArAgingReport({ dateTo: '1999-12-31' }, { deps: { baseCurrency: async () => 'GBP', arScan: { rowLimit: 1, pageSize } } })
  // Page sizes that split the orders unevenly, end exactly on a page boundary, and take everything at once.
  const reports = [await run(2), await run(7), await run(1000)]
  for (const report of reports) {
    assert.equal(report.totals.outstandingBase, '60')
    assert.equal(report.totals.creditBalanceBase, '30')
    assert.deepEqual(report.rows.map((row) => [row.partyName, row.documentCount]), [[name, 1]])
    assert.deepEqual(report.rows, reports[0]!.rows)
    assert.deepEqual(report.notices, reports[0]!.notices)
  }
})
