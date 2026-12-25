import assert from 'node:assert/strict'
import test from 'node:test'
import { planA2Reclassification, valueA2Order } from '@/lib/connectors/xero/daily-sync'

/**
 * A later Group A2 pass must not value new units at a layer the order already holds: a pin does not reduce the layer's
 * remaining quantity, so taking from the oldest layer again priced a backorder's goods at the first units' cost.
 */
type Layers = Array<{ id: string; remainingQty: number; unitCostBase: number }>

function value(input: { qty: number; pinned: Array<{ costLayerId: string; qty: number; unitCostBase: number; source?: string }>; layers: Layers; refunded?: number }) {
  const row = {
    id: 'alloc', lineId: 'line', productId: 'p', warehouseId: 'w', qty: input.qty,
    costLayerSnapshot: input.pinned.map((entry) => ({ costLayerId: entry.costLayerId, qty: entry.qty.toFixed(6), unitCostBase: entry.unitCostBase.toFixed(6), postedUnitCostBase: entry.unitCostBase.toFixed(6), ...(entry.source ? { source: entry.source } : {}) })),
  }
  const refunds = input.refunded
    ? [{ lines: [{ costLayerSnapshot: [{ costLayerId: input.pinned[0]!.costLayerId, qty: input.refunded.toFixed(6), unitCostBase: input.pinned[0]!.unitCostBase.toFixed(6), source: 'allocation', orderAllocationId: 'alloc' }] }] }]
    : []
  const order = { id: 'o', allocations: [row], shipments: [], refunds }
  const snapshot = new Map([['p|w', input.layers.map((layer) => ({ ...layer }))]])
  const valued = valueA2Order(order, planA2Reclassification(order), snapshot)
  return { cost: valued.orderCostValue.toNumber(), left: snapshot.get('p|w')!.map((layer) => layer.remainingQty) }
}

test('the units the order holds are passed over, and left in place for the orders valued after it', () => {
  const result = value({ qty: 6, pinned: [{ costLayerId: 'old', qty: 4, unitCostBase: 4 }], layers: [{ id: 'old', remainingQty: 4, unitCostBase: 4 }, { id: 'new', remainingQty: 2, unitCostBase: 9 }] })
  assert.equal(result.cost, 18)
  assert.deepEqual(result.left, [4, 0])
})

test('where the rest of the stock cannot cover the quantity it is still valued, from anywhere', () => {
  const result = value({ qty: 6, pinned: [{ costLayerId: 'old', qty: 4, unitCostBase: 4 }], layers: [{ id: 'old', remainingQty: 4, unitCostBase: 4 }, { id: 'new', remainingQty: 1, unitCostBase: 9 }] })
  assert.equal(result.cost, 13)
  assert.deepEqual(result.left, [3, 0])
})

test('units a refund took out of the pins are no longer held, so their layer can value the next units', () => {
  // 4 were pinned at 4.00, 2 of them refunded before shipping (2 left on the row), then 4 more were allocated to it.
  const result = value({ qty: 6, pinned: [{ costLayerId: 'old', qty: 4, unitCostBase: 4 }], refunded: 2, layers: [{ id: 'old', remainingQty: 4, unitCostBase: 4 }, { id: 'new', remainingQty: 4, unitCostBase: 9 }] })
  assert.equal(result.cost, 26, '2 at 4.00 and 2 at 9.00')
  assert.deepEqual(result.left, [2, 2])
})

test('an entry for units that have already left holds nothing on its layer', () => {
  const result = value({ qty: 6, pinned: [{ costLayerId: 'old', qty: 4, unitCostBase: 4, source: 'shipment' }], layers: [{ id: 'old', remainingQty: 4, unitCostBase: 4 }, { id: 'new', remainingQty: 2, unitCostBase: 9 }] })
  assert.equal(result.cost, 8, 'the 2 units still to value come from the oldest layer')
  assert.deepEqual(result.left, [2, 2])
})
