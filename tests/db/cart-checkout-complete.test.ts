import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { PaymentProvider } from '@/lib/domain/cart/providers/payment'
import { couponFact } from '../helpers/cart-checkout-fixtures'
import { completionShop } from '../helpers/cart-completion-world'
import { rateCandidate, TEN_PERCENT_PRICE_RULE, type QuoteSpec } from '../helpers/cart-order-fixtures'
import type { fakePaymentProvider } from '../helpers/cart-payment-fixtures'

/**
 * COMPLETING A PAID CHECKOUT (lib/domain/cart/checkout/complete) against a real database, with the accounting sync on so that the invoice is really
 * queued and reconciled. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-checkout-complete.test.ts would have been skipped')
}
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

/** 20% off the REGULAR price, as a coupon: on a sale item it beats, the unit price goes back up from the sale price to the regular one. */
const RAISING_RULE = { ...TEN_PERCENT_PRICE_RULE, applyAs: 'cart_coupon' as const, type: 'simple' as const, adjustment: { type: 'percentage' as const, value: '20' } }
const DDU_DUTY = { ddpCountries: [], includeHandling: true, transportMode: 'courier' as const, preferentialRates: false, exportCountry: 'GB' }
const EXPORT = { country: 'US', input: { shipTo: { country: 'US', state: 'NY', postcode: '10001' } }, facts: { dutyConfig: DDU_DUTY } }

