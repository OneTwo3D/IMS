import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * A REFUND'S RELIEF WRITTEN DOWN AT DISCHARGE AFTER A TRIM NETTED IT MUST NOT STRAND THE TRIM'S SHORTFALL.
 *
 * While refund R owes its accounting, a re-allocation trim nets R's recorded relief (credits less, expecting R's retry to credit the rest).
 * If the reversal posting type is switched off before R's retry, the discharge writes the relief to 0 and no journal will ever exist. Nothing
 * credited what the trim held back, and an order that simply ships and completes has no later whole-open-debit reversal. The discharge files the
 * shortfall as an outstanding Allocated reversal row on the order (cleared when a whole-open reversal queues or finds nothing open) and an Activity
 * entry (whenever a non-zero relief is written down, with or without a trim). Proved against the real discharge and the real inbox; the paths:
 *   1 relief written down, trim capped / credited 0 / no trim   -> row + activity filed, relief 0
 *   2 zero relief (control)                                    -> nothing filed
 *   3 the relief was NOT written down (journal queued)         -> nothing filed
 *   4 the later whole-open reversal clears the row (no stale row for the nightly retry / cancel to leave behind)
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1 (`npm run test:concurrency`).
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

async function deps() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const [{ db }, discharge, inbox] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/domain/sales/refund-accounting-discharge.ts'),
    import('../../lib/domain/accounting/posting-refusal-inbox.ts'),
  ])
  return { db, discharge, inbox }
}

async function seed(d: Awaited<ReturnType<typeof deps>>, opts: { capped: boolean; basis: 'INVOICE' | null }) {
  const { Prisma } = await import('../../app/generated/prisma/client.ts')
  const { db } = d
  const n = (v: string) => new Prisma.Decimal(v)
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `KIAH-${randomUUID().slice(0, 8)}`, status: 'COMPLETED', currency: 'GBP', fxRateToBase: n('1'),
      subtotalForeign: n('100'), totalForeign: n('100'), subtotalBase: n('100'), taxBase: n('0'), totalBase: n('100'),
      pricesIncludeVat: false, taxRatePercent: n('0'), allocationBatchAmount: n('100'),
      ...(opts.basis ? { revenueDeferralBasis: opts.basis } : {}),
    },
    select: { id: true },
  })
  const refund = await db.salesOrderRefund.create({
    data: { orderId: order.id, totalForeign: n('10'), totalBase: n('10'), accountingRetryRequired: true, allocatedReliefAmount: n('60'), unearnedReversedAmount: n('60') },
    select: { id: true },
  })
  if (opts.capped) {
    await db.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: order.id, action: 'allocation_reversal_capped', tag: 'accounting', level: 'WARNING', description: 'capped (fixture)' } })
  }
  return { orderId: order.id, refundId: refund.id }
}

async function cleanup(d: Awaited<ReturnType<typeof deps>>, ids: { orderId: string; refundId: string }) {
  const { db } = d
  await db.accountingPostingRefusal.deleteMany({ where: { referenceId: ids.orderId } }).catch(() => {})
  await db.activityLog.deleteMany({ where: { entityId: ids.orderId } }).catch(() => {})
  await db.salesOrderRefund.deleteMany({ where: { orderId: ids.orderId } }).catch(() => {})
  await db.salesOrder.delete({ where: { id: ids.orderId } }).catch(() => {})
}

const never = (refundId: string) => ({ decidedNeverToPost: [{ type: 'UNEARNED_REV_REVERSAL' as const, referenceType: 'SalesOrderRefund', referenceId: refundId }], pinnedConnector: 'xero' })
const queued = { decidedNeverToPost: [], pinnedConnector: 'xero' }

async function filed(d: Awaited<ReturnType<typeof deps>>, orderId: string) {
  return d.db.accountingPostingRefusal.findMany({ where: { type: 'ALLOCATION_REVERSAL', referenceType: 'SalesOrder', referenceId: orderId, resolvedAt: null }, select: { scope: true, kind: true } })
}
async function activity(d: Awaited<ReturnType<typeof deps>>, orderId: string) {
  return d.db.activityLog.count({ where: { entityId: orderId, action: 'refund_relief_written_down' } })
}

