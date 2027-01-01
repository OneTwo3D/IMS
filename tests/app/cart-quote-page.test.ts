import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// The staff page "Cart test quote": the page behind its switch and permission, the result and form views, the sidebar link.

let engineOn = false
let authorized = true
mock.module('next/navigation', {
  namedExports: {
    useRouter: () => ({ push() {}, replace() {}, refresh() {} }),
    usePathname: () => '/sales/cart-quote',
    notFound: () => { throw new Error('NEXT_NOT_FOUND') },
  },
})
mock.module('next/link', {
  defaultExport: ({ children, href }: { children?: React.ReactNode; href: string }) => React.createElement('a', { href }, children),
})
// The menu's loading mark reads Next's link status, which the stand-in link above does not have.
mock.module('@/components/layout/nav-pending', {
  namedExports: { NavPending: () => null },
})
let engineReadFails = false
let dutyStored = false
let dutyUnreadable = false
let feesStored: 'absent' | 'unreadable' | 'stored' = 'absent'
mock.module('@/lib/domain/cart/settings', {
  namedExports: {
    isCartEngineEnabled: async () => { if (engineReadFails) throw new Error('setting read failed'); return engineOn },
    isDutyConfigStored: async () => dutyStored,
    readStoredEuFeeSettings: async () => ({ state: feesStored, value: {} }),
    readDutyConfig: async () => { if (dutyUnreadable) throw new Error('cart_duty_transport_mode is not a transport mode'); return {} },
  },
})
mock.module('@/lib/db', { namedExports: { db: { taxRate: { findMany: async () => [{ id: 't', name: 'GB VAT' }] } } } })
mock.module('@/lib/auth/server', {
  namedExports: { authorizePage: async (permission: string) => (authorized ? { authorized: true, session: {} } : { authorized: false, permission }) },
})
let customersRead = 0
mock.module('@/app/actions/customers', { namedExports: { getCustomers: async () => { customersRead += 1; return [] } } })
mock.module('@/app/actions/currencies', { namedExports: { getCurrencies: async () => [{ code: 'GBP', name: 'Pound', active: true }] } })
let answerQuote: () => Promise<unknown> = async () => ({})
mock.module('@/app/actions/cart-quote-test', { namedExports: { runTestQuote: async () => answerQuote() } })
mock.module('@/app/actions/product-picker', { namedExports: { searchPickerProducts: async () => ({ products: [], stockLevels: {}, avgCogs: null }) } })

const DIR = '@/app/(dashboard)/sales/cart-quote'
const client = () => import(`${DIR}/cart-quote-client`)
const texts = () => import(`${DIR}/quote-texts`)
const page = async () => (await import(`${DIR}/page`)).default as () => Promise<React.ReactElement>
const render = (element: React.ReactElement) => renderToStaticMarkup(element)

const line = {
  productId: 'p1', sku: 'SKU-1', description: 'Widget', quantity: 3, unitPrice: '4.99', priceSource: 'base', onSale: false, regularUnitPrice: '4.99',
  ruleDiscount: '0.00', couponDiscount: '0.00', net: '14.97', rulePriceChange: '0.00', taxRateId: 't', taxRate: '0.2', tax: '2.9940',
  hsCodes: [], countryOfOrigin: null, weightKg: null, categoryIds: [], categoryIdsWithAncestors: [],
}
const body = {
  engineVersion: 1, currency: 'GBP', pricedAt: '2026-12-01T10:00:00.000Z', fxRateToBase: '1', lines: [line],
  fees: [{ kind: 'uhf', label: 'Handling fee', net: '2.00', taxable: true, taxRateId: null, taxRate: null, tax: null, components: null }],
  shipping: { optionId: 'test-1', label: 'Courier', courierKey: null, net: '3.95', taxRateId: 't', taxRate: '0.2', tax: '0.79' },
  shippingOptions: [], treatment: null, rejectedCodes: [{ index: 0, reason: 'not_found' }],
  trace: [{ step: 1, code: 'converted', detail: {} }, { step: 2, code: 'brand_new_code', detail: { ruleId: '7' } }, { step: 2, code: 'rule_applied', detail: {} }],
}
const complete = {
  ...body, status: 'complete',
  totals: { goodsSubtotal: '14.97', ruleDiscountTotal: '0.00', couponDiscountTotal: '0.00', goodsNet: '14.97', shippingNet: '3.95', feesNet: '2.00', taxByRate: [{ taxRateId: 't', rate: '0.2', tax: '3.78' }], taxTotal: '3.78', grandTotal: '24.70' },
  credit: { applied: [{ index: 1, amount: '5.00' }], total: '5.00' }, amountDue: '19.70',
}
const incomplete = { ...body, status: 'incomplete', reasons: ['no_address', 'duty_unavailable'], totals: { goodsNet: '14.97', grandTotal: '999.99' } }

test('the page is not found while the switch is off, and reads nothing', async () => {
  engineOn = false
  authorized = true
  customersRead = 0
  await assert.rejects((await page())(), /NEXT_NOT_FOUND/)
  assert.equal(customersRead, 0)
})

test('the page shows the access refusal without sales.create', async () => {
  engineOn = true
  authorized = false
  customersRead = 0
  assert.match(render(await (await page())()), /data-required-permission="sales\.create"/)
  assert.equal(customersRead, 0)
})

test('the page says that the values are test values and offers a new quote', async () => {
  engineOn = true
  authorized = true
  const html = render(await (await page())())
  assert.match(html, /New test quote/)
  assert.match(html, /test values/i)
  assert.match(html, /nothing is saved/i)
  assert.match(html, /aria-live="polite"/)
})

test('a complete quote shows lines, fees, VAT by rate, credit and the amount due with the currency', async () => {
  const { QuoteResultView } = await client()
  const html = render(React.createElement(QuoteResultView, { quote: complete }))
  for (const text of ['Widget', 'SKU-1', '£14.97', 'Courier', '£3.95', 'Handling fee', '20%', '£3.78', '£24.70', '£5.00', '£19.70', 'not known']) assert.ok(html.includes(text), text)
  assert.match(html, /<details/)
  assert.doesNotMatch(html, /<details[^>]* open/)
  assert.match(html, /brand_new_code/) // an unknown code is shown as it is
  assert.match(html, /Discount rules/)
})

test('an incomplete quote gives its reasons as sentences first and no total', async () => {
  const { QuoteResultView } = await client()
  const html = render(React.createElement(QuoteResultView, { quote: incomplete }))
  assert.match(html, /There is no delivery address/)
  assert.match(html, /duty/i)
  assert.doesNotMatch(html, /999\.99|Amount due|Grand total/)
  assert.ok(html.indexOf('There is no delivery address') < html.indexOf('Widget'))
})

