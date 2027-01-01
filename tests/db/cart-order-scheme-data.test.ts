import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { BusinessIdFact } from '@/lib/domain/cart/quote/types'
import type { DepsOptions } from '../helpers/cart-checkout-fixtures'
import { couponFact } from '../helpers/cart-checkout-fixtures'
import { completionShop } from '../helpers/cart-completion-world'

/**
 * WHAT A WEBSHOP ORDER ACROSS A BORDER CARRIES (scheme, delivery term, identifiers, duty parts), from a basket through to the order, against a real
 * database. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-order-scheme-data.test.ts would have been skipped')
}
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

const IOSS_NUMBER = 'IM3720000224'
const SETTINGS: [string, string][] = [['xero_eu_vat_ioss_account', '820'], ['xero_eu_vat_ddp_account', '821'], ['shop_ioss_number', IOSS_NUMBER]]
const DUTY_CONFIG = { ddpCountries: ['US'], includeHandling: false, transportMode: 'courier' as const, preferentialRates: false, exportCountry: 'GB' }
const DUTY = { ok: true as const, value: { state: 'usable' as const, duty: '10.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' } }

test('the scheme data of a webshop order', { skip }, async (t) => {
  const world = await completionShop()
  const { shop, item } = world
  const { db, basket, deps } = shop
  const { startCheckout } = await import('@/lib/domain/cart/checkout/start')
  const { payCheckout } = await import('@/lib/domain/cart/checkout/pay')
  const { completeCheckout } = await import('@/lib/domain/cart/checkout/complete')
  const { eraseOrderPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const { listCheckoutsNeedingStaff } = await import('@/lib/domain/cart/checkout/staff')

  const before = await db.setting.findMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
  for (const [key, value] of SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  t.after(async () => {
    await world.cleanUp()
    await db.setting.deleteMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
    if (before.length > 0) await db.setting.createMany({ data: before.map(({ key, value }) => ({ key, value })) })
  })
  // The DE and NO rates of the shop are the scheme's rates.
  const [, de, no] = shop.made.rates
  const onScheme = (id: string, category: 'IOSS' | 'VOEC' | null) =>
    db.taxRate.update({ where: { id }, data: { reportingCategory: category, schemePostingTaxType: category ? 'ZERORATEDOUTPUT' : null, accountingTaxType: 'OUTPUT2' } })
  await onScheme(de!, 'IOSS')
  await onScheme(no!, 'VOEC')

  const address = (country: string) => ({ country, postcode: '10115', city: 'Town', line1: '1 Test Street' })
  const options = (over: Partial<DepsOptions> = {}): DepsOptions => ({ overrides: { dutyConfig: DUTY_CONFIG, euFeeConfig: {}, duty: DUTY }, ...over })
  const accepted = (kind: 'eori' | 'vat_number', value: string, state: 'valid' | 'unverified' = 'valid') =>
    ({ state, identifier: { kind, value } }) as BusinessIdFact

  type Spec = { country: string; price?: string; product?: object; patch?: object; deps?: Partial<DepsOptions> }
  /** A basket of one item to the country, priced, and its checkout asked for. */
  async function start({ country, price = '10.00', product = {}, patch = {}, deps: over = {} }: Spec) {
    const p = await item(price, 100, product)
    const cart = await basket([{ productId: p.id, quantity: 1 }], { shipTo: address(country), contact: { name: 'Zebediah Quillfeather', email: world.email(), phone: null }, ...patch })
    const { quote } = await import('@/lib/domain/cart/quote/gather-facts')
    const { cartToQuoteInput } = await import('@/lib/domain/cart/basket/service')
    const now = new Date()
    const using = deps(options(over))
    const priced = await quote(cartToQuoteInput(cart.view, now), using)
    assert.equal(priced.status, 'complete', JSON.stringify(priced))
    const started = await startCheckout({ cartId: cart.id, owner: cart.owner, expectedTotal: (priced as { amountDue: string }).amountDue, expectedCurrency: 'GBP', deps: using, now })
    return { cart, started }
  }
  async function paid(spec: Spec) {
    const { cart, started } = await start(spec)
    assert.ok(started.ok, JSON.stringify(started))
    const provider = world.provider()
    const made = provider as unknown as import('@/lib/domain/cart/providers/payment').PaymentProvider
    const result = await payCheckout({ checkoutId: started.checkout.id, owner: cart.owner, returnUrl: null, now: new Date(), provider: made })
    assert.ok(result.ok && result.status === 'PAID', JSON.stringify(result))
    return { id: started.checkout.id, cart, provider: made }
  }
  const row = (id: string) => db.cartCheckout.findUniqueOrThrow({ where: { id } })
  async function ordered(spec: Spec, between: (id: string) => Promise<unknown> = async () => {}) {
    const checkout = await paid(spec)
    await between(checkout.id)
    const result = await completeCheckout(checkout.id, new Date(), { provider: checkout.provider })
    assert.ok(result.ok, JSON.stringify([result, (await row(checkout.id)).lastErrorCode]))
    return db.salesOrder.findUniqueOrThrow({ where: { id: result.orderId }, include: { lines: true } })
  }
  type Order = Awaited<ReturnType<typeof ordered>>
  const schemeData = (order: Order) => [order.euVatRegime, order.euVatLineAccount, order.iossNumber, order.deliveryTerm, order.customerVatNumber, order.customerEori, order.euVatRegimeStampedAt !== null]
  const written = async () => [await db.salesOrder.count(), await db.payment.count(), await db.accountingSyncLog.count(), await db.customer.count()]
  // What the whole run writes to the console, kept to see that it names no identifier.
  const printed: string[] = []
  for (const method of ['log', 'warn', 'error'] as const) {
    const real = console[method].bind(console)
    t.mock.method(console, method, (...args: unknown[]) => { printed.push(args.map(String).join(' ')); real(...args) })
  }
  const START_REFUSED = 'cart_checkout_not_started_vat'
  // Every file of the tier shares one database: only what is written from here on is this file's to count, change and delete.
  const earlier = (await db.activityLog.findMany({ where: { action: START_REFUSED }, select: { id: true } })).map((entry) => entry.id)
  const ownRefusals = { action: START_REFUSED, id: { notIn: earlier } }
  const startRefusals = () => db.activityLog.findMany({ where: ownRefusals, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
  t.after(() => db.activityLog.deleteMany({ where: ownRefusals }))

  await t.test('the cart order stores the scheme data: IOSS', async () => {
    const order = await ordered({ country: 'DE' })
    assert.deepEqual(schemeData(order), ['IOSS', '820', IOSS_NUMBER, 'IOSS_DDP', null, null, true])
    assert.deepEqual([order.wclcDutyComponent, order.wclcTaxComponent, order.wclcHandlingComponent], [null, null, null])
    const basis = order.euVatRegimeBasis as { scheme?: { fx?: { source: string; asOf: string }; vatTotal?: string } }
    assert.equal(basis.scheme?.fx?.source, 'fx_rates:manual+base')
    assert.ok(basis.scheme?.fx?.asOf)
    assert.equal(Number(basis.scheme?.vatTotal), Number(order.taxForeign))
  })

  await t.test('VOEC', async () => {
    await db.currency.upsert({ where: { code: 'NOK' }, create: { code: 'NOK', name: 'NOK', symbol: 'NOK' }, update: {} })
    const nok = await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: 'NOK', rate: 13.5, fetchedAt: new Date(), source: 'manual', manualOverride: true } })
    try {
      assert.deepEqual(schemeData(await ordered({ country: 'NO' })), ['VOEC', '820', null, null, null, null, true])
    } finally {
      await db.fxRate.delete({ where: { id: nok.id } })
    }
  })

  await t.test('a DDP order stores the delivery term and the duty parts of its duty fee', async () => {
    const order = await ordered({ country: 'DE', price: '200.00' })
    assert.deepEqual(schemeData(order), ['DDP', '821', null, 'DDP', null, null, true])
    assert.ok(order.lines.some((line) => line.wclcFeeKind === 'duty_fee'))
    const parts = [order.wclcDutyComponent, order.wclcTaxComponent, order.wclcHandlingComponent].map((part) => part?.toFixed(2))
    const frozen = (await db.cartCheckout.findFirstOrThrow({ where: { salesOrderId: order.id } })).frozenQuote as unknown as { fees: { kind: string; components: { duty: string; tax: string; handling: string } | null }[] }
    const fee = frozen.fees.find((f) => f.kind === 'duty_fee')!.components!
    assert.deepEqual(parts, [fee.duty, fee.tax, fee.handling])
    assert.ok(Number(fee.duty) > 0)
  })

  const business = (over: object, fact: BusinessIdFact): Partial<Spec> => ({ patch: { customerType: 'business', ...over }, deps: { businessId: fact } })

  await t.test('an EU business order stores the accepted identifier as the checker accepted it, with no delivery term and no IOSS number', async () => {
    const vat = await ordered({ country: 'DE', ...business({ vatNumber: 'de 123 456 789' }, accepted('vat_number', 'DE123456789')) })
    assert.deepEqual(schemeData(vat), [null, null, null, null, 'DE123456789', null, true])
    const eori = await ordered({ country: 'DE', ...business({ eori: 'el 123456789' }, accepted('eori', 'GR123456789')) })
    assert.deepEqual(schemeData(eori), [null, null, null, null, null, 'GR123456789', true])
    assert.equal((eori.euVatRegimeBasis as { vatExemptB2b?: boolean }).vatExemptB2b, true)
  })

  await t.test('a late payment\'s input has no accepted identifier: the typed one is stored in the form the checker uses', async () => {
    const order = await ordered({ country: 'DE', ...business({ eori: ' el 123 456 789 ' }, accepted('eori', 'GR123456789', 'unverified')) }, async (id) => {
      const { businessId, ...rest } = (await row(id)).frozenInput as Record<string, unknown>
      assert.deepEqual(businessId, { kind: 'eori', value: 'GR123456789' })
      await db.cartCheckout.update({ where: { id }, data: { frozenInput: rest as never } })
    })
    assert.deepEqual([order.customerEori, order.customerVatNumber], ['GR123456789', null])
  })

  await t.test('the list of EORI numbers to check shows the number, until the order is erased', async () => {
    const order = await ordered({ country: 'DE', ...business({ eori: 'DE 555' }, accepted('eori', 'DE555', 'unverified')) })
    const checkout = await db.cartCheckout.findFirstOrThrow({ where: { salesOrderId: order.id } })
    assert.equal(checkout.businessIdToCheck, true)
    const listed = async () => (await listCheckoutsNeedingStaff(0)).rows.filter((r) => r.id === checkout.id).map((r) => [r.eoriToCheck, r.eori])
    assert.deepEqual(await listed(), [[true, 'DE555']])
    await db.salesOrder.update({ where: { id: order.id }, data: { status: 'CANCELLED' } })
    assert.ok((await eraseOrderPersonalData(order.id, { trigger: 'ON_REQUEST', userId: null })).success)
    assert.deepEqual(await listed(), [])
  })

  await t.test('a refused identifier is not stored', async () => {
    const order = await ordered({ country: 'DE', ...business({ vatNumber: 'DE000' }, { state: 'invalid' }) })
    assert.deepEqual(schemeData(order), ['IOSS', '820', IOSS_NUMBER, 'IOSS_DDP', null, null, true])
  })

  await t.test('an identifier whose service could not be reached is not stored either', async () => {
    const order = await ordered({ country: 'DE', ...business({ vatNumber: 'DE777' }, { state: 'unavailable' }) })
    assert.deepEqual(schemeData(order), ['IOSS', '820', IOSS_NUMBER, 'IOSS_DDP', null, null, true])
  })

  await t.test('an IOSS order without a shop IOSS number is warned about once, as an imported one is', async () => {
    const setNumber = (value: string) => db.setting.update({ where: { key: 'shop_ioss_number' }, data: { value } })
    await setNumber('')
    try {
      const order = await ordered({ country: 'DE' })
      assert.deepEqual(schemeData(order), ['IOSS', '820', null, 'IOSS_DDP', null, null, true])
      const warnings = async () => (await db.activityLog.findMany({ where: { entityType: 'SALES_ORDER', entityId: order.id, action: 'shop_ioss_number_missing' } })).map((entry) => entry.level)
      assert.deepEqual(await warnings(), ['WARNING'])
      // A second call, and the import's own look at the order, add nothing.
      const checkout = await db.cartCheckout.findFirstOrThrow({ where: { salesOrderId: order.id } })
      await completeCheckout(checkout.id, new Date())
      const { mirrorIossFromRegime } = await import('@/lib/connectors/woocommerce/sync/duty-tax-regime-mirror')
      await mirrorIossFromRegime(order.id)
      assert.deepEqual(await warnings(), ['WARNING'])
    } finally {
      await setNumber(IOSS_NUMBER)
    }
    // With the number set, nothing is warned about.
    const numbered = await ordered({ country: 'DE' })
    assert.equal(await db.activityLog.count({ where: { entityId: numbered.id, action: 'shop_ioss_number_missing' } }), 0)
  })

  await t.test('erasing the order blanks customerEori', async () => {
    const order = await ordered({ country: 'DE', ...business({ eori: 'DE 999' }, accepted('eori', 'DE999')) })
    assert.equal(order.customerEori, 'DE999')
    await db.salesOrder.update({ where: { id: order.id }, data: { status: 'CANCELLED' } })
    const erased = await eraseOrderPersonalData(order.id, { trigger: 'ON_REQUEST', userId: null })
    assert.ok(erased.success, JSON.stringify(erased))
    const after = await db.salesOrder.findUniqueOrThrow({ where: { id: order.id }, select: { customerEori: true, customerVatNumber: true, erasedAt: true } })
    assert.deepEqual([after.customerEori, after.customerVatNumber, after.erasedAt !== null], [null, null, true])
  })

  await t.test('an export with duty paid is delivered DDP, one without has no term; neither is on the scheme', async () => {
    assert.deepEqual(schemeData(await ordered({ country: 'US' })), [null, null, null, 'DDP', null, null, true])
    assert.deepEqual(schemeData(await ordered({ country: 'CA' })), [null, null, null, null, null, null, true])
  })

  await t.test('virtual goods abroad and a gift card to the EU can be bought once sales across a border can be invoiced', async () => {
    const download = await item('10.00', 0)
    const card = await item('25.00', 0, { taxCategory: 'ZERO', giftCard: true })
    // To the US the duty is paid, and still no term: nothing is shipped.
    for (const [country, p] of [['CA', download], ['US', download], ['DE', card]] as const) {
      const cart = await basket([{ productId: p.id, quantity: 1 }], { shipTo: address(country), shippingOptionId: null, contact: { name: 'Zebediah Quillfeather', email: world.email(), phone: null } })
      const { quote } = await import('@/lib/domain/cart/quote/gather-facts')
      const { cartToQuoteInput } = await import('@/lib/domain/cart/basket/service')
      const now = new Date()
      const using = deps(options({ virtual: [p.id] }))
      const priced = await quote(cartToQuoteInput(cart.view, now), using)
      assert.equal(priced.status, 'complete', JSON.stringify(priced))
      const started = await startCheckout({ cartId: cart.id, owner: cart.owner, expectedTotal: (priced as { amountDue: string }).amountDue, expectedCurrency: 'GBP', deps: using, now })
      assert.ok(started.ok, `${country}: ${JSON.stringify(started)}`)
      const provider = world.provider() as unknown as import('@/lib/domain/cart/providers/payment').PaymentProvider
      await payCheckout({ checkoutId: started.checkout.id, owner: cart.owner, returnUrl: null, now: new Date(), provider })
      const result = await completeCheckout(started.checkout.id, new Date(), { provider })
      assert.ok(result.ok, `${country}: ${JSON.stringify([result, (await row(started.checkout.id)).lastErrorCode])}`)
      const order = await db.salesOrder.findUniqueOrThrow({ where: { id: result.orderId }, include: { lines: true } })
      assert.deepEqual(schemeData(order), [null, null, null, null, null, null, true], country)
    }
  })

  await t.test('a scheme order with no tax at all is completed as the resolver says: no scheme, no IOSS number, no delivery term', async () => {
    await db.currency.upsert({ where: { code: 'NOK' }, create: { code: 'NOK', name: 'NOK', symbol: 'NOK' }, update: {} })
    const nok = await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: 'NOK', rate: 13.5, fetchedAt: new Date(), source: 'manual', manualOverride: true } })
    try {
      const order = await ordered({ country: 'NO', patch: { codes: ['FREE'] }, deps: { shippingNet: '0.00', coupons: [couponFact(0, 'percent', '100')] } })
      assert.deepEqual([order.taxForeign.toFixed(2), order.totalForeign.toFixed(2)], ['0.00', '0.00'])
      assert.deepEqual(schemeData(order), [null, null, null, null, null, null, true])
      assert.equal((await db.cartCheckout.findFirstOrThrow({ where: { salesOrderId: order.id } })).captureState, null)
    } finally {
      await db.fxRate.delete({ where: { id: nok.id } })
    }
  })

  await t.test('a disagreement is refused at the start, before anything is paid', async () => {
    await onScheme(de!, null)
    try {
      const counts = await shop.rowCounts()
      const { started } = await start({ country: 'DE' })
      assert.deepEqual(started.ok ? started : [started.ok, started.code, (started as { details?: unknown }).details], [false, 'cross_border_not_supported', { scheme: 'eu_ioss', deliveryTerms: 'DDP' }])
      assert.deepEqual(await shop.rowCounts(), counts)
      await start({ country: 'DE' })
      const told = await startRefusals()
      assert.deepEqual(told.map((entry) => [entry.level, (entry.metadata as { code?: string }).code]), [['WARNING', 'eu_rated_not_on_scheme']], 'one entry for the same reason')
      assert.ok(!JSON.stringify(told).includes('Quillfeather'))
      await db.activityLog.deleteMany({ where: ownRefusals })
    } finally {
      await onScheme(de!, 'IOSS')
    }
  })

  await t.test('a domestic basket starts without the VAT accounts', async () => {
    const keys = ['xero_eu_vat_ioss_account', 'xero_eu_vat_ddp_account']
    await db.setting.deleteMany({ where: { key: { in: keys } } })
    try {
      const { started } = await start({ country: 'GB' })
      assert.ok(started.ok, JSON.stringify(started))
    } finally {
      await db.setting.createMany({ data: SETTINGS.filter(([key]) => keys.includes(key)).map(([key, value]) => ({ key, value })) })
    }
  })

  await t.test('a half-configured domestic rate refuses the start in words that fit, and staff can see why', async () => {
    const [gb] = shop.made.rates
    // A scheme category without its posting type.
    await db.taxRate.update({ where: { id: gb! }, data: { reportingCategory: 'IOSS' } })
    try {
      const { started } = await start({ country: 'GB' })
      assert.ok(!started.ok, JSON.stringify(started))
      assert.deepEqual([started.code, (started as { message?: string }).message], ['cross_border_not_supported', 'This basket cannot be checked out at the moment.'])
      const told = await startRefusals()
      assert.equal(told.length, 1)
      assert.ok((told[0]!.metadata as { reason?: string }).reason)
      await db.activityLog.deleteMany({ where: ownRefusals })
    } finally {
      await db.taxRate.update({ where: { id: gb! }, data: { reportingCategory: null } })
    }
  })

  await t.test('no entry says "no order was made" of a checkout that was settled during the try', async () => {
    const checkout = await paid({ country: 'DE' })
    const delegate = db.cartCheckout as unknown as { updateMany: (args: object) => Promise<unknown> }
    const real = delegate.updateMany
    let settle = true
    try {
      await onScheme(de!, null)
      // Staff settle it between the failed try and its record.
      delegate.updateMany = async (args) => {
        if (settle) { settle = false; await real({ where: { id: checkout.id }, data: { settledByHandAt: new Date() } }) }
        return real(args)
      }
      const result = await completeCheckout(checkout.id, new Date(), { provider: checkout.provider })
      assert.deepEqual(result.ok ? result : result.code, 'failed')
      assert.equal(settle, false)
      assert.equal(await db.activityLog.count({ where: { entityId: checkout.id, action: 'cart_order_regime_disagrees' } }), 0)
    } finally {
      delegate.updateMany = real
      await onScheme(de!, 'IOSS')
    }
  })

  await t.test('a refused start is written once a day for each cause, whatever the basket comes to', async () => {
    await db.currency.upsert({ where: { code: 'NOK' }, create: { code: 'NOK', name: 'NOK', symbol: 'NOK' }, update: {} })
    const nok = await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: 'NOK', rate: 13.5, fetchedAt: new Date(), source: 'manual', manualOverride: true } })
    const refused = async (country: string, price: string) => {
      const { started } = await start({ country, price })
      assert.equal(started.ok, false, JSON.stringify(started))
    }
    try {
      await onScheme(de!, null)
      await onScheme(no!, null)
      await refused('DE', '10.00')
      await refused('DE', '47.00')
      const first = await startRefusals()
      assert.equal(first.length, 1, 'two totals on one rate')
      await refused('NO', '10.00')
      assert.equal((await startRefusals()).length, 2, 'another rate')
      // A day later the same cause is said again.
      await db.activityLog.updateMany({ where: ownRefusals, data: { createdAt: new Date(Date.now() - 25 * 3_600_000) } })
      await refused('DE', '12.00')
      await refused('DE', '13.00')
      assert.equal((await startRefusals()).length, 3)
    } finally {
      await db.activityLog.deleteMany({ where: ownRefusals })
      await onScheme(de!, 'IOSS')
      await onScheme(no!, 'VOEC')
      await db.fxRate.delete({ where: { id: nok.id } })
    }
  })

  await t.test('a disagreement at completion stops the order: nothing is written, the checkout stays paid and staff are told once of each reason', async () => {
    const checkout = await paid({ country: 'DE' })
    const tried = async (hours: number) => {
      const result = await completeCheckout(checkout.id, new Date(Date.now() + hours * 3_600_000), { provider: checkout.provider })
      assert.deepEqual(result.ok ? result : result.code, 'failed')
    }
    const reasons = async () => (await db.activityLog.findMany({ where: { entityId: checkout.id, action: 'cart_order_regime_disagrees' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }))
      .map((entry) => [entry.level, (entry.metadata as { code?: string }).code])
    const account = (value: string) => db.setting.update({ where: { key: 'xero_eu_vat_ioss_account' }, data: { value } })
    const counts = await written()
    await onScheme(de!, null)
    try {
      await tried(0)
      await tried(2)
      assert.deepEqual(await reasons(), [['WARNING', 'eu_rated_not_on_scheme']], 'the same reason twice is written once')
      // Staff put the rate right; now an account is missing.
      await onScheme(de!, 'IOSS')
      await account('')
      await tried(4)
      await tried(8)
      assert.deepEqual(await reasons(), [['WARNING', 'eu_rated_not_on_scheme'], ['WARNING', 'vat_account_not_configured']])
      assert.deepEqual(await written(), counts)
      const after = await row(checkout.id)
      assert.deepEqual([after.status, after.lastErrorCode, after.salesOrderId, after.needsAttentionAt !== null, after.captureState], ['PAID', 'invoice_vat_account_missing', null, true, null])
      assert.ok(after.frozenInput !== null)
      const activity = await db.activityLog.findMany({ where: { entityId: checkout.id } })
      assert.ok(!JSON.stringify(activity).includes('Quillfeather'))
      await db.activityLog.deleteMany({ where: { entityId: checkout.id } })
      // Put right, the next try makes the order and takes the flag off.
      await account('820')
      const done = await completeCheckout(checkout.id, new Date(Date.now() + 100 * 3_600_000), { provider: checkout.provider })
      assert.ok(done.ok, JSON.stringify([done, (await row(checkout.id)).lastErrorCode]))
      const completed = await row(checkout.id)
      assert.deepEqual([completed.status, completed.lastErrorCode, completed.needsAttentionAt, completed.salesOrderId], ['COMPLETED', null, null, done.orderId])
    } finally {
      await account('820')
      await onScheme(de!, 'IOSS')
    }
  })

  await t.test('the console named no identifier', () => {
    const all = printed.join('\n').replace(/\s/g, '').toUpperCase()
    assert.ok(all.includes('[CART]'), 'the refusals were printed')
    for (const identifier of ['DE123456789', 'GR123456789', 'EL123456789', 'DE000', 'DE555', 'DE777', 'DE999']) assert.ok(!all.includes(identifier), identifier)
  })
})
