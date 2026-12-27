import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canMarkShipped, canRefundOrder, describeOwedUnits, markShippedConfirmText, owedUnitsRefusal, parcelCompletionFields, showWithdrawalHold, summariseFulfilment, FINISH_WITHDRAWAL_REFUSAL } from '../lib/domain/sales/fulfilment-summary'
import { readFileSync } from 'node:fs'
import { packingSlipRefusal, orderPackingSlipAvailable, packingSlipUrl, selectShipmentsForSlip } from '../lib/domain/sales/packing-slip-scope'

test('no summary for statuses that already say it, or with no shipments', () => {
  assert.equal(summariseFulfilment('PROCESSING', ['PENDING']), null)
  assert.equal(summariseFulfilment('SHIPPED', ['SHIPPED']), null)
  assert.equal(summariseFulfilment('ALLOCATED', []), null)
})

test('derives picking, packed and partial dispatch from shipment states', () => {
  assert.equal(summariseFulfilment('ALLOCATED', ['PENDING'])?.label, 'Ready to pick')
  assert.equal(summariseFulfilment('ALLOCATED', ['PENDING', 'PENDING'])?.label, 'Ready to pick (2 parcels)')
  assert.equal(summariseFulfilment('ALLOCATED', ['PICKING', 'PENDING'])?.label, 'Picking (1 of 2 parcels)')
  assert.equal(summariseFulfilment('ALLOCATED', ['PACKED', 'PACKED'])?.label, 'Packed — ready to ship')
  assert.equal(summariseFulfilment('PACKING', ['PACKED', 'PENDING'])?.label, 'Packed 1 of 2 parcels')
  assert.deepEqual(summariseFulfilment('ALLOCATED', ['SHIPPED', 'PACKED', 'PENDING']), { label: 'Partially shipped 1/3', tone: 'partial' })
  assert.equal(summariseFulfilment('ALLOCATED', ['SHIPPED'], 0)?.tone, 'dispatched')
  assert.equal(summariseFulfilment('ALLOCATED', ['SHIPPED'], 0)?.label, 'Dispatched 1/1 parcels')
})

test('packing slip scope helpers', () => {
  assert.equal(packingSlipUrl('o1'), '/api/packing-slip/o1')
  assert.equal(packingSlipUrl('o1', 's 1'), '/api/packing-slip/o1?shipment=s%201')
  assert.equal(orderPackingSlipAvailable('DRAFT'), false)
  assert.equal(orderPackingSlipAvailable('CANCELLED'), false)
  assert.equal(orderPackingSlipAvailable('ALLOCATED'), true)
  const ships = [{ id: 'a' }, { id: 'b' }]
  assert.deepEqual(selectShipmentsForSlip(ships, undefined), ships)
  assert.deepEqual(selectShipmentsForSlip(ships, 'b'), [{ id: 'b' }])
  assert.equal(selectShipmentsForSlip(ships, 'zzz'), null)
})

test('all parcels shipped but units never shipped is not "Dispatched"', () => {
  assert.deepEqual(summariseFulfilment('ALLOCATED', ['SHIPPED', 'SHIPPED'], 3), { label: 'Partially shipped — 3 still to ship', tone: 'partial' })
  assert.equal(summariseFulfilment('PICKING', ['SHIPPED'], null)?.label, 'All 1 parcels dispatched')
})

test('cancelled orders get no packing slip (route refusal and button rule agree)', () => {
  assert.match(packingSlipRefusal('CANCELLED') ?? '', /cancelled/)
  assert.equal(packingSlipRefusal('ALLOCATED'), null)
  assert.equal(orderPackingSlipAvailable('CANCELLED'), false)
})

