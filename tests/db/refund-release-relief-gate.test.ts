import '../helpers/xero-attested.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'
import { ASSERTED_SETTLED_CLAUSE } from '../../lib/domain/accounting/allocation-debit-posting-proof.ts'

/**
 * THE WITHHELD FULL REFUND'S ALLOCATED INVENTORY RELEASE AGAINST A REAL DATABASE (real order lock, real transaction, real reversal enqueue).
 *
 * Arms: (1) a Group B relief journal that is CANCELLED (outside the work slot, never posted) keeps the refund withheld, names that journal, and
 * credits nothing, even though the A2 journal is confirmed and the shipment's recorded relief says GBP 40; (2) a scheduled re-check and a "Retry
 * release" racing on the same order raise exactly ONE ALLOCATION_REVERSAL, for A2 less the confirmed Group B relief; (3) an order whose gate passes
 * but whose reversal is refused writes ONE ERROR record across repeated scheduled ticks (a changed reason logs again; Retry release always logs).
 *
 * Fixtures are committed (two connections are needed for the race), unique per run and removed afterwards. GATED on RUN_DB_RETENTION_TESTS
 * (npm run test:db). No vendor is contacted.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/refund-release-relief-gate.test.ts would have been skipped.')
}

const ALLOCATED = '1210'
const SETTINGS: Array<[string, string]> = [
  ['plugin_xero_enabled', 'true'],
  ['xero_sync_enabled', 'true'],
  ['xero_inventory_account', '1200'],
  ['xero_allocated_inventory_account', ALLOCATED],
]
const GB_PAYLOAD = { lines: [{ accountCode: ALLOCATED, credit: 40 }, { accountCode: '5000', debit: 40 }] }
const NOTE = `the A2 journal this order was staged into was ${ASSERTED_SETTLED_CLAUSE} (SYNCED on an operator's assertion), so it is not proved in the ledger`

async function deps() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, { Prisma }, release] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../app/generated/prisma/client.ts'),
    import('../../lib/domain/sales/refund-allocation-release.ts'),
  ])
  return { db, Prisma, release }
}
type Deps = Awaited<ReturnType<typeof deps>>

type GroupB = 'none' | 'confirmed' | 'cancelled' | 'unrecorded' | 'proven' | 'asserted_not_posted' | 'shadow' | 'deleted' | 'failed'

async function seed(d: Deps, groupB: GroupB, extraRefunds = 0, secondGroupB: GroupB | null = null, note: string = NOTE) {
  const { db, Prisma } = d
  const D = (v: string) => new Prisma.Decimal(v)
  const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
  const warehouse = await db.warehouse.create({ data: { code: `RG${suffix.slice(0, 8)}`, name: `rg ${suffix}` }, select: { id: true } })
  const a2 = await db.accountingSyncLog.create({
    data: {
      connector: 'xero', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: 'SYNCED', referenceType: 'DailyBatch', referenceId: `A2-RG-${suffix}`,
      externalTransactionId: `JNL-A2-${suffix}`, settlementBasis: 'OPERATOR_CONFIRMED', syncedAt: new Date(),
      payload: { lines: [{ accountCode: ALLOCATED, debit: 100 }, { accountCode: '1200', credit: 100 }] },
    },
    select: { id: true },
  })
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `RG-${suffix}`, status: 'COMPLETED', refundStatus: 'FULL', currency: 'GBP', fxRateToBase: D('1'),
      subtotalForeign: D('100'), totalForeign: D('100'), subtotalBase: D('100'), taxBase: D('0'), totalBase: D('100'),
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'), inventoryAllocatedBatchRef: `A2-RG-${suffix}`,
      allocationBatchAmount: D('100'), allocationBatchSyncLogId: a2.id, allocationBatchConnector: 'xero', allocationBatchAccountCode: ALLOCATED,
      allocationBatchPasses: [{ amount: '100', syncLogId: a2.id, connector: 'xero', accountCode: ALLOCATED, batchRef: `A2-RG-${suffix}`, at: null }],
    },
    select: { id: true },
  })
  const journalIds = [a2.id]
  let shipmentId: string | null = null
  if (groupB !== 'none') {
    let reliefJournalId: string | null = null
    if (groupB !== 'unrecorded') {
      const journal = await db.accountingSyncLog.create({
        data: {
          connector: 'xero', type: 'DAILY_BATCH_GROUP_B', referenceType: 'DailyBatch', referenceId: `GB-RG-${suffix}`,
          ...(groupB === 'confirmed'
            ? { status: 'SYNCED' as const, externalTransactionId: `JNL-GB-${suffix}`, settlementBasis: 'OPERATOR_CONFIRMED', syncedAt: new Date(), payload: GB_PAYLOAD }
            : groupB === 'proven' || groupB === 'deleted'
            // PROVEN_NOT_POSTED: cancelled before any remote call (the orphan sweep's own stamp). 'deleted' is the same row after retention took it.
            ? { status: 'CANCELLED' as const, abandonedBeforeRemoteCall: true, payload: GB_PAYLOAD }
            : groupB === 'asserted_not_posted'
            // The LIVE shape: the pre-cut-off exit ("the incumbent system owns the period") writes CANCELLED + OPERATOR_ASSERTION + abandonedBeforeRemoteCall.
            ? { status: 'CANCELLED' as const, settlementBasis: 'OPERATOR_ASSERTION', abandonedBeforeRemoteCall: true, payload: GB_PAYLOAD }
            : groupB === 'failed'
            ? { status: 'FAILED' as const, payload: GB_PAYLOAD }
            : groupB === 'shadow'
            ? { status: 'CANCELLED' as const, settlementBasis: 'HELD_SHADOW', payload: GB_PAYLOAD }
            // 'cancelled': CANCELLED with no proof of anything = UNKNOWN (retention keeps such a row for ever).
            : { status: 'CANCELLED' as const, payload: GB_PAYLOAD }),
        },
        select: { id: true },
      })
      journalIds.push(journal.id)
      reliefJournalId = journal.id
      if (groupB === 'deleted') await db.accountingSyncLog.delete({ where: { id: journal.id } }) // retention
    }
    const shipment = await db.shipment.create({
      data: {
        orderId: order.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: new Date(), shipmentJournalDate: new Date(),
        allocatedReliefAmount: groupB === 'unrecorded' ? null : D('40'),
        allocatedReliefSyncLogId: reliefJournalId, allocatedReliefConnector: reliefJournalId ? 'xero' : null, allocatedReliefAccountCode: reliefJournalId ? ALLOCATED : null,
      },
      select: { id: true },
    })
    shipmentId = shipment.id
  }
  const refund = await db.salesOrderRefund.create({
    data: { orderId: order.id, totalForeign: D('100'), totalBase: D('100'), allocationBasisUnresolved: note, allocatedReliefAmount: D('0'), reversalStagingState: 'STAGED' },
    select: { id: true },
  })
  let secondShipmentId: string | null = null
  let secondJournalId: string | null = null
  if (secondGroupB) {
    const journal = await db.accountingSyncLog.create({
      data: { connector: 'xero', type: 'DAILY_BATCH_GROUP_B', referenceType: 'DailyBatch', referenceId: `GB2-RG-${suffix}`, status: 'CANCELLED' as const, payload: { lines: [{ accountCode: ALLOCATED, credit: 10 }, { accountCode: '5000', debit: 10 }] } },
      select: { id: true },
    })
    journalIds.push(journal.id)
    secondJournalId = journal.id
    const shipment = await db.shipment.create({
      data: { orderId: order.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: new Date(), shipmentJournalDate: new Date(), allocatedReliefAmount: D('10'), allocatedReliefSyncLogId: journal.id, allocatedReliefConnector: 'xero', allocatedReliefAccountCode: ALLOCATED },
      select: { id: true },
    })
    secondShipmentId = shipment.id
  }
  for (let i = 0; i < extraRefunds; i += 1) {
    await db.salesOrderRefund.create({ data: { orderId: order.id, totalForeign: D('1'), totalBase: D('1'), allocationBasisUnresolved: NOTE, allocatedReliefAmount: D('0'), reversalStagingState: 'STAGED' }, select: { id: true } })
  }
  return { orderId: order.id, refundId: refund.id, warehouseId: warehouse.id, journalIds, shipmentId, secondShipmentId, secondJournalId }
}
type Fixture = Awaited<ReturnType<typeof seed>>

async function cleanup(d: Deps, fx: Fixture) {
  const { db } = d
  await db.activityLog.deleteMany({ where: { entityId: fx.orderId } }).catch(() => {})
  await db.accountingReliefDecision.deleteMany({ where: { syncLogId: { in: fx.journalIds } } }).catch(() => {})
  await db.accountingSyncLog.deleteMany({ where: { OR: [{ id: { in: fx.journalIds } }, { referenceType: 'SalesOrder', referenceId: fx.orderId }] } }).catch(() => {})
  await db.salesOrderRefund.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
  await db.shipment.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
  await db.salesOrder.delete({ where: { id: fx.orderId } }).catch(() => {})
  await db.warehouse.deleteMany({ where: { id: fx.warehouseId } }).catch(() => {})
}

async function withSettings<T>(d: Deps, fn: () => Promise<T>): Promise<T> {
  const before = new Map((await d.db.setting.findMany({ where: { key: { in: SETTINGS.map(([k]) => k) } } })).map((row) => [row.key, row.value]))
  for (const [key, value] of SETTINGS) await d.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  try { return await fn() } finally {
    for (const [key] of SETTINGS) {
      const previous = before.get(key)
      if (previous === undefined) await d.db.setting.deleteMany({ where: { key } })
      else await d.db.setting.update({ where: { key }, data: { value: previous } })
    }
  }
}

const scheduled = (d: Deps, fx: Fixture) => d.release.releaseWithheldFullRefundAllocationReversals(d.db, { orderIds: [fx.orderId], userId: null, userLabel: 'the scheduled re-check', reason: 'scheduled re-check', dedupeRefusals: true })
const decide = (d: Deps, journalId: string, outcome: 'NOT_POSTED' | 'POSTED') => d.release.recordReliefDecision(d.db, { syncLogId: journalId, outcome, userId: 'admin-1', note: 'checked the Xero org' })
const retry = (d: Deps, fx: Fixture) => d.release.releaseWithheldFullRefundAllocationReversals(d.db, { orderIds: [fx.orderId], userId: null, userLabel: 'Pat', reason: 'retry release requested' })
const reversals = (d: Deps, fx: Fixture) => d.db.accountingSyncLog.findMany({ where: { type: 'ALLOCATION_REVERSAL', referenceType: 'SalesOrder', referenceId: fx.orderId }, select: { id: true, payload: true } })
const creditOf = (payload: unknown) => ((payload as { lines?: Array<{ accountCode?: string; credit?: number }> })?.lines ?? []).filter((l) => l.accountCode === ALLOCATED).reduce((s, l) => s + (l.credit ?? 0), 0)
const errorRows = (d: Deps, fx: Fixture) => d.db.activityLog.count({ where: { entityId: fx.orderId, level: 'ERROR', action: { in: ['allocation_reversal_unproved', 'allocation_reversal_unqueued', 'allocation_reversal_unpostable'] } } })
const noteOf = async (d: Deps, fx: Fixture) => (await d.db.salesOrderRefund.findUnique({ where: { id: fx.refundId }, select: { allocationBasisUnresolved: true } }))?.allocationBasisUnresolved ?? null

test('[db] a CANCELLED Group B relief journal keeps the refund withheld, names that journal, and credits nothing (the gbp 40 is not netted at face value)', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'cancelled')
    t.after(() => cleanup(d, fx))
    const result = await scheduled(d, fx)
    assert.equal(result.released.length, 0)
    assert.equal(result.stillWithheld.length, 1)
    assert.match(result.stillWithheld[0].reason, new RegExp(fx.journalIds[1]))
    assert.match(result.stillWithheld[0].reason, /DAILY_BATCH_GROUP_B/)
    // It cannot clear by itself: the reason must NOT promise an automatic release for it, and must name the operator exit.
    assert.match(result.stillWithheld[0].reason, /will NOT change by itself/)
    assert.doesNotMatch(result.stillWithheld[0].reason, /credit is raised automatically once every one/)
    assert.equal(result.stillWithheld[0].operatorExit?.length, 1)
    assert.equal(result.stillWithheld[0].operatorExit?.[0].shipmentId, fx.shipmentId)
    assert.equal((await reversals(d, fx)).length, 0, 'nothing is credited')
    assert.equal(await noteOf(d, fx), NOTE, 'the note stays')
    assert.notEqual((await d.db.salesOrder.findUnique({ where: { id: fx.orderId }, select: { allocationBatchSyncLogId: true } }))?.allocationBatchSyncLogId, null, 'the A2 stamp stays')
  })
})

test('[db] a scheduled re-check racing a Retry release raises exactly one reversal, for A2 less the confirmed Group B relief', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'confirmed')
    t.after(() => cleanup(d, fx))
    const [cron, manual] = await Promise.all([scheduled(d, fx), retry(d, fx)])
    assert.equal(cron.released.length + manual.released.length, 1, `exactly one of the two released (cron ${JSON.stringify(cron)}, retry ${JSON.stringify(manual)})`)
    const rows = await reversals(d, fx)
    assert.equal(rows.length, 1, 'one ALLOCATION_REVERSAL row')
    assert.equal(creditOf(rows[0].payload), 60, 'GBP 100 A2 less GBP 40 Group B relief')
    assert.equal(await noteOf(d, fx), null)
    const again = await scheduled(d, fx)
    assert.equal(again.released.length + again.stillWithheld.length, 0, 'a later tick finds nothing')
    assert.equal((await reversals(d, fx)).length, 1)
  })
})

test('[db] a gate-passing order whose reversal is refused logs one ERROR across scheduled ticks; Retry release logs again', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'unrecorded') // journaled shipment with no recorded relief: the whole-open-debit reversal refuses, durably
    t.after(() => cleanup(d, fx))
    for (let tick = 0; tick < 3; tick += 1) {
      const result = await scheduled(d, fx)
      assert.equal(result.stillWithheld.length, 1)
      assert.match(result.stillWithheld[0].reason, /still refused/)
    }
    assert.equal(await errorRows(d, fx), 1, 'three ticks, one ERROR row')
    assert.equal((await reversals(d, fx)).length, 0)
    await retry(d, fx)
    assert.equal(await errorRows(d, fx), 2, 'Retry release logs its refusal immediately')
    await scheduled(d, fx)
    assert.equal(await errorRows(d, fx), 2, 'the scheduled tick after it is unchanged and adds none')
    // The reason changes (the shipment's relief becomes readable but the order still cannot reverse): a changed refusal is logged again.
    await d.db.shipment.updateMany({ where: { orderId: fx.orderId }, data: { shipmentJournalDate: null, status: 'SHIPPED' } })
    await scheduled(d, fx)
    assert.equal(await errorRows(d, fx), 3, 'a changed reason logs again')
  })
})

// ---- M2: states whose relief is KNOWN to be GBP 0 are resolved at GBP 0 (the whole A2 amount is credited), not refused for ever -------------------------------
for (const [label, groupB] of [['PROVEN_NOT_POSTED (cancelled before any remote call)', 'proven']] as const) {
  test(`[db] a ${label} Group B relief journal is resolved at GBP 0: the whole A2 amount is credited, once`, { skip }, async (t) => {
    const d = await deps()
    await withSettings(d, async () => {
      const fx = await seed(d, groupB)
      t.after(() => cleanup(d, fx))
      const result = await scheduled(d, fx)
      assert.equal(result.released.length, 1, JSON.stringify(result))
      const rows = await reversals(d, fx)
      assert.equal(rows.length, 1)
      assert.equal(creditOf(rows[0].payload), 100, 'GBP 100 A2, no relief netted: the GBP 40 never posted')
      assert.equal(await noteOf(d, fx), null)
      const audit = await d.db.activityLog.findFirst({ where: { entityId: fx.orderId, action: 'refund_allocation_reversal_released_after_ledger_check' }, select: { description: true } })
      assert.match(audit?.description ?? '', /netted as GBP 0/)
      assert.equal((await scheduled(d, fx)).released.length, 0, 'a repeat releases nothing')
      assert.equal((await reversals(d, fx)).length, 1)
    })
  })
}

// ---- M1: a named relief journal that retention has DELETED is not a settled one: the gate fails safe ----------------------------------------------------------
test('[db] a Group B relief journal deleted by retention keeps the refund withheld (nothing credited); an administrator\'s NOT_POSTED credits the whole amount, POSTED nets the relief', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'deleted')
    const posted = await seed(d, 'deleted')
    t.after(() => cleanup(d, fx))
    t.after(() => cleanup(d, posted))
    const refused = await scheduled(d, fx)
    assert.equal(refused.released.length, 0)
    assert.equal(refused.stillWithheld.length, 1)
    assert.match(refused.stillWithheld[0].reason, /NOT_ON_RECORD/)
    assert.equal(refused.stillWithheld[0].operatorExit?.[0].standing, 'NOT_ON_RECORD')
    assert.equal((await reversals(d, fx)).length, 0, 'nothing is credited on a row that is gone')
    assert.equal(await noteOf(d, fx), NOTE, 'the note (the only evidence) stays')
    // The scheduled re-check can never apply a decision: only the explicit exit can.
    assert.equal((await scheduled(d, fx)).released.length, 0)

    assert.equal((await decide(d, fx.journalIds[1], 'NOT_POSTED')).ok, true)
    const notPosted = await scheduled(d, fx) // the CRON applies the stored decision
    assert.equal(notPosted.released.length, 1, JSON.stringify(notPosted))
    assert.equal(creditOf((await reversals(d, fx))[0].payload), 100)
    assert.equal(await noteOf(d, fx), null)
    const audit = await d.db.activityLog.findFirst({ where: { entityId: fx.orderId, action: 'refund_allocation_reversal_released_after_ledger_check' }, select: { description: true } })
    assert.match(audit?.description ?? '', /an administrator \(user admin-1\) stated it did not post: checked the Xero org/)

    assert.equal((await decide(d, posted.journalIds[1], 'POSTED')).ok, true)
    const yes = await scheduled(d, posted)
    assert.equal(yes.released.length, 1, JSON.stringify(yes))
    assert.equal(creditOf((await reversals(d, posted))[0].payload), 60, 'POSTED nets the recorded GBP 40')
    // Once: a second decision finds nothing to release and queues nothing more.
    assert.equal((await scheduled(d, fx)).released.length, 0)
    assert.equal((await reversals(d, fx)).length, 1)
  })
})

test('[db] a durable shadow Group B relief journal keeps the refund withheld with an operator exit; an operator decision is IGNORED for a confirmed journal (no double credit)', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const shadow = await seed(d, 'shadow')
    const confirmed = await seed(d, 'confirmed')
    t.after(() => cleanup(d, shadow))
    t.after(() => cleanup(d, confirmed))
    const refused = await scheduled(d, shadow)
    assert.equal(refused.released.length, 0)
    assert.match(refused.stillWithheld[0].reason, /SHADOW_NOT_SENT_BY_IMS/)
    assert.equal(refused.stillWithheld[0].operatorExit?.length, 1)
    assert.equal((await reversals(d, shadow)).length, 0)
    // A decision for a journal that DID post is refused (the ledger answers), and cannot zero its relief.
    const refusedDecision = await decide(d, confirmed.journalIds[1], 'NOT_POSTED')
    assert.equal(refusedDecision.ok, false)
    const result = await scheduled(d, confirmed)
    assert.equal(result.released.length, 1)
    assert.equal(creditOf((await reversals(d, confirmed))[0].payload), 60, 'the confirmed GBP 40 relief is still netted')
  })
})

// ---- L2: an order that throws is not retried for each of its withheld refunds; the others still run --------------------------------------------------------
test('[db] an order whose release throws is tried ONCE per pass (not once per withheld refund) and the other orders still release', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const bad = await seed(d, 'confirmed', 2) // three withheld refunds on one order
    const good = await seed(d, 'confirmed')
    t.after(() => cleanup(d, bad))
    t.after(() => cleanup(d, good))
    let attempts = 0
    const failing = {
      salesOrderRefund: d.db.salesOrderRefund,
      $transaction: ((fn: (tx: unknown) => Promise<unknown>, opts?: unknown) => (d.db.$transaction as (fn: unknown, opts?: unknown) => Promise<unknown>)(async (tx: Record<string, unknown>) => {
        const wrapped = new Proxy(tx, {
          get(target, prop) {
            if (prop === '$queryRaw') {
              return (...args: unknown[]) => {
                const named = args.some((arg) => (Array.isArray((arg as { values?: unknown })?.values) && ((arg as { values: unknown[] }).values).includes(bad.orderId))) || args.slice(1).includes(bad.orderId)
                if (named) { attempts += 1; throw new Error('simulated lock timeout') }
                return (target.$queryRaw as (...a: unknown[]) => unknown)(...args)
              }
            }
            return Reflect.get(target, prop)
          },
        })
        return fn(wrapped)
      }, opts)) as never,
    }
    const result = await d.release.releaseWithheldFullRefundAllocationReversals(failing as never, { orderIds: [bad.orderId, good.orderId], userId: null, userLabel: 'the scheduled re-check', reason: 'scheduled re-check' })
    assert.equal(attempts, 1, 'the failing order is attempted once, not once per withheld refund')
    assert.equal(result.failed.length, 1)
    assert.equal(result.failed[0].orderId, bad.orderId)
    assert.equal(result.released.length, 1)
    assert.equal(result.released[0].orderId, good.orderId)
    assert.equal((await reversals(d, bad)).length, 0)
  })
})

// ---- L1: the dedupe covers the refusals whose description is not stable text -----------------------------------------------------------------------------
test('[db] an unqueued refusal (its description embeds a fresh reversal token) and an unpostable refusal are logged once across scheduled ticks', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'confirmed')
    t.after(() => cleanup(d, fx))
    // The accounting queue refuses the reversal after the proof passes: sync switched off for the posting, so nothing queues (an unqueued refusal with a random token each call).
    await d.db.setting.update({ where: { key: 'xero_sync_enabled' }, data: { value: 'false' } })
    for (let tick = 0; tick < 3; tick += 1) await scheduled(d, fx)
    const unqueued = await d.db.activityLog.count({ where: { entityId: fx.orderId, action: { in: ['allocation_reversal_unqueued', 'allocation_reversal_unproved', 'allocation_reversal_unpostable'] } } })
    assert.equal(unqueued, 1, `three ticks, one refusal row (found ${unqueued})`)
    // The accounts not configured: the WARNING unpostable row is deduped too.
    await d.db.setting.update({ where: { key: 'xero_sync_enabled' }, data: { value: 'true' } })
    await d.db.setting.update({ where: { key: 'xero_allocated_inventory_account' }, data: { value: '' } })
    const before = await d.db.activityLog.count({ where: { entityId: fx.orderId, action: 'allocation_reversal_unpostable' } })
    for (let tick = 0; tick < 3; tick += 1) await scheduled(d, fx)
    const after = await d.db.activityLog.count({ where: { entityId: fx.orderId, action: 'allocation_reversal_unpostable' } })
    assert.equal(after - before, 1, `unpostable rows added over three ticks: ${after - before}`)
  })
})

// ---- r2 -------------------------------------------------------------------------------------------------------------------------------------------------------

test('[db] the LIVE ASSERTED_NOT_POSTED shape (pre-cut-off exit) is NOT zeroed by the cron: it waits for an administrator, like a shadow', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'asserted_not_posted')
    t.after(() => cleanup(d, fx))
    const refused = await scheduled(d, fx)
    assert.equal(refused.released.length, 0)
    assert.match(refused.stillWithheld[0].reason, /ASSERTED_NOT_POSTED/)
    assert.equal(refused.stillWithheld[0].operatorExit?.length, 1)
    assert.equal((await reversals(d, fx)).length, 0, 'no over-credit: GBP 40 of relief may have been posted by the incumbent')
    assert.equal((await decide(d, fx.journalIds[1], 'NOT_POSTED')).ok, true)
    assert.equal((await scheduled(d, fx)).released.length, 1)
    assert.equal(creditOf((await reversals(d, fx))[0].payload), 100)
  })
})

test('[db] an order with two unknown journals needs one answer EACH; an answer for one never decides the other', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'cancelled', 0, 'cancelled')
    t.after(() => cleanup(d, fx))
    const first = await scheduled(d, fx)
    assert.equal(first.stillWithheld[0].operatorExit?.length, 2, 'both journals are listed')
    await decide(d, fx.journalIds[1], 'NOT_POSTED')
    const second = await scheduled(d, fx)
    assert.equal(second.released.length, 0, 'the second journal is still undecided')
    assert.deepEqual(second.stillWithheld[0].operatorExit?.map((e) => e.journalId), [fx.secondJournalId])
    await decide(d, fx.secondJournalId as string, 'POSTED')
    assert.equal((await scheduled(d, fx)).released.length, 1)
    assert.equal(creditOf((await reversals(d, fx))[0].payload), 90, 'A2 100 less only the GBP 10 that was decided POSTED')
  })
})

test('[db] a contradicting second decision on one journal is refused and the first stands; a FAILED journal takes no decision', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'cancelled')
    const failed = await seed(d, 'failed')
    t.after(() => cleanup(d, fx))
    t.after(() => cleanup(d, failed))
    assert.deepEqual(await decide(d, fx.journalIds[1], 'NOT_POSTED'), { ok: true, created: true })
    assert.deepEqual(await decide(d, fx.journalIds[1], 'NOT_POSTED'), { ok: true, created: false })
    const contradiction = await decide(d, fx.journalIds[1], 'POSTED')
    assert.equal(contradiction.ok === false && contradiction.code, 'CONTRADICTS_EARLIER_DECISION')
    assert.equal((await d.db.accountingReliefDecision.findUnique({ where: { syncLogId: fx.journalIds[1] } }))?.outcome, 'NOT_POSTED')
    const onFailed = await decide(d, failed.journalIds[1], 'NOT_POSTED')
    assert.equal(onFailed.ok === false && onFailed.code, 'NOT_DECIDABLE')
  })
})

test('[db] a decision followed by a REFUSED reversal is retried by the cron with the decision still applied', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'shadow')
    t.after(() => cleanup(d, fx))
    await decide(d, fx.journalIds[1], 'NOT_POSTED')
    await d.db.setting.update({ where: { key: 'xero_allocated_inventory_account' }, data: { value: '' } })
    const refused = await scheduled(d, fx)
    assert.equal(refused.released.length, 0, 'the gate passed on the decision but the reversal was refused')
    assert.match(refused.stillWithheld[0].reason, /still refused/)
    await d.db.setting.update({ where: { key: 'xero_allocated_inventory_account' }, data: { value: ALLOCATED } })
    const retried = await scheduled(d, fx) // no caller-supplied decision: the stored one is read
    assert.equal(retried.released.length, 1)
    assert.equal(creditOf((await reversals(d, fx))[0].payload), 100)
  })
})

test('[db] a decision that a LATER ledger fact contradicts is raised once as an ERROR by the scheduled re-check', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'cancelled')
    t.after(() => cleanup(d, fx))
    await decide(d, fx.journalIds[1], 'NOT_POSTED')
    assert.equal((await scheduled(d, fx)).released.length, 1)
    // The journal turns out to have posted: a connector writeback gives the CANCELLED row an id (CONFIRMED_POSTED).
    await d.db.accountingSyncLog.update({ where: { id: fx.journalIds[1] }, data: { externalTransactionId: `JNL-LATE-${fx.orderId}`, status: 'SYNCED', syncedAt: new Date() } })
    assert.equal(await d.release.raiseContradictedReliefDecisions(d.db), 1)
    const rows = await d.db.activityLog.findMany({ where: { entityId: fx.journalIds[1], action: 'relief_decision_contradicted' }, select: { level: true, description: true } })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].level, 'ERROR')
    assert.match(rows[0].description, new RegExp(fx.orderId))
    assert.equal(await d.release.raiseContradictedReliefDecisions(d.db), 0, 'raised once')
    await d.db.activityLog.deleteMany({ where: { entityId: fx.journalIds[1] } })
  })
})

test('[db] one journal naming shipments of SEVERAL orders: a single decision releases every order that has a refund withheld, and only those', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const one = await seed(d, 'cancelled')
    const two = await seed(d, 'none')
    t.after(() => cleanup(d, one))
    t.after(() => cleanup(d, two))
    // Order two's shipment names order one's journal (a whole-day batch), and order two has no refund withheld.
    await d.db.salesOrderRefund.deleteMany({ where: { orderId: two.orderId } })
    await d.db.shipment.create({ data: { orderId: two.orderId, warehouseId: two.warehouseId, status: 'SHIPPED', shippedAt: new Date(), shipmentJournalDate: new Date(), allocatedReliefAmount: new d.Prisma.Decimal('5'), allocatedReliefSyncLogId: one.journalIds[1], allocatedReliefConnector: 'xero', allocatedReliefAccountCode: ALLOCATED } })
    await decide(d, one.journalIds[1], 'NOT_POSTED')
    const orderIds = [...new Set((await d.db.shipment.findMany({ where: { allocatedReliefSyncLogId: one.journalIds[1] }, select: { orderId: true } })).map((s) => s.orderId))]
    assert.equal(orderIds.length, 2)
    const result = await d.release.releaseWithheldFullRefundAllocationReversals(d.db, { orderIds, userId: null, userLabel: 'Admin', reason: 'decided' })
    assert.deepEqual(result.released.map((r) => r.orderId), [one.orderId], 'only the order with a withheld refund is released')
    assert.equal((await reversals(d, two)).length, 0)
  })
})

// THE GROUP-B-ONLY CASE: the A2 debit is CONFIRMED, so the refund note names no operator at all (the refund service writes the Group B unproved-journal wording).
const groupBOnlyNote = (marker: string) => `the ${marker} Allocated Inventory £40.00 for shipment S1 is CANCELLED, not SYNCED — whether those pounds moved is not established, and guessing either way moves real money`

test('[db] a refund withheld ONLY on an unknown Group B relief journal (no "operator" in its note) is selected, stays withheld until decided, then releases through the same gate', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const { GROUP_B_RELIEF_UNPROVED_MARKER } = await import('../../lib/domain/accounting/allocation-debit-posting-proof.ts')
    const note = groupBOnlyNote(GROUP_B_RELIEF_UNPROVED_MARKER)
    assert.doesNotMatch(note, /operator/i, 'the fixture is the case the old selector could not see')
    const notPosted = await seed(d, 'cancelled', 0, null, note)
    const posted = await seed(d, 'cancelled', 0, null, note)
    const undecided = await seed(d, 'cancelled', 0, null, note)
    const failed = await seed(d, 'failed', 0, null, note)
    const confirmed = await seed(d, 'confirmed', 0, null, note)
    for (const fx of [notPosted, posted, undecided, failed, confirmed]) t.after(() => cleanup(d, fx))

    // Selected by the cron's page query and by the operator's order list.
    const swept = await d.release.withheldFullRefundOrderIds(d.db)
    for (const fx of [notPosted, posted, undecided, failed, confirmed]) assert.ok(swept.includes(fx.orderId), 'the Group-B-only refund is a release candidate')

    // Not decided: withheld, nothing credited, the operator exit offered.
    const refused = await scheduled(d, undecided)
    assert.equal(refused.released.length, 0)
    assert.equal(refused.stillWithheld.length, 1)
    assert.equal(refused.stillWithheld[0].operatorExit?.length, 1)
    assert.equal((await reversals(d, undecided)).length, 0)
    assert.equal(await noteOf(d, undecided), note)

    // A FAILED journal can still post: it waits, no decision is taken, nothing is credited.
    assert.equal((await decide(d, failed.journalIds[1], 'NOT_POSTED')).ok, false)
    const waiting = await scheduled(d, failed)
    assert.equal(waiting.released.length, 0)
    assert.equal((await reversals(d, failed)).length, 0)

    // The Resolve-relief path: decide, then release the orders naming the journal (what the action does).
    assert.equal((await decide(d, notPosted.journalIds[1], 'NOT_POSTED')).ok, true)
    const viaExit = await d.release.releaseWithheldFullRefundAllocationReversals(d.db, { orderIds: [notPosted.orderId], userId: null, userLabel: 'Admin', reason: 'an administrator decided the Group B relief journal(s)' })
    assert.equal(viaExit.released.length, 1, JSON.stringify(viaExit))
    const rows = await reversals(d, notPosted)
    assert.equal(rows.length, 1)
    assert.equal(creditOf(rows[0].payload), 100, 'relief is GBP 0, so the whole open A2 amount is credited')
    assert.equal(await noteOf(d, notPosted), null)
    // Once: neither a repeat nor the cron queues a second credit.
    assert.equal((await retry(d, notPosted)).released.length, 0)
    assert.equal((await scheduled(d, notPosted)).released.length, 0)
    assert.equal((await reversals(d, notPosted)).length, 1)

    // POSTED nets the recorded relief (no over-credit).
    assert.equal((await decide(d, posted.journalIds[1], 'POSTED')).ok, true)
    assert.equal((await scheduled(d, posted)).released.length, 1)
    assert.equal(creditOf((await reversals(d, posted))[0].payload), 60)

    // A confirmed Group B journal needs no decision: the cron releases it, netting the relief.
    assert.equal((await scheduled(d, confirmed)).released.length, 1)
    assert.equal(creditOf((await reversals(d, confirmed))[0].payload), 60)
    // The undecided one is untouched by all of the above.
    assert.equal((await reversals(d, undecided)).length, 0)
  })
})

test('[db] a decision contradicted by the ledger when NO order was released on it is a WARNING that says nothing moved (no over-credit claim)', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'cancelled')
    t.after(() => cleanup(d, fx))
    assert.equal((await decide(d, fx.journalIds[1], 'NOT_POSTED')).ok, true)
    // The relief posted before any release used the decision (a connector writeback gives the row an id).
    await d.db.accountingSyncLog.update({ where: { id: fx.journalIds[1] }, data: { externalTransactionId: `JNL-LATE-${fx.orderId}`, status: 'SYNCED', syncedAt: new Date() } })
    assert.equal(await d.release.raiseContradictedReliefDecisions(d.db), 1)
    const rows = await d.db.activityLog.findMany({ where: { entityId: fx.journalIds[1], action: 'relief_decision_contradicted' }, select: { level: true, description: true } })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].level, 'WARNING')
    assert.match(rows[0].description, /No fully refunded order has been released on that decision/)
    assert.doesNotMatch(rows[0].description, /over-credited/)
    await d.db.activityLog.deleteMany({ where: { entityId: fx.journalIds[1] } })
  })
})

test('[db] a MIXED note (a Group B journal the gate re-checks AND a reason it never looks at) stays withheld with its note untouched, even after both journals are decided', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const { GROUP_B_RELIEF_UNPROVED_MARKER, BLOCKING_REASONS_END } = await import('../../lib/domain/accounting/allocation-debit-posting-proof.ts')
    const mixed = `shipment S1 credited account 9999, but Allocated Inventory is configured as ${ALLOCATED} today | ALSO: ${groupBOnlyNote(GROUP_B_RELIEF_UNPROVED_MARKER)}${BLOCKING_REASONS_END}. Recorded A2 debit £100.00.`
    const fx = await seed(d, 'cancelled', 0, 'cancelled', mixed)
    t.after(() => cleanup(d, fx))
    assert.equal((await decide(d, fx.journalIds[1], 'NOT_POSTED')).ok, true)
    assert.equal((await decide(d, fx.secondJournalId as string, 'NOT_POSTED')).ok, true)
    for (const result of [await scheduled(d, fx), await d.release.releaseWithheldFullRefundAllocationReversals(d.db, { orderIds: [fx.orderId], userId: null, userLabel: 'Admin', reason: 'an administrator decided' })]) {
      assert.equal(result.released.length, 0, JSON.stringify(result))
      assert.equal(result.stillWithheld.length, 1)
      assert.match(result.stillWithheld[0].reason, /also withheld for a reason this release does not re-check/)
    }
    assert.equal((await reversals(d, fx)).length, 0, 'nothing is credited')
    assert.equal(await noteOf(d, fx), mixed, 'the note (the finding) is untouched')
  })
})

test('[db] an expired SHADOW Group B journal (row gone) with a Group-B-only note releases once decided', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const { GROUP_B_RELIEF_UNPROVED_MARKER, BLOCKING_REASONS_END } = await import('../../lib/domain/accounting/allocation-debit-posting-proof.ts')
    const note = `the ${GROUP_B_RELIEF_UNPROVED_MARKER} Allocated Inventory £40.00 for shipment S1 is a SHADOW IMS recorded instead of sending (the row has since expired, the shadow record has not), so whether that credit reached any ledger cannot be established${BLOCKING_REASONS_END}. Recorded A2 debit £100.00.`
    const fx = await seed(d, 'deleted', 0, null, note)
    t.after(() => cleanup(d, fx))
    assert.equal((await scheduled(d, fx)).stillWithheld.length, 1)
    assert.equal((await decide(d, fx.journalIds[1], 'NOT_POSTED')).ok, true)
    assert.equal((await scheduled(d, fx)).released.length, 1)
    assert.equal(creditOf((await reversals(d, fx))[0].payload), 100)
  })
})

test('[db] a POSTED decision that was USED, then contradicted by PROVEN_NOT_POSTED, is an ERROR naming the released order (under-credit)', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'cancelled')
    t.after(() => cleanup(d, fx))
    assert.equal((await decide(d, fx.journalIds[1], 'POSTED')).ok, true)
    assert.equal((await scheduled(d, fx)).released.length, 1)
    assert.equal(creditOf((await reversals(d, fx))[0].payload), 60)
    // The journal is later PROVEN never to have reached the ledger.
    await d.db.accountingSyncLog.update({ where: { id: fx.journalIds[1] }, data: { abandonedBeforeRemoteCall: true } })
    assert.equal(await d.release.raiseContradictedReliefDecisions(d.db), 1)
    const rows = await d.db.activityLog.findMany({ where: { entityId: fx.journalIds[1], action: 'relief_decision_contradicted' }, select: { level: true, description: true } })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].level, 'ERROR')
    assert.match(rows[0].description, /under-credited/)
    assert.match(rows[0].description, new RegExp(`released on it: ${fx.orderId}`, 'i'))
    await d.db.activityLog.deleteMany({ where: { entityId: fx.journalIds[1] } })
  })
})

test('[db] a decision the ledger has contradicted (alert raised) is no longer relied on: if the journal returns to an exit state the refund stays withheld', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'cancelled')
    t.after(() => cleanup(d, fx))
    assert.equal((await decide(d, fx.journalIds[1], 'NOT_POSTED')).ok, true)
    await d.db.accountingReliefDecision.update({ where: { syncLogId: fx.journalIds[1] }, data: { conflictRaisedAt: new Date() } })
    const result = await scheduled(d, fx)
    assert.equal(result.released.length, 0, JSON.stringify(result))
    assert.equal(result.stillWithheld.length, 1)
    assert.match(result.stillWithheld[0].reason, /contradicted by the ledger/)
    assert.equal((await reversals(d, fx)).length, 0)
  })
})

test('[db] recordReliefDecision with an audit writes the journal-level activity row in the same transaction as the decision', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'cancelled')
    t.after(() => cleanup(d, fx))
    const user = await d.db.user.create({ data: { email: `rg-${randomUUID()}@example.test`, name: 'rg', passwordHash: 'x', role: 'ADMIN' }, select: { id: true } })
    t.after(async () => { await d.db.activityLog.deleteMany({ where: { userId: user.id } }); await d.db.user.delete({ where: { id: user.id } }).catch(() => {}) })
    const recorded = await d.release.recordReliefDecision(d.db, { syncLogId: fx.journalIds[1], outcome: 'NOT_POSTED', userId: user.id, note: 'checked the Xero org' }, { userLabel: 'Pat' })
    assert.deepEqual(recorded, { ok: true, created: true })
    assert.equal(await d.db.activityLog.count({ where: { entityId: fx.journalIds[1], action: 'relief_decision_recorded' } }), 1)
    assert.deepEqual(await d.release.recordReliefDecision(d.db, { syncLogId: fx.journalIds[1], outcome: 'NOT_POSTED', userId: user.id, note: 'again' }, { userLabel: 'Pat' }), { ok: true, created: false })
    assert.equal(await d.db.activityLog.count({ where: { entityId: fx.journalIds[1], action: 'relief_decision_recorded' } }), 1, 'a repeat writes no second row')
    await d.db.activityLog.deleteMany({ where: { entityId: fx.journalIds[1] } })
  })
})

// ---- follow-ups to the Resolve-relief release ----------------------------------------------------------------------------------------------------------------
const assertedA2 = `the A2 journal this order was staged into was ${ASSERTED_SETTLED_CLAUSE} (SYNCED on an operator's assertion), so it is not proved in the ledger`
const REVERSAL_PAYLOAD = { lines: [{ accountCode: '1200', debit: 5 }, { accountCode: ALLOCATED, credit: 5 }] }

/** A prior refund of the order that recorded £5 of Allocated Inventory relief under its own reversal journal (returned so cleanup removes the journal). */
async function addPriorRefund(d: Deps, fx: Fixture, journal: Record<string, unknown>) {
  const { db, Prisma } = d
  const refund = await db.salesOrderRefund.create({
    data: { orderId: fx.orderId, totalForeign: new Prisma.Decimal('1'), totalBase: new Prisma.Decimal('1'), allocatedReliefAmount: new Prisma.Decimal('5'), reversalStagingState: 'STAGED' },
    select: { id: true },
  })
  const row = await db.accountingSyncLog.create({
    data: { connector: 'xero', type: 'UNEARNED_REV_REVERSAL', referenceType: 'SalesOrderRefund', referenceId: refund.id, payload: REVERSAL_PAYLOAD, ...journal } as never,
    select: { id: true },
  })
  fx.journalIds.push(row.id)
  return { refundId: refund.id, journalId: row.id }
}

