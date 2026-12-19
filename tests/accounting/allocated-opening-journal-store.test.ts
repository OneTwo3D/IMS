import assert from 'node:assert/strict'
import test, { before, mock } from 'node:test'

/**
 * applyAllocatedOpening: the plan is recomputed INSIDE the transaction, under the accounting-write advisory lock, and must equal the digest the operator
 * reviewed; a mismatch refuses with nothing written.
 */
mock.module('@/lib/db', { namedExports: { db: {} } })
mock.module('@/lib/connectors/xero/settings', { namedExports: { getXeroSettings: async () => ({ xero_allocated_inventory_account: '640', xero_inventory_account: '631', xero_books_lock_date: '' }) } })
mock.module('@/lib/connectors/xero/books-lock-date', { namedExports: { refreshXeroBooksLockDate: async () => ({ lockDate: null }) } })
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP' } })
mock.module('@/lib/connectors/xero/daily-sync', { namedExports: { createPendingSyncLog: async (_tx: unknown, _row: unknown, outcome: { queued: boolean }) => { outcome.queued = true; return 'log-open' } } })
mock.module('@/lib/domain/accounting/xero-producer-seam', { namedExports: { xeroProducerSeamVerdict: () => ({ kind: 'live' }) } })

type Store = typeof import('../../lib/domain/accounting/allocated-opening-journal-store')
type Domain = typeof import('../../lib/domain/accounting/allocated-opening-journal')
let store!: Store
let computeAllocatedOpening!: Domain['computeAllocatedOpening']
before(async () => {
  store = await import('../../lib/domain/accounting/allocated-opening-journal-store')
  computeAllocatedOpening = (await import('../../lib/domain/accounting/allocated-opening-journal')).computeAllocatedOpening
})

const pass = (amount: string, syncLogId: string | null = 'sh1') => ({ amount, syncLogId, connector: 'xero', accountCode: '640', batchRef: 'A2-x', at: null })
const mkOrder = (id: string, amount: string, passes: Array<ReturnType<typeof pass>> = [pass(amount)]) => ({
  id, orderRef: `SO-${id}`, status: 'PROCESSING', allocationBatchAmount: amount, allocationBatchPasses: passes, allocationBatchSyncLogId: 'sh1',
  allocationReversalAmount: null, shipments: [], refunds: [],
})
const planOf = (orders: Array<ReturnType<typeof mkOrder>>) => computeAllocatedOpening({ orders, classOf: () => 'shadow' })

function harness(plans: Array<ReturnType<typeof computeAllocatedOpening>>) {
  const events: string[] = []
  let planReads = 0
  const tx = {
    $executeRaw: async () => { events.push('lock') },
    allocatedOpeningJournal: {
      findUnique: async () => null,
      create: async () => { events.push('write:journal'); return { id: 'j1' } },
      update: async () => { events.push('write:journal-update') },
    },
    activityLog: { create: async () => { events.push('write:activity') } },
  }
  const client = { $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => { events.push('begin'); return fn(tx) } }
  const planFn = async (c: unknown) => { assert.equal(c, tx, 'the plan is read through the transaction client, not the pool'); events.push('plan'); return plans[Math.min(planReads++, plans.length - 1)]! }
  return { events, client: client as never, planFn: planFn as never }
}

const base = { date: '2026-12-20', by: 'Owner', note: null as string | null }

test('apply takes the lock, recomputes the plan in the transaction, and writes when the digest matches the reviewed plan', async () => {
  const reviewed = planOf([mkOrder('a', '10'), mkOrder('b', '20')])
  const h = harness([reviewed])
  const outcome = await store.applyAllocatedOpening({ ...base, planDigest: reviewed.digest, client: h.client, planFn: h.planFn })
  assert.equal(outcome.ok, true)
  assert.deepEqual(h.events.slice(0, 3), ['begin', 'lock', 'plan'], 'the lock precedes the in-transaction recompute, which precedes every write')
  assert.ok(h.events.indexOf('plan') < h.events.indexOf('write:journal'))
})