test('Refund is offered from Shipped on, on a partly shipped order not yet Shipped, and to top up a partial refund', () => {
  const statuses = ['DRAFT', 'PENDING_PAYMENT', 'ON_HOLD', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING', 'SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED']
  for (const status of statuses) {
    for (const refundStatus of ['NONE', 'PARTIAL', 'FULL']) {
      for (const partlyShipped of [false, true]) {
        const dispatched = ['SHIPPED', 'COMPLETED', 'DELIVERED'].includes(status)
        const working = ['ON_HOLD', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING'].includes(status)
        const expected = refundStatus === 'PARTIAL' || (refundStatus === 'NONE' && (dispatched || (working && partlyShipped)))
        assert.equal(canRefundOrder({ status, refundStatus, partlyShipped, exchangeOffered: false }), expected, `${status} ${refundStatus} partly=${partlyShipped}`)
        assert.equal(canRefundOrder({ status, refundStatus, partlyShipped, exchangeOffered: true }), true, 'an offered exchange opens the dialog')
      }
    }
  }
})

test('Refund is offered before anything ships where only a refund made here lets the order be cancelled, on the server\'s status rule', () => {
  const offer = (status: string, refundStatus = 'NONE', booked = { hasPayment: false, hasInvoice: false, paidAt: null as Date | null }) =>
    canRefundOrder({ status, refundStatus, partlyShipped: false, exchangeOffered: false, refundBeforeCancel: true, booked })
  for (const status of ['ON_HOLD', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING']) assert.equal(offer(status), true, status)
  for (const status of ['DRAFT', 'PENDING_PAYMENT', 'CANCELLED']) assert.equal(offer(status), false, status)
  assert.equal(offer('PENDING_PAYMENT', 'NONE', { hasPayment: true, hasInvoice: false, paidAt: null }), true)
  assert.equal(offer('PENDING_PAYMENT', 'NONE', { hasPayment: false, hasInvoice: true, paidAt: null }), true)
  assert.equal(offer('PENDING_PAYMENT', 'NONE', { hasPayment: false, hasInvoice: false, paidAt: new Date() }), true)
  assert.equal(offer('ALLOCATED', 'FULL'), false)
})

// With no parcel at all, the server reports 0 outstanding only where refunds took every unit that could ship.
test('Mark as shipped needs every parcel dispatched and nothing owed', () => {
  const statuses = ['DRAFT', 'PENDING_PAYMENT', 'ON_HOLD', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING', 'SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED']
  const parcels: Array<[string, string[]]> = [['none', []], ['none shipped', ['PENDING']], ['part', ['SHIPPED', 'PACKED']], ['part with a draft', ['SHIPPED', 'PENDING']], ['all', ['SHIPPED', 'SHIPPED']]]
  for (const status of statuses) {
    for (const [name, shipmentStatuses] of parcels) {
      for (const outstandingQty of [null, 0, 3]) {
        const expected = ['ON_HOLD', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING'].includes(status) && (name === 'all' || name === 'none') && outstandingQty === 0
        assert.equal(canMarkShipped({ status, shipmentStatuses, outstandingQty, archived: false, withdrawalUndecided: true }), false, `withdrawal ${status} ${name} ${outstandingQty}`)
        assert.equal(canMarkShipped({ status, shipmentStatuses, outstandingQty, archived: false }), expected, `${status} ${name} ${outstandingQty}`)
        assert.equal(canMarkShipped({ status, shipmentStatuses, outstandingQty, archived: true }), false, 'an archived order cannot change status')
      }
    }
  }
})

test('the refusal names each order line once, and a kit line without a component count', () => {
  assert.equal(describeOwedUnits([{ lineId: 'a', label: 'SKU-A', outstandingQty: 3 }]), 'SKU-A (3 outstanding)')
  assert.equal(
    describeOwedUnits([{ lineId: 'k', label: 'KIT', outstandingQty: 3 }, { lineId: 'k', label: 'KIT', outstandingQty: 6 }, { lineId: 'b', label: 'SKU-B', outstandingQty: 1 }]),
    'KIT (kit parts outstanding), SKU-B (1 outstanding)',
  )
})

test('the owed-units refusal advises only what the order page offers in that status', () => {
  const owed = [{ lineId: 'a', label: 'SKU-A', outstandingQty: 3 }]
  for (const status of ['ALLOCATED', 'PICKING', 'PACKING']) assert.match(owedUnitsRefusal(owed, status), /refund them if they will not be sent/, status)
  for (const status of ['PENDING_PAYMENT', 'ON_HOLD', 'PROCESSING']) {
    assert.match(owedUnitsRefusal(owed, status), /SKU-A \(3 outstanding\)\. It cannot be marked as shipped until they are shipped or refunded\.$/, status)
  }
})

test('the confirm of Mark as shipped promises neither an e-mail nor a completion', () => {
  assert.match(markShippedConfirmText(false), /may get a dispatch e-mail\.$/)
  assert.doesNotMatch(markShippedConfirmText(false), /WooCommerce/)
  assert.match(markShippedConfirmText(true), /may get a dispatch e-mail\. For a shop order IMS also asks WooCommerce to complete it\./)
})

test('a kit line with exactly one short part names kits, not a part count', () => {
  assert.equal(describeOwedUnits([{ lineId: 'k', label: 'KIT', outstandingQty: 10, isKitPart: true }]), 'KIT (kit parts outstanding)')
})

test('the order page gates Refund on the refund permission', () => {
  const page = readFileSync('app/(dashboard)/sales/[id]/so-detail-client.tsx', 'utf8')
  assert.match(page, /const canRefund = hasPermission\(currentUserRole, 'sales\.refund'\) && canRefundOrder\(/)
})

test('the parcels give the order their tracking numbers in despatch order, once each, and the latest despatch', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 0, n))
  assert.deepEqual(
    parcelCompletionFields([{ trackingNumber: 'B', shippedAt: day(3) }, { trackingNumber: 'A', shippedAt: day(1) }, { trackingNumber: null, shippedAt: day(5) }, { trackingNumber: 'B', shippedAt: null }]),
    { trackingNumber: 'B, A', shippedAt: day(5) },
  )
  assert.deepEqual(parcelCompletionFields([{ trackingNumber: null, shippedAt: null }]), { trackingNumber: null, shippedAt: null })
  assert.match(markShippedConfirmText(false, 'ON_HOLD'), /This releases the hold\.$/)
})

test('the confirm of Mark as shipped promises no WooCommerce completion after an approved withdrawal', () => {
  const approved = markShippedConfirmText(true, 'ON_HOLD', true)
  assert.match(approved, /This releases the hold\. The EU withdrawal request was approved, so IMS does not ask WooCommerce to complete the shop order/)
  assert.doesNotMatch(approved, /IMS also asks WooCommerce/)
  assert.match(markShippedConfirmText(true, 'ON_HOLD'), /IMS also asks WooCommerce to complete it/)
  assert.doesNotMatch(markShippedConfirmText(false, 'ON_HOLD', true), /WooCommerce/)
})

test('the withdrawal hold badge and its release button go only from a finished order whose request was approved', () => {
  for (const status of ['ON_HOLD', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING', 'SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED']) {
    const finished = ['SHIPPED', 'COMPLETED', 'DELIVERED'].includes(status)
    assert.equal(showWithdrawalHold({ status, withdrawalHoldAt: 'x', withdrawalApproved: true }), !finished, `approved ${status}`)
    assert.equal(showWithdrawalHold({ status, withdrawalHoldAt: 'x', withdrawalApproved: false }), true, `not approved ${status}`)
    assert.equal(showWithdrawalHold({ status, withdrawalHoldAt: null, withdrawalApproved: false }), false, `no hold ${status}`)
  }
  const page = readFileSync('app/(dashboard)/sales/[id]/so-detail-client.tsx', 'utf8')
  assert.equal(page.match(/\{withdrawalHoldShown && /g)?.length, 2, 'the badge and the release button both ask')
})

test('the refusal under a withdrawal hold names the release, which is the remedy after a rejected request', () => {
  assert.match(FINISH_WITHDRAWAL_REFUSAL, /rejected.*Release withdrawal hold/)
  assert.doesNotMatch(FINISH_WITHDRAWAL_REFUSAL, /request that is not decided yet/)
  assert.match(FINISH_WITHDRAWAL_REFUSAL, /decide it in WooCommerce/)
})