test('[db] M2: R1\'s reversal cancelled without proof and R2\'s operator-settled (iterated last): the note keeps BOTH reasons, the release refuses, even after R2 is confirmed, and the note is untouched', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const { BLOCKING_REASONS_END, REASON_SEPARATOR, unprovedJournalClause } = await import('../../lib/domain/accounting/allocation-debit-posting-proof.ts')
    const fx = await seed(d, 'none')
    t.after(() => cleanup(d, fx))
    const r1 = await addPriorRefund(d, fx, { status: 'CANCELLED' })
    const r2 = await addPriorRefund(d, fx, { status: 'SYNCED', externalTransactionId: 'TYPED-R2', settlementBasis: 'OPERATOR_ASSERTION', syncedAt: new Date() })
    const reasonOf = (id: string, statuses: string, asserted: boolean) => `prior refund ${id} recorded £5.00 of Allocated Inventory relief but its reversal journal is ${unprovedJournalClause({ statuses, asserted })} — whether that credit reached the ledger is not established`
    const note = [reasonOf(r1.refundId, 'CANCELLED', false), reasonOf(r2.refundId, "SYNCED on an operator's assertion", true)].join(REASON_SEPARATOR) + `${BLOCKING_REASONS_END}. Recorded A2 debit £100.00; this refund credited Allocated Inventory £0.00.`
    await d.db.salesOrderRefund.update({ where: { id: fx.refundId }, data: { allocationBasisUnresolved: note } })
    for (const stage of ['R2 asserted', 'R2 confirmed']) {
      if (stage === 'R2 confirmed') await d.db.accountingSyncLog.update({ where: { id: r2.journalId }, data: { settlementBasis: 'OPERATOR_CONFIRMED' } })
      const result = await scheduled(d, fx)
      assert.equal(result.released.length, 0, `${stage}: ${JSON.stringify(result)}`)
      assert.equal(result.stillWithheld.length, 1)
      assert.match(result.stillWithheld[0].reason, /also withheld for a reason this release does not re-check/)
      assert.equal((await reversals(d, fx)).length, 0, `${stage}: nothing is credited`)
      assert.equal(await noteOf(d, fx), note, `${stage}: the note (the finding) is untouched`)
    }
  })
})

