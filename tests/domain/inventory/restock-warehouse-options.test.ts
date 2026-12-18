import assert from 'node:assert/strict'
import test from 'node:test'
import { initialRestockWarehouseId, resolveRestockWarehouseId, restockWarehouseOptions } from '../../../lib/domain/inventory/restock-warehouse-options'
import { isQuarantineWarehouseType, wmsReturnRestockRefusal } from '../../../lib/domain/inventory/quarantine-warehouse'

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

test('open-time preselection never lands on a warehouse the server refuses for an ordinary return', () => {
  // The dashboard lists warehouses active first, then by code: a quarantine warehouse can sort first.
  const sorted = [
    { id: 'aqar', code: 'AAA-QAR', type: 'QUARANTINE', active: true },
    { id: 'mil', code: 'MIL1', type: 'STANDARD', active: true },
    { id: 'rxt', code: 'RXT2', type: 'STANDARD', active: true },
  ]
  // The return's own warehouse is not on the list (unknown or inactive): the old fallback took the first active warehouse, here the quarantine one.
  assert.equal(initialRestockWarehouseId(sorted, { conditionCheck: true, itemWarehouseCode: null }), 'mil')
  assert.equal(initialRestockWarehouseId(sorted, { conditionCheck: true, itemWarehouseCode: 'GONE' }), 'mil')
  assert.equal(initialRestockWarehouseId(sorted, { conditionCheck: true, itemWarehouseCode: 'RXT2' }), 'rxt', 'the warehouse the return is staged in wins')
  assert.equal(initialRestockWarehouseId(sorted, { conditionCheck: false, itemWarehouseCode: null }), 'aqar', 'switch off: nothing is refused, first active')
  assert.equal(initialRestockWarehouseId([sorted[0]], { conditionCheck: true, itemWarehouseCode: null }), '', 'only quarantine on offer: nothing preselected')
})

test('the dialog options and the server check agree for every condition, warehouse type and returns-only state', () => {
  const types: Array<string | null> = ['STANDARD', 'QUARANTINE', 'RESTOCK', null]
  const list = types.map((type, index) => ({ id: `w${index}`, code: `C${index}`, type, active: true }))
  for (const condition of ['SELLABLE', 'UNSELLABLE'] as const) {
    for (const returnsOnly of [false, true]) {
      // The dialog disables Confirm for Unsellable on a return that is not returns-only (the hint explains), so only confirmable combinations are compared.
      if (condition === 'UNSELLABLE' && !returnsOnly) continue
      const offered = new Set(ids(restockWarehouseOptions(list, { conditionCheck: true, condition, returnsOnly })))
      for (const warehouse of list) {
        const refused = wmsReturnRestockRefusal({ enabled: true, condition, warehouse, returnsOnly }) != null
        assert.equal(offered.has(warehouse.id), !refused, `${condition} returnsOnly=${returnsOnly} type=${warehouse.type}`)
        assert.equal(isQuarantineWarehouseType(warehouse.type), warehouse.type === 'QUARANTINE')
      }
    }
  }
  // Whatever is preselected at open time passes the server check once the condition is Sellable.
  const open = list.find((warehouse) => warehouse.id === initialRestockWarehouseId(list, { conditionCheck: true, itemWarehouseCode: null }))
  assert.ok(open)
  assert.equal(wmsReturnRestockRefusal({ enabled: true, condition: 'SELLABLE', warehouse: open }), null)
})
