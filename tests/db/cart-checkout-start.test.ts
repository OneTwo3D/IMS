import assert from 'node:assert/strict'
import test from 'node:test'

import type { StartResult } from '@/lib/domain/cart/checkout/start'
import { checkoutShop, couponFact, type DepsOptions } from '../helpers/cart-checkout-fixtures'
import { completionShop } from '../helpers/cart-completion-world'

/** STARTING A CHECKOUT (lib/domain/cart/checkout) against a real database. GATED on RUN_DB_RETENTION_TESTS (npm run test:db). */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-checkout-start.test.ts would have been skipped')
}

const MINUTE = 60_000
const TOTAL = '37.69' // two at 13.73 and 3.95 shipping, both with 20% VAT

function started(result: StartResult) {
  assert.ok(result.ok, JSON.stringify(result))
  return result
}
function refused(result: StartResult, code: string) {
  assert.ok(!result.ok, JSON.stringify(result))
  assert.equal(result.code, code, JSON.stringify(result))
  return result as Extract<StartResult, { ok: false; message: string }>
}

test('starting a checkout', { skip }, async (t) => {
  const shop = await checkoutShop()
  t.after(shop.cleanUp)
  const { db, service, deps, basket, checkouts, rowCounts, product, kit, stock, warehouse } = shop
  const { startCheckout } = await import('@/lib/domain/cart/checkout/start')
  const { availableForBaskets, endCheckout, lockHeldProducts } = await import('@/lib/domain/cart/checkout/holds')
  const { checkoutSupport, frozenInputOf, readFrozenInput } = await import('@/lib/domain/cart/checkout/support')
  const { quoteHash } = await import('@/lib/domain/cart/quote/quote-hash')
  const { testBalanceLedger } = await import('@/lib/domain/cart/providers/balance-ledger')

  type Basket = Awaited<ReturnType<typeof basket>>
  const start = (b: Basket, total = TOTAL, options: DepsOptions = {}, more: { now?: Date; clock?: () => Date; currency?: string; ledger?: ReturnType<typeof testBalanceLedger>; cartId?: string; owner?: Basket['owner'] } = {}) =>
    startCheckout({ cartId: more.cartId ?? b.id, owner: more.owner ?? b.owner, expectedTotal: total, expectedCurrency: more.currency ?? 'GBP', deps: deps(options), now: more.now ?? new Date(), clock: more.clock ?? (more.now && (() => more.now!)), ledger: more.ledger })

  const stocked = async (name: string, quantity: number, data: object = {}) => {
    const id = await product(name, { salesPriceBase: '13.73', ...data })
    await stock(id, quantity)
    return id
  }
  const two = async (name: string, quantity = 50, data: object = {}) => {
    const id = await stocked(name, quantity, data)
    return { productId: id, cart: await basket([{ productId: id, quantity: 2 }]) }
  }
  const available = async (productId: string, now = new Date()) => (await db.$transaction((tx) => availableForBaskets(tx, [productId], now))).get(productId)!.toFixed()

  await t.test('a complete quote whose amount due equals the caller\'s is frozen', async () => {
    const { productId, cart } = await two('frozen')
    const now = new Date()
    const result = started(await start(cart, TOTAL, {}, { now }))
    assert.equal(result.resumed, false)
    assert.deepEqual(result.checkout, { id: result.checkout.id, status: 'STARTED', cartId: cart.id, cartVersion: cart.view.version, amountDue: TOTAL, currency: 'GBP', holdExpiresAt: new Date(now.getTime() + 15 * MINUTE).toISOString() })
    const [row, ...others] = await checkouts(cart.id)
    assert.equal(others.length, 0)
    assert.equal(row!.id, result.checkout.id)
    assert.deepEqual([row!.status, row!.cartVersion, row!.amountDue.toFixed(2), row!.currency, row!.holdExpiresAt.getTime(), row!.salesOrderId, row!.paymentProvider], [
      'STARTED', cart.view.version, TOTAL, 'GBP', now.getTime() + 15 * MINUTE, null, null,
    ])
    assert.deepEqual(row!.frozenQuote, JSON.parse(JSON.stringify(result.quote)))
    assert.equal(row!.quoteHash, quoteHash(result.quote))
    assert.equal(result.quote.amountDue, TOTAL)
    assert.deepEqual(row!.holds.map((hold) => [hold.productId, hold.quantity.toFixed(), hold.expiresAt.getTime()]), [[productId, '2', now.getTime() + 15 * MINUTE]])
    // What is frozen reads back as it was priced.
    assert.deepStrictEqual(readFrozenInput(row!.frozenInput), frozenInputOf(cart.view, now))
  })

  await t.test('the frozen input survives the round trip through the column, and anything else is not one', async () => {
    const { cart } = await two('roundtrip')
    const view = { ...cart.view, customerId: 'c1', owner: 'customer' as const, billTo: { country: 'GB', line1: 'x', state: null }, codes: ['A'], vatNumber: 'GB1', eori: null }
    const input = frozenInputOf(view, new Date('2026-12-25T10:00:00.000Z'))
    assert.deepStrictEqual(readFrozenInput(JSON.parse(JSON.stringify(input))), input)
    assert.equal(input.pricedAt, '2026-12-25T10:00:00.000Z')
    assert.deepStrictEqual(readFrozenInput({ ...input, locale: 'de' }), { ...input, locale: 'de' })
    for (const bad of [null, 5, [], {}, { ...input, lines: [{ productId: 1, quantity: 1 }] }, { ...input, contact: null }, { ...input, pricedAt: 'soon' }, { ...input, customer: { kind: 'x' } }, { ...input, shipTo: { houseName: 'x' } }, { ...input, locale: 'xx' }]) {
      assert.equal(readFrozenInput(bad as never), null, JSON.stringify(bad))
    }
  })

  await t.test('a different total returns the new quote and stops', async () => {
    const { cart } = await two('other-total')
    const before = await rowCounts()
    for (const total of ['37.68', '', 'abc', '-37.69']) {
      const result = await start(cart, total)
      assert.ok(!result.ok && result.code === 'total_changed', JSON.stringify(result))
      assert.equal(result.quote.status, 'complete')
    }
    assert.deepEqual(await rowCounts(), before)
    // Compared as money: a longer spelling of the same amount is the same.
    started(await start(cart, '37.690'))
  })

  await t.test('with credit the amount due is compared', async () => {
    const id = await stocked('credit', 50)
    const cart = await basket([{ productId: id, quantity: 2 }], { codes: ['GIFT'] })
    const options: DepsOptions = { coupons: [couponFact(0, 'store_credit', '30.00')], balances: [{ index: 0, balance: '30.00', currency: 'GBP' }] }
    const ledger = testBalanceLedger({ IMS_INSTANCE_ROLE: 'development' })
    const full = await start(cart, TOTAL, options, { ledger })
    assert.ok(!full.ok && full.code === 'total_changed', JSON.stringify(full))
    const result = started(await start(cart, '7.69', options, { ledger }))
    assert.deepEqual([result.checkout.amountDue, result.quote.totals.grandTotal, result.quote.credit.total], ['7.69', TOTAL, '30.00'])
    assert.equal((await checkouts(cart.id))[0]!.amountDue.toFixed(2), '7.69')
  })

  await t.test('a quote with credit applied is refused without a ledger', async () => {
    const id = await stocked('credit-no-ledger', 50)
    const cart = await basket([{ productId: id, quantity: 2 }], { codes: ['GIFT'] })
    const before = await rowCounts()
    const result = refused(await start(cart, '7.69', { coupons: [couponFact(0, 'store_credit', '30.00')], balances: [{ index: 0, balance: '30.00', currency: 'GBP' }] }), 'store_credit_not_supported')
    assert.deepEqual(result.details, { creditTotal: '30.00' })
    assert.deepEqual(await rowCounts(), before)
  })

  await t.test('a different currency is total_changed', async () => {
    const { cart } = await two('other-currency')
    const before = await rowCounts()
    const result = await start(cart, TOTAL, {}, { currency: 'EUR' })
    assert.ok(!result.ok && result.code === 'total_changed', JSON.stringify(result))
    assert.deepEqual(await rowCounts(), before)
  })

  await t.test('an incomplete quote cannot be checked out', async () => {
    const { cart } = await two('incomplete')
    const before = await rowCounts()
    const result = await start(cart, TOTAL, { shippingNet: false })
    assert.ok(!result.ok && result.code === 'incomplete', JSON.stringify(result))
    assert.ok(result.quote.status === 'incomplete' && result.quote.reasons.includes('shipping_unavailable'), JSON.stringify(result.quote))
    assert.deepEqual(await rowCounts(), before)
  })

  const free = (minAmount: string | null, requires: 'either' | 'min_amount' | 'coupon'): DepsOptions['overrides'] => ({
    freeShipping: { ok: true, methods: [{ id: 'free_shipping:127', labels: { en: 'Free', de: 'Frei', fr: 'Gratuit', es: 'Gratis' }, courierKey: null, countries: ['GB'], requires, minAmount, ignoreDiscounts: false }] },
  })

  await t.test('a basket with the free-shipping option chosen starts, also while the provider fails', async () => {
    const id = await stocked('free', 50)
    const cart = await basket([{ productId: id, quantity: 2 }], { shippingOptionId: 'free_shipping:127' })
    const result = started(await start(cart, '32.95', { shippingNet: false, overrides: free('20', 'min_amount') }))
    assert.deepEqual([result.quote.shipping?.net, result.quote.totals.shippingNet, result.quote.amountDue], ['0.00', '0.00', '32.95'])
    assert.deepEqual((await checkouts(cart.id))[0]!.frozenQuote, JSON.parse(JSON.stringify(result.quote)))
  })

  await t.test('a basket that no longer qualifies for its free option is not started', async () => {
    const id = await stocked('unfree', 50)
    const cart = await basket([{ productId: id, quantity: 2 }], { shippingOptionId: 'free_shipping:127' })
    const before = await rowCounts()
    // The goods are below the threshold, and then: the coupon that granted it is gone.
    for (const overrides of [free('500', 'min_amount'), free(null, 'coupon')]) {
      const result = await start(cart, '32.95', { overrides })
      assert.ok(!result.ok && result.code === 'incomplete', JSON.stringify(result))
      assert.ok(result.quote.status === 'incomplete' && result.quote.reasons.includes('shipping_option_unknown'), JSON.stringify(result.quote))
    }
    assert.deepEqual(await rowCounts(), before)
  })

  /** The total of a quote of the basket, as the caller would have been shown it. */
  const totalOf = async (cart: Basket, options: DepsOptions) => {
    const quoted = await service.quoteCart(cart.id, cart.owner, deps(options), new Date())
    assert.ok(quoted.ok && quoted.value.quote.status === 'complete', JSON.stringify(quoted))
    return quoted.value.quote
  }

  await t.test('a foreign-currency basket with no exchange rate is not started, and the support check is a second guard', async () => {
    const { cart } = await two('no-rate')
    // Without a rate the engine prices no line, so a start answers incomplete before the support check is reached.
    const foreign = await two('no-rate-eur')
    await db.cart.update({ where: { id: foreign.cart.id }, data: { currency: 'EUR' } })
    const before = await rowCounts()
    const result = await start(foreign.cart, TOTAL, { overrides: { fx: { ok: false } } }, { currency: 'EUR' })
    assert.ok(!result.ok && result.code === 'incomplete', JSON.stringify(result))
    assert.ok(result.quote.status === 'incomplete' && result.quote.reasons.includes('no_exchange_rate'), JSON.stringify(result.quote))
    assert.deepEqual(await rowCounts(), before)
    const quoted = await totalOf(cart, {})
    assert.deepEqual(checkoutSupport(quoted, cart.view), { ok: true })
    const answer = checkoutSupport({ ...quoted, currency: 'EUR', fxRateToBase: null }, cart.view)
    assert.ok(!answer.ok)
    assert.deepEqual([answer.code, answer.details], ['no_exchange_rate', { currency: 'EUR' }])
  })

  await t.test('no contact email or no ship-to name is contact_missing', async () => {
    const id = await stocked('contact', 50)
    for (const [contact, missing] of [
      [{ name: null, email: 'ada@example.test', phone: '1' }, ['contact.name']],
      [{ name: 'Ada', email: null, phone: '1' }, ['contact.email']],
      [{ name: null, email: null, phone: null }, ['contact.name', 'contact.email']],
    ] as const) {
      const cart = await basket([{ productId: id, quantity: 2 }], { contact: { ...contact } })
      const before = await rowCounts()
      assert.deepEqual(refused(await start(cart), 'contact_missing').details, { missing: [...missing] })
      assert.deepEqual(await rowCounts(), before)
    }
  })

  await t.test('goods that are shipped need a street, a city and a postcode, save where a country has none', async () => {
    const id = await stocked('address', 50)
    const full = { country: 'GB', line1: '1 Test Street', city: 'Cambridge', postcode: 'CB1 1AA' }
    for (const [name, patch, missing] of [
      ['a country and a postcode', { shipTo: { country: 'GB', postcode: 'CB1 1AA' } }, ['shipTo.line1', 'shipTo.city']],
      ['blank parts', { shipTo: { ...full, line1: '  ', city: '', postcode: ' ' } }, ['shipTo.line1', 'shipTo.city', 'shipTo.postcode']],
      ['a billing address of its own', { shipTo: full, billTo: { country: 'GB', line1: '2 Test Street' } }, ['billTo.city', 'billTo.postcode']],
    ] as const) {
      const cart = await basket([{ productId: id, quantity: 2 }], { ...patch })
      const before = await rowCounts()
      assert.deepEqual(refused(await start(cart), 'address_incomplete').details, { missing: [...missing] }, name)
      assert.deepEqual(await rowCounts(), before, name)
    }
    const quoted = await totalOf(await basket([{ productId: id, quantity: 2 }]), {})
    const { view } = await basket([{ productId: id, quantity: 2 }])
    const judged = (country: string, part: object, virtual = false) => {
      const answer = checkoutSupport({ ...quoted, lines: quoted.lines.map((line) => ({ ...line, virtual })) }, { ...view, shipTo: { country, line1: '1 Test Street', ...part } })
      return answer.ok ? [] : [answer.code, answer.details]
    }
    // No postcode is asked for where there is none, and no city in Singapore.
    for (const country of 'AE AO BD BH BO BS BW BZ CL CO CW GH GT HK JM KN MZ NG NP QA SR UG ST VN WS ZW'.split(' ')) assert.deepEqual(judged(country, { city: 'Town' }), [], country)
    assert.deepEqual(judged('SG', { postcode: '049315' }), [])
    assert.deepEqual(judged('SG', {}), ['address_incomplete', { missing: ['shipTo.postcode'] }])
    assert.deepEqual(judged('AE', {}), ['address_incomplete', { missing: ['shipTo.city'] }])
    // Nothing is shipped: no address part is asked for.
    assert.deepEqual(judged('GB', {}, true), [])
    // A basket of virtual goods really is started on a country alone.
    const download = await stocked('address-virtual', 0)
    const cart = await basket([{ productId: download, quantity: 2 }], { shipTo: { country: 'GB' }, shippingOptionId: null })
    const options = { virtual: [download] }
    const started = await start(cart, (await totalOf(cart, options)).amountDue, options)
    assert.ok(started.ok, JSON.stringify(started))
    // The contact is asked for first.
    const nameless = checkoutSupport(quoted, { ...view, contact: { name: null, email: null, phone: null }, shipTo: { country: 'GB' } })
    assert.ok(!nameless.ok && nameless.code === 'contact_missing')
  })

  await t.test('a sold-out product with oversellAllowed true and no mark is out_of_stock', async () => {
    const id = await stocked('short', 1, { oversellAllowed: true })
    const cart = await basket([{ productId: id, quantity: 2 }])
    const before = await rowCounts()
    const result = refused(await start(cart), 'out_of_stock')
    assert.deepEqual(result.shortages, [{ productId: id, available: '1', lineIndexes: [0] }])
    assert.deepEqual(await rowCounts(), before)
  })

  await t.test('with the mark it starts and gets a hold row', async () => {
    const id = await stocked('preorder', 0, { webshopPreorder: true, oversellAllowed: false })
    const cart = await basket([{ productId: id, quantity: 2 }])
    started(await start(cart))
    assert.deepEqual((await checkouts(cart.id))[0]!.holds.map((hold) => [hold.productId, hold.quantity.toFixed()]), [[id, '2']])
    assert.equal(await available(id), '0', 'never below nothing')
  })

  await t.test('a marked product with stock is unchanged', async () => {
    const { productId, cart } = await two('preorder-stocked', 5, { webshopPreorder: true })
    started(await start(cart))
    assert.deepEqual((await checkouts(cart.id))[0]!.holds.map((hold) => [hold.productId, hold.quantity.toFixed()]), [[productId, '2']])
    assert.equal(await available(productId), '3')
  })

  await t.test('the mark is read in the transaction of the start, not from what was priced', async () => {
    const id = await stocked('unmarked-meanwhile', 0, { webshopPreorder: true })
    const cart = await basket([{ productId: id, quantity: 2 }])
    const whilePricing = async () => { await db.product.update({ where: { id }, data: { webshopPreorder: false } }) }
    assert.deepEqual(refused(await start(cart, TOTAL, { whilePricing }), 'out_of_stock').shortages, [{ productId: id, available: '0', lineIndexes: [0] }])
  })

  await t.test('another basket\'s live hold reduces what this one sees; an expired hold does not', async () => {
    const id = await stocked('held', 3)
    const first = await basket([{ productId: id, quantity: 2 }])
    const second = await basket([{ productId: id, quantity: 2 }])
    const now = new Date()
    started(await start(first, TOTAL, {}, { now }))
    assert.equal(await available(id, now), '1')
    assert.deepEqual(refused(await start(second, TOTAL, {}, { now }), 'out_of_stock').shortages, [{ productId: id, available: '1', lineIndexes: [0] }])
    const later = new Date(now.getTime() + 15 * MINUTE)
    assert.equal(await available(id, later), '3', 'a hold ends at its instant')
    started(await start(second, TOTAL, {}, { now: later }))
  })

  await t.test('holds do not touch stock_levels.reservedQty', async () => {
    const id = await stocked('reserved', 5)
    await stock(id, 5, 1)
    const cart = await basket([{ productId: id, quantity: 2 }])
    const levels = () => db.stockLevel.findMany({ where: { productId: id } })
    const before = await levels()
    started(await start(cart))
    assert.deepEqual(await levels(), before)
    assert.equal(await available(id), '2')
  })

  await t.test('a warehouse with more reserved than present does not reduce another', async () => {
    // The database refuses such a row (stock_levels_reserved_qty_lte_quantity), so the rows are handed in: the floor does not rest on the constraint.
    const rows = [{ productId: 'p', quantity: '1', reservedQty: '4' }, { productId: 'p', quantity: '3', reservedQty: '0' }]
    const tx = { setting: db.setting, stockLevel: { findMany: async () => rows }, cartStockHold: { findMany: async () => [] } }
    assert.equal((await availableForBaskets(tx as never, ['p'], new Date())).get('p')!.toFixed(), '3')
  })

  await t.test('only the shop\'s warehouses count', async () => {
    const id = await product('two-warehouses', { salesPriceBase: '13.73' })
    await stock(id, 1, 1, await warehouse())
    await stock(id, 3, 0, await warehouse())
    await stock(id, 50, 0, await warehouse({ syncToStore: false }))
    await stock(id, 50, 0, await warehouse({ availableForSale: false }))
    await stock(id, 50, 0, await warehouse({ active: false }))
    assert.equal(await available(id), '3')
    await db.setting.create({ data: { key: 'return_condition_check_enabled', value: 'true' } })
    try {
      await stock(id, 50, 0, await warehouse({ type: 'QUARANTINE' }))
      assert.equal(await available(id), '3', 'quarantine stock is not sellable with the switch on')
    } finally {
      await db.setting.delete({ where: { key: 'return_condition_check_enabled' } })
    }
  })

  await t.test('a kit holds its components, added to the component bought alone', async () => {
    const part = await stocked('part', 5)
    const set = await kit('set', [[part, '2']], { salesPriceBase: '13.73' })
    const cart = await basket([{ productId: set, quantity: 1 }, { productId: part, quantity: 1 }])
    started(await start(cart))
    assert.deepEqual((await checkouts(cart.id))[0]!.holds.map((hold) => [hold.productId, hold.quantity.toFixed()]), [[part, '3']])
    // Five in stock and three held: a second such basket is short, on both lines that need the part.
    const other = await basket([{ productId: set, quantity: 1 }, { productId: part, quantity: 1 }])
    // The kit is named too: what is held and the loose line leave one part of the two that a kit takes.
    assert.deepEqual(refused(await start(other), 'out_of_stock').shortages, [{ productId: part, available: '2', lineIndexes: [0, 1] }, { productId: set, available: '0', lineIndexes: [0] }])
  })

  await t.test('a marked kit with a short component starts; the same component bought by itself without the mark in the same basket refuses', async () => {
    const part = await stocked('short-part', 1)
    const set = await kit('preorder-set', [[part, '2']], { salesPriceBase: '13.73', webshopPreorder: true })
    const alone = await basket([{ productId: set, quantity: 2 }])
    started(await start(alone))
    assert.deepEqual((await checkouts(alone.id))[0]!.holds.map((hold) => [hold.productId, hold.quantity.toFixed()]), [[part, '4']])
    await db.cartStockHold.deleteMany({ where: { productId: part } })
    const both = await basket([{ productId: set, quantity: 1 }, { productId: part, quantity: 1 }])
    // Only the line without the mark is named.
    assert.deepEqual(refused(await start(both), 'out_of_stock').shortages, [{ productId: part, available: '1', lineIndexes: [1] }])
  })

  await t.test('a kit takes no mark from its components: every line needs its own', async () => {
    const part = await stocked('marked-part', 0, { webshopPreorder: true })
    const set = await kit('unmarked-set', [[part, '1']], { salesPriceBase: '13.73' })
    const cart = await basket([{ productId: set, quantity: 2 }])
    assert.deepEqual(refused(await start(cart), 'out_of_stock').shortages, [{ productId: part, available: '0', lineIndexes: [0] }, { productId: set, available: '0', lineIndexes: [0] }])
  })

  await t.test('a variant takes no mark from its parent', async () => {
    const parent = await product('marked-parent', { type: 'VARIABLE', webshopPreorder: true })
    const variant = await stocked('unmarked-variant', 0, { type: 'VARIANT', parentId: parent })
    const cart = await basket([{ productId: variant, quantity: 2 }])
    assert.deepEqual(refused(await start(cart), 'out_of_stock').shortages, [{ productId: variant, available: '0', lineIndexes: [0] }])
  })

  // The kit's own figure is the one every IMS screen and the shop stock push show (lib/products/bundle-availability.ts).
  await t.test('a kit is sold no further than the figure the IMS shows for it: parts of two warehouses make none, and an archived part none', async () => {
    const { loadBundleAvailability } = await import('@/lib/products/bundle-availability')
    const figure = async (id: string) => String((await loadBundleAvailability(db, [id])).get(id)!.available)
    const here = await product('split-here', { salesPriceBase: '1.00' })
    const there = await product('split-there', { salesPriceBase: '1.00' })
    await stock(here, 5, 0, await warehouse())
    await stock(there, 5, 0, await warehouse())
    const split = await kit('split-set', [[here, '1'], [there, '1']], { salesPriceBase: '13.73' })
    assert.equal(await figure(split), '0')
    const cart = await basket([{ productId: split, quantity: 2 }])
    assert.deepEqual(refused(await start(cart), 'out_of_stock').shortages, [{ productId: split, available: '0', lineIndexes: [0] }])
    assert.equal((await checkouts(cart.id)).length, 0)

    const retired = await stocked('retired-part', 9, { lifecycleStatus: 'ARCHIVED' })
    const old = await kit('retired-set', [[retired, '1']], { salesPriceBase: '13.73' })
    assert.equal(await figure(old), '0')
    assert.deepEqual(refused(await start(await basket([{ productId: old, quantity: 2 }])), 'out_of_stock').shortages, [{ productId: old, available: '0', lineIndexes: [0] }])

    // The pre-order mark lets a kit start short, as it does for any product.
    await db.product.update({ where: { id: split }, data: { webshopPreorder: true } })
    started(await start(cart))
  })

  await t.test('an archived kit inside a kit, or an archived part inside that one, leaves the outer kit no figure, here as on the IMS screens', async () => {
    const { loadBundleAvailability } = await import('@/lib/products/bundle-availability')
    for (const archive of ['kit', 'part'] as const) {
      const part = await stocked(`deep-${archive}-part`, 9)
      const inner = await kit(`deep-${archive}-inner`, [[part, '1']])
      const outer = await kit(`deep-${archive}-outer`, [[inner, '1']], { salesPriceBase: '13.73' })
      await db.product.update({ where: { id: archive === 'kit' ? inner : part }, data: { lifecycleStatus: 'ARCHIVED' } })
      assert.equal(String((await loadBundleAvailability(db, [outer])).get(outer)!.available), '0')
      const cart = await basket([{ productId: outer, quantity: 2 }])
      assert.deepEqual(refused(await start(cart), 'out_of_stock').shortages, [{ productId: outer, available: '0', lineIndexes: [0] }], archive)
      assert.equal((await checkouts(cart.id)).length, 0)
    }
  })

  /** A part with stock `n` in each warehouse named, and nowhere else. */
  const spread = async (name: string, at: [string, number][]) => {
    const id = await product(name, { salesPriceBase: '10.00' })
    for (const [warehouseId, quantity] of at) await stock(id, quantity, 0, warehouseId)
    return id
  }
  const set = (name: string, parts: string[], data: object = {}) => kit(name, parts.map((part) => [part, '1']), { salesPriceBase: '10.00', ...data })
  /** Every product here costs 10.00 net: 12.00 a unit with VAT, and 4.74 shipping. */
  const unitTotal = (units: number) => (units * 12 + 4.74).toFixed(2)
  const shortagesOf = async (lines: { productId: string; quantity: number }[]) => {
    const cart = await basket(lines)
    const result = refused(await start(cart, unitTotal(lines.reduce((sum, line) => sum + line.quantity, 0))), 'out_of_stock')
    assert.equal((await checkouts(cart.id)).length, 0)
    return [...result.shortages!].sort((a, b) => a.productId.localeCompare(b.productId))
  }
  const sorted = (rows: { productId: string; available: string; lineIndexes: number[] }[]) => [...rows].sort((a, b) => a.productId.localeCompare(b.productId))

  await t.test('the lines of one kit are added up, and so is a part a recipe uses twice', async () => {
    const w = await warehouse()
    const x = await spread('lines-x', [[w, 1]])
    const y = await spread('lines-y', [[w, 1]])
    const xy = await set('lines-set', [x, y])
    const two = await shortagesOf([{ productId: xy, quantity: 1 }, { productId: xy, quantity: 1 }])
    assert.equal(two.find((row) => row.productId === xy)!.available, '1')

    // Three of the part: the kit holds one itself and one through the kit inside it, so one kit and no second.
    const part = await spread('twice-part', [[w, 3]])
    const inner = await set('twice-inner', [part])
    const outer = await set('twice-outer', [part, inner])
    assert.deepEqual(await shortagesOf([{ productId: outer, quantity: 2 }]), sorted([{ productId: part, available: '3', lineIndexes: [0] }, { productId: outer, available: '1', lineIndexes: [0] }]))
  })

  await t.test('every shortage of a basket is named at once, the part\'s and the kit\'s', async () => {
    const [w, v] = [await warehouse(), await warehouse()]
    const x = await spread('all-x', [[w, 4]])
    const y = await spread('all-y', [[w, 1], [v, 3]])
    const xy = await set('all-set', [x, y])
    assert.deepEqual(await shortagesOf([{ productId: xy, quantity: 5 }]), sorted([
      { productId: x, available: '4', lineIndexes: [0] }, { productId: y, available: '4', lineIndexes: [0] }, { productId: xy, available: '1', lineIndexes: [0] },
    ]))
  })

  await t.test('a part on a line of its own and another kit of the same basket lower the figure of a kit', async () => {
    const [w, v] = [await warehouse(), await warehouse()]
    const a = await spread('share-a', [[w, 1], [v, 1]])
    const b = await spread('share-b', [[w, 1]])
    const c = await spread('share-c', [[w, 1]])
    const ab = await set('share-ab', [a, b])
    const ac = await set('share-ac', [a, c])
    // Each alone can be built, and only one of the two: the one part B and C lie with serves one of them.
    assert.deepEqual(await shortagesOf([{ productId: ab, quantity: 1 }, { productId: ac, quantity: 1 }]), sorted([
      { productId: ab, available: '0', lineIndexes: [0] }, { productId: ac, available: '0', lineIndexes: [1] },
    ]))

    const one = await warehouse()
    const p = await spread('own-part', [[one, 2]])
    const q = await spread('own-other', [[one, 2]])
    const pq = await set('own-set', [p, q])
    assert.deepEqual(await shortagesOf([{ productId: pq, quantity: 2 }, { productId: p, quantity: 1 }]), sorted([
      { productId: p, available: '2', lineIndexes: [0, 1] }, { productId: pq, available: '1', lineIndexes: [0] },
    ]))
  })

  /** One kit fits: its two parts lie together in one warehouse only, and each lies once more on its own. */
  const oneKit = async (name: string) => {
    const [w, v, u] = [await warehouse(), await warehouse(), await warehouse()]
    const a = await spread(`${name}-a`, [[w, 1], [v, 1]])
    const b = await spread(`${name}-b`, [[w, 1], [u, 1]])
    return { a, b, ab: await set(`${name}-set`, [a, b]) }
  }

  await t.test('what another basket holds lowers the figure of a kit', async () => {
    const { ab } = await oneKit('held')
    const [first, second] = [await basket([{ productId: ab, quantity: 1 }]), await basket([{ productId: ab, quantity: 1 }])]
    started(await start(first, unitTotal(1)))
    assert.deepEqual(refused(await start(second, unitTotal(1)), 'out_of_stock').shortages, [{ productId: ab, available: '0', lineIndexes: [0] }])
  })

  await t.test('of two baskets that ask for the one kit at once, one gets it', async () => {
    const { ab } = await oneKit('race')
    const carts = [await basket([{ productId: ab, quantity: 1 }]), await basket([{ productId: ab, quantity: 1 }])]
    const results = await Promise.all(carts.map((cart) => start(cart, unitTotal(1))))
    assert.deepEqual(results.map((result) => (result.ok ? 'ok' : result.code)).sort(), ['ok', 'out_of_stock'], JSON.stringify(results))
  })

  await t.test('only the warehouses that serve the shop make a kit', async () => {
    const [w, v] = [await warehouse(), await warehouse()]
    const away = await warehouse({ syncToStore: false })
    const a = await spread('shop-a', [[w, 1], [away, 1]])
    const b = await spread('shop-b', [[v, 1], [away, 1]])
    const ab = await set('shop-set', [a, b])
    // The IMS's own screens keep their figure.
    const { loadBundleAvailability } = await import('@/lib/products/bundle-availability')
    assert.equal((await loadBundleAvailability(db, [ab])).get(ab)!.available, 1)
    assert.deepEqual(await shortagesOf([{ productId: ab, quantity: 1 }]), [{ productId: ab, available: '0', lineIndexes: [0] }])
  })

  /** A kit of A and C whose parts lie in two warehouses: `[A, C]` of each. */
  const spreadKit = async (name: string, first: [number, number], second: [number, number]) => {
    const [w, v] = [await warehouse(), await warehouse()]
    const a = await spread(`${name}-a`, [[w, first[0]], [v, second[0]]])
    const c = await spread(`${name}-c`, [[w, first[1]], [v, second[1]]])
    return { a, ac: await set(`${name}-set`, [a, c]) }
  }

  // KNOWN LIMITS (docs/cart-engine.md, "Stock."): with parts spread over warehouses the figure is an estimate. These state what it is today.
  await t.test('known limit: with parts spread over two warehouses one kit too many can get into checkout', async () => {
    const { ac } = await spreadKit('limit-over', [1, 2], [2, 1]) // two kits can be built
    started(await start(await basket([{ productId: ac, quantity: 2 }]), unitTotal(2)))
    started(await start(await basket([{ productId: ac, quantity: 1 }]), unitTotal(1)))
  })

  await t.test('known limit: with parts spread over two warehouses a kit that could be built can be refused', async () => {
    const { a, ac } = await spreadKit('limit-under', [2, 0], [2, 2]) // two kits can be built, also beside two loose A
    started(await start(await basket([{ productId: a, quantity: 2 }]), unitTotal(2)))
    assert.deepEqual(await shortagesOf([{ productId: ac, quantity: 1 }]), [{ productId: ac, available: '0', lineIndexes: [0] }])
  })

  // The IMS refuses to save such a kit and allocation cannot fill it: money would be taken for an order that never ships.
  await t.test('a kit made only of parts without stock keeping is refused, and named once', async () => {
    const service_ = await product('kit-service', { type: 'NON_INVENTORY', salesPriceBase: '10.00' })
    const only = await set('service-set', [service_])
    assert.deepEqual(await shortagesOf([{ productId: only, quantity: 1 }]), [{ productId: only, available: '0', lineIndexes: [0] }])
  })

  await t.test('a product without stock keeping gets no hold and never blocks', async () => {
    const service_ = await product('service', { type: 'NON_INVENTORY', salesPriceBase: '13.73' })
    const cart = await basket([{ productId: service_, quantity: 2 }])
    started(await start(cart))
    assert.deepEqual((await checkouts(cart.id))[0]!.holds, [])
  })

  await t.test('a basket of virtual goods only is checked out without shipping and without holds', async () => {
    const id = await product('download', { salesPriceBase: '13.73' })
    const cart = await basket([{ productId: id, quantity: 2 }], { shippingOptionId: null })
    const result = started(await start(cart, '32.95', { virtual: [id] }))
    assert.deepEqual([result.quote.shipping, result.quote.totals.shippingNet], [null, '0.00'])
    assert.deepEqual((await checkouts(cart.id))[0]!.holds, [])
  })

  await t.test('start twice with the same total returns the same checkout with resumed true and one set of holds', async () => {
    const { cart } = await two('twice')
    const now = new Date()
    const first = started(await start(cart, TOTAL, {}, { now }))
    // Nothing is priced again: a provider that now fails is not asked, and the hold is not extended.
    let asked = 0
    const again = started(await start(cart, '37.690', { shippingNet: false, whilePricing: async () => { asked += 1 } }, { now: new Date(now.getTime() + MINUTE) }))
    assert.equal(asked, 0)
    assert.deepEqual(again, { ...first, resumed: true, quote: JSON.parse(JSON.stringify(first.quote)) })
    const rows = await checkouts(cart.id)
    assert.deepEqual([rows.length, rows[0]!.holds.length], [1, 1])
  })

  await t.test('a new total ends the started checkout and starts another', async () => {
    const { cart, productId } = await two('reprice')
    const first = started(await start(cart))
    await db.product.update({ where: { id: productId }, data: { salesPriceBase: '20.00' } })
    const second = started(await start(cart, '52.74'))
    const rows = await checkouts(cart.id)
    assert.deepEqual(rows.map((row) => [row.id, row.status, row.holds.length, row.frozenInput !== null]), [
      [first.checkout.id, 'CANCELLED', 0, false], [second.checkout.id, 'STARTED', 1, true],
    ])
  })

  await t.test('a start after the hold passed expires the old checkout and starts a new one', async () => {
    const { cart } = await two('passed', 2)
    const now = new Date()
    const first = started(await start(cart, TOTAL, {}, { now }))
    const second = started(await start(cart, TOTAL, {}, { now: new Date(now.getTime() + 15 * MINUTE) }))
    assert.equal(second.resumed, false)
    const rows = await checkouts(cart.id)
    assert.deepEqual(rows.map((row) => [row.id, row.status, row.holds.length, row.frozenInput !== null]), [
      [first.checkout.id, 'EXPIRED', 0, false], [second.checkout.id, 'STARTED', 1, true],
    ])
  })

  await t.test('every refusal leaves the rows as they were, also with an older started checkout', async () => {
    const id = await stocked('untouched', 50)
    const cart = await basket([{ productId: id, quantity: 2 }])
    const old = started(await start(cart))
    await db.product.update({ where: { id }, data: { salesPriceBase: '20.00' } })
    const snapshot = async () => [await rowCounts(), (await checkouts(cart.id)).map((row) => [row.id, row.status, row.frozenInput !== null, row.holds.map((hold) => hold.quantity.toFixed())])]
    const before = await snapshot()
    const unchanged = async (result: StartResult, code: string) => {
      assert.ok(!result.ok && result.code === code, JSON.stringify(result))
      assert.deepEqual(await snapshot(), before, code)
    }
    await unchanged(await start(cart, '1.00'), 'total_changed')
    await unchanged(await start(cart, '1.00', { shippingNet: false }), 'incomplete')
    await unchanged(await start(cart, '52.74', {}, { owner: { kind: 'guest', token: 'x' } }), 'not_found')
    await unchanged(await start(cart, '52.74', {}, { cartId: 'no-such-basket' }), 'not_found')
    await stock(id, 1)
    await unchanged(await start(cart, '52.74'), 'out_of_stock')
    await stock(id, 50)
    await db.cart.update({ where: { id: cart.id }, data: { contactEmail: null } })
    await unchanged(await start(cart, '52.74'), 'contact_missing')
    await db.cart.update({ where: { id: cart.id }, data: { contactEmail: 'ada@example.test', codes: ['GIFT'] } })
    await unchanged(await start(cart, '22.74', { coupons: [couponFact(0, 'store_credit', '30.00')], balances: [{ index: 0, balance: '30.00', currency: 'GBP' }] }), 'store_credit_not_supported')
    await db.cart.update({ where: { id: cart.id }, data: { codes: [] } })
    await unchanged(await start(cart, '52.74', { whilePricing: async () => { await db.cart.update({ where: { id: cart.id }, data: { version: { increment: 1 } } }) } }), 'basket_changed')
    assert.equal((await checkouts(cart.id))[0]!.id, old.checkout.id)
  })

  await t.test('a basket that is not the caller\'s, not active or past its date is not_found, before anything is priced', async () => {
    const { cart } = await two('closed')
    let asked = 0
    const options: DepsOptions = { whilePricing: async () => { asked += 1 } }
    const other = await two('closed-other')
    refused(await start(cart, TOTAL, options, { owner: other.cart.owner }), 'not_found')
    refused(await start(cart, TOTAL, options, { now: new Date(Date.parse(cart.view.expiresAt)) }), 'not_found')
    for (const status of ['CONVERTED', 'EXPIRED'] as const) {
      await db.cart.update({ where: { id: cart.id }, data: { status } })
      refused(await start(cart, TOTAL, options), 'not_found')
    }
    assert.equal(asked, 0)
    assert.deepEqual(await checkouts(cart.id), [])
  })

  await t.test('a basket changed while it was priced is priced again once, then basket_changed', async () => {
    const { cart } = await two('moving')
    let changes = 1
    const bump = async () => { await db.cart.update({ where: { id: cart.id }, data: { version: { increment: 1 } } }) }
    let asked = 0
    const options: DepsOptions = { whilePricing: async () => { asked += 1; if (changes-- > 0) await bump() } }
    const result = started(await start(cart, TOTAL, options))
    assert.equal(asked, 2)
    assert.equal((await checkouts(cart.id))[0]!.cartVersion, cart.view.version + 1)

    await db.cartCheckout.deleteMany({ where: { id: result.checkout.id } })
    asked = 0
    changes = 2
    const lost = refused(await start(cart, TOTAL, options), 'basket_changed')
    assert.equal(asked, 2)
    assert.deepEqual(lost.details, { currentVersion: cart.view.version + 3 })
    assert.deepEqual(await checkouts(cart.id), [])
  })

  await t.test('editing the basket cancels a STARTED checkout and deletes its holds', async () => {
    const { cart, productId } = await two('edited')
    const first = started(await start(cart))
    // An invalid edit, and a stale one, cancel nothing.
    assert.equal((await service.updateCart(cart.id, cart.owner, cart.view.version, { vatNumber: 'z'.repeat(41) })).ok, false)
    assert.equal((await service.updateCart(cart.id, cart.owner, 1, {})).ok, false)
    assert.equal((await checkouts(cart.id))[0]!.status, 'STARTED')
    const edited = await service.replaceCartLines(cart.id, cart.owner, cart.view.version, [{ productId, quantity: 3 }])
    assert.ok(edited.ok, JSON.stringify(edited))
    const [row] = await checkouts(cart.id)
    assert.deepEqual([row!.id, row!.status, row!.frozenInput, row!.holds, row!.cartVersion], [first.checkout.id, 'CANCELLED', null, [], cart.view.version])
    assert.notEqual(row!.cartVersion, edited.value.version, 'a checkout behind its basket')
    assert.equal(await available(productId), '50')
  })

  for (const status of ['PAYMENT_PENDING', 'PAID'] as const) {
    await t.test(`editing while ${status} is checkout_in_progress and changes nothing, and no other checkout starts`, async () => {
      const { cart, productId } = await two(`pay-${status}`)
      const first = started(await start(cart))
      await db.cartCheckout.update({ where: { id: first.checkout.id }, data: { status } })
      const snapshot = async () => [await db.cart.findUniqueOrThrow({ where: { id: cart.id }, include: { lines: true } }), await checkouts(cart.id)]
      const before = await snapshot()
      for (const result of [
        await service.replaceCartLines(cart.id, cart.owner, cart.view.version, [{ productId, quantity: 3 }]),
        await service.updateCart(cart.id, cart.owner, cart.view.version, { eori: 'GB1' }),
      ]) {
        assert.deepEqual(result, { ok: false, code: 'checkout_in_progress', message: 'A payment for this basket is under way or made, so the basket cannot be changed.', details: { status, checkoutId: first.checkout.id } })
      }
      assert.deepEqual(refused(await start(cart), 'checkout_in_progress').details, { status, checkoutId: first.checkout.id })
      assert.deepEqual(refused(await start(cart, '1.00'), 'checkout_in_progress').details, { status, checkoutId: first.checkout.id })
      assert.deepEqual(await snapshot(), before)
    })
  }

  await t.test('a checkout that ends without an order keeps no personal data', async () => {
    for (const to of ['CANCELLED', 'EXPIRED', 'FAILED'] as const) {
      const { cart } = await two(`ended-${to}`)
      const first = started(await start(cart))
      const end = () => db.$transaction((tx) => endCheckout(tx, first.checkout.id, ['STARTED'], to))
      assert.equal(await end(), true)
      const [row] = await checkouts(cart.id)
      assert.deepEqual([row!.status, row!.frozenInput, row!.holds], [to, null, []])
      assert.equal(await end(), false, 'compare-and-set on the status')
    }
  })

  // `card` above and below is a virtual product in the default tax category. A gift card is what its mark says: these are the ZERO rated ones.
  await t.test('a virtual zero-rated product nobody has marked, and a card set up to be taxed, are not sold', async () => {
    const unmarked = await product('unmarked', { salesPriceBase: '13.73', taxCategory: 'ZERO' })
    const taxed = await product('taxed-card', { salesPriceBase: '13.73', giftCard: true })
    const where = { action: 'cart_checkout_not_started_gift_card', entityId: { in: [unmarked, taxed] } }
    // A card is quoted at a zero rate, which the home country holds.
    const zero = await db.taxRate.create({ data: { name: `zero ${unmarked}`, rate: 0, countryCode: 'gb', taxCategory: 'ZERO', usedFor: 'SALES' }, select: { id: true } })
    try {
      for (const id of [unmarked, taxed]) {
        const cart = await basket([{ productId: id, quantity: 2 }], { shippingOptionId: null })
        const quoted = await totalOf(cart, { virtual: [id] })
        for (const attempt of [1, 2]) {
          const result = await start(cart, quoted.amountDue, { virtual: [id] })
          assert.ok(!result.ok && result.code === 'gift_card_unavailable', `${attempt}: ${JSON.stringify(result)}`)
        }
        assert.deepEqual(await checkouts(cart.id), [], 'nothing is written to pay for')
      }
      const entries = await db.activityLog.findMany({ where, select: { entityId: true, description: true } })
      assert.deepEqual(entries.map((entry) => entry.entityId).sort(), [unmarked, taxed].sort(), 'staff are told once for each product')
      assert.match(entries.find((entry) => entry.entityId === unmarked)!.description, /Set Gift card on the product to Yes or No/)

      // Staff say it is no card: the same basket is sold.
      await db.product.update({ where: { id: unmarked }, data: { giftCard: false } })
      const cart = await basket([{ productId: unmarked, quantity: 2 }], { shippingOptionId: null })
      const quoted = await totalOf(cart, { virtual: [unmarked] })
      assert.equal(started(await start(cart, quoted.amountDue, { virtual: [unmarked] })).quote.lines[0]!.voucher, undefined)
    } finally {
      await db.activityLog.deleteMany({ where })
      await db.taxRate.delete({ where: { id: zero.id } })
    }
  })

  await t.test('a virtual line of a mixed basket holds nothing and is never short', async () => {
    const shipped = await stocked('mixed-shipped', 5)
    const card = await product('mixed-card', { salesPriceBase: '13.73' }) // no stock at all
    const cart = await basket([{ productId: card, quantity: 2 }, { productId: shipped, quantity: 2 }])
    const quoted = await totalOf(cart, { virtual: [card] })
    assert.deepEqual(quoted.lines.map((line) => [line.productId, line.virtual]), [[card, true], [shipped, false]])
    started(await start(cart, quoted.amountDue, { virtual: [card] }))
    assert.deepEqual((await checkouts(cart.id))[0]!.holds.map((hold) => [hold.productId, hold.quantity.toFixed()]), [[shipped, '2']])
  })

  await t.test('a virtual product inside a kit follows the line of the kit', async () => {
    const card = await stocked('kit-card', 5)
    const set = await kit('card-set', [[card, '1']], { salesPriceBase: '13.73' })
    const cart = await basket([{ productId: set, quantity: 2 }])
    started(await start(cart, TOTAL, { virtual: [card] }))
    assert.deepEqual((await checkouts(cart.id))[0]!.holds.map((hold) => [hold.productId, hold.quantity.toFixed()]), [[card, '2']])
  })

  await t.test('a kit whose components cannot be expanded is refused with its lines, and nothing is written', async () => {
    const plain = await stocked('broken-plain', 5)
    const outer = await product('broken-outer', { type: 'KIT', salesPriceBase: '13.73' })
    const inner = await kit('broken-inner', [[outer, '1']])
    await db.productComponent.create({ data: { productId: outer, componentId: inner, qty: '1' } }) // a cycle: damaged data
    const cart = await basket([{ productId: plain, quantity: 1 }, { productId: outer, quantity: 1 }])
    const before = await rowCounts()
    const result = refused(await start(cart), 'kit_not_usable')
    assert.deepEqual(result.details, { lineIndexes: [1] })
    assert.deepEqual(await rowCounts(), before)
  })

  await t.test('the product locks are taken in the order of the lock keys', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `lock-order-${i}`)
    const keyOf = async (text: string) => (await db.$queryRaw<{ key: number }[]>`SELECT hashtext(${text}) AS "key"`)[0]!.key
    const expected = (await Promise.all(ids.map((id) => keyOf(`cart_hold:${id}`)))).sort((a, b) => a - b)
    const taken: unknown[] = []
    await db.$transaction(async (tx) => {
      await lockHeldProducts({
        $queryRaw: tx.$queryRaw.bind(tx),
        $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => { taken.push(values[0]); return tx.$executeRaw(strings, ...values) },
      } as never, ids)
    })
    const keys = await Promise.all(taken.map((value) => (typeof value === 'string' ? keyOf(value) : Number(value))))
    assert.deepEqual(keys, expected)
  })

  await t.test('the hold and which holds still count are judged by the time read under the locks', async () => {
    const id = await stocked('late', 3)
    const first = await basket([{ productId: id, quantity: 2 }])
    const second = await basket([{ productId: id, quantity: 2 }])
    const now = new Date()
    started(await start(first, TOTAL, {}, { now }))
    // The second was priced at `now` and got its locks when the first hold had ended.
    const later = new Date(now.getTime() + 15 * MINUTE)
    const result = started(await start(second, TOTAL, {}, { now, clock: () => later }))
    assert.equal(result.checkout.holdExpiresAt, new Date(later.getTime() + 15 * MINUTE).toISOString())
    const [row] = await checkouts(second.id)
    assert.equal(row!.holds[0]!.expiresAt.toISOString(), result.checkout.holdExpiresAt)
    assert.equal(result.quote.pricedAt, now.toISOString(), 'the pricing keeps its own instant')
  })

  for (const [name, outer] of [['a provider that fails', { shippingNet: false }], ['another price', { shippingNet: '5.00' }]] as const) {
    await t.test(`a second start whose pricing meets ${name} while the first commits answers the first's checkout`, async () => {
      const { cart } = await two(`double-${outer.shippingNet}`)
      let first: StartResult | null = null
      const second = started(await start(cart, TOTAL, { ...outer, whilePricing: async () => { first = await start(cart) } }))
      assert.equal(second.resumed, true)
      assert.equal(second.checkout.id, started(first!).checkout.id)
      assert.equal((await checkouts(cart.id)).length, 1)
    })
  }

  await t.test('a checkout that reaches payment while another start is pricing stops that start', async () => {
    const { cart, productId } = await two('paying-meanwhile')
    const first = started(await start(cart))
    await db.product.update({ where: { id: productId }, data: { salesPriceBase: '20.00' } })
    const result = refused(await start(cart, '52.74', {
      whilePricing: async () => { await db.cartCheckout.update({ where: { id: first.checkout.id }, data: { status: 'PAYMENT_PENDING' } }) },
    }), 'checkout_in_progress')
    assert.deepEqual(result.details, { status: 'PAYMENT_PENDING', checkoutId: first.checkout.id })
    assert.deepEqual((await checkouts(cart.id)).map((row) => [row.id, row.status, row.holds.length]), [[first.checkout.id, 'PAYMENT_PENDING', 1]])
  })

  await t.test('a contact removed while the basket is priced, without a new version, is contact_missing', async () => {
    const { cart } = await two('erased-meanwhile')
    const before = await rowCounts()
    const result = refused(await start(cart, TOTAL, { whilePricing: async () => { await db.cart.update({ where: { id: cart.id }, data: { contactEmail: null } }) } }), 'contact_missing')
    assert.deepEqual(result.details, { missing: ['contact.email'] })
    assert.deepEqual(await rowCounts(), before)
  })

  await t.test('a basket claimed by another owner while it was priced is not answered to the former guest', async () => {
    for (const [name, options] of [['incomplete', { shippingNet: false as const }], ['total_changed', { shippingNet: '4.95' }]] as const) {
      const { cart } = await two(`claimed-${name}`)
      const result = refused(await start(cart, TOTAL, { ...options, whilePricing: async () => { await db.cart.update({ where: { id: cart.id }, data: { guestTokenHash: null, customerId: 'someone-else' } }) } }), 'not_found')
      assert.equal('quote' in result, false, name)
    }
  })

  await t.test('the frozen quote holds nothing personal', async () => {
    const personal = {
      name: 'Zebedee Quixote', email: 'zebedee.quixote@private.test', phone: '+44 7700 900999', line1: '17 Marzipan Crescent', line2: 'Flat Xylophone',
      city: 'Quimbleton', postcode: 'CB99 9QZ', company: 'Quixote Widgets Ltd', vat: 'GB999888777', eori: 'GB999888777000', code: 'ZEBEDEE-SECRET-10', unknown: 'QUIXOTE-GIFT',
    }
    const id = await product('private', { salesPriceBase: '12.49', salePriceBase: '9.99' })
    await stock(id, 50)
    const rules: DepsOptions['rules'] = { ok: true, rules: [{ id: 'r1', priority: 1, exclusive: false, filters: [{ kind: 'all_products' }], conditions: [], modifiedAt: null, applyAs: 'cart_coupon', dateFrom: null, dateTo: null, type: 'simple', adjustment: { type: 'percentage', value: '5' } }] }
    const withCodes: DepsOptions[] = [
      { rules, coupons: [{ index: 0, state: 'not_found' }, { index: 1, state: 'not_found' }] },
      { rules, coupons: [couponFact(0, 'percent', '10'), { index: 1, state: 'not_found' }] },
    ]
    const seen: string[] = []
    for (const options of withCodes) {
      const address = { country: 'GB', line1: personal.line1, line2: personal.line2, city: personal.city, postcode: personal.postcode, company: personal.company }
      const cart = await basket([{ productId: id, quantity: 2 }], {
        customerType: 'business', vatNumber: personal.vat, eori: personal.eori, codes: [personal.code, personal.unknown],
        contact: { name: personal.name, email: personal.email, phone: personal.phone }, shipTo: address, billTo: address,
      })
      const quoted = await totalOf(cart, options)
      started(await start(cart, quoted.amountDue, options))
      const [row] = await checkouts(cart.id)
      const frozenInput = JSON.stringify(row!.frozenInput)
      const frozenQuote = JSON.stringify(row!.frozenQuote).toLowerCase()
      seen.push(...quoted.trace.map((entry) => entry.code))
      for (const [field, value] of Object.entries(personal)) {
        assert.ok(frozenInput.includes(value), `PRECONDITION: the basket held the ${field}`)
        assert.ok(!frozenQuote.includes(value.toLowerCase()), `the frozen quote holds the ${field}`)
      }
    }
    assert.ok(seen.includes('sale_price_kept'), `PRECONDITION: the trace of the rules was frozen (${seen.join(' ')})`)
  })
})

