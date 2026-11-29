import assert from 'node:assert/strict'
import test from 'node:test'

import { Prisma } from '../../../app/generated/prisma/client'
import { planUnshippedTrim } from '../../../lib/domain/sales/refund-unshipped-trim-plan'

const D = (v: string) => new Prisma.Decimal(v)
const simple = (id: string, productId: string, qty: string) => ({ id, qty, requirements: [{ productId, factor: D('1') }] })
const summary = (steps: ReturnType<typeof planUnshippedTrim>) => steps.map((s) => [s.productId, s.warehouseId, s.qty.toFixed(4)])

test('a kit trims every component in proportion to the refunded kits', () => {
  const steps = planUnshippedTrim({
    lines: [{ id: 'L', qty: '4', requirements: [{ productId: 'c1', factor: D('1') }, { productId: 'c2', factor: D('3') }] }],
    rows: [
      { lineId: 'L', productId: 'c1', warehouseId: 'w', qty: '4' },
      { lineId: 'L', productId: 'c2', warehouseId: 'w', qty: '12' },
    ],
    committed: [],
    refundedByLine: new Map([['L', '1']]),
    noDemand: false,
  })
  assert.deepEqual(summary(steps), [['c1', 'w', '1.0000'], ['c2', 'w', '3.0000']])
})

test('the trim is spread over warehouse rows, largest room first, and never below a committed row', () => {
  const steps = planUnshippedTrim({
    lines: [simple('L', 'p', '10')],
    rows: [
      { lineId: 'L', productId: 'p', warehouseId: 'w1', qty: '6' },
      { lineId: 'L', productId: 'p', warehouseId: 'w2', qty: '4' },
    ],
    committed: [{ lineId: 'L', productId: 'p', warehouseId: 'w1', qty: '5' }],
    refundedByLine: new Map([['L', '5']]),
    noDemand: false,
  })
  // keep = max(10 - 5, committed 5) = 5; current 10; excess 5. w1 has room 1, w2 room 4.
  assert.deepEqual(summary(steps), [['p', 'w2', '4.0000'], ['p', 'w1', '1.0000']])
})

test('a partly allocated line is not trimmed for units that were never reserved', () => {
  const steps = planUnshippedTrim({
    lines: [simple('L', 'p', '5')],
    rows: [{ lineId: 'L', productId: 'p', warehouseId: 'w', qty: '3' }],
    committed: [],
    refundedByLine: new Map([['L', '2']]),
    noDemand: false,
  })
  assert.deepEqual(steps, [])
})

test('already at target (a replay) trims nothing', () => {
  const steps = planUnshippedTrim({
    lines: [simple('L', 'p', '5')],
    rows: [{ lineId: 'L', productId: 'p', warehouseId: 'w', qty: '3' }],
    committed: [{ lineId: 'L', productId: 'p', warehouseId: 'w', qty: '3' }],
    refundedByLine: new Map([['L', '2']]),
    noDemand: false,
  })
  assert.deepEqual(steps, [])
})

test('a row for a component the requirements do not name skips the whole line (a stale pin is not "no demand")', () => {
  const steps = planUnshippedTrim({
    lines: [simple('L', 'p', '5')],
    rows: [{ lineId: 'L', productId: 'old-component', warehouseId: 'w', qty: '5' }],
    committed: [],
    refundedByLine: new Map([['L', '5']]),
    noDemand: false,
  })
  assert.deepEqual(steps, [])
})

test('no demand (cancelled or refunded in full) releases everything above what committed shipments cover', () => {
  const steps = planUnshippedTrim({
    lines: [simple('L', 'p', '5')],
    rows: [{ lineId: 'L', productId: 'p', warehouseId: 'w', qty: '5' }],
    committed: [{ lineId: 'L', productId: 'p', warehouseId: 'w', qty: '2' }],
    refundedByLine: new Map(),
    noDemand: true,
  })
  assert.deepEqual(summary(steps), [['p', 'w', '3.0000']])
})

