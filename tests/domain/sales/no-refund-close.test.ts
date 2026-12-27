import assert from 'node:assert/strict'
import test from 'node:test'
import { assessNoRefundClose, createNeverDispatched, warehouseScopeOpen, type NoRefundCloseFacts, type NoRefundCloseWmsLink } from '@/lib/domain/sales/no-refund-close'
import { provesNoRemoteWmsCall, wmsCreateOutcomeIsAmbiguous, wmsOrderMayExist } from '@/lib/domain/wms/order-push-sweep'
import { isInvoiceGoneDeferral, unwindReversesAllocatedDebit, unwindRefusalAllocatedDebitNote } from '@/lib/domain/accounting/invoice-basis-deferral'

const journaled = new Date('2026-11-20T12:00:00Z')
function link(over: Partial<NoRefundCloseWmsLink> = {}): NoRefundCloseWmsLink {
  return { state: 'SYNCED', externalOrderId: 'M-1', dispatchedCallFloor: 1, pushedAt: journaled, despatchSettledAt: null, scopeOpen: false, sentScopeDespatched: false, ...over }
}
function facts(over: Partial<NoRefundCloseFacts> = {}): NoRefundCloseFacts {
  return {
    status: 'ALLOCATED', archived: false, refundStatus: 'NONE', withdrawalUndecided: false, returnCaseHold: false, invoiceGone: true, wmsLink: null,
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
  ['a settled stamp alone proves nothing was left', { wmsLink: link({ despatchSettledAt: journaled }) }, /Check with the warehouse first/],
  ['a plain SYNCED link (not despatch-settled)', { wmsLink: link() }, /has not finished despatching/],
  ['a MERGED link not despatch-settled', { wmsLink: link({ state: 'MERGED' }) }, /has not finished despatching/],
  ['a warehouse create still pending', { wmsLink: link({ state: 'PENDING_CREATE', externalOrderId: null, pushedAt: null, dispatchedCallFloor: 0 }) }, /has not finished despatching/],
  ['settled but part of the sent scope undespatched', { wmsLink: link({ despatchSettledAt: journaled, sentScopeDespatched: false }) }, /Check with the warehouse first/],
  ['settled but the sent scope changed afterwards', { wmsLink: link({ despatchSettledAt: journaled, sentScopeDespatched: true, scopeOpen: true }) }, /Check with the warehouse first/],
  ['DEAD_LETTER with a warehouse id recorded', { wmsLink: link({ state: 'DEAD_LETTER' }) }, /Check with the warehouse first/],
  ['DEAD_LETTER after a create was dispatched (no id learned)', { wmsLink: link({ state: 'DEAD_LETTER', externalOrderId: null, pushedAt: null, dispatchedCallFloor: 3 }) }, /Check with the warehouse first/],
  ['VALIDATION_FAILED that may have reached the warehouse', { wmsLink: link({ state: 'VALIDATION_FAILED', dispatchedCallFloor: 1, externalOrderId: null, pushedAt: null }) }, /Check with the warehouse first/],
  ['already refunded in full', { refundStatus: 'FULL' }, /refunded in full/],
  ['on hold', { status: 'ON_HOLD' }, /Release the hold/],
  ['already completed', { status: 'COMPLETED' }, /COMPLETED/],
  ['cancelled', { status: 'CANCELLED' }, /CANCELLED/],
  ['shipped', { status: 'SHIPPED' }, /SHIPPED/],
  ['draft', { status: 'DRAFT' }, /DRAFT/],
  ['archived', { archived: true }, /archived/],
  ['an undecided withdrawal', { withdrawalUndecided: true }, /EU withdrawal hold.*cannot be closed without a refund.*Release withdrawal hold/],
  ['an undecided withdrawal on a held order', { status: 'ON_HOLD', withdrawalUndecided: true }, /EU withdrawal hold.*decide it in WooCommerce/],
]
for (const [name, over, pattern] of REFUSALS) {
  test(`refused: ${name}`, () => {
    const verdict = assessNoRefundClose(facts(over))
    assert.equal(verdict.eligible, false)
    if (!verdict.eligible) assert.match(verdict.reason, pattern)
  })
}

test('a push link that leaves no live warehouse order does not block', () => {
  const shipped = [{ status: 'SHIPPED', shipmentJournalDate: journaled }]
  for (const wmsLink of [
    link({ state: 'CANCELLED' }),
    link({ state: 'DEAD_LETTER', externalOrderId: null, pushedAt: null, dispatchedCallFloor: 0 }),
    link({ state: 'VALIDATION_FAILED', externalOrderId: null, pushedAt: null, dispatchedCallFloor: 0 }),
    link({ state: 'SYNCED', despatchSettledAt: journaled, sentScopeDespatched: true }),
    link({ state: 'MERGED', despatchSettledAt: journaled, sentScopeDespatched: true }),
    link({ state: 'SYNCED', despatchSettledAt: null, sentScopeDespatched: true }), // whole-order link: no settled stamp in the default mode
  ]) assert.deepEqual(assessNoRefundClose(facts({ wmsLink, shipments: shipped })), { eligible: true }, wmsLink.state)
})

test('createNeverDispatched agrees with the push sweep\'s own answers (wmsOrderMayExist / wmsCreateOutcomeIsAmbiguous / provesNoRemoteWmsCall)', () => {
  for (const externalOrderId of [null, 'M-1']) for (const pushedAt of [null, journaled]) for (const dispatchedCallFloor of [0, 1, 3]) {
    const row = { externalOrderId, pushedAt, dispatchedCallFloor }
    assert.equal(createNeverDispatched(row), !wmsOrderMayExist(row) && !wmsCreateOutcomeIsAmbiguous(row), JSON.stringify(row))
    assert.equal(createNeverDispatched(row), provesNoRemoteWmsCall({ ...row, state: 'VALIDATION_FAILED' }), JSON.stringify(row))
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

test('warehouseScopeOpen: an unsafe snapshot from a create (no token, no lease) is ignored only once the whole sent scope is despatched', () => {
  const now = new Date('2026-12-01T10:00:00Z')
  const base = { scopeMode: null, scopeDirtyAt: null, scopeFrozenAt: null, amendLeaseOwner: null, amendLeaseExpiresAt: null, lineSnapshotUnsafeAt: now, lineSnapshotToken: null }
  assert.equal(warehouseScopeOpen(base, now, true), false)
  assert.equal(warehouseScopeOpen(base, now, false), true, 'partial or unproven despatch')
  assert.equal(warehouseScopeOpen(base, now), true, 'default is not despatched')
  assert.equal(warehouseScopeOpen({ ...base, lineSnapshotToken: 't' }, now, true), true, 'amend of unknown outcome')
  assert.equal(warehouseScopeOpen({ ...base, amendLeaseOwner: 'x', amendLeaseExpiresAt: new Date(now.getTime() + 1000) }, now, true), true, 'live lease')
  assert.equal(warehouseScopeOpen({ ...base, amendLeaseOwner: 'x', amendLeaseExpiresAt: new Date(now.getTime() - 1000) }, now, true), true, 'expired lease keeps counting')
  assert.equal(warehouseScopeOpen({ ...base, scopeFrozenAt: now }, now, true), true, 'frozen')
  assert.equal(warehouseScopeOpen({ ...base, scopeMode: 'MIXED', scopeDirtyAt: now }, now, true), true, 'mixed dirty')
})

test('warehouseScopeOpen: dirty counts only for a MIXED link; frozen, a live amend lease and an unsafe snapshot always count', () => {
  const now = new Date('2026-12-06T12:00:00Z')
  const base = { scopeMode: null, scopeDirtyAt: null, scopeFrozenAt: null, amendLeaseOwner: null, amendLeaseExpiresAt: null, lineSnapshotUnsafeAt: null }
  assert.equal(warehouseScopeOpen(base, now), false)
  assert.equal(warehouseScopeOpen({ ...base, scopeDirtyAt: now }, now), false, 'whole-order link: every despatch sets it')
  assert.equal(warehouseScopeOpen({ ...base, scopeMode: 'FULL', scopeDirtyAt: now }, now), false)
  assert.equal(warehouseScopeOpen({ ...base, scopeMode: 'MIXED', scopeDirtyAt: now }, now), true)
  assert.equal(warehouseScopeOpen({ ...base, scopeFrozenAt: now }, now), true)
  assert.equal(warehouseScopeOpen({ ...base, lineSnapshotUnsafeAt: now }, now), true)
  assert.equal(warehouseScopeOpen({ ...base, amendLeaseOwner: 'x', amendLeaseExpiresAt: new Date(now.getTime() + 1000) }, now), true)
  assert.equal(warehouseScopeOpen({ ...base, amendLeaseOwner: 'x', amendLeaseExpiresAt: new Date(now.getTime() - 1000) }, now), false, 'expired lease')
})

test('an order held for a return case is told to withdraw the case', () => {
  const verdict = assessNoRefundClose(facts({ status: 'ON_HOLD', returnCaseHold: true }))
  assert.match(verdict.eligible ? '' : verdict.reason, /on hold for a return case\. Withdraw the return case/)
})
