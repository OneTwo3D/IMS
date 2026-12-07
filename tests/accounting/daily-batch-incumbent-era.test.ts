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

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Fresh batches (not rebuilds): after the hold lifts, a batch for a day a durable shadow record names is RECORDED AS A SHADOW, never queued.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

test('the sync-log primitive records a batch of ANY group as a shadow when told to (forceShadow): CANCELLED, HELD_SHADOW, a durable record, no outbox job; without it the same batch queues', async () => {
  const { createAccountingSyncLogRow } = await import('@/lib/domain/accounting/sync-log-row')
  for (const [group, type] of [['A1', 'DAILY_BATCH_REVENUE_DEFERRAL'], ['A2', 'DAILY_BATCH_INVENTORY_ALLOC'], ['B', 'DAILY_BATCH_GROUP_B']] as const) {
    const data = (referenceId: string) => ({ connector: 'xero', type, status: 'PENDING', referenceType: 'DailyBatch', referenceId, payload: { date: '2099-01-01', lines: [], _postingMode: 'submitted' } }) as never
    const forced = await createAccountingSyncLogRow(s.db as never, data(`${group}-2099-01-01-0a0a0a0a`), { forceShadow: { notice: 'forced' } })
    assert.ok(forced.shadowed, `${group}: recorded as a shadow`)
    const row = await s.db.accountingSyncLog.findUniqueOrThrow({ where: { id: (forced.shadowed as { id: string }).id } })
    assert.deepEqual([row.status, row.settlementBasis], ['CANCELLED', 'HELD_SHADOW'])
    assert.equal(await s.db.outboundShadowWrite.count({ where: { subjectType: 'DailyBatch', subjectId: `${group}-2099-01-01-0a0a0a0a`, operation: 'daily-batch' } }), 1)
    const control = await createAccountingSyncLogRow(s.db as never, data(`${group}-2099-01-02-0b0b0b0b`))
    assert.equal(control.shadowed, undefined, `${group} CONTROL: with no instruction the same batch is a live row (legacy seam)`)
    assert.equal(control.row === null ? null : (control.row as unknown as { status: string }).status, 'PENDING')
  }
})

test('every fresh-batch creator in the daily sync asks for the incumbent-era shadow, the GR/IR reclass asks for the refusal, and the rebuild and reconciliation creators ask for neither (the verdict judges those)', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync('lib/connectors/xero/daily-sync.ts', 'utf8')
  const calls = [...source.matchAll(/createPendingSyncLog\(tx, \{/g)].map((match) => {
    let depth = 0
    let i = source.indexOf('(', match.index)
    const start = match.index!
    for (; i < source.length; i += 1) {
      if (source[i] === '(') depth += 1
      else if (source[i] === ')' && (depth -= 1) === 0) break
    }
    return source.slice(start, i + 1)
  })
  const kinds = { shadow: 0, refuse: 0, none: 0 }
  for (const call of calls) {
    const mode = /'shadow'\)$/.test(call) ? 'shadow' : /'refuse'\)$/.test(call) ? 'refuse' : 'none'
    kinds[mode] += 1
    if (call.includes('DAILY_BATCH_GRIR_RECLASS')) assert.equal(mode, 'refuse')
    else if (call.includes('_recreatedFromStage') || call.includes('RECONCILIATION')) assert.equal(mode, 'none', 'rebuilds and reconciliation sweeps are judged by dailyBatchRecreateVerdict')
    else assert.equal(mode, 'shadow', `a fresh batch creator without the guard: ${call.slice(0, 120)}`)
  }
  assert.deepEqual(kinds, { shadow: 6, refuse: 1, none: 7 }, 'PRECONDITION: the creators were found (A1 x4, A2, B; GR/IR; recreate x4, reconciliation x3)')
})

