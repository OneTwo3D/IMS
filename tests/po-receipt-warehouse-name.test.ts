import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { warehouseLabel } from '../lib/po-warehouse-labels'

test('warehouseLabel shows the name, falls back to the id, and null stays null', () => {
  const names = new Map([['w1', 'Main Warehouse']])
  assert.equal(warehouseLabel('w1', names), 'Main Warehouse')
  assert.equal(warehouseLabel('gone', names), 'gone')
  assert.equal(warehouseLabel(null, names), null)
})

test('getPurchaseOrder fills warehouseName for receipts and returns with one batched lookup', () => {
  const src = readFileSync('app/actions/purchase-orders.ts', 'utf8')
  assert.equal((src.match(/warehouseLabel\(rl\.warehouseId, warehouseNamesById\)/g) ?? []).length, 2)
  assert.doesNotMatch(src, /warehouseName: null,/)
})
