import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { format } from 'node:util'
import { config } from 'dotenv'

import type { QuoteDeps } from '@/lib/domain/cart/quote/gather-facts'

/**
 * THE BASKET ENDPOINTS of the shop API (app/api/shop/v1/carts) against a real database, the handlers called directly. The quote's sources are
 * stand-ins given through a mock of shop-deps. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/shop-api-baskets.test.ts would have been skipped')
}

const SWITCH = 'cart_engine_enabled'
const FREE = 'cart_free_shipping_methods'
const CODE = 'ZZ-ENTERED-CODE'
const RULE_ID = 'ZZ-INTERNAL-RULE'

type Reply = { status: number; text: string; body: Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any

test('the shop API basket endpoints', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')

  let quoteDeps: () => Promise<QuoteDeps>
  mock.module('@/lib/domain/cart/quote/shop-deps', { namedExports: { shopQuoteDeps: () => quoteDeps() } })
  const logged: string[] = []
  for (const level of ['log', 'warn', 'error'] as const) mock.method(console, level, (...args: unknown[]) => void logged.push(format(...args)))

  const { db } = await import('@/lib/db')
  const providers = await import('@/lib/domain/cart/providers/test-providers')
  const { LiveSettingMissing } = await import('@/lib/domain/cart/quote/live-deps')
  const { hashShopToken, newShopToken } = await import('@/lib/domain/cart/http/service-auth')
  const carts = await import('@/app/api/shop/v1/carts/route')
  const one = await import('@/app/api/shop/v1/carts/[id]/route')
  const lines = await import('@/app/api/shop/v1/carts/[id]/lines/route')
  const quoting = await import('@/app/api/shop/v1/carts/[id]/quote/route')

  const RUN = `SHB-${process.pid}-${randomUUID().slice(0, 8)}`
  const made = { carts: [] as string[], customers: [] as string[], products: [] as string[], rates: [] as string[], currencies: [] as string[] }
  const previous = await db.setting.findMany({ where: { key: { in: [SWITCH, FREE] } } })
  const setting = async (key: string, value: string | null) => {
    await db.setting.deleteMany({ where: { key } })
    if (value !== null) await db.setting.create({ data: { key, value } })
  }
  const token = newShopToken()
  const client = await db.shopApiClient.create({ data: { name: RUN, tokenHash: hashShopToken(token) } })
  t.after(async () => {
    await db.cart.deleteMany({ where: { OR: [{ id: { in: made.carts } }, { customerId: { in: made.customers } }] } })
    await db.customer.deleteMany({ where: { id: { in: made.customers } } })
    await db.product.deleteMany({ where: { id: { in: made.products } } })
    await db.taxRate.deleteMany({ where: { id: { in: made.rates } } })
    await db.currency.deleteMany({ where: { code: { in: made.currencies } } })
    await db.shopApiClient.delete({ where: { id: client.id } })
    await db.setting.deleteMany({ where: { key: { in: [SWITCH, FREE] } } })
    for (const { key, value } of previous) await db.setting.create({ data: { key, value } })
  })

  if (!(await db.currency.findUnique({ where: { code: 'GBP' } }))) {
    await db.currency.create({ data: { code: 'GBP', name: 'GBP', symbol: 'GBP' } })
    made.currencies.push('GBP')
  }
  made.rates.push((await db.taxRate.create({ data: { name: `${RUN} gb`, rate: '0.2000', countryCode: 'gb', taxCategory: 'STANDARD', usedFor: 'BOTH' } })).id)
  const product = async (suffix: string, price: string) => {
    const row = await db.product.create({ data: { sku: `${RUN}-${suffix}`, name: `${RUN}-${suffix}`, type: 'SIMPLE', salesPriceBase: price, hsCode: '847790', countryOfOrigin: 'GB' }, select: { id: true } })
    made.products.push(row.id)
    return row.id
  }
  const cheap = await product('A', '4.9900')
  const dearer = await product('B', '12.4900')
  await setting(SWITCH, 'true')
  await setting(FREE, JSON.stringify([{
    id: 'free_shipping:1', labels: { en: 'Free', de: 'Frei', fr: 'Gratuit', es: 'Gratis' }, courierKey: null, countries: ['GB'], requires: 'none', minAmount: null, ignoreDiscounts: true,
  }]))

  const terms = { categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], originCodes: null, shippingClass: null, virtual: false }
  const deps = (over: Partial<QuoteDeps> = {}): QuoteDeps => ({
    db,
    shipping: providers.fixedShipping([{ id: 'A', label: 'Courier', courierKey: 'zz-courier', net: '3.95', dutiesIncluded: false, source: 'provider' }]),
    duty: providers.failingDuty('unconfigured'),
    balances: providers.fixedBalances([]),
    businessIds: providers.fixedBusinessId({ state: 'not_checked' }),
    catalogue: async () => ({ ok: true, value: { maps: { productIdByExternal: new Map(), categoryIdByExternal: new Map(), brandIdByExternal: new Map(), sellableProductIds: new Set<string>() }, termsByProductId: new Map([[cheap, terms], [dearer, terms]]) } }),
    rules: async () => ({ ok: true, rules: [] }),
    coupons: async (codes) => codes.map((_, index) => ({ index, state: 'not_found' })),
    roles: async () => [],
    ...over,
  })
  const use = (over: Partial<QuoteDeps> = {}) => { quoteDeps = async () => deps(over) }
  use()

  /** Every answer of the tests, to be searched at the end. */
  const answers: { kind: string; text: string }[] = []
  type Handler = (req: Request, route: { params: Promise<any> }) => Promise<Response> // eslint-disable-line @typescript-eslint/no-explicit-any
  async function call(handler: Handler, method: string, id: string | null, body?: unknown, headers: Record<string, string> = {}, kind = 'other'): Promise<Reply> {
    const res = await handler(new Request('https://ims.example.test/api/shop/v1/carts', {
      method,
      headers: { authorization: `Bearer ${token}`, 'x-api-version': '1', ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    }), { params: Promise.resolve(id === null ? {} : { id }) })
    const text = await res.text()
    answers.push({ kind, text })
    return { status: res.status, text, body: JSON.parse(text) }
  }
  const create = async (body: object = { currency: 'GBP' }) => {
    const reply = await call(carts.POST, 'POST', null, body, {}, 'create')
    assert.equal(reply.status, 201, reply.text)
    made.carts.push(reply.body.cart.id)
    return reply.body as { cart: { id: string; version: number; [key: string]: unknown }; guestToken?: string }
  }
  const guest = async () => {
    const { cart, guestToken } = await create()
    const headers = { 'x-cart-token': guestToken! }
    return {
      id: cart.id, cart, token: guestToken!, headers,
      get: () => call(one.GET, 'GET', cart.id, undefined, headers),
      patch: (body: unknown) => call(one.PATCH, 'PATCH', cart.id, body, headers),
      put: (body: unknown) => call(lines.PUT, 'PUT', cart.id, body, headers),
      quote: (body?: unknown) => call(quoting.POST, 'POST', cart.id, body, headers),
    }
  }
  const WORKED = [{ productId: cheap, quantity: 3 }, { productId: dearer, quantity: 1 }]
  /** A guest basket with the worked basket's lines, shipped to Britain with option A. */
  const filled = async (patch: object = {}) => {
    const basket = await guest()
    assert.equal((await basket.put({ version: 1, lines: WORKED })).status, 200)
    const patched = await basket.patch({ version: 2, shipTo: { country: 'GB', postcode: 'CB1 1AA' }, shippingOptionId: 'A', ...patch })
    assert.equal(patched.status, 200, patched.text)
    return basket
  }
  const stored = (id: string) => db.cart.findUniqueOrThrow({ where: { id }, include: { lines: true } })
  const errorOf = (reply: Reply) => [reply.status, reply.body.error?.code, reply.body.error?.details]

  await t.test('create, read, patch, replace lines, quote: the happy path', async () => {
    const basket = await guest()
    assert.match(basket.token, /^[0-9a-f]{64}$/)
    assert.deepEqual([basket.cart.version, basket.cart.status, basket.cart.owner, basket.cart.channel], [1, 'ACTIVE', 'guest', 'web'])
    assert.equal((await basket.get()).status, 200)
    const patched = await basket.patch({ version: 1, shipTo: { country: 'GB', postcode: 'CB1 1AA' }, codes: [CODE], contact: { name: 'Ada', email: 'ada@example.test', phone: null } })
    assert.deepEqual([patched.status, patched.body.cart.version, patched.body.cart.codes], [200, 2, [CODE]])
    const replaced = await basket.put({ version: 2, lines: WORKED })
    assert.deepEqual([replaced.status, replaced.body.cart.version, replaced.body.cart.lines], [200, 3, WORKED])
    assert.equal((await basket.patch({ version: 3, shippingOptionId: 'A' })).status, 200)
    const read = await basket.get()
    assert.deepEqual(read.body.cart.shipTo, { country: 'GB', postcode: 'CB1 1AA' })
    const before = await stored(basket.id)
    const quoted = await basket.quote({})
    assert.equal(quoted.status, 200, quoted.text)
    assert.equal(quoted.body.quote.status, 'complete', quoted.text)
    assert.equal(quoted.body.quote.totals.grandTotal, '37.69')
    assert.equal(quoted.body.quote.amountDue, '37.69')
    assert.deepEqual(quoted.body.quote.rejectedCodes, [{ index: 0, reason: 'not_found' }])
    assert.deepEqual(quoted.body.cart, read.body.cart)
    // A quote writes nothing: no version change, no new expiry. No body is as good as {}.
    assert.equal((await basket.quote()).status, 200)
    assert.deepEqual(await stored(basket.id), before)
    assert.deepEqual(errorOf(await basket.quote({ currency: 'EUR' })), [400, 'invalid', { faults: [{ field: 'body', why: 'unknown_key' }] }])
  })

  await t.test('a customer basket is asked for with X-Cart-Customer and names no customer', async () => {
    const row = await db.customer.create({ data: { firstName: RUN, lastName: 'Buyer' } })
    made.customers.push(row.id)
    const { cart, guestToken } = await create({ currency: 'GBP', customerId: row.id, channel: 'assistant' })
    assert.equal(guestToken, undefined)
    assert.deepEqual([cart.owner, cart.channel, 'customerId' in cart], ['customer', 'assistant', false])
    const headers = { 'x-cart-customer': row.id }
    assert.equal((await call(one.GET, 'GET', cart.id, undefined, headers)).status, 200)
    assert.equal((await call(lines.PUT, 'PUT', cart.id, { version: 1, lines: WORKED }, headers)).status, 200)
    assert.equal((await call(quoting.POST, 'POST', cart.id, {}, headers)).status, 200)
    for (const { text } of answers) assert.ok(!text.includes(row.id), text)
  })

  await t.test('a body is refused for its shape and its values with field and why, never with a value', async () => {
    const post = async (body: unknown) => errorOf(await call(carts.POST, 'POST', null, body))
    assert.deepEqual(await post({ currency: 'GBP', secretKey: 'x' }), [400, 'invalid', { faults: [{ field: 'body', why: 'unknown_key' }] }])
    for (const [customerId, why] of [['c'.repeat(201), 'too_long'], ['two words', 'format'], ['é', 'format'], ['', 'required'], [null, 'required'], [7, 'format'], ['no-such-customer', 'unknown']]) {
      assert.deepEqual(await post({ currency: 'GBP', customerId }), [400, 'invalid', { faults: [{ field: 'customerId', why }] }], String(customerId))
    }
    assert.deepEqual(await post({ currency: 'secret', channel: 'Secret Shop' }), [400, 'invalid', { faults: [{ field: 'currency', why: 'format' }, { field: 'channel', why: 'format' }] }])
    const basket = await guest()
    assert.deepEqual(errorOf(await basket.patch({ version: 1, customerId: 'c1' })), [400, 'invalid', { faults: [{ field: 'body', why: 'unknown_key' }] }])
    assert.deepEqual(errorOf(await basket.put({ version: 0 })), [400, 'invalid', { faults: [{ field: 'version', why: 'out_of_range' }, { field: 'lines', why: 'format' }] }])
    assert.deepEqual(errorOf(await basket.put({ version: 1, lines: [], codes: [] })), [400, 'invalid', { faults: [{ field: 'body', why: 'unknown_key' }] }])
    // A line takes productId and quantity; a price or a misspelt key is refused, not ignored.
    for (const extra of [{ price: '1.00' }, { variantId: 'v' }, { Quantity: 2 }]) {
      const reply = await basket.put({ version: 1, lines: [{ productId: cheap, quantity: 1 }, { productId: dearer, quantity: 1, ...extra }] })
      assert.deepEqual(errorOf(reply), [400, 'invalid', { faults: [{ field: 'lines.1', why: 'unknown_key' }] }], reply.text)
    }
    for (const body of [{ eori: 'GB1' }, { version: null, eori: 'GB1' }]) assert.deepEqual(errorOf(await basket.patch(body)), [400, 'invalid', { faults: [{ field: 'version', why: 'required' }] }])
    assert.deepEqual(errorOf(await basket.put({ version: '1', lines: [] })), [400, 'invalid', { faults: [{ field: 'version', why: 'format' }] }])
    assert.equal((await stored(basket.id)).version, 1)
    assert.equal((await stored(basket.id)).lines.length, 0)
  })

  await t.test('an incomplete quote is 200 with reasons and without totals, credit or amountDue', async () => {
    const basket = await guest()
    assert.equal((await basket.put({ version: 1, lines: WORKED })).status, 200)
    const reply = await basket.quote({})
    const { quote } = reply.body
    assert.deepEqual([reply.status, quote.status], [200, 'incomplete'])
    assert.ok(quote.reasons.includes('no_address'), reply.text)
    assert.ok(quote.details.length > 0 && quote.lines.length === 2)
    assert.deepEqual(['totals', 'credit', 'amountDue', 'fees', 'shipping'].filter((key) => key in quote), [])
    assert.doesNotMatch(reply.text, /grandTotal|amountDue/)
    // Duty owed and unknown: no priced shipping and no empty list of fees to add up.
    const swiss = await filled({ shipTo: { country: 'CH', postcode: '8000' } })
    const owed = await swiss.quote({})
    assert.ok(owed.body.quote.reasons.includes('duty_unavailable'), owed.text)
    assert.deepEqual(['totals', 'credit', 'amountDue', 'fees', 'shipping'].filter((key) => key in owed.body.quote), [], owed.text)
    assert.equal(owed.body.quote.shippingOptions.length > 0, true)
  })

  await t.test('a provider failure is 200 with shipping_unavailable, never a total with zero shipping', async () => {
    const basket = await filled()
    use({ shipping: providers.failingShipping('error') })
    const { body, status, text } = await basket.quote({})
    assert.deepEqual([status, body.quote.status, 'shipping' in body.quote], [200, 'incomplete', false], text)
    assert.ok(body.quote.reasons.includes('shipping_unavailable'), text)
    assert.ok(!('totals' in body.quote))
    // With the free-shipping option chosen, which does not come from the provider, the same failure is a complete quote.
    assert.equal((await basket.patch({ version: 3, shippingOptionId: 'free_shipping:1' })).status, 200)
    const free = await basket.quote({})
    assert.deepEqual([free.body.quote.status, free.body.quote.shipping?.net, free.body.quote.totals?.shippingNet], ['complete', '0.00', '0.00'], free.text)
    use()
  })

  await t.test('no answer holds the id of a rule that cannot be used', async () => {
    const basket = await filled()
    use({ rules: async () => ({ ok: false, unsupported: [{ ruleId: RULE_ID, why: 'rules_unreadable' }] }) })
    const reply = await basket.quote({})
    assert.ok(reply.body.quote.reasons.includes('unsupported_rule'), reply.text)
    assert.ok(!reply.text.includes(RULE_ID), reply.text)
    use()
  })

  await t.test('a missing setting is 503 with its name; another error is 500 without its message', async () => {
    const basket = await filled()
    quoteDeps = async () => { throw new LiveSettingMissing('cart_duty_transport_mode') }
    assert.deepEqual(errorOf(await basket.quote({})), [503, 'not_configured', { setting: 'cart_duty_transport_mode' }])
    // The settings are read only for a basket that was found.
    assert.equal((await call(quoting.POST, 'POST', 'no-such-basket', {}, basket.headers)).status, 404)
    assert.equal((await call(quoting.POST, 'POST', basket.id, {}, { 'x-cart-token': 'f'.repeat(64) })).status, 404)
    logged.length = 0
    quoteDeps = async () => { throw new Error(`secret CB1 1AA ${basket.token} ${CODE}`) }
    const reply = await basket.quote({})
    assert.deepEqual(errorOf(reply), [500, 'server_error', undefined])
    assert.doesNotMatch(reply.text, /secret|CB1/)
    assert.deepEqual(logged, ['[shop-api] unhandled error Error'])
    use()
  })

  await t.test('a stale version is 409 with the current version in the body', async () => {
    const basket = await filled()
    for (const reply of [await basket.patch({ version: 1, eori: 'GB1' }), await basket.put({ version: 2, lines: [] })]) {
      assert.deepEqual(errorOf(reply), [409, 'conflict', { currentVersion: 3 }])
    }
    assert.equal((await stored(basket.id)).version, 3)
  })

  await t.test('every call on an existing basket answers the one 404 without the right owner header, also over another basket', async () => {
    const basket = await filled()
    const other = await guest()
    const missing = await call(one.GET, 'GET', 'no-such-basket', undefined, basket.headers)
    assert.deepEqual(errorOf(missing), [404, 'not_found', undefined])
    for (const headers of [{}, other.headers, { 'x-cart-customer': 'c1' }] as Record<string, string>[]) {
      for (const reply of [
        await call(one.GET, 'GET', basket.id, undefined, headers), await call(one.PATCH, 'PATCH', basket.id, { version: 3 }, headers),
        await call(lines.PUT, 'PUT', basket.id, { version: 3, lines: [] }, headers), await call(quoting.POST, 'POST', basket.id, {}, headers),
      ]) assert.equal(reply.text, missing.text)
    }
    // A customer's basket: not for another customer, and not for a guest's token.
    const customers = await Promise.all([1, 2].map((n) => db.customer.create({ data: { firstName: RUN, lastName: `Owner ${n}` } })))
    made.customers.push(...customers.map((row) => row.id))
    const { cart } = await create({ currency: 'GBP', customerId: customers[0]!.id })
    assert.equal((await call(one.GET, 'GET', cart.id, undefined, { 'x-cart-customer': customers[0]!.id })).status, 200)
    for (const headers of [{ 'x-cart-customer': customers[1]!.id }, other.headers] as Record<string, string>[]) {
      for (const reply of [
        await call(one.GET, 'GET', cart.id, undefined, headers), await call(one.PATCH, 'PATCH', cart.id, { version: 1 }, headers),
        await call(lines.PUT, 'PUT', cart.id, { version: 1, lines: [] }, headers), await call(quoting.POST, 'POST', cart.id, {}, headers),
      ]) assert.equal(reply.text, missing.text)
    }
    assert.equal((await stored(cart.id)).version, 1)
  })

  await t.test('an expired or converted basket is read with its status; everything else is 404', async () => {
    for (const status of ['EXPIRED', 'CONVERTED'] as const) {
      const basket = await filled()
      await db.cart.update({ where: { id: basket.id }, data: { status } })
      const read = await basket.get()
      assert.deepEqual([read.status, read.body.cart.status], [200, status])
      for (const reply of [await basket.patch({ version: 3 }), await basket.put({ version: 3, lines: [] }), await basket.quote({})]) assert.equal(reply.status, 404)
    }
  })

  await t.test('no answer holds a hash, a trace, an internal key, the entered code outside cart.codes, or the guest token outside the create answer', async () => {
    assert.ok(answers.length > 40)
    const tokens = answers.filter((a) => a.kind === 'create').map((a) => JSON.parse(a.text).guestToken).filter(Boolean) as string[]
    assert.ok(tokens.length > 5)
    for (const { kind, text } of answers) {
      assert.doesNotMatch(text, /guestTokenHash|trace|customerId"\s*:\s*"|taxRateId|categoryIds|courierKey|zz-courier/)
      if (kind !== 'create') for (const given of tokens) assert.ok(!text.includes(given), text)
      const body = JSON.parse(text)
      if (body.cart) delete body.cart.codes
      assert.ok(!JSON.stringify(body).includes(CODE), text)
    }
    assert.ok(answers.some((a) => a.text.includes(CODE)), 'the walk saw a basket with the code')
  })

  await t.test('every route answers 404 while the switch is off', async () => {
    const basket = await filled()
    await setting(SWITCH, 'false')
    for (const reply of [
      await call(carts.POST, 'POST', null, { currency: 'GBP', channel: 'switched-off' }), await basket.get(), await basket.patch({ version: 3, eori: 'X' }),
      await basket.put({ version: 3, lines: [] }), await basket.quote({}),
    ]) assert.equal(reply.text, '{"error":{"code":"not_found","message":"Not found."}}')
    assert.deepEqual([await db.cart.count({ where: { channel: 'switched-off' } }), (await stored(basket.id)).version], [0, 3])
    await setting(SWITCH, 'true')
  })
})
