import assert from 'node:assert/strict'
import test from 'node:test'
import { isUnpaidWcOrderWithoutLines } from '../lib/connectors/woocommerce/sync/unpaid-empty-order'

const item = { id: 1, quantity: 1 }
const fee = { id: 2, name: 'Handling', total: '2' }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const order = (over: Record<string, unknown> = {}): any => ({ line_items: [], fee_lines: [], date_paid_gmt: null, ...over })

test('an unpaid order with an empty line list is left out', () => {
  assert.equal(isUnpaidWcOrderWithoutLines(order(), 'PENDING_PAYMENT'), true)
  assert.equal(isUnpaidWcOrderWithoutLines(order({ fee_lines: undefined, date_paid_gmt: '' }), 'PENDING_PAYMENT'), true)
  // Cancelled without ever being paid: it never appears.
  assert.equal(isUnpaidWcOrderWithoutLines(order(), 'CANCELLED'), true)
})

test('lines, a fee line or a payment keep the order as before', () => {
  assert.equal(isUnpaidWcOrderWithoutLines(order({ line_items: [item] }), 'PENDING_PAYMENT'), false)
  assert.equal(isUnpaidWcOrderWithoutLines(order({ fee_lines: [fee] }), 'PENDING_PAYMENT'), false)
  assert.equal(isUnpaidWcOrderWithoutLines(order({ date_paid_gmt: '2026-12-31T10:00:00' }), 'CANCELLED'), false)
  for (const status of ['PROCESSING', 'ON_HOLD', 'COMPLETED'] as const) {
    assert.equal(isUnpaidWcOrderWithoutLines(order(), status), false, status)
  }
})

test('a payload with no line_items at all says nothing about the lines', () => {
  assert.equal(isUnpaidWcOrderWithoutLines(order({ line_items: undefined }), 'PENDING_PAYMENT'), false)
})