test('starting a checkout of every treatment', { skip }, async (t) => {
  // A shop with what a scheme order's invoice needs: the accounts, the scheme categories of the rates and the stored Xero tax list.
  const world = await completionShop()
  t.after(world.cleanUp)
  const { shop } = world
  const { db, service, deps, basket, checkouts, product, stock } = shop
  const { startCheckout } = await import('@/lib/domain/cart/checkout/start')
  await db.taxRate.update({ where: { id: shop.made.rates[2]! }, data: { reportingCategory: 'VOEC', schemePostingTaxType: 'ZERORATEDOUTPUT', accountingTaxType: 'NOVOEC' } })

  // Facts that let a basket shipped abroad quote complete; the threshold rate with its date and source, which the VAT decision reads.
  const at = { asOf: new Date().toISOString(), source: 'fx_rates:manual' }
  const abroad: DepsOptions['overrides'] = {
    thresholdFx: { ok: true, currency: 'EUR', rate: '1.2', ...at },
    dutyConfig: { ddpCountries: ['US'], includeHandling: false, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' },
    euFeeConfig: {},
  }
  const id = await product('abroad', { salesPriceBase: '20.00', hsCode: '847780', countryOfOrigin: 'CN', weight: '0.5' })
  await stock(id, 100)
  const norway: DepsOptions = { overrides: { ...abroad, thresholdFx: { ok: true, currency: 'NOK', rate: '13', ...at } } }
  const business: DepsOptions = { overrides: abroad, businessId: { state: 'valid', identifier: { kind: 'vat_number', value: 'DE123456789' } } }
  const cases: [string, string, number, DepsOptions, object, [string, string | null]][] = [
    ['eu_ioss', 'DE', 1, { overrides: abroad }, {}, ['eu_ioss', 'DDP']],
    ['eu_ddp', 'DE', 20, { overrides: abroad }, {}, ['eu_ddp', 'DDP']],
    ['voec', 'NO', 1, norway, {}, ['voec', 'DDP']],
    ['eu_business', 'DE', 1, business, { customerType: 'business', vatNumber: 'DE123456789' }, ['eu_business', 'DDU']],
    ['export DDP', 'US', 1, { overrides: abroad }, {}, ['export', 'DDP']],
    ['export DDU', 'AU', 1, { overrides: abroad }, {}, ['export', 'DDU']],
    ['domestic', 'GB', 1, { overrides: abroad }, {}, ['domestic', null]],
  ]
  for (const [name, country, quantity, options, patch, expected] of cases) {
    await t.test(`${name} is started`, async () => {
      const cart = await basket([{ productId: id, quantity }], { shipTo: { country, line1: '1 Test Street', city: 'Town', postcode: '10115' }, ...patch })
      const quoted = await service.quoteCart(cart.id, cart.owner, deps(options), new Date())
      assert.ok(quoted.ok && quoted.value.quote.status === 'complete', JSON.stringify(quoted))
      const { quote } = quoted.value
      assert.deepEqual([quote.treatment?.scheme, quote.treatment?.deliveryTerms], expected)
      started(await startCheckout({ cartId: cart.id, owner: cart.owner, expectedTotal: quote.amountDue, expectedCurrency: 'GBP', deps: deps(options), now: new Date() }))
      assert.equal((await checkouts(cart.id)).length, 1)
    })
  }
})
