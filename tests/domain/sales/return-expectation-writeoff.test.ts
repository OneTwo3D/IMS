import assert from 'node:assert/strict'
import test from 'node:test'

import { ageInDays, isRestockWarehouse, isReturnProofWarehouse, provenUnitsByKey, proofKey, tailValue } from '../../../lib/domain/sales/return-expectation-writeoff'

test('the restock warehouse is recognised by type, name or code; quarantine by type; an ordinary warehouse is neither', () => {
  assert.equal(isRestockWarehouse({ type: 'RESTOCK', name: 'Returns bay' }), true)
  assert.equal(isRestockWarehouse({ type: 'STANDARD', name: ' Restock ' }), true)
  assert.equal(isRestockWarehouse({ type: 'STANDARD', name: 'Main', code: 'RESTOCK' }), true)
  assert.equal(isRestockWarehouse({ type: 'STANDARD', name: 'Main', code: 'MIL1' }), false)
  assert.equal(isRestockWarehouse(null), false)
  assert.equal(isReturnProofWarehouse({ type: 'QUARANTINE', name: 'Q' }), true)
  assert.equal(isReturnProofWarehouse({ type: 'STANDARD', name: 'Main' }), false)
})

test('proof: every logged Mintsoft row counts; another connector only when booked into quarantine or restock; movements only into those warehouses', () => {
  const quarantine = { type: 'QUARANTINE', name: 'Q' }
  const main = { type: 'STANDARD', name: 'Main' }
  const proven = provenUnitsByKey({
    inboxRows: [
      { orderId: 'o1', productId: 'p1', qty: '2', connector: 'mintsoft', status: 'NEW', warehouse: null },
      { orderId: 'o1', productId: 'p1', qty: '1', connector: 'shiphero', status: 'RESTOCKED', warehouse: quarantine },
      { orderId: 'o1', productId: 'p1', qty: '5', connector: 'shiphero', status: 'RESTOCKED', warehouse: main },
      { orderId: 'o1', productId: 'p1', qty: '5', connector: 'shiphero', status: 'NEW', warehouse: quarantine },
      { orderId: null, productId: 'p1', qty: '9', connector: 'mintsoft', status: 'NEW', warehouse: null },
    ],
    movements: [
      { referenceId: 'o1', productId: 'p1', qty: '1', toWarehouse: { type: 'RESTOCK', name: 'R' } },
      { referenceId: 'o1', productId: 'p1', qty: '7', toWarehouse: main },
    ],
  })
  assert.equal(proven.get(proofKey('o1', 'p1'))?.toFixed(0), '4')
  assert.equal(proven.size, 1)
})

test('age is whole days: 30 days old is 30, 29 days 23 hours is 29', () => {
  const now = new Date('2026-12-12T12:00:00Z')
  assert.equal(ageInDays(new Date('2026-11-12T12:00:00Z'), now), 30)
  assert.equal(ageInDays(new Date('2026-11-12T12:00:01Z'), now), 29)
  assert.equal(ageInDays(new Date('2027-01-01T00:00:00Z'), now), 0)
})

test('tailValue prices the LAST units of a snapshot', () => {
  const entries = [{ qty: '1.000000', unitCostBase: '10', poLineId: null, sourceCostLayerId: null }, { qty: '2.000000', unitCostBase: '20', poLineId: null, sourceCostLayerId: null }]
  assert.equal(tailValue(entries, 3, 1).toFixed(2), '20.00')
  assert.equal(tailValue(entries, 3, 3).toFixed(2), '50.00')
  assert.equal(tailValue(entries, 2, 1).toFixed(2), '20.00', 'with one unit already written off the tail ends at unit 2 (the first unit of the 20 entry)')
  assert.equal(tailValue(entries, 1, 1).toFixed(2), '10.00')
})
