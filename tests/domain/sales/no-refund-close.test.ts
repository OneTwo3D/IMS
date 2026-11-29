import assert from 'node:assert/strict'
import test from 'node:test'
import { assessNoRefundClose, type NoRefundCloseFacts } from '@/lib/domain/sales/no-refund-close'
import { isInvoiceGoneDeferral, unwindReversesAllocatedDebit, unwindRefusalAllocatedDebitNote } from '@/lib/domain/accounting/invoice-basis-deferral'

const journaled = new Date('2026-11-20T12:00:00Z')
function facts(over: Partial<NoRefundCloseFacts> = {}): NoRefundCloseFacts {
  return {
    status: 'ALLOCATED', archived: false, refundStatus: 'NONE', invoiceGone: true,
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

test('the nightly unwind reverses the Allocated debit for cancelled and no-refund-closed orders only', () => {
  assert.equal(unwindReversesAllocatedDebit('CANCELLED'), true)
  assert.equal(unwindReversesAllocatedDebit('COMPLETED'), true)
  for (const status of ['ALLOCATED', 'PICKING', 'SHIPPED', 'DELIVERED']) assert.equal(unwindReversesAllocatedDebit(status), false, status)
  assert.match(unwindRefusalAllocatedDebitNote('COMPLETED'), /closed without a refund/)
  assert.match(unwindRefusalAllocatedDebitNote('CANCELLED'), /is cancelled/)
  assert.equal(unwindRefusalAllocatedDebitNote('ALLOCATED'), '')
})
