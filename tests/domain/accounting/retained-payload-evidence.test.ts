import assert from 'node:assert/strict'
import test from 'node:test'
import {
  RETAINED_EVIDENCE_PAYLOAD_KEYS,
  emptiedWithoutKeyWhere,
  retainedPayloadEvidence,
} from '@/lib/domain/accounting/retained-payload-evidence'

test('the fields retention keeps are pinned: adding one means checking it holds no personal data', () => {
  assert.deepEqual([...RETAINED_EVIDENCE_PAYLOAD_KEYS], ['_idempotencyKey', 'accountingInvoiceId', 'creditNoteId', '_euVatTreatment', '_cogsSubledger', '_connectionProvenance'])
})

test('only the evidence fields survive; a payload with none of them empties completely', () => {
  assert.deepEqual(
    retainedPayloadEvidence({ _idempotencyKey: 'k', accountingInvoiceId: 'i', contactName: 'Jane', contactEmail: 'j@example.invalid', lines: [{ description: 'x' }] }),
    { _idempotencyKey: 'k', accountingInvoiceId: 'i' },
  )
  assert.equal(retainedPayloadEvidence({ contactName: 'Jane' }), null)
  assert.equal(retainedPayloadEvidence(null), null)
  assert.equal(retainedPayloadEvidence([{ _idempotencyKey: 'k' }]), null)
})

test('an old emptied row is looked for on creating types only, and a posted one only where the record has one posting', () => {
  assert.equal(emptiedWithoutKeyWhere({ type: 'SALES_INVOICE_UPDATE', referenceType: 'SalesOrder' }), null)
  assert.equal(emptiedWithoutKeyWhere({ type: 'PURCHASE_INVOICE_UPDATE', referenceType: 'PurchaseInvoice' }), null)
  assert.equal('status' in emptiedWithoutKeyWhere({ type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund' })!, false)
  const many = emptiedWithoutKeyWhere({ type: 'STOCK_RECEIPT', referenceType: 'PurchaseOrder' })!
  assert.deepEqual([many.status, many.externalTransactionId], [{ in: ['FAILED', 'CANCELLED'] }, null])
})
