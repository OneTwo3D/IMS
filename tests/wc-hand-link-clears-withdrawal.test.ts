import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * Linking a hand-made order (a) removes a withdrawal tombstone recorded for the refused WooCommerce order BEFORE the link, in the same transaction as the link,
 * and (b) FAILS CLOSED: the hold row is written IN the link transaction from the recorded status ("not verified" when that status is not a cancel or withdrawal),
 * so the order is held from the warehouse from the moment the link commits; the live read afterwards only refines it.
 */

const calls: string[] = []
let tombstones = 1
let recordedPayloadStatus = 'processing'
const held: Array<Record<string, unknown>> = []
const surfaced: Array<Record<string, unknown>> = []
const cleared: string[] = []
let live: { status: string } | null = null
let liveThrows = false
let failHold = false
let raiseThrows = false
let raiseCalls = 0
let healCalls: string[] = []
let healThrows = false
let healOptions: Array<Record<string, unknown> | undefined> = []

const tx = {
  shoppingSyncLog: {
    findUnique: async () => ({ id: 'row1', status: 'PENDING', payload: { queue: 'x', connector: 'woocommerce', externalOrderId: '920', externalOrderNumber: '920', status: recordedPayloadStatus, reason: 'coupon_refused', manualImport: { currency: 'GBP', orderTotal: '110.00' } } }),
    update: async () => { calls.push('row.resolve') },
  },
  salesOrder: { findUnique: async () => ({ id: 'so-hand', orderNumber: 'SO-1', externalOrderNumber: null, currency: 'GBP', totalForeign: { toString: () => '110.00' }, customerName: null, customerEmail: null, customer: null }) },
  shoppingOrderLink: { findFirst: async () => null, create: async (a: { data: { handLinked: boolean } }) => { calls.push(`link.create handLinked=${a.data.handLinked}`) } },
  wcWithdrawalSuppression: {
    findUnique: async () => (tombstones > 0 ? { wcStatus: 'pending-wdraw' } : null),
    deleteMany: async (a: { where: { externalOrderId: string } }) => { calls.push(`tombstone.delete ${a.where.externalOrderId}`); const count = tombstones; tombstones = 0; return { count } },
  },
}
const logged: Array<{ description: string }> = []
mock.module('@/lib/db', { namedExports: { db: { $transaction: async (fn: (t: typeof tx) => unknown) => { const result = await fn(tx); calls.push('tx.commit'); return result }, ...tx } } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (e: { description: string }) => { logged.push(e) } } })
mock.module('@/lib/connectors/woocommerce/sync/hand-link', {
  namedExports: {
    classifyHandLinkedWooStatus: async (raw: string) => {
      const status = String(raw ?? '').trim().toLowerCase()
      return { status, kind: status === 'cancelled' ? 'cancelled' : status === 'pending-wdraw' ? 'withdrawal' : null }
    },
    readInWarehouse: async () => null,
    raiseTaskForStandingUnverifiedHold: async () => { raiseCalls += 1; if (raiseThrows) throw new Error('lock wait'); return false },
    healHandLinkedWarehouseIdTasks: async (orderId: string, opts?: Record<string, unknown>) => { healCalls.push(orderId); healOptions.push(opts); calls.push('heal'); if (healThrows) throw new Error('lock wait') },
    writeHandLinkedStatusRow: async (_tx: unknown, input: Record<string, unknown>) => { if (failHold) throw new Error('write failed'); calls.push('hold.write'); held.push(input); return true },
    surfaceHandLinkedWooStatusChange: async (o: Record<string, unknown>) => { surfaced.push(o); return o.status === 'cancelled' || o.status === 'pending-wdraw' },
    clearUnverifiedHandLinkedStatusRow: async (orderId: string) => { cleared.push(orderId) },
  },
})
mock.module('@/lib/connectors/woocommerce/sync/withdrawal', { namedExports: { readLiveWcOrder: async () => { if (liveThrows) throw new Error('boom'); return live } } })
mock.module('@/lib/domain/sales/wc-sync-row-families', { namedExports: { WC_ADMISSION_REFUSAL_QUEUE_MARKER: 'x' } })

function reset(over: { tombstones?: number; payloadStatus?: string; live?: { status: string } | null; liveThrows?: boolean } = {}) {
  raiseThrows = false; raiseCalls = 0; healCalls = []; healOptions = []; healThrows = false
  calls.length = 0; held.length = 0; surfaced.length = 0; cleared.length = 0; logged.length = 0
  tombstones = over.tombstones ?? 0; recordedPayloadStatus = over.payloadStatus ?? 'processing'; live = over.live ?? null; liveThrows = over.liveThrows ?? false
}
const link = async () => (await import('@/lib/connectors/woocommerce/sync/order-admission')).linkHandMadeOrderToWcRefusal({ rowId: 'row1', salesOrderId: 'so-hand' })

