import assert from 'node:assert/strict'
import test from 'node:test'

import { invoiceRebuildRefusal, type InvoiceRebuildOrder, type InvoiceRebuildRow } from '@/lib/domain/sales/invoice-rebuild-rule'
import { PARALLEL_DRAFT_PAYLOAD_KEY, PARALLEL_DRAFT_PREFIXES } from '@/lib/domain/accounting/parallel-draft-invoice'

const order = (over: Partial<InvoiceRebuildOrder> = {}): InvoiceRebuildOrder => ({
  status: 'PROCESSING', accountingInvoiceId: null, euVatRegimeStampedAt: new Date(), shoppingLinks: [], ...over,
})
const row = (over: Partial<InvoiceRebuildRow> = {}): InvoiceRebuildRow => ({
  id: 'r1', connector: 'xero', type: 'SALES_INVOICE', status: 'FAILED', externalTransactionId: null, settlementBasis: null, abandonedBeforeRemoteCall: null,
  attemptRevision: 1, attemptStampingCustodyAt: new Date(), remoteAttemptedAt: null, attemptedInvoiceNumber: null, attemptedInvoiceNumberAt: null,
  processingStartedAt: null, retryCount: 3, payload: { invoiceNumber: 'INV-7' }, ...over,
})
const clicked = { syncLogId: 'r1', attemptRevision: 1 }
// The row the person is shown: the first one, taken as failed, so that each case judges what stands around it.
const refusal = (rows: InvoiceRebuildRow[], o = order()) => invoiceRebuildRefusal(o, [row({ id: 'r0' }), ...rows], { syncLogId: 'r0', attemptRevision: 1 })
const PENDING_NEW = { status: 'PENDING', attemptRevision: 0, retryCount: 0 } as const

test('rows that prove nothing was sent can be built again', () => {
  assert.equal(invoiceRebuildRefusal(order(), [row()], clicked), null, 'failed before the number was stamped')
  assert.equal(invoiceRebuildRefusal(order(), [row({ attemptStampingCustodyAt: null })], clicked), null, 'the same after the poster\'s lease renewal dropped its custody stamp')
  assert.equal(refusal([row(PENDING_NEW)]), null, 'never claimed')
  assert.equal(refusal([row({ status: 'CANCELLED', abandonedBeforeRemoteCall: true })]), null, 'cancelled, proven')
  assert.equal(refusal([row({ status: 'CANCELLED', settlementBasis: 'OPERATOR_ASSERTION', attemptedInvoiceNumber: 'INV-7' })]), null, 'cancelled, a person said it was not posted')
})

// [mutation: drop any one of these conditions: red]
test('anything that may have been sent, or cannot be told, refuses', () => {
  const cases: Array<[string, Partial<InvoiceRebuildRow>, RegExp]> = [
    ['the number was stamped', { attemptedInvoiceNumber: 'INV-7', attemptedInvoiceNumberAt: new Date() }, /Look in Xero for invoice INV-7/],
    ['only the stamp time is there', { attemptedInvoiceNumberAt: new Date() }, /Look in Xero for invoice INV-7/],
    ['retried after a lost post', { status: 'PENDING', attemptedInvoiceNumber: 'INV-7', retryCount: 0 }, /Look in Xero for invoice INV-7/],
    ['being sent', { status: 'PROCESSING', processingStartedAt: new Date(0) }, /being sent/],
    ['posted', { status: 'SYNCED' }, /recorded as posted/],
    ['has a document id', { externalTransactionId: 'x' }, /recorded as posted/],
    ['never claimed without the custody stamp', { ...PENDING_NEW, attemptStampingCustodyAt: null }, /cannot tell/],
    ['remote attempt stamped', { remoteAttemptedAt: new Date() }, /cannot tell/],
    ['a settlement basis', { settlementBasis: 'OPERATOR_RELEASE' }, /cannot tell/],
    ['another connector', { connector: 'quickbooks' }, /another accounting connector/],
    ['claimed and waiting for its next try', { status: 'PENDING' }, /sent again automatically/],
    ['cancelled without proof', { status: 'CANCELLED' }, /without proof/],
    ['cancelled shadow', { status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' }, /without proof/],
    ['a parallel draft', { payload: { [PARALLEL_DRAFT_PAYLOAD_KEY]: { version: 1, sourceInvoiceNumber: 'INV-7', prefix: PARALLEL_DRAFT_PREFIXES[0] }, invoiceNumber: 'IMS-INV-7' } }, /draft/],
    ['a failed update', { type: 'SALES_INVOICE_UPDATE' }, /update/],
  ]
  for (const [name, over, sentence] of cases) assert.match(refusal([row(over)]) ?? 'ALLOWED', sentence, name)
})

test('one row that may have been sent refuses, whichever row was clicked', () => {
  const sent = row({ id: 'r2', attemptedInvoiceNumber: 'INV-7' })
  assert.match(invoiceRebuildRefusal(order(), [row(), sent], clicked) ?? 'ALLOWED', /Look in Xero/)
})

test('the clicked row must still be the failed row that was shown', () => {
  assert.match(invoiceRebuildRefusal(order(), [row({ status: 'CANCELLED', abandonedBeforeRemoteCall: true, attemptRevision: 2 })], clicked) ?? 'ALLOWED', /changed since/)
  assert.match(invoiceRebuildRefusal(order(), [row({ attemptRevision: 2 })], clicked) ?? 'ALLOWED', /changed since/)
})

test('which orders', () => {
  // [mutation: judge the row without the order's scope: red] The row rule is only true for orders made here.
  assert.match(invoiceRebuildRefusal(order({ shoppingLinks: [{ connector: 'woocommerce', handLinked: false }] }), [row({ attemptStampingCustodyAt: null })], clicked) ?? 'ALLOWED', /only for a webshop order/)
  assert.match(refusal([row()], order({ euVatRegimeStampedAt: null })) ?? 'ALLOWED', /only for a webshop order/)
  assert.match(refusal([row()], order({ shoppingLinks: [{ connector: 'woocommerce', handLinked: false }] })) ?? 'ALLOWED', /only for a webshop order/)
  assert.equal(refusal([row()], order({ shoppingLinks: [{ connector: 'woocommerce', handLinked: true }] })), null)
  assert.match(refusal([row()], order({ accountingInvoiceId: 'x' })) ?? 'ALLOWED', /already has an invoice/)
  assert.match(refusal([row()], order({ status: 'CANCELLED' })) ?? 'ALLOWED', /cancelled/)
  // No row at all: there is nothing to have been shown, so it is refused.
  assert.match(invoiceRebuildRefusal(order(), [], clicked) ?? 'ALLOWED', /changed since/)
})