test('[db] M1: a legacy note (no end marker) with one operator reason and the known remedy text still releases; one with a second reason stays withheld and untouched', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const { assertedJournalRemedy, REASON_SEPARATOR } = await import('../../lib/domain/accounting/allocation-debit-posting-proof.ts')
    const remedy = assertedJournalRemedy({ full: true, withheldAmount: null, openBalance: { recordedDebit: 100, relieved: 0, open: 100 } })
    const figures = 'Recorded A2 debit £100.00; this refund credited Allocated Inventory £0.00.'
    const operatorOnly = `${assertedA2}. ${figures}. ${remedy}`
    const two = `${assertedA2}${REASON_SEPARATOR}prior refund R1 recorded £5.00 of Allocated Inventory relief but its reversal journal is CANCELLED, not SYNCED. ${figures}. ${remedy}`
    const ok = await seed(d, 'none', 0, null, operatorOnly)
    const blocked = await seed(d, 'none', 0, null, two)
    for (const fx of [ok, blocked]) t.after(() => cleanup(d, fx))
    const released = await scheduled(d, ok)
    assert.equal(released.released.length, 1, JSON.stringify(released))
    assert.equal(creditOf((await reversals(d, ok))[0].payload), 100)
    assert.equal(await noteOf(d, ok), null, 'a legacy note keeps nothing')
    const refused = await scheduled(d, blocked)
    assert.equal(refused.released.length, 0)
    assert.equal(refused.stillWithheld.length, 1)
    assert.equal((await reversals(d, blocked)).length, 0)
    assert.equal(await noteOf(d, blocked), two)
  })
})

