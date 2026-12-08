import '../helpers/xero-attested.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE LIVE OPERATOR EXIT FOR A ROW QUEUED BEFORE THE CUT-OFF, AGAINST A REAL DATABASE.
 *
 * Rows are seeded under one order; the plan reads them, the apply closes only the eligible ones as CANCELLED / OPERATOR_ASSERTION with
 * an activity-log entry in the same transaction, and refuses anything with a sign it may have been sent. Nothing contacts Xero.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 *
 * Named mutations (each shown red, restored from a copy):
 *  r  evidence-not-reread  apply trusts the plan's verdict instead of re-reading the row: the "gained a document id after the plan" arm goes red
 *  s  audit-outside-tx     the activity entry is written after the commit: the atomicity arm goes red
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/pre-cutoff-row-exit.test.ts would have been skipped.')
}

const DAY = 86_400_000
const FLOOR = new Date(Date.now() - DAY)
const BEFORE = new Date(Date.now() - 3 * DAY)
const AFTER = new Date(Date.now() - 60_000)
const STALE = new Date(Date.now() - 3 * 60 * 60_000)

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db/index.ts')
  const mod = await import('../../lib/domain/accounting/pre-cutoff-row-exit.ts')
  return { db, mod }
}
type Loaded = Awaited<ReturnType<typeof load>>

