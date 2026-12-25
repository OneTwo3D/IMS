import assert from 'node:assert/strict'
import test from 'node:test'

import { proveAllocationDebitPosting, type AllocationDebitAttribution } from '@/lib/domain/accounting/allocation-debit-posting-proof'

/**
 * A refused A2 debit says whether asking again later may answer differently (a refund waits only then): every journal of the
 * debit that is not proved must still be able to post. One that never will, in any position, is enough to say no.
 */

const lines = { lines: [{ accountCode: '640', debit: 100, credit: 0 }] }
const journal = (status: string, over: Record<string, unknown> = {}) => ({
  connector: 'xero', status, settlementBasis: null, externalTransactionId: status === 'SYNCED' ? 'JNL' : null, abandonedBeforeRemoteCall: null, payload: lines, ...over,
})
const pass = (syncLogId: string) => ({ amount: 30, syncLogId, connector: 'xero', accountCode: '640', batchRef: `A2-${syncLogId}`, at: '2026-12-01T00:00:00.000Z' })

async function maySettle(rows: Array<Record<string, unknown> | null>) {
  const ids = rows.map((_row, index) => `j${index}`)
  const order: AllocationDebitAttribution = {
    orderId: 'order-1',
    inventoryAllocatedDate: new Date('2026-12-01T00:00:00.000Z'),
    allocationBatchAmount: 30 * rows.length,
    allocationBatchPasses: ids.map(pass),
    allocationBatchSyncLogId: ids.at(-1)!,
    allocationBatchConnector: 'xero',
    allocationBatchAccountCode: '640',
  }
  const client = {
    allocatedOpeningCoverage: { findUnique: async () => null },
    accountingSyncLog: { findUnique: async ({ where }: { where: { id: string } }) => rows[ids.indexOf(where.id)] ?? null },
  }
  const proof = await proveAllocationDebitPosting(client as never, order, { activeConnector: 'xero', allocatedInventoryAccount: '640' })
  assert.equal(proof.kind, 'refused')
  return proof.kind === 'refused' && proof.maySettle === true
}

for (const status of ['PENDING', 'PROCESSING', 'FAILED']) {
  test(`a ${status} journal may still settle`, async () => assert.equal(await maySettle([journal(status)]), true))
}

test('a cancelled, operator-settled or missing journal may not', async () => {
  assert.equal(await maySettle([journal('CANCELLED')]), false)
  assert.equal(await maySettle([journal('SYNCED', { settlementBasis: 'OPERATOR_ASSERTION' })]), false)
  assert.equal(await maySettle([null]), false)
})

test('every later journal is asked too', async () => {
  assert.equal(await maySettle([journal('PENDING'), journal('SYNCED')]), true)
  assert.equal(await maySettle([journal('PENDING'), journal('PENDING')]), true)
  assert.equal(await maySettle([journal('PENDING'), journal('CANCELLED')]), false)
  assert.equal(await maySettle([journal('PENDING'), null]), false)
  assert.equal(await maySettle([journal('PENDING'), journal('PENDING', { connector: 'qbo' })]), false)
  assert.equal(await maySettle([journal('SYNCED'), journal('PENDING')]), true)
  assert.equal(await maySettle([journal('CANCELLED'), journal('PENDING')]), false)
})
