import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveRestockWarehouseId, restockWarehouseOptions } from '../../../lib/domain/inventory/restock-warehouse-options'

const warehouses = [
  { id: 'mil', code: 'MIL1', type: 'STANDARD', active: true },
  { id: 'rxt', code: 'RXT2', type: 'STANDARD', active: true },
  { id: 'qar', code: 'QAR', type: 'QUARANTINE', active: true },
  { id: 'old', code: 'OLD', type: 'STANDARD', active: false },
]
const ids = (list: Array<{ id: string }>) => list.map((w) => w.id)

test('restock dialog options: Unsellable on a returns-only return lists only quarantine; everything else keeps the old rule', () => {
  assert.deepEqual(ids(restockWarehouseOptions(warehouses, { conditionCheck: true, condition: 'UNSELLABLE', returnsOnly: true })), ['qar'])
  assert.deepEqual(ids(restockWarehouseOptions(warehouses, { conditionCheck: true, condition: 'SELLABLE', returnsOnly: true })), ['mil', 'rxt'])
  assert.deepEqual(ids(restockWarehouseOptions(warehouses, { conditionCheck: true, condition: 'UNSELLABLE', returnsOnly: false })), ['mil', 'rxt'], 'main-warehouse return: never quarantine')
  assert.deepEqual(ids(restockWarehouseOptions(warehouses, { conditionCheck: true, condition: '', returnsOnly: true })), ['mil', 'rxt'])
  assert.deepEqual(ids(restockWarehouseOptions(warehouses, { conditionCheck: false, condition: 'UNSELLABLE', returnsOnly: true })), ['mil', 'rxt', 'qar'], 'switch off: active warehouses')
})

test('the selected restock warehouse is always one of the options', () => {
  const unsellable = restockWarehouseOptions(warehouses, { conditionCheck: true, condition: 'UNSELLABLE', returnsOnly: true })
  assert.equal(resolveRestockWarehouseId(unsellable, 'rxt', 'RXT2'), 'qar')
  const sellable = restockWarehouseOptions(warehouses, { conditionCheck: true, condition: 'SELLABLE', returnsOnly: true })
  assert.equal(resolveRestockWarehouseId(sellable, 'qar', 'RXT2'), 'rxt', 'back to the warehouse the return is staged in')
  assert.equal(resolveRestockWarehouseId(sellable, 'mil', 'RXT2'), 'mil', 'a still-offered choice is kept')
  assert.equal(resolveRestockWarehouseId([], 'x', null), '')
})