test('[db] L4: the release clears only the blocking-reasons head; the assumed-relief and cap findings after the end marker stay on the note', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const { BLOCKING_REASONS_END } = await import('../../lib/domain/accounting/allocation-debit-posting-proof.ts')
    const assumed = "£5.00 of Allocated Inventory relief was counted against this order's A2 debit WITHOUT the journal that was to carry it being legible, so the open balance may be overstated as relieved by up to that much: shipment S9's £5.00 of Allocated Inventory relief was counted from its own record because the journal it names is no longer on record (retention)"
    const note = `${assertedA2}${BLOCKING_REASONS_END}. ${assumed}. Recorded A2 debit £100.00; this refund credited Allocated Inventory £0.00.. WHAT TO DO: open the journal in Xero, then on the Sync page use "Confirm in ledger" on that journal and enter the amount it carries. If the journal is not the only one resting on an operator's assertion, confirm each of them`
    const fx = await seed(d, 'none', 0, null, note)
    t.after(() => cleanup(d, fx))
    const result = await scheduled(d, fx)
    assert.equal(result.released.length, 1, JSON.stringify(result))
    assert.equal(await noteOf(d, fx), assumed, 'only the finding the gate never re-checked is kept: no remedy, no figures, no blocking reason')
    // The kept finding is not a withheld refusal: nothing selects it again.
    assert.equal((await d.release.withheldFullRefundOrderIds(d.db)).includes(fx.orderId), false)
    assert.equal((await scheduled(d, fx)).released.length, 0)
    assert.equal((await reversals(d, fx)).length, 1)
  })
})

