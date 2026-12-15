import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE ONE-OFF BACKFILL OF LEGACY CHARGEBACK HOLD STAMPS, AGAINST A REAL POSTGRES. A hold made before holds were stamped (no stamp, no withdrawal report) is stamped once at its removal's creation time, marked
 * as backfilled; modern stamped holds and legacy holds with a report are not touched; a re-run writes nothing; a later stamped hold does not move the clock; and the stall alert says "since no earlier than".
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db). Every row is removed by recorded id.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/chargeback-hold-backfill.test.ts would have been skipped.')
}

const HOUR = 3_600_000

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const clock = await import('../../lib/domain/accounting/chargeback-hold-clock')
  const poller = await import('../../lib/connectors/xero/payment-poller')
  return { db, ...clock, poller }
}

test('[db] legacy holds are stamped once, marked backfilled, never moved by a later stamp; the alert says "since no earlier than"', { skip }, async (t) => {
  const { db, planChargebackHoldBackfill, applyChargebackHoldBackfill, readChargebackHoldClock, poller } = await load()
  const run = randomUUID().slice(0, 8)
  const orderIds: string[] = []
  const userIds: string[] = []
  t.after(async () => {
    await db.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {})
    await db.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {})
    await db.activityLog.deleteMany({ where: { entityId: { in: orderIds } } }).catch(() => {})
    await db.paymentRemovalReconciliation.deleteMany({ where: { orderId: { in: orderIds } } }).catch(() => {})
    await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } }).catch(() => {})
  })
  const now = new Date()
  const ago = (hours: number) => new Date(now.getTime() - hours * HOUR)
  const mkOrder = async (name: string, removalAt: Date) => {
    const id = `so-hold-${name}-${run}`
    orderIds.push(id)
    await db.salesOrder.create({ data: { id, orderNumber: `IMSTEST-${name}-${run}`, status: 'SHIPPED', currency: 'GBP', subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1, customerEmail: 'x@example.test', billingAddress: {}, shippingAddress: {} } })
    await db.paymentRemovalReconciliation.create({ data: { orderId: id, connector: 'xero', accountingInvoiceId: `inv-${id}`, kind: 'REMOVED', amountForeign: 1, recordedPaidForeign: 1, ledgerPaidForeign: 0, documentTotalForeign: 1, shortfallBeforeForeign: 0, shortfallAfterForeign: 1, currency: 'GBP', ledgerAction: 'WITHDRAWN_FOR_CHARGEBACK', createdAt: removalAt } })
    return id
  }
  const log = (orderId: string, action: string, createdAt: Date, description: string) => db.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: orderId, action, tag: 'accounting', description, createdAt } })

  const legacy = await mkOrder('legacy', ago(120)) // no stamp, no report
  const modern = await mkOrder('modern', ago(120))
  await log(modern, 'payment_removal_held_for_chargeback', ago(10), '1 removal(s) held.')
  const reported = await mkOrder('reported', ago(120))
  await log(reported, 'payment_removal_credit_note_withdrawn', ago(100), 'The credit note was withdrawn AHEAD of the chargeback.')
  const mine = [legacy, modern, reported]

  assert.equal((await readChargebackHoldClock(db, legacy))?.source, 'removal-record')
  const plan = (await planChargebackHoldBackfill(db)).filter((i) => mine.includes(i.orderId))
  assert.deepEqual(plan.map((i) => i.orderId), [legacy], 'only the hold resting on the fallback is planned')
  assert.equal(plan[0].stampAt.getTime(), ago(120).getTime(), 'dated at the removal record')

  // Dry run (planning) wrote nothing.
  assert.equal(await db.activityLog.count({ where: { entityId: legacy, action: 'payment_removal_held_for_chargeback' } }), 0)

  assert.deepEqual(await applyChargebackHoldBackfill(db as never, plan), [legacy])
  const stamp = await db.activityLog.findFirstOrThrow({ where: { entityId: legacy, action: 'payment_removal_held_for_chargeback' } })
  assert.match(stamp.description ?? '', /Backfilled:/)
  assert.equal(stamp.createdAt.getTime(), ago(120).getTime())
  assert.deepEqual(await applyChargebackHoldBackfill(db as never, plan), [], 'idempotent: a re-run stamps nothing')
  assert.deepEqual((await planChargebackHoldBackfill(db)).filter((i) => mine.includes(i.orderId)), [])
  assert.equal(await db.activityLog.count({ where: { entityId: { in: [modern, reported] }, description: { contains: 'Backfilled:' } } }), 0, 'modern and reported holds untouched')

  // A later stamped hold on the same order does not move the clock.
  const before = await readChargebackHoldClock(db, legacy)
  await log(legacy, 'payment_removal_held_for_chargeback', ago(2), '1 removal(s) held.')
  const after = await readChargebackHoldClock(db, legacy)
  assert.equal(after?.since.getTime(), before?.since.getTime())
  assert.equal(after?.estimated, true)
  assert.equal((await readChargebackHoldClock(db, modern))?.estimated, false)

  // The alert for the estimated clock says "since no earlier than"; the exact one keeps the 72-hour wording.
  const admin = await db.user.create({ data: { email: `hold-${run}@example.test`, name: 'hold admin', passwordHash: 'x', role: 'ADMIN', active: true }, select: { id: true } })
  userIds.push(admin.id)
  await poller.reportStalledPendingChargebacks(now, 500)
  const alerts = await db.notification.findMany({ where: { userId: admin.id, title: 'A removal is waiting too long for its chargeback' }, select: { message: true } })
  const forOrder = (n: string) => alerts.filter((a) => a.message.includes(`IMSTEST-${n}-${run}`)).map((a) => a.message)
  assert.equal(forOrder('legacy').length, 1)
  assert.match(forOrder('legacy')[0], /since no earlier than \d{4}-\d{2}-\d{2}/)
  assert.doesNotMatch(forOrder('legacy')[0], /more than 72 hours ago/)
})
