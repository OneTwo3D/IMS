import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canMarkShipped, canRefundOrder, describeOwedUnits, markShippedConfirmText, owedUnitsRefusal, summariseFulfilment } from '../lib/domain/sales/fulfilment-summary'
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

test('Refund is offered from Shipped on, on a partly shipped order in fulfilment, and to top up a partial refund', () => {
  const statuses = ['DRAFT', 'PENDING_PAYMENT', 'ON_HOLD', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING', 'SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED']
  for (const status of statuses) {
    for (const refundStatus of ['NONE', 'PARTIAL', 'FULL']) {
      for (const partlyShipped of [false, true]) {
        const dispatched = ['SHIPPED', 'COMPLETED', 'DELIVERED'].includes(status)
        const working = ['ALLOCATED', 'PICKING', 'PACKING'].includes(status)
        const expected = refundStatus === 'PARTIAL' || (refundStatus === 'NONE' && (dispatched || (working && partlyShipped)))
        assert.equal(canRefundOrder({ status, refundStatus, partlyShipped, exchangeOffered: false }), expected, `${status} ${refundStatus} partly=${partlyShipped}`)
        assert.equal(canRefundOrder({ status, refundStatus, partlyShipped, exchangeOffered: true }), true, 'an offered exchange opens the dialog')
      }
    }
  }
})

test('Mark as shipped needs every parcel dispatched and nothing owed', () => {
  const statuses = ['DRAFT', 'PENDING_PAYMENT', 'ON_HOLD', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING', 'SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED']
  const parcels: Array<[string, string[]]> = [['none', []], ['none shipped', ['PENDING']], ['part', ['SHIPPED', 'PACKED']], ['part with a draft', ['SHIPPED', 'PENDING']], ['all', ['SHIPPED', 'SHIPPED']]]
  for (const status of statuses) {
    for (const [name, shipmentStatuses] of parcels) {
      for (const outstandingQty of [null, 0, 3]) {
        const expected = ['ALLOCATED', 'PICKING', 'PACKING'].includes(status) && name === 'all' && outstandingQty === 0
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
