import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isRestockWarehouse,
  physicalReturnProof,
  warehouseBookingProofBasis,
} from '../../../lib/domain/inventory/physical-return-proof'

const standard = { code: 'CBG', name: 'Cambridge', type: 'STANDARD' }
const quarantine = { code: 'QUA', name: 'Quarantine', type: 'QUARANTINE' }
const restockTyped = { code: 'RESTOCK', name: 'Restock', type: 'RESTOCK' }
const restockTypedOtherNames = { code: 'RS1', name: 'Anything', type: 'RESTOCK' }
const namedRestockButStandard = { code: 'RESTOCK', name: ' Restock ', type: 'STANDARD' }

test('restock warehouse: by TYPE only; a warehouse named or coded Restock but typed Standard is not it', () => {
  assert.equal(isRestockWarehouse(restockTyped), true)
  assert.equal(isRestockWarehouse(restockTypedOtherNames), true, 'type is the flag, code and name play no part')
  assert.equal(isRestockWarehouse(namedRestockButStandard), false)
  assert.equal(isRestockWarehouse({ code: 'RES', name: 'Restock', type: null }), false)
  assert.equal(isRestockWarehouse(standard), false)
  assert.equal(isRestockWarehouse(quarantine), false)
})

test('a booking proves a return only into quarantine or a Restock-type warehouse', () => {
  assert.equal(warehouseBookingProofBasis(quarantine), 'quarantine_booking')
  assert.equal(warehouseBookingProofBasis(restockTyped), 'restock_warehouse_booking')
  assert.equal(warehouseBookingProofBasis(namedRestockButStandard), null)
  assert.equal(warehouseBookingProofBasis(standard), null)
})

test('physicalReturnProof: refund alone, other warehouse, quarantine, restock, Mintsoft return', () => {
  assert.deepEqual(physicalReturnProof({ bookedInto: null, wmsReturnLogged: false }), { proven: false, basis: null })
  assert.deepEqual(physicalReturnProof({ bookedInto: standard, wmsReturnLogged: false }), { proven: false, basis: null })
  assert.deepEqual(physicalReturnProof({ bookedInto: namedRestockButStandard, wmsReturnLogged: false }), { proven: false, basis: null })
  assert.deepEqual(physicalReturnProof({ bookedInto: quarantine, wmsReturnLogged: false }), { proven: true, basis: 'quarantine_booking' })
  assert.deepEqual(physicalReturnProof({ bookedInto: restockTyped, wmsReturnLogged: false }), { proven: true, basis: 'restock_warehouse_booking' })
  assert.deepEqual(physicalReturnProof({ bookedInto: null, wmsReturnLogged: true }), { proven: true, basis: 'wms_return_logged' })
  assert.deepEqual(physicalReturnProof({ bookedInto: standard, wmsReturnLogged: true }), { proven: true, basis: 'wms_return_logged' })
})