async function seed(l: Loaded) {
  const run = randomUUID().slice(0, 8)
  const batchRef = `A1-pcx-${run}`
  const order = await l.db.salesOrder.create({
    data: {
      orderNumber: `PCX-${run}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: '1',
      subtotalForeign: '100', totalForeign: '100', subtotalBase: '100', taxBase: '0', totalBase: '100', revenueDeferredBatchRef: batchRef,
    },
    select: { id: true },
  })
  const row = (data: Record<string, unknown>) => l.db.accountingSyncLog.create({
    data: { connector: 'xero', referenceType: 'SalesOrder', referenceId: order.id, payload: { date: '2026-11-01', lines: [] }, createdAt: BEFORE, attemptStampingCustodyAt: BEFORE, ...data } as never,
    select: { id: true },
  })
  return { run, batchRef, orderId: order.id, row }
}

async function cleanup(l: Loaded, fx: { orderId: string; batchRef: string }) {
  const ids = (await l.db.accountingSyncLog.findMany({ where: { OR: [{ referenceId: { startsWith: fx.orderId } }, { referenceId: fx.batchRef }] }, select: { id: true } })).map((r: { id: string }) => r.id)
  await l.db.activityLog.deleteMany({ where: { entityId: { in: ids } } })
  await l.db.accountingEvent.deleteMany({ where: { sourceEntityId: { in: [fx.orderId, fx.batchRef] } } }).catch(() => undefined)
  await l.db.accountingSyncLog.deleteMany({ where: { id: { in: ids } } })
  await l.db.salesOrder.deleteMany({ where: { id: fx.orderId } })
}

test('[db] closing: only rows PROVEN never sent are closed (PENDING never claimed; the batch row only with --include-batch), with the prior failure evidence kept in the audit; everything else is refused', { skip }, async (t) => {
  const l = await load()
  const fx = await seed(l)
  t.after(() => cleanup(l, fx))
  const pending = await fx.row({ type: 'SALES_INVOICE', status: 'PENDING' })
  const abandoned = await fx.row({ type: 'SALES_INVOICE_UPDATE', status: 'PENDING', errorMessage: 'held: outbound writes are held' })
  const batch = await l.db.accountingSyncLog.create({
    data: { connector: 'xero', type: 'DAILY_BATCH_REVENUE_DEFERRAL', status: 'PENDING', referenceType: 'DailyBatch', referenceId: fx.batchRef, payload: { date: '2026-11-01', lines: [] }, createdAt: BEFORE, attemptStampingCustodyAt: BEFORE } as never,
    select: { id: true },
  })
  const unproven = await fx.row({ type: 'SALES_INVOICE', status: 'FAILED', attemptRevision: 2, retryCount: 3, errorMessage: 'number fence' })
  const numbered = await fx.row({ type: 'SALES_INVOICE', status: 'FAILED', attemptRevision: 1, attemptedInvoiceNumber: 'INV-0042' })
  const posted = await fx.row({ type: 'SALES_INVOICE', status: 'FAILED', externalTransactionId: `INV-${fx.run}` })
  const fresh = await fx.row({ type: 'SALES_INVOICE', status: 'PENDING', createdAt: AFTER })

  const plain = await l.mod.planPreCutoffExit(l.db, { orderId: fx.orderId }, { floor: FLOOR })
  assert.ok(!plain.items.some((i: { id: string }) => i.id === batch.id), 'the batch-level row is not offered from --order without --include-batch')
  const plan = await l.mod.planPreCutoffExit(l.db, { orderId: fx.orderId, includeBatch: true }, { floor: FLOOR })
  const verdict = (id: string) => plan.items.find((i: { id: string }) => i.id === id)?.verdict.eligible
  assert.equal(verdict(pending.id), true)
  assert.equal(verdict(abandoned.id), true)
  assert.equal(verdict(batch.id), true)
  for (const id of [unproven.id, numbered.id, posted.id, fresh.id]) assert.equal(verdict(id), false, id)
  assert.match(plan.items.find((i: { id: string }) => i.id === batch.id)!.subject, /batch-level: closing it releases the coupon back-fill for 1 order\(s\)/)

  const outcomes = await l.mod.applyPreCutoffExit(l.db, plan, { by: 'Jan', reason: 'incumbent owns November', floor: FLOOR })
  const byId = new Map(outcomes.map((o: { id: string; result: string }) => [o.id, o.result]))
  for (const id of [pending.id, abandoned.id, batch.id]) assert.equal(byId.get(id), 'closed')
  for (const id of [unproven.id, numbered.id, posted.id, fresh.id]) assert.equal(byId.get(id), 'refused')

  for (const id of [pending.id, abandoned.id, batch.id]) {
    const after = await l.db.accountingSyncLog.findUniqueOrThrow({ where: { id } })
    assert.equal(after.status, 'CANCELLED')
    assert.equal(after.settlementBasis, 'OPERATOR_ASSERTION')
    assert.equal(after.abandonedBeforeRemoteCall, true)
    assert.equal(after.externalTransactionId, null)
    assert.match(after.errorMessage ?? '', /Closed by operator Jan[\s\S]*incumbent owns November/)
    assert.equal((await l.db.activityLog.findMany({ where: { entityId: id, action: 'accounting_sync_row_pre_cutoff_closed' } })).length, 1)
  }
  const afterAbandoned = await l.db.accountingSyncLog.findUniqueOrThrow({ where: { id: abandoned.id } })
  assert.match(afterAbandoned.errorMessage ?? '', /Prior error: held: outbound writes are held/, 'the failure text is kept on the row')
  const audit = await l.db.activityLog.findFirstOrThrow({ where: { entityId: abandoned.id, action: 'accounting_sync_row_pre_cutoff_closed' } })
  const meta = audit.metadata as Record<string, unknown>
  assert.equal(meta.priorErrorMessage, 'held: outbound writes are held')
  assert.equal(meta.priorRetryCount, 0)
  assert.equal(meta.priorAttemptRevision, 0)
  assert.equal(meta.priorStatus, 'PENDING')
  assert.equal(afterAbandoned.attemptRevision, 1, 'the attempt identity moved')
  for (const untouched of [unproven.id, numbered.id, posted.id, fresh.id]) {
    assert.notEqual((await l.db.accountingSyncLog.findUniqueOrThrow({ where: { id: untouched } })).status, 'CANCELLED')
  }

  // The back-fill reads the closed batch as one IMS never posted, from the real rows.
  const { readWcCouponShadowedDeferralBatches } = await import('../../lib/connectors/woocommerce/sync/coupon-discount-backfill.ts')
  assert.equal((await readWcCouponShadowedDeferralBatches(l.db, [fx.batchRef])).get(fx.batchRef), 'OPERATOR_CLOSED')

  // Without the durable close record the same rows read as posted.
  await l.db.activityLog.deleteMany({ where: { entityId: batch.id, action: 'accounting_sync_row_pre_cutoff_closed' } })
  assert.equal((await readWcCouponShadowedDeferralBatches(l.db, [fx.batchRef])).get(fx.batchRef), undefined)

  // The accounting invariant LOADER reads the closed row (it otherwise loads only live, failed, synced and shadowed rows).
  const { collectAccountingInvariantRows } = await import('../../lib/domain/accounting/invariants.ts')
  const loaded = await collectAccountingInvariantRows(l.db as never)
  assert.ok(loaded.syncLogs.some((log: { id: string }) => log.id === batch.id), 'the loader returns the operator-closed batch row')

  // A daily-batch re-create verdict blocks the closed batch quietly: no "re-post it deliberately" refusal.
  const { dailyBatchRecreateVerdict } = await import('../../lib/connectors/xero/daily-sync.ts')
  const recreate = await dailyBatchRecreateVerdict('DAILY_BATCH_REVENUE_DEFERRAL', fx.batchRef)
  assert.deepEqual(recreate, { blocked: true, refusal: null })
})

test('[db] refusals by row: a document id, a remote attempt and no cut-off at all each leave the row untouched (the create-dispatch marker cannot be seeded: a trigger strips it on insert; the unit test covers it)', { skip }, async (t) => {
  const l = await load()
  const fx = await seed(l)
  t.after(() => cleanup(l, fx))
  const rows = {
    posted: await fx.row({ type: 'SALES_INVOICE', status: 'FAILED', externalTransactionId: `INV-${fx.run}` }),
    dispatched: await fx.row({ type: 'SALES_INVOICE_UPDATE', status: 'FAILED', remoteAttemptedAt: BEFORE }),
  }
  const remote = await l.db.accountingSyncLog.create({
    data: { connector: 'xero', type: 'DAILY_BATCH_REVENUE_DEFERRAL', status: 'FAILED', referenceType: 'DailyBatch', referenceId: fx.batchRef, payload: {}, createdAt: BEFORE, remoteAttemptedAt: BEFORE } as never, select: { id: true },
  })
  const plan = await l.mod.planPreCutoffExit(l.db, { orderId: fx.orderId, includeBatch: true }, { floor: FLOOR })
  assert.equal(plan.items.length, 3)
  assert.ok(plan.items.every((i: { verdict: { eligible: boolean } }) => !i.verdict.eligible))
  const outcomes = await l.mod.applyPreCutoffExit(l.db, plan, { by: 'Jan', reason: 'why', floor: FLOOR })
  assert.ok(outcomes.every((o: { result: string }) => o.result === 'refused'))
  for (const id of [rows.posted.id, rows.dispatched.id, remote.id]) {
    assert.equal((await l.db.accountingSyncLog.findUniqueOrThrow({ where: { id } })).status, 'FAILED')
  }

  const noFloor = await l.mod.planPreCutoffExit(l.db, { rowId: rows.dispatched.id }, { floor: null })
  const verdict = noFloor.items[0].verdict
  assert.ok(!verdict.eligible && /no writer-side cut-off/.test(verdict.reason))
})

test('[db] a row that gains a document id AFTER the plan is refused at apply (the row is re-read under its lock), and a PROCESSING row claimed recently is refused', { skip }, async (t) => {
  const l = await load()
  const fx = await seed(l)
  t.after(() => cleanup(l, fx))
  const racing = await fx.row({ type: 'SALES_INVOICE', status: 'PENDING' })
  const claimed = await l.db.accountingSyncLog.create({
    data: { connector: 'xero', type: 'DAILY_BATCH_REVENUE_DEFERRAL', status: 'PROCESSING', referenceType: 'DailyBatch', referenceId: fx.batchRef, payload: {}, createdAt: BEFORE, attemptRevision: 1, processingStartedAt: new Date() } as never, select: { id: true },
  })
  const plan = await l.mod.planPreCutoffExit(l.db, { orderId: fx.orderId, includeBatch: true }, { floor: FLOOR })
  assert.equal(plan.items.find((i: { id: string }) => i.id === racing.id)?.verdict.eligible, true)
  assert.equal(plan.items.find((i: { id: string }) => i.id === claimed.id)?.verdict.eligible, false)
  await l.db.accountingSyncLog.update({ where: { id: racing.id }, data: { externalTransactionId: `INV-${fx.run}` } })
  const outcomes = await l.mod.applyPreCutoffExit(l.db, plan, { by: 'Jan', reason: 'why', floor: FLOOR })
  assert.ok(outcomes.every((o: { result: string }) => o.result === 'refused'))
  assert.equal((await l.db.accountingSyncLog.findUniqueOrThrow({ where: { id: racing.id } })).status, 'PENDING')
  assert.equal(await l.db.activityLog.count({ where: { action: 'accounting_sync_row_pre_cutoff_closed', entityId: { in: [racing.id, claimed.id] } } }), 0)
})

test('[db] a batch-level row is refused when another attempt under the same batch reference may have posted it', { skip }, async (t) => {
  const l = await load()
  const fx = await seed(l)
  t.after(() => cleanup(l, fx))
  const mk = (data: Record<string, unknown>) => l.db.accountingSyncLog.create({
    data: { connector: 'xero', type: 'DAILY_BATCH_REVENUE_DEFERRAL', referenceType: 'DailyBatch', referenceId: fx.batchRef, payload: {}, createdAt: BEFORE, attemptStampingCustodyAt: BEFORE, ...data } as never, select: { id: true },
  })
  const pendingBatch = await mk({ status: 'PENDING' })
  await mk({ status: 'SYNCED', externalTransactionId: `MJ-${fx.run}`, syncedAt: BEFORE })
  const plan = await l.mod.planPreCutoffExit(l.db, { rowId: pendingBatch.id }, { floor: FLOOR })
  const [outcome] = await l.mod.applyPreCutoffExit(l.db, plan, { by: 'Jan', reason: 'why', floor: FLOOR })
  assert.equal(outcome.result, 'refused')
  assert.match(outcome.detail, /another attempt under the same batch reference/)
  assert.equal((await l.db.accountingSyncLog.findUniqueOrThrow({ where: { id: pendingBatch.id } })).status, 'PENDING')
})