test('a late A2 stamp or a changed amount between the dry run and apply changes the digest: apply refuses and writes nothing (mutation: planning outside the transaction)', async () => {
  const reviewed = planOf([mkOrder('a', '10'), mkOrder('b', '20')])
  for (const now of [planOf([mkOrder('a', '10'), mkOrder('b', '20'), mkOrder('late', '5')]), planOf([mkOrder('a', '10'), mkOrder('b', '21')]), planOf([mkOrder('a', '10')])]) {
    const h = harness([now])
    const outcome = await store.applyAllocatedOpening({ ...base, planDigest: reviewed.digest, client: h.client, planFn: h.planFn })
    assert.equal(outcome.ok, false)
    assert.match((outcome as { refused: string }).refused, /plan changed since you reviewed it/)
    assert.deepEqual(h.events.filter((e) => e.startsWith('write:')), [], 'nothing is written')
    assert.ok(h.events.includes('plan'), 'the recompute ran in the transaction')
  }
})

test('an order with an incomplete pass history refuses apply inside the transaction, writing nothing', async () => {
  const bad = mkOrder('x', '10', [pass('10', null)])
  const plan = planOf([mkOrder('a', '10'), bad])
  const h = harness([plan])
  const outcome = await store.applyAllocatedOpening({ ...base, planDigest: plan.digest, client: h.client, planFn: h.planFn })
  assert.equal(outcome.ok, false)
  assert.match((outcome as { refused: string }).refused, /SO-x \(x\) \[pass_history_incomplete\]/)
  assert.deepEqual(h.events.filter((e) => e.startsWith('write:')), [])
})

// ---------------------------------------------------------------------------------------------------------------------------------
// COVERAGE COUNTS ONLY ONCE THE JOURNAL HAS POSTED. The record and coverage are written before Xero hears of the journal; a record whose sync row was
// cancelled or never posts must keep its orders visible (plan, missing-opening check) and be replaceable, with never two live journals.
// ---------------------------------------------------------------------------------------------------------------------------------
type SyncRow = { id: string; status: string; externalTransactionId: string | null; settlementBasis: string | null; abandonedBeforeRemoteCall: boolean | null }
const syncRow = (extra: Partial<SyncRow> = {}): SyncRow => ({ id: 'log-open', status: 'PENDING', externalTransactionId: null, settlementBasis: null, abandonedBeforeRemoteCall: null, ...extra })
const POSTED = { status: 'SYNCED', externalTransactionId: 'J-1' }
const CANCELLED_PROVEN = { status: 'CANCELLED', abandonedBeforeRemoteCall: true }
const CANCELLED_VERIFIED_ABSENT = { status: 'CANCELLED', settlementBasis: 'VERIFIED_ABSENT' }
const CANCELLED_UNPROVEN = { status: 'CANCELLED', abandonedBeforeRemoteCall: false }

/** A stateful fake of the opening record: what the transaction writes is what the next apply reads, as the unique (connector, account) index would enforce. */
function statefulStore(initial?: { row: SyncRow; referenceId?: string }) {
  const events: string[] = []
  const state: { journal: { id: string; referenceId: string; syncLogId: string | null } | null; row: SyncRow | null; seq: number } = {
    journal: initial ? { id: 'j0', referenceId: initial.referenceId ?? 'A2OPEN-old', syncLogId: initial.row.id } : null,
    row: initial?.row ?? null,
    seq: 0,
  }
  const tx = {
    $executeRaw: async () => { events.push('lock') },
    $queryRaw: async () => { events.push('lock-sync-row') },
    allocatedOpeningJournal: {
      findUnique: async () => state.journal,
      create: async ({ data }: { data: { referenceId: string } }) => {
        if (state.journal) throw Object.assign(new Error('unique'), { code: 'P2002' })
        state.seq += 1; state.journal = { id: `j${state.seq}`, referenceId: data.referenceId, syncLogId: null }; events.push(`write:journal:${data.referenceId}`); return { id: state.journal.id }
      },
      update: async ({ data }: { data: { syncLogId: string } }) => { state.journal!.syncLogId = data.syncLogId; state.row = syncRow({ id: data.syncLogId }); events.push('write:journal-update') },
      delete: async () => { events.push(`write:delete:${state.journal!.referenceId}`); state.journal = null },
    },
    accountingSyncLog: { findUnique: async () => state.row },
    activityLog: { create: async ({ data }: { data: { action: string } }) => { events.push(`write:activity:${data.action}`) } },
  }
  const client = { $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => { events.push('begin'); return fn(tx) } }
  return { state, events, client: client as never }
}
const reviewedPlan = () => planOf([mkOrder('a', '10'), mkOrder('b', '20')])
const applyOn = (s: ReturnType<typeof statefulStore>, planDigest: string) => store.applyAllocatedOpening({ ...base, planDigest, client: s.client, planFn: (async () => reviewedPlan()) as never })

