import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { computeRefundRemainders, raiseRefundRemainderTasks, type RefundRemainderDeps } from '@/lib/domain/wms/refund-remainder'

// o3d-2q9vp: ordered 10, 8 shipped, 2 shipped units returned and refunded. The push sends ordered - GROSS refund = 8 (all gone), IMS still owes 2.
const line = { id: 'l1', sku: 'RED', productId: 'p1', qty: 10 }
const maps = (gross: number, netted: number, shipped: number | null, hand = 0, sent: number | null = 10 - gross - hand) => ({
  sentByLine: sent === null ? new Map<string, number>() : new Map([['l1', sent]]),
  handShippedByLine: new Map([['l1', hand]]),
  lines: [line],
  grossRefundedByLine: new Map([['l1', gross]]),
  nettedRefundedByLine: new Map([['l1', netted]]),
  shippedByLine: shipped === null ? new Map() : new Map([['l1', shipped]]),
})

test('the example: 10 ordered, 8 shipped, 2 returned and refunded -> ask the warehouse for the remaining 2', () => {
  assert.deepEqual(computeRefundRemainders(maps(2, 0, 8)), [{ sku: 'RED', quantity: 2 }])
})

test('no remainder when the push and IMS agree: a cancellation (unshipped refund), or nothing returned', () => {
  assert.deepEqual(computeRefundRemainders(maps(2, 2, 0)), [])
  assert.deepEqual(computeRefundRemainders(maps(0, 0, 8)), [])
})

test('the warehouse order will still send what it has not despatched: only the shortfall is asked for', () => {
  // ordered 10, 4 shipped, 2 returned: pushed 8, 4 left to send by itself; IMS owes 6 -> asks for 2.
  assert.deepEqual(computeRefundRemainders(maps(2, 0, 4)), [{ sku: 'RED', quantity: 2 }])
})

test('ordered 5, 2 shipped by hand, returned and refunded: the push sends 3 and there is no remainder task (the old arithmetic asked for 2 more)', () => {
  const five = { ...maps(2, 0, 2, 2, 3), lines: [{ ...line, qty: 5 }] }
  assert.deepEqual(computeRefundRemainders(five), [])
})

test('a genuine warehouse-despatched return still raises: ordered 10, 2 shipped by hand and 6 by the warehouse (8 sent), 2 of the warehouse ones returned and refunded', () => {
  // shipped 8 (2 hand + 6 warehouse), gross 2, netted 0, sent 8 (10 - 2): owed 10 - 0 - 8 = 2; the warehouse still has 8 - 6 = 2 to send by itself -> nothing to ask
  assert.deepEqual(computeRefundRemainders(maps(2, 0, 8, 2, 8)), [])
  // all 8 despatched by the warehouse, 2 of them returned: it holds 8 (all gone), owed 2
  assert.deepEqual(computeRefundRemainders(maps(2, 0, 8, 0, 8)), [{ sku: 'RED', quantity: 2 }])
})

test('a line with no recorded sent quantity is left alone (fail safe: no task)', () => {
  assert.deepEqual(computeRefundRemainders(maps(2, 0, 8, 0, null)), [])
})

test('a line whose shipped units cannot be counted (a kit) is skipped, and fee lines never count', () => {
  assert.deepEqual(computeRefundRemainders(maps(2, 0, null)), [])
  assert.deepEqual(computeRefundRemainders({ ...maps(2, 0, 8), lines: [{ ...line, sku: null }] }), [])
})

function deps(over: Partial<RefundRemainderDeps> = {}) {
  const raised: Array<Record<string, unknown>> = []
  const d: RefundRemainderDeps = {
    isEnabled: async () => true,
    candidates: async () => [{ orderId: 'o1', orderNumber: 'SO-1', externalOrderId: 'MS-1', externalOrderNumber: 'W-1', lines: [line], sentQtyByLine: new Map([['l1', 8]]) }],
    refundTotals: async () => ({ gross: new Map([['l1', 2]]), netted: new Map([['l1', 0]]) }),
    shipped: async () => new Map([['l1', 8]]),
    handShipped: async () => new Map(),
    raise: async (task) => { raised.push(task as unknown as Record<string, unknown>); return true },
    ...over,
  }
  return { d, raised }
}

test('raises ONE REFUND_REMAINDER_DUE task with the SKU and quantity, and changes no quantity (there is no push call in this path)', async () => {
  const { d, raised } = deps()
  assert.deepEqual(await raiseRefundRemainderTasks('mintsoft', 50, d), { raised: 1, failed: 0 })
  assert.equal(raised[0]!.reason, 'REFUND_REMAINDER_DUE')
  assert.equal(raised[0]!.externalOrderId, 'MS-1')
  assert.match(String(raised[0]!.queryText), /2 x RED/)
  assert.match(String(raised[0]!.queryText), /changed no quantity/)
})