test('[db] L5: a Group B journal unproved at staging that later CONFIRMS is re-checked: one that credits less than the recorded share, or another account, keeps the refund withheld', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const { GROUP_B_RELIEF_UNPROVED_MARKER } = await import('../../lib/domain/accounting/allocation-debit-posting-proof.ts')
    const note = groupBOnlyNote(GROUP_B_RELIEF_UNPROVED_MARKER)
    const confirm = { status: 'SYNCED' as const, externalTransactionId: 'JNL-LATE', settlementBasis: 'OPERATOR_CONFIRMED', syncedAt: new Date() }
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ['credits less than the recorded £40', { ...confirm, payload: { lines: [{ accountCode: ALLOCATED, credit: 10 }, { accountCode: '5000', debit: 10 }] } }, /more than the £10\.00 its journal credited/],
      ['credits nothing to Allocated Inventory', { ...confirm, payload: { lines: [{ accountCode: '9999', credit: 40 }, { accountCode: '5000', debit: 40 }] } }, /credits nothing to 1210/],
      ['was raised on another connector', { ...confirm, connector: 'quickbooks', payload: GB_PAYLOAD }, /raised on quickbooks/],
    ]
    for (const [label, change, expected] of cases) {
      const fx = await seed(d, 'cancelled', 0, null, note)
      t.after(() => cleanup(d, fx))
      await d.db.accountingSyncLog.update({ where: { id: fx.journalIds[1] }, data: change as never })
      const result = await scheduled(d, fx)
      assert.equal(result.released.length, 0, `${label}: ${JSON.stringify(result)}`)
      assert.equal(result.stillWithheld.length, 1)
      assert.match(result.stillWithheld[0].reason, expected, label)
      assert.equal(result.stillWithheld[0].operatorExit, undefined, 'a confirmed journal takes no decision')
      assert.equal((await reversals(d, fx)).length, 0, `${label}: nothing is credited`)
      assert.equal(await noteOf(d, fx), note, `${label}: the note is untouched`)
    }
    // The same journal confirming with the figures the refund recorded releases, netting the £40.
    const ok = await seed(d, 'cancelled', 0, null, note)
    t.after(() => cleanup(d, ok))
    await d.db.accountingSyncLog.update({ where: { id: ok.journalIds[1] }, data: { ...confirm, payload: GB_PAYLOAD } })
    assert.equal((await scheduled(d, ok)).released.length, 1)
    assert.equal(creditOf((await reversals(d, ok))[0].payload), 60)
  })
})

