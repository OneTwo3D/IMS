/**
 * A DAILY BATCH FOR WORK OF THE INCUMBENT'S ERA IS NEVER POSTED BY IMS ONCE THE HOLD LIFTS, READING THE DURABLE SHADOW RECORD
 * (outbound_shadow_writes, subject DailyBatch) AND NOT THE RETENTION-BOUND SYNC ROW.
 *
 * Unit arms (the reader's query, the refusal kinds) plus arms against a real scratch database: the rebuild verdict for every batch group with the shadow's
 * sync row already expired by retention, the real recreate sweep for Group A1 over a stamped order whose batch row is gone, the exception-inbox entry (one
 * per posting key). The GR/IR reclass arm lives in tests/accounting/grir-accrual.test.ts (it needs that file's receipts).
 *
 * Named mutations: (a) the verdict stops asking the durable record -> the "expired row" arms go red; (b) the prefix of a derived key is dropped -> the
 * derived arms go red; (c) the refusal is not recorded -> the inbox arm goes red; (d) the reader ignores `operations` or `subjectType` -> the
 * "other subject" control goes red.
 */
import assert from 'node:assert/strict'
import test, { after, before, mock } from 'node:test'
import type { Prisma } from '@/app/generated/prisma/client'
import { startScratch, type Scratch } from '../first-load/apply-scratch'
// The application modules are imported inside the arms: the database client must be created AFTER startScratch has pointed DATABASE_URL at the scratch cluster.

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })
mock.module('@/lib/connectors/xero/books-lock-date', { namedExports: { refreshXeroBooksLockDate: async () => ({ lockDate: null, refreshed: false }) } })

const BATCH_TYPES = [
  'DAILY_BATCH_REVENUE_DEFERRAL', 'DAILY_BATCH_INVENTORY_ALLOC', 'DAILY_BATCH_GROUP_B', 'DAILY_BATCH_GRIR_RECLASS',
  'DAILY_BATCH_INVENTORY_RECONCILIATION', 'DAILY_BATCH_COGS_RECONCILIATION', 'DAILY_BATCH_TRANSIT_RECONCILIATION',
] as const

test('the reader asks the DailyBatch subject of the xero daily-batch operation by exact id and by prefix, and asks nothing for no reference', async () => {
  const { findDailyBatchShadowRecords } = await import('@/lib/domain/accounting/daily-batch-incumbent-era')
  const calls: Prisma.Sql[] = []
  const client = { $queryRaw: async (sql: Prisma.Sql) => { calls.push(sql); return [{ id: 'sh1', operation: 'daily-batch', subject_type: 'DailyBatch', subject_id: 'A1-2026-12-01-abcd1234', occurrences: 2 }] } }
  assert.deepEqual(await findDailyBatchShadowRecords(client as never, {}), [])
  assert.deepEqual(await findDailyBatchShadowRecords(client as never, { exactIds: [''], idPrefixes: [] }), [])
  assert.equal(calls.length, 0, 'no reference, no question')
  const found = await findDailyBatchShadowRecords(client as never, { exactIds: ['A1-2026-12-01-abcd1234'], idPrefixes: ['GRIR-2026-12-01-'] })
  assert.deepEqual(found, [{ id: 'sh1', operation: 'daily-batch', subjectType: 'DailyBatch', subjectId: 'A1-2026-12-01-abcd1234', occurrences: 2 }])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0]!.values.filter((v) => typeof v === 'string' || typeof v === 'number'), ['xero', 'DailyBatch', 'A1-2026-12-01-abcd1234', 16, 'GRIR-2026-12-01-', 'daily-batch'])
})

test('a reader that cannot be asked THROWS: "could not ask" is never "none recorded"', async () => {
  const { findDailyBatchShadowRecords } = await import('@/lib/domain/accounting/daily-batch-incumbent-era')
  await assert.rejects(() => findDailyBatchShadowRecords({} as never, { exactIds: ['A1-x'] }), /could not ask|refusing/)
})

test('every daily-batch type has a refusal kind that clears as "cancelled" (the operator checks the accounting system, IMS never retries)', async () => {
  const { defaultPostingRefusalKind, postingRefusalClearing } = await import('@/lib/domain/accounting/posting-refusal-kinds')
  for (const type of BATCH_TYPES) {
    const kind = defaultPostingRefusalKind(type, 'DailyBatch')
    assert.ok(kind, `${type} has a kind`)
    assert.match(kind!, /_incumbent_era$/)
    assert.equal(postingRefusalClearing(kind), 'cancelled')
  }
})

let s: Scratch
before(async () => { s = await startScratch('dbie') })
after(async () => { await s?.stop() })

let seq = 0
async function shadow(subjectId: string, extra: Record<string, unknown> = {}) {
  return s.db.outboundShadowWrite.create({
    data: { destination: 'xero', operation: 'daily-batch', subjectType: 'DailyBatch', subjectId, payloadDigest: `${++seq}`.padStart(64, '0'), reason: 'HELD', owner: 'qoblex-native', phase: 'P1', grantState: 'none', ...extra } as never,
    select: { id: true },
  })
}
const inbox = (type: string, referenceId?: string) => s.db.accountingPostingRefusal.findMany({ where: { type, referenceType: 'DailyBatch', ...(referenceId ? { referenceId } : {}) } })