test('the basket form labels every field', async () => {
  const { BasketForm } = await client()
  const html = render(React.createElement(BasketForm, { customers: [], currencies: [{ code: 'GBP', name: 'Pound' }], offered: [], pending: false, onSubmit() {} }))
  const controls = [...html.matchAll(/<(input|select|textarea)\b[^>]*>/g)].map((match) => match[0])
  assert.ok(controls.length >= 15, String(controls.length))
  for (const control of controls) {
    const id = / id="([^"]+)"/.exec(control)?.[1]
    assert.ok(/aria-label="/.test(control) || (id && html.includes(`for="${id}"`)), control)
  }
  for (const label of ['Customer', 'Customer type', 'VAT number', 'EORI', 'Country', 'Postcode', 'Currency', 'Codes', 'Shipping price', 'Duty', 'Business identifier']) assert.ok(html.includes(label), label)
})

test('the source that did not answer is named', async () => {
  const { silentSources } = await texts()
  const named = (code: string, detail: object) => silentSources([{ step: 2, code, detail }]).join(' ')
  assert.match(named('rule_unsupported', { ruleId: '*', why: 'rules_unreadable' }), /discount rules/i)
  assert.match(named('rule_unsupported', { ruleId: '*', why: 'maps_unreadable' }), /catalogue/i)
  assert.match(named('product_terms_unknown', {}), /catalogue/i)
  // The flag of a virtual product is one of the things the code stands for, whatever the shipping choice.
  assert.match(named('product_terms_unknown', {}), /virtual/)
  assert.doesNotMatch(named('product_terms_unknown', {}), /for Calcurates shipping prices/)
  assert.match((await texts()).traceText('product_terms_unknown'), /virtual/)
  assert.match(named('coupon_unsupported', { index: 0, why: 'other' }), /coupon/i)
  assert.equal(named('coupon_unsupported', { index: 0, why: 'not_readable' }), named('coupon_unsupported', { index: 0, why: 'other' }))
  assert.match(named('rule_unsupported', { ruleId: '1', why: 'customer_roles_unknown' }), /roles/i)
  assert.match(named('provider_failed', { provider: 'balances' }), /store-credit/i)
  assert.match(named('provider_failed', { provider: 'duty', code: 'test_unconfigured' }), /test duty/i)
  assert.match(named('provider_failed', { provider: 'shipping', code: 'test_unconfigured' }), /test shipping/i)
  assert.deepEqual(silentSources([{ step: 1, code: 'converted', detail: {} }]), [])
})

test('reasons and trace codes are words; an unknown one is shown as it is', async () => {
  const { reasonText, traceText } = await texts()
  for (const reason of ['no_lines', 'no_address', 'product_unavailable', 'no_exchange_rate', 'unsupported_rule', 'unsupported_coupon', 'shipping_unavailable', 'shipping_not_chosen', 'shipping_option_unknown', 'tax_rate_missing', 'duty_unavailable', 'balance_unavailable']) {
    assert.ok(reasonText(reason).length > 10, reason)
    assert.notEqual(reasonText(reason), reason)
  }
  assert.notEqual(traceText('rule_applied'), 'rule_applied')
  assert.equal(traceText('brand_new_code'), 'brand_new_code')
  assert.equal(traceText('toString'), 'toString')
})

test('money keeps every decimal and says when it is not known', async () => {
  const { money } = await texts()
  assert.deepEqual([money('1234.5', 'GBP'), money('13.473', 'EUR'), money(null, 'GBP')], ['£1,234.50', '13.473\u00a0€', 'not known'])
})

test('an older answer cannot replace a newer one', async () => {
  const { latestOnly } = await texts()
  const start = latestOnly()
  const first = start()
  const second = start()
  assert.deepEqual([first(), second()], [false, true])
})

test('the form becomes the request: no country is no address, blank test values are not given', async () => {
  const { buildRequest, EMPTY_FORM } = await texts()
  const empty = buildRequest(EMPTY_FORM)
  assert.deepEqual([empty.input.shipTo, empty.input.billTo, empty.input.customer, empty.input.codes, empty.input.vatNumber], [null, null, { kind: 'guest' }, [], null])
  assert.ok(!('pricedAt' in empty.input), 'the browser sends no time')
  assert.deepEqual(empty.options, { providers: 'test', testShipping: [], testDuty: null, testBusinessId: 'invalid' })
  const full = buildRequest({
    ...EMPTY_FORM, lines: [{ productId: 'p1', label: 'x', quantity: '3' }], customerId: 'c1', country: 'GB', postcode: ' CB1 1AA ', codes: ' BLACK FRIDAY \r\n\n two,three ',
    shipping: [{ key: 'row-1', label: 'Courier', net: '3.95' }, { key: 'row-2', label: '', net: '' }], shippingOptionId: 'row-1', duty: { ...EMPTY_FORM.duty, duty: '2' },
  })
  assert.deepEqual(full.input.lines, [{ productId: 'p1', quantity: 3 }])
  assert.deepEqual(full.input.customer, { kind: 'customer', customerId: 'c1' })
  assert.deepEqual(full.input.shipTo, { country: 'GB', state: null, postcode: 'CB1 1AA', city: null, line1: null, line2: null, company: null })
  assert.deepEqual(full.input.codes, ['BLACK FRIDAY', 'two,three'])
  assert.deepEqual(full.options.testShipping, [{ label: 'Courier', net: '3.95' }])
  assert.deepEqual(full.options.testDuty, { state: 'usable', duty: '2', salesTax: '0', additional: '0', excise: '0', handling: '0', unionHandling: '0', currency: 'GBP' })
})

test('the sidebar links the page only with the switch on and sales.create', async () => {
  const { Sidebar } = await import('@/components/layout/sidebar')
  const html = (userRole: string, cartEngineEnabled?: boolean) => render(React.createElement(Sidebar, {
    userRole, cartEngineEnabled, shoppingIntegrationEnabled: false, accountingIntegrationEnabled: false, wmsIntegrationEnabled: false,
  } as React.ComponentProps<typeof Sidebar>))
  const link = 'href="/sales/cart-quote"'
  assert.ok(html('ADMIN', true).includes(link) && html('ADMIN', true).includes('Cart test quote'))
  assert.ok(html('MANAGER', true).includes(link))
  for (const off of [html('ADMIN', false), html('ADMIN'), html('FINANCE', true), html('WAREHOUSE', true), html('READONLY', true), html('SUPPLIER', true)]) assert.ok(!off.includes(link))
})

// --- The chosen shipping option follows its row ---

const shippingForm = async () => {
  const { EMPTY_FORM } = await texts()
  return { ...EMPTY_FORM, shippingOptionId: 'row-2', shipping: [{ key: 'row-1', label: 'A', net: '1' }, { key: 'row-2', label: 'B', net: '2' }, { key: 'row-3', label: 'C', net: '3' }] }
}
/** The typed price the request chooses, or null where it chooses none. */
const chosenInRequest = async (form: unknown) => {
  const { buildRequest } = await texts()
  const { input, options } = buildRequest(form as Parameters<typeof buildRequest>[0])
  if (input.shippingOptionId === null) return null
  return options.testShipping![Number(input.shippingOptionId.replace('test-', '')) - 1] ?? input.shippingOptionId
}
const B = { label: 'B', net: '2' }

