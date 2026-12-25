import assert from 'node:assert/strict'
import test from 'node:test'
import {
  readRefundCreditNoteBlocker, recordRefundCreditNoteRefusal, refundCreditNoteBlocker, refundCreditNotePostingKey,
  refundCreditNoteRowState, refundCreditNoteRowText,
} from '@/lib/domain/accounting/refund-credit-note-refusal'
import { refundRowLabelSuffix } from '@/lib/domain/accounting/posting-refusal-copy'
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

test('where the credit note stands, as the inbox row reads it when the page loads', () => {
  const state = (rows: PriorAttemptRow[], storedId: string | null = null) => refundCreditNoteRowState(rows, storedId)
  assert.deepEqual(state([row('f', { status: 'FAILED' })]), { kind: 'failed', syncLogId: 'f' })
  assert.deepEqual(state([row('c', {})]), { kind: 'dead', syncLogId: 'c' })
  assert.deepEqual(state([]), { kind: 'dead', syncLogId: null })
  assert.deepEqual(state([row('p', { status: 'PENDING' })]), { kind: 'queued', syncLogId: 'p' })
  assert.deepEqual(state([row('s', { status: 'SYNCED', externalTransactionId: 'CN-X' })]), { kind: 'posted' })
  assert.deepEqual(state([row('c', {})], 'CN-STORED'), { kind: 'posted' })
  assert.deepEqual(state([row('p', { status: 'PENDING' })], 'CN-STORED'), { kind: 'queued', syncLogId: 'p' }, 'a row still on its way is not recorded as posted')
})

test('the stored remedy stands only while posting is on and the refund still shows "Retry Accounting"', () => {
  assert.equal(refundCreditNoteRowText({ kind: 'failed', syncLogId: 'f' }, { postingEnabled: true, retryShown: true }), null)
  for (const state of [{ kind: 'failed', syncLogId: 'f' }, { kind: 'dead', syncLogId: 'c' }, { kind: 'queued', syncLogId: 'p' }, { kind: 'posted' }] as const) {
    for (const postingEnabled of [true, false]) {
      const text = refundCreditNoteRowText(state, { postingEnabled, retryShown: false })!
      assert.match(text, /already finished, so its order shows no "Retry Accounting" button/)
      assert.doesNotMatch(text, /(Use|press) "Retry Accounting"/i, 'never names the button that is not there')
    }
    assert.match(refundCreditNoteRowText(state, { postingEnabled: false, retryShown: true })!, /switched off/)
  }
  const off = { postingEnabled: false, retryShown: false }
  assert.match(refundCreditNoteRowText({ kind: 'failed', syncLogId: 'f' }, off)!, /It did NOT post/)
  assert.match(refundCreditNoteRowText({ kind: 'failed', syncLogId: 'f' }, off)!, /Do not use "Retry this entry"/)
  assert.match(refundCreditNoteRowText({ kind: 'failed', syncLogId: 'f' }, { postingEnabled: true, retryShown: false })!, /use "Retry this entry"/)
  assert.match(refundCreditNoteRowText({ kind: 'posted' }, off)!, /"Close this row"/)
  assert.doesNotMatch(refundCreditNoteRowText({ kind: 'queued', syncLogId: 'p' }, { postingEnabled: false, retryShown: true })!, /Retry Accounting/,
    'the refund must not be finished while a posting may still be on its way')
})

test('a refund row is named by its credit note number and order number, whichever of them exist', () => {
  assert.equal(refundRowLabelSuffix({ creditNoteNumber: 'CN-1', orderNumber: 'SO-2', orderId: 'o' }), ' (credit note CN-1, order SO-2)')
  assert.equal(refundRowLabelSuffix({ creditNoteNumber: null, orderNumber: 'SO-2', orderId: 'o' }), ' (order SO-2)')
  assert.equal(refundRowLabelSuffix({ creditNoteNumber: 'CN-1', orderNumber: null, orderId: 'o' }), ' (credit note CN-1)')
  assert.equal(refundRowLabelSuffix({ creditNoteNumber: null, orderNumber: null, orderId: 'o' }), '')
  assert.equal(refundRowLabelSuffix(null), '')
})
