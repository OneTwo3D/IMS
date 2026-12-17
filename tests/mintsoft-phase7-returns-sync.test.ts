import assert from 'node:assert/strict'
import test from 'node:test'
import * as normalizersNs from '../lib/connectors/mintsoft/api/normalizers.ts'
import * as returnsSyncNs from '../lib/connectors/mintsoft/sync/returns-sync.ts'

const normalizers = 'default' in normalizersNs
  ? normalizersNs.default as typeof import('../lib/connectors/mintsoft/api/normalizers.ts')
  : normalizersNs
const returnsSync = 'default' in returnsSyncNs
  ? returnsSyncNs.default as typeof import('../lib/connectors/mintsoft/sync/returns-sync.ts')
  : returnsSyncNs

test('normalizeMintsoftReturn accepts common Mintsoft return payload variants', () => {
  assert.deepEqual(
    normalizers.normalizeMintsoftReturn({
      ReturnId: 42,
      WarehouseId: 301,
      SKU: 'RET-SKU-1',
      Qty: '2',
      OrderNumber: 'WC-1001',
      Reason: 'Damaged',
      ReceivedAt: '2026-04-21T12:00:00.000Z',
    }),
    {
      externalReturnId: '42',
      externalWarehouseId: '301',
      sku: 'RET-SKU-1',
      qty: 2,
      orderReference: 'WC-1001',
      reason: 'Damaged',
      receivedAt: '2026-04-21T12:00:00.000Z',
      raw: {
        ReturnId: 42,
        WarehouseId: 301,
        SKU: 'RET-SKU-1',
        Qty: '2',
        OrderNumber: 'WC-1001',
        Reason: 'Damaged',
        ReceivedAt: '2026-04-21T12:00:00.000Z',
      },
    },
  )

  assert.equal(normalizers.normalizeMintsoftReturn({ foo: 'bar' }), null)
})

test('selectMintsoftReturnBinding prefers an explicit warehouse match and otherwise requires a single binding', () => {
  const bindings = [
    {
      id: 'b-1',
      externalWarehouseId: '301',
      warehouseId: 'w-1',
      returnsWarehouseId: null,
      returnsMode: 'POLL',
      active: true,
      connection: { active: true },
      warehouse: { code: 'MAIN', name: 'Main' },
    },
    {
      id: 'b-2',
      externalWarehouseId: '302',
      warehouseId: 'w-2',
      returnsWarehouseId: null,
      returnsMode: 'POLL',
      active: true,
      connection: { active: true },
      warehouse: { code: 'OVER', name: 'Overflow' },
    },
  ] as const

  assert.equal(
    returnsSync.selectMintsoftReturnBinding({ externalWarehouseId: '302' }, [...bindings])?.id,
    'b-2',
  )
  assert.equal(
    returnsSync.selectMintsoftReturnBinding({ externalWarehouseId: null }, [bindings[0]])?.id,
    'b-1',
  )
  assert.equal(
    returnsSync.selectMintsoftReturnBinding({ externalWarehouseId: null }, [...bindings]),
    null,
  )
})

test('isMintsoftReturnFullyMatched requires an order, product, and warehouse binding', () => {
  assert.equal(
    returnsSync.isMintsoftReturnFullyMatched({
      orderId: 'so-1',
      productId: 'prod-1',
      bindingId: 'binding-1',
    }),
    true,
  )

  assert.equal(
    returnsSync.isMintsoftReturnFullyMatched({
      orderId: 'so-1',
      productId: 'prod-1',
      bindingId: null,
    }),
    false,
  )
})

test('resolveMintsoftReturnWarehouseId preserves a restock destination on later polling updates', () => {
  assert.equal(
    returnsSync.resolveMintsoftReturnWarehouseId({
      existingStatus: 'RESTOCKED',
      existingWarehouseId: 'restock-wh',
      bindingWarehouseId: 'source-wh',
    }),
    'restock-wh',
  )

  assert.equal(
    returnsSync.resolveMintsoftReturnWarehouseId({
      existingStatus: 'NEW',
      existingWarehouseId: 'old-wh',
      bindingWarehouseId: 'source-wh',
    }),
    'source-wh',
  )
})