test('a second apply is refused while the first journal is queued or failed, and nothing is written (never two live journals)', async () => {
  for (const [label, extra, expected] of [['queued', {}, /already queued for Xero/], ['processing', { status: 'PROCESSING' }, /already queued for Xero/], ['failed', { status: 'FAILED' }, /failed to post.*retries/]] as const) {
    const s = statefulStore({ row: syncRow(extra) })
    const outcome = await applyOn(s, reviewedPlan().digest)
    assert.equal(outcome.ok, false, label)
    assert.match((outcome as { refused: string }).refused, expected, label)
    assert.deepEqual(s.events.filter((e) => e.startsWith('write:')), [], `${label}: nothing written`)
    assert.equal(s.state.journal?.referenceId, 'A2OPEN-old', `${label}: the recorded journal is untouched`)
  }
})

test('a second apply is refused once the first journal is posted (confirmed or operator-asserted): the posted path is unchanged', async () => {
  for (const extra of [POSTED, { status: 'SYNCED', settlementBasis: 'OPERATOR_ASSERTION', externalTransactionId: 'J-2' }]) {
    const s = statefulStore({ row: syncRow(extra) })
    const outcome = await applyOn(s, reviewedPlan().digest)
    assert.equal(outcome.ok, false)
    assert.match((outcome as { refused: string }).refused, /already recorded.*never posted twice/)
    assert.deepEqual(s.events.filter((e) => e.startsWith('write:')), [])
  }
})