for (const [group, type] of [['A1', 'DAILY_BATCH_REVENUE_DEFERRAL'], ['A2', 'DAILY_BATCH_INVENTORY_ALLOC'], ['B', 'DAILY_BATCH_GROUP_B']] as const) {
  test(`Group ${group}: the shadow's sync row is gone (retention) but its durable record names the batch: the rebuild is blocked, quietly, with one inbox entry; an unrelated batch is not blocked`, async () => {
    const { dailyBatchRecreateVerdict } = await import('@/lib/connectors/xero/daily-sync')
    const ref = `${group}-2026-12-01-${String(seq + 1).padStart(8, 'a')}`
    const other = `${group}-2026-12-02-${String(seq + 2).padStart(8, 'b')}`
    await shadow(ref)
    assert.equal(await s.db.accountingSyncLog.count({ where: { referenceId: ref } }), 0, 'PRECONDITION: no sync row survives')
    const blocked = await dailyBatchRecreateVerdict(type, { exact: [ref], derived: [] })
    assert.deepEqual(blocked, { blocked: true, refusal: null })
    const rows = await inbox(type, ref)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.reason, 'held_shadow_prior_attempt')
    assert.match(rows[0]!.kind ?? '', /_incumbent_era$/)
    await dailyBatchRecreateVerdict(type, { exact: [ref], derived: [] })
    assert.equal((await inbox(type, ref)).length, 1, 'a repeat does not add another entry')
    assert.deepEqual(await dailyBatchRecreateVerdict(type, { exact: [other], derived: [] }), { blocked: false, refusal: null }, 'CONTROL: no record of that batch, rebuildable as before')
    assert.equal((await inbox(type, other)).length, 0)
  })
}

test('the derived (digest-suffixed) key and the three reconciliation sweeps are covered: a record of <key>-<digest> blocks the bare derived key', async () => {
  const { dailyBatchRecreateVerdict } = await import('@/lib/connectors/xero/daily-sync')
  await shadow('A1-2026-12-03-12345678')
  assert.equal((await dailyBatchRecreateVerdict('DAILY_BATCH_REVENUE_DEFERRAL', { exact: [], derived: ['A1-2026-12-03'] })).blocked, true)
  assert.equal((await dailyBatchRecreateVerdict('DAILY_BATCH_REVENUE_DEFERRAL', { exact: [], derived: ['A1-2026-12-04'] })).blocked, false, 'CONTROL: another day')
  for (const [type, prefix] of [['DAILY_BATCH_INVENTORY_RECONCILIATION', 'INVRECON'], ['DAILY_BATCH_COGS_RECONCILIATION', 'COGSRECON'], ['DAILY_BATCH_TRANSIT_RECONCILIATION', 'TRANSITRECON']] as const) {
    await shadow(`${prefix}-2026-12-05`)
    assert.equal((await dailyBatchRecreateVerdict(type, `${prefix}-2026-12-05`)).blocked, true, `${type}: blocked over its shadow record`)
    assert.equal((await dailyBatchRecreateVerdict(type, `${prefix}-2026-12-06`)).blocked, false, `${type} CONTROL: no record`)
  }
})

test('a record of ANOTHER subject type or ANOTHER operation never blocks a batch', async () => {
  const { dailyBatchRecreateVerdict } = await import('@/lib/connectors/xero/daily-sync')
  const ref = 'A1-2026-12-07-deadbeef'
  await shadow(ref, { subjectType: 'SalesOrder' })
  await shadow(ref, { operation: 'sales.invoice' })
  assert.equal((await dailyBatchRecreateVerdict('DAILY_BATCH_REVENUE_DEFERRAL', { exact: [ref], derived: [] })).blocked, false)
})

test('the REAL recreate sweep over a Group A1 order stamped with a batch whose shadow row expired: nothing is queued while a durable record names the batch, and (control) the same orphan IS rebuilt when no record does', async () => {
  const { recreateMissingDailyBatchLogs } = await import('@/lib/connectors/xero/daily-sync')
  const day = new Date().toISOString().slice(0, 10)
  const ref = `A1-${day}-c0ffee01`
  await s.db.salesOrder.create({
    data: {
      orderNumber: `DBIE-${Date.now()}`, status: 'ALLOCATED', paidAt: new Date(), revenueDeferredDate: new Date(`${day}T06:00:00Z`), revenueDeferredBatchRef: ref, unearnedRevenueAmount: 100,
      customerName: 'Pat Example', customerEmail: 'pat@example.com', currency: 'GBP',
      shippingAddress: { line1: '1 Test Street', city: 'Leeds', postcode: 'LS1 1AA', country: 'GB' },
      subtotalForeign: 100, totalForeign: 100, subtotalBase: 100, totalBase: 100,
      lines: { create: [{ description: 'Widget', sku: 'DBIE-1', qty: 1, unitPriceForeign: 100, unitPriceBase: 100, totalForeign: 100, totalBase: 100 }] },
    },
    select: { id: true },
  })
  const settings = { xero_sales_account: '200', xero_unearned_revenue_account: '820' }
  const pendingFor = () => s.db.accountingSyncLog.count({ where: { connector: 'xero', type: 'DAILY_BATCH_REVENUE_DEFERRAL', referenceId: ref } })
  const record = await shadow(ref)
  const refusals = await recreateMissingDailyBatchLogs(settings as never, 'GBP', [], null)
  assert.deepEqual(refusals, [], 'quiet: the shadow is a deliberate held state, not an error')
  assert.equal(await pendingFor(), 0, 'NOT rebuilt over the incumbent\'s era')
  assert.equal((await inbox('DAILY_BATCH_REVENUE_DEFERRAL', ref)).length, 1, 'and the operator can see it')
  await s.db.outboundShadowWrite.delete({ where: { id: record.id } })
  await recreateMissingDailyBatchLogs(settings as never, 'GBP', [], null)
  assert.equal(await pendingFor(), 1, 'CONTROL: with no record the orphan batch is rebuilt exactly as before')
})