test('resolveBindingReturnsWarehouseId: the returns warehouse wins, null falls back to the binding warehouse, no binding is null', () => {
  assert.equal(returnsSync.resolveBindingReturnsWarehouseId({ warehouseId: 'mil1', returnsWarehouseId: 'rxt2' }), 'rxt2')
  assert.equal(returnsSync.resolveBindingReturnsWarehouseId({ warehouseId: 'mil1', returnsWarehouseId: null }), 'mil1')
  assert.equal(returnsSync.resolveBindingReturnsWarehouseId({ warehouseId: 'mil1' }), 'mil1')
  assert.equal(returnsSync.resolveBindingReturnsWarehouseId(null), null)
})

test('a configured returns warehouse is what the inbox row gets, and a RESTOCKED row still keeps the warehouse it was restocked into', () => {
  const effective = returnsSync.resolveBindingReturnsWarehouseId({ warehouseId: 'mil1', returnsWarehouseId: 'rxt2' })
  assert.equal(returnsSync.resolveMintsoftReturnWarehouseId({ existingStatus: 'NEW', existingWarehouseId: 'mil1', bindingWarehouseId: effective }), 'rxt2')
  assert.equal(returnsSync.resolveMintsoftReturnWarehouseId({ existingStatus: 'RESTOCKED', existingWarehouseId: 'mil1', bindingWarehouseId: effective }), 'mil1')
})

test('resolveMintsoftReturnsNextCursor replays the same overlap window when a failed record has no stable timestamp', () => {
  const since = new Date('2026-04-20T10:00:00.000Z')
  const startedAt = new Date('2026-04-21T10:00:00.000Z')

  assert.deepEqual(
    returnsSync.resolveMintsoftReturnsNextCursor({
      since,
      startedAt,
      earliestFailedReceivedAt: new Date('2026-04-21T09:00:00.000Z'),
      replayFullWindow: false,
    }),
    new Date('2026-04-21T09:00:00.000Z'),
  )

  // since is the previous cursor minus the 15 min overlap: an unplaceable failure holds the cursor at the previous cursor.
  assert.deepEqual(
    returnsSync.resolveMintsoftReturnsNextCursor({
      since,
      startedAt,
      earliestFailedReceivedAt: null,
      replayFullWindow: true,
    }),
    new Date('2026-04-20T10:15:00.000Z'),
  )
})

test('two failing returns in one run keep the cursor at the earliest failure, whatever their order', () => {
  const since = new Date('2026-04-20T10:00:00.000Z')
  const startedAt = new Date('2026-04-21T10:00:00.000Z')
  for (const order of [
    ['2026-04-21T08:00:00.000Z', '2026-04-21T09:00:00.000Z'],
    ['2026-04-21T09:00:00.000Z', '2026-04-21T08:00:00.000Z'],
  ]) {
    let state: returnsSyncNs.MintsoftReturnFailureState = { earliestFailedReceivedAt: null, replayFullWindow: false }
    for (const receivedAt of order) state = returnsSync.recordMintsoftReturnFailure(state, receivedAt)
    assert.equal(state.replayFullWindow, false)
    assert.deepEqual(
      returnsSync.resolveMintsoftReturnsNextCursor({ since, startedAt, ...state }),
      new Date('2026-04-21T08:00:00.000Z'),
    )
  }
})

test('a failing return with no parseable timestamp holds the cursor and never lets it pass a parseable failure', () => {
  const since = new Date('2026-04-20T10:00:00.000Z')
  const startedAt = new Date('2026-04-21T10:00:00.000Z')
  let state: returnsSyncNs.MintsoftReturnFailureState = { earliestFailedReceivedAt: null, replayFullWindow: false }
  state = returnsSync.recordMintsoftReturnFailure(state, '2026-04-21T08:00:00.000Z')
  state = returnsSync.recordMintsoftReturnFailure(state, null)
  assert.deepEqual(
    returnsSync.resolveMintsoftReturnsNextCursor({ since, startedAt, ...state }),
    new Date('2026-04-20T10:15:00.000Z'),
  )
})