for (const basis of ['INVOICE', null] as const) {
  test(`kiah ${basis ?? 'non-invoice'}: relief written down after a capped trim files the shortfall, and a whole-open reversal clears it`, { skip: !RUN }, async (t) => {
    const d = await deps()
    const ids = await seed(d, { capped: true, basis })
    t.after(() => cleanup(d, ids))
    const result = await d.discharge.dischargeRefundAccountingObligation(d.db, ids.refundId, never(ids.refundId))
    assert.deepEqual(result, { discharged: true, reliefWrittenDown: true })
    const refund = await d.db.salesOrderRefund.findUniqueOrThrow({ where: { id: ids.refundId }, select: { allocatedReliefAmount: true, accountingRetryRequired: true } })
    assert.equal(Number(refund.allocatedReliefAmount), 0)
    assert.equal(refund.accountingRetryRequired, false)
    const rows = await filed(d, ids.orderId)
    console.log(`kiah ${basis}: rows=${JSON.stringify(rows)}`)
    assert.equal(rows.length, 1, 'the held-back shortfall is on the order as an outstanding Allocated reversal')
    assert.equal(rows[0].scope, d.discharge.REFUND_RELIEF_SHORTFALL_SCOPE(ids.refundId))
    assert.equal(rows[0].kind, 'allocation_reversal_trim', 'site-named, no hand-post kind on any revenue basis')
    assert.equal(await activity(d, ids.orderId), 1)
    // The whole-open reversal (nightly retry, cancel, close, refund) clears it: no stale row.
    await d.inbox.clearOrderAllocatedReversalRefusals(d.db as never, ids.orderId, { resolution: 'queued' })
    assert.equal((await filed(d, ids.orderId)).length, 0)
  })
}

for (const [name, opts] of [['the trim credited 0 (no capped entry at all)', { capped: false, basis: 'INVOICE' as const }], ['no trim happened and the order simply completes', { capped: false, basis: null }]] as const) {
  test(`kiah: ${name}: a written-down relief still files the row (detection does not depend on a trim)`, { skip: !RUN }, async (t) => {
    const d = await deps()
    const ids = await seed(d, opts)
    t.after(() => cleanup(d, ids))
    const result = await d.discharge.dischargeRefundAccountingObligation(d.db, ids.refundId, never(ids.refundId))
    assert.deepEqual(result, { discharged: true, reliefWrittenDown: true })
    assert.equal((await filed(d, ids.orderId)).length, 1)
    assert.equal(await activity(d, ids.orderId), 1)
  })
}

test('kiah: a zero recorded relief files nothing (nothing was written down)', { skip: !RUN }, async (t) => {
  const d = await deps()
  const ids = await seed(d, { capped: false, basis: 'INVOICE' })
  t.after(() => cleanup(d, ids))
  await d.db.salesOrderRefund.update({ where: { id: ids.refundId }, data: { allocatedReliefAmount: 0 } })
  await d.discharge.dischargeRefundAccountingObligation(d.db, ids.refundId, never(ids.refundId))
  assert.equal((await filed(d, ids.orderId)).length, 0)
})

test('kiah control: a QUEUED reversal (normal retry) keeps the relief and files nothing', { skip: !RUN }, async (t) => {
  const d = await deps()
  const ids = await seed(d, { capped: true, basis: 'INVOICE' })
  t.after(() => cleanup(d, ids))
  const result = await d.discharge.dischargeRefundAccountingObligation(d.db, ids.refundId, queued)
  assert.deepEqual(result, { discharged: true, reliefWrittenDown: false })
  const refund = await d.db.salesOrderRefund.findUniqueOrThrow({ where: { id: ids.refundId }, select: { allocatedReliefAmount: true } })
  assert.equal(Number(refund.allocatedReliefAmount), 60, 'the retry credits the recorded 60 itself')
  assert.equal((await filed(d, ids.orderId)).length, 0)
  assert.equal(await activity(d, ids.orderId), 0)
})
