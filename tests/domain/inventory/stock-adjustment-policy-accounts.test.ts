import assert from 'node:assert/strict'
import test from 'node:test'
import { accountCodeIsMapped, adjustmentVerdictRequiresAccounts, inventoryAccountRefusal } from '../../../lib/domain/inventory/stock-adjustment-policy'

test('the posting verdicts that need accounts are post and chart-retired, and only with a connector present', () => {
  assert.equal(adjustmentVerdictRequiresAccounts(true, 'post'), true)
  assert.equal(adjustmentVerdictRequiresAccounts(true, 'chart-retired'), true)
  for (const v of ['not-configured', 'no-chart', null, undefined]) assert.equal(adjustmentVerdictRequiresAccounts(true, v), false)
  assert.equal(adjustmentVerdictRequiresAccounts(false, 'post'), false)
})

test('an account code is mapped when non-empty, the same test the write path uses', () => {
  assert.equal(accountCodeIsMapped('630'), true)
  assert.equal(accountCodeIsMapped(''), false)
  assert.equal(accountCodeIsMapped(null), false)
  assert.equal(accountCodeIsMapped(undefined), false)
})

test('the 3PL write-off advice flags a missing inventory account only when the rule is on AND the journal would post', () => {
  const base = { reasonCostRequired: true, connectorPresent: true, verdict: 'post', inventoryAccount: '' }
  assert.equal(inventoryAccountRefusal(base), true)
  assert.equal(inventoryAccountRefusal({ ...base, verdict: 'chart-retired' }), true)
  assert.equal(inventoryAccountRefusal({ ...base, verdict: 'not-configured' }), false, 'sync type off: align-down proceeds, so no advice to adjust by hand')
  assert.equal(inventoryAccountRefusal({ ...base, connectorPresent: false, verdict: null }), false)
  assert.equal(inventoryAccountRefusal({ ...base, reasonCostRequired: false }), false)
  assert.equal(inventoryAccountRefusal({ ...base, inventoryAccount: '630' }), false)
})