test('off by default: no read, no task; one failing order does not stop the others', async () => {
  const off = deps({ isEnabled: async () => false, candidates: async () => { throw new Error('must not read') } })
  assert.deepEqual(await raiseRefundRemainderTasks('mintsoft', 50, off.d), { raised: 0, failed: 0 })
  const mixed = deps({
    candidates: async () => [
      { orderId: 'bad', orderNumber: null, externalOrderId: 'X', externalOrderNumber: null, lines: [line], sentQtyByLine: new Map([['l1', 8]]) },
      { orderId: 'o1', orderNumber: 'SO-1', externalOrderId: 'MS-1', externalOrderNumber: null, lines: [line], sentQtyByLine: new Map([['l1', 8]]) },
    ],
    refundTotals: async (id) => { if (id === 'bad') throw new Error('boom'); return { gross: new Map([['l1', 2]]), netted: new Map() } },
  })
  const origError = console.error
  console.error = () => undefined
  try {
    // the failing order is COUNTED (the sweep reports it into the cron outcome), and the others still raise
    assert.deepEqual(await raiseRefundRemainderTasks('mintsoft', 50, mixed.d), { raised: 1, failed: 1 })
  } finally { console.error = origError }
})

test('a partly delivered remainder (shipped 8 then 9) is the SAME task per order and SKU, not a second "send 1" task', async () => {
  const seen = new Set<string>()
  const basisOf = async (shipped: number) => {
    const { d, raised } = deps({ shipped: async () => new Map([['l1', shipped]]) })
    await raiseRefundRemainderTasks('mintsoft', 50, d)
    return String(raised[0]!.dedupeBasis)
  }
  seen.add(await basisOf(8))
  seen.add(await basisOf(9))
  assert.equal(seen.size, 1)
})

test('a cursor pages through the orders: the next sweep continues after the last one examined, and wraps at the end', async () => {
  const all = ['o1', 'o2', 'o3', 'o4', 'o5']
  let cursor: string | null = null
  const asked: Array<string | null | undefined> = []
  const examined: string[] = []
  const { d } = deps({
    candidates: async (_c, limit, after) => {
      asked.push(after)
      return all.filter((id) => !after || id > after).slice(0, limit).map((orderId) => ({ orderId, orderNumber: orderId, externalOrderId: `MS-${orderId}`, externalOrderNumber: null, lines: [line], sentQtyByLine: new Map([['l1', 8]]) }))
    },
    refundTotals: async (id) => { examined.push(id); return { gross: new Map(), netted: new Map() } },
    readCursor: async () => cursor,
    writeCursor: async (_c, id) => { cursor = id },
  })
  await raiseRefundRemainderTasks('mintsoft', 2, d)
  await raiseRefundRemainderTasks('mintsoft', 2, d)
  await raiseRefundRemainderTasks('mintsoft', 2, d)
  await raiseRefundRemainderTasks('mintsoft', 2, d)
  assert.deepEqual(examined, ['o1', 'o2', 'o3', 'o4', 'o5', 'o1', 'o2'], 'the newest orders are reached, and the sweep wraps')
})

test('MEDIUM 3: a second genuine remainder on the same SKU raises a task even though the first one is done (the episode, not the SKU alone, is the dedupe key)', async () => {
  // A raise that behaves like the real one: the unique content hash is checked against EVERY earlier task, open or done.
  const seen = new Set<string>()
  const raise = async (task: { reason: string; dedupeBasis?: string; queryText: string }) => {
    const hash = createHash('sha256').update(`${task.reason}\n${task.dedupeBasis ?? task.queryText}`).digest('hex')
    if (seen.has(hash)) return false
    seen.add(hash)
    return true
  }
  // Episode 1: ordered 10, 8 shipped, 2 returned and refunded.
  const first = deps({ raise })
  assert.deepEqual(await raiseRefundRemainderTasks('mintsoft', 50, first.d), { raised: 1, failed: 0 })
  // The same facts again (and a partly delivered remainder): still the one task.
  assert.deepEqual(await raiseRefundRemainderTasks('mintsoft', 50, deps({ raise, shipped: async () => new Map([['l1', 9]]) }).d), { raised: 0, failed: 0 })
  // Episode 2: one MORE shipped unit comes back and is refunded (gross 2 -> 3, 7 now shipped-and-kept): a new task.
  const second = deps({ raise, refundTotals: async () => ({ gross: new Map([['l1', 3]]), netted: new Map([['l1', 0]]) }) })
  assert.deepEqual(await raiseRefundRemainderTasks('mintsoft', 50, second.d), { raised: 1, failed: 0 })
})

test('MED (r1): refunding an owed UNSHIPPED unit (gross and netted both +1) is the same episode: no conflicting second task; a further RETURNED shipped unit is a new one', async () => {
  const seen = new Set<string>()
  const raise = async (task: { reason: string; dedupeBasis?: string; queryText: string }) => {
    const hash = createHash('sha256').update(`${task.reason}\n${task.dedupeBasis ?? task.queryText}`).digest('hex')
    if (seen.has(hash)) return false
    seen.add(hash)
    return true
  }
  assert.deepEqual(await raiseRefundRemainderTasks('mintsoft', 50, deps({ raise }).d), { raised: 1, failed: 0 })
  // One of the 2 owed units is cancelled and refunded: gross 3, netted 1, remainder 1. Same returned-and-refunded count (2).
  const cancelled = deps({ raise, refundTotals: async () => ({ gross: new Map([['l1', 3]]), netted: new Map([['l1', 1]]) }) })
  assert.deepEqual(await raiseRefundRemainderTasks('mintsoft', 50, cancelled.d), { raised: 0, failed: 0 })
  // A further shipped unit comes back: gross 3, netted 0 -> new task.
  const returned = deps({ raise, refundTotals: async () => ({ gross: new Map([['l1', 3]]), netted: new Map([['l1', 0]]) }) })
  assert.deepEqual(await raiseRefundRemainderTasks('mintsoft', 50, returned.d), { raised: 1, failed: 0 })
})
