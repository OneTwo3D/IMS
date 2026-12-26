import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { PaymentProvider } from '@/lib/domain/cart/providers/payment'
import { couponFact } from '../helpers/cart-checkout-fixtures'
import { completionShop } from '../helpers/cart-completion-world'
import { rateCandidate, type QuoteSpec } from '../helpers/cart-order-fixtures'
import type { CompleteQuote } from '@/lib/domain/cart/quote/types'
import { fakePaymentProvider } from '../helpers/cart-payment-fixtures'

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
  const customers = world.customers
  t.after(world.cleanUp)

  const row = (id: string) => db.cartCheckout.findUniqueOrThrow({ where: { id }, include: { holds: true } })
  const orderOf = async (checkoutId: string) => db.salesOrder.findUniqueOrThrow({
    where: { id: (await row(checkoutId)).salesOrderId! },
    include: { lines: { orderBy: { id: 'asc' } }, payments: true, paidEvents: true, shoppingLinks: true, shipFromWarehouse: true, allocations: true },
  })
  const invoices = (orderId: string) => db.accountingSyncLog.findMany({ where: { referenceId: orderId, type: 'SALES_INVOICE' } })
  const provider = () => fakePaymentProvider() as PaymentProvider & ReturnType<typeof fakePaymentProvider>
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
      return { ok: true }
    }) as never
    const result = await completed(id, fake)
    assert.equal(result.replayed, false)
    const order = await orderOf(id)
    assert.equal(order.id, result.orderId)
    assert.equal(order.orderNumber, result.orderNumber)
    assert.deepEqual([order.status === 'ALLOCATED' || order.status === 'PROCESSING', order.totalForeign.toFixed(2), order.taxForeign.toFixed(2), order.shippingForeign.toFixed(2), order.paymentMethod], [true, '37.69', '6.28', '3.95', 'fake'])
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
      ['no answer', { ...provider(), capture: async () => { throw new Error('card of Quillfeather') } }, 'pending', null],
      ['refused', { ...provider(), capture: async () => ({ ok: false, code: 'declined' }) }, 'failed', 'capture_failed'],
    ] as const) {
      const c = await paid({ products: [p] })
      await completed(c.id, using as PaymentProvider | null)
      const [checkout, order] = [await row(c.id), await orderOf(c.id)]
      assert.deepEqual([checkout.status, checkout.captureState, checkout.lastErrorCode, checkout.needsAttentionAt !== null], ['COMPLETED', state, code, code !== null], name)
      assert.deepEqual([order.payments.length, order.paidAt !== null, order.unregisteredPaidAt !== null], [0, true, true], name)
    }
  })

  await t.test('a capture that is never answered is given up after the time limit', async () => {
    const c = await paid({ products: [await item()] })
    const result = await completeCheckout(c.id, new Date(), { provider: { ...provider(), capture: () => new Promise(() => {}) }, providerTimeoutMs: 20 })
    assert.ok(result.ok)
    assert.equal((await row(c.id)).captureState, 'pending')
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
    // The third entry rewrites the quoted lines: a rule that raises a price, which no rule of the fixtures does on its own.
    const cases: [string, QuoteSpec, Partial<CompleteQuote['lines'][number]>?][] = [
      ['domestic with a coupon', { products: [{ ...(await item('4.99')), quantity: 3 }, await item('12.49')], coupon: true }],
      ['3 x 4.99 with a price rule', { products: [{ ...(await item('4.99')), quantity: 3 }], priceRule: true, shippingNet: '0.00' }],
      ['a price rule and a coupon', { products: await three('4.99'), priceRule: true, coupon: true }],
      ['three lines with remainder pennies', { products: await three('4.99'), priceRule: true }],
      ['shown parts a penny under the total', { products: [await item('1.11'), await item('1.11'), await item('1.11')] }],
      ['a rule that raises the price', { products: [{ ...(await item('10.00')), price: '10.50', quantity: 2 }] }, { unitPrice: '10.00', ruleDiscount: '-1.00', rulePriceChange: '-1.00' }],
      ['free shipping', { products: [await item('20.00')], shippingNet: '0.00' }],
      ['only virtual goods', { products: [virtual], input: { shippingOptionId: null } }],
      ['foreign currency', { products: await three('4.99'), currency: 'EUR', fxRate: '1.17' }],
      ['fees', { products: [await item('20.00')], country: 'DE', currency: 'EUR', fxRate: '1.17', rates: [rateCandidate('DE', 0.2, { id: shop.made.rates[1]!, name: `${shop.RUN} de` })], facts: { euFeeConfig: {}, dutyConfig: DDU_DUTY } }],
      ['export without duties paid', { products: [await item('20.00')], ...EXPORT }],
    ]
    for (const [name, spec, altered] of cases) {
      await tt.test(name, async () => {
        const c = await paid(spec)
        if (altered) await db.cartCheckout.update({ where: { id: c.id }, data: { frozenQuote: { ...c.quote, lines: c.quote.lines.map((line) => ({ ...line, ...altered })) } as never } })
        await completed(c.id)
        const order = await orderOf(c.id)
        assert.equal(order.totalForeign.toFixed(2), c.quote.amountDue)
        assert.equal((await invoices(order.id)).length, 1)
        if (altered) assert.deepEqual(order.lines.map((l) => [l.unitPriceForeign.toFixed(2), l.discountAmount.toFixed(2)]), [['10.50', '0.00']])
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

  await t.test('a failure leaves the checkout PAID with the attempt counted and no error text, and nothing written', async () => {
    const c = await paid({ products: [await item()] })
    // A total the lines cannot add up to: the invoice refuses, and the order goes with it.
    await db.cartCheckout.update({ where: { id: c.id }, data: { frozenQuote: { ...c.quote, amountDue: '999.00' } as never } })
    const rows = await written()
    for (const attempt of [1, 2]) {
      const now = new Date()
      const fake = provider()
      const result = await completeCheckout(c.id, now, { provider: fake })
      assert.deepEqual(result, { ok: false, code: 'failed', message: 'The order could not be completed yet.' })
      const after = await row(c.id)
      assert.deepEqual([after.status, after.completeAttempts, after.lastErrorCode, after.needsAttentionAt, after.salesOrderId, after.holds.length, after.frozenInput !== null], ['PAID', attempt, 'invoice_not_queued', null, null, 1, true])
      assert.ok(after.nextAttemptAt! > now)
      assert.equal(fake.calls(), 0)
      assert.deepEqual(await written(), rows)
    }
    assert.equal((await db.cart.findUniqueOrThrow({ where: { id: c.cart.id } })).status, 'ACTIVE')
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
    assert.equal(await code(c.id), 'failed')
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
    assert.deepEqual([order.allocations.length, order.status, (await row(c.id)).status], [0, 'PROCESSING', 'COMPLETED'])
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
    const ids = [(await orderOf(services.id)).id, (await orderOf(goods.id)).id, (await orderOf(withFee.id)).id]
    // The fee line as the mapping writes one: no product and no shop fee item.
    await db.salesOrderLine.create({ data: { orderId: ids[2]!, sku: '', description: 'fee', wclcFeeKind: 'duty_fee', qty: 1, unitPriceForeign: 1, unitPriceBase: 1, totalForeign: 1, totalBase: 1, taxForeign: 0, taxBase: 0 } })
    // What the nightly batch and marking the order shipped leave behind.
    await db.salesOrder.updateMany({ where: { id: { in: ids } }, data: { status: 'SHIPPED', revenueDeferredDate: new Date(), inventoryAllocatedDate: new Date(), unearnedRevenueAmount: 10 } })
    const released = async () => {
      await db.$transaction((tx) => recordNoShipmentReleases(tx, 1000))
      return Promise.all(ids.map((orderId) => db.shipment.count({ where: { orderId, releaseOnly: true } })))
    }
    assert.deepEqual(await released(), [1, 0, 1])
    assert.deepEqual(await released(), [1, 0, 1])
  })
})