test('linking deletes the withdrawal tombstone with the link and writes the HOLD row in the same transaction from the recorded status, before the row is resolved', async () => {
  reset({ tombstones: 1 })
  const result = await link()
  assert.equal(result.success, true)
  assert.deepEqual(calls, ['link.create handLinked=true', 'tombstone.delete 920', 'hold.write', 'row.resolve', 'tx.commit', 'heal'])
  assert.equal(held[0].kind, 'withdrawal')
  assert.equal(held[0].status, 'pending-wdraw')
  assert.match(logged[0].description, /withdrawal or cancellation.*before the link/)
})

test('a recorded status that is NOT a cancel or withdrawal writes a "not verified" hold: the order is held from the moment the link commits', async () => {
  reset({ payloadStatus: 'processing', live: null })
  assert.equal((await link()).success, true)
  assert.equal(held[0].kind, 'unverified')
  assert.deepEqual(surfaced, [], 'the live read failed (null): nothing refines the hold, it stands for an operator')
  assert.deepEqual(cleared, [])
})

test('a live read that proves a normal status clears the "not verified" hold; a live cancel is surfaced (replaces it)', async () => {
  reset({ payloadStatus: 'processing', live: { status: 'processing' } })
  await link()
  assert.deepEqual(cleared, ['so-hand'])
  reset({ payloadStatus: 'processing', live: { status: 'cancelled' } })
  await link()
  assert.equal(surfaced[0].status, 'cancelled')
  assert.deepEqual(cleared, [])
})

test('a live read that THROWS leaves the committed hold standing and the link succeeds', async () => {
  reset({ payloadStatus: 'cancelled', liveThrows: true })
  assert.equal((await link()).success, true)
  assert.equal(held[0].kind, 'cancelled')
  assert.deepEqual(cleared, [])
})

test('a failure writing the hold row inside the link transaction FAILS the link (nothing committed unheld)', async () => {
  reset()
  failHold = true
  try {
    await assert.rejects(() => link(), /write failed/)
  } finally {
    failHold = false
  }
})

test('a live read that throws AND a check-it task raise that throws: both failures are logged, each under its own label, and the link still succeeds', async () => {
  reset({ payloadStatus: 'processing', liveThrows: true })
  raiseThrows = true
  const errors: unknown[][] = []
  const spy = mock.method(console, 'error', (...args: unknown[]) => { errors.push(args) })
  try {
    assert.equal((await link()).success, true)
  } finally {
    spy.mock.restore()
  }
  assert.equal(raiseCalls, 1, 'the raise is still attempted after a failed live read')
  assert.equal(errors.length, 2)
  assert.match(String(errors[0][0]), /could not refine the link-time hold from the live WooCommerce status/)
  assert.match(String(errors[1][0]), /could not raise the check-it task/)
  assert.doesNotMatch(String(errors[1][0]), /live WooCommerce status/)
})

test('after the link commits the warehouse-id heal runs once for the linked order, so a task raised inside the link transaction does not keep the "id not yet known" wording', async () => {
  reset({ payloadStatus: 'cancelled', live: null })
  assert.equal((await link()).success, true)
  assert.deepEqual(healCalls, ['so-hand'])
  assert.deepEqual(healOptions, [{ freshlyLinked: true }], 'the link is committed: the heal skips the redundant hand-link pre-check and its order lock')
  assert.ok(calls.indexOf('tx.commit') > calls.indexOf('hold.write'), 'the hold is written inside the link transaction')
  assert.ok(calls.indexOf('heal') > calls.indexOf('tx.commit'), 'the heal runs only after the link transaction committed')
})

test('a heal that throws is logged under its own label and never fails the committed link', async () => {
  reset({ payloadStatus: 'cancelled' })
  healThrows = true
  const errors: unknown[][] = []
  const spy = mock.method(console, 'error', (...args: unknown[]) => { errors.push(args) })
  try {
    assert.equal((await link()).success, true)
  } finally {
    spy.mock.restore()
  }
  assert.equal(healCalls.length, 1)
  assert.equal(errors.length, 1)
  assert.match(String(errors[0][0]), /could not point the link-time warehouse task/)
})
