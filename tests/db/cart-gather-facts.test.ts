import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE FACTS OF A CART QUOTE against a real database (lib/domain/cart/quote/gather-facts.ts): products and their parents, tax rates, exchange rates
 * and the two cart settings. The providers are fixed stand-ins. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-gather-facts.test.ts would have been skipped')
}

const AT = '2026-12-01T10:00:00.000Z'
const SURCHARGES = 'cart_currency_surcharges'
const FREE = 'cart_free_shipping_methods'

async function setup() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const gather = await import('@/lib/domain/cart/quote/gather-facts')
  const { computeQuote } = await import('@/lib/domain/cart/quote/compute-quote')
  const providers = await import('@/lib/domain/cart/providers/test-providers')
  return { db, computeQuote, ...gather, ...providers }
}

test('cart quote facts', { skip }, async (t) => {
  const { db, computeQuote, gatherQuoteFacts, fixedShipping, fixedDuty, fixedBalances, fixedBusinessId } = await setup()
  const RUN = `CART-${process.pid}-${randomUUID().slice(0, 8)}`
  const ids: { products: string[]; rates: string[]; fx: string[]; currencies: string[] } = { products: [], rates: [], fx: [], currencies: [] }
  const previous = await db.setting.findMany({ where: { key: { in: [SURCHARGES, FREE] } } })
  t.after(async () => {
    await db.product.updateMany({ where: { id: { in: ids.products } }, data: { parentId: null } })
    await db.product.deleteMany({ where: { id: { in: ids.products } } })
    await db.taxRate.deleteMany({ where: { id: { in: ids.rates } } })
    await db.fxRate.deleteMany({ where: { id: { in: ids.fx } } })
    await db.currency.deleteMany({ where: { code: { in: ids.currencies } } })
    await db.setting.deleteMany({ where: { key: { in: [SURCHARGES, FREE] } } })
    for (const { key, value } of previous) await db.setting.create({ data: { key, value } })
  })

  const setting = async (key: string, value: string | null) => {
    await db.setting.deleteMany({ where: { key } })
    if (value !== null) await db.setting.create({ data: { key, value } })
  }
  const currency = async (code: string) => {
    if (await db.currency.findUnique({ where: { code } })) return
    await db.currency.create({ data: { code, name: code, symbol: code } })
    ids.currencies.push(code)
  }
  for (const code of ['GBP', 'EUR', 'NOK']) await currency(code)
  for (const [toCurrency, rate] of [['EUR', '1.17300000'], ['NOK', '13.50000000']] as const) {
    const row = await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency, rate, fetchedAt: new Date('2026-11-30T00:00:00Z'), source: 'manual', manualOverride: true } })
    ids.fx.push(row.id)
  }
  const rate = async (countryCode: string, name: string, value: string, over: object = {}) => {
    const row = await db.taxRate.create({ data: { name, rate: value, countryCode, taxCategory: 'STANDARD', usedFor: 'BOTH', ...over } })
    ids.rates.push(row.id)
    return row.id
  }
  const gb = await rate('gb', 'GB VAT', '0.2000')
  const es = await rate('es', 'ES VAT', '0.2100')
  await rate('es', 'CI VAT', '0.0000')
  await rate('es', 'ES VAT', '0.1000', { active: false })
  await rate('es', 'ES VAT', '0.0400', { usedFor: 'PURCHASE' })
  const product = async (suffix: string, data: object = {}) => {
    const row = await db.product.create({ data: { sku: `${RUN}-${suffix}`, name: `${RUN}-${suffix}`, type: 'SIMPLE', ...data }, select: { id: true } })
    ids.products.push(row.id)
    return row.id
  }
  const parent = await product('P', { type: 'VARIABLE', hsCode: '847780', countryOfOrigin: 'CN', weight: '1.5000', depthCm: '10.00', widthCm: '20.00', heightCm: '30.00' })
  const variant = await product('V', { type: 'VARIANT', parentId: parent, salesPriceBase: '10.0000' })
  const dear = await product('D', { salesPriceBase: '900.0000', hsCode: '847780', countryOfOrigin: 'GB' })

  await setting(SURCHARGES, '{"EUR":"2"}')
  await setting(FREE, JSON.stringify([{
    id: 'free_shipping:1', labels: { en: 'Free', de: 'Frei', fr: 'Gratuit', es: 'Gratis' }, courierKey: null, countries: ['GB'], requires: 'none', minAmount: null, ignoreDiscounts: true,
  }]))

  const base = {
    lines: [{ productId: variant, quantity: 3 }], customer: { kind: 'guest' as const }, customerType: 'private' as const, vatNumber: null, eori: null,
    shipTo: { country: 'GB', postcode: 'CB1 1AA' }, billTo: null, currency: 'GBP', codes: [] as string[], shippingOptionId: 'A', pricedAt: AT,
  }
  const option = { id: 'A', label: 'A', courierKey: null, net: '3.95', dutiesIncluded: false, source: 'provider' as const }
  const deps = () => ({
    db,
    shipping: fixedShipping([option]),
    duty: fixedDuty({ state: 'usable', duty: '1.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' }),
    balances: fixedBalances([]),
    businessIds: fixedBusinessId({ state: 'invalid' }),
    catalogue: async () => ({ ok: false as const, code: 'unreachable' }),
    rules: async () => ({ ok: true as const, rules: [] }),
    coupons: async () => [],
    roles: async () => [],
    dutyConfig: async () => ({ ddpCountries: ['US'], includeHandling: true, transportMode: 'courier' as const, preferentialRates: false, exportCountry: 'GB' }),
    euFeeConfig: async () => ({}),
  })
  // With no catalogue the shipping request is not made; the override stands for the provider where a complete quote is wanted.
  const known = () => ({ ...deps(), catalogue: async () => ({ ok: true as const, value: { maps: { productIdByExternal: new Map(), categoryIdByExternal: new Map(), brandIdByExternal: new Map(), sellableProductIds: new Set<string>() }, termsByProductId: new Map([[variant, { categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], originCodes: null, shippingClass: null, virtual: false }], [dear, { categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], originCodes: null, shippingClass: null, virtual: false }]]) } }) })

  await t.test('gathers products, rates and prices and calls providers once', async () => {
    const d = known()
    const facts = await gatherQuoteFacts(base, d)
    const v = facts.products!.find((p) => p.productId === variant)!
    assert.deepEqual([v.salesPriceBase, v.salePriceBase, v.parentProductId, v.hsCodes, v.countryOfOrigin, v.weightKg, v.lengthCm, v.widthCm, v.heightCm], ['10', null, parent, ['847780'], 'CN', '1.5', '10', '20', '30'])
    assert.ok(facts.products!.some((p) => p.productId === parent))
    const ours = facts.taxRates!.filter((r) => ids.rates.includes(r.id))
    assert.deepEqual(ours.map((r) => [r.countryCode, r.name, r.rate]), [['es', 'CI VAT', 0], ['es', 'ES VAT', 0.21], ['gb', 'GB VAT', 0.2]])
    assert.deepEqual([d.shipping.calls.length, d.duty.calls.length, d.balances.calls.length, d.businessIds.calls.length], [1, 0, 0, 0])
    const result = computeQuote(base, { ...facts, taxRates: ours })
    assert.ok(result.status === 'complete', JSON.stringify(result))
    assert.equal(result.lines[0]!.taxRateId, gb)
    const spain = computeQuote({ ...base, shipTo: { country: 'ES', postcode: '28001' } }, { ...(await gatherQuoteFacts({ ...base, shipTo: { country: 'ES', postcode: '28001' } }, known())), taxRates: ours })
    assert.equal(spain.lines[0]!.taxRateId, es)
  })

  await t.test('the fx fact carries the plain fx_rates rate and the surcharge of the quote currency from cart_currency_surcharges', async () => {
    const eur = await gatherQuoteFacts({ ...base, currency: 'EUR' }, deps())
    assert.ok(eur.fx?.ok)
    assert.deepEqual([eur.fx.rate, eur.fx.surchargePercent], ['1.17300000', '2'])
    const sterling = await gatherQuoteFacts(base, deps())
    assert.ok(sterling.fx?.ok)
    assert.deepEqual([sterling.fx.rate, sterling.fx.surchargePercent], ['1', '0'])
    const norway = await gatherQuoteFacts({ ...base, currency: 'EUR', shipTo: { country: 'NO', postcode: '0150' } }, deps())
    assert.ok(norway.thresholdFx?.ok)
    assert.equal(norway.thresholdFx.currency, 'NOK')
    assert.match(norway.thresholdFx.rate, /^11\.50895140664/)
  })

  await t.test('a surcharge setting that does not parse gives fx { ok: false } for EUR and leaves a GBP quote complete', async () => {
    await setting(SURCHARGES, 'not json')
    try {
      assert.deepEqual((await gatherQuoteFacts({ ...base, currency: 'EUR' }, deps())).fx, { ok: false })
      const facts = await gatherQuoteFacts(base, known())
      assert.equal(computeQuote(base, { ...facts, taxRates: facts.taxRates!.filter((r) => ids.rates.includes(r.id)) }).status, 'complete')
    } finally {
      await setting(SURCHARGES, '{"EUR":"2"}')
    }
  })

  await t.test('passes overrides through unchanged and does not call the overridden provider', async () => {
    const shipping = { ok: true as const, value: [{ ...option, net: '1.00' }] }
    const d = known()
    const facts = await gatherQuoteFacts(base, { ...d, overrides: { shipping } })
    assert.equal(facts.shipping, shipping)
    assert.equal(d.shipping.calls.length, 0)
  })

  await t.test('asks the duty provider only for a DDP destination', async () => {
    const calls = async (country: string) => {
      const d = known()
      await gatherQuoteFacts({ ...base, lines: [{ productId: dear, quantity: 1 }], shipTo: { country, postcode: '10001' } }, d)
      return d.duty.calls.length
    }
    assert.deepEqual([await calls('US'), await calls('CA'), await calls('GB')], [1, 0, 0])
  })

  await t.test('a product row that does not exist yields no fact', async () => {
    const lines = [{ productId: `${RUN}-none`, quantity: 1 }]
    const facts = await gatherQuoteFacts({ ...base, lines }, deps())
    assert.deepEqual(facts.products, [])
    const result = computeQuote({ ...base, lines }, facts)
    assert.ok(result.status === 'incomplete' && result.reasons.includes('product_unavailable'))
  })

  await t.test('the free-shipping fact comes from cart_free_shipping_methods', async () => {
    const facts = await gatherQuoteFacts(base, deps())
    assert.ok(facts.freeShipping?.ok)
    assert.deepEqual(facts.freeShipping.methods.map((m) => m.id), ['free_shipping:1'])
  })

  await t.test("vatRounding is 'at_subtotal' unless overridden", async () => {
    assert.equal((await gatherQuoteFacts(base, deps())).vatRounding, 'at_subtotal')
    assert.equal((await gatherQuoteFacts(base, { ...deps(), overrides: { vatRounding: 'per_line' } })).vatRounding, 'per_line')
  })

  await t.test('writes nothing', async () => {
    const counts = () => Promise.all([db.product.count(), db.setting.count(), db.fxRate.count(), db.taxRate.count()])
    const before = await counts()
    await gatherQuoteFacts({ ...base, currency: 'EUR', codes: ['X'] }, known())
    assert.deepEqual(await counts(), before)
  })
})
