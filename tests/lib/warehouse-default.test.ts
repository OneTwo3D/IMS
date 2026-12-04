import test from 'node:test'
import assert from 'node:assert/strict'
import { defaultWarehouseId, formatWarehouseLabel } from '@/lib/warehouse-default'

const a = { id: 'a', code: 'AAA', name: 'Alpha' }
const b = { id: 'b', code: 'BBB', name: 'Beta' }
const c = { id: 'c', code: 'CCC', name: 'Gamma' }

test('defaultWarehouseId prefers the flagged default over list order', () => {
  assert.equal(defaultWarehouseId([a, { ...b, isDefault: true }, c]), 'b')
})

test('defaultWarehouseId falls back to the first warehouse when none is flagged', () => {
  assert.equal(defaultWarehouseId([a, b, c]), 'a')
})

test('defaultWarehouseId ignores an inactive flagged default and inactive first rows', () => {
  assert.equal(defaultWarehouseId([{ ...a, active: false }, { ...b, isDefault: true, active: false }, c]), 'c')
})

test('defaultWarehouseId returns empty string for an empty or all-inactive list', () => {
  assert.equal(defaultWarehouseId([]), '')
  assert.equal(defaultWarehouseId([{ ...a, active: false }]), '')
})

test('defaultWarehouseId honours excludeId, picking the flagged default among the rest', () => {
  assert.equal(defaultWarehouseId([a, b, c], 'a'), 'b')
  assert.equal(defaultWarehouseId([a, { ...b, isDefault: true }, c], 'b'), 'a')
  assert.equal(defaultWarehouseId([a], 'a'), '')
  assert.equal(defaultWarehouseId([a, b], ''), 'a')
})

test('formatWarehouseLabel is "CODE — Name"', () => {
  assert.equal(formatWarehouseLabel(a), 'AAA — Alpha')
})