test('completing a checkout', { skip }, async (t) => {
  const world = await completionShop()
  const { shop, item, paid, email } = world
  const { db, basket, deps, stock, warehouse } = shop
  const { completeCheckout } = await import('@/lib/domain/cart/checkout/complete')
  const { startCheckout } = await import('@/lib/domain/cart/checkout/start')
  const { payCheckout } = await import('@/lib/domain/cart/checkout/pay')
  const { availableForBaskets } = await import('@/lib/domain/cart/checkout/holds')
  const { queueSalesInvoiceForOrder } = await import('@/lib/domain/sales/sales-invoice-queue')
  const { resolvePushRecipient } = await import('@/lib/domain/wms/push-recipient')
  const { recordNoShipmentReleases } = await import('@/lib/domain/accounting/no-shipment-release')
  const { planInvoiceCustomerFollowUps } = await import('@/lib/domain/accounting/cancelled-order-followup')
  const { allocateNewOrder } = await import('@/lib/domain/sales/order-creation')
  const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
  const customers = world.customers
  t.after(world.cleanUp)
  const auth = await import('@/lib/auth/server')
  const staff = async () => ({ user: { id: null, role: 'ADMIN' } })
  mock.module('@/lib/auth/server', { namedExports: { ...auth, requirePermission: staff, requireInternalUser: staff } })
  const { deleteSalesOrder } = await import('@/app/actions/sales')

  const row = (id: string) => db.cartCheckout.findUniqueOrThrow({ where: { id }, include: { holds: true } })
  const orderOf = async (checkoutId: string) => db.salesOrder.findUniqueOrThrow({
    where: { id: (await row(checkoutId)).salesOrderId! },
    include: { lines: { orderBy: { id: 'asc' } }, payments: true, paidEvents: true, shoppingLinks: true, shipFromWarehouse: true, allocations: true },
  })
  const invoices = (orderId: string) => db.accountingSyncLog.findMany({ where: { referenceId: orderId, type: 'SALES_INVOICE' } })
  const provider = () => world.provider() as PaymentProvider & ReturnType<typeof fakePaymentProvider>
  const complete = (checkoutId: string, using: PaymentProvider | null = provider(), now = new Date()) => completeCheckout(checkoutId, now, { provider: using })
  async function completed(checkoutId: string, using?: PaymentProvider | null) {
    const result = await complete(checkoutId, using)
    assert.ok(result.ok, JSON.stringify([result, (await row(checkoutId)).lastErrorCode]))
    return result
  }
  const written = async () => [await db.salesOrder.count(), await db.payment.count(), await db.accountingSyncLog.count(), await db.customer.count()]

  await t.test('a paid checkout becomes one order, with its paid state, receipt, invoice and a converted basket', async () => {
    const p = await item('13.73')
    const cart = await basket([{ productId: p.id, quantity: 2 }], { contact: { name: 'Ada King Lovelace', email: email(), phone: '0123' } })
    const started = await startCheckout({ cartId: cart.id, owner: cart.owner, expectedTotal: '37.69', expectedCurrency: 'GBP', deps: deps(), now: new Date() })
    assert.ok(started.ok, JSON.stringify(started))
    const id = started.checkout.id
    const fake = provider()
    assert.deepEqual(await payCheckout({ checkoutId: id, owner: cart.owner, returnUrl: null, now: new Date(), provider: fake }), { ok: true, status: 'PAID', redirectUrl: null })
    const paidAt = (await row(id)).paidAt!
    const captured: unknown[] = []
    fake.capture = (async (reference: string, amount: string) => {
      captured.push([reference, amount, (await db.cartCheckout.findUniqueOrThrow({ where: { id } })).status])
      return { ok: true, amount, currency: 'GBP' }
    }) as never
    const result = await completed(id, fake)
    assert.equal(result.replayed, false)
    const order = await orderOf(id)
    assert.equal(order.id, result.orderId)
    assert.equal(order.orderNumber, result.orderNumber)
    assert.deepEqual([order.status === 'ALLOCATED' || order.status === 'PROCESSING', order.totalForeign.toFixed(2), order.taxForeign.toFixed(2), order.shippingForeign.toFixed(2), order.paymentMethod, order.paymentMethodTitle], [true, '37.69', '6.28', '3.95', 'fake', 'Fake payment'])
    assert.deepEqual([order.paidAt?.getTime(), order.unregisteredPaidAt !== null, order.externalOrderNumber, order.shoppingLinks.length], [paidAt.getTime(), true, null, 0])
    assert.deepEqual(order.paidEvents.map((e) => [e.source, e.paidAt?.getTime(), e.previousPaidAt]), [['cart-checkout', paidAt.getTime(), null]])
    assert.deepEqual(order.payments.map((pay) => [pay.amount.toFixed(2), pay.currency, pay.method, pay.reference, pay.paidAt.getTime(), Number(pay.settlementRateToBase)]), [['37.69', 'GBP', 'fake', `fake_${id}`, paidAt.getTime(), 1]])
    assert.deepEqual(captured, [[`fake_${id}`, '37.69', 'COMPLETED']], 'captured once, after the commit')
    const checkout = await row(id)
    assert.deepEqual([checkout.status, checkout.captureState, checkout.frozenInput, checkout.holds.length, checkout.completedAt !== null, checkout.lastErrorCode, checkout.needsAttentionAt], ['COMPLETED', 'captured', null, 0, true, null, null])
    const converted = await db.cart.findUniqueOrThrow({ where: { id: cart.id } })
    assert.deepEqual([converted.status, converted.contactName, converted.contactEmail, converted.contactPhone, converted.shipTo, converted.billTo, converted.vatNumber, converted.eori, converted.codes], ['CONVERTED', null, null, null, null, null, null, null, []])
    assert.equal(order.allocations.length, 1)
    assert.equal((await invoices(order.id)).length, 1)
    const activity = await db.activityLog.findMany({ where: { entityId: order.id, action: 'created' } })
    assert.equal(activity.length, 1)
    assert.match(activity[0]!.description, /webshop/)
    // Nothing is told to the customer, the shop or the warehouse. The invoice e-mail follows the posting of the invoice, which needs no shop link.
    assert.deepEqual([
      await db.emailOutbox.count({ where: { referenceId: order.id } }), await db.shoppingSyncLog.count({ where: { entityId: order.id } }),
      await db.wmsOrderPushLink.count({ where: { orderId: order.id } }), await db.wmsOrderStatusSnapshot.count({ where: { orderId: order.id } }),
      (await db.accountingSyncLog.findMany({ where: { referenceId: order.id }, select: { type: true } })).map((entry) => entry.type),
    ], [0, 0, 0, 0, ['SALES_INVOICE']])
    const followUps = planInvoiceCustomerFollowUps({ status: order.status, customerEmail: order.customerEmail, hasWooCommerceLink: order.shoppingLinks.length > 0 })
    assert.deepEqual([followUps.email, followUps.note], [true, false])
    assert.ok(!JSON.stringify(activity).includes('Lovelace'))
    // The warehouse push reads the recipient from the order as it reads an imported one.
    const recipient = resolvePushRecipient(order)
    assert.deepEqual([recipient.address.firstName, recipient.address.lastName, recipient.address.postCode, recipient.address.country, recipient.phone], ['Ada King', 'Lovelace', 'CB1 1AA', 'GB', '0123'])
    // The units are counted once: by the allocation, no longer by a hold.
    assert.equal((await db.$transaction((tx) => availableForBaskets(tx, [p.id], new Date()))).get(p.id)!.toFixed(), '98')

    // Completing again: the same order, and nothing is written.
    const rows = [await written(), await row(id), await db.activityLog.count({ where: { entityId: order.id } })]
    const again = provider()
    assert.deepEqual(await completeCheckout(id, new Date(), { provider: again }), { ok: true, orderId: order.id, orderNumber: result.orderNumber, replayed: true })
    assert.deepEqual([await written(), await row(id), await db.activityLog.count({ where: { entityId: order.id } })], rows)
    assert.equal(again.calls(), 0)
  })

  await t.test('until the capture succeeds there is no receipt: unanswered stays pending, refused is flagged, and the order stays', async () => {
    const p = await item()
    for (const [name, using, state, code] of [
      ['no provider', null, 'pending', null],
      ['another provider', { ...provider(), id: 'other' }, 'pending', null],
      ['no answer', { ...provider(), capture: async () => { throw new Error('card of Quillfeather') } }, 'pending', 'capture_unanswered'],
      ['refused', { ...provider(), capture: async () => ({ ok: false, code: 'declined' }) }, 'failed', 'capture_failed'],
    ] as const) {
      const c = await paid({ products: [p] })
      await completed(c.id, using as PaymentProvider | null)
      const [checkout, order] = [await row(c.id), await orderOf(c.id)]
      assert.deepEqual([checkout.status, checkout.captureState, checkout.lastErrorCode, checkout.needsAttentionAt !== null], ['COMPLETED', state, code, state === 'failed'], name)
      assert.deepEqual([order.payments.length, order.paidAt !== null, order.unregisteredPaidAt !== null], [0, true, true], name)
    }
  })

  await t.test('an order made by a checkout is not deleted, also while its capture is out', async () => {
    const c = await paid({ products: [await item()] })
    let whileOut: { success: boolean; error?: string } | null = null
    // With no invoice row (Sales Invoices off, or purged after its retention time) nothing else would hold the delete.
    const withoutInvoice = async (orderId: string) => { await db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } }) }
    const result = await completed(c.id, {
      ...provider(),
      capture: async () => {
        const orderId = (await row(c.id)).salesOrderId!
        await withoutInvoice(orderId)
        whileOut = await deleteSalesOrder(orderId)
        return { ok: false, code: 'declined' }
      },
    } as PaymentProvider)
    const refused = { success: false, error: 'This order was made by a webshop checkout, which holds the record of the payment of the shopper, so it cannot be deleted. Cancel it instead.' }
    assert.deepEqual(whileOut, refused)
    assert.deepEqual(await deleteSalesOrder(result.orderId), refused)
    assert.deepEqual([(await row(c.id)).salesOrderId, (await orderOf(c.id)).id], [result.orderId, result.orderId])
  })

  await t.test('a capture that is never answered is given up after the time limit', async () => {
    const c = await paid({ products: [await item()] })
    const result = await completeCheckout(c.id, new Date(), { provider: { ...provider(), capture: () => new Promise(() => {}) }, providerTimeoutMs: 20 })
    assert.ok(result.ok)
    assert.equal((await row(c.id)).captureState, 'pending')
  })

  /** A completed checkout whose capture is still to be asked. */
  async function uncaptured(over: Parameters<typeof paid>[1] = {}) {
    const c = await paid({ products: [await item()] }, over)
    await completed(c.id, null)
    return { ...c, order: await orderOf(c.id) }
  }
  const capture = async (id: string, using: PaymentProvider | null = provider(), now = new Date()) => {
    const { captureCheckoutPayment } = await import('@/lib/domain/cart/checkout/complete')
    return captureCheckoutPayment(id, now, { provider: using, providerTimeoutMs: 1000 })
  }
  const flagOf = async (id: string) => {
    const checkout = await row(id)
    return [checkout.captureState, checkout.lastErrorCode, checkout.needsAttentionAt?.getTime() ?? null]
  }
  const receipts = (orderId: string) => db.payment.count({ where: { orderId } })
  const answering = (answer: object, during: () => Promise<unknown> = async () => {}) =>
    ({ ...provider(), capture: async () => { await during(); return answer } }) as unknown as PaymentProvider
  const AS_ASKED = { ok: true, amount: '16.74', currency: 'GBP' }

  await t.test('the capture says what it did', async () => {
    const c = await uncaptured()
    assert.deepEqual(await capture(c.id, null), { result: 'pending', reason: 'no_provider' })
    assert.deepEqual(await capture(c.id, { ...provider(), id: 'other' }), { result: 'pending', reason: 'other_provider' })
    assert.deepEqual(await capture(c.id, { ...provider(), capture: async () => { throw new Error('down') } }), { result: 'pending', reason: 'provider_error' })
    const { captureCheckoutPayment } = await import('@/lib/domain/cart/checkout/complete')
    let answered = false
    const late = { ...provider(), capture: () => new Promise<never>((resolve) => { setTimeout(() => { answered = true; resolve(AS_ASKED as never) }, 100) }) }
    assert.deepEqual(await captureCheckoutPayment(c.id, new Date(), { provider: late, providerTimeoutMs: 10 }), { result: 'pending', reason: 'timeout' })
    // An answer that arrives after the limit changes nothing: the capture is asked again.
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.deepEqual([answered, ...await flagOf(c.id), await receipts(c.order.id)], [true, 'pending', 'capture_unanswered', null, 0])
    assert.deepEqual(await capture(c.id), { result: 'captured' })
    assert.deepEqual(await capture(c.id), { result: 'skipped', reason: 'not_due' })
    assert.deepEqual(await capture('nothing'), { result: 'skipped', reason: 'not_due' })
    const refused = await uncaptured()
    assert.deepEqual(await capture(refused.id, answering({ ok: false, code: 'declined' })), { result: 'failed' })
  })

  await t.test('a clean capture takes an old code and its flag off the checkout', async () => {
    // Flagged while the order was cancelled; the order was opened again since.
    const c = await uncaptured()
    await db.cartCheckout.update({ where: { id: c.id }, data: { needsAttentionAt: new Date(), lastErrorCode: 'order_cancelled' } })
    assert.deepEqual(await capture(c.id), { result: 'captured' })
    assert.deepEqual(await flagOf(c.id), ['captured', null, null])
    assert.equal(await receipts(c.order.id), 1)
  })

  await t.test('a second reason that a held code hides is logged, the code alone', async (tt) => {
    const logged = tt.mock.method(console, 'error', () => {})
    const c = await uncaptured()
    const at = new Date('2026-12-01T00:00:00Z')
    const flagged = () => db.cartCheckout.update({ where: { id: c.id }, data: { needsAttentionAt: at, lastErrorCode: 'duplicate_payment' } })
    await db.salesOrder.update({ where: { id: c.order.id }, data: { paidAt: null } })
    assert.deepEqual(await capture(c.id, answering(AS_ASKED, flagged)), { result: 'captured' })
    assert.deepEqual(await flagOf(c.id), ['captured', 'duplicate_payment', at.getTime()])
    assert.deepEqual(logged.mock.calls.map((call) => call.arguments), [[`[cart] checkout ${c.id} stays flagged duplicate_payment; also: paid_date_removed`]])
  })

  await t.test('the provider stored on the checkout is asked, not the one the setting names', async () => {
    const before = process.env.IMS_INSTANCE_ROLE
    process.env.IMS_INSTANCE_ROLE = 'stage'
    try {
      // No setting names a provider here. The dummy does not know the reference, so it refuses: it was asked.
      const c = await paid({ products: [await item()] }, { paymentProvider: 'dummy' })
      assert.ok((await completeCheckout(c.id, new Date())).ok)
      assert.deepEqual([(await row(c.id)).captureState, (await row(c.id)).lastErrorCode], ['failed', 'capture_failed'])
      assert.equal((await orderOf(c.id)).paymentMethodTitle, 'Test payment')
    } finally {
      if (before === undefined) delete process.env.IMS_INSTANCE_ROLE
      else process.env.IMS_INSTANCE_ROLE = before
    }
  })

  await t.test('money in question, or a cancelled order, is not captured', async () => {
    const at = new Date('2026-12-01T00:00:00Z')
    for (const code of ['payment_mismatch', 'payment_reversed', 'duplicate_payment', 'input_gone', 'payment_unclear']) {
      const c = await uncaptured()
      await db.cartCheckout.update({ where: { id: c.id }, data: { needsAttentionAt: at, lastErrorCode: code } })
      const fake = provider()
      let asked = 0
      fake.capture = (async () => { asked++; return AS_ASKED }) as never
      assert.deepEqual(await capture(c.id, fake), { result: 'skipped', reason: 'held' }, code)
      assert.deepEqual([asked, ...await flagOf(c.id), await receipts(c.order.id)], [0, 'pending', code, at.getTime(), 0])
    }
    const cancelled = await uncaptured()
    await db.salesOrder.update({ where: { id: cancelled.order.id }, data: { status: 'CANCELLED' } })
    let asked = 0
    const now = new Date()
    assert.deepEqual(await capture(cancelled.id, answering(AS_ASKED, async () => { asked++ }), now), { result: 'skipped', reason: 'order_cancelled' })
    assert.deepEqual([asked, ...await flagOf(cancelled.id), await receipts(cancelled.order.id)], [0, 'pending', 'order_cancelled', now.getTime(), 0])
  })

  await t.test('a flag set while the provider was asked is kept, and reversed money gets no receipt', async (tt) => {
    const logged = tt.mock.method(console, 'error', () => {})
    const hidden: string[] = []
    const at = new Date('2026-12-01T00:00:00Z')
    for (const [code, answer, state, written] of [
      ['payment_reversed', AS_ASKED, 'captured', 0],
      ['duplicate_payment', AS_ASKED, 'captured', 1],
      ['payment_mismatch', AS_ASKED, 'captured', 1],
      ['duplicate_payment', { ok: false, code: 'declined' }, 'failed', 0],
      ['payment_reversed', { ok: true, amount: '1.00', currency: 'GBP' }, 'captured', 0],
    ] as const) {
      const c = await uncaptured()
      const flag = () => db.cartCheckout.update({ where: { id: c.id }, data: { needsAttentionAt: at, lastErrorCode: code } })
      await capture(c.id, answering(answer, flag))
      assert.deepEqual([...await flagOf(c.id), await receipts(c.order.id)], [state, code, at.getTime(), written], `${code} ${state}`)
      const also = state === 'failed' ? 'capture_failed' : code === 'payment_reversed' && 'amount' in answer && answer.amount === '1.00' ? 'payment_mismatch' : null
      if (also) hidden.push(`[cart] checkout ${c.id} stays flagged ${code}; also: ${also}`)
    }
    assert.equal(hidden.length, 2)
    assert.deepEqual(logged.mock.calls.map((call) => call.arguments.join(' ')), hidden)
  })

  /** Holds the checkout's row with `data` written, starts `behind`, and commits once it waits for the row. */
  async function behindRow<T>(id: string, data: object, behind: () => Promise<T>): Promise<T> {
    let started!: Promise<T>
    await db.$transaction(async (tx) => {
      await tx.cartCheckout.update({ where: { id }, data })
      started = behind()
      for (let i = 0; ; i++) {
        const [found] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS "n" FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
        if (found!.n > 0) break
        assert.ok(i < 200, 'nothing waited for the row')
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    }, { maxWait: 10_000, timeout: 20_000 })
    return started
  }

  await t.test('the flag of a cancelled order is set only on the flag as it was read, and what a held one hides is logged', async (tt) => {
    const logged = tt.mock.method(console, 'error', () => {})
    const at = new Date('2026-12-01T00:00:00Z')
    for (const code of ['duplicate_payment', 'order_cancelled'] as const) {
      const c = await uncaptured()
      await db.salesOrder.update({ where: { id: c.order.id }, data: { status: 'CANCELLED' } })
      // Another call flags between this one's reading and its writing.
      const result = await behindRow(c.id, { needsAttentionAt: at, lastErrorCode: code, attentionToldAt: at }, () => capture(c.id))
      assert.deepEqual(result, { result: 'skipped', reason: 'order_cancelled' })
      assert.deepEqual([...await flagOf(c.id), (await row(c.id)).attentionToldAt?.getTime()], ['pending', code, at.getTime(), at.getTime()], code)
      const lines = logged.mock.calls.map((call) => call.arguments.join(' '))
      assert.deepEqual(lines, [`[cart] checkout ${(logged.mock.calls[0]!.arguments[0] as string).split(' ')[2]} stays flagged duplicate_payment; also: order_cancelled`], code)
    }
  })

  await t.test('at most one failure is counted in each backoff period: calls inside it try, and do not use up the tries', async (tt) => {
    tt.mock.method(console, 'error', () => {})
    const c = await paid({ products: [await item()] })
    const total = c.quote.amountDue
    await db.cartCheckout.update({ where: { id: c.id }, data: { frozenQuote: { ...c.quote, amountDue: '999.00' } as never } })
    const now = new Date()
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000)
    const attempts = async () => [(await row(c.id)).completeAttempts, ((await row(c.id)).nextAttemptAt!.getTime() - now.getTime()) / 60_000]
    for (const minutes of [0, 0, 1, 4]) assert.equal((await completeCheckout(c.id, at(minutes), { provider: null })).ok, false)
    assert.deepEqual(await attempts(), [1, 5])
    // Calls at once are one failure too.
    await Promise.all([1, 2, 3].map(() => completeCheckout(c.id, at(5), { provider: null })))
    assert.deepEqual(await attempts(), [2, 15])
    // The job's claim sets a time to come before it calls: its own failure counts, another caller's does not.
    const claimed = at(17)
    await db.cartCheckout.update({ where: { id: c.id }, data: { nextAttemptAt: claimed } })
    await completeCheckout(c.id, at(15), { provider: null })
    assert.deepEqual(await attempts(), [2, 17])
    await completeCheckout(c.id, at(15), { provider: null, claimed })
    assert.deepEqual(await attempts(), [3, 35])
    // Inside the period a call still does its work.
    await db.cartCheckout.update({ where: { id: c.id }, data: { frozenQuote: { ...c.quote, amountDue: total } as never } })
    assert.equal((await completeCheckout(c.id, at(16), { provider: null })).ok, true)
  })

  await t.test('captured money that gets no receipt is flagged: the paid date gone, a receipt there, another amount or currency', async () => {
    const now = new Date()
    const noDate = await uncaptured()
    assert.deepEqual(await capture(noDate.id, answering(AS_ASKED, () => db.salesOrder.update({ where: { id: noDate.order.id }, data: { paidAt: null } })), now), { result: 'captured' })
    assert.deepEqual([...await flagOf(noDate.id), await receipts(noDate.order.id)], ['captured', 'paid_date_removed', now.getTime(), 0])

    // A receipt recorded by hand while the capture was outstanding.
    const byHand = await uncaptured()
    await db.payment.create({ data: { orderId: byHand.order.id, amount: '16.74', method: 'Bank Transfer' } })
    await capture(byHand.id, provider(), now)
    assert.deepEqual([...await flagOf(byHand.id), await receipts(byHand.order.id)], ['captured', 'receipt_exists', now.getTime(), 1])
    // A credit-note payment is no receipt.
    const refunded = await uncaptured()
    const refund = await db.salesOrderRefund.create({ data: { orderId: refunded.order.id, totalForeign: 1, totalBase: 1 }, select: { id: true } })
    await db.payment.create({ data: { orderId: refunded.order.id, refundId: refund.id, amount: '-1.00' } })
    await capture(refunded.id)
    assert.deepEqual([...await flagOf(refunded.id), await receipts(refunded.order.id)], ['captured', null, null, 2])
    await db.payment.deleteMany({ where: { orderId: refunded.order.id } })
    await db.salesOrderRefund.delete({ where: { id: refund.id } })

    for (const answer of [{ ok: true, amount: '16.73', currency: 'GBP' }, { ok: true, amount: '16.74', currency: 'EUR' }]) {
      const c = await uncaptured()
      assert.deepEqual(await capture(c.id, answering(answer), now), { result: 'captured' })
      assert.deepEqual([...await flagOf(c.id), await receipts(c.order.id)], ['captured', 'payment_mismatch', now.getTime(), 0], JSON.stringify(answer))
    }
    // The same amount written otherwise is the same amount.
    const same = await uncaptured()
    await capture(same.id, answering({ ok: true, amount: '16.740', currency: 'GBP' }))
    assert.deepEqual([...await flagOf(same.id), await receipts(same.order.id)], ['captured', null, null, 1])

    // Cancelled while the provider was asked: the money was taken, so it is on the order, and staff are told.
    const cancelled = await uncaptured()
    await capture(cancelled.id, answering(AS_ASKED, () => db.salesOrder.update({ where: { id: cancelled.order.id }, data: { status: 'CANCELLED' } })), now)
    assert.deepEqual([...await flagOf(cancelled.id), await receipts(cancelled.order.id)], ['captured', 'order_cancelled', now.getTime(), 1])
  })

  await t.test('nothing to pay: no receipt and nothing to capture', async () => {
    // A total of nothing comes from a coupon, which the lines carry.
    const free = await paid({ products: [await item()], shippingNet: '0.00', coupon: true, facts: { coupons: [couponFact(0, 'percent', '100')] } }, { paymentProvider: null, paymentReference: null })
    assert.equal(free.quote.amountDue, '0.00')
    const fake = provider()
    await completed(free.id, fake)
    const order = await orderOf(free.id)
    assert.deepEqual([order.payments.length, order.paidAt !== null, order.paymentMethod, (await row(free.id)).captureState, fake.calls()], [0, true, null, null, 0])
  })

  await t.test('a EUR receipt has its settlement rate; without a rate there is none, and staff are told', async () => {
    const spec = { currency: 'EUR', fxRate: '1.17' }
    const c = await paid({ ...spec, products: [await item()] })
    await completed(c.id)
    assert.deepEqual((await orderOf(c.id)).payments.map((p) => [p.currency, Number(p.settlementRateToBase)]), [['EUR', 1.17]])
    // Paid before any rate was stored.
    const early = await paid({ ...spec, products: [await item()] }, { paidAt: new Date('2000-01-01T00:00:00Z') })
    await completed(early.id)
    const [checkout, order] = [await row(early.id), await orderOf(early.id)]
    assert.deepEqual([order.payments.length, order.unregisteredPaidAt !== null, checkout.captureState, checkout.lastErrorCode, checkout.needsAttentionAt !== null], [0, true, 'captured', 'settlement_rate_missing', true])
  })

  // One case for each shape of order stage 4 can make, and the EU fee lines a later stage will.
  await t.test('the invoice is queued and reconciles for every case', async (tt) => {
    const three = async (price: string) => (await Promise.all([item(price), item(price), item(price)])).map((p) => ({ ...p, quantity: 3 }))
    const virtual = { ...(await item('10.00', 0, { type: 'NON_INVENTORY' })), virtual: true }
    const cases: [string, QuoteSpec][] = [
      ['domestic with a coupon', { products: [{ ...(await item('4.99')), quantity: 3 }, await item('12.49')], coupon: true }],
      ['3 x 4.99 with a price rule', { products: [{ ...(await item('4.99')), quantity: 3 }], priceRule: true, shippingNet: '0.00' }],
      ['a price rule and a coupon', { products: await three('4.99'), priceRule: true, coupon: true }],
      ['three lines with remainder pennies', { products: await three('4.99'), priceRule: true }],
      ['shown parts a penny under the total', { products: [await item('1.11'), await item('1.11'), await item('1.11')] }],
      ['a rule that raises the price', { products: [{ ...(await item('10.00')), sale: '9.00', quantity: 2 }], facts: { rules: { ok: true, rules: [RAISING_RULE] } } }],
      ['free shipping', { products: [await item('20.00')], shippingNet: '0.00' }],
      ['only virtual goods', { products: [virtual], input: { shippingOptionId: null } }],
      ['foreign currency', { products: await three('4.99'), currency: 'EUR', fxRate: '1.17' }],
      ['fees', { products: [await item('20.00')], country: 'DE', currency: 'EUR', fxRate: '1.17', rates: [rateCandidate('DE', 0.2, { id: shop.made.rates[1]!, name: `${shop.RUN} de` })], facts: { euFeeConfig: {}, dutyConfig: DDU_DUTY } }],
      ['export without duties paid', { products: [await item('20.00')], ...EXPORT }],
    ]
    for (const [name, spec] of cases) {
      await tt.test(name, async () => {
        const c = await paid(spec)
        await completed(c.id)
        const order = await orderOf(c.id)
        assert.equal(order.totalForeign.toFixed(2), c.quote.amountDue)
        assert.equal((await invoices(order.id)).length, 1)
        if (name === 'a rule that raises the price') {
          assert.ok(Number(c.quote.lines[0]!.rulePriceChange) < 0, c.quote.lines[0]!.rulePriceChange)
          assert.deepEqual(order.lines.map((l) => [l.unitPriceForeign.toFixed(2), l.discountAmount.toFixed(2), l.totalForeign.toFixed(2)]), [['10.00', '4.00', '16.00']])
        }
        await db.$transaction((tx) => queueSalesInvoiceForOrder(order.id, { checkOnly: true, client: tx as unknown as typeof db }))
      })
    }
  })

  await t.test('an export order stands on the zero-rated output rate, as an imported one does', async () => {
    const p = await item('20.00')
    const c = await paid({ products: [p], ...EXPORT })
    await completed(c.id)
    const order = await orderOf(c.id)
    const codes = await db.taxRate.findMany({ where: { id: { in: order.lines.map((l) => l.taxRateId!) } }, select: { accountingTaxType: true, rate: true } })
    assert.deepEqual(codes.map((rate) => [rate.accountingTaxType, Number(rate.rate)]), [['ZERORATEDOUTPUT', 0]])
    assert.deepEqual([order.lines.map((l) => l.taxForeign.toFixed(2)), order.taxForeign.toFixed(2), order.taxRateName], [['0.00'], '0.00', null])
  })

  await t.test('a reverse-charge rate without a country in the database leaves an export order and an EU business order on the zero rate', async (tt) => {
    const stray = await db.taxRate.create({ data: { name: `RC stray ${Date.now()}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT', reverseCharge: true, usedFor: 'SALES' }, select: { id: true } })
    tt.after(async () => {
      await db.salesOrderLine.updateMany({ where: { taxRateId: stray.id }, data: { taxRateId: null } })
      await db.taxRate.delete({ where: { id: stray.id } })
    })
    const EU_BUSINESS = { country: 'DE', input: { customerType: 'business' as const, vatNumber: 'DE123456789', shipTo: { country: 'DE', postcode: '10115' } }, facts: { businessId: { state: 'valid' as const, identifier: { kind: 'vat_number' as const, value: 'DE123456789' } }, dutyConfig: DDU_DUTY } }
    // A product that is exempt at home is zero-rated when exported, like any other: without a code its invoice could not be posted.
    for (const [name, spec, taxCategory] of [['export', EXPORT, 'STANDARD'], ['EU business', EU_BUSINESS, 'STANDARD'], ['export of an exempt product', EXPORT, 'EXEMPT']] as const) {
      await db.taxRate.update({ where: { id: stray.id }, data: { taxCategory } })
      const c = await paid({ products: [await item('20.00', 1000, { taxCategory })], ...spec })
      await completed(c.id)
      const order = await orderOf(c.id)
      const codes = await db.taxRate.findMany({ where: { id: { in: order.lines.map((l) => l.taxRateId ?? '') } }, select: { accountingTaxType: true, reverseCharge: true } })
      assert.deepEqual(codes.map((r) => [r.accountingTaxType, r.reverseCharge]), [['ZERORATEDOUTPUT', false]], name)
      const [invoice] = await invoices(order.id)
      const payload = invoice!.payload as { lines: Array<{ taxType?: string; noTaxKind?: string }>; shippingTaxType?: string }
      assert.deepEqual([payload.lines.filter((l) => l.noTaxKind === undefined).map((l) => l.taxType), payload.shippingTaxType], [['ZERORATEDOUTPUT'], 'ZERORATEDOUTPUT'], name)
    }
  })

  await t.test('a failure leaves the checkout PAID with the attempt counted and no error text, and nothing written', async (tt) => {
    const c = await paid({ products: [await item()] })
    // A total the lines cannot add up to: the invoice refuses, and the order goes with it.
    await db.cartCheckout.update({ where: { id: c.id }, data: { frozenQuote: { ...c.quote, amountDue: '999.00' } as never } })
    const rows = await written()
    let now = new Date()
    for (const [attempt, minutes] of [[1, 5], [2, 10]] as const) {
      const fake = provider()
      const logged = tt.mock.method(console, 'error', () => {})
      const result = await completeCheckout(c.id, now, { provider: fake })
      // The log names the checkout, a code and the kind of error, and nothing of the person.
      assert.deepEqual(logged.mock.calls.map((call) => call.arguments), [[`[cart] checkout ${c.id} was not completed: invoice_not_queued (SalesInvoiceDoesNotReconcileError)`]])
      logged.mock.restore()
      assert.deepEqual(result, { ok: false, code: 'failed', message: 'The order could not be completed yet.' })
      const after = await row(c.id)
      assert.deepEqual([after.status, after.completeAttempts, after.lastErrorCode, after.needsAttentionAt, after.salesOrderId, after.holds.length, after.frozenInput !== null], ['PAID', attempt, 'invoice_not_queued', null, null, 1, true])
      assert.equal(after.nextAttemptAt!.getTime() - now.getTime(), minutes * 60_000)
      assert.equal(fake.calls(), 0)
      assert.deepEqual(await written(), rows)
      now = after.nextAttemptAt!
    }
    assert.equal((await db.cart.findUniqueOrThrow({ where: { id: c.cart.id } })).status, 'ACTIVE')
  })

  /** While `run` runs, every insert into the table fails. */
  async function failingInserts(table: 'payments' | 'order_allocations', run: () => Promise<void>) {
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION cart_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'cart test'; END $$`)
    await db.$executeRawUnsafe(`CREATE TRIGGER cart_test_fail BEFORE INSERT ON "${table}" FOR EACH ROW EXECUTE FUNCTION cart_test_fail()`)
    try {
      await run()
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER cart_test_fail ON "${table}"`)
      await db.$executeRawUnsafe(`DROP FUNCTION cart_test_fail()`)
    }
  }
  const entries = (orderId: string) => db.activityLog.count({ where: { entityId: orderId, action: 'created' } })

  /** What was logged, one line each. */
  const linesOf = (logged: { mock: { calls: { arguments: unknown[] }[] } }) => logged.mock.calls.map((call) => call.arguments.join(' '))

  await t.test('a step that fails after the commit costs neither the order, its entry, nor the other steps', async (tt) => {
    const logged = tt.mock.method(console, 'error', () => {})
    const uncapturable = await paid({ products: [await item()] })
    await failingInserts('payments', async () => {
      const result = await complete(uncapturable.id)
      assert.ok(result.ok)
      assert.deepEqual([(await row(uncapturable.id)).captureState, await entries(result.orderId), (await orderOf(uncapturable.id)).allocations.length], ['pending', 1, 1])
    })
    const again = await completed(uncapturable.id)
    assert.deepEqual([again.replayed, await entries(again.orderId)], [true, 1])

    const unallocatable = await paid({ products: [await item()] })
    await failingInserts('order_allocations', async () => {
      const result = await complete(unallocatable.id)
      assert.ok(result.ok)
      const checkout = await row(unallocatable.id)
      // The holds are left to lapse.
      assert.deepEqual([checkout.captureState, checkout.holds.length, await entries(result.orderId), (await orderOf(unallocatable.id)).allocations.length], ['captured', 1, 1, 0])
    })
    // One line for the step that threw; an allocation that fails is recorded by the allocation itself.
    const made = async (checkoutId: string) => (await row(checkoutId)).salesOrderId!
    const lines = linesOf(logged).filter((line) => line.startsWith('[cart]'))
    assert.equal(lines.length, 1, JSON.stringify(lines))
    assert.match(lines[0]!, new RegExp(`^\\[cart\\] checkout ${uncapturable.id}: order ${await made(uncapturable.id)} was made, its capture failed: PrismaClient\\w+Error`))
  })

  await t.test('allocating a completed order again changes nothing', async () => {
    const c = await paid({ products: [await item()] })
    await completed(c.id)
    const order = await orderOf(c.id)
    await allocateNewOrder({ id: order.id, reference: order.orderNumber! }, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    const after = await orderOf(c.id)
    assert.deepEqual([after.allocations.map((a) => [a.productId, Number(a.qty)]), after.status], [order.allocations.map((a) => [a.productId, Number(a.qty)]), order.status])
  })

  await t.test('a completion that succeeds takes the checkout off the list of those that need attention', async () => {
    const c = await paid({ products: [await item()] }, { needsAttentionAt: new Date(), lastErrorCode: 'completion_failed', completeAttempts: 5 })
    await completed(c.id)
    const checkout = await row(c.id)
    assert.deepEqual([checkout.lastErrorCode, checkout.needsAttentionAt], [null, null])
  })

  await t.test('what no retry can heal is flagged at once, and keeps its first instant', async (tt) => {
    const logged = tt.mock.method(console, 'error', () => {})
    const erasedCustomer = await db.customer.create({ data: { firstName: 'Gone', lastName: 'Person', email: email(), gdprAnonymisedAt: new Date() }, select: { id: true } })
    customers.push(erasedCustomer.id)
    const erased = await paid({ products: [await item()], input: { customer: { kind: 'customer', customerId: erasedCustomer.id } } })
    const unreadable = await paid({ products: [await item()] }, { frozenInput: { lines: 'gone' } })
    const rows = await written()
    for (const [c, code] of [[erased, 'customer_erased'], [unreadable, 'frozen_input_unreadable']] as const) {
      const first = new Date()
      for (const [attempt, now] of [[1, first], [2, new Date(first.getTime() + 5 * 60_000)]] as const) {
        assert.equal((await completeCheckout(c.id, now, { provider: null })).ok, false)
        const after = await row(c.id)
        assert.deepEqual([after.status, after.lastErrorCode, after.needsAttentionAt?.getTime(), after.completeAttempts], ['PAID', code, first.getTime(), attempt], code)
      }
    }
    assert.deepEqual(await written(), rows)
    const line = (id: string, code: string, kind: string) => `[cart] checkout ${id} was not completed: ${code} (${kind})`
    const [gone, garbled] = [line(erased.id, 'customer_erased', 'CustomerAnonymisedError'), line(unreadable.id, 'frozen_input_unreadable', 'UnreadableInput')]
    assert.deepEqual(linesOf(logged), [gone, gone, garbled, garbled])
  })

  await t.test('the backoff ends at 80 minutes', async (tt) => {
    const logged = tt.mock.method(console, 'error', () => {})
    const expected: string[] = []
    for (const [attempts, minutes] of [[2, 20], [3, 40], [4, 80], [9, 80]] as const) {
      const c = await paid({ products: [await item()] }, { completeAttempts: attempts, frozenInput: {} })
      const now = new Date()
      await completeCheckout(c.id, now, { provider: null })
      assert.equal((await row(c.id)).nextAttemptAt!.getTime() - now.getTime(), minutes * 60_000)
      expected.push(`[cart] checkout ${c.id} was not completed: frozen_input_unreadable (UnreadableInput)`)
    }
    assert.deepEqual(linesOf(logged), expected)
  })

  await t.test('the log names an error by its name, not by its class, which a build may shorten', async (tt) => {
    const logged = tt.mock.method(console, 'error', () => {})
    const c = await paid({ products: [await item()] })
    const unnamed = { ...provider(), get id(): string { throw Object.assign(new Error('of Quillfeather'), { name: 'ProviderBroke' }) } } as unknown as PaymentProvider
    assert.equal((await completeCheckout(c.id, new Date(), { provider: unnamed })).ok, false)
    assert.deepEqual(linesOf(logged), [`[cart] checkout ${c.id} was not completed: completion_failed (ProviderBroke)`])
  })

  await t.test('an input that changed between the read and the locks is not made into an order', async (tt) => {
    const logged = tt.mock.method(console, 'error', () => {})
    const expected: string[] = []
    const [one, other] = await Promise.all([1, 2].map(() => db.customer.create({ data: { firstName: 'Known', lastName: 'Person', email: email() }, select: { id: true } })))
    customers.push(one!.id, other!.id)
    for (const change of ['e-mail', 'customer'] as const) {
      const c = await paid({ products: [await item()], ...(change === 'customer' ? { input: { customer: { kind: 'customer' as const, customerId: one!.id } } } : {}) })
      const moved = change === 'e-mail' ? { ...c.input, contact: { ...c.input.contact, email: email() } } : { ...c.input, customer: { kind: 'customer', customerId: other!.id } }
      const rows = await written()
      let completing: ReturnType<typeof complete> | undefined
      await db.$transaction(async (holder) => {
        await holder.$queryRaw`SELECT "id" FROM "carts" WHERE "id" = ${c.cart.id} FOR UPDATE`
        completing = complete(c.id)
        for (let tries = 0; ; tries++) {
          const [waiting] = await db.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS "count" FROM pg_stat_activity WHERE "datname" = current_database() AND "wait_event_type" = 'Lock'`
          if (waiting!.count > 0) break
          assert.ok(tries < 200, 'the completion never waited for the basket')
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        await holder.cartCheckout.update({ where: { id: c.id }, data: { frozenInput: moved as never } })
      }, { timeout: 20_000 })
      assert.equal((await completing!).ok, false, change)
      assert.deepEqual([(await row(c.id)).status, (await row(c.id)).lastErrorCode], ['PAID', 'completion_failed'], change)
      assert.deepEqual(await written(), rows, change)
      expected.push(`[cart] checkout ${c.id} was not completed: completion_failed (Error)`)
    }
    assert.deepEqual(linesOf(logged), expected)
  })

  await t.test('not found, not paid, and a completed checkout whose order is gone', async () => {
    const c = await paid({ products: [await item()] })
    const code = async (id: string) => { const r = await complete(id); return r.ok ? 'ok' : r.code }
    assert.equal(await code('nothing'), 'not_found')
    assert.equal(await code('a\u0000b'), 'not_found')
    const rows = await written()
    for (const status of ['STARTED', 'PAYMENT_PENDING', 'FAILED', 'EXPIRED', 'CANCELLED'] as const) {
      await db.cartCheckout.update({ where: { id: c.id }, data: { status } })
      assert.equal(await code(c.id), 'not_paid', status)
    }
    await db.cartCheckout.update({ where: { id: c.id }, data: { status: 'COMPLETED' } })
    assert.equal(await code(c.id), 'order_gone')
    assert.deepEqual(await written(), rows)
    assert.equal((await row(c.id)).completeAttempts, 0)
  })

  for (const held of ['payment_mismatch', 'payment_reversed', 'duplicate_payment', 'input_gone', 'payment_unclear']) {
    await t.test(`a checkout held for staff as ${held} is never completed by itself, and nothing changes`, async () => {
      const c = await paid({ products: [await item()] }, { needsAttentionAt: new Date(), lastErrorCode: held })
      const [rows, checkout] = [await written(), await row(c.id)]
      const fake = provider()
      assert.deepEqual(await complete(c.id, fake), { ok: false, code: 'failed', message: 'This checkout is held for a check by staff.' })
      assert.deepEqual([await written(), await row(c.id), fake.calls()], [rows, checkout, 0])
    })
  }

  await t.test('a checkout with store credit is refused before anything is written, and flagged', async () => {
    const c = await paid({ products: [await item()] })
    await db.cartCheckout.update({ where: { id: c.id }, data: { frozenQuote: { ...c.quote, credit: { applied: [{ index: 0, amount: '1.00' }], total: '1.00' } } as never } })
    const rows = await written()
    assert.deepEqual(await complete(c.id), { ok: false, code: 'failed', message: 'This checkout is held for a check by staff.' })
    const after = await row(c.id)
    assert.deepEqual([after.status, after.lastErrorCode, after.needsAttentionAt !== null, after.completeAttempts], ['PAID', 'credit_not_supported', true, 0])
    assert.deepEqual(await written(), rows)
  })

  await t.test('a hold that expired and stock that has gone since: the order is made and waits for stock', async () => {
    const p = await item('10.00', 1)
    const c = await paid({ products: [p] })
    await db.cartStockHold.updateMany({ where: { checkoutId: c.id }, data: { expiresAt: new Date(Date.now() - 1000) } })
    await db.stockLevel.updateMany({ where: { productId: p.id }, data: { reservedQty: 1 } })
    await completed(c.id)
    const order = await orderOf(c.id)
    assert.deepEqual([order.allocations.length, order.status, (await row(c.id)).status, (await row(c.id)).holds.length], [0, 'PROCESSING', 'COMPLETED', 0])
    assert.ok((await db.activityLog.count({ where: { entityId: order.id, action: { in: ['backorder_recorded', 'allocation_failed'] } } })) > 0)
  })

  await t.test('the order allocates from storefront warehouses only', async () => {
    const p = await item('10.00', 0)
    const back = await warehouse({ syncToStore: false, isDefault: true })
    await stock(p.id, 50, 0, back)
    const c = await paid({ products: [p] })
    await completed(c.id)
    const order = await orderOf(c.id)
    assert.deepEqual([order.allocations.length, order.shipFromWarehouse?.syncToStore ?? true], [0, true])
    const stocked = await item('10.00', 5)
    await stock(stocked.id, 50, 0, back)
    const second = await paid({ products: [stocked] })
    await completed(second.id)
    assert.deepEqual((await orderOf(second.id)).allocations.map((a) => a.warehouseId === back), [false])
  })

  await t.test('the customer is found or made as the import does it, and a signed-in one is taken', async () => {
    const address = email()
    const first = await paid({ products: [await item()] }, { address })
    await completed(first.id)
    const made = (await orderOf(first.id)).customerId
    assert.ok(made)
    const again = await paid({ products: [await item()] }, { address: address.toUpperCase() })
    await completed(again.id)
    assert.equal((await orderOf(again.id)).customerId, made)
    const known = await db.customer.create({ data: { firstName: 'Known', lastName: 'Person', email: email() }, select: { id: true } })
    customers.push(known.id)
    const signedIn = await paid({ products: [await item()], input: { customer: { kind: 'customer', customerId: known.id } } })
    await completed(signedIn.id)
    assert.equal((await orderOf(signedIn.id)).customerId, known.id)
  })

  await t.test('an order of virtual goods only, with or without a fee line, is released once; one with goods to ship is not', async () => {
    const virtual = { ...(await item('10.00', 0, { type: 'NON_INVENTORY' })), virtual: true }
    const [services, goods, withFee] = [
      await paid({ products: [virtual], input: { shippingOptionId: null } }), await paid({ products: [await item()] }),
      await paid({ products: [virtual], input: { shippingOptionId: null } }),
    ]
    await completed(services.id)
    await completed(goods.id)
    await completed(withFee.id)
    const imported = await paid({ products: [virtual], input: { shippingOptionId: null } })
    await completed(imported.id)
    const ids = [(await orderOf(services.id)).id, (await orderOf(goods.id)).id, (await orderOf(withFee.id)).id, (await orderOf(imported.id)).id]
    // An IMPORTED order's fee line from before the shop's fee item id was stored: a fee kind, and no fee item id.
    await db.shoppingOrderLink.create({ data: { orderId: ids[3]!, connector: 'woocommerce', externalOrderId: ids[3]!, externalOrderNumber: ids[3]! } })
    await db.salesOrderLine.create({ data: { orderId: ids[3]!, sku: '', description: 'EU Customs Fee', wclcFeeKind: 'uhf', qty: 1, unitPriceForeign: 1, unitPriceBase: 1, totalForeign: 1, totalBase: 1, taxForeign: 0, taxBase: 0 } })
    // The fee line as the mapping writes one: no product and no shop fee item.
    await db.salesOrderLine.create({ data: { orderId: ids[2]!, sku: '', description: 'fee', wclcFeeKind: 'duty_fee', qty: 1, unitPriceForeign: 1, unitPriceBase: 1, totalForeign: 1, totalBase: 1, taxForeign: 0, taxBase: 0 } })
    // What the nightly batch and marking the order shipped leave behind.
    await db.salesOrder.updateMany({ where: { id: { in: ids } }, data: { status: 'SHIPPED', revenueDeferredDate: new Date(), inventoryAllocatedDate: new Date(), unearnedRevenueAmount: 10 } })
    const released = async () => {
      await db.$transaction((tx) => recordNoShipmentReleases(tx, 1000))
      return Promise.all(ids.map((orderId) => db.shipment.count({ where: { orderId, releaseOnly: true } })))
    }
    assert.deepEqual(await released(), [1, 0, 1, 1])
    assert.deepEqual(await released(), [1, 0, 1, 1])
    await db.shoppingOrderLink.deleteMany({ where: { orderId: ids[3]! } })
  })
})
