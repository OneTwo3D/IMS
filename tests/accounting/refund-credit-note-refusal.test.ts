import assert from 'node:assert/strict'
import test from 'node:test'
import {
  readRefundCreditNoteBlocker, recordRefundCreditNoteRefusal, refundCreditNoteBlocker, refundCreditNotePostingKey,
} from '@/lib/domain/accounting/refund-credit-note-refusal'
import type { PriorAttemptRow } from '@/lib/domain/accounting/prior-posting-evidence'

const row = (id: string, over: Partial<PriorAttemptRow>): PriorAttemptRow => ({
  id, status: 'CANCELLED', externalTransactionId: null, settlementBasis: null, abandonedBeforeRemoteCall: null, ...over,
}) as PriorAttemptRow

test('a FAILED row is the one named, whatever else stands beside it: the take for hand posting is refused while it stands', () => {
  const blocker = refundCreditNoteBlocker([row('asserted', { settlementBasis: 'OPERATOR_ASSERTION' }), row('failed', { status: 'FAILED' })])
  assert.deepEqual(blocker, { syncLogId: 'failed', failed: true })
  assert.deepEqual(refundCreditNoteBlocker([row('gone', {})]), { syncLogId: 'gone', failed: false })
  assert.equal(refundCreditNoteBlocker([row('queued', { status: 'PENDING' })]), null)
  assert.equal(refundCreditNoteBlocker([]), null)
})

test('only a refund credit note is written to the inbox here', async () => {
  // The record swallows its own write errors, so the client notes being touched instead of only throwing.
  const touched: string[] = []
  const untouchable = new Proxy({}, { get: (_target, name) => { touched.push(String(name)); throw new Error('not to be used') } })
  const key = refundCreditNotePostingKey('refund-1')
  for (const other of [{ ...key, type: 'COGS_REVERSAL' as const }, { ...key, referenceType: 'SalesOrder' }]) {
    await recordRefundCreditNoteRefusal(untouchable as never, other, { syncLogId: 'x', failed: false })
  }
  assert.deepEqual(touched, [])
})

test('a credit note marked as handled is no longer a problem to report', async () => {
  const db = (suppressedAt: Date | null) => ({
    accountingSyncLog: { findMany: async () => [row('gone', {})] },
    accountingPostingRefusal: { findUnique: async () => ({ suppressedAt }) },
  }) as never
  assert.deepEqual(await readRefundCreditNoteBlocker(db(null), 'refund-1'), { syncLogId: 'gone', failed: false })
  assert.equal(await readRefundCreditNoteBlocker(db(new Date()), 'refund-1'), null)
})
