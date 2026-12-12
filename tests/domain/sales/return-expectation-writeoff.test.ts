import assert from 'node:assert/strict'
import test from 'node:test'

import { ageInDays, provenUnitsByKey, proofKey, tailValue } from '../../../lib/domain/sales/return-expectation-writeoff'

test('proof by booking uses the shared rule: Restock TYPE counts under any name; a warehouse merely named Restock but STANDARD does not', () => {
  const run = (warehouse: { type: string; name: string; code: string }) =>
    provenUnitsByKey({
      inboxRows: [],
      movements: [{ referenceId: 'o1', productId: 'p1', qty: '3', toWarehouse: warehouse }],
    }).get(proofKey('o1', 'p1'))?.toFixed(0)
  assert.equal(run({ type: 'RESTOCK', name: 'Returns bay', code: 'RB' }), '3')
  assert.equal(run({ type: 'QUARANTINE', name: 'Q', code: 'Q' }), '3')
  assert.equal(run({ type: 'STANDARD', name: 'Restock', code: 'RESTOCK' }), undefined)
})

test('proof: every non-dismissed logged row counts; a DISMISSED or erased row never does; a booking into an ordinary warehouse does not', () => {
  const quarantine = { type: 'QUARANTINE', name: 'Q' }
  const main = { type: 'STANDARD', name: 'Main' }
  const proven = provenUnitsByKey({
    inboxRows: [
      { orderId: 'o1', productId: 'p1', qty: '2', connector: 'mintsoft', status: 'NEW', warehouse: null },
      { orderId: 'o1', productId: 'p1', qty: '1', connector: 'shiphero', status: 'RESTOCKED', warehouse: quarantine },
      { orderId: 'o1', productId: 'p1', qty: '5', connector: 'mintsoft', status: 'DISMISSED', warehouse: null },
      { orderId: 'o1', productId: 'p1', qty: '5', connector: 'mintsoft', status: 'NEW', erasedAt: new Date(), warehouse: null },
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
