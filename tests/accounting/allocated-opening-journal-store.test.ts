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
