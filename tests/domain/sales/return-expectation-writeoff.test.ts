import assert from 'node:assert/strict'
import test from 'node:test'

import { ageInDays, tailValue } from '../../../lib/domain/sales/return-expectation-writeoff'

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
