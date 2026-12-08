import assert from 'node:assert/strict'
import test from 'node:test'

import { shadowedA2DebitOrderIds } from '../lib/domain/sales/allocation-service'

/**
 * After the cut-over, an order whose whole A2 debit was shadowed (any phase) is the incumbent's: it must leave the nightly Allocated reversal retry,
 * while an order with a debit IMS posted itself (no shadow record) stays in it.
 */
const pass = (syncLogId: string, amount: number) => ({ amount, syncLogId, connector: 'xero', accountCode: '1', batchRef: 'b', at: '2026-12-01' })
const shadowedLogs = new Set(['log-shadow'])
const client = {
  $queryRaw: async (query: { values: unknown[] }) => (shadowedLogs.has(String(query.values[0])) ? [{ id: 'x' }] : []),
} as never

test('an order whose whole A2 debit is shadowed is skipped; an IMS-posted debit and a partly shadowed one are retried', async () => {
  const ids = await shadowedA2DebitOrderIds(client, [
    { id: 'shadowed', allocationBatchAmount: 10, allocationBatchPasses: [pass('log-shadow', 10)] },
    { id: 'own', allocationBatchAmount: 10, allocationBatchPasses: [pass('log-own', 10)] },
    { id: 'mixed', allocationBatchAmount: 10, allocationBatchPasses: [pass('log-shadow', 4), pass('log-own', 6)] },
    { id: 'nopasses', allocationBatchAmount: 10, allocationBatchPasses: null },
  ], 'xero')
  assert.deepEqual([...ids], ['shadowed'])
})
test('a client that cannot read the shadow record never skips an order, and no connector other than xero does', async () => {
  const order = { id: 'o', allocationBatchAmount: 10, allocationBatchPasses: [pass('log-shadow', 10)] }
  assert.equal((await shadowedA2DebitOrderIds({} as never, [order], 'xero')).size, 0)
  assert.equal((await shadowedA2DebitOrderIds(client, [order], 'other')).size, 0)
})