test('[db] L6: a POSTED decision whose journal is later released BY STANDING (proven not posted) raises no false under-credit ERROR', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'cancelled')
    t.after(() => cleanup(d, fx))
    assert.equal((await decide(d, fx.journalIds[1], 'POSTED')).ok, true)
    // Before any release used the decision, IMS proves the journal never reached the ledger: the gate zeroes it by standing and credits the whole A2 amount.
    await d.db.accountingSyncLog.update({ where: { id: fx.journalIds[1] }, data: { abandonedBeforeRemoteCall: true } })
    assert.equal((await scheduled(d, fx)).released.length, 1)
    assert.equal(creditOf((await reversals(d, fx))[0].payload), 100, 'relief zeroed by standing: correct full credit')
    assert.equal(await d.release.raiseContradictedReliefDecisions(d.db), 1)
    const rows = await d.db.activityLog.findMany({ where: { entityId: fx.journalIds[1], action: 'relief_decision_contradicted' }, select: { level: true, description: true } })
    assert.equal(rows.length, 1)
    assert.notEqual(rows[0].level, 'ERROR', 'the release did not use the decision: nothing was under-credited')
    assert.doesNotMatch(rows[0].description, /under-credited/)
    await d.db.activityLog.deleteMany({ where: { entityId: fx.journalIds[1] } })
  })
})

