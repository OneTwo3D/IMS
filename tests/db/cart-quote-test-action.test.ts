import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * THE STAFF TEST QUOTE (app/actions/cart-quote-test.ts and lib/domain/cart/test-quote.ts) against a real database: who may ask, the switch, what
 * is refused, and what an answer holds. No shop is connected in the action's own tests; the worked baskets give the shop's sources as stand-ins.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-quote-test-action.test.ts would have been skipped')
}

const SWITCH = 'cart_engine_enabled'
const AT = '2026-12-01T10:00:00.000Z'

test('cart test quote', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')

  const { hasPermission } = await import('@/lib/permissions')
  const { PermissionDeniedError } = await import('@/lib/auth/session-gates')
  let role: import('@/lib/permissions').Role = 'MANAGER'
  mock.module('@/lib/auth/server', {
    namedExports: {
      requirePermission: async (permission: import('@/lib/permissions').Permission) => {
        if (!hasPermission(role, permission)) throw new PermissionDeniedError(`Forbidden: missing permission ${permission}`, permission)
        return { user: { id: 'u', role } }
      },
    },
  })

  const { db } = await import('@/lib/db')
  const { runTestQuote } = await import('@/app/actions/cart-quote-test')
  const { runCartTestQuote } = await import('@/lib/domain/cart/test-quote')
  const { fixedDuty, fixedShipping } = await import('@/lib/domain/cart/providers/test-providers')

  const RUN = `CTQ-${process.pid}-${randomUUID().slice(0, 8)}`
  const made: { products: string[]; rates: string[]; currencies: string[] } = { products: [], rates: [], currencies: [] }
  const previous = await db.setting.findUnique({ where: { key: SWITCH } })
  const engine = async (on: boolean) => {
    await db.setting.deleteMany({ where: { key: SWITCH } })
    if (on) await db.setting.create({ data: { key: SWITCH, value: 'true' } })
  }
  t.after(async () => {
    await db.fxRate.delete({ where: { id: fx.id } })
    await db.product.deleteMany({ where: { id: { in: made.products } } })
    await db.taxRate.deleteMany({ where: { id: { in: made.rates } } })
    await db.currency.deleteMany({ where: { code: { in: made.currencies } } })
    await db.setting.deleteMany({ where: { key: SWITCH } })
    if (previous) await db.setting.create({ data: { key: SWITCH, value: previous.value } })
  })

  if (!(await db.currency.findUnique({ where: { code: 'GBP' } }))) {
    await db.currency.create({ data: { code: 'GBP', name: 'GBP', symbol: 'GBP' } })
    made.currencies.push('GBP')
  }
  // The EU threshold is judged in EUR.
  if (!(await db.currency.findUnique({ where: { code: 'EUR' } }))) {
    await db.currency.create({ data: { code: 'EUR', name: 'EUR', symbol: 'EUR' } })
    made.currencies.push('EUR')
  }
  const fx = await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: 'EUR', rate: '1.17000000', fetchedAt: new Date('2026-11-30T00:00:00Z'), source: 'manual', manualOverride: true } })
  for (const [countryCode, value] of [['gb', '0.2000'], ['ch', '0.0810'], ['de', '0.1900']] as const) {
    made.rates.push((await db.taxRate.create({ data: { name: `${RUN} ${countryCode}`, rate: value, countryCode, taxCategory: 'STANDARD', usedFor: 'BOTH' } })).id)
  }
  const product = async (suffix: string, price: string) => {
    const row = await db.product.create({ data: { sku: `${RUN}-${suffix}`, name: `${RUN}-${suffix}`, type: 'SIMPLE', salesPriceBase: price, hsCode: '847790', countryOfOrigin: 'GB' }, select: { id: true } })
    made.products.push(row.id)
    return row.id
  }
  const cheap = await product('A', '4.9900')
  const dearer = await product('B', '12.4900')

  const basket = {
    lines: [{ productId: cheap, quantity: 3 }, { productId: dearer, quantity: 1 }], customer: { kind: 'guest' as const }, customerType: 'private' as const,
    vatNumber: null, eori: null, shipTo: { country: 'GB', postcode: 'CB1 1AA' }, billTo: null, currency: 'GBP', codes: [] as string[],
    shippingOptionId: 'test-1' as string | null, pricedAt: AT,
  }
  // What the browser sends: no time, the server's own is used.
  const sent: Omit<typeof basket, 'pricedAt'> & { pricedAt?: string } = { ...basket }
  delete sent.pricedAt
  const typed = { providers: 'test' as const, testShipping: [{ label: 'Courier', net: '3.95' }] }
  const terms = { categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], originCodes: null as string[] | null, shippingClass: null, virtual: false }
  const shop = () => ({
    catalogue: async () => ({ ok: true as const, value: { maps: { productIdByExternal: new Map(), categoryIdByExternal: new Map(), brandIdByExternal: new Map(), sellableProductIds: new Set<string>() }, termsByProductId: new Map([[cheap, terms], [dearer, terms]]) } }),
    rules: async () => ({ ok: true as const, rules: [] }),
    coupons: async (codes: string[]) => codes.map((_, index) => ({ index, state: 'not_found' as const })),
    roles: async () => [],
    balances: { balances: async () => ({ ok: true as const, value: [] }) },
  })

  await t.test('refuses a user without sales.create', async () => {
    await engine(true)
    for (const denied of ['WAREHOUSE', 'FINANCE', 'READONLY', 'SUPPLIER'] as const) {
      role = denied
      await assert.rejects(runTestQuote(sent, typed), (error: unknown) => error instanceof PermissionDeniedError && /sales\.create/.test(error.message))
    }
    role = 'MANAGER'
  })

  await t.test('answers not found while cart_engine_enabled is off, whatever is asked', async () => {
    await engine(false)
    for (const request of [() => runTestQuote(sent, typed), () => runTestQuote({} as never, { providers: 'live' })]) {
      await assert.rejects(request(), (error: unknown) => String((error as { digest?: string }).digest).includes('404'))
    }
    await db.setting.create({ data: { key: SWITCH, value: 'TRUE' } })
    await assert.rejects(runTestQuote(sent, typed), (error: unknown) => String((error as { digest?: string }).digest).includes('404'))
  })

  await t.test('returns an incomplete quote with reasons and no grand total for a basket with no address', async () => {
    await engine(true)
    const result = await runTestQuote({ ...sent, shipTo: null }, typed)
    assert.equal(result.status, 'incomplete')
    assert.ok(result.status === 'incomplete' && result.reasons.includes('no_address'), JSON.stringify(result))
    assert.ok(!('grandTotal' in result.totals))
  })

  await t.test('with no shop connected the quote is incomplete and the trace names what did not answer', async () => {
    await engine(true)
    const result = await runTestQuote(sent, typed)
    assert.ok(result.status === 'incomplete' && result.reasons.includes('unsupported_rule'), JSON.stringify(result))
    assert.ok(result.trace.some((entry) => ['rules_unreadable', 'maps_unreadable'].includes(String(entry.detail.why))), JSON.stringify(result.trace))
  })

  await t.test('returns the worked basket\'s totals with test shipping 3.95', async () => {
    const result = await runCartTestQuote(basket, typed, shop())
    assert.ok(result.status === 'complete', JSON.stringify(result))
    assert.deepEqual([result.totals.goodsNet, result.totals.shippingNet, result.totals.taxTotal, result.totals.grandTotal], ['27.46', '3.95', '6.28', '37.69'])
  })

  await t.test('an order that needs duty without a test duty quote is incomplete, never duty 0; with one it is charged', async () => {
    const swiss = { ...basket, shipTo: { country: 'CH', postcode: '8000' } }
    const without = await runCartTestQuote(swiss, typed, shop())
    assert.ok(without.status === 'incomplete' && without.reasons.includes('duty_unavailable'), JSON.stringify(without))
    assert.deepEqual(without.fees, [])
    const given = await runCartTestQuote(swiss, { ...typed, testDuty: { state: 'usable', duty: '2.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' } }, shop())
    assert.ok(given.status === 'complete', JSON.stringify(given))
    assert.ok(given.fees.some((fee) => fee.kind === 'duty_fee' && fee.net === '2.00'), JSON.stringify(given.fees))
  })

  await t.test('the business identifier check answers as chosen, and invalid where nothing is chosen', async () => {
    const business = { ...basket, customerType: 'business' as const, vatNumber: 'DE123456789', shipTo: { country: 'DE', postcode: '10115' } }
    const removed = async (testBusinessId?: 'valid' | 'invalid' | 'unavailable') => {
      const result = await runCartTestQuote(business, { ...typed, testBusinessId }, shop())
      return [result.treatment?.vatRemoved, result.trace.find((entry) => entry.code === 'business_id_not_accepted')?.detail.state ?? null]
    }
    assert.deepEqual(await removed('valid'), [true, null])
    assert.deepEqual(await removed(), [false, 'invalid'])
    assert.deepEqual(await removed('unavailable'), [false, 'unavailable'])
  })

  await t.test('a source that throws gives an incomplete quote and nothing of its cause', async () => {
    const fail = async (): Promise<never> => { throw new Error('cause-SECRETCODE') }
    for (const key of ['catalogue', 'rules', 'coupons', 'roles'] as const) {
      const result = await runCartTestQuote({ ...basket, codes: ['SECRETCODE'], customer: { kind: 'customer', customerId: 'c' } }, typed, { ...shop(), [key]: fail })
      assert.doesNotMatch(JSON.stringify(result), /SECRETCODE/, key)
      if (key !== 'roles') assert.ok(result.trace.length > 0, key)
      if (key !== 'roles') assert.equal(result.status, 'incomplete', key)
    }
  })

  await t.test('a balance source that throws leaves the quote incomplete and says nothing of the cause', async () => {
    const credit = async (codes: string[]) => codes.map((_, index) => ({
      index, state: 'found' as const, kind: 'store_credit' as const, amount: '10', expiresAt: null, minimumSpend: null, maximumSpend: null,
      productIds: [], excludedProductIds: [], categoryIds: [], excludedCategoryIds: [], excludeSaleItems: false, individualUse: false, freeShipping: false,
      origin: 'ordinary' as const, perCurrency: {}, usageLimitReached: false, emailRestricted: false, modifiedAt: null,
    }))
    const balances = { balances: async (): Promise<never> => { throw new Error('cause-SECRETCODE') } }
    const result = await runCartTestQuote({ ...basket, codes: ['SECRETCODE'] }, typed, { ...shop(), coupons: credit, balances })
    assert.ok(result.status === 'incomplete' && result.reasons.includes('balance_unavailable'), JSON.stringify(result))
    assert.doesNotMatch(JSON.stringify(result), /SECRETCODE/)
  })

  await t.test('the time of a quote is the server\'s', async () => {
    await engine(true)
    const before = Date.now()
    const result = await runTestQuote(sent, typed)
    assert.ok(Date.parse(result.pricedAt) >= before && Date.parse(result.pricedAt) <= Date.now(), result.pricedAt)
  })

  await t.test('an unexpected failure is thrown without its cause', async (s) => {
    await engine(true)
    const delegate = db.product as { findMany: unknown }
    const original = delegate.findMany
    delegate.findMany = async () => { throw new Error('cause-SECRETCODE') }
    s.after(() => { delegate.findMany = original })
    await assert.rejects(runTestQuote({ ...sent, codes: ['SECRETCODE'] }, typed), (error: Error) => error.message === 'The quote could not be calculated' && error.cause === undefined)
  })

  await t.test('with Calcurates, duty comes from the live duty provider, with the stored duty settings once they are entered', async (s) => {
    await engine(true)
    const duty = fixedDuty({ state: 'usable', currency: 'GBP', duty: '2.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '1.00', unionHandling: '0.00' })
    const sources = () => ({ ...shop(), liveDuty: duty, liveShipping: fixedShipping([{ id: 'calcurates:1', label: 'Post', courierKey: null, net: '3.00', dutiesIncluded: false, source: 'provider' as const }]) })
    const swiss = { ...basket, shipTo: { country: 'CH', postcode: '8001' }, shippingOptionId: 'calcurates:1' }
    const ask = () => runCartTestQuote(swiss, { providers: 'live', testDuty: null }, sources())
    const keys = ['cart_duty_ddp_countries', 'cart_duty_include_handling']
    await db.setting.deleteMany({ where: { key: { in: keys } } })
    s.after(() => db.setting.deleteMany({ where: { key: { in: keys } } }))
    // Without the settings the test values apply: Switzerland is delivered duty paid, handling included.
    const before = await ask()
    assert.equal(before.fees[0]?.components?.duty, '3.00', JSON.stringify(before))
    assert.equal(duty.calls.length, 1)
    await db.setting.create({ data: { key: keys[0]!, value: '' } })
    const stored = await ask()
    assert.equal(stored.treatment?.deliveryTerms, 'DDU', 'the stored list is empty')
    assert.equal(duty.calls.length, 1)
    await db.setting.update({ where: { key: keys[0]! }, data: { value: 'CH' } })
    const unhandled = await ask()
    assert.ok(unhandled.status === 'incomplete' && unhandled.reasons.includes('duty_unavailable'), 'handling is not set')
    await db.setting.create({ data: { key: keys[1]!, value: 'false' } })
    assert.equal((await ask()).fees[0]?.components?.duty, '2.00')
    // Typed prices keep the test values.
    const typedDuty = { state: 'usable' as const, duty: '2.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '1.00', unionHandling: '0.00', currency: 'GBP' }
    const test = await runCartTestQuote({ ...swiss, shippingOptionId: 'test-1' }, { ...typed, testDuty: typedDuty }, sources())
    assert.equal(test.fees[0]?.components?.duty, '3.00')
  })

  await t.test('with Calcurates, EU fees come from the stored fee settings, as in the comparison run: none stored is no duty figure, never the defaults', async (s) => {
    await engine(true)
    const key = 'cart_eu_fee_settings'
    const before = await db.setting.findUnique({ where: { key } })
    await db.setting.deleteMany({ where: { key } })
    s.after(async () => {
      await db.setting.deleteMany({ where: { key } })
      if (before) await db.setting.create({ data: { key, value: before.value } })
    })
    const sources = () => ({ ...shop(), liveDuty: fixedDuty(null as never), liveShipping: fixedShipping([{ id: 'calcurates:1', label: 'Post', courierKey: null, net: '3.00', dutiesIncluded: false, source: 'provider' as const }]) })
    const german = { ...basket, shipTo: { country: 'DE', postcode: '10115' }, shippingOptionId: 'calcurates:1' }
    const ask = () => runCartTestQuote(german, { providers: 'live', testDuty: null }, sources())
    const none = await ask()
    assert.ok(none.status === 'incomplete' && none.reasons.includes('duty_unavailable'), JSON.stringify(none))
    assert.ok(none.trace.some((entry) => entry.code === 'fee_settings_not_gathered'), JSON.stringify(none.trace))
    await db.setting.create({ data: { key, value: 'not json' } })
    assert.ok((await ask()).trace.some((entry) => entry.code === 'fee_settings_not_gathered'))
    await db.setting.update({ where: { key }, data: { value: '{"dutyPerUnit":"7.00"}' } })
    const stored = await ask()
    assert.equal(stored.fees.find((fee) => fee.kind === 'duty_flat')?.net, '5.98', JSON.stringify(stored)) // 7.00 EUR at 1.17
    // Typed prices keep the fee module's defaults.
    const test = await runCartTestQuote({ ...german, shippingOptionId: 'test-1' }, typed, sources())
    assert.notEqual(test.fees.find((fee) => fee.kind === 'duty_flat')?.net, '5.98', JSON.stringify(test))
  })

  await t.test('with shipping from Calcurates and no key stored the quote is incomplete, and nothing is counted against the allowance', async (s) => {
    await engine(true)
    await db.product.updateMany({ where: { id: { in: [cheap, dearer] } }, data: { weight: '0.5' } })
    s.after(() => db.product.updateMany({ where: { id: { in: [cheap, dearer] } }, data: { weight: null } }))
    const origins = { ...terms, originCodes: ['3PL'], shippingClass: null }
    const sources = () => ({ ...shop(), catalogue: async () => ({ ok: true as const, value: { maps: { productIdByExternal: new Map(), categoryIdByExternal: new Map(), brandIdByExternal: new Map(), sellableProductIds: new Set<string>() }, termsByProductId: new Map([[cheap, origins], [dearer, origins]]) } }) })
    const failure = async () => {
      const quote = await runCartTestQuote(basket, { providers: 'live', testShipping: [{ label: 'Courier', net: '3.95' }] }, sources())
      assert.ok(quote.status === 'incomplete' && quote.reasons.includes('shipping_unavailable'), JSON.stringify(quote))
      assert.deepEqual(quote.shippingOptions, [], 'no typed price is offered beside Calcurates')
      return quote.trace.find((entry) => entry.code === 'provider_failed')!.detail.code
    }
    const counted = () => db.setting.count({ where: { key: { startsWith: 'cart_shipping_calls:' } } })
    await db.setting.deleteMany({ where: { key: { in: ['calcurates_website_key', 'cart_shipping_daily_call_budget'] } } })
    assert.equal(await failure(), 'unconfigured')
    assert.equal(await counted(), 0)
    // With a key and an allowance of 0 nothing is sent: a test quote is a budgeted call.
    await db.setting.createMany({ data: [{ key: 'calcurates_website_key', value: 'stand-in' }, { key: 'cart_shipping_daily_call_budget', value: '0' }] })
    s.after(() => db.setting.deleteMany({ where: { key: { in: ['calcurates_website_key', 'cart_shipping_daily_call_budget'] } } }))
    assert.equal(await failure(), 'budget_spent')
    assert.equal((await runTestQuote(sent, { providers: 'live' })).status, 'incomplete')
  })

  await t.test('refuses what is out of bounds or unknown, saying nothing of the content', async () => {
    await engine(true)
    const line = { productId: cheap, quantity: 1 }
    const duty = { state: 'usable' as const, duty: '1.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' }
    const bad: [string, unknown, unknown][] = [
      ['unknown input key', { ...sent, extra: 1 }, typed],
      ['21 shipping rows', sent, { providers: 'test', testShipping: Array.from({ length: 21 }, () => ({ label: 'x', net: '1' })) }],
      ['label of 201', sent, { providers: 'test', testShipping: [{ label: 'x'.repeat(201), net: '1' }] }],
      ['empty label', sent, { providers: 'test', testShipping: [{ label: '', net: '1' }] }],
      ['eori of 201', { ...sent, eori: 'x'.repeat(201) }, typed],
      ['product id of 201', { ...sent, lines: [{ productId: 'x'.repeat(201), quantity: 1 }] }, typed],
      ['customer id of 201', { ...sent, customer: { kind: 'customer', customerId: 'x'.repeat(201) } }, typed],
      ['option id of 201', { ...sent, shippingOptionId: 'x'.repeat(201) }, typed],
      ['duty currency', sent, { ...typed, testDuty: { ...duty, currency: 'gbp' } }],
      ['unknown shipping row key', sent, { providers: 'test', testShipping: [{ label: 'x', net: '1', id: 'y' }] }],
      ['unknown duty key', sent, { ...typed, testDuty: { ...duty, other: '1' } }],
      ['duty 3 decimals', sent, { ...typed, testDuty: { ...duty, duty: '1.005' } }],
      ['duty 9 digits', sent, { ...typed, testDuty: { ...duty, salesTax: '123456789' } }],
      ['unknown line key', { ...basket, lines: [{ ...line, price: '0' }] }, typed],
      ['unknown address key', { ...basket, shipTo: { country: 'GB', name: 'x' } }, typed],
      ['unknown customer key', { ...basket, customer: { kind: 'guest', customerId: 'x' } }, typed],
      ['unknown option', basket, { ...typed, sources: {} }],
      ['201 lines', { ...basket, lines: Array.from({ length: 201 }, () => line) }, typed],
      ['quantity 0', { ...basket, lines: [{ ...line, quantity: 0 }] }, typed],
      ['quantity 1.5', { ...basket, lines: [{ ...line, quantity: 1.5 }] }, typed],
      ['quantity 100001', { ...basket, lines: [{ ...line, quantity: 100001 }] }, typed],
      ['21 codes', { ...basket, codes: Array.from({ length: 21 }, (_, i) => `SECRETCODE${i}`) }, typed],
      ['code of 101', { ...basket, codes: [`SECRETCODE${'x'.repeat(91)}`] }, typed],
      ['address of 201', { ...basket, shipTo: { country: 'GB', city: 'x'.repeat(201) } }, typed],
      ['vat number of 201', { ...basket, vatNumber: 'x'.repeat(201) }, typed],
      ['currency', { ...basket, currency: 'gbp' }, typed],
      ['a time from the browser', { ...sent, pricedAt: AT }, typed],
      ['providers', basket, { providers: 'other' }],
      ['shipping 3 decimals', basket, { providers: 'test', testShipping: [{ label: 'x', net: '1.005' }] }],
      ['shipping negative', basket, { providers: 'test', testShipping: [{ label: 'x', net: '-1' }] }],
      ['shipping 9 digits', basket, { providers: 'test', testShipping: [{ label: 'x', net: '123456789' }] }],
      ['shipping number', basket, { providers: 'test', testShipping: [{ label: 'x', net: 1 }] }],
      ['duty negative', basket, { ...typed, testDuty: { ...duty, duty: '-1.00' } }],
      ['duty exponent', basket, { ...typed, testDuty: { ...duty, handling: '1e3' } }],
      ['business id', basket, { ...typed, testBusinessId: 'yes' }],
    ]
    for (const [name, input, options] of bad) {
      const { pricedAt, ...fromBrowser } = input as typeof basket
      const wire = name === 'a time from the browser' ? { ...fromBrowser, pricedAt } : fromBrowser
      await assert.rejects(runTestQuote(wire as never, options as never), { message: 'Invalid quote request' }, name)
    }
    // The bounds themselves are accepted.
    await runTestQuote({ ...sent, lines: Array.from({ length: 200 }, () => ({ ...line, quantity: 100000 })), codes: Array.from({ length: 20 }, () => 'x'.repeat(100)) }, { providers: 'test', testShipping: [{ label: 'x', net: '12345678.99' }] })
  })

  await t.test('writes nothing', async () => {
    await engine(true)
    const counts = async () => [await db.setting.count(), await db.activityLog.count(), await db.salesOrder.count(), JSON.stringify(await db.setting.findMany({ orderBy: { key: 'asc' } }))]
    const before = await counts()
    await runTestQuote({ ...sent, codes: ['SECRETCODE'] }, typed)
    await runCartTestQuote(basket, typed, shop())
    assert.deepEqual(await counts(), before)
  })
})