test('clearing the price of another row keeps the chosen row', async () => {
  const { setShippingRow } = await texts()
  assert.deepEqual(await chosenInRequest(await shippingForm()), B)
  assert.deepEqual(await chosenInRequest(setShippingRow(await shippingForm(), 'row-1', { net: '' })), B)
})

test('removing another row keeps the chosen row and renumbers none', async () => {
  const { removeShippingRow } = await texts()
  const form = removeShippingRow(await shippingForm(), 'row-1')
  assert.deepEqual(form.shipping.map((row: { key: string }) => row.key), ['row-2', 'row-3'])
  assert.equal(form.shippingOptionId, 'row-2')
  assert.deepEqual(await chosenInRequest(form), B)
})

const view = async (initial: unknown) => {
  const { BasketForm } = await client()
  return render(React.createElement(BasketForm, { initial: initial as never, customers: [], currencies: [], offered: [], pending: false, onSubmit() {} }))
}

test('emptying the chosen price to retype it keeps the choice', async () => {
  const { setShippingRow } = await texts()
  const emptied = setShippingRow(await shippingForm(), 'row-2', { net: '' })
  assert.equal(emptied.shippingOptionId, 'row-2')
  assert.match(await view(emptied), /<option value="row-2" selected="">Shipping price 2 \(no price yet\)<\/option>/)
  assert.deepEqual(await chosenInRequest(setShippingRow(emptied, 'row-2', { net: '9' })), { label: 'B', net: '9' })
})

test('the choice is cleared when the field is left empty, on calculate, or when the chosen row is removed, and the select says so', async () => {
  const { setShippingRow, removeShippingRow, leaveShippingPrice, dropUnpricedChoice } = await texts()
  const emptied = setShippingRow(await shippingForm(), 'row-2', { net: ' ' })
  for (const form of [leaveShippingPrice(emptied, 'row-2', true), dropUnpricedChoice(emptied), removeShippingRow(await shippingForm(), 'row-2')]) {
    assert.equal(form.shippingOptionId, '')
    assert.equal(await chosenInRequest(form), null)
    assert.match(await view(form), /<option value="" selected="">None chosen<\/option>/)
  }
  // Passing over a field that was empty already takes no choice away, and neither does leaving another row empty.
  assert.equal(leaveShippingPrice(emptied, 'row-2', false).shippingOptionId, 'row-2')
  assert.equal(leaveShippingPrice(setShippingRow(await shippingForm(), 'row-1', { net: '' }), 'row-1', true).shippingOptionId, 'row-2')
  assert.equal(dropUnpricedChoice({ ...(await shippingForm()), shippingOptionId: 'free_shipping:1' }).shippingOptionId, 'free_shipping:1')
  assert.match(await view(await shippingForm()), /<option value="row-2" selected="">B \(2\)<\/option>/)
})

test('a row key is never used again, and the visible numbers have no gaps', async () => {
  const { EMPTY_FORM, addShippingRow, removeShippingRow } = await texts()
  const two = addShippingRow(EMPTY_FORM)
  const again = addShippingRow(removeShippingRow(two, two.shipping[1]!.key))
  assert.deepEqual(again.shipping.map((row: { key: string }) => row.key), ['row-1', 'row-3'])
  const html = await view(again)
  assert.match(html, />Shipping price 2</)
  assert.doesNotMatch(html, />Shipping price 3</)
})

test('the first row is chosen at the start, shown as having no price until it has one', async () => {
  const { EMPTY_FORM, setShippingRow } = await texts()
  const { BasketForm } = await client()
  const html = render(React.createElement(BasketForm, { customers: [], currencies: [], offered: [], pending: false, onSubmit() {} }))
  assert.match(html, /<option value="row-1" selected="">Shipping price 1 \(no price yet\)<\/option>/)
  assert.deepEqual(await chosenInRequest(setShippingRow(EMPTY_FORM, 'row-1', { net: '4' })), { label: 'Test shipping', net: '4' })
})

// --- Choosing a customer replaces everything of the previous one ---

const customerA = {
  id: 'a', company: 'A GmbH', taxNumber: 'DE123456789', billingAddress: null,
  shippingAddress: { line1: 'A line 1', line2: 'A line 2', city: 'Berlin', county: 'BE', postcode: '10115', country: 'DE' },
}
const customerB = { id: 'b', company: 'B Ltd', taxNumber: 'GB1', shippingAddress: null, billingAddress: null }
const customerC = {
  id: 'c', company: null, taxNumber: null, shippingAddress: null,
  billingAddress: { line1: 'C line 1', city: 'Paris', postcode: '75001', country: 'FR' },
}
const OF_CUSTOMER = ['customerId', 'company', 'vatNumber', 'eori', 'country', 'state', 'postcode', 'city', 'line1', 'line2'] as const
const afterA = async (next: typeof customerA | typeof customerB | typeof customerC | null) => {
  const { EMPTY_FORM, applyCustomer } = await texts()
  const form = applyCustomer({ ...applyCustomer(EMPTY_FORM, customerA), eori: 'DE999' }, next)
  return Object.fromEntries(OF_CUSTOMER.map((key) => [key, form[key]]))
}
const nothing = Object.fromEntries(OF_CUSTOMER.map((key) => [key, '']))

test('a customer with no address held leaves none of the previous address', async () => {
  assert.deepEqual(await afterA(customerB), { ...nothing, customerId: 'b', company: 'B Ltd', vatNumber: 'GB1' })
})

test('choosing Guest empties everything of the previous customer', async () => {
  assert.deepEqual(await afterA(null), nothing)
})

test('a customer with an address replaces every field', async () => {
  assert.deepEqual(await afterA(customerC), { ...nothing, customerId: 'c', country: 'FR', postcode: '75001', city: 'Paris', line1: 'C line 1' })
})

test('a product of the test basket and of its result is shown name first, then the SKU', async () => {
  const { BasketForm } = await client()
  const { EMPTY_FORM } = await texts()
  const line = { productId: 'p1', label: 'Widget (SKU-1)', name: 'Widget', sku: 'SKU-1', quantity: '1' }
  const form = render(React.createElement(BasketForm, { initial: { ...EMPTY_FORM, lines: [line] } as never, customers: [], currencies: [], offered: [], pending: false, onSubmit() {} }))
  for (const html of [form, await resultView(complete)]) assert.match(html, /class="text-sm font-semibold[^"]*">Widget<[^]*?>SKU-1</)
})

// --- What the page says beside a result ---

const resultView = async (quote: unknown, extra: object = {}) => {
  const { QuoteResultView } = await client()
  return render(React.createElement(QuoteResultView as React.FC<Record<string, unknown>>, { quote, ...extra }))
}
const escaped = (text: string) => text.replaceAll("'", '&#x27;')

