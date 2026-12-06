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
      returnsMode: 'POLL',
      active: true,
      connection: { active: true },
      warehouse: { code: 'MAIN', name: 'Main' },
    },
    {
      id: 'b-2',
      externalWarehouseId: '302',
      warehouseId: 'w-2',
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

test('re-reading an imported return is an inbox upsert on the unique return key and books no stock', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../lib/connectors/mintsoft/sync/returns-sync.ts', import.meta.url), 'utf8')
  assert.match(src, /connector_externalReturnId/)
  assert.match(src, /wmsReturnsInbox\.upsert/)
  assert.doesNotMatch(src, /stockMovement|stockLayer|inventoryLevel|restock\w*\(/i)
  // The update branch never touches status, so an already-restocked return stays restocked when re-read.
  const update = src.slice(src.indexOf('update: {', src.indexOf('wmsReturnsInbox.upsert')), src.indexOf('select: {', src.indexOf('update: {', src.indexOf('wmsReturnsInbox.upsert'))))
  assert.doesNotMatch(update, /status:/)
})
