import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { format } from 'node:util'

import { couponFact, type DepsOptions } from '../helpers/cart-checkout-fixtures'
import { completionShop } from '../helpers/cart-completion-world'

/**
 * THE CHECKOUT ENDPOINTS of the shop API (app/api/shop/v1: carts/:id/checkout, checkouts/:id and the dummy provider's notification) against a real
 * database, the handlers called directly, the payment taken by the dummy provider. The quote's sources are the fixtures', given through a mock of
 * shop-deps. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/shop-api-checkout.test.ts would have been skipped')
}
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)
process.env.IMS_INSTANCE_ROLE = 'development'
// So that a caller of the notification has an address of its own.
process.env.TRUSTED_PROXY_IPS = '10.0.0.1'

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

const SECRET = 'zz-dummy-signing-secret'
const RAW = 'zz raw error text CB1 1AA'
const SWITCH = 'cart_engine_enabled'
const PROVIDER = 'cart_payment_provider'
const SIGNING = 'cart_dummy_payment_secret'
const TOTAL = '37.69' // two at 13.73 and 3.95 shipping, both with 20% VAT

type Reply = { status: number; text: string; body: Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any
type Handler = (req: Request, route: { params: Promise<any> }) => Promise<Response> // eslint-disable-line @typescript-eslint/no-explicit-any

test('the shop API checkout endpoints', { skip }, async (t) => {
  let options: DepsOptions = {}
  let quoteSources: () => unknown
  mock.module('@/lib/domain/cart/quote/shop-deps', { namedExports: { shopQuoteDeps: async () => quoteSources() } })

  // The dummy provider as it is, but that each `start` is recorded and, where a test asks, held until as many have been asked.
  const started: { checkoutId: string; reference: string; hint?: string; returnUrl: string | null }[] = []
  let together = 1
  let settled: (() => Promise<void>) | null = null // runs once the provider has answered, before it is applied
  const waiting: (() => void)[] = []
  const dummy = await import('@/lib/domain/cart/providers/dummy-payment')
  const real = { ...dummy }
  mock.module('@/lib/domain/cart/providers/dummy-payment', {
    namedExports: {
      ...real,
      dummyPaymentProvider: (env?: Record<string, string | undefined>) => {
        const provider = real.dummyPaymentProvider(env)
        return {
          ...provider,
          start: async (request: Parameters<typeof provider.start>[0]) => {
            if (together > 1) {
              await new Promise<void>((resolve) => {
                waiting.push(resolve)
                if (waiting.length === together) for (const go of waiting.splice(0)) go()
              })
            }
            const said = await provider.start(request)
            await settled?.()
            started.push({ checkoutId: request.checkoutId, reference: said.reference, hint: request.hint, returnUrl: request.returnUrl })
            return said
          },
        }
      },
    },
  })

  const logged: string[] = []
  for (const level of ['log', 'warn', 'error'] as const) mock.method(console, level, (...args: unknown[]) => void logged.push(format(...args)))

  const world = await completionShop()
  const { shop, item, email } = world
  const { db } = shop
  quoteSources = () => shop.deps(options)

  const { hashShopToken, newShopToken } = await import('@/lib/domain/cart/http/service-auth')
  const { LiveSettingMissing } = await import('@/lib/domain/cart/quote/live-deps')
  const { serializeSettingValue } = await import('@/lib/settings-store')
  const { startRefusal } = await import('@/lib/domain/cart/http/checkout-answers')
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const carts = await import('@/app/api/shop/v1/carts/route')
  const one = await import('@/app/api/shop/v1/carts/[id]/route')
  const lines = await import('@/app/api/shop/v1/carts/[id]/lines/route')
  const quoting = await import('@/app/api/shop/v1/carts/[id]/quote/route')
  const starting = await import('@/app/api/shop/v1/carts/[id]/checkout/route')
  const checkouts = await import('@/app/api/shop/v1/checkouts/[id]/route')
  const paying = await import('@/app/api/shop/v1/checkouts/[id]/pay/route')
  const completing = await import('@/app/api/shop/v1/checkouts/[id]/complete/route')
  const notifying = await import('@/app/api/shop/v1/payments/dummy/notify/route')

  const made = { carts: [] as string[], checkouts: [] as string[] }
  const previous = await db.setting.findMany({ where: { key: { in: [SWITCH, PROVIDER, SIGNING] } } })
  const setting = async (key: string, value: string | null) => {
    await db.setting.deleteMany({ where: { key } })
    if (value !== null) await db.setting.create({ data: { key, value } })
  }
  const token = newShopToken()
  const client = await db.shopApiClient.create({ data: { name: shop.RUN, tokenHash: hashShopToken(token) } })
  t.after(async () => {
    const orders = await world.orderIds()
    await db.cartCheckout.updateMany({ where: { salesOrderId: { in: orders } }, data: { salesOrderId: null } })
    await db.cartCheckout.deleteMany({ where: { OR: [{ cartId: { in: made.carts } }, { id: { in: made.checkouts } }] } })
    await db.cart.deleteMany({ where: { id: { in: made.carts } } })
    await db.shopApiClient.delete({ where: { id: client.id } })
    await db.activityLog.deleteMany({ where: { OR: [{ entityId: { in: made.checkouts } }, { action: 'cart_payment_unknown_reference', entityId: { contains: shop.RUN } }] } })
    await db.setting.deleteMany({ where: { key: { in: [SWITCH, PROVIDER, SIGNING] } } })
    for (const { key, value } of previous) await db.setting.create({ data: { key, value } })
    await world.cleanUp()
  })
  await setting(SWITCH, 'true')
  await setting(PROVIDER, 'dummy')
  await setting(SIGNING, serializeSettingValue(SIGNING, SECRET))

  /** Every answer of the tests, to be searched at the end. */
  const answers: string[] = []
  async function call(handler: Handler, method: string, id: string | null, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const res = await handler(new Request('https://ims.example.test/api/shop/v1/x', {
      method,
      headers: { authorization: `Bearer ${token}`, 'x-api-version': '1', ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    }), { params: Promise.resolve(id === null ? {} : { id }) })
    const text = await res.text()
    answers.push(text)
    return { status: res.status, text, body: JSON.parse(text) }
  }
  const errorOf = (reply: Reply) => [reply.status, reply.body.error?.code, reply.body.error?.details]
  const codeOf = (reply: Reply) => [reply.status, reply.body.error?.code]

  const tokens: string[] = []
  /** A guest's basket made through the API, with two of `productId`, shipped to Britain. */
  async function basket(productId: string, patch: object = {}, quantity = 2) {
    const created = await call(carts.POST, 'POST', null, { currency: 'GBP' })
    assert.equal(created.status, 201, created.text)
    answers.pop() // the one answer that holds a guest token
    const id = created.body.cart.id as string
    made.carts.push(id)
    tokens.push(created.body.guestToken)
    const headers = { 'x-cart-token': created.body.guestToken as string }
    assert.equal((await call(lines.PUT, 'PUT', id, { version: 1, lines: [{ productId, quantity }] }, headers)).status, 200)
    const patched = await call(one.PATCH, 'PATCH', id, { version: 2, shipTo: { country: 'GB', postcode: 'CB1 1AA', line1: '1 Test Lane', city: 'Cambridge' }, shippingOptionId: 'A', contact: { name: 'Ada King Lovelace', email: email(), phone: '0123' }, ...patch }, headers)
    assert.equal(patched.status, 200, patched.text)
    return { id, headers, version: 3 }
  }
  type Basket = Awaited<ReturnType<typeof basket>>
  const start = (b: Basket, body: unknown = { expectedTotal: TOTAL, expectedCurrency: 'GBP' }, headers = b.headers) => call(starting.POST, 'POST', b.id, body, headers)
  const read = (id: string, headers: Record<string, string>) => call(checkouts.GET, 'GET', id, undefined, headers)
  const pay = (id: string, headers: Record<string, string>, body?: unknown) => call(paying.POST, 'POST', id, body, headers)
  const complete = (id: string, headers: Record<string, string>, body: unknown = {}) => call(completing.POST, 'POST', id, body, headers)
  /** A basket of a product of its own, with a started checkout. */
  async function checkout(patch: object = {}) {
    const product = await item('13.73')
    const b = await basket(product.id, patch)
    const reply = await start(b)
    assert.equal(reply.status, 201, reply.text)
    made.checkouts.push(reply.body.checkout.id)
    return { ...b, checkoutId: reply.body.checkout.id as string, productId: product.id }
  }
  const row = (id: string) => db.cartCheckout.findUniqueOrThrow({ where: { id } })
  const ordersOf = (productId: string) => db.salesOrder.findMany({
    where: { lines: { some: { productId } } }, include: { lines: true, allocations: true, payments: true },
  })

  const signed = (body: object | string, secret = SECRET) => {
    const raw = typeof body === 'string' ? body : JSON.stringify(body)
    return { raw, signature: createHmac('sha256', secret).update(raw).digest('hex') }
  }
  let address = 0
  /** A notification, each from an address of its own unless one is given. */
  async function notify(body: object | string, more: { secret?: string; ip?: string; headers?: Record<string, string> } = {}) {
    const { raw, signature } = signed(body, more.secret)
    const res = await notifying.POST(new Request('https://ims.example.test/api/shop/v1/payments/dummy/notify', {
      method: 'POST', body: raw,
      headers: { [real.DUMMY_SIGNATURE_HEADER]: signature, 'x-forwarded-for': more.ip ?? `192.0.2.${++address}`, ...more.headers },
    }))
    const text = await res.text()
    answers.push(text)
    return { status: res.status, text, retryAfter: res.headers.get('retry-after'), cache: res.headers.get('cache-control') }
  }
  const authorised = (checkoutId: string, over: object = {}) => ({ reference: `dummy_${checkoutId}`, state: 'authorised', amount: TOTAL, currency: 'GBP', ...over })

  await t.test('basket to order, end to end', async () => {
    const product = await item('13.73')
    const b = await basket(product.id)
    const quoted = await call(quoting.POST, 'POST', b.id, {}, b.headers)
    assert.equal(quoted.body.quote.amountDue, TOTAL, quoted.text)
    const begun = await start(b)
    assert.equal(begun.status, 201, begun.text)
    const { id, holdExpiresAt, ...rest } = begun.body.checkout
    assert.deepEqual(rest, { status: 'STARTED', cartId: b.id, cartVersion: 3, amountDue: TOTAL, currency: 'GBP', orderNumber: null, resumed: false })
    assert.ok(Date.parse(holdExpiresAt) > Date.now())
    assert.deepEqual([begun.body.quote.status, begun.body.quote.amountDue, 'trace' in begun.body.quote], ['complete', TOTAL, false])
    // Repeated: the same checkout.
    const again = await start(b)
    assert.deepEqual([again.status, again.body.checkout.id, again.body.checkout.resumed], [201, id, true], again.text)
    assert.deepEqual(errorOf(await complete(id, b.headers)), [409, 'not_paid', undefined])
    const paid = await pay(id, b.headers, { returnUrl: 'https://shop.example.test/back?order=zz-return' })
    assert.deepEqual([paid.status, paid.body], [200, { status: 'PAID', redirectUrl: null }])
    const waitingForOrder = await read(id, b.headers)
    assert.deepEqual([waitingForOrder.body.checkout.status, waitingForOrder.body.checkout.orderNumber], ['PAID', null])
    assert.deepEqual(Object.keys(waitingForOrder.body.checkout).sort(), ['amountDue', 'cartId', 'cartVersion', 'currency', 'holdExpiresAt', 'id', 'orderNumber', 'status'])

    const done = await complete(id, b.headers)
    assert.equal(done.status, 200, done.text)
    const { orderNumber } = done.body
    assert.deepEqual(done.body, { orderNumber, replayed: false })
    const repeated = await complete(id, b.headers, undefined)
    assert.deepEqual([repeated.status, repeated.body], [200, { orderNumber, replayed: true }])
    const finished = await read(id, b.headers)
    assert.deepEqual([finished.body.checkout.status, finished.body.checkout.orderNumber], ['COMPLETED', orderNumber])

    const orders = await ordersOf(product.id)
    assert.equal(orders.length, 1)
    const order = orders[0]!
    assert.equal(order.orderNumber, orderNumber)
    assert.deepEqual([order.totalForeign.toFixed(2), order.taxForeign.toFixed(2), order.shippingForeign.toFixed(2), order.currency], [TOTAL, '6.28', '3.95', 'GBP'])
    assert.deepEqual([order.paidAt !== null, order.paymentMethod, order.payments.map((p) => [p.amount.toFixed(2), p.reference])], [true, 'dummy', [[TOTAL, `dummy_${id}`]]])
    const shipping = order.shippingAddress as Record<string, string>
    assert.deepEqual([shipping.firstName, shipping.lastName, shipping.line1, shipping.city, shipping.postcode, shipping.country], ['Ada King', 'Lovelace', '1 Test Lane', 'Cambridge', 'CB1 1AA', 'GB'])
    assert.deepEqual(order.lines.map((l) => [l.productId, Number(l.qty), l.totalForeign.toFixed(2)]), [[product.id, 2, '27.46']])
    assert.deepEqual(order.allocations.map((a) => [a.productId, Number(a.qty)]), [[product.id, 2]])
    assert.equal((await db.cart.findUniqueOrThrow({ where: { id: b.id } })).status, 'CONVERTED')
    assert.equal(await db.cartStockHold.count({ where: { checkoutId: id } }), 0, 'the hold is gone')
    assert.equal((await db.stockLevel.findFirstOrThrow({ where: { productId: product.id } })).reservedQty.toFixed(0), '2')
    const billing = order.billingAddress as Record<string, string>
    assert.deepEqual([billing.line1, billing.city, billing.postcode, billing.country], ['1 Test Lane', 'Cambridge', 'CB1 1AA', 'GB'])
    const customer = await db.customer.findUniqueOrThrow({ where: { id: order.customerId! } })
    assert.match(customer.email!, new RegExp(`${shop.RUN.toLowerCase()}@example\\.test$`))
    assert.deepEqual([order.customerName, order.customerEmail], ['Ada King Lovelace', customer.email])
    // A paid checkout is not paid again.
    assert.deepEqual(errorOf(await pay(id, b.headers)), [409, 'already_paid', { checkoutId: id }])
  })

  await t.test('checkout with a stale total is 409 with the new quote and no checkout; an incomplete one has no totals', async () => {
    const b = await basket((await item('13.73')).id)
    const changed = await start(b, { expectedTotal: '1.00', expectedCurrency: 'GBP' })
    assert.deepEqual(codeOf(changed), [409, 'total_changed'], changed.text)
    assert.deepEqual([changed.body.error.details.quote.status, changed.body.error.details.quote.amountDue, 'trace' in changed.body.error.details.quote], ['complete', TOTAL, false])
    assert.deepEqual(codeOf(await start(b, { expectedTotal: TOTAL, expectedCurrency: 'EUR' })), [409, 'total_changed'])
    options = { shippingNet: false }
    const incomplete = await start(b)
    options = {}
    assert.deepEqual(codeOf(incomplete), [409, 'incomplete'], incomplete.text)
    const { quote } = incomplete.body.error.details
    assert.equal(quote.status, 'incomplete')
    assert.deepEqual(['totals', 'credit', 'amountDue', 'fees', 'shipping'].filter((key) => key in quote), [])
    assert.equal(await db.cartCheckout.count({ where: { cartId: b.id } }), 0)
  })

  await t.test('an IOSS basket is started', async () => {
    const b = await basket((await item('13.73')).id, { shipTo: { country: 'DE', line1: '1 Test Street', city: 'Town', postcode: '10115' } })
    options = { overrides: { dutyConfig: { ddpCountries: [], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' }, euFeeConfig: {} } }
    const quoted = await call(quoting.POST, 'POST', b.id, {}, b.headers)
    assert.deepEqual([quoted.body.quote.status, quoted.body.quote.treatment?.scheme], ['complete', 'eu_ioss'], quoted.text)
    const reply = await start(b, { expectedTotal: quoted.body.quote.amountDue, expectedCurrency: 'GBP' })
    options = {}
    assert.deepEqual([reply.status, reply.body.checkout?.status, reply.body.checkout?.amountDue], [201, 'STARTED', quoted.body.quote.amountDue], reply.text)
    assert.equal(await db.cartCheckout.count({ where: { cartId: b.id } }), 1)
  })

  await t.test('a set-up the invoice needs is missing: 422, and nothing about the set-up is told', async () => {
    const b = await basket((await item('13.73')).id, { shipTo: { country: 'DE', line1: '1 Test Street', city: 'Town', postcode: '10115' } })
    const account = await db.setting.findUniqueOrThrow({ where: { key: 'xero_eu_vat_ioss_account' } })
    await db.setting.delete({ where: { key: account.key } })
    try {
      options = { overrides: { dutyConfig: { ddpCountries: [], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' }, euFeeConfig: {} } }
      const quoted = await call(quoting.POST, 'POST', b.id, {}, b.headers)
      assert.equal(quoted.body.quote.treatment?.scheme, 'eu_ioss', quoted.text)
      const reply = await start(b, { expectedTotal: quoted.body.quote.amountDue, expectedCurrency: 'GBP' })
      assert.deepEqual(errorOf(reply), [422, 'cross_border_not_supported', { scheme: 'eu_ioss', deliveryTerms: 'DDP' }], reply.text)
      assert.equal(reply.body.error.message, 'Baskets for this destination and delivery terms cannot be checked out at the moment.')
      assert.equal(await db.cartCheckout.count({ where: { cartId: b.id } }), 0)
    } finally {
      options = {}
      await db.setting.create({ data: { key: account.key, value: account.value } })
      await db.activityLog.deleteMany({ where: { action: 'cart_checkout_not_started_vat' } })
    }
  })

  await t.test('the other refusals of a start', async () => {
    const product = await item('13.73')
    const nameless = await basket(product.id, { contact: { name: null, email: null, phone: null } })
    assert.deepEqual(errorOf(await start(nameless)), [422, 'contact_missing', { missing: ['contact.name', 'contact.email'] }])

    const scarce = await item('13.73', 1)
    const short = await start(await basket(scarce.id))
    assert.deepEqual(errorOf(short), [409, 'out_of_stock', { shortages: [{ productId: scarce.id, available: '1', lineIndexes: [0] }] }])

    const b = await checkout()
    await db.cartCheckout.update({ where: { id: b.checkoutId }, data: { status: 'PAYMENT_PENDING' } })
    assert.deepEqual(errorOf(await start(b)), [409, 'checkout_in_progress', { status: 'PAYMENT_PENDING', checkoutId: b.checkoutId }])
    assert.deepEqual(errorOf(await call(lines.PUT, 'PUT', b.id, { version: 3, lines: [] }, b.headers)), [409, 'checkout_in_progress', { status: 'PAYMENT_PENDING', checkoutId: b.checkoutId }])
    await db.cartCheckout.update({ where: { id: b.checkoutId }, data: { needsAttentionAt: new Date(), lastErrorCode: 'payment_mismatch' } })
    const reviewed = await start(b)
    assert.deepEqual(errorOf(reviewed), [409, 'payment_under_review', { checkoutId: b.checkoutId }])
    assert.doesNotMatch(reviewed.text, /payment_mismatch/)

    const moving = await basket(product.id)
    let version = 3
    options = { whilePricing: async () => { await db.cart.update({ where: { id: moving.id }, data: { version: ++version } }) } }
    const changed = await start(moving)
    options = {}
    assert.deepEqual(errorOf(changed), [409, 'basket_changed', { currentVersion: 5 }], changed.text)
  })

  await t.test('a missing setting is 503 with its name; another error is 500 without its text', async () => {
    const b = await basket((await item('13.73')).id)
    const sources = quoteSources
    quoteSources = () => { throw new LiveSettingMissing('cart_duty_transport_mode') }
    assert.deepEqual(errorOf(await start(b)), [503, 'not_configured', { setting: 'cart_duty_transport_mode' }])
    logged.length = 0
    quoteSources = () => { throw new Error(RAW) }
    const broken = await start(b)
    quoteSources = sources
    assert.deepEqual(errorOf(broken), [500, 'server_error', undefined])
    assert.deepEqual(logged, ['[shop-api] unhandled error Error'])
  })

  await t.test('values are refused with field and why, and unknown keys', async () => {
    const b = await checkout()
    const faults = (list: [string, string][]) => [400, 'invalid', { faults: list.map(([field, why]) => ({ field, why })) }]
    assert.deepEqual(errorOf(await start(b, { expectedTotal: 37.69, expectedCurrency: 'GBP' })), faults([['expectedTotal', 'format']]))
    assert.deepEqual(errorOf(await start(b, {})), faults([['expectedTotal', 'required'], ['expectedCurrency', 'required']]))
    assert.deepEqual(errorOf(await start(b, { expectedTotal: '37,69', expectedCurrency: 'gbp' })), faults([['expectedTotal', 'format'], ['expectedCurrency', 'format']]))
    assert.deepEqual(errorOf(await start(b, { expectedTotal: '1'.repeat(41), expectedCurrency: 'GBP' })), faults([['expectedTotal', 'too_long']]))
    for (const reply of [await start(b, { expectedTotal: TOTAL, expectedCurrency: 'GBP', total: '1' }), await pay(b.checkoutId, b.headers, { card: '4111' }), await complete(b.checkoutId, b.headers, { force: true })]) {
      assert.deepEqual(errorOf(reply), faults([['body', 'unknown_key']]))
    }
    const refused: [unknown, string][] = [
      ['http://shop.example.test/back', 'format'], ['https://user:pass@shop.example.test/', 'format'], ['https://user@shop.example.test/', 'format'],
      ['javascript:alert(1)', 'format'], ['shop.example.test/back', 'format'], ['https:shop.example.test', 'format'], ['https://shop.example.test/a b', 'format'],
      ['', 'format'], [7, 'format'], ['http://localhost.example.test/', 'format'], [`https://shop.example.test/${'a'.repeat(2000)}`, 'too_long'],
    ]
    for (const [returnUrl, why] of refused) assert.deepEqual(errorOf(await pay(b.checkoutId, b.headers, { returnUrl })), faults([['returnUrl', why]]), String(returnUrl).slice(0, 60))
    assert.deepEqual(errorOf(await pay(b.checkoutId, b.headers, { hint: 7 })), faults([['hint', 'format']]))
    assert.deepEqual(errorOf(await pay(b.checkoutId, b.headers, { hint: 'x'.repeat(65) })), faults([['hint', 'too_long']]))
    assert.equal((await row(b.checkoutId)).status, 'STARTED')
    // With the dummy provider a shop on the developer's own machine may be returned to.
    assert.equal((await pay(b.checkoutId, b.headers, { returnUrl: 'http://localhost:3000/back' })).status, 200)
    assert.equal(started.at(-1)!.returnUrl, 'http://localhost:3000/back')
    // With no provider it may not.
    const c = await checkout()
    await setting(PROVIDER, null)
    assert.deepEqual(errorOf(await pay(c.checkoutId, c.headers, { returnUrl: 'http://localhost:3000/back' })), faults([['returnUrl', 'format']]))
    assert.deepEqual(errorOf(await pay(c.checkoutId, c.headers)), [503, 'payment_not_configured', { reason: 'no_provider' }])
    // The hint is the dummy provider's: with another, or none, it is not judged.
    for (const hint of [7, 'x'.repeat(65)]) assert.deepEqual(errorOf(await pay(c.checkoutId, c.headers, { hint })), [503, 'payment_not_configured', { reason: 'no_provider' }])
    await setting(PROVIDER, 'dummy')
  })

  await t.test('pay with hint fail leaves no order', async () => {
    const b = await checkout()
    const paid = await pay(b.checkoutId, b.headers, { hint: 'fail' })
    assert.deepEqual([paid.status, paid.body], [200, { status: 'FAILED', redirectUrl: null }])
    assert.equal(started.at(-1)!.hint, 'fail')
    assert.deepEqual(codeOf(await complete(b.checkoutId, b.headers)), [409, 'not_paid'])
    assert.deepEqual(await ordersOf(b.productId), [])
    assert.equal((await read(b.checkoutId, b.headers)).body.checkout.status, 'FAILED')
  })

  await t.test('pay pending, then a signed notification, then complete creates one order', async () => {
    const b = await checkout()
    const paid = await pay(b.checkoutId, b.headers, { hint: 'pending' })
    assert.deepEqual([paid.status, paid.body], [200, { status: 'PAYMENT_PENDING', redirectUrl: null }])
    assert.deepEqual(codeOf(await complete(b.checkoutId, b.headers)), [409, 'not_paid'])
    const bad = await notify(authorised(b.checkoutId), { secret: 'another' })
    assert.deepEqual([bad.status, bad.text, bad.cache], [400, 'done', 'no-store'])
    assert.equal((await row(b.checkoutId)).status, 'PAYMENT_PENDING')
    // Whatever the setting says now, the notification reaches the provider that took the payment.
    for (const value of [null, 'other']) {
      await setting(PROVIDER, value)
      assert.deepEqual([(await notify(authorised(b.checkoutId))).status, (await row(b.checkoutId)).status], [200, 'PAID'], String(value))
    }
    await setting(PROVIDER, 'dummy')
    const done = await complete(b.checkoutId, b.headers)
    assert.equal(done.status, 200, done.text)
    assert.deepEqual([(await notify(authorised(b.checkoutId))).status, (await ordersOf(b.productId)).length], [200, 1])
  })

  await t.test('a provider that does not answer is 503, and the payment stays pending', async () => {
    const b = await checkout()
    await db.cartCheckout.update({ where: { id: b.checkoutId }, data: { status: 'PAYMENT_PENDING', paymentProvider: 'dummy', paymentReference: `dummy_forgotten_${randomUUID()}` } })
    assert.deepEqual(errorOf(await pay(b.checkoutId, b.headers)), [503, 'provider_unreachable', undefined])
    assert.equal((await row(b.checkoutId)).status, 'PAYMENT_PENDING')
  })

  await t.test('a stale or an expired checkout is 409 with what the service says of it', async () => {
    const b = await checkout()
    await db.cart.update({ where: { id: b.id }, data: { version: 4 } })
    assert.deepEqual(errorOf(await pay(b.checkoutId, b.headers)), [409, 'stale', { checkoutVersion: 3, currentVersion: 4 }])
    const c = await checkout()
    const holdExpiresAt = new Date(Date.now() - 1000)
    await db.cartCheckout.update({ where: { id: c.checkoutId }, data: { holdExpiresAt } })
    assert.deepEqual(errorOf(await pay(c.checkoutId, c.headers)), [409, 'expired', { holdExpiresAt: holdExpiresAt.toISOString() }])
  })

  await t.test('a checkout that staff hold or have settled is payment_under_review, without its flag', async () => {
    const review = async (b: Awaited<ReturnType<typeof checkout>>) => {
      const before = await row(b.checkoutId)
      for (const reply of [await read(b.checkoutId, b.headers), await pay(b.checkoutId, b.headers), await complete(b.checkoutId, b.headers)]) {
        assert.deepEqual(errorOf(reply), [409, 'payment_under_review', { checkoutId: b.checkoutId }], `${before.status} ${reply.text}`)
        assert.doesNotMatch(reply.text, /payment_overdue|payment_mismatch|completion_failed|duplicate_payment/)
      }
      assert.equal((await row(b.checkoutId)).status, before.status)
    }
    const flags = { needsAttentionAt: new Date() }
    // Settled by hand: its status says nothing to the caller, who must not pay again.
    const settled = await checkout()
    await db.cartCheckout.update({ where: { id: settled.checkoutId }, data: { status: 'CANCELLED', settledByHandAt: new Date() } })
    await review(settled)
    const overdue = await checkout()
    await db.cartCheckout.update({ where: { id: overdue.checkoutId }, data: { status: 'PAYMENT_PENDING', paymentProvider: 'dummy', paymentReference: `dummy_${overdue.checkoutId}`, lastErrorCode: 'payment_overdue', ...flags } })
    await db.cartCheckout.update({ where: { id: overdue.checkoutId }, data: { paymentReference: `dummy_forgotten_${overdue.checkoutId}` } })
    await review(overdue)
    const mismatch = await checkout()
    await db.cartCheckout.update({ where: { id: mismatch.checkoutId }, data: { status: 'PAID', paidAt: new Date(), lastErrorCode: 'payment_mismatch', ...flags } })
    await review(mismatch)
    // The notification of such a checkout says the same word as any other.
    const word = await notify(authorised(mismatch.checkoutId, { reference: (await row(overdue.checkoutId)).paymentReference! }))
    assert.deepEqual([word.status, word.text], [200, 'done'])
    // With an order, the order is what the caller is told of, flagged or not.
    const made = await checkout()
    assert.equal((await pay(made.checkoutId, made.headers)).status, 200)
    const done = await complete(made.checkoutId, made.headers)
    await db.cartCheckout.update({ where: { id: made.checkoutId }, data: { lastErrorCode: 'capture_failed', ...flags } })
    assert.equal((await read(made.checkoutId, made.headers)).body.checkout.orderNumber, done.body.orderNumber)
    assert.deepEqual((await complete(made.checkoutId, made.headers)).body, { orderNumber: done.body.orderNumber, replayed: true })
  })

  await t.test('a completion that fails is 503 and asks to be tried again, without its text', async () => {
    const b = await checkout()
    assert.equal((await pay(b.checkoutId, b.headers)).status, 200)
    // A total the lines cannot add up to: the invoice refuses, and the order goes with it.
    const { frozenQuote } = await row(b.checkoutId)
    await db.cartCheckout.update({ where: { id: b.checkoutId }, data: { frozenQuote: { ...(frozenQuote as object), amountDue: '999.00' } } })
    const failed = await complete(b.checkoutId, b.headers)
    await db.cartCheckout.update({ where: { id: b.checkoutId }, data: { frozenQuote: frozenQuote as object } })
    assert.deepEqual(errorOf(failed), [503, 'failed', undefined])
    assert.equal((await complete(b.checkoutId, b.headers)).status, 200)
  })

  await t.test('M1: a completed checkout whose order is gone is order_gone, for reading, completing and paying', async () => {
    const b = await checkout()
    assert.equal((await pay(b.checkoutId, b.headers)).status, 200)
    assert.equal((await complete(b.checkoutId, b.headers)).status, 200)
    await db.cartCheckout.update({ where: { id: b.checkoutId }, data: { salesOrderId: null } })
    for (const reply of [await read(b.checkoutId, b.headers), await complete(b.checkoutId, b.headers), await pay(b.checkoutId, b.headers)]) assert.deepEqual(errorOf(reply), [409, 'order_gone', undefined], reply.text)
  })

  await t.test('M3: a payment that ends PAID on a flagged checkout answers as GET does', async () => {
    // The flag is set while the provider is asked, so the payment ends PAID and flagged: the priced input is gone.
    const c = await checkout()
    settled = async () => { await db.cartCheckout.update({ where: { id: c.checkoutId }, data: { needsAttentionAt: new Date(), lastErrorCode: 'input_gone' } }) }
    const paid = await pay(c.checkoutId, c.headers)
    settled = null
    assert.equal((await row(c.checkoutId)).status, 'PAID')
    assert.deepEqual(errorOf(paid), [409, 'payment_under_review', { checkoutId: c.checkoutId }], paid.text)
    assert.equal(paid.text, (await read(c.checkoutId, c.headers)).text)
  })

  await t.test('M4: a live checkout with any flag stops a start as under review', async () => {
    for (const [status, code] of [['PAYMENT_PENDING', 'payment_overdue'], ['PAID', 'completion_failed'], ['PAID', 'input_gone']] as const) {
      const b = await checkout()
      await db.cartCheckout.update({ where: { id: b.checkoutId }, data: { status, needsAttentionAt: new Date(), lastErrorCode: code } })
      const reply = await start(b)
      assert.deepEqual(errorOf(reply), [409, 'payment_under_review', { checkoutId: b.checkoutId }], `${status} ${code} ${reply.text}`)
      // What blocks the basket's own writes is unchanged.
      assert.deepEqual(codeOf(await call(lines.PUT, 'PUT', b.id, { version: 3, lines: [] }, b.headers)), [409, 'checkout_in_progress'])
    }
  })

  await t.test('M10: a payment of another provider than the configured one is a pending answer with no address', async () => {
    const b = await checkout()
    assert.equal((await pay(b.checkoutId, b.headers, { hint: 'pending' })).status, 200)
    await setting(PROVIDER, null)
    const reply = await pay(b.checkoutId, b.headers)
    await setting(PROVIDER, 'dummy')
    assert.deepEqual([reply.status, reply.body], [200, { status: 'PAYMENT_PENDING', redirectUrl: null }])
  })

  await t.test('M15: an export basket to order', async () => {
    const product = await item('20.00')
    options = { overrides: { dutyConfig: { ddpCountries: [], includeHandling: true, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' } } }
    const b = await basket(product.id, { shipTo: { country: 'US', state: 'NY', postcode: '10001', line1: '2 Far Road', city: 'New York' } })
    const quoted = await call(quoting.POST, 'POST', b.id, {}, b.headers)
    const { amountDue, treatment, status } = quoted.body.quote
    assert.deepEqual([status, treatment?.scheme, amountDue], ['complete', 'export', '43.95'], quoted.text)
    const begun = await start(b, { expectedTotal: amountDue, expectedCurrency: 'GBP' })
    assert.equal(begun.status, 201, begun.text)
    options = {}
    const id = begun.body.checkout.id as string
    made.checkouts.push(id)
    assert.deepEqual((await pay(id, b.headers)).body, { status: 'PAID', redirectUrl: null })
    const done = await complete(id, b.headers)
    assert.equal(done.status, 200, done.text)
    const [order] = await ordersOf(product.id)
    assert.deepEqual([order!.orderNumber, order!.totalForeign.toFixed(2), order!.taxForeign.toFixed(2), (order!.shippingAddress as Record<string, string>).country], [done.body.orderNumber, '43.95', '0.00', 'US'])
  })

  await t.test('M16: store credit, a kit that cannot be put together and a missing exchange rate', async () => {
    const product = await item('13.73')
    const credit = await basket(product.id, { codes: ['GIFT'] })
    options = { coupons: [couponFact(0, 'store_credit', '30.00')], balances: [{ index: 0, balance: '30.00', currency: 'GBP' }] }
    const quoted = await call(quoting.POST, 'POST', credit.id, {}, credit.headers)
    const refused = await start(credit, { expectedTotal: quoted.body.quote.amountDue, expectedCurrency: 'GBP' })
    options = {}
    assert.deepEqual(errorOf(refused), [422, 'store_credit_not_supported', { creditTotal: '30.00' }], refused.text)

    const paying = await checkout()
    const { frozenQuote } = await row(paying.checkoutId)
    await db.cartCheckout.update({ where: { id: paying.checkoutId }, data: { frozenQuote: { ...(frozenQuote as { credit: object }), credit: { ...(frozenQuote as { credit: object }).credit, total: '1.00' } } } })
    assert.deepEqual(errorOf(await pay(paying.checkoutId, paying.headers)), [503, 'payment_not_configured', { reason: 'store_credit' }])

    const outer = await item('13.73', 0, { type: 'KIT' })
    const inner = await item('13.73', 0, { type: 'KIT' })
    await db.productComponent.createMany({ data: [{ productId: inner.id, componentId: outer.id, qty: '1' }, { productId: outer.id, componentId: inner.id, qty: '1' }] })
    const kit = await basket(outer.id)
    const price = (await call(quoting.POST, 'POST', kit.id, {}, kit.headers)).body.quote.amountDue
    assert.deepEqual(errorOf(await start(kit, { expectedTotal: price, expectedCurrency: 'GBP' })), [422, 'kit_not_usable', { lineIndexes: [0] }])
    await db.productComponent.deleteMany({ where: { productId: { in: [outer.id, inner.id] } } })

    // No route reaches this one: without a rate no line is priced, and the start answers `incomplete`. So the translation alone.
    const said = startRefusal({ ok: false, code: 'no_exchange_rate', message: 'm', details: { currency: 'EUR' } })
    assert.deepEqual([said.status, said.code, JSON.parse(JSON.stringify(said.details))], [422, 'no_exchange_rate', { currency: 'EUR' }])
  })

  await t.test('M12: an erased customer\'s completed checkout answers the 404', async () => {
    const customer = await db.customer.create({ data: { email: email(), firstName: 'Ada', lastName: 'Lovelace' }, select: { id: true } })
    world.customers.push(customer.id)
    const product = await item('13.73')
    const created = await call(carts.POST, 'POST', null, { currency: 'GBP', customerId: customer.id })
    assert.equal(created.status, 201, created.text)
    const id = created.body.cart.id as string
    made.carts.push(id)
    const headers = { 'x-cart-customer': customer.id }
    assert.equal((await call(lines.PUT, 'PUT', id, { version: 1, lines: [{ productId: product.id, quantity: 2 }] }, headers)).status, 200)
    assert.equal((await call(one.PATCH, 'PATCH', id, { version: 2, shipTo: { country: 'GB', postcode: 'CB1 1AA', line1: '1 Test Lane', city: 'Cambridge' }, shippingOptionId: 'A', contact: { name: 'Ada Lovelace', email: email() } }, headers)).status, 200)
    const begun = await start({ id, headers: headers as unknown as Basket['headers'], version: 3 })
    assert.equal(begun.status, 201, begun.text)
    const checkoutId = begun.body.checkout.id as string
    made.checkouts.push(checkoutId)
    assert.equal((await pay(checkoutId, headers)).status, 200)
    assert.equal((await complete(checkoutId, headers)).status, 200)
    const erased = await eraseCustomerPersonalData(customer.id, { trigger: 'ON_REQUEST', userId: null })
    assert.equal((await db.customer.findUniqueOrThrow({ where: { id: customer.id } })).gdprAnonymisedAt !== null, true, JSON.stringify(erased))
    const missing = await read('no-such-checkout', headers)
    for (const reply of [await read(checkoutId, headers), await pay(checkoutId, headers), await complete(checkoutId, headers)]) assert.equal(reply.text, missing.text)
  })

  await t.test('another owner, an unknown id and a basket that is gone answer one 404 on every checkout route', async () => {
    const mine = await checkout()
    const other = await checkout()
    const gone = await checkout()
    await db.cart.delete({ where: { id: gone.id } })
    assert.equal((await row(gone.checkoutId)).cartId, null)
    const missing = await read('no-such-checkout', mine.headers)
    assert.deepEqual(errorOf(missing), [404, 'not_found', undefined])
    const cases: [string, Record<string, string>][] = [
      [mine.checkoutId, other.headers], [mine.checkoutId, { 'x-cart-customer': 'c1' }], [mine.checkoutId, {}], ['no-such-checkout', mine.headers],
      ['a'.repeat(300), mine.headers], [gone.checkoutId, gone.headers],
    ]
    for (const [id, headers] of cases) {
      for (const reply of [await read(id, headers), await pay(id, headers), await complete(id, headers)]) assert.equal(reply.text, missing.text, id)
    }
    assert.equal((await row(mine.checkoutId)).status, 'STARTED')
    // And the start of another's basket is the basket's 404.
    const basketMissing = await call(one.GET, 'GET', 'no-such-basket', undefined, mine.headers)
    for (const [b, headers] of [[mine, other.headers], [mine, {}], [gone, gone.headers]] as const) {
      assert.equal((await start(b, undefined, headers as Basket['headers'])).text, basketMissing.text)
    }
  })

  await t.test('the pay route called twice at once takes one payment', async () => {
    const b = await checkout()
    const before = started.length
    const payments = real.dummyPaymentCount()
    together = 2
    const replies = await Promise.all([pay(b.checkoutId, b.headers), pay(b.checkoutId, b.headers)])
    together = 1
    assert.deepEqual(replies.map((reply) => [reply.status, reply.body.status]), [[200, 'PAID'], [200, 'PAID']], replies.map((reply) => reply.text).join())
    const asked = started.slice(before)
    assert.equal(asked.length, 2, 'both were at the provider together')
    assert.deepEqual([...new Set(asked.map((ask) => ask.reference))], [`dummy_${b.checkoutId}`])
    assert.equal(real.dummyPaymentCount(), payments + 1, 'the provider holds one payment more')
    assert.equal((await row(b.checkoutId)).status, 'PAID')
    const results = await Promise.all([complete(b.checkoutId, b.headers), complete(b.checkoutId, b.headers)])
    assert.deepEqual(results.map((reply) => reply.status), [200, 200], results.map((reply) => reply.text).join())
    const orders = await ordersOf(b.productId)
    assert.deepEqual([orders.length, orders[0]!.payments.length], [1, 1])
  })

  await t.test('the notification: unknown reference, unreadable bodies, and a limit for each sender', async () => {
    const unknown = await notify({ reference: `dummy_nobody_${shop.RUN}`, state: 'authorised', amount: '1.00', currency: 'GBP' })
    assert.deepEqual([unknown.status, unknown.text], [404, 'done'])
    assert.equal(await db.activityLog.count({ where: { action: 'cart_payment_unknown_reference', description: { contains: shop.RUN } } }), 1)
    for (const body of ['not json', '', JSON.stringify({ state: 'authorised' }), 'x'.repeat(130 * 1024)]) {
      const reply = await notify(body)
      assert.deepEqual([reply.status, reply.text], [400, 'done'], body.slice(0, 20))
    }
    // The bytes as they arrived are verified: a byte order mark is part of what was signed, and the text read of the body would have dropped it.
    const b = await checkout()
    assert.equal((await pay(b.checkoutId, b.headers, { hint: 'pending' })).status, 200)
    assert.equal((await notify(`\uFEFF${JSON.stringify(authorised(b.checkoutId))}`)).status, 200)
    let last = await notify('noise', { ip: '198.51.100.7' })
    for (let sent = 1; sent < 200 && last.status !== 429; sent++) last = await notify('noise', { ip: '198.51.100.7' })
    assert.deepEqual([last.status, last.text, Number(last.retryAfter) > 0], [429, 'done', true])
    // Another sender is heard.
    assert.deepEqual([(await notify(authorised(b.checkoutId), { ip: '198.51.100.8' })).status, (await row(b.checkoutId)).status], [200, 'PAID'])
  })

  await t.test('every route, the notification included, answers 404 while the switch is off', async () => {
    const b = await checkout()
    assert.equal((await pay(b.checkoutId, b.headers, { hint: 'pending' })).status, 200)
    await setting(SWITCH, 'false')
    for (const reply of [await start(b), await read(b.checkoutId, b.headers), await pay(b.checkoutId, b.headers), await complete(b.checkoutId, b.headers)]) {
      assert.equal(reply.text, '{"error":{"code":"not_found","message":"Not found."}}')
    }
    const told = await notify(authorised(b.checkoutId))
    assert.deepEqual([told.status, told.text], [404, 'done'])
    await setting(SWITCH, 'true')
    assert.equal((await row(b.checkoutId)).status, 'PAYMENT_PENDING')
  })

  await t.test('the notification answers 404 on a production instance, and on one that does not say what it is', async () => {
    const b = await checkout()
    assert.equal((await pay(b.checkoutId, b.headers, { hint: 'pending' })).status, 200)
    for (const role of ['production', 'prodution', '', undefined]) {
      if (role === undefined) delete process.env.IMS_INSTANCE_ROLE
      else process.env.IMS_INSTANCE_ROLE = role
      const told = await notify(authorised(b.checkoutId))
      assert.deepEqual([told.status, told.text], [404, 'done'], String(role))
    }
    process.env.IMS_INSTANCE_ROLE = 'development'
    assert.equal((await row(b.checkoutId)).status, 'PAYMENT_PENDING')
  })

  await t.test('no answer, log line or activity entry holds a secret, a token, a return address or an error\'s text', async () => {
    assert.ok(answers.length > 80)
    for (const text of answers) {
      assert.ok(!text.includes(SECRET) && !text.includes(RAW) && !text.includes('zz-return') && !text.includes(token), text)
      for (const given of tokens) assert.ok(!text.includes(given) && !text.includes(hashShopToken(given)), text)
      assert.doesNotMatch(text, /guestTokenHash|tokenHash|frozenInput|frozenQuote|paymentReference|lastErrorCode|captureState|completeAttempts|salesOrderId|orderId|dummy_/)
    }
    const activity = await db.activityLog.findMany({ select: { description: true, metadata: true } })
    for (const text of [...logged, JSON.stringify(activity)]) {
      assert.ok(!text.includes(SECRET) && !text.includes(RAW) && !text.includes('zz-return') && !text.includes(token) && !text.includes('noise'), text.slice(0, 300))
      for (const given of tokens) assert.ok(!text.includes(given), text.slice(0, 300))
    }
  })
})