test('a chosen free shipping option that a new quote no longer offers is cleared, and said so', async () => {
  const { settleChoice } = await texts()
  const form = { ...(await shippingForm()), shippingOptionId: 'free_shipping:1' }
  const offered = [{ id: 'free_shipping:1', label: 'Free shipping', net: '0.00' }]
  assert.deepEqual(settleChoice(form, offered), { form, dropped: false })
  assert.deepEqual(settleChoice(form, []), { form: { ...form, shippingOptionId: '' }, dropped: true })
  assert.deepEqual(settleChoice(await shippingForm(), []).dropped, false)
})

/** The page's component, with its form element found in the tree and the action answered by hand. */
async function mounted() {
  const { CartQuoteClient, BasketForm } = await client()
  const { mountClientComponent } = await import('@/tests/fixtures/render-client-component')
  const page = mountClientComponent(CartQuoteClient, { customers: [], currencies: [{ code: 'GBP', name: 'Pound' }], taxRateNames: {} })
  const find = (node: unknown): { props: Record<string, unknown> } | null => {
    if (Array.isArray(node)) return node.reduce<{ props: Record<string, unknown> } | null>((found, child) => found ?? find(child), null)
    if (!node || typeof node !== 'object') return null
    const element = node as { type?: unknown; props?: Record<string, unknown> }
    if (element.type === BasketForm) return element as { props: Record<string, unknown> }
    return element.props ? find(element.props.children) : null
  }
  const basket = () => find(page.render().tree)!.props as unknown as {
    onSubmit: (form: unknown) => Promise<void>; onChange: (form: unknown) => void; initial: { shippingOptionId: string }; offered: { id: string }[]
  }
  return { page, basket }
}
const freeQuote = { ...complete, shippingOptions: [{ id: 'free_shipping:1', label: 'Free shipping', net: '0.00', courierKey: null, dutiesIncluded: false, source: 'free_shipping' }] }

test('the free shipping options stay during a calculation and after an error, and a choice that is gone is cleared visibly', async () => {
  const { EMPTY_FORM } = await texts()
  const { page, basket } = await mounted()
  answerQuote = async () => freeQuote
  await basket().onSubmit(EMPTY_FORM)
  assert.deepEqual(basket().offered.map((option) => option.id), ['free_shipping:1'])
  const chosen = { ...EMPTY_FORM, shippingOptionId: 'free_shipping:1' }
  let fail!: (reason: Error) => void
  answerQuote = () => new Promise((_, reject) => { fail = reject })
  const running = basket().onSubmit(chosen)
  assert.deepEqual(basket().offered.map((option) => option.id), ['free_shipping:1'], 'during the calculation')
  fail(new Error('x'))
  await running
  assert.deepEqual(basket().offered.map((option) => option.id), ['free_shipping:1'], 'after an error')
  assert.equal(basket().initial.shippingOptionId, 'free_shipping:1')
  answerQuote = async () => complete
  await basket().onSubmit(chosen)
  assert.equal(basket().initial.shippingOptionId, '')
  assert.deepEqual(basket().offered, [])
  assert.match(page.render().html, /no longer offered/)
  assert.doesNotMatch(page.render().html, /before your changes/)
})

test('an older answer and an older failure change nothing', async () => {
  const { EMPTY_FORM } = await texts()
  const { page, basket } = await mounted()
  const pending: { resolve: (quote: unknown) => void; reject: (error: Error) => void }[] = []
  answerQuote = () => new Promise((resolve, reject) => { pending.push({ resolve, reject }) })
  const first = basket().onSubmit(EMPTY_FORM)
  const second = basket().onSubmit(EMPTY_FORM)
  const third = basket().onSubmit(EMPTY_FORM)
  pending[2]!.resolve(complete)
  await third
  pending[0]!.reject(new Error('old'))
  pending[1]!.resolve(incomplete)
  await Promise.all([first, second])
  const html = page.render().html
  assert.match(html, /Grand total/)
  assert.doesNotMatch(html, /could not be calculated|This quote is incomplete|Calculating/)
})

test('a result says when the basket has changed since, and what was priced', async () => {
  const { EMPTY_FORM } = await texts()
  const { page, basket } = await mounted()
  answerQuote = async () => ({ ...complete, treatment: { scheme: 'domestic', deliveryTerms: null, destination: 'GB' } })
  const form = { ...EMPTY_FORM, country: 'GB', postcode: 'CB1 1AA' }
  await basket().onSubmit(form)
  assert.doesNotMatch(page.render().html, /before your changes/)
  assert.match(page.render().html, /Priced: GB CB1 1AA, private customer, UK sale, no delivery terms, 2026-12-01 10:00 UTC/)
  basket().onChange({ ...form, postcode: 'CB2 2BB' })
  assert.match(page.render().html, /This result is for the basket before your changes/)
  assert.match(page.render().html, /Priced: GB CB1 1AA/)
  basket().onChange(form)
  assert.doesNotMatch(page.render().html, /before your changes/)
})

test('the summary says what is not known', async () => {
  const { pricedSummary, EMPTY_FORM } = await texts()
  assert.equal(pricedSummary({ ...EMPTY_FORM, customerType: 'business' }, incomplete as never), 'Priced: no address, business customer, tax treatment not known, delivery terms not known, 2026-12-01 10:00 UTC')
})

test('Enter in "Add a product" takes the exact or only match, else nothing, and never submits', async () => {
  const { enterChoice } = await texts()
  const products = [{ id: 'a', sku: 'AB-1', barcode: '111' }, { id: 'b', sku: 'AB-10', barcode: null }]
  assert.equal(enterChoice(products as never, ' ab-1 ')?.id, 'a')
  assert.equal(enterChoice(products as never, '111')?.id, 'a')
  assert.equal(enterChoice(products as never, 'AB'), null)
  assert.equal(enterChoice([products[1]] as never, 'AB')?.id, 'b')
  assert.equal(enterChoice([] as never, 'AB'), null)
  const { handleSearchEnter } = await client()
  let prevented = 0
  const added: unknown[] = []
  const press = (key: string, searching = false) => handleSearchEnter({ key, preventDefault: () => { prevented += 1 } } as never, { results: [products[1]] as never, searching, query: 'AB' }, (product: unknown) => added.push(product))
  press('a')
  assert.deepEqual([prevented, added.length], [0, 0])
  press('Enter', true) // the search has not answered for what is typed
  assert.deepEqual([prevented, added.length], [1, 0])
  press('Enter')
  assert.deepEqual([prevented, added], [2, [products[1]]])
})

test('a VAT number at a private customer says that it has no effect', async () => {
  const { EMPTY_FORM } = await texts()
  const sentence = /A VAT number has no effect for a private customer/
  assert.match(await view({ ...EMPTY_FORM, vatNumber: 'DE1' }), sentence)
  assert.doesNotMatch(await view({ ...EMPTY_FORM, vatNumber: 'DE1', customerType: 'business' }), sentence)
  assert.doesNotMatch(await view(EMPTY_FORM), sentence)
})

