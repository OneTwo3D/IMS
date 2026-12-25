import assert from 'node:assert/strict'
import test from 'node:test'
import { planA2Reclassification, valueA2Order } from '@/lib/connectors/xero/daily-sync'

/**
 * A later Group A2 pass must not value new units at a layer the order already holds: a pin does not reduce the layer's
 * remaining quantity, so taking from the oldest layer again priced a backorder's goods at the first units' cost.
 */
type Layers = Array<{ id: string; remainingQty: number; unitCostBase: number }>

function value(input: { qty: number; pinned: Array<{ costLayerId: string; qty: number; unitCostBase: number }>; layers: Layers }) {
  const row = {
    id: 'alloc', lineId: 'line', productId: 'p', warehouseId: 'w', qty: input.qty,
    costLayerSnapshot: input.pinned.map((entry) => ({ costLayerId: entry.costLayerId, qty: entry.qty.toFixed(6), unitCostBase: entry.unitCostBase.toFixed(6), postedUnitCostBase: entry.unitCostBase.toFixed(6) })),
  }
  const order = { id: 'o', allocations: [row], shipments: [], refunds: [] }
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