test('a journal cancelled WITHOUT proof it never posted (or whose sync row is gone) is not replaceable: it may be in Xero', async () => {
  for (const extra of [CANCELLED_UNPROVEN, { status: 'CANCELLED', settlementBasis: 'OPERATOR_ASSERTION' }, { status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' }]) {
    const s = statefulStore({ row: syncRow(extra) })
    const outcome = await applyOn(s, reviewedPlan().digest)
    assert.equal(outcome.ok, false)
    assert.match((outcome as { refused: string }).refused, /without proof that it never reached Xero/)
    assert.deepEqual(s.events.filter((e) => e.startsWith('write:')), [])
  }
  const gone = statefulStore({ row: syncRow() }); gone.state.row = null
  assert.equal((await applyOn(gone, reviewedPlan().digest)).ok, false, 'an unreadable sync row cannot prove absence')
})

test('a journal PROVEN never posted (cancelled before any remote call, or verified absent) is superseded in one locked transaction, once; the replacement is then queued and a further apply is refused', async () => {
  for (const extra of [CANCELLED_PROVEN, CANCELLED_VERIFIED_ABSENT]) {
    const s = statefulStore({ row: syncRow(extra) })
    const outcome = await applyOn(s, reviewedPlan().digest)
    assert.equal(outcome.ok, true, JSON.stringify(extra))
    const written = s.events.filter((e) => e.startsWith('write:'))
    assert.deepEqual(written.map((e) => e.split(':').slice(0, 2).join(':')), ['write:delete', 'write:activity', 'write:journal', 'write:journal-update', 'write:activity'], 'the old record goes before the new one is written')
    assert.deepEqual(s.events.slice(0, 3), ['begin', 'lock', 'lock-sync-row'], 'the accounting-write lock first, then the old sync row is locked before it is read')
    assert.ok(s.events.includes('write:activity:allocated_opening_journal_superseded'))
    const reference = (outcome as { referenceId: string }).referenceId
    assert.notEqual(reference, 'A2OPEN-old')
    assert.match(reference, /^A2OPEN-2026-12-20-[0-9a-f]{8}$/)
    assert.equal(s.state.journal?.referenceId, reference, 'exactly one live record')
    // The replacement's sync row is PENDING: a repeat apply (retry, double click, second operator) is refused and writes nothing.
    s.events.length = 0
    const again = await applyOn(s, reviewedPlan().digest)
    assert.equal(again.ok, false)
    assert.match((again as { refused: string }).refused, /already queued for Xero/)
    assert.deepEqual(s.events.filter((e) => e.startsWith('write:')), [])
    assert.equal(s.state.journal?.referenceId, reference)
  }
})

test('the replacement reference differs from the dead one even for the same date and orders (it hashes the superseded sync row)', async () => {
  const domain = await import('../../lib/domain/accounting/allocated-opening-journal')
  const first = domain.buildAllocatedOpeningReferenceId('2026-12-20', ['a', 'b'])
  const second = domain.buildAllocatedOpeningReferenceId('2026-12-20', ['a', 'b'], 'log-open')
  assert.notEqual(first, second)
  assert.equal(first, domain.buildAllocatedOpeningReferenceId('2026-12-20', ['b', 'a'], null), 'unchanged without a superseded row')
})

test('apply with NO existing record is unchanged: it never locks a sync row or deletes anything', async () => {
  const s = statefulStore()
  const outcome = await applyOn(s, reviewedPlan().digest)
  assert.equal(outcome.ok, true)
  assert.ok(!s.events.includes('lock-sync-row'))
  assert.ok(!s.events.some((e) => e.startsWith('write:delete')))
})

// planAllocatedOpening over a fake client: an order is covered only by a POSTED journal.
function planClient(row: SyncRow | null) {
  const orders = [{
    id: 'a', orderNumber: 'SO-a', externalOrderNumber: null, status: 'PROCESSING', allocationBatchAmount: '10', allocationBatchPasses: [pass('10', 'sh1')], allocationBatchSyncLogId: 'sh1',
    allocationReversalAmount: null, shipments: [], refunds: [],
  }]
  const shadow = { id: 'sh1', status: 'CANCELLED', externalTransactionId: null, settlementBasis: 'HELD_SHADOW', abandonedBeforeRemoteCall: null }
  return {
    salesOrder: { findMany: async ({ cursor }: { cursor?: unknown }) => (cursor ? [] : orders) },
    accountingSyncLog: { findMany: async ({ where }: { where: { id: { in: string[] } } }) => [shadow, ...(row ? [row] : [])].filter((r) => where.id.in.includes(r.id)) },
    allocatedOpeningJournal: { findMany: async () => [{ id: 'j0', referenceId: 'A2OPEN-old', syncLogId: 'log-open', orderCount: 1, amountBase: '10' }] },
    allocatedOpeningCoverage: { findMany: async () => [{ orderId: 'a', journalId: 'j0' }] },
  } as never
}
const expectedAccount = { connector: 'xero', accountCode: '640' }

test('planning: a covered order stays in the plan, with the journal state reported, until its journal is POSTED', async () => {
  for (const [label, extra, state] of [['queued', {}, 'queued'], ['failed', { status: 'FAILED' }, 'failed'], ['cancelled with proof', CANCELLED_PROVEN, 'replaceable'], ['cancelled without proof', CANCELLED_UNPROVEN, 'unproven']] as const) {
    const plan = await store.planAllocatedOpening(planClient(syncRow(extra)), expectedAccount)
    assert.deepEqual(plan.orders.map((o) => o.orderId), ['a'], `${label}: the uncovered debit stays visible`)
    assert.equal(plan.journalAmount, 10, label)
    assert.deepEqual(plan.existingRecord, { referenceId: 'A2OPEN-old', state, orderCount: 1, amount: 10 }, label)
  }
  const gone = await store.planAllocatedOpening(planClient(null), expectedAccount)
  assert.deepEqual(gone.orders.map((o) => o.orderId), ['a'], 'a record whose sync row is gone does not cover')
  assert.equal(gone.existingRecord?.state, 'unproven')
})

test('planning: once the journal is POSTED its orders are covered and leave the plan (unchanged)', async () => {
  const plan = await store.planAllocatedOpening(planClient(syncRow(POSTED)), expectedAccount)
  assert.deepEqual(plan.orders, [])
  assert.equal(plan.existingRecord, undefined)
})