test('too many or too long codes have their own text', async () => {
  const { codesProblem, EMPTY_FORM } = await texts()
  assert.equal(codesProblem('a\nb\n\n'), null)
  assert.equal(codesProblem(Array.from({ length: 20 }, () => 'x'.repeat(100)).join('\n')), null)
  assert.match(codesProblem(Array.from({ length: 21 }, (_, i) => `c${i}`).join('\n'))!, /At most 20 codes/)
  const long = codesProblem(`ok\n${'x'.repeat(101)}`)!
  assert.match(long, /line 2 .*100 characters/)
  assert.doesNotMatch(long, /xxx/)
  assert.match(await view({ ...EMPTY_FORM, codes: 'x'.repeat(101) }), /100 characters/)
})

test('the Union handling fee part of the additional charges: typed, not known, or none', async () => {
  const { buildRequest, EMPTY_FORM } = await texts()
  const fee = (duty: Partial<typeof EMPTY_FORM.duty>) => buildRequest({ ...EMPTY_FORM, duty: { ...EMPTY_FORM.duty, ...duty } }).options.testDuty?.unionHandling
  assert.equal(fee({ additional: '5', unionHandling: '3' }), '3')
  assert.equal(fee({ additional: '5' }), null)
  assert.equal(fee({ additional: '0' }), '0')
  assert.equal(fee({ duty: '2' }), '0')
  assert.match(await view(EMPTY_FORM), /Union handling fee within the additional charges/)
})

