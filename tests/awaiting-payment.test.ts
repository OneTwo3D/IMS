import assert from 'node:assert/strict'
import test from 'node:test'
import { AWAITING_PAYMENT_ACTION_REFUSAL, awaitingShopPaymentRefusal, isAwaitingShopPayment } from '@/lib/domain/sales/awaiting-payment'
import { wcStatusSyncRefusal } from '@/lib/connectors/woocommerce/sync/order-status'

test('an imported shop order with no payment is awaiting payment; paid, manual and finished orders are not', () => {
  assert.equal(isAwaitingShopPayment({ paidAt: null, status: 'PENDING_PAYMENT', shopImported: true }), true)
  assert.equal(isAwaitingShopPayment({ paidAt: null, status: 'ALLOCATED', shopImported: true }), true)
  assert.equal(isAwaitingShopPayment({ paidAt: new Date(), status: 'ALLOCATED', shopImported: true }), false, 'paid')
  assert.equal(isAwaitingShopPayment({ paidAt: null, status: 'ALLOCATED', shopImported: false }), false, 'manual / B2B order on credit terms')
  assert.equal(isAwaitingShopPayment({ paidAt: null, status: 'SHIPPED', shopImported: true }), false, 'already despatched')
  assert.equal(isAwaitingShopPayment({ paidAt: null, status: 'CANCELLED', shopImported: true }), false)
})

test('the refusal reads the order and answers the message only for an unpaid shop order', async () => {
  const reader = (order: { paidAt: Date | null; status: string; shoppingLinks: Array<{ id: string }> } | null) => ({ salesOrder: { findUnique: async () => order } })
  assert.equal(await awaitingShopPaymentRefusal(reader({ paidAt: null, status: 'ALLOCATED', shoppingLinks: [{ id: 'l' }] }), 'o'), AWAITING_PAYMENT_ACTION_REFUSAL)
  assert.equal(await awaitingShopPaymentRefusal(reader({ paidAt: new Date(), status: 'ALLOCATED', shoppingLinks: [{ id: 'l' }] }), 'o'), null)
  assert.equal(await awaitingShopPaymentRefusal(reader({ paidAt: null, status: 'ALLOCATED', shoppingLinks: [] }), 'o'), null)
  assert.equal(await awaitingShopPaymentRefusal(reader(null), 'o'), null)
})

test('the status sync: ALLOCATED -> PENDING_PAYMENT only with no payment; payment release and all other backwards guards unchanged', () => {
  assert.equal(wcStatusSyncRefusal('ALLOCATED', 'PENDING_PAYMENT', { paidAt: null }), null)
  assert.match(wcStatusSyncRefusal('ALLOCATED', 'PENDING_PAYMENT', { paidAt: new Date() }) ?? '', /does not allow/)
  assert.match(wcStatusSyncRefusal('ALLOCATED', 'PENDING_PAYMENT') ?? '', /does not allow/, 'no payment fact given: refused as before')
  assert.match(wcStatusSyncRefusal('PICKING', 'PENDING_PAYMENT', { paidAt: null }) ?? '', /does not allow/, 'only ALLOCATED may go back')
  assert.match(wcStatusSyncRefusal('SHIPPED', 'PENDING_PAYMENT', { paidAt: null }) ?? '', /does not allow/)
  assert.equal(wcStatusSyncRefusal('PENDING_PAYMENT', 'PROCESSING', { paidAt: new Date() }), null, 'payment arrives: the legitimate forward move')
  assert.match(wcStatusSyncRefusal('ALLOCATED', 'PROCESSING', { paidAt: new Date() }) ?? '', /further along/)
})

test('the sync does not demote an order the demotion rule blocks (shipment, push, withdrawal, outside IMS)', () => {
  const blocked = wcStatusSyncRefusal('ALLOCATED', 'PENDING_PAYMENT', { paidAt: null, demotionBlocker: 'it already has a shipment' })
  assert.match(blocked ?? '', /does not move ALLOCATED back to PENDING_PAYMENT: it already has a shipment/)
  assert.equal(wcStatusSyncRefusal('ALLOCATED', 'PENDING_PAYMENT', { paidAt: null, demotionBlocker: null }), null)
})