test('the REAL daily batch, Group A1: an order paid on a day a durable shadow record names is stamped with a SHADOW batch (nothing queued, one inbox entry) once the hold has lifted; with no record the same kind of order queues its deferral', async () => {
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  for (const [key, value] of Object.entries({ plugin_xero_enabled: 'true', xero_sync_enabled: 'true', xero_sales_account: '200', xero_unearned_revenue_account: '820' })) {
    await s.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  }
  const day = new Date().toISOString().slice(0, 10)
  const mkOrder = (n: string) => s.db.salesOrder.create({
    data: {
      orderNumber: `DBIE-A1-${n}-${Date.now()}`, status: 'PROCESSING', paidAt: new Date(), accountingInvoiceId: `inv-${n}-${Date.now()}`,
      customerName: 'Pat Example', customerEmail: 'pat@example.com', currency: 'GBP',
      shippingAddress: { line1: '1 Test Street', city: 'Leeds', postcode: 'LS1 1AA', country: 'GB' },
      subtotalForeign: 100, totalForeign: 100, subtotalBase: 100, totalBase: 100,
      lines: { create: [{ description: 'Widget', sku: `DBIE-A1-${n}`, qty: 1, unitPriceForeign: 100, unitPriceBase: 100, totalForeign: 100, totalBase: 100 }] },
    },
    select: { id: true, orderNumber: true },
  })
  const incumbentDay = await shadow(`A1-${day}-feedface`)
  const shadowed = await mkOrder('S')
  const first = await runDailyBatchSync()
  assert.equal(first.errors.filter((e) => /Group A1/.test(e)).length, 0, first.errors.join('; '))
  const stamped = await s.db.salesOrder.findUniqueOrThrow({ where: { id: shadowed.id }, select: { revenueDeferredDate: true, revenueDeferredBatchRef: true } })
  assert.ok(stamped.revenueDeferredDate && stamped.revenueDeferredBatchRef, 'the order left the window (stamped), so it is never re-batched')
  const logs = await s.db.accountingSyncLog.findMany({ where: { referenceId: stamped.revenueDeferredBatchRef! }, select: { status: true, settlementBasis: true } })
  assert.deepEqual(logs, [{ status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' }], 'recorded as a shadow: nothing is queued')
  assert.equal((await inbox('DAILY_BATCH_REVENUE_DEFERRAL', stamped.revenueDeferredBatchRef!)).length, 1)
  // CONTROL: the day is no longer named, and the next order's deferral queues.
  // (the batch recorded just above is itself a durable record of the day, so every A1 record of the day goes)
  assert.ok(incumbentDay.id)
  await s.db.outboundShadowWrite.deleteMany({ where: { subjectType: 'DailyBatch', subjectId: { startsWith: `A1-${day}-` } } })
  const live = await mkOrder('L')
  const second = await runDailyBatchSync()
  assert.equal(second.errors.filter((e) => /Group A1/.test(e)).length, 0, second.errors.join('; '))
  const liveStamp = await s.db.salesOrder.findUniqueOrThrow({ where: { id: live.id }, select: { revenueDeferredBatchRef: true } })
  assert.equal(await s.db.accountingSyncLog.count({ where: { referenceId: liveStamp.revenueDeferredBatchRef!, status: 'PENDING' } }), 1, 'CONTROL: queued as before')
})

test('a batch whose own sync rows EXIST is judged by its own reference: another shadowed batch of the same group and day never blocks its rebuild; and one inbox entry is filed for the batch judged, naming every matching record', async () => {
  const { dailyBatchRecreateVerdict } = await import('@/lib/connectors/xero/daily-sync')
  const ownRef = 'A1-2026-12-09-aaaaaaaa'
  await s.db.accountingSyncLog.create({
    data: { connector: 'xero', type: 'DAILY_BATCH_REVENUE_DEFERRAL', status: 'CANCELLED', referenceType: 'DailyBatch', referenceId: ownRef, payload: {}, settlementBasis: null, abandonedBeforeRemoteCall: true } as never,
  })
  await shadow('A1-2026-12-09-bbbbbbbb')
  assert.deepEqual(await dailyBatchRecreateVerdict('DAILY_BATCH_REVENUE_DEFERRAL', { exact: [ownRef], derived: [] }), { blocked: false, refusal: null }, 'an IMS-era batch abandoned before the remote call is rebuildable although another batch of its day was shadowed')
  assert.equal((await inbox('DAILY_BATCH_REVENUE_DEFERRAL', ownRef)).length, 0)
  // No row and a derived key: matched by the day's family, once, naming both records.
  const one = await shadow('A2-2026-12-10-11111111')
  const two = await shadow('A2-2026-12-10-22222222')
  assert.equal((await dailyBatchRecreateVerdict('DAILY_BATCH_INVENTORY_ALLOC', { exact: [], derived: ['A2-2026-12-10'] })).blocked, true)
  const entries = await s.db.accountingPostingRefusal.findMany({ where: { type: 'DAILY_BATCH_INVENTORY_ALLOC', referenceType: 'DailyBatch' } })
  const mine = entries.filter((entry) => entry.referenceId === 'A2-2026-12-10')
  assert.equal(mine.length, 1, 'one entry, for the batch judged')
  assert.equal(entries.filter((entry) => entry.referenceId.startsWith('A2-2026-12-10-')).length, 0, 'none per matching record')
  assert.ok(JSON.stringify(mine[0]).includes(one.id) && JSON.stringify(mine[0]).includes(two.id), 'it names both records')
})
