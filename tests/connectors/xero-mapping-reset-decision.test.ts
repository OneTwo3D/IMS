import assert from 'node:assert/strict'
import test from 'node:test'
import { mappingResetDecision } from '@/lib/connectors/xero/account-mapping-rebind'

test('the rebind verdict: same / stamp-only / hold / clear', () => {
  assert.equal(mappingResetDecision({ previousTenantId: 'a', newTenantId: 'a', mappingPresent: true }), 'same')
  assert.equal(mappingResetDecision({ previousTenantId: 'a', newTenantId: 'b', mappingPresent: false }), 'stamp-only')
  assert.equal(mappingResetDecision({ previousTenantId: null, newTenantId: 'b', mappingPresent: false }), 'stamp-only')
  assert.equal(mappingResetDecision({ previousTenantId: null, newTenantId: 'b', mappingPresent: true }), 'hold')
  assert.equal(mappingResetDecision({ previousTenantId: 'a', newTenantId: 'b', mappingPresent: true }), 'clear')
})

test('the raw pin writer asks the same verdict function as the bind', async () => {
  const { readFileSync } = await import('node:fs')
  assert.match(readFileSync('lib/connectors/xero/raw-pin-establishment.ts', 'utf8'), /mappingResetDecision\(/)
  assert.match(readFileSync('lib/connectors/xero/account-mapping-rebind.ts', 'utf8'), /const decision = mappingResetDecision\(/)
})
