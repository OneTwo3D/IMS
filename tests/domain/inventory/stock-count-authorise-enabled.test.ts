import assert from 'node:assert/strict'
import test from 'node:test'
import { canAuthorisePost, RECONCILE_FIRST_HINT } from '@/lib/domain/inventory/stock-count-plan'

test('authorise is disabled until the count has been reconciled', () => {
  assert.equal(canAuthorisePost({ reconciledAt: null, pending: false }), false)
  assert.equal(canAuthorisePost({ reconciledAt: undefined, pending: false }), false)
  assert.equal(canAuthorisePost({ reconciledAt: new Date(), pending: false }), true)
  assert.equal(canAuthorisePost({ reconciledAt: '2026-12-01T10:00:00Z', pending: false }), true)
})

test('authorise is disabled while another action is pending', () => {
  assert.equal(canAuthorisePost({ reconciledAt: new Date(), pending: true }), false)
})

test('the hint text is the one agreed for the screen', () => {
  assert.equal(RECONCILE_FIRST_HINT, 'Reconcile first to compare against current stock')
})
