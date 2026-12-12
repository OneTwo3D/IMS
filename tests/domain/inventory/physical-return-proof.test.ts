import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_PHYSICAL_RETURN_RESTOCK_WAREHOUSE,
  isRestockWarehouse,
  normaliseRestockWarehouseSetting,
  physicalReturnProof,
  warehouseBookingProofBasis,
} from '../../../lib/domain/inventory/physical-return-proof'

const standard = { code: 'CBG', name: 'Cambridge', type: 'STANDARD' }
const quarantine = { code: 'QUA', name: 'Quarantine', type: 'QUARANTINE' }
const restockTyped = { code: 'RS1', name: 'Anything', type: 'RESTOCK' }
const restockByName = { code: 'X9', name: ' Restock ', type: 'STANDARD' }
const restockByCode = { code: 'restock', name: 'Returns bay', type: 'STANDARD' }

test('the default restock warehouse name is "restock", blank settings fall back to it', () => {
  assert.equal(DEFAULT_PHYSICAL_RETURN_RESTOCK_WAREHOUSE, 'restock')
  assert.equal(normaliseRestockWarehouseSetting(undefined), 'restock')
  assert.equal(normaliseRestockWarehouseSetting('   '), 'restock')
  assert.equal(normaliseRestockWarehouseSetting(' Returns-Bay '), 'returns-bay')
})

test('restock warehouse: by type, by code, or by name (equality only)', () => {
  assert.equal(isRestockWarehouse(restockTyped, undefined), true)
  assert.equal(isRestockWarehouse(restockByName, undefined), true)
  assert.equal(isRestockWarehouse(restockByCode, undefined), true)
  assert.equal(isRestockWarehouse(standard, undefined), false)
  assert.equal(isRestockWarehouse({ code: 'RESTOCK-DAMAGED', name: 'Restock damaged', type: 'STANDARD' }, undefined), false, 'contains is not equals')
  assert.equal(isRestockWarehouse({ code: 'RB', name: 'Returns bay', type: 'STANDARD' }, 'RB'), true, 'a configured code is honoured')
  assert.equal(isRestockWarehouse(restockByName, 'RB'), false, 'a configured value replaces the default')
})

test('a booking proves a return only into quarantine or the restock warehouse', () => {
  assert.equal(warehouseBookingProofBasis(quarantine, undefined), 'quarantine_booking')
  assert.equal(warehouseBookingProofBasis(restockTyped, undefined), 'restock_warehouse_booking')
  assert.equal(warehouseBookingProofBasis(standard, undefined), null)
})

test('physicalReturnProof: refund alone, other warehouse, quarantine, restock, Mintsoft return', () => {
  assert.deepEqual(physicalReturnProof({ bookedInto: null, configuredRestockWarehouse: undefined, wmsReturnLogged: false }), { proven: false, basis: null })
  assert.deepEqual(physicalReturnProof({ bookedInto: standard, configuredRestockWarehouse: undefined, wmsReturnLogged: false }), { proven: false, basis: null })
  assert.deepEqual(physicalReturnProof({ bookedInto: quarantine, configuredRestockWarehouse: undefined, wmsReturnLogged: false }), { proven: true, basis: 'quarantine_booking' })
  assert.deepEqual(physicalReturnProof({ bookedInto: restockByName, configuredRestockWarehouse: undefined, wmsReturnLogged: false }), { proven: true, basis: 'restock_warehouse_booking' })
  assert.deepEqual(physicalReturnProof({ bookedInto: null, configuredRestockWarehouse: undefined, wmsReturnLogged: true }), { proven: true, basis: 'wms_return_logged' })
  assert.deepEqual(physicalReturnProof({ bookedInto: standard, configuredRestockWarehouse: undefined, wmsReturnLogged: true }), { proven: true, basis: 'wms_return_logged' })
})
