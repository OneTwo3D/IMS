import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { StartResult } from '@/lib/domain/cart/checkout/start'
import { checkoutShop, type DepsOptions } from '../helpers/cart-checkout-fixtures'

/**
 * SALES ACROSS A BORDER SWITCHED OFF (`CROSS_BORDER_INVOICING_READY` false): a checkout takes domestic baskets and exports delivered duty unpaid only.
 * A file of its own, because the constant is replaced before anything imports it. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-checkout-cross-border-off.test.ts would have been skipped')
}

mock.module('@/lib/domain/cart/checkout/cross-border', { namedExports: { CROSS_BORDER_INVOICING_READY: false } })

test('with sales across a border switched off, only domestic baskets and exports delivered duty unpaid are checked out', { skip }, async (t) => {
  const shop = await checkoutShop()
  t.after(shop.cleanUp)
  const { service, deps, basket, rowCounts, product, stock } = shop
  const { startCheckout } = await import('@/lib/domain/cart/checkout/start')

  type Basket = Awaited<ReturnType<typeof basket>>
  const start = (b: Basket, total: string, options: DepsOptions) =>
    startCheckout({ cartId: b.id, owner: b.owner, expectedTotal: total, expectedCurrency: 'GBP', deps: deps(options), now: new Date() })
  const abroad: DepsOptions['overrides'] = {
    thresholdFx: { ok: true, currency: 'EUR', rate: '1.2' },
    dutyConfig: { ddpCountries: ['US'], includeHandling: false, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' },
    euFeeConfig: {},
  }
  /** The total of a quote of the basket, as the caller would have been shown it. */
  const totalOf = async (cart: Basket, options: DepsOptions) => {
    const quoted = await service.quoteCart(cart.id, cart.owner, deps(options), new Date())
    assert.ok(quoted.ok && quoted.value.quote.status === 'complete', JSON.stringify(quoted))
    return quoted.value.quote
  }

  const id = await product('abroad', { salesPriceBase: '20.00', hsCode: '847780', countryOfOrigin: 'CN', weight: '0.5' })
  await stock(id, 100)
  const norway: DepsOptions = { overrides: { ...abroad, thresholdFx: { ok: true, currency: 'NOK', rate: '13' } } }
  const business: DepsOptions = { overrides: abroad, businessId: { state: 'valid', identifier: { kind: 'vat_number', value: 'DE123456789' } } }
  const cases: [string, string, number, DepsOptions, object, [string, string | null]][] = [
    ['eu_ioss', 'DE', 1, { overrides: abroad }, {}, ['eu_ioss', 'DDP']],
    ['eu_ddp', 'DE', 20, { overrides: abroad }, {}, ['eu_ddp', 'DDP']],
    ['voec', 'NO', 1, norway, {}, ['voec', 'DDP']],
    ['eu_business', 'DE', 1, business, { customerType: 'business', vatNumber: 'DE123456789' }, ['eu_business', 'DDU']],
    ['export DDP', 'US', 1, { overrides: abroad }, {}, ['export', 'DDP']],
  ]
  for (const [name, country, quantity, options, patch, expected] of cases) {
    const cart = await basket([{ productId: id, quantity }], { shipTo: { country, line1: '1 Test Street', city: 'Town', postcode: '10115' }, ...patch })
    const quoted = await totalOf(cart, options)
    assert.deepEqual([quoted.treatment?.scheme, quoted.treatment?.deliveryTerms], expected, name)
    const before = await rowCounts()
    const result: StartResult = await start(cart, quoted.amountDue, options)
    assert.ok(!result.ok && result.code === 'cross_border_not_supported', JSON.stringify(result))
    assert.deepEqual(result.details, { scheme: expected[0], deliveryTerms: expected[1] }, name)
    assert.deepEqual(await rowCounts(), before, name)
  }
  for (const [country, expected] of [['AU', ['export', 'DDU']], ['GB', ['domestic', null]]] as const) {
    const cart = await basket([{ productId: id, quantity: 1 }], { shipTo: { country, line1: '1 Test Street', city: 'Town', postcode: '2000' } })
    const quoted = await totalOf(cart, { overrides: abroad })
    assert.deepEqual([quoted.treatment?.scheme, quoted.treatment?.deliveryTerms], expected)
    const result = await start(cart, quoted.amountDue, { overrides: abroad })
    assert.ok(result.ok, JSON.stringify(result))
  }
})