test('the committed floor can exceed what the refund would leave: committed rows are kept', () => {
  const steps = planUnshippedTrim({
    lines: [simple('L', 'p', '5')],
    rows: [{ lineId: 'L', productId: 'p', warehouseId: 'w', qty: '5' }],
    committed: [{ lineId: 'L', productId: 'p', warehouseId: 'w', qty: '4' }],
    refundedByLine: new Map([['L', '3']]),
    noDemand: false,
  })
  // target 2 but 4 are committed: keep 4, release 1.
  assert.deepEqual(summary(steps), [['p', 'w', '1.0000']])
})

test('the excess is floored to the column scale, never rounded up past what the arithmetic allows', () => {
  const steps = planUnshippedTrim({
    lines: [{ id: 'L', qty: '2', requirements: [{ productId: 'c', factor: D('0.33335') }] }],
    rows: [{ lineId: 'L', productId: 'c', warehouseId: 'w', qty: '0.6667' }],
    committed: [],
    refundedByLine: new Map([['L', '1']]),
    noDemand: false,
  })
  // keep 0.33335, current 0.6667, excess 0.33335 -> floored 0.3333.
  assert.deepEqual(summary(steps), [['c', 'w', '0.3333']])
})

// --- unshippedDemandRemains (no-refund close: "is anything still owed?") ---
import { unshippedDemandRemains } from '@/lib/domain/sales/refund-unshipped-trim-plan'
import { subtractShippedLayers } from '@/lib/domain/sales/allocation-service'


test('unshippedDemandRemains: a fully shipped simple line owes nothing; a short one does', () => {
  const lines = [{ id: 'l1', qty: 4, requirements: [{ productId: 'p', factor: D('1') }] }]
  assert.equal(unshippedDemandRemains({ lines, committed: [{ lineId: 'l1', productId: 'p', warehouseId: 'w', qty: 4 }], refundedByLine: new Map() }), false)
  assert.equal(unshippedDemandRemains({ lines, committed: [{ lineId: 'l1', productId: 'p', warehouseId: 'w', qty: 2 }], refundedByLine: new Map() }), true)
})

test('unshippedDemandRemains: refunded units are not owed', () => {
  const lines = [{ id: 'l1', qty: 4, requirements: [{ productId: 'p', factor: D('1') }] }]
  assert.equal(unshippedDemandRemains({ lines, committed: [{ lineId: 'l1', productId: 'p', warehouseId: 'w', qty: 3 }], refundedByLine: new Map([['l1', 1]]) }), false)
})

test('unshippedDemandRemains: a kit is compared per component requirement, not as a summed quantity', () => {
  const lines = [{ id: 'k', qty: 2, requirements: [{ productId: 'a', factor: D('2') }, { productId: 'b', factor: D('1') }] }]
  const shippedAll = [{ lineId: 'k', productId: 'a', warehouseId: 'w', qty: 4 }, { lineId: 'k', productId: 'b', warehouseId: 'w', qty: 2 }]
  assert.equal(unshippedDemandRemains({ lines, committed: shippedAll, refundedByLine: new Map() }), false, 'all components shipped: owed nothing though 6 != 2')
  assert.equal(unshippedDemandRemains({ lines, committed: shippedAll.slice(0, 1), refundedByLine: new Map() }), true, 'one component missing')
})

test('unshippedDemandRemains: a line with no requirements (a fee or note line) owes nothing', () => {
  assert.equal(unshippedDemandRemains({ lines: [{ id: 'fee', qty: 1, requirements: [] }], committed: [], refundedByLine: new Map() }), false)
})

test('subtractShippedLayers: the same layer first, then FIFO for a layer dispatch took instead', () => {
  const pinned = [
    { costLayerId: 'L1', qty: '2.000000', unitCostBase: '4', postedUnitCostBase: '4' },
    { costLayerId: 'L2', qty: '2.000000', unitCostBase: '9', postedUnitCostBase: '9' },
  ]
  const same = subtractShippedLayers(pinned, [{ costLayerId: 'L2', qty: '2.000000', unitCostBase: '9' }])
  assert.deepEqual(same.map((e) => [e.costLayerId, e.qty]), [['L1', '2.000000']], 'L2 shipped: L1 is what is left (not the start of the snapshot minus 2)')
  const other = subtractShippedLayers(pinned, [{ costLayerId: 'L9', qty: '3.000000', unitCostBase: '5' }])
  assert.equal(other.reduce((sum, e) => sum + Number(e.qty), 0), 1, 'a layer dispatch took that the row did not pin comes off FIFO')
})