test('the cursor never moves earlier than the previous cursor, and a failure stamped after the run start holds it', () => {
  const since = new Date('2026-04-20T10:00:00.000Z')
  const previousCursor = new Date('2026-04-20T10:15:00.000Z')
  const startedAt = new Date('2026-04-21T10:00:00.000Z')
  assert.deepEqual(
    returnsSync.resolveMintsoftReturnsNextCursor({ since, startedAt, earliestFailedReceivedAt: new Date('2026-01-01T00:00:00.000Z'), replayFullWindow: false }),
    previousCursor,
  )
  // Floor on the replay path too: an unplaceable failure plus an old failure in the same run.
  assert.deepEqual(
    returnsSync.resolveMintsoftReturnsNextCursor({ since, startedAt, earliestFailedReceivedAt: new Date('2026-01-01T00:00:00.000Z'), replayFullWindow: true }),
    previousCursor,
  )
  const skewed = returnsSync.recordMintsoftReturnFailure({ earliestFailedReceivedAt: null, replayFullWindow: false }, '2026-04-21T10:30:00.000Z', startedAt)
  assert.equal(skewed.replayFullWindow, true)
})

/* eslint-disable @typescript-eslint/no-explicit-any */
type FakeRow = { id: string; productId: string | null; sku: string | null; erasedAt: Date | null; orderId: string | null; qty: number | null; warehouseId: string | null }
function fakeTx(existing: FakeRow | null) {
  const calls: Array<{ op: string; args: Record<string, any> }> = []
  return {
    calls,
    wmsReturnsInbox: {
      findUnique: async (args: Record<string, any>) => { calls.push({ op: 'findUnique', args }); return existing },
      update: async (args: Record<string, any>) => { calls.push({ op: 'update', args }); return { ...existing, ...args.data } },
      upsert: async (args: Record<string, any>) => { calls.push({ op: 'upsert', args }); return { id: 'r1', productId: args.update.productId, sku: args.update.sku, erasedAt: null } },
    },
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */
const polled = { connector: 'mintsoft', externalReturnId: '42', orderId: 'o1', productId: 'p-new', sku: 'RENAMED', qty: 9, reason: null, reference: 'x', warehouseId: 'w1', receivedAt: null, rawPayload: {}, status: 'NEW' }
const handledRow: FakeRow = { id: 'r1', productId: 'p1', sku: 'OLD', erasedAt: null, orderId: 'o0', qty: 2, warehouseId: 'w2' }
const write = (tx: ReturnType<typeof fakeTx>, status: string | null) => returnsSync.writeMintsoftReturnInboxRow(tx as never, {
  inboxKey: { k: 1 } as never, locked: status ? { status, warehouseId: 'w2' } : null, create: polled as never, bindingWarehouseId: 'w1', now: new Date(),
})

test('a RESTOCKED return is frozen entirely on re-read', async () => {
  for (const row of [handledRow, { ...handledRow, productId: null, orderId: null }]) {
    const tx = fakeTx(row)
    const res = await write(tx, 'RESTOCKED')
    assert.equal(res.outcome, 'unchanged')
    assert.deepEqual(tx.calls.map((c) => c.op), ['findUnique'])
  }
})

test('every status other than RESTOCKED gets the full development refresh, keeping its status', async () => {
  for (const status of ['NEW', 'UNDER_REVIEW', 'QUARANTINED', 'REFUNDED_ONLY', 'REPLACED', 'INSPECT', 'DISMISSED']) {
    const tx = fakeTx(handledRow)
    const res = await write(tx, status)
    assert.equal(res.outcome, 'written', status)
    const up = tx.calls.find((c) => c.op === 'upsert')!
    assert.equal(up.args.update.sku, 'RENAMED', status)
    assert.equal(up.args.update.productId, 'p-new', status)
    assert.equal(up.args.update.orderId, 'o1', status)
    assert.equal(up.args.update.qty, 9, status)
    assert.equal('status' in up.args.update, false, status)
  }
})

test('a NEW (or absent) return row is still refreshed from the warehouse record', async () => {
  const tx = fakeTx(null)
  await write(tx, 'NEW')
  const up = tx.calls.find((c) => c.op === 'upsert')!
  assert.equal(up.args.update.sku, 'RENAMED')
  assert.equal(up.args.update.warehouseId, 'w1')
  assert.equal('status' in up.args.update, false)
  const tx2 = fakeTx(null)
  await write(tx2, null)
  assert.equal(tx2.calls.some((c) => c.op === 'upsert'), true)
})
