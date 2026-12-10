import assert from 'node:assert/strict'
import test from 'node:test'

import { splitShipmentCogsForLateCost } from '@/lib/domain/accounting/group-b-late-cost-transit'

const base = { cogs: 36, transit: 6, preAllocation: 0, costedOnShipment: false, transitAccountMapped: true }
const show = (input: Parameters<typeof splitShipmentCogsForLateCost>[0]) => {
  const split = splitShipmentCogsForLateCost(input)
  return { relief: split.relief.toString(), transit: split.transit.toString(), inventoryRestore: split.inventoryRestore.toString() }
}

test('a late cost after Group A2: relief at the old cost, the share to Transit', () => {
  assert.deepEqual(show(base), { relief: '30', transit: '6', inventoryRestore: '0' })
})

test('a late cost before Group A2: A2 relieved Inventory by the share, so Group B relieves it all from Allocated and puts it back in Inventory', () => {
  assert.deepEqual(show({ ...base, preAllocation: 6 }), { relief: '36', transit: '6', inventoryRestore: '6' })
})

test('costed straight from Inventory: relief at the old cost, the pre-allocation part is irrelevant', () => {
  assert.deepEqual(show({ ...base, costedOnShipment: true, preAllocation: 6 }), { relief: '30', transit: '6', inventoryRestore: '0' })
})

test('a decrease debits Transit', () => {
  assert.deepEqual(show({ ...base, cogs: 24, transit: -6 }), { relief: '30', transit: '-6', inventoryRestore: '0' })
})

test('nothing recorded, no Transit account, or a split that would relieve a negative amount: the journal is unchanged', () => {
  const unchanged = { relief: '36', transit: '0', inventoryRestore: '0' }
  assert.deepEqual(show({ ...base, transit: null, preAllocation: null }), unchanged)
  assert.deepEqual(show({ ...base, transit: 0 }), unchanged)
  assert.deepEqual(show({ ...base, transitAccountMapped: false }), unchanged)
  assert.deepEqual(show({ ...base, transit: 40 }), unchanged)
})

test('every split balances: DR COGS + DR Inventory = CR relief + CR Transit', () => {
  for (const input of [base, { ...base, preAllocation: 6 }, { ...base, costedOnShipment: true }, { ...base, cogs: 24, transit: -6 }]) {
    const split = splitShipmentCogsForLateCost(input)
    assert.equal(split.relief.add(split.transit).toString(), String(input.cogs + Number(split.inventoryRestore)))
  }
})
