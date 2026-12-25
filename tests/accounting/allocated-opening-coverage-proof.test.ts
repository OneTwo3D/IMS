import assert from 'node:assert/strict'
import test from 'node:test'

import { proveAllocationDebitPosting, type AllocationDebitAttribution } from '@/lib/domain/accounting/allocation-debit-posting-proof'
import { HELD_SHADOW_SETTLEMENT_BASIS } from '@/lib/domain/accounting/sync-row-settlement'

/**
 * A covered order (its shadow A2 debit was put in the ledger by the one-time allocated opening journal) must pass the debit proof used by refunds and
 * allocation reversals ONLY when the opening journal is CONFIRMED posted on the connector and account the credit lands in; any other standing keeps the
 * shadow refusal.
 */

const SHADOW_ROW = { connector: 'xero', status: 'CANCELLED', settlementBasis: HELD_SHADOW_SETTLEMENT_BASIS, externalTransactionId: null, abandonedBeforeRemoteCall: null, payload: { lines: [{ accountCode: '640', debit: 30, credit: 0 }] } }
const PASS = { amount: 30, syncLogId: 'a2-shadow', connector: 'xero', accountCode: '640', batchRef: 'A2-2026-12-01-aa', at: '2026-12-01T00:00:00.000Z' }
const ORDER: AllocationDebitAttribution = {
  orderId: 'order-1',
  inventoryAllocatedDate: new Date('2026-12-01T00:00:00.000Z'),
  allocationBatchAmount: 30,
  allocationBatchPasses: [PASS],
  allocationBatchSyncLogId: 'a2-shadow',
  allocationBatchConnector: 'xero',
  allocationBatchAccountCode: '640',
}
const TARGET = { activeConnector: 'xero' as const, allocatedInventoryAccount: '640' }
const OPENING_LINES = { lines: [{ accountCode: '640', debit: 100, credit: 0 }, { accountCode: '631', debit: 0, credit: 100 }] }

function client(opts: { opening: Record<string, unknown> | null; coverage?: Record<string, unknown> | null; journal?: Record<string, unknown> }) {
  const coverage = opts.coverage === undefined
    ? { shadowDebit: 30, journal: { connector: 'xero', accountCode: '640', syncLogId: 'opening-log', amountBase: 100, ...(opts.journal ?? {}) } }
    : opts.coverage
  return {
    allocatedOpeningCoverage: { findUnique: async ({ where }: { where: { orderId: string } }) => (where.orderId === 'order-1' ? coverage : null) },
    accountingSyncLog: {
      findUnique: async ({ where }: { where: { id: string } }) => (where.id === 'a2-shadow' ? SHADOW_ROW : where.id === 'opening-log' ? opts.opening : null),
    },
  }
}
const prove = (c: ReturnType<typeof client>, order: AllocationDebitAttribution = ORDER) => proveAllocationDebitPosting(c as never, order, TARGET)
const confirmed = { connector: 'xero', status: 'SYNCED', settlementBasis: null, externalTransactionId: 'JNL-OPEN', abandonedBeforeRemoteCall: null, payload: OPENING_LINES }

test('without any opening journal the shadow pass is refused', async () => {
  const proof = await prove(client({ opening: null, coverage: null }))
  assert.equal(proof.kind, 'refused')
})

test('covered by a CONFIRMED posted opening: the debit is proved posted (amount and account)', async () => {
  const proof = await prove(client({ opening: confirmed }))
  assert.equal(proof.kind, 'posted')
  if (proof.kind === 'posted') {
    assert.equal(proof.recordedDebit, 30)
    assert.ok(proof.journalIds.includes('opening-log'))
    assert.equal(proof.accountCode, '640')
  }
})

for (const [label, opening] of [
  ['queued (PENDING)', { ...confirmed, status: 'PENDING', externalTransactionId: null }],
  ['FAILED', { ...confirmed, status: 'FAILED', externalTransactionId: null }],
  ['recorded as a shadow', { ...SHADOW_ROW, payload: OPENING_LINES }],
  ['operator-asserted', { ...confirmed, externalTransactionId: 'TYPED', settlementBasis: 'OPERATOR_ASSERTION' }],
  ['missing', null],
] as const) {
  test(`covered by an opening that is ${label}: still refused`, async () => {
    const proof = await prove(client({ opening: opening as never }))
    assert.equal(proof.kind, 'refused')
  })
}

test('opening on another connector or account, or with lines that debit less than recorded, is not relied on', async () => {
  assert.equal((await prove(client({ opening: confirmed, journal: { accountCode: '641' } }))).kind, 'refused')
  assert.equal((await prove(client({ opening: confirmed, journal: { connector: 'qbo' } }))).kind, 'refused')
  assert.equal((await prove(client({ opening: { ...confirmed, payload: { lines: [{ accountCode: '640', debit: 10, credit: 0 }] } } }))).kind, 'refused')
})

test('coverage never exceeds what it recorded: shadow passes above the covered shadow debit are refused', async () => {
  const proof = await prove(client({ opening: confirmed, coverage: { shadowDebit: 10, journal: { connector: 'xero', accountCode: '640', syncLogId: 'opening-log', amountBase: 100 } } }))
  assert.equal(proof.kind, 'refused')
})

test('a coverage row is looked up only for the order named: no orderId means no coverage', async () => {
  const noId: AllocationDebitAttribution = { ...ORDER, orderId: undefined }
  assert.equal((await prove(client({ opening: confirmed }), noId)).kind, 'refused')
})
