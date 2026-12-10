import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * HISTORICAL RECEIVABLES AFTER `paidAt` IS CLEARED, AGAINST A REAL POSTGRES.
 *
 * `SalesOrder.paidAt` is the current state only. Each writer records the change in `sales_order_paid_events` in its own transaction
 * (`recordPaidStateChange`), and `receivableBalance(asOf)` reads "paid at asOf" from that history. Rows are written here the way the
 * writers write them (the write and the event in one transaction, through the real helper) and read back through the production select.
 *
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1: `npm run test:concurrency`.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

async function loadDb() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  return db
}

const d = (s: string) => new Date(`${s}T12:00:00.000Z`)

test('paid then cleared: before the clear reads paid, after reads unpaid; re-paid reads paid again; no history falls back', { skip: !RUN }, async (t) => {
  const db = await loadDb()
  const { recordPaidStateChange, PAID_EVENTS_SELECT } = await import('@/lib/domain/sales/paid-history')
  const { receivableBalance } = await import('@/lib/domain/sales/receivable-balance')
  const tag = randomUUID()
  const mk = (id: string, paidAt: Date | null) => db.salesOrder.create({
    data: { id, status: 'SHIPPED', currency: 'GBP', subtotalForeign: '100', totalForeign: '100', subtotalBase: '100', totalBase: '100', paidAt },
  })
  const ids = { cleared: `PH-cleared-${tag}`, repaid: `PH-repaid-${tag}`, legacy: `PH-legacy-${tag}`, legacyCleared: `PH-legacyc-${tag}`, noop: `PH-noop-${tag}` }
  t.after(async () => { await db.salesOrder.deleteMany({ where: { id: { in: Object.values(ids) } } }) })

  const balanceAt = async (id: string, asOf: Date) => {
    const o = await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { totalBase: true, totalForeign: true, currency: true, paidAt: true, paidEvents: PAID_EVENTS_SELECT, payments: true } })
    return receivableBalance(o, asOf).balance
  }
  const write = (id: string, previousPaidAt: Date | null, paidAt: Date | null, source: string) => db.$transaction(async (tx) => {
    await tx.salesOrder.update({ where: { id }, data: { paidAt } })
    await recordPaidStateChange(tx, { orderId: id, previousPaidAt, paidAt, source })
  })

  // paid on 1 Mar, cleared (reversal) later: the order is a 100 receivable after the clear and settled before it.
  await mk(ids.cleared, null)
  await write(ids.cleared, null, d('2026-03-01'), 'payment-poller')
  assert.equal(await balanceAt(ids.cleared, d('2026-03-10')), 0)
  await new Promise((r) => setTimeout(r, 20))
  await write(ids.cleared, d('2026-03-01'), null, 'payment-poller-reversal')
  const clearedAt = (await db.salesOrderPaidEvent.findMany({ where: { orderId: ids.cleared }, orderBy: { id: 'desc' }, take: 1 }))[0]!
  assert.equal(clearedAt.paidAt, null)
  assert.equal(clearedAt.previousPaidAt?.toISOString(), d('2026-03-01').toISOString())
  assert.equal(await balanceAt(ids.cleared, d('2026-03-10')), 0, 'a date before the clear still sees it paid')
  assert.equal(await balanceAt(ids.cleared, new Date(clearedAt.effectiveAt.getTime() + 1000)), 100, 'after the clear it is unpaid')
  assert.equal(await balanceAt(ids.cleared, d('2026-02-01')), 100, 'before the paid date it was unpaid')

  // paid, cleared, paid again with a BACKDATED paid date: the re-pay wins from the moment it was written on.
  await mk(ids.repaid, null)
  await write(ids.repaid, null, d('2026-03-01'), 'add-payment')
  await new Promise((r) => setTimeout(r, 20))
  await write(ids.repaid, d('2026-03-01'), null, 'delete-payment')
  await new Promise((r) => setTimeout(r, 20))
  await write(ids.repaid, null, d('2026-03-05'), 'add-payment')
  assert.equal(await balanceAt(ids.repaid, d('2026-03-03')), 0)
  assert.equal(await balanceAt(ids.repaid, new Date(Date.now() + 60_000)), 0, 'now: paid again')
  assert.equal(await balanceAt(ids.repaid, d('2026-02-01')), 100)

  // no history rows (written before the table existed): today's behaviour, the current paidAt.
  await mk(ids.legacy, d('2026-03-01'))
  assert.equal(await db.salesOrderPaidEvent.count({ where: { orderId: ids.legacy } }), 0)
  assert.equal(await balanceAt(ids.legacy, d('2026-03-10')), 0)
  assert.equal(await balanceAt(ids.legacy, d('2026-02-01')), 100)

  // paid BEFORE the history existed, cleared after: the first event's previousPaidAt carries the earlier state, no backfill needed.
  await mk(ids.legacyCleared, d('2026-03-01'))
  await write(ids.legacyCleared, d('2026-03-01'), null, 'mark-paid')
  assert.equal(await balanceAt(ids.legacyCleared, d('2026-03-10')), 0)
  assert.equal(await balanceAt(ids.legacyCleared, d('2026-02-01')), 100)
  assert.equal(await balanceAt(ids.legacyCleared, new Date(Date.now() + 60_000)), 100)

  // an unchanged paid date writes no event.
  await mk(ids.noop, d('2026-03-01'))
  await write(ids.noop, d('2026-03-01'), d('2026-03-01'), 'wc-order-update')
  assert.equal(await db.salesOrderPaidEvent.count({ where: { orderId: ids.noop } }), 0)

  // the history is deleted with its order (cascade), so deleting an order is not blocked by it.
  await db.salesOrder.delete({ where: { id: ids.cleared } })
  assert.equal(await db.salesOrderPaidEvent.count({ where: { orderId: ids.cleared } }), 0)
})
