import assert from 'node:assert/strict'
import test from 'node:test'
import { assessNoRefundClose, type NoRefundCloseFacts } from '@/lib/domain/sales/no-refund-close'
import { isInvoiceGoneDeferral, unwindReversesAllocatedDebit, unwindRefusalAllocatedDebitNote } from '@/lib/domain/accounting/invoice-basis-deferral'

const journaled = new Date('2026-11-20T12:00:00Z')
function facts(over: Partial<NoRefundCloseFacts> = {}): NoRefundCloseFacts {
  return {
    status: 'ALLOCATED', archived: false, refundStatus: 'NONE', invoiceGone: true, wmsLink: null,
    shipments: [{ status: 'SHIPPED', shipmentJournalDate: journaled }, { status: 'PENDING', shipmentJournalDate: null }],
    ...over,
  }
}

test('a partly shipped order whose invoice is gone is eligible, from every in-fulfilment status', () => {
  for (const status of ['PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING']) {
    assert.deepEqual(assessNoRefundClose(facts({ status, shipments: [{ status: 'SHIPPED', shipmentJournalDate: journaled }] })), { eligible: true }, status)
  }
})

const REFUSALS: Array<[string, Partial<NoRefundCloseFacts>, RegExp]> = [
  ['invoice still stands', { invoiceGone: false }, /invoice still stands.*refund/],
  ['nothing shipped', { shipments: [{ status: 'PENDING', shipmentJournalDate: null }] }, /Nothing on this order has shipped.*cancelled/],
  ['no shipments at all', { shipments: [] }, /Nothing on this order has shipped/],
  ['a dispatched shipment not yet journaled', { shipments: [{ status: 'SHIPPED', shipmentJournalDate: null }] }, /not been journaled yet/],
  ['a shipment being picked', { shipments: [{ status: 'SHIPPED', shipmentJournalDate: journaled }, { status: 'PICKING', shipmentJournalDate: null }] }, /picked or packed/],
  ['a shipment packed', { shipments: [{ status: 'SHIPPED', shipmentJournalDate: journaled }, { status: 'PACKED', shipmentJournalDate: null }] }, /picked or packed/],
  ['a live warehouse order still holds the remainder', { wmsLink: { state: 'SYNCED', externalOrderId: 'M-1' } }, /Cancel the remainder at the warehouse first/],
  ['a warehouse create still pending', { wmsLink: { state: 'PENDING_CREATE', externalOrderId: null } }, /warehouse still holds/],
  ['already refunded in full', { refundStatus: 'FULL' }, /refunded in full/],
  ['on hold', { status: 'ON_HOLD' }, /Release the hold/],
  ['already completed', { status: 'COMPLETED' }, /COMPLETED/],
  ['cancelled', { status: 'CANCELLED' }, /CANCELLED/],
  ['shipped', { status: 'SHIPPED' }, /SHIPPED/],
  ['draft', { status: 'DRAFT' }, /DRAFT/],
  ['archived', { archived: true }, /archived/],
]
for (const [name, over, pattern] of REFUSALS) {
  test(`refused: ${name}`, () => {
    const verdict = assessNoRefundClose(facts(over))
    assert.equal(verdict.eligible, false)
    if (!verdict.eligible) assert.match(verdict.reason, pattern)
  })
}

test('a cancelled, invalid or dead-lettered push link leaves no live warehouse order, so it does not block', () => {
  for (const state of ['CANCELLED', 'VALIDATION_FAILED', 'DEAD_LETTER']) {
    assert.deepEqual(assessNoRefundClose(facts({ wmsLink: { state, externalOrderId: null }, shipments: [{ status: 'SHIPPED', shipmentJournalDate: journaled }] })), { eligible: true }, state)
  }
})

test('isInvoiceGoneDeferral: the shared definition the cancel and the close both use', () => {
  const base = {
    revenueDeferralBasis: 'INVOICE', revenueDeferredDate: new Date(), revenueDeferralUnwindOwedAt: new Date(),
    revenueDeferralUnwoundAmount: null, accountingInvoiceId: null, revenueDeferralUnwindInvoiceId: null,
  }
  assert.equal(isInvoiceGoneDeferral(base), true, 'deleted: no invoice, unwind owed')
  assert.equal(isInvoiceGoneDeferral({ ...base, revenueDeferralUnwindOwedAt: null, revenueDeferralUnwoundAmount: '400' }), true, 'unwound')
  assert.equal(isInvoiceGoneDeferral({ ...base, accountingInvoiceId: 'INV-1', revenueDeferralUnwindInvoiceId: 'INV-1' }), true, 'voided: names the voided invoice')
  assert.equal(isInvoiceGoneDeferral({ ...base, accountingInvoiceId: 'INV-2', revenueDeferralUnwindInvoiceId: 'INV-1' }), false, 're-issued live invoice')
  assert.equal(isInvoiceGoneDeferral({ ...base, revenueDeferralBasis: 'PAID' }), false)
  assert.equal(isInvoiceGoneDeferral({ ...base, revenueDeferralUnwindOwedAt: null }), false, 'neither owed nor unwound')
  assert.equal(isInvoiceGoneDeferral({ ...base, revenueDeferredDate: null }), false)
})

test('the nightly unwind reverses the Allocated debit for a cancelled or no-refund-closed order ONLY, never for an ordinary COMPLETED one', () => {
  const closedAt = new Date('2026-11-29T10:00:00Z')
  assert.equal(unwindReversesAllocatedDebit({ status: 'CANCELLED' }), true)
  assert.equal(unwindReversesAllocatedDebit({ status: 'COMPLETED', noRefundClosedAt: closedAt }), true)
  assert.equal(unwindReversesAllocatedDebit({ status: 'DELIVERED', noRefundClosedAt: closedAt }), true, 'the marker survives COMPLETED -> DELIVERED')
  for (const status of ['ALLOCATED', 'PICKING', 'SHIPPED', 'DELIVERED', 'COMPLETED']) assert.equal(unwindReversesAllocatedDebit({ status, noRefundClosedAt: null }), false, status)
  assert.match(unwindRefusalAllocatedDebitNote({ status: 'COMPLETED', noRefundClosedAt: closedAt }), /closed without a refund/)
  assert.equal(unwindRefusalAllocatedDebitNote({ status: 'COMPLETED', noRefundClosedAt: null }), '', 'an ordinary completed order gets no note')
  assert.match(unwindRefusalAllocatedDebitNote({ status: 'CANCELLED' }), /is cancelled/)
  assert.equal(unwindRefusalAllocatedDebitNote({ status: 'ALLOCATED' }), '')
})