test('[db] a withheld full refund is not released while a dispatched shipment still waits for the daily batch', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'confirmed')
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
    const product = await d.db.product.create({ data: { sku: `RG-${suffix}`, name: `rg ${suffix}`, type: 'SIMPLE' }, select: { id: true } })
    t.after(async () => {
      await d.db.shipmentLine.deleteMany({ where: { shipment: { orderId: fx.orderId } } }).catch(() => {})
      await d.db.salesOrderLine.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
      await cleanup(d, fx)
      await d.db.product.delete({ where: { id: product.id } }).catch(() => {})
    })
    const line = await d.db.salesOrderLine.create({ data: { orderId: fx.orderId, productId: product.id, description: 'rg', qty: 1, unitPriceForeign: 1, unitPriceBase: 1, taxForeign: 0, taxBase: 0, totalForeign: 1, totalBase: 1 }, select: { id: true } })
    const waiting = await d.db.shipment.create({
      data: { orderId: fx.orderId, warehouseId: fx.warehouseId, status: 'SHIPPED', shippedAt: new Date(), lines: { create: [{ lineId: line.id, productId: product.id, qty: 1, costLayerSnapshot: [] }] } },
      select: { id: true },
    })
    const held = await scheduled(d, fx)
    assert.equal(held.released.length, 0)
    assert.match(held.stillWithheld[0]?.reason ?? '', /waiting for the daily batch/)
    assert.equal((await reversals(d, fx)).length, 0)
    await d.db.shipment.update({ where: { id: waiting.id }, data: { shipmentJournalDate: new Date(), allocatedReliefAmount: 1, allocatedReliefSyncLogId: fx.journalIds[1], allocatedReliefConnector: 'xero', allocatedReliefAccountCode: ALLOCATED } })
    assert.equal((await scheduled(d, fx)).released.length, 1, 'released once the batch has journaled it')
  })
})