const unread = (reasons: string[], trace: object[] = []) => ({ ...incomplete, reasons, fees: [], trace })
const cells = (html: string) => [...html.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((match) => match[1])

test('rule and coupon discounts are "not known" where their source was not read', async () => {
  const discounts = async (quote: unknown) => cells(await resultView(quote)).slice(3, 5)
  assert.deepEqual(await discounts(unread(['unsupported_rule'])), ['not known', '£0.00'])
  assert.deepEqual(await discounts(unread(['unsupported_coupon'])), ['£0.00', 'not known'])
  assert.deepEqual(await discounts(unread(['no_exchange_rate'], [{ step: 3, code: 'coupon_no_rate', detail: {} }])), ['£0.00', 'not known'])
  assert.deepEqual(await discounts(unread(['no_address'])), ['£0.00', '£0.00'])
})

test('a fee that may be owed and is not listed has a "not known" row', async () => {
  const row = /Duty and customs fees<\/td><td[^>]*>not known/
  for (const [step, code] of [[6, 'provider_failed'], [6, 'duty_not_asked'], [6, 'vat_rate_missing'], [5, 'threshold_rate_missing'], [5, 'export_duty_settings_missing']] as const) {
    assert.match(await resultView(unread(['duty_unavailable'], [{ step, code, detail: {} }])), row, code)
  }
  assert.doesNotMatch(await resultView(unread(['no_address'])), row)
  assert.doesNotMatch(await resultView({ ...incomplete, trace: [{ step: 6, code: 'vat_rate_missing', detail: {} }] }), row) // the fee is listed
  assert.doesNotMatch(await resultView(complete), row)
})

test('the page names everything Dutify is told, and says when the stored duty settings cannot be read', async () => {
  engineOn = true
  authorized = true
  dutyStored = false
  assert.match(render(await (await page())()), /the goods, their value, the shipping price and the destination country and state to Dutify/)
  dutyStored = true
  dutyUnreadable = true
  const html = render(await (await page())())
  assert.match(html, /stored duty settings cannot be read/i)
  assert.doesNotMatch(html, /duty is worked out with the stored duty settings/i)
  dutyStored = false
  dutyUnreadable = false
})

test('the threshold, export duty and free shipping failures have sentences, also on a complete quote', async () => {
  const { silentSources } = await texts()
  const said = (step: number, code: string, detail: object = {}) => silentSources([{ step: step as 4, code, detail: detail as never }]).join(' ')
  assert.match(said(5, 'threshold_rate_missing', { currency: 'EUR' }), /no exchange rate for EUR/i)
  assert.match(said(5, 'export_duty_settings_missing'), /duty settings.*cannot be read/i)
  assert.match(said(4, 'free_shipping_unreadable', { why: 'unreadable' }), /free shipping setting/i)
  const html = await resultView({ ...complete, trace: [{ step: 2, code: 'rule_unsupported', detail: { ruleId: '*', why: 'rules_unreadable' } }] })
  assert.match(html, new RegExp(escaped("The shop's discount rules did not answer")))
})

test('a rejected code has a sentence, with the reason code beside it', async () => {
  const { rejectionText } = await texts()
  for (const reason of ['not_found', 'expired', 'minimum_spend', 'maximum_spend', 'not_applicable', 'already_applied', 'individual_use']) {
    assert.notEqual(rejectionText(reason), reason)
    assert.ok(rejectionText(reason).length > 10, reason)
  }
  assert.equal(rejectionText('brand_new'), 'brand_new')
  assert.match(await resultView(complete), /Code 1 was not accepted: [^<]*shop has no coupon[^<]*<code[^>]*>not_found<\/code>/)
})

test('trace amounts carry the currency, a null detail is "not known", and a product is named', async () => {
  const trace = [
    { step: 2, code: 'rule_applied', detail: { ruleId: '7', productId: 'p1', amount: '1.50' } },
    { step: 6, code: 'duty_fee_charged', detail: { vatCredit: '2.00', handling: 'none' } },
    { step: 6, code: 'duty_regime_unpriced', detail: { regime: 'x', why: null } },
    { step: 1, code: 'line_refused', detail: { productId: 'p9', why: 'no_price' } },
  ]
  const html = await resultView({ ...incomplete, reasons: ['product_unavailable'], trace }, { labels: { p1: 'SKU-1 Widget', p9: 'SKU-9 Gadget' } })
  assert.match(html, /amount: £1\.50/)
  assert.match(html, /vatCredit: £2\.00/)
  assert.match(html, /why: not known/)
  assert.match(html, /product: SKU-1 Widget/)
  assert.doesNotMatch(html, /productId|: null/)
  assert.match(html, /cannot be sold or has no usable price\. Affected: SKU-9 Gadget/)
})

test('two VAT rows of one percentage are told apart by their rate name, with keys of their own', async () => {
  const { taxRows } = await texts()
  const rows = taxRows([{ taxRateId: 'a', rate: '0.2', tax: '1.00' }, { taxRateId: 'b', rate: '0.2', tax: '2.00' }, { taxRateId: 'c', rate: '0.05', tax: '0.50' }], { a: 'GB VAT', b: 'IM VAT', c: 'GB reduced' })
  assert.deepEqual(rows.map((row: { label: string }) => row.label), ['VAT at 20% (GB VAT)', 'VAT at 20% (IM VAT)', 'VAT at 5%'])
  assert.equal(new Set(rows.map((row: { key: string }) => row.key)).size, 3)
  assert.equal(new Set(taxRows([{ taxRateId: null, rate: '0.2', tax: '1' }, { taxRateId: 'z', rate: '0.2', tax: '2' }], {}).map((row: { label: string }) => row.label)).size, 2)
  const html = await resultView({ ...complete, totals: { ...complete.totals, taxByRate: [{ taxRateId: 't', rate: '0.2', tax: '1.00' }, { taxRateId: 'u', rate: '0.2', tax: '2.00' }] } }, { taxRateNames: { t: 'GB VAT', u: 'Other' } })
  assert.match(html, /VAT at 20% \(GB VAT\)/)
  assert.match(html, /VAT at 20% \(Other\)/)
})

test('the page is not found when the switch cannot be read', async () => {
  engineReadFails = true
  authorized = true
  await assert.rejects((await page())(), /NEXT_NOT_FOUND/)
  engineReadFails = false
})

// --- Every reason and code the engine can give has words ---

test('every trace code and reason in lib/domain/cart has a text', async () => {
  const { readdirSync, readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { traceText, reasonText } = await texts()
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : [])
  const codes = new Set<string>()
  for (const file of files(join(process.cwd(), 'lib/domain/cart'))) {
    const source = readFileSync(file, 'utf8')
    const all = (pattern: RegExp) => [...source.matchAll(pattern)].flatMap((match) => match.slice(1))
    for (const code of [
      ...all(/step: \d(?: as const)?, code: '([a-z0-9_]+)'/g),
      ...all(/step: \d(?: as const)?, code: [\w.]+ \? '([a-z0-9_]+)' : '([a-z0-9_]+)'/g),
      // The steps' own helpers that make a trace entry. (Elsewhere a `failed(...)` says why a fact could not be had.)
      ...(file.includes('/quote/') ? [...all(/\b(?:entry|unusable|failed)\('([a-z0-9_]+)'/g), ...all(/\b(?:without|incomplete)\('[a-z_]+', '([a-z0-9_]+)'/g)] : []),
    ]) codes.add(code)
    // The VAT problems are passed on as trace codes.
    for (const union of all(/problems: \(([^)]+)\)\[\]/g)) for (const code of union.matchAll(/'([a-z_]+)'/g)) codes.add(code[1]!)
  }
  for (const code of ['converted', 'threshold_rate_missing', 'duty_not_asked', 'provider_failed', 'balance_missing', 'recorded_discounts_missing', 'vat_rate_ambiguous', 'shipping_provider_unreadable']) {
    assert.ok(codes.has(code), `the scan finds ${code}`)
  }
  assert.ok(codes.size >= 50, String(codes.size))
  assert.deepEqual([...codes].filter((code) => traceText(code) === code), [])

  const types = readFileSync(join(process.cwd(), 'lib/domain/cart/quote/types.ts'), 'utf8')
  const union = /export type IncompleteReason =([\s\S]*?)\n\n/.exec(types)![1]!
  const reasons = [...union.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]!)
  assert.ok(reasons.length >= 11)
  assert.deepEqual(reasons.filter((reason) => reasonText(reason) === reason), [])
})

// --- Shipping prices from Calcurates ---

const calcurates = { id: 'calcurates:9001_8001', label: 'Example Post', net: '7.15', courierKey: 'calcurates:9001_8001', dutiesIncluded: false, source: 'provider' }

test('with shipping from Calcurates the request asks for live providers, sends no typed price, and keeps a Calcurates choice', async () => {
  const { buildRequest, EMPTY_FORM } = await texts()
  assert.equal(EMPTY_FORM.providers, 'test')
  const form = { ...EMPTY_FORM, providers: 'live' as const, shipping: [{ key: 'row-1', label: 'A', net: '3.95' }], shippingOptionId: calcurates.id }
  const sent = buildRequest(form)
  assert.equal(sent.options.providers, 'live')
  assert.equal(sent.options.testShipping, undefined)
  assert.equal(sent.input.shippingOptionId, calcurates.id)
  assert.equal(buildRequest({ ...form, shippingOptionId: 'row-1' }).input.shippingOptionId, null)
  assert.equal(buildRequest({ ...form, shippingOptionId: 'free_shipping:127' }).input.shippingOptionId, 'free_shipping:127')
  assert.equal(buildRequest({ ...form, providers: 'test' }).input.shippingOptionId, null)
})

test('the form offers the choice of source, and with Calcurates lists its options in place of the typed prices', async () => {
  const { BasketForm } = await client()
  const { EMPTY_FORM } = await texts()
  const form = (initial: object) => render(React.createElement(BasketForm, { initial: initial as never, customers: [], currencies: [], offered: [calcurates], pending: false, onSubmit() {} }))
  const typed = form(EMPTY_FORM)
  assert.match(typed, /Shipping prices from/)
  assert.doesNotMatch(typed, /Example Post/)
  const live = form({ ...EMPTY_FORM, providers: 'live', shippingOptionId: calcurates.id })
  assert.match(live, /<option value="calcurates:9001_8001" selected="">Example Post \(7\.15\)<\/option>/)
  assert.doesNotMatch(live, /Shipping price 1/)
  assert.match(live, /daily allowance/)
  assert.match(live, /Dutify/)
  assert.match(live, /billed/)
  assert.match(typed, /Import sales tax/)
  assert.doesNotMatch(live, /Import sales tax/, 'no test duty is typed')
  assert.doesNotMatch(live, /duty is still the test quote/i)
})

test('a chosen Calcurates option that a new quote no longer offers is cleared, and offered ones are kept for the form', async () => {
  const { settleChoice, EMPTY_FORM } = await texts()
  const form = { ...EMPTY_FORM, providers: 'live' as const, shippingOptionId: calcurates.id }
  assert.deepEqual(settleChoice(form, [calcurates]), { form, dropped: false })
  assert.deepEqual(settleChoice(form, []), { form: { ...form, shippingOptionId: '' }, dropped: true })

  const { page, basket } = await mounted()
  answerQuote = async () => ({ ...complete, shippingOptions: [calcurates] })
  await basket().onSubmit({ ...EMPTY_FORM, providers: 'live', shippingOptionId: '' })
  assert.deepEqual((basket() as unknown as { offered: { id: string }[] }).offered.map((o) => o.id), [calcurates.id])
  answerQuote = async () => complete
  await basket().onSubmit({ ...EMPTY_FORM, providers: 'live', shippingOptionId: calcurates.id })
  assert.equal(basket().initial.shippingOptionId, '')
  assert.match(page.render().html, /no longer offered/)
})

test('what went wrong with Calcurates is said in plain words', async () => {
  const { silentSources } = await texts()
  const said = (code: string, detail: object) => silentSources([{ step: 4, code, detail: detail as never }]).join(' ')
  const failed = (code: string) => said('provider_failed', { provider: 'shipping', reason: 'error', code })
  assert.equal(failed('test_unconfigured'), 'No test shipping price was given.')
  assert.match(failed('unconfigured'), /Calcurates is not set up/)
  assert.match(failed('timeout'), /did not answer in time/)
  assert.match(failed('calcurates_no_address'), /country and a postcode/)
  assert.match(failed('calcurates_weight_missing'), /no weight/)
  assert.match(failed('calcurates_unreadable'), /could not be read/)
  assert.match(failed('budget_spent'), /allowance/)
  assert.match(failed('http_500'), /Calcurates did not answer \(http_500\)/)
  assert.match(said('shipping_provider_unreadable', { why: 'empty' }), /offered no shipping option/)
  assert.match(said('shipping_price_no_rate', {}), /exchange rate/)
  assert.match(said('product_terms_unknown', {}), /1\.7\.0/)
})

// --- A run that got no answer about shipping ---

const failedRun = (code: string, detail: Record<string, string>) => ({ ...incomplete, reasons: ['shipping_unavailable'], shippingOptions: [], trace: [{ step: 4, code, detail }] })
const FAILED_RUNS = [
  ...['budget_spent', 'timeout', 'unreachable'].map((code) => [code, failedRun('provider_failed', { provider: 'shipping', code })] as const),
  ['unreadable', failedRun('shipping_provider_unreadable', { why: 'unreadable' })] as const,
  ['no request', failedRun('shipping_provider_not_gathered', {})] as const,
  ['unknown terms', failedRun('product_terms_unknown', {})] as const,
  ['no rate', failedRun('shipping_price_no_rate', {})] as const,
  ['nothing to ship', { ...complete, shippingOptions: [], trace: [{ step: 4, code: 'shipping_not_needed', detail: {} }] }] as const,
]

for (const [name, run] of FAILED_RUNS) {
  test(`a run with ${name} keeps the chosen Calcurates option, and the next good answer settles it`, async () => {
    const { EMPTY_FORM } = await texts()
    const { page, basket } = await mounted()
    const chosen = { ...EMPTY_FORM, providers: 'live' as const, shippingOptionId: calcurates.id }
    answerQuote = async () => ({ ...complete, shippingOptions: [calcurates] })
    await basket().onSubmit(chosen)
    answerQuote = async () => run
    await basket().onSubmit(chosen)
    assert.equal(basket().initial.shippingOptionId, calcurates.id)
    assert.deepEqual(basket().offered.map((o) => o.id), [calcurates.id])
    assert.doesNotMatch(page.render().html, /no longer offered/)
    answerQuote = async () => ({ ...complete, shippingOptions: [{ ...calcurates, id: 'calcurates:2' }] })
    await basket().onSubmit(chosen)
    assert.equal(basket().initial.shippingOptionId, '')
    assert.deepEqual(basket().offered.map((o) => o.id), ['calcurates:2'])
    assert.match(page.render().html, /no longer offered/)
  })
}

test('an answer that offers no option at all settles the choice', async () => {
  const { EMPTY_FORM } = await texts()
  const { basket } = await mounted()
  answerQuote = async () => failedRun('shipping_provider_unreadable', { why: 'empty' })
  await basket().onSubmit({ ...EMPTY_FORM, providers: 'live', shippingOptionId: calcurates.id })
  assert.equal(basket().initial.shippingOptionId, '')
})

test('a failed Calcurates run still settles a free shipping choice that the free shipping setting no longer offers', async () => {
  const { EMPTY_FORM } = await texts()
  const { basket } = await mounted()
  answerQuote = async () => failedRun('provider_failed', { provider: 'shipping', code: 'timeout' })
  await basket().onSubmit({ ...EMPTY_FORM, providers: 'live', shippingOptionId: 'free_shipping:1' })
  assert.equal(basket().initial.shippingOptionId, '')
})

test('a result for a basket with nothing to ship says so', async () => {
  const html = await resultView({ ...complete, shipping: null, shippingOptions: [], trace: [{ step: 4, code: 'shipping_not_needed', detail: {} }] })
  assert.match(html, /Nothing has to be shipped: every product in this basket is virtual\./)
  assert.doesNotMatch(await resultView(complete), /Nothing has to be shipped/)
})

// --- Left over from the review of the Calcurates prices ---

test('a refused key and too many requests have their own words', async () => {
  const { silentSources } = await texts()
  const failed = (code: string) => silentSources([{ step: 4, code: 'provider_failed', detail: { provider: 'shipping', code } }]).join(' ')
  assert.equal(failed('http_401'), 'Calcurates refused the key.')
  assert.equal(failed('http_403'), 'Calcurates refused the key.')
  assert.equal(failed('http_429'), 'Calcurates refused the request: too many requests.')
  assert.match(failed('calcurates_bad_line'), /whole quantity/)
})

test('a product without a weight is named from the trace', async () => {
  const { silentSources } = await texts()
  const said = silentSources([
    { step: 4, code: 'provider_failed', detail: { provider: 'shipping', code: 'calcurates_weight_missing' } },
    { step: 4, code: 'shipping_weight_missing', detail: { productId: 'p1', sku: 'SKU-1' } },
    { step: 4, code: 'shipping_weight_missing', detail: { productId: 'p2', sku: 'SKU-2' } },
  ]).join(' ')
  assert.match(said, /no weight/)
  assert.match(said, /Without one: SKU-1, SKU-2\./)
})

test('the page says that shipping from Calcurates sends the address and saves a count', async () => {
  engineOn = true
  authorized = true
  const html = render(await (await page())())
  assert.doesNotMatch(html, /Nothing is saved:/)
  assert.match(html, /the delivery address is sent to Calcurates/)
  assert.match(html, /count of requests/)
})

test('options of an earlier calculation are not shown as current after a change or a failed run', async () => {
  const { EMPTY_FORM } = await texts()
  const { BasketForm } = await client()
  const { basket } = await mounted()
  const chosen = { ...EMPTY_FORM, country: 'DE', providers: 'live' as const, shippingOptionId: calcurates.id }
  const listed = (form: object) => render(React.createElement(BasketForm, { initial: form as never, customers: [], currencies: [], offered: basket().offered as never, pending: false, onSubmit() {} }))
  answerQuote = async () => ({ ...complete, shippingOptions: [calcurates] })
  await basket().onSubmit(chosen)
  assert.match(listed(chosen), /Example Post \(7\.15\)/)
  for (const changed of [{ currency: 'USD' }, { postcode: '00000' }, { lines: [{ productId: 'p1', label: 'Widget', quantity: '2' }] }]) {
    const html = listed({ ...chosen, ...changed })
    assert.doesNotMatch(html, /7\.15/, JSON.stringify(changed))
    assert.match(html, /Example Post \(earlier price, not current\)/)
  }
  for (const run of [failedRun('provider_failed', { provider: 'shipping', code: 'timeout' }), { ...complete, shippingOptions: [], trace: [{ step: 4, code: 'shipping_not_needed', detail: {} }] }]) {
    answerQuote = async () => run
    await basket().onSubmit(chosen)
    assert.match(listed(chosen), /Example Post \(earlier price, not current\)/)
    assert.doesNotMatch(listed(chosen), /7\.15/)
  }
})

test('a run in which every line is refused asks no source, so the chosen option stays', async () => {
  const { EMPTY_FORM } = await texts()
  const { page, basket } = await mounted()
  const chosen = { ...EMPTY_FORM, providers: 'live' as const, shippingOptionId: calcurates.id }
  answerQuote = async () => ({ ...complete, shippingOptions: [calcurates] })
  await basket().onSubmit(chosen)
  answerQuote = async () => ({ ...incomplete, reasons: ['no_exchange_rate'], lines: [], shippingOptions: [], trace: [{ step: 1, code: 'line_refused', detail: { productId: 'p1' } }] })
  await basket().onSubmit(chosen)
  assert.equal(basket().initial.shippingOptionId, calcurates.id)
  assert.deepEqual(basket().offered.map((o) => o.id), [calcurates.id])
  assert.doesNotMatch(page.render().html, /no longer offered/)
})

test('changing the source in the form starts Calcurates with no choice and typed prices with the first row', async () => {
  const { BasketForm } = await client()
  const { EMPTY_FORM } = await texts()
  const { mountClientComponent } = await import('@/tests/fixtures/render-client-component')
  const changes: { providers: string; shippingOptionId: string }[] = []
  const mountedForm = mountClientComponent(BasketForm, { customers: [], currencies: [], offered: [], pending: false, initial: EMPTY_FORM, onChange: (next: never) => changes.push(next), onSubmit() {} })
  const find = (node: unknown): { props: { onChange: (event: unknown) => void } } | null => {
    if (Array.isArray(node)) return node.reduce<{ props: { onChange: (event: unknown) => void } } | null>((found, child) => found ?? find(child), null)
    if (!node || typeof node !== 'object') return null
    const element = node as { props?: Record<string, unknown> }
    if (element.props?.id === 'cq-providers' && element.props.onChange) return element as never
    return element.props ? find(element.props.children) : null
  }
  const choose = (value: string) => find(mountedForm.render().tree)!.props.onChange({ target: { value } })
  choose('live')
  choose('test')
  assert.deepEqual(changes.map((c) => [c.providers, c.shippingOptionId]), [['live', ''], ['test', 'row-1']])
})

// --- Duty from Dutify ---

test('with Calcurates no typed duty is sent', async () => {
  const { buildRequest, EMPTY_FORM } = await texts()
  const form = { ...EMPTY_FORM, duty: { ...EMPTY_FORM.duty, duty: '5.00' } }
  assert.equal(buildRequest({ ...form, providers: 'live' }).options.testDuty, null)
  assert.equal(buildRequest(form).options.testDuty?.duty, '5.00')
})

test('what went wrong with the duty quote is said in plain words', async () => {
  const { silentSources } = await texts()
  const failed = (code: string) => silentSources([{ step: 6, code: 'provider_failed', detail: { provider: 'duty', code } }]).join(' ')
  assert.match(failed('test_unconfigured'), /No test duty quote was given/)
  assert.match(failed('unconfigured'), /Dutify is not set up/)
  assert.match(failed('timeout'), /Dutify did not answer in time/)
  assert.match(failed('budget_spent'), /allowance of Dutify requests/)
  assert.match(failed('dutify_auth'), /Dutify refused the key/)
  assert.match(failed('dutify_quota'), /account/)
  assert.match(failed('dutify_rate_limited'), /too many requests/)
  assert.match(failed('dutify_unreadable'), /could not be read/)
  assert.match(failed('dutify_http_500'), /Dutify did not answer \(dutify_http_500\)/)
})

test('the page says which duty settings a quote with Calcurates uses, and that Dutify is told about the goods', async () => {
  engineOn = true
  authorized = true
  dutyStored = false
  const without = render(await (await page())())
  assert.match(without, /Dutify/)
  assert.match(without, /bills each request/)
  assert.match(without, /no duty settings are stored/i)
  dutyStored = true
  const stored = render(await (await page())())
  assert.match(stored, /stored duty settings/i)
  assert.doesNotMatch(stored, /no duty settings are stored/i)
  dutyStored = false
})

test('a reason with details says which code and which part of the address', async () => {
  const { reasonSentence } = await texts()
  assert.equal(reasonSentence('unsupported_coupon', [], {}, [{ reason: 'unsupported_coupon', code: 1, why: 'other' }]), 'A code cannot be applied, or could not be read. Affected: code 2.')
  assert.equal(reasonSentence('shipping_unavailable', [], {}, [{ reason: 'shipping_unavailable', missing: ['postcode'] }]), 'No shipping price is available. Missing in the address: postcode.')
  assert.equal(reasonSentence('tax_rate_missing', [], {}, [{ reason: 'tax_rate_missing', missing: ['state', 'postcode'] }]), 'A VAT rate that is needed is not configured. Missing in the address: state or postcode.')
  assert.equal(reasonSentence('duty_unavailable', [], {}, [{ reason: 'tax_rate_missing', missing: ['postcode'] }]), 'The duty or customs fees cannot be worked out.')
})

test('the page says which EU fee settings a quote with Calcurates uses', async () => {
  engineOn = true
  authorized = true
  const said = async (stored: typeof feesStored) => { feesStored = stored; return render(await (await page())()) }
  assert.match(await said('stored'), /EU fees are worked out with the stored EU fee settings/)
  assert.match(await said('absent'), /no EU fee settings are stored, so a quote that needs them is incomplete/)
  assert.match(await said('unreadable'), /stored EU fee settings cannot be read/)
  assert.match(await said('absent'), /With typed values, EU fees are at their defaults/)
  feesStored = 'absent'
})

test('a product refused for a price of 0 is named with what would let it be sold', async () => {
  const html = await resultView({ ...incomplete, reasons: ['product_unavailable'], trace: [{ step: 1, code: 'line_refused', detail: { productId: 'p9', why: 'zero_price' } }] }, { labels: { p9: 'SKU-9 Gadget' } })
  assert.match(html, /Affected: SKU-9 Gadget\. A product with a price of 0 is refused unless it is marked as sold free of charge: SKU-9 Gadget\./)
})

test('a refused Component is said to be a part that is not sold on its own', async () => {
  const trace = [{ step: 1, code: 'line_refused', detail: { productId: 'p7', why: 'component' } }]
  const html = await resultView({ ...incomplete, reasons: ['product_unavailable'], trace }, { labels: { p7: 'SKU-7 Screw' } })
  assert.match(html, /Affected: SKU-7 Screw\. A Component is a part that is not sold on its own: SKU-7 Screw\./)
})

test('of several refused products, those refused for a price of 0 are named', async () => {
  const trace = [{ step: 1, code: 'line_refused', detail: { productId: 'p8', why: 'not_sellable' } }, { step: 1, code: 'line_refused', detail: { productId: 'p9', why: 'zero_price' } }]
  const html = await resultView({ ...incomplete, reasons: ['product_unavailable'], trace }, { labels: { p8: 'SKU-8 Widget', p9: 'SKU-9 Gadget' } })
  assert.match(html, /Affected: SKU-8 Widget, SKU-9 Gadget\. A product with a price of 0 is refused unless it is marked as sold free of charge: SKU-9 Gadget\./)
})
