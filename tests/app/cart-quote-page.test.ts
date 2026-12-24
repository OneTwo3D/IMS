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
mock.module('@/lib/domain/cart/settings', { namedExports: { isCartEngineEnabled: async () => engineOn } })
mock.module('@/lib/auth/server', {
  namedExports: { authorizePage: async (permission: string) => (authorized ? { authorized: true, session: {} } : { authorized: false, permission }) },
})
let customersRead = 0
mock.module('@/app/actions/customers', { namedExports: { getCustomers: async () => { customersRead += 1; return [] } } })
mock.module('@/app/actions/currencies', { namedExports: { getCurrencies: async () => [{ code: 'GBP', name: 'Pound', active: true }] } })
mock.module('@/app/actions/cart-quote-test', { namedExports: { runTestQuote: async () => ({}) } })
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
  const html = render(React.createElement(BasketForm, { customers: [], currencies: [{ code: 'GBP', name: 'Pound' }], freeOptions: [], pending: false, onSubmit() {} }))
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
  assert.match(named('coupon_unsupported', { index: 0, why: 'other' }), /coupon/i)
  assert.match(named('rule_unsupported', { ruleId: '1', why: 'customer_roles_unknown' }), /roles/i)
  assert.match(named('provider_failed', { provider: 'balances' }), /store-credit/i)
  assert.match(named('provider_failed', { provider: 'duty' }), /test duty/i)
  assert.match(named('provider_failed', { provider: 'shipping' }), /test shipping/i)
  assert.deepEqual(silentSources([{ step: 1, code: 'converted', detail: {} }]), [])
})

test('every reason and known trace code has a text; an unknown one is shown as it is', async () => {
  const { reasonText, traceText } = await texts()
  for (const reason of ['no_lines', 'no_address', 'product_unavailable', 'no_exchange_rate', 'unsupported_rule', 'unsupported_coupon', 'shipping_unavailable', 'shipping_not_chosen', 'tax_rate_missing', 'duty_unavailable', 'balance_unavailable']) {
    assert.ok(reasonText(reason).length > 10, reason)
    assert.notEqual(reasonText(reason), reason)
  }
  assert.notEqual(traceText('rule_applied'), 'rule_applied')
  assert.equal(traceText('brand_new_code'), 'brand_new_code')
  assert.equal(traceText('toString'), 'toString')
})

test('money keeps every decimal and says when it is not known', async () => {
  const { money } = await texts()
  assert.deepEqual([money('1234.5', 'GBP'), money('13.473', 'EUR'), money(null, 'GBP')], ['£1,234.50', '€13.473', 'not known'])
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
  const at = '2026-12-01T10:00:00.000Z'
  const empty = buildRequest(EMPTY_FORM, at)
  assert.deepEqual([empty.input.shipTo, empty.input.billTo, empty.input.customer, empty.input.codes, empty.input.vatNumber, empty.input.pricedAt], [null, null, { kind: 'guest' }, [], null, at])
  assert.deepEqual(empty.options, { providers: 'test', testShipping: [], testDuty: null, testBusinessId: 'invalid' })
  const full = buildRequest({
    ...EMPTY_FORM, lines: [{ productId: 'p1', label: 'x', quantity: '3' }], customerId: 'c1', country: 'GB', postcode: ' CB1 1AA ', codes: ' ONE, two\nthree ',
    shipping: [{ key: 'row-1', label: 'Courier', net: '3.95' }, { key: 'row-2', label: '', net: '' }], shippingOptionId: 'row-1', duty: { duty: '2', salesTax: '', additional: '', excise: '', handling: '' },
  }, at)
  assert.deepEqual(full.input.lines, [{ productId: 'p1', quantity: 3 }])
  assert.deepEqual(full.input.customer, { kind: 'customer', customerId: 'c1' })
  assert.deepEqual(full.input.shipTo, { country: 'GB', state: null, postcode: 'CB1 1AA', city: null, line1: null, line2: null, company: null })
  assert.deepEqual(full.input.codes, ['ONE', 'two', 'three'])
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
  const { input, options } = buildRequest(form as Parameters<typeof buildRequest>[0], '2026-12-01T10:00:00.000Z')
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

test('the choice is cleared when the chosen row loses its price or is removed, and the select says so', async () => {
  const { setShippingRow, removeShippingRow } = await texts()
  const { BasketForm } = await client()
  const view = (initial: unknown) => render(React.createElement(BasketForm, { initial: initial as never, customers: [], currencies: [], freeOptions: [], pending: false, onSubmit() {} }))
  for (const form of [setShippingRow(await shippingForm(), 'row-2', { net: ' ' }), removeShippingRow(await shippingForm(), 'row-2')]) {
    assert.equal(form.shippingOptionId, '')
    assert.equal(await chosenInRequest(form), null)
    assert.match(view(form), /<option value="" selected="">None chosen<\/option>/)
  }
  assert.match(view(await shippingForm()), /<option value="row-2" selected="">B \(2\)<\/option>/)
})

test('the first row is chosen at the start, shown as having no price until it has one', async () => {
  const { EMPTY_FORM, setShippingRow } = await texts()
  const { BasketForm } = await client()
  const html = render(React.createElement(BasketForm, { customers: [], currencies: [], freeOptions: [], pending: false, onSubmit() {} }))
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
