import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import { RECORDED_FEE_KINDS, WOO_RECORDING_SCHEMA, assertNoPersonalData, censusRecording, insideGitWorkTree, codePlaceholder, closedCustomerRoles, newRedactionContext, recordedCatalogueEntry, recordedCoupon, recordedPastEnd, redactOrder, redactRuleRows, redactShopCatalogue, redactSku, validateRecording, type WooRecording } from '@/lib/ops/woo-recording'
import { classifyWcCouponLines } from '@/lib/connectors/woocommerce/sync/coupon-classification'
import { WCLC_FEE_KINDS } from '@/lib/connectors/woocommerce/sync/field-mapping'
import { readWcEuVatFacts } from '@/lib/connectors/woocommerce/sync/eu-vat-facts'
import { specialVatRegion } from '@/lib/domain/cart/quote/shipment-vat'
import { identityOf } from '@/lib/domain/cart/comparison/from-wc-order'
import { startFakeWooCommerce } from '@/tests/helpers/fake-woocommerce'
import { buildRecording, parseRecordArgs, woocommerceGet, writeRecording, type RecorderSources } from '@/scripts/record-woo-store'

const REAL_EMAIL = 'Jane.Doe@real-shop.example'
const REAL_NAME = 'Jane'
const REAL_SURNAME = 'Doerington'

/** A payload carrying personal data in every place a real WooCommerce order does, including the places a plugin adds. */
function personal(id: number, customerId: number): WcFullOrder {
  return {
    id, parent_id: 0, number: String(id), order_key: `wc_order_SECRETKEY${id}`, status: 'processing', currency: 'EUR', version: '9.9', prices_include_tax: false,
    date_created: '2026-12-01T10:00:00', date_modified: '2026-12-01T10:00:00', date_created_gmt: '2026-12-01T10:00:00', date_modified_gmt: '2026-12-01T10:00:00',
    discount_total: '0.00', discount_tax: '0.00', shipping_total: '4.00', shipping_tax: '0.80', cart_tax: '2.00', total: '30.80', total_tax: '2.80',
    customer_id: customerId, created_via: 'checkout', customer_note: 'Leave it with the neighbour at number 7 Elm Court',
    customer_ip_address: '203.0.113.77', customer_user_agent: 'Mozilla/5.0 (X11; PrivateAgent)', transaction_id: 'pi_3PrivateTransaction', payment_url: 'https://shop.example/pay/SECRETKEY', cart_hash: 'abcdef0123456789',
    payment_method: 'stripe_cc', payment_method_title: 'Card',
    billing: { first_name: REAL_NAME, last_name: REAL_SURNAME, company: 'Doerington Engineering', address_1: '12 Private Lane', address_2: 'Flat 4', city: 'Smalltown', state: '', postcode: 'ZZ1 9ZZ', country: 'FR', email: REAL_EMAIL, phone: '+33 1 23 45 67 89' },
    shipping: { first_name: REAL_NAME, last_name: REAL_SURNAME, company: '', address_1: '12 Private Lane', address_2: '', city: 'Smalltown', state: '', postcode: 'ZZ1 9ZZ', country: 'FR' },
    meta_data: [
      { id: 1, key: '_base_currency_exchange_rate', value: '0.8367' },
      { id: 2, key: '_billing_vat_number', value: 'FR12345678901' },
      { id: 3, key: '_ebay_user_id', value: 'private_ebay_handle' },
      { id: 4, key: '_plugin_blob', value: { who: 'Jane Doerington' } },
    ],
    line_items: [{ id: 5, name: 'Wire', product_id: 10, variation_id: 11, quantity: 1, tax_class: '', subtotal: '20.00', subtotal_tax: '4.00', total: '20.00', total_tax: '4.00', taxes: [], meta_data: [{ id: 6, key: 'pa_size', value: '10m' }, { id: 7, key: '_gift_message', value: 'Happy birthday Doerington' }], sku: 'SKU-1', price: 20 }],
    tax_lines: [{ id: 8, rate_code: 'FR-VAT', rate_id: 226, label: 'VAT', compound: false, tax_total: '2.00', shipping_tax_total: '0.80' }],
    shipping_lines: [{ id: 9, method_title: 'Courier', method_id: 'flat', total: '4.00', total_tax: '0.80', taxes: [], meta_data: [{ id: 10, key: 'Items', value: 'Wire x1 for Doerington' }] }],
    fee_lines: [], coupon_lines: [{ id: 11, code: 'JANE-DOE-10', discount: '1', discount_tax: '0', meta_data: [] }], refunds: [],
    pll_sync_post: { a: 'b' }, wpo_wcpdf_invoice_number: 'INV-Doerington-77',
    _links: { self: [{ href: 'https://shop.example/wp-json/wc/v3/orders/1' }] },
  } as unknown as WcFullOrder
}

test('redaction: no personal value survives anywhere in the serialised order, and the scan can fail', () => {
  const ctx = newRedactionContext(900_000)
  const out = [redactOrder(ctx, personal(4711, 321), 0), redactOrder(ctx, personal(4712, 0), 1)]
  const text = JSON.stringify(out)
  assertNoPersonalData(ctx, text)
  for (const needle of [REAL_EMAIL, REAL_NAME, REAL_SURNAME, 'Doerington', '12 Private Lane', 'Smalltown', 'ZZ1 9ZZ', '+33 1 23', '203.0.113.77', 'PrivateAgent', 'pi_3PrivateTransaction', 'SECRETKEY', 'neighbour', 'private_ebay_handle', 'FR12345678901', 'JANE-DOE', 'INV-Doerington', 'abcdef0123456789', 'shop.example']) {
    assert.ok(!text.toLowerCase().includes(needle.toLowerCase()), `${needle} survived`)
  }
  // The scan is the backstop for a field the redactor keeps on purpose: a SKU that spells the town is REFUSED, not stored.
  const leaky = personal(4714, 5)
  leaky.line_items[0]!.sku = 'Smalltown'
  const leakyCtx = newRedactionContext(900_000)
  const leakyOut = JSON.stringify(redactOrder(leakyCtx, leaky, 0))
  assert.throws(() => assertNoPersonalData(leakyCtx, leakyOut), /personal data survived redaction/)
  // The control: put one personal value back and the scan REFUSES.
  assert.throws(() => assertNoPersonalData(ctx, `${text} ${REAL_EMAIL}`), /personal data survived redaction/)
  assert.throws(() => assertNoPersonalData(ctx, `${text} 12 Private Lane`), /personal data survived redaction/)
})

test('an empty currency or total in a VAT record stays empty', () => {
  const order = personal(4730, 0)
  order.meta_data.push({ id: 90, key: 'vat_compliance_vat_paid', value: { by_rates: { 7: { name: 'x' } }, total: null, currency: null } } as never)
  const kept = redactOrder(newRedactionContext(900_000), order, 0).meta_data.find((m) => m.key === 'vat_compliance_vat_paid')!.value
  assert.deepEqual(kept, { by_rates: { recorded: 1 }, total: null, currency: null })
})

test('an unusual SKU gets its own replacement, the same on every order and in the catalogue', () => {
  const ctx = newRedactionContext(900_000)
  const skuOf = (sku: string, index: number) => {
    const order = personal(4720 + index, 0)
    order.line_items[0]!.sku = sku
    return redactOrder(ctx, order, index).line_items[0]!.sku
  }
  const first = skuOf('Nozzle 0.4 mm', 0)
  assert.match(first, /^redacted-sku-[0-9a-f]+$/)
  assert.notEqual(skuOf('Nozzle: 0.6 mm', 1), first, 'two products stay two products')
  assert.equal(skuOf('Nozzle 0.4 mm', 2), first)
  assert.equal(redactSku(ctx, 'Nozzle 0.4 mm'), first, 'the catalogue entry still matches the order line')
  assert.equal(redactSku(ctx, 'SKU-1'), 'SKU-1')
})

test('redaction keeps what the import and the money arithmetic need, and renumbers the ids', () => {
  const ctx = newRedactionContext(900_000)
  const [a, b] = [redactOrder(ctx, personal(4711, 321), 0), redactOrder(ctx, personal(4712, 321), 1)]
  assert.equal(a.id, 900_001)
  assert.equal(b.id, 900_002)
  assert.equal(a.number, '900001')
  assert.equal(a.total, '30.80')
  assert.equal(a.currency, 'EUR')
  assert.equal(a.billing.country, 'FR')
  assert.equal(a.line_items[0]!.sku, 'SKU-1')
  assert.equal(a.line_items[0]!.price, 20)
  assert.deepEqual(a.line_items[0]!.meta_data, [], 'a meta entry that is not on the keep list is dropped, key included')
  assert.equal(a.meta_data.find((m) => m.key === '_base_currency_exchange_rate')!.value, '0.8367')
  assert.deepEqual(a.meta_data.map((m) => m.key), ['_base_currency_exchange_rate', '_billing_vat_number'])
  assert.equal('_links' in (a as unknown as Record<string, unknown>), false)
  assert.match((a.coupon_lines[0] as { code: string }).code, /^coupon-\d+/)
  // The same buyer keeps ONE placeholder across orders (customer matching stays observable); a guest stays a guest.
  assert.equal(a.billing.email, b.billing.email)
  assert.equal(a.customer_id, b.customer_id)
  assert.notEqual(a.customer_id, 321)
  assert.match(a.billing.email ?? '', /^buyer-[0-9a-f]{10}@example\.invalid$/)
  const guest = redactOrder(ctx, personal(4713, 0), 2)
  assert.equal(guest.customer_id, 0)
  assert.equal(guest.billing.email, a.billing.email, 'a guest with the same address matches the registered buyer by e-mail')
})

test('a different salt gives different placeholders: nothing can be recomputed from the recording', () => {
  const one = redactOrder(newRedactionContext(900_000), personal(1, 5), 0)
  const two = redactOrder(newRedactionContext(900_000), personal(1, 5), 0)
  assert.notEqual(one.billing.email, two.billing.email)
})

function recording(orders: WcFullOrder[], pages: WooRecording['pages']): WooRecording {
  return { schemaVersion: 1, recordedAt: '2026-12-08T00:00:00Z', method: 'GET-only', statuses: ['processing'], perPage: 100, pages, orders, catalogue: [{ productId: 10, variationId: 11, sku: 'SKU-1', type: 'variation', status: 'publish', manageStock: false, stockQuantity: null }], taxRates: [{ id: 226, country: 'FR', state: '', rate: '20.0000', name: 'VAT', class: 'standard', compound: false, shipping: true, priority: 1 }] }
}

test('census counts the quirks and validateRecording refuses a malformed file', () => {
  const ctx = newRedactionContext(900_000)
  const orders = [redactOrder(ctx, personal(1, 5), 0), redactOrder(ctx, personal(2, 0), 1)]
  const census = censusRecording(recording(orders, [{ page: 1, status: 200, returned: 2, totalHeader: 2, totalPagesHeader: 1 }]))
  assert.equal(census.orders, 2)
  assert.equal(census.guestOrders, 1)
  assert.equal(census.guestOrdersWithEmail, 1)
  assert.equal(census.variationLines, 2)
  assert.equal(census.linesWithoutSku, 0)
  assert.equal(census.linesSkuNotInCatalogue, 0)
  assert.deepEqual(census.numericMoneyFields, { 'line.price': 2 })
  assert.deepEqual(census.taxRateIdsOnOrders, [226])
  assert.deepEqual(census.taxRateIdsNotInRecordedTable, [])
  assert.ok(census.topLevelKeysNotInTheTypedPayload.includes('pll_sync_post'), 'a plugin block keeps its key (the census names it) and loses its content')
  assert.throws(() => validateRecording({}), /not a WooCommerce recording/)
  assert.throws(() => validateRecording({ ...recording(orders, []), orders: [orders[0], orders[0]] }), /repeated id/)
})

test('recordedPastEnd reads the answer to the last page asked; the fake replays a non-200 and keeps answering 200 [] otherwise', async () => {
  const rec = recording([], [{ page: 1, status: 200, returned: 0, totalHeader: 0, totalPagesHeader: 0 }, { page: 2, status: 400, returned: 0, totalHeader: null, totalPagesHeader: null, errorCode: 'rest_post_invalid_page_number' }])
  assert.deepEqual(recordedPastEnd(rec), { status: 400, errorCode: 'rest_post_invalid_page_number' })
  const orders = [redactOrder(newRedactionContext(), personal(1, 5), 0)]
  const key = 'ck_x'
  const secret = 'cs_x'
  const auth = `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}`
  const replay = await startFakeWooCommerce({ orders, key, secret, pastEndReplay: { status: 400, errorCode: 'rest_post_invalid_page_number' } })
  const plain = await startFakeWooCommerce({ orders, key, secret, pastEndReplay: { status: 200 } })
  try {
    const past = await fetch(`${replay.url}/wp-json/wc/v3/orders?per_page=100&page=2`, { headers: { authorization: auth } })
    assert.equal(past.status, 400)
    assert.equal(((await past.json()) as { code: string }).code, 'rest_post_invalid_page_number')
    assert.equal((await fetch(`${replay.url}/wp-json/wc/v3/orders?per_page=100&page=1`, { headers: { authorization: auth } })).status, 200)
    const empty = await fetch(`${plain.url}/wp-json/wc/v3/orders?per_page=100&page=2`, { headers: { authorization: auth } })
    assert.equal(empty.status, 200)
    assert.deepEqual(await empty.json(), [])
  } finally {
    await replay.close()
    await plain.close()
  }
})

test('the committed fixture recording is valid, synthetic, and carries the quirks the rehearsal replays', () => {
  const text = readFileSync('tests/fixtures/woo-import/recorded-open-orders.json', 'utf8')
  const rec = validateRecording(JSON.parse(text))
  assert.equal(rec.orders.length, 6)
  assert.ok(rec.orders.every((o) => o.id >= 900_001), 'ids are renumbered')
  assert.ok(rec.orders.every((o) => (o.billing.email ?? '').endsWith('@example.invalid')))
  assert.equal(/\bip\b|203\.0\./i.test(text), false)
  const census = censusRecording(rec)
  assert.equal(census.guestOrders, 1, 'a guest order (customer_id 0)')
  assert.equal(census.linesWithoutSku, 1, 'a line with no SKU and product_id 0')
  assert.ok(census.variationLines >= 1, 'variation lines')
  assert.equal(census.pricesIncludeTaxOrders, 1)
  assert.ok(census.ordersWithFeeLines >= 1)
  assert.ok(census.shippingLinesWithoutTaxes >= 1)
  assert.deepEqual(census.numericMoneyFields['line.price'], census.lines, 'every line price is a number, not a string')
  assert.deepEqual(recordedPastEnd(rec), { status: 200, errorCode: undefined })
})

test('the recorder requires --env-file and --out', () => {
  assert.deepEqual(parseRecordArgs([]), { error: '--env-file and --out are required' })
  const ok = parseRecordArgs(['--env-file', '/a/b.env', '--out', '/c/d.json', '--statuses', 'processing,on-hold'])
  assert.ok(!('error' in ok))
  if (!('error' in ok)) assert.deepEqual(ok.statuses, ['processing', 'on-hold'])
})

/** One redacted recording of one order, serialised as the recorder writes it, after `edit` has set up the raw payload. */
function recordOne(edit: (order: WcFullOrder) => void, after: (redacted: WcFullOrder) => void = () => undefined): () => void {
  const ctx = newRedactionContext(900_000)
  const raw = personal(1, 5)
  edit(raw)
  const redacted = redactOrder(ctx, raw, 0)
  after(redacted)
  const text = `${JSON.stringify(recording([redacted], []), null, 2)}\n`
  return () => assertNoPersonalData(ctx, text)
}

const stateOf = (country: string, state: string): string => {
  const raw = personal(1, 5)
  raw.billing.country = country
  raw.billing.state = state
  return redactOrder(newRedactionContext(900_000), raw, 0).billing.state ?? ''
}

test('state: a county that repeats the town records without failing, and no typed text is kept', () => {
  for (const [city, state] of [['Surrey', 'Surrey'], ['SURREY', 'surrey'], ['Derby', 'Derbyshire']] as const) {
    let recorded: unknown[] = []
    assert.doesNotThrow(recordOne((o) => { o.billing.city = city; o.billing.state = state; o.shipping.city = city; o.shipping.state = state }, (r) => { recorded = [r.billing.state, r.shipping.state] }), `${city} / ${state}`)
    assert.deepEqual(recorded, ['', ''])
  }
})

test('state: a village or house name typed in address_1 and again as the state is removed', () => {
  for (const name of ['Little Snoring', 'Rose Cottage', 'Cornwall']) {
    let redacted: WcFullOrder | undefined
    assert.doesNotThrow(recordOne((o) => { o.billing.address_1 = name; o.billing.state = name; o.shipping.address_2 = name; o.shipping.state = name }, (r) => { redacted = r }), name)
    assert.doesNotMatch(JSON.stringify(redacted), new RegExp(name, 'i'))
  }
  // Text that appears ONLY in the state is dropped too, in any country, and a code is not a code outside its own country.
  for (const [country, state] of [['GB', 'Little Snoring'], ['US', 'Little Snoring'], ['PT', 'Rose Cottage'], ['GB', 'CA'], ['FR', 'PT-30']] as const) assert.equal(stateOf(country, state), '', `${country} ${state}`)
})

test('state: region codes from the fixed list survive', () => {
  for (const [country, code] of [['PT', 'PT-30'], ['PT', 'PT-20'], ['US', 'CA'], ['CA', 'QC'], ['AU', 'NSW'], ['ES', 'TF']] as const) assert.equal(stateOf(country, code), code)
  assert.equal(stateOf('us', ' ny '), 'NY')
  assert.equal(stateOf('GB', ''), '')
})

test('scan: a personal value left anywhere in the output fails, the state included', () => {
  for (const value of ['Little Snoring', 'Smalltown', REAL_SURNAME, '12 Private Lane', 'ZZ1 9ZZ', '+33 1 23 45 67 89', REAL_EMAIL]) {
    const edit = (o: WcFullOrder) => { if (value === 'Little Snoring') o.billing.address_1 = value }
    assert.throws(recordOne(edit, (r) => { r.shipping_lines[0]!.method_title = `Courier ${value}` }), /personal data survived redaction/, value)
    assert.throws(recordOne(edit, (r) => { r.billing.state = value }), /personal data survived redaction/, `${value} in the state`)
    assert.throws(recordOne(edit, (r) => { r.billing.city = value }), /personal data survived redaction/, `${value} in the city`)
  }
  // A value that JSON escapes is still found.
  assert.throws(recordOne((o) => { o.billing.company = 'The "Quoted" Company' }, (r) => { r.shipping_lines[0]!.method_title = 'The "Quoted" Company' }), /personal data survived redaction/)
})

function couponOrder(info: unknown, type = 'string'): WcFullOrder {
  const raw = personal(1, 5)
  raw.coupon_lines = [{ id: 11, code: 'JANE-DOE-10', discount: '1.00', discount_tax: '0.20', meta_data: [{ id: 1, key: 'coupon_info', value: type === 'string' ? JSON.stringify(info) : info }, { id: 2, key: 'gift_to', value: REAL_EMAIL }] }] as WcFullOrder['coupon_lines']
  return raw
}
const redactedInfo = (info: unknown, type = 'string') => {
  const ctx = newRedactionContext(900_000)
  const out = redactOrder(ctx, couponOrder(info, type), 0)
  assertNoPersonalData(ctx, JSON.stringify([out]))
  return { out, value: (out.coupon_lines[0] as unknown as { meta_data: Array<{ value: unknown }> }).meta_data[0]!.value }
}

test('coupon_info: the type and amount survive, the id and code are replaced, nothing else is kept', () => {
  // Ten digits, not four: a random token must not contain the coupon id by chance.
  const { out, value } = redactedInfo([4711471147, 'jane-doe-10', 'percent', 10, true, { email: REAL_EMAIL }])
  const line = out.coupon_lines[0] as unknown as { id: number; code: string; meta_data: Array<{ key: string; value: unknown }> }
  // The fifth slot says the coupon gave free shipping: it is kept only as `true`, and nothing after it is.
  assert.equal(value, JSON.stringify([line.id, line.code, 'percent', 10, true]))
  assert.equal(redactedInfo([1, 'x', 'percent', 10, REAL_EMAIL]).value, JSON.stringify([line.id, line.code, 'percent', 10]))
  assert.equal(line.meta_data.length, 1, 'no other entry of a coupon line is kept')
  assert.doesNotMatch(JSON.stringify(out.coupon_lines), /jane|doe|4711471147|real-shop/i)
  // WooCommerce writes a null type for a fixed-cart coupon; store credit stays store credit; an array stays an array.
  assert.equal(redactedInfo([1, 'x', null, '5.00']).value, JSON.stringify([line.id, line.code, null, '5.00']))
  assert.deepEqual(redactedInfo([1, 'x', 'smart_coupon', 50], 'array').value, [line.id, line.code, 'smart_coupon', 50])
  // Text in the type or amount slot never survives.
  assert.equal(redactedInfo([1, 'x', REAL_EMAIL, REAL_EMAIL]).value, JSON.stringify([line.id, line.code, 'unrecognised_type', 0]))
  assert.equal(redactedInfo([1, 'x', `gift_card for ${REAL_NAME}`, 1]).value, JSON.stringify([line.id, line.code, 'store_credit', 1]))
  assert.equal(redactedInfo([1, 'x', { name: REAL_NAME }, 1]).value, JSON.stringify([line.id, line.code, 0, 1]))
  // Anything that is not the array is blanked, so the importer still refuses it as unreadable.
  for (const junk of [{ discount_type: 'percent' }, REAL_EMAIL, [1, REAL_EMAIL]]) assert.equal(redactedInfo(junk).value, 'redacted')
})

test('coupon_info: kept only on coupon lines, and the classifier reads the recording as it read the original', () => {
  const raw = couponOrder([4711471147, 'jane-doe-10', 'percent', 10])
  raw.line_items[0]!.meta_data.push({ id: 99, key: 'coupon_info', value: JSON.stringify([1, REAL_EMAIL, 'percent', 1]) })
  const out = redactOrder(newRedactionContext(900_000), raw, 0)
  assert.ok(!out.line_items[0]!.meta_data.some((m) => m.key === 'coupon_info'))
  for (const [type, kind] of [['percent', 'DISCOUNT'], ['smart_coupon', 'STORE_CREDIT'], [null, 'UNKNOWN'], ['loyalty_points', 'UNKNOWN']] as const) {
    const before = couponOrder([1, 'save', type, 1])
    const after = redactOrder(newRedactionContext(900_000), before, 0)
    const classify = (o: WcFullOrder) => classifyWcCouponLines(o.coupon_lines, [], o.fee_lines).lines[0]!.kind
    // The original carries the extra e-mail meta; it says nothing about credit, so both read alike.
    assert.equal(classify(before), kind, String(type))
    assert.equal(classify(after), kind, String(type))
  }
})

test('coupon verdict: the redacted coupon classifies as the original did, store-credit evidence included, with no original text left', () => {
  type Meta = Array<{ id: number; key: string; value: unknown }>
  const info = (type: unknown, id = 1): Meta[number] => ({ id, key: 'coupon_info', value: JSON.stringify([77, 'zz-code', type, 1]) })
  const cases: Array<[string, string, Meta, 'DISCOUNT' | 'STORE_CREDIT' | 'UNKNOWN', boolean]> = [
    // label, code, meta, verdict, refused outright (credit conflict)
    ['known discount', 'save-doerington', [info('percent')], 'DISCOUNT', false],
    ['known discount with a credit word in its code', 'giftcard-doerington', [info('fixed_cart')], 'DISCOUNT', false],
    ['known store credit', 'sc-doerington', [info('smart_coupon')], 'STORE_CREDIT', false],
    ['credit-evidence unknown type', 'save-doerington', [info('giftcard')], 'UNKNOWN', true],
    ['credit-evidence unknown type with text', 'save-doerington', [info('Doerington wallet')], 'UNKNOWN', true],
    ['plain unknown', 'save-doerington', [info('loyalty_points')], 'UNKNOWN', false],
    ['no type', 'save-doerington', [info(null)], 'UNKNOWN', false],
    ['evidence only in the code', 'store-credit-doerington', [info('loyalty_points')], 'UNKNOWN', true],
    ['evidence only in the code, no type', 'wallet-doerington', [info(null)], 'UNKNOWN', true],
    ['evidence only in another record', 'save-doerington', [info(null), { id: 2, key: 'note', value: 'Doerington gift card' }], 'UNKNOWN', true],
    ['two records naming different unknown types', 'save-doerington', [info('alpha'), info('beta', 2)], 'UNKNOWN', true],
  ]
  for (const [label, code, meta, kind, refused] of cases) {
    const raw = personal(1, 5)
    raw.coupon_lines = [{ id: 11, code, discount: '1.00', discount_tax: '0.00', meta_data: meta }] as WcFullOrder['coupon_lines']
    const out = redactOrder(newRedactionContext(900_000), raw, 0)
    const verdict = (o: WcFullOrder) => {
      const line = classifyWcCouponLines(o.coupon_lines, [], []).lines[0]!
      return { kind: line.kind, refused: line.creditConflict }
    }
    assert.deepEqual(verdict(raw), { kind, refused }, `${label}: original`)
    assert.deepEqual(verdict(out), { kind, refused }, `${label}: redacted`)
    assert.doesNotMatch(JSON.stringify(out.coupon_lines), /doerington|giftcard|wallet|zz-code|loyalty|alpha|beta/i, label)
  }
})

test('unmodelled store-credit order records stay refused after redaction, and a zero stays accepted', () => {
  for (const [value, refused] of [[10, true], ['10.00', true], ['Doerington', true], [0, false], ['0.00', false], ['', false]] as const) {
    const raw = personal(1, 5)
    raw.coupon_lines = []
    raw.meta_data = [{ id: 1, key: '_woo_wallet_used', value }] as WcFullOrder['meta_data']
    const out = redactOrder(newRedactionContext(900_000), raw, 0)
    for (const order of [raw, out]) assert.equal(classifyWcCouponLines([], order.meta_data, []).signalProblems.length > 0, refused, JSON.stringify(value))
    assert.doesNotMatch(JSON.stringify(out.meta_data), /doerington|10/i)
  }
})

/** What must never reach a recording: the customer's own data, their coupon code, and numbers and text of the kind that identify them. */
const PLANTED = [REAL_NAME, REAL_SURNAME, 'Jane Doerington', REAL_EMAIL, '+33 1 23 45 67 89', '33123456789', '203.0.113.77', 'ZZ1 9ZZ', '12 Private Lane', 'JANE-DOE-10', 'Please ring Jane before noon'] as const

type Loose = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const orderMeta = (key: string, value: unknown) => (o: Loose) => { o.meta_data.push({ id: 90, key, value }) }
const couponMeta = (key: string, value: unknown) => (o: Loose) => { o.coupon_lines[0].meta_data.push({ id: 91, key, value }) }
const itemMeta = (key: string, value: unknown) => (o: Loose) => { o.line_items[0].meta_data.push({ id: 92, key, value }) }
const fee = { id: 12, name: 'Fee', total: '1.00', total_tax: '0.00', taxes: [], meta_data: [] }

/** Every field a recording keeps a value in, each with a way to put a planted value there. */
const PLANTS: Array<[string, (v: string) => (o: Loose) => void]> = [
  ['coupon_data.discount_type', (v) => couponMeta('coupon_data', { discount_type: v })],
  ['coupon_data rest', (v) => couponMeta('coupon_data', { discount_type: 'percent', id: v, code: v, amount: v, description: v, email_restrictions: [v], [v]: v })],
  ['coupon_data as text', (v) => couponMeta('coupon_data', JSON.stringify({ discount_type: 'percent', description: v }))],
  ['coupon_data junk', (v) => couponMeta('coupon_data', v)],
  ['contribution code', (v) => orderMeta('smart_coupons_contribution', { [v]: '1.00' })],
  ['contribution amount', (v) => orderMeta('smart_coupons_contribution', { 'JANE-DOE-10': v })],
  ['contribution junk', (v) => orderMeta('smart_coupons_contribution', v)],
  ['contribution list', (v) => orderMeta('smart_coupons_contribution', [v])],
  ['coupon base amount', (v) => couponMeta('discount_amount_base_currency', v)],
  ['coupon base tax', (v) => couponMeta('discount_amount_tax_base_currency', v)],
  ...['_o3d_ioss_vat_account', '_o3d_ioss_fx_rate', '_o3d_ioss_fx_pair', '_o3d_ioss_threshold_value', '_o3d_ioss_threshold_basis', '_o3d_ioss_status', '_o3d_ioss_reason', 'vat_compliance_vat_paid', 'is_vat_exempt', 'is_gift', '_base_currency_exchange_rate', '_wclc_eas_fees_folded']
    .map((key): [string, (v: string) => (o: Loose) => void] => [key, (v) => orderMeta(key, v)]),
  ['vat record total', (v) => orderMeta('vat_compliance_vat_paid', { by_rates: { [v]: v }, total: v, currency: 'EUR', note: v })],
  ['vat record currency', (v) => orderMeta('vat_compliance_vat_paid', JSON.stringify({ by_rates: v, total: '1', currency: v }))],
  ...['_o3d_is_voucher', '_o3d_is_voucher_for', '_wclc_fee', '_wclc_fee_kind', '_reduced_stock', '_line_total_base_currency', 'pa_size']
    .map((key): [string, (v: string) => (o: Loose) => void] => [`item ${key}`, (v) => itemMeta(key, v)]),
  ['meta key', (v) => orderMeta(v, 1)],
  ...['name', 'sku', 'tax_class', 'parent_name', 'global_unique_id', 'total', 'price', 'quantity', 'product_id', 'subtotal'].map((key): [string, (v: string) => (o: Loose) => void] => [`line ${key}`, (v) => (o) => { o.line_items[0][key] = v }]),
  ['line image', (v) => (o) => { o.line_items[0].image = { id: 1, src: v } }],
  ['line taxes', (v) => (o) => { o.line_items[0].taxes = [{ id: v, total: v, subtotal: v, note: v }] }],
  ...['method_title', 'method_id', 'instance_id', 'tax_status'].map((key): [string, (v: string) => (o: Loose) => void] => [`shipping ${key}`, (v) => (o) => { o.shipping_lines[0][key] = v }]),
  ...['name', 'amount', 'tax_class', 'note'].map((key): [string, (v: string) => (o: Loose) => void] => [`fee ${key}`, (v) => (o) => { o.fee_lines = [{ ...fee, [key]: v }] }]),
  ...['label', 'rate_code', 'tax_total', 'rate_id'].map((key): [string, (v: string) => (o: Loose) => void] => [`tax line ${key}`, (v) => (o) => { o.tax_lines[0][key] = v }]),
  ['tax line meta', (v) => (o) => { o.tax_lines[0].meta_data = [{ id: 1, key: 'note', value: v, display_value: v }] }],
  ...['discount', 'discount_type', 'nominal_amount'].map((key): [string, (v: string) => (o: Loose) => void] => [`coupon ${key}`, (v) => (o) => { o.coupon_lines[0][key] = v }]),
  ['country', (v) => (o) => { o.shipping.country = v }],
  ['refund total', (v) => (o) => { o.refunds = [{ id: 1, total: v, reason: v }] }],
  ...['status', 'currency', 'version', 'total', 'date_created', 'date_paid_gmt', 'payment_method', 'payment_method_title', 'created_via', 'lang', 'currency_symbol', 'store_credit_used', 'some_plugin_number', 'some_plugin_text']
    .map((key): [string, (v: string) => (o: Loose) => void] => [`order ${key}`, (v) => (o) => { o[key] = v }]),
  ['order number-typed plugin field', (v) => (o) => { o.some_plugin_phone = Number(v.replace(/\D/g, '') || 0) }],
]

test('privacy: personal data planted in every kept field is removed, or the recording is refused', () => {
  let removed = 0
  let refused = 0
  for (const [field, plant] of PLANTS) {
    for (const value of PLANTED) {
      // A SKU is the shop's own catalogue code and may be all digits, so its shape cannot tell one from a typed phone number; a customer does not write it.
      if (field === 'line sku' && value === '33123456789') continue
      const ctx = newRedactionContext(900_000, Buffer.alloc(32, 7))
      const raw = personal(1, 5)
      plant(value)(raw as unknown as Loose)
      const text = JSON.stringify(redactOrder(ctx, raw, 0))
      try {
        assertNoPersonalData(ctx, text)
      } catch (error) {
        assert.match(String(error), /survived redaction/, `${field} <- ${value}`)
        refused += 1
        continue
      }
      removed += 1
      // Accepted by the scan: then no part of the planted value is in the file.
      for (const needle of [value, ...value.split(/[ @-]/).filter((part) => /^(jane|doerington|private|ring)$/i.test(part)), value.replace(/\D/g, '').length >= 8 ? value.replace(/\D/g, '') : value]) {
        assert.ok(!text.toLowerCase().includes(needle.toLowerCase()), `${field} <- ${value}: ${needle} is in the recording`)
      }
    }
  }
  assert.ok(removed > 500 && refused < removed, `${removed} removed, ${refused} refused`)
})

test('privacy: an original coupon code left anywhere is refused, as a whole word only', () => {
  const ctx = newRedactionContext(900_000)
  const raw = personal(1, 5)
  raw.coupon_lines = [{ id: 1, code: 'ship', discount: '1', discount_tax: '0', meta_data: [] }] as WcFullOrder['coupon_lines']
  raw.meta_data.push({ id: 2, key: 'smart_coupons_contribution', value: { 'orphan-gift-77': 1 } } as WcFullOrder['meta_data'][number])
  const text = JSON.stringify(redactOrder(ctx, raw, 0))
  assertNoPersonalData(ctx, text) // "ship" inside "shipping" is not the code
  for (const code of ['ship', 'orphan-gift-77']) assert.throws(() => assertNoPersonalData(ctx, `${text} "${code.toUpperCase()}"`), /a coupon code survived redaction/, code)
})

test('store credit: legacy coupon_data and smart_coupons_contribution classify as the original did, with the codes replaced', () => {
  const verdict = (o: WcFullOrder) => {
    const c = classifyWcCouponLines(o.coupon_lines, o.meta_data, [], { orderCurrency: o.currency, baseCurrency: 'GBP' })
    return { kinds: c.lines.map((l) => l.kind), conflict: c.lines.map((l) => l.creditConflict), problems: c.signalProblems.length, credit: c.creditGross.toString() }
  }
  const data = (type: unknown) => ({ id: 1, key: 'coupon_data', value: { id: 4711471147, code: 'jane-doe-10', discount_type: type, description: `for ${REAL_EMAIL}` } })
  const base = (amount: string) => [{ id: 2, key: 'discount_amount_base_currency', value: amount }, { id: 3, key: 'discount_amount_tax_base_currency', value: '0' }]
  type Case = [string, Array<{ code: string; meta: unknown[] }>, unknown, string[]]
  const cases: Case[] = [
    ['credit typed by coupon_data alone', [{ code: 'jane-doe-10', meta: [data('smart_coupon')] }], undefined, ['STORE_CREDIT']],
    ['discount typed by coupon_data alone', [{ code: 'jane-doe-10', meta: [data('percent')] }], undefined, ['DISCOUNT']],
    ['credit listed by the contribution map', [{ code: 'Jane-Doe-10', meta: [data('smart_coupon')] }], { 'jane-doe-10': '12' }, ['STORE_CREDIT']],
    ['contribution map as text, foreign currency', [{ code: 'jane-doe-10', meta: base('10.00') }], JSON.stringify({ 'jane-doe-10': 10 }), ['STORE_CREDIT']],
    ['contribution disagrees with the type', [{ code: 'jane-doe-10', meta: [data('percent')] }], { 'jane-doe-10': '12' }, ['UNKNOWN']],
    ['contribution amount disagrees', [{ code: 'jane-doe-10', meta: [data('smart_coupon')] }], { 'jane-doe-10': '5' }, ['STORE_CREDIT']],
    ['contribution for no coupon line', [{ code: 'jane-doe-10', meta: [data('percent')] }], { 'other-doerington': '12' }, ['DISCOUNT']],
    ['unreadable contribution amount', [{ code: 'jane-doe-10', meta: [data('smart_coupon')] }], { 'jane-doe-10': REAL_SURNAME }, ['STORE_CREDIT']],
    ['empty contribution', [{ code: 'jane-doe-10', meta: [data('percent')] }], {}, ['DISCOUNT']],
    ['contribution that is not a map', [{ code: 'jane-doe-10', meta: [data('percent')] }], 'Jane', ['DISCOUNT']],
    ['coupon_data with no type', [{ code: 'jane-doe-10', meta: [data(undefined)] }], undefined, ['UNKNOWN']],
    ['credit words only in the code, two lines sharing it', [{ code: 'giftcard-doe', meta: [data('loyalty')] }, { code: 'giftcard-doe', meta: [] }], { 'giftcard-doe': '24' }, ['STORE_CREDIT', 'STORE_CREDIT']],
  ]
  for (const [label, coupons, contribution, kinds] of cases) {
    const raw = personal(1, 5)
    raw.coupon_lines = coupons.map((c, i) => ({ id: i + 1, code: c.code, discount: '10.00', discount_tax: '2.00', meta_data: c.meta })) as WcFullOrder['coupon_lines']
    if (contribution !== undefined) raw.meta_data.push({ id: 80, key: 'smart_coupons_contribution', value: contribution } as WcFullOrder['meta_data'][number])
    const ctx = newRedactionContext(900_000)
    const out = redactOrder(ctx, raw, 0)
    const text = JSON.stringify(out)
    assertNoPersonalData(ctx, text)
    assert.deepEqual(verdict(out), verdict(raw), label)
    if (label !== 'credit words only in the code, two lines sharing it') assert.deepEqual(verdict(out).kinds, kinds, label)
    assert.doesNotMatch(text, /jane|doe-10|doerington|4711471147|giftcard-doe/i, label)
  }
})

test('scheme facts: the recording gives the EU VAT resolver the same facts as the order did', () => {
  const raw = personal(1, 5)
  raw.shipping.country = 'DE'
  raw.meta_data = [
    { id: 1, key: '_o3d_ioss_vat_account', value: '822' },
    { id: 2, key: '_o3d_ioss_fx_rate', value: '1.17' },
    { id: 3, key: '_o3d_ioss_fx_pair', value: 'GBP>EUR' },
    { id: 4, key: '_o3d_ioss_threshold_value', value: '23.40' },
    { id: 5, key: '_o3d_ioss_reason', value: `kept for ${REAL_NAME} [FX meta already present and different from this decision; left unchanged: x]` },
    { id: 6, key: 'vat_compliance_vat_paid', value: { by_rates: { 226: { note: REAL_EMAIL } }, total: 2.8, currency: 'EUR' } },
    { id: 7, key: 'is_vat_exempt', value: 'no' },
  ] as WcFullOrder['meta_data']
  const ctx = newRedactionContext(900_000)
  const out = redactOrder(ctx, raw, 0)
  assertNoPersonalData(ctx, JSON.stringify(out))
  const facts = (o: WcFullOrder) => {
    const f = readWcEuVatFacts(o)
    return { account: f.pluginVatAccount, fx: f.pluginFx, conflict: f.pluginFxConflict, record: f.vatRecord, exempt: f.vatExempt, unreadable: f.unreadable, rateTax: f.rateTax, goods: f.goodsLines.map((g) => g.total) }
  }
  assert.deepEqual(facts(out), facts(raw))
  assert.equal(facts(out).account, '822')
  // A value of the wrong shape stays present and unreadable: it never turns into "not recorded".
  raw.meta_data[0]!.value = REAL_EMAIL
  raw.meta_data[1]!.value = REAL_NAME
  const bad = readWcEuVatFacts(redactOrder(newRedactionContext(900_000), raw, 0))
  assert.equal(bad.pluginVatAccount, 'redacted')
  assert.equal(bad.pluginFx.state, 'incomplete')
})

test('lines: what the import reads survives, free text becomes fixed words', () => {
  const raw = personal(1, 5) as unknown as Loose
  raw.fee_lines = [{ ...fee, name: `Wallet of ${REAL_NAME}`, total: '-1.00' }, { ...fee, name: `Gift wrap for ${REAL_NAME}`, meta_data: [{ id: 1, key: '_wclc_fee', value: 'yes' }, { id: 2, key: '_wclc_fee_kind', value: 'duty_fee' }] }]
  const out = redactOrder(newRedactionContext(900_000), raw as unknown as WcFullOrder, 0) as unknown as Loose
  assert.deepEqual(out.fee_lines.map((f: Loose) => [f.name, f.total]), [['Fee (store credit)', '-1.00'], ['Fee', '1.00']])
  assert.deepEqual(out.fee_lines[1].meta_data.map((m: Loose) => m.value), ['yes', 'duty_fee'])
  assert.equal(out.line_items[0].name, 'Recorded product 10')
  assert.equal(out.shipping_lines[0].method_title, 'Shipping')
  assert.equal(out.shipping_lines[0].method_id, 'flat')
  assert.equal(out.tax_lines[0].rate_id, 226)
  assert.equal(out.tax_lines[0].tax_total, '2.00')
  assert.equal(out.payment_method_title, 'stripe_cc')
  assert.deepEqual(RECORDED_FEE_KINDS, [...WCLC_FEE_KINDS])
})

test('privacy: a field named like a built-in object member is redacted like any other unknown field', () => {
  const names = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'toLocaleString', '__proto__', '__defineGetter__']
  // Built from text, so that `__proto__` is an own field as it is in a payload read from the store.
  const own = (name: string, value: unknown): Loose => JSON.parse(`{${JSON.stringify(name)}:${JSON.stringify(value)}}`) as Loose
  const put = (target: Loose, name: string, value: unknown) => Object.defineProperty(target, name, { value, enumerable: true, writable: true, configurable: true })
  const secret = 'Zebedee Quillfeather'
  for (const name of names) {
    for (const value of [secret, { note: secret }, [secret]]) {
      const raw = personal(1, 5) as unknown as Loose
      put(raw, name, value)
      put(raw.line_items[0], name, value)
      put(raw.shipping_lines[0], name, value)
      put(raw.tax_lines[0], name, value)
      put(raw.coupon_lines[0], name, value)
      raw.meta_data.push({ id: 70, key: name, value }, { id: 71, key: 'vat_compliance_vat_paid', value: own(name, value) })
      raw.line_items[0].meta_data.push({ id: 72, key: name, value })
      raw.coupon_lines[0].meta_data.push({ id: 73, key: 'coupon_data', value: { discount_type: 'percent', ...own(name, value) } }, { id: 74, key: 'coupon_data', value: own('discount_type', own(name, value)) })
      raw.meta_data.push({ id: 75, key: 'smart_coupons_contribution', value: own(name, value) })
      raw.billing.country = name
      const out = redactOrder(newRedactionContext(900_000), raw as unknown as WcFullOrder, 0) as unknown as Loose
      assert.doesNotMatch(JSON.stringify(out), /zebedee|quillfeather/i, name)
      // Nothing was smuggled onto a prototype either.
      for (const object of [out, out.line_items[0], out.shipping_lines[0], out.tax_lines[0], out.coupon_lines[0]]) assert.equal(Object.getPrototypeOf(object), Object.prototype, name)
    }
  }
})

// --- Schema 2: what a replay of the recording through the cart engine needs ---

const restProduct = {
  sku: 'WIDGET-1', type: 'simple', status: 'publish', virtual: false, manage_stock: true, stock_quantity: 4, parent_id: 0,
  regular_price: '12.49', sale_price: '9.99', date_on_sale_from_gmt: '2026-01-01T00:00:00', date_on_sale_to_gmt: null, date_modified_gmt: '2026-11-02T09:00:00',
  categories: [{ id: 15, name: 'Widgets', slug: 'widgets' }], weight: '0.25', dimensions: { length: '10', width: '5', height: '' },
  tax_class: '', shipping_class: 'small', description: 'Ask Jane Doerington', customs_commodity_code: '8477900000', customs_country_of_origin: 'CN',
  meta_data: [{ id: 1, key: '_supplier_contact', value: REAL_EMAIL }],
}

test('schema 2 keeps prices, categories, weight, HS code and origin in the catalogue', () => {
  const ctx = newRedactionContext(900_000)
  const entry = recordedCatalogueEntry(ctx, { productId: 10, variationId: 0 }, restProduct)
  assert.deepEqual(entry, {
    productId: 10, variationId: 0, sku: 'WIDGET-1', type: 'simple', status: 'publish',  virtual: false, parentId: 0,
    regularPrice: '12.49', salePrice: '9.99', saleFrom: '2026-01-01T00:00:00', saleTo: null, modifiedAt: '2026-11-02T09:00:00',
    categoryIds: ['15'], weight: '0.25', length: '10', width: '5', height: null, hsCode: '8477900000', countryOfOrigin: 'CN', taxClass: '', shippingClass: 'small',
  })
  // Free text never comes with it, a price that is no amount is not read as none, and the catalogue structure uses the same SKU replacement.
  assert.doesNotMatch(JSON.stringify(entry), /doerington|real-shop/i)
  assert.equal(recordedCatalogueEntry(ctx, { productId: 10, variationId: 0 }, { ...restProduct, regular_price: REAL_EMAIL }).regularPrice, 'redacted')
  assert.equal(recordedCatalogueEntry(ctx, { productId: 10, variationId: 11 }, { ...restProduct, parent_id: undefined }).parentId, 10)
  // A flag the shop did not answer is recorded as not known, never as "physical".
  for (const [answered, recorded] of [[true, true], [false, false], [undefined, null], ['yes', null]] as const) {
    assert.equal(recordedCatalogueEntry(ctx, { productId: 10, variationId: 0 }, { ...restProduct, virtual: answered }).virtual, recorded, String(answered))
  }
  const map = redactShopCatalogue(ctx, {
    defaultLanguage: 'en',
    products: [{ id: '10', parentId: null, variation: false, sku: 'Nozzle 0.4 mm', group: null, sellable: true, categoryIds: ['15'], brandIds: [] }],
    categories: [{ id: '15', parentId: null, group: null }], brands: [],
  })
  assert.equal(map.products[0]!.sku, redactSku(ctx, 'Nozzle 0.4 mm'))
  assert.equal(map.categories.length, 1)
})

test('schema 2 keeps a customer role only from the closed list', () => {
  const ctx = newRedactionContext(900_000)
  assert.deepEqual(closedCustomerRoles(ctx, ['customer', 'subscriber', 'wholesale']), ['customer', 'subscriber', 'wholesale'])
  assert.deepEqual(closedCustomerRoles(ctx, ['jane_doerington_vip', 'shop_manager', 'customer']), ['customer', 'role-1', 'role-2'])
  assert.deepEqual(closedCustomerRoles(ctx, []), [])
})

test('coupon codes are replaced by coupon-<n> and the same code maps to the same placeholder in orders and in the coupon list', () => {
  const ctx = newRedactionContext(900_000)
  // The rule rows are redacted first: a cart label is how the shop names a rule's virtual coupon line.
  const [rule] = redactRuleRows(ctx, [{
    id: '3', enabled: '1', deleted: '0', exclusive: '0', priority: '1', apply_to: null, usage_limit_reached: false,
    filters: JSON.stringify([{ type: 'product_sku', method: 'in_list', value: ['Nozzle 0.4 mm'] }]),
    product_adjustments: JSON.stringify({ type: 'percentage', value: '5', cart_label: 'Doerington Days', apply_as_cart_rule: '1' }),
    conditions: '[]', date_from: null, date_to: null, modified_on: '2026-11-01 10:00:00', additional: JSON.stringify({ condition_relationship: 'and', note: 'for Jane' }),
  }])
  const coupons = (order: WcFullOrder, codes: string[]) => {
    order.coupon_lines = codes.map((code, i) => ({ id: 50 + i, code, discount: '1.00', discount_tax: '0.20', meta_data: [] })) as unknown as WcFullOrder['coupon_lines']
    return order
  }
  const read = (order: WcFullOrder, index: number) => redactOrder(ctx, order, index).coupon_lines.map((line) => (line as { code: string }).code)
  const first = read(coupons(personal(1, 0), ['JANE10', 'doerington days', 'wlr-abc-def']), 0)
  const second = read(coupons(personal(2, 0), ['SPRING', 'jane10 ']), 1)
  assert.deepEqual(first, ['coupon-1', 'rule-label-1', 'wlr-coupon-2'])
  assert.deepEqual(second, ['coupon-3', 'coupon-1'])
  const listed = recordedCoupon(ctx, 'Jane10', { discount_type: 'percent', amount: '10', email_restricted: false, meta_data: [] })
  assert.equal(listed.code, 'coupon-1')
  assert.equal(JSON.parse(rule!.product_adjustments as string).cart_label, 'rule-label-1')
  assert.equal(JSON.parse(rule!.filters as string)[0].value[0], redactSku(ctx, 'Nozzle 0.4 mm'))
  assert.equal(rule!.modified_on, '2026-11-01 10:00:00')
  assert.doesNotMatch(JSON.stringify(rule), /doerington|for jane/i)
  // A store-credit code keeps its marker.
  assert.match(read(coupons(personal(3, 0), ['gift card 99']), 2)[0]!, /^coupon-\d+-STORE_CREDIT$/)
})

test('a coupon row keeps what the engine judges it by, and no e-mail address: only whether there is a restriction', () => {
  const ctx = newRedactionContext(900_000)
  const { row } = recordedCoupon(ctx, 'jane10', {
    discount_type: 'percent', amount: '10', date_expires_gmt: null, minimum_amount: '20.00', maximum_amount: '', product_ids: [10], excluded_product_ids: [],
    product_categories: [15], excluded_product_categories: [], exclude_sale_items: false, individual_use: true, free_shipping: false, usage_limit: 5, usage_count: 1,
    usage_limit_per_user: null, limit_usage_to_x_items: null, date_modified_gmt: '2026-11-02T09:00:00', other_restrictions: false,
    email_restrictions: [REAL_EMAIL], used_by: [REAL_EMAIL, '77'], description: `For ${REAL_NAME}`,
    meta_data: [{ key: '_coupon_currency_data', value: { EUR: { coupon_amount: '12', minimum_amount: '', maximum_amount: REAL_EMAIL } } }, { key: 'gift_to', value: REAL_EMAIL }],
  })
  assert.equal(row.email_restricted, true)
  assert.deepEqual(row.meta_data, [{ key: '_coupon_currency_data', value: { EUR: { coupon_amount: '12', minimum_amount: '', maximum_amount: 'redacted' } } }])
  assert.deepEqual([row.amount, row.product_ids, row.product_categories, row.usage_limit, row.individual_use], ['10', [10], [15], 5, true])
  const text = JSON.stringify(row)
  assert.doesNotMatch(text, /jane|real-shop|used_by|email_restrictions|description/i)
  // The scan knows the addresses it was shown: one that survived elsewhere refuses the recording.
  assert.throws(() => assertNoPersonalData(ctx, `${text} ${REAL_EMAIL}`), /personal data survived redaction/)
})

test('a schema 1 recording still validates', () => {
  const recording = JSON.parse(readFileSync('tests/fixtures/woo-import/recorded-open-orders.json', 'utf8')) as WooRecording
  assert.equal(recording.schemaVersion, 1)
  assert.equal(validateRecording(recording).orders.length, recording.orders.length)
  assert.equal(WOO_RECORDING_SCHEMA, 2)
  const shop = { catalogueMap: { defaultLanguage: null, products: [], categories: [], brands: [] }, rules: [], coupons: [], customerRoles: {}, parents: [] }
  assert.equal(validateRecording({ ...recording, schemaVersion: 2, shop }).schemaVersion, 2)
  assert.throws(() => validateRecording({ ...recording, schemaVersion: 2 }), /shop/)
  assert.throws(() => validateRecording({ ...recording, schemaVersion: 3, shop }), /not a WooCommerce recording/)
})

test('assertNoPersonalData still throws when a postcode, a coupon code or an email survives', () => {
  const ctx = newRedactionContext(900_000)
  const order = personal(4740, 0)
  const out = JSON.stringify(redactOrder(ctx, order, 0))
  assertNoPersonalData(ctx, out)
  for (const left of ['ZZ1 9ZZ', 'jane-doe-10', REAL_EMAIL]) assert.throws(() => assertNoPersonalData(ctx, `${out} ${left} `), /survived redaction/, left)
})

test('Spain and Portugal: a fixed postcode of the same VAT region, never the customer\'s digits', () => {
  const ctx = newRedactionContext(900_000)
  const written = (country: string, postcode: string, state = '') => {
    const order = personal(4750, 0)
    order.billing = { ...order.billing, country, postcode, state }
    order.shipping = { ...order.shipping, country, postcode, state }
    const out = redactOrder(ctx, order, 0)
    assertNoPersonalData(ctx, JSON.stringify(out))
    return (out.shipping as { postcode: string }).postcode
  }
  const cases: [string, string, string, string?][] = [
    ['ES', '28013', '28001'], ['ES', '35500', '35001'], ['ES', '38700', '35001'], ['ES', '51005', '51001'], ['ES', '52006', '52001'], ['ES', 'no code here', '35001', 'TF'],
    ['PT', '4100-129', '1000-001'], ['PT', '9050-021', '9000-001'], ['PT', '9700-045', '9500-001'],
  ]
  for (const [country, from, expected, state] of cases) {
    const got = written(country, from, state)
    assert.equal(got, expected, `${country} ${from}`)
    const region = (postcode: string) => specialVatRegion({ country, postcode, state })?.region ?? 'mainland'
    assert.equal(region(got), region(from), `${country} ${from}: the VAT region`)
  }
  // A postcode that shows no region stays one that shows none.
  assert.equal(written('ES', 'around the corner'), 'FX1 1AA')
  assert.equal(written('PT', ''), '')
  assert.equal(written('FR', '28013'), 'FX1 1AA')
})

test('schema 2 keeps what the parts of an order are read from, and nothing typed beside it', () => {
  const order = personal(4760, 0)
  order.shipping_lines.push({ id: 90, method_title: 'Shipped by FedEx', method_id: 'flat', total: '0.00', total_tax: '0.00', taxes: [], meta_data: [] } as never)
  order.fee_lines = ['EU Import Duty', 'Import Duty', 'EU Duty', `Duty for ${REAL_SURNAME}`].map((name, i) => ({ id: 70 + i, name, total: '1.00', total_tax: '0.00', taxes: [], meta_data: [] })) as never
  order.line_items[0]!.meta_data.push({ id: 91, key: '_wdr_discounts', value: { initial_price: 20, saved: [`rule for ${REAL_SURNAME}`] } } as never)
  order.meta_data.push(
    { id: 92, key: '_stripe_fee', value: '0.52' } as never, { id: 93, key: '_stripe_net', value: '30.28' } as never, { id: 94, key: '_stripe_currency', value: 'EUR' } as never,
    { id: 95, key: '_paypal_fee', value: REAL_EMAIL } as never, { id: 96, key: '_paypal_currency', value: REAL_NAME } as never, { id: 97, key: '_vat_number', value: '' } as never,
  )
  const ctx = newRedactionContext(900_000)
  const out = redactOrder(ctx, order, 0)
  assertNoPersonalData(ctx, JSON.stringify(out))
  assert.deepEqual(out.shipping_lines.map((l) => l.method_title), ['Shipping', 'Shipped by FedEx'])
  assert.deepEqual(out.fee_lines.map((l) => l.name), ['EU Import Duty', 'Import Duty', 'EU Duty', 'Fee'])
  assert.deepEqual(out.line_items[0]!.meta_data.find((m) => m.key === '_wdr_discounts')!.value, { initial_price: 20 }, 'only the named figures are kept')
  const meta = (key: string) => out.meta_data.find((m) => m.key === key)!.value
  assert.deepEqual(['_stripe_fee', '_stripe_net', '_stripe_currency', '_paypal_fee', '_paypal_currency', '_vat_number', '_billing_vat_number'].map(meta), ['0.52', '30.28', 'EUR', 'redacted', 'redacted', '', 'redacted'])
})

/** A shop that answers the recorder's reads; `asked` lists them. */
function recorderShop(over: Partial<RecorderSources> = {}): { sources: RecorderSources; asked: string[] } {
  const asked: string[] = []
  const order = personal(4770, 321)
  order.coupon_lines = [
    { id: 11, code: 'JANE10', discount: '1.00', discount_tax: '0.20', meta_data: [] },
    { id: 12, code: 'doerington days', discount: '1.00', discount_tax: '0.20', meta_data: [] },
  ] as never
  const bodies: Record<string, unknown> = {
    'products/10/variations/11': { ...restProduct, sku: 'WIDGET-1-RED', categories: undefined },
    'products/10': { ...restProduct, sku: 'WIDGET', type: 'variable' },
    taxes: [{ id: 226, country: 'FR', state: '', rate: '20.0000', name: 'FR VAT', class: 'standard', compound: false, shipping: true, priority: 1 }],
  }
  const sources: RecorderSources = {
    get: async (route, query) => {
      asked.push(route)
      const page = query?.page ?? '1'
      if (route === 'orders') return { status: 200, body: page === '1' ? [order] : [], total: 1, totalPages: 1 }
      if (route === 'taxes') return { status: 200, body: page === '1' ? bodies.taxes : [], total: 1, totalPages: 1 }
      if (route === 'coupons') {
        return { status: 200, body: [Object.fromEntries((query!._fields!.split(',')).map((field) => [field, field === 'code' ? query!.code : field === 'email_restrictions' || field === 'meta_data' || field.endsWith('_ids') || field.endsWith('categories') ? [] : field === 'discount_type' ? 'percent' : field === 'amount' ? '10' : field.startsWith('date') || field.endsWith('amount') ? '' : field.startsWith('usage') || field.startsWith('limit') ? null : false]))], total: null, totalPages: null }
      }
      return { status: route in bodies ? 200 : 404, body: bodies[route] ?? null, total: null, totalPages: null }
    },
    rules: async () => ({ ok: true, value: [{ id: '3', filters: '[]', product_adjustments: JSON.stringify({ type: 'percentage', value: '5', cart_label: 'Doerington Days' }), usage_limit_reached: false }] }),
    catalogueMap: async () => ({ ok: true, value: { defaultLanguage: 'en', products: [{ id: '10', parentId: null, variation: false, sku: 'WIDGET', group: null, sellable: true, categoryIds: ['15'], brandIds: [] }], categories: [{ id: '15', parentId: null, group: null }], brands: [] } }),
    roles: async (ids) => ({ ok: true, value: Object.fromEntries(ids.map((id) => [String(id), ['customer', 'jane_vip']])) }),
    ...over,
  }
  return { sources, asked }
}

test('the recorder writes schema 2: the shop part with placeholders, and nothing personal', async () => {
  const { sources, asked } = recorderShop()
  const { recording, serialised } = await buildRecording(sources, ['processing'], () => {})
  assert.equal(validateRecording(JSON.parse(serialised)).schemaVersion, 2)
  assert.deepEqual(recording.catalogue.map((entry) => entry.sku), ['WIDGET-1-RED'])
  assert.deepEqual(recording.shop!.parents.map((entry) => entry.sku), ['WIDGET'])
  assert.deepEqual(recording.orders[0]!.coupon_lines.map((line) => (line as { code: string }).code), ['coupon-1', 'rule-label-1'])
  // A rule's label is no coupon: only the real code is asked for, and listed.
  assert.equal(asked.filter((route) => route === 'coupons').length, 1)
  assert.deepEqual(recording.shop!.coupons.map((coupon) => coupon.code), ['coupon-1'])
  assert.deepEqual(recording.shop!.customerRoles, { 500001: ['customer', 'role-1'] })
  assert.doesNotMatch(serialised, /jane|doerington|real-shop/i)
})

test('a shop read that fails stops the recording: nothing partial is produced', async () => {
  for (const source of ['rules', 'catalogueMap', 'roles'] as const) {
    const { sources } = recorderShop({ [source]: async () => ({ ok: false, code: 'helper_too_old' }) })
    await assert.rejects(buildRecording(sources, ['processing'], () => {}), /Helper plugin 1\.6\.0 or later/, source)
  }
  const { sources } = recorderShop()
  const get = sources.get
  await assert.rejects(buildRecording({ ...sources, get: async (route, query) => (route === 'coupons' ? { status: 500, body: null, total: null, totalPages: null } : get(route, query)) }, ['processing'], () => {}), /coupons could not be read/)
})

test('a coupon line with id 0 stays 0 and is named like a rule; a real coupon stays a coupon, whatever its name', () => {
  const ctx = newRedactionContext(900_000)
  redactRuleRows(ctx, [{ id: '1', product_adjustments: JSON.stringify({ cart_label: 'Autumn Days' }) }])
  const order = personal(4780, 0)
  order.coupon_lines = ([[0, 'autumn days'], [0, 'autumn sale off'], [4711, 'autumn days'], [4712, 'JANE10']] as const).map(([id, code], i) => (
    { id: 80 + i, code, discount: '1.00', discount_tax: '0.00', meta_data: [{ id: 1, key: 'coupon_info', value: JSON.stringify([id, code, 'percent', 10, true]) }] }
  )) as never
  const lines = redactOrder(ctx, order, 0).coupon_lines as unknown as { code: string; meta_data: { value: string }[] }[]
  assert.deepEqual(lines.map((line) => line.code), ['rule-label-1', 'rule-label-2', 'coupon-1', 'coupon-2'])
  const ids = lines.map((line) => (JSON.parse(line.meta_data[0]!.value) as unknown[])[0] as number)
  assert.deepEqual(ids.map((id) => id > 0), [false, false, true, true])
  assert.ok(!ids.includes(4711) && !ids.includes(4712), 'a real coupon id is replaced')
  assert.deepEqual([...ctx.askedCodes.values()], ['autumn days', 'JANE10'], 'no virtual line is asked about')
})

test('_wdr_discounts keeps its numbers and rule ids, and no title or label', () => {
  const record = {
    initial_price: 15.95, discounted_price: 14.354999999999999, initial_price_based_on_tax_settings: 19.14, saved_amount: 3.19, is_free_product: false,
    applied_rules: { 14: { id: 14, title: `Offer for ${REAL_SURNAME}`, type: 'bulk_discount', discount: { applied_in: 'product_level', discount_type: 'percentage', discount_value: 10, discount_quantity: 2, discount_label: `For ${REAL_NAME}`, discount_price: 1.595 } } },
  }
  const order = personal(4781, 0)
  order.line_items[0]!.meta_data.push({ id: 91, key: '_wdr_discounts', value: record } as never)
  const kept = redactOrder(newRedactionContext(900_000), order, 0).line_items[0]!.meta_data.find((m) => m.key === '_wdr_discounts')!.value
  assert.deepEqual(kept, {
    initial_price: 15.95, discounted_price: 14.354999999999999, saved_amount: 3.19, is_free_product: false,
    applied_rules: { 14: { id: 14, type: 'bulk_discount', discount: { applied_in: 'product_level', discount_type: 'percentage', discount_value: 10, discount_quantity: 2, discount_price: 1.595 } } },
  })
})

test('scan: a word of the recording is no leak: keys, numbers, dates and the redactor\'s own words are not searched', () => {
  const ctx = newRedactionContext(900_000)
  const order = personal(4782, 321)
  order.billing = { ...order.billing, last_name: 'Price', city: 'Order', postcode: '9000', company: 'Percent', first_name: 'Page', address_2: 'Rule' }
  order.shipping = { ...order.billing }
  order.line_items[0]!.name = 'x'
  order.coupon_lines = ['2026', 'percent', 'customer'].map((code, i) => ({ id: 80 + i, code, discount: '1.00', discount_tax: '0.00', meta_data: [{ id: 1, key: 'coupon_info', value: JSON.stringify([5 + i, code, 'percent', 10]) }] })) as never
  const out = redactOrder(ctx, order, 0)
  const file = { recordedAt: '2026-12-01T00:00:00.000Z', price: '9000.00', total: '2026', roles: ['customer'], orders: [out], page: 1, rule: { discount_type: 'percent' } }
  assert.doesNotThrow(() => assertNoPersonalData(ctx, JSON.stringify(file)))
})

test('scan: each kind of personal value inside longer free text is refused, naming the kind and not the value', () => {
  const kinds: [string, string][] = [
    ['name', REAL_SURNAME], ['address line', '12 Private Lane'], ['city', 'Smalltown'], ['postcode', 'ZZ1 9ZZ'], ['e-mail', REAL_EMAIL], ['phone', '+33 1 23 45 67 89'],
    ['company', 'Invented Widgets Ltd'], ['order key', 'wc_order_SECRETKEY4783'], ['transaction id', 'PAYPAL-TXN-99887766'],
  ]
  const ctx = newRedactionContext(900_000)
  const order = personal(4783, 0)
  order.billing = { ...order.billing, last_name: REAL_SURNAME, address_1: '12 Private Lane', city: 'Smalltown', postcode: 'ZZ1 9ZZ', email: REAL_EMAIL, phone: '+33 1 23 45 67 89', company: 'Invented Widgets Ltd' }
  order.order_key = 'wc_order_SECRETKEY4783'
  order.transaction_id = 'PAYPAL-TXN-99887766'
  redactOrder(ctx, order, 0)
  for (const [kind, value] of kinds) {
    for (const file of [{ note: `left with ${value}, thank you` }, { nested: [{ value: JSON.stringify(['a', `(${value})`]) }] }]) {
      assert.throws(() => assertNoPersonalData(ctx, JSON.stringify(file)), (error: Error) => {
        assert.match(error.message, new RegExp(`personal data survived redaction.*${kind}`), kind)
        assert.ok(!error.message.toLowerCase().includes(value.toLowerCase()), kind)
        return true
      })
    }
  }
  const coupon = newRedactionContext(900_000)
  codePlaceholder(coupon, 'JANE-DOE-10')
  assert.throws(() => assertNoPersonalData(coupon, JSON.stringify({ note: 'used jane-doe-10 today' })), /a coupon code survived redaction/)
})

test('the recorder takes chosen orders by id, keeps the id map apart, and names every id that does not come back', async () => {
  const parsed = parseRecordArgs(['--env-file', '/a/b.env', '--out', '/c/d.json', '--orders', '/e/ids.txt'])
  assert.equal(!('error' in parsed) && parsed.ordersFile, '/e/ids.txt')
  assert.ok('error' in parseRecordArgs(['--env-file', '/a', '--out', '/c', '--orders', '/e', '--statuses', 'completed']))
  const queries: Record<string, string>[] = []
  const { sources } = recorderShop()
  const get = sources.get
  const answering = (ids: number[]): RecorderSources => ({
    ...sources,
    get: async (route, query) => {
      if (route !== 'orders') return get(route, query)
      queries.push(query!)
      const asked = query!.include!.split(',').map(Number)
      return { status: 200, body: asked.filter((id) => ids.includes(id)).map((id) => ({ ...personal(id, 0), coupon_lines: [] })), total: null, totalPages: null }
    },
  })
  const many = Array.from({ length: 101 }, (_, i) => 1000 + i)
  const { recording, idMap } = await buildRecording(answering(many), { orderIds: many }, () => {})
  assert.deepEqual([queries.length, queries[0]!.status, queries[0]!.include!.split(',').length, queries[1]!.include], [2, 'any', 100, '1100'])
  assert.equal(recording.orders.length, 101)
  assert.deepEqual([idMap['900001'], idMap['900101']], [1000, 1100])
  await assert.rejects(buildRecording(answering([1000]), { orderIds: [1000, 1001, 1002] }, () => {}), /order\(s\) 1001, 1002 .*nothing was written/)
})

test('the recording and its id map are written outside the checkout, readable by their owner only', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'woo-record-'))
  try {
    const out = path.join(dir, 'recording.json')
    writeRecording(out, '{}\n', { '900001': 1000 })
    for (const file of [out, `${out}.order-ids.json`]) assert.equal(statSync(file).mode & 0o777, 0o600, file)
    assert.deepEqual(JSON.parse(readFileSync(`${out}.order-ids.json`, 'utf8')), { '900001': 1000 })
    assert.throws(() => writeRecording(out, '{}\n', {}), /exists/)
    assert.throws(() => writeRecording(path.resolve('tests/never-written.json'), '{}\n', {}), /inside a git work tree/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a recording holds no cost and no stock', async () => {
  const { sources } = recorderShop()
  const order = personal(4784, 0)
  order.coupon_lines = []
  order.line_items[0]!.meta_data.push({ id: 93, key: '_cogs_value_order_currency', value: '7.77' } as never)
  ;(order.line_items[0] as unknown as Record<string, unknown>).cogs_value = 7.77
  order.meta_data.push({ id: 98, key: '_cogs_total_value_order_currency', value: '7.77' } as never)
  const get = sources.get
  let fields = ''
  const { serialised, recording } = await buildRecording({ ...sources, get: async (route, query) => {
    if (route.startsWith('products')) fields = query!._fields!
    return route === 'orders' ? { status: 200, body: (query!.page ?? '1') === '1' ? [order] : [], total: 1, totalPages: 1 } : get(route, query)
  } }, ['processing'], () => {})
  // Without the recording's own timestamp, whose seconds and milliseconds can read 7.77 on their own.
  assert.doesNotMatch(JSON.stringify({ ...JSON.parse(serialised), recordedAt: undefined }), /7\.77|stockQuantity|manageStock/)
  assert.doesNotMatch(fields, /stock|cogs/)
  assert.equal(recording.catalogue[0]!.virtual, false)
})

test('a failed product, tax or order read writes nothing; a deleted product is recorded as deleted', async () => {
  const failing = (route: string, status: number, errorCode?: string, page?: string) => {
    const { sources } = recorderShop()
    const get = sources.get
    return buildRecording({ ...sources, get: async (asked, query) => (asked === route && (page === undefined || query?.page === page) ? { status, body: null, total: null, totalPages: null, errorCode } : get(asked, query)) }, ['processing'], () => {})
  }
  await assert.rejects(failing('products/10/variations/11', 500), /HTTP 500.*nothing was written/)
  await assert.rejects(failing('products/10', 403), /HTTP 403.*nothing was written/)
  await assert.rejects(failing('taxes', 500), /HTTP 500.*nothing was written/)
  await assert.rejects(failing('orders', 401), /HTTP 401.*nothing was written/)
  await assert.rejects(failing('orders', 500, undefined, '2'), /HTTP 500.*nothing was written/)
  // Past the last page the store may answer 400 with this code: that is the end, not a failure.
  assert.equal((await failing('orders', 400, 'rest_post_invalid_page_number', '2')).recording.orders.length, 1)
  assert.deepEqual((await failing('products/10/variations/11', 404)).recording.shop!.deletedProducts, ['11'])
  const gone = (await failing('products/10', 404)).recording
  assert.deepEqual([gone.shop!.deletedProducts, gone.shop!.parents], [['10'], []])
})

/** A recording of one order through the whole recorder, the shop's product carrying `productSku`. */
async function recorded(edit: (order: WcFullOrder) => void, productSku = 'WIDGET-1-RED') {
  const { sources } = recorderShop()
  const order = personal(4790, 0)
  order.coupon_lines = []
  edit(order)
  const get = sources.get
  return buildRecording({ ...sources, get: async (route, query) => {
    if (route === 'orders') return { status: 200, body: (query!.page ?? '1') === '1' ? [order] : [], total: 1, totalPages: 1 }
    const answer = await get(route, query)
    return route.startsWith('products') ? { ...answer, body: { ...(answer.body as object), sku: productSku } } : answer
  } }, ['processing'], () => {})
}

test('a name typed into an order line SKU, a meta key or an attribute value never reaches the file', async () => {
  const { recording, serialised } = await recorded((order) => {
    order.line_items[0]!.sku = 'CUSTOM-DOERINGTON'
    order.line_items[0]!.meta_data = [{ id: 1, key: 'pa_engraving', value: 'doerington' }] as never
    order.meta_data.push({ id: 90, key: '_note_for_Doerington', value: 'x' } as never)
  })
  assert.doesNotMatch(serialised, /doerington|pa_engraving|_note_for/i)
  assert.match(recording.orders[0]!.line_items[0]!.sku, /^redacted-sku-[0-9a-f]+$/)
  assert.deepEqual(recording.orders[0]!.line_items[0]!.meta_data, [])
  // personal()'s two plugin entries and its shipping note, and the two added here: 5.
  assert.equal(recording.droppedMetaEntries, 5)
})

test('a coupon code inside an order line SKU is replaced; a SKU of the shop\'s catalogue is kept', async () => {
  const code = { id: 80, code: 'save-ab12cd', discount: '1.00', discount_tax: '0.00', meta_data: [{ id: 1, key: 'coupon_info', value: JSON.stringify([5, 'save-ab12cd', 'percent', 10]) }] }
  const { recording, serialised } = await recorded((order) => {
    order.coupon_lines = [code] as never
    order.line_items[0]!.sku = 'GIFT-save-ab12cd'
  })
  assert.doesNotMatch(serialised, /ab12cd/)
  assert.match(recording.orders[0]!.line_items[0]!.sku, /^redacted-sku-/)
  assert.equal((await recorded((order) => { order.line_items[0]!.sku = 'WIDGET-1-RED' })).recording.orders[0]!.line_items[0]!.sku, 'WIDGET-1-RED')
})

test('an ordinary order is recorded: postcode 9000, surname Price, a product SKU that holds the word', async () => {
  const { recording } = await recorded((order) => {
    order.billing = { ...order.billing, last_name: 'Price', postcode: '9000', country: 'DK' }
    order.shipping = { ...order.billing }
    order.line_items[0]!.sku = 'KIT-PRICE-9000'
    order.total = '9000.00'
  }, 'KIT-PRICE-9000')
  assert.equal(recording.orders[0]!.line_items[0]!.sku, 'KIT-PRICE-9000')
})

test('scan: a number where no amount, id or date belongs is compared whole, and keys of an order are searched', () => {
  const ctx = newRedactionContext(900_000)
  const order = personal(4791, 0)
  order.billing = { ...order.billing, postcode: '10115', last_name: REAL_SURNAME }
  redactOrder(ctx, order, 0)
  for (const file of [{ surprise: '10115' }, { surprise: 10115 }, { orders: [{ line_items: [{ unexpected: 10115 }] }] }, { sku: 'CUSTOM-DOERINGTON' }]) {
    assert.throws(() => assertNoPersonalData(ctx, JSON.stringify(file)), /personal data survived redaction/, JSON.stringify(file))
  }
  assert.throws(() => assertNoPersonalData(ctx, JSON.stringify({ orders: [{ _note_for_Doerington: true }] })), /field kind: name/)
  // The same number as an amount or an id is no postcode.
  assert.doesNotThrow(() => assertNoPersonalData(ctx, JSON.stringify({ orders: [{ total: '10115', id: 10115, meta_data: [{ key: '_paypal_net', value: '10115' }] }] })))
})

test('a rule that shows no cart label is matched by its title, with one placeholder on both sides', () => {
  const ctx = newRedactionContext(900_000)
  const [row, plain] = redactRuleRows(ctx, [
    { id: '1', cart_title: 'Autumn Weeks', product_adjustments: JSON.stringify({ type: 'percentage', value: '5', apply_as_cart_rule: '1', cart_label: '' }) },
    { id: '2', product_adjustments: JSON.stringify({ type: 'percentage', value: '5', cart_label: '' }) },
  ])
  assert.equal((JSON.parse(row!.product_adjustments as string) as { cart_label: string }).cart_label, 'rule-label-1')
  assert.equal('cart_title' in row!, false)
  assert.equal((JSON.parse(plain!.product_adjustments as string) as { cart_label: string }).cart_label, '')
  const order = personal(4792, 0)
  order.coupon_lines = [{ id: 80, code: 'autumn weeks', discount: '1.00', discount_tax: '0.00', meta_data: [{ id: 1, key: 'coupon_info', value: JSON.stringify([0, 'autumn weeks', 'percent', 5]) }] }] as never
  assert.equal((redactOrder(ctx, order, 0).coupon_lines[0] as unknown as { code: string }).code, 'rule-label-1')
})

test('a recording is never written inside a git work tree, a symlink into one included', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'woo-record-'))
  try {
    const tree = path.join(dir, 'checkout')
    mkdirSync(path.join(tree, 'sub'), { recursive: true })
    writeFileSync(path.join(tree, '.git'), 'gitdir: elsewhere\n') // a worktree has a .git file
    symlinkSync(path.join(tree, 'sub'), path.join(dir, 'link'))
    symlinkSync(process.cwd(), path.join(dir, 'repo'))
    for (const out of [path.join(tree, 'r.json'), path.join(dir, 'link', 'r.json'), path.join(dir, 'repo', 'tests', 'never-written.json')]) {
      assert.throws(() => writeRecording(out, '{}\n', {}), /inside a git work tree/, out)
    }
    assert.equal(insideGitWorkTree(path.join(dir, 'link')), true)
    assert.equal(insideGitWorkTree(dir), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a postcode that is the representative one is not recorded: the second of a pair would tell whose it was', () => {
  const ctx = newRedactionContext(900_000)
  const written = (country: string, postcode: string, state = '') => {
    const order = personal(4790, 0)
    order.billing = { ...order.billing, country, postcode, state }
    order.shipping = { ...order.shipping, country, postcode, state }
    const out = redactOrder(ctx, order, 0)
    assertNoPersonalData(ctx, JSON.stringify([out, { shipping: { postcode: '1000-001' } }]))
    return (out.shipping as { postcode: string }).postcode
  }
  assert.equal(written('ES', '28001'), 'FX1 1AA')
  assert.equal(written('ES', 'ES-35001', 'TF'), 'FX1 1AA')
  // Portugal is compared on the four-digit part, so the customer's own digits are never written.
  assert.equal(written('PT', '1000'), 'FX1 1AA')
  assert.equal(written('PT', '1000-123'), 'FX1 1AA')
  assert.equal(written('PT', '9000-555'), 'FX1 1AA')
  assert.equal(written('PT', '1250-001'), '1000-001')
})

test('tax rates limited to postcodes or cities are left out of a recording, and counted', async () => {
  const rate = { id: 226, country: 'ES', state: '', rate: '21.0000', name: 'ES VAT', class: 'standard', compound: false, shipping: true, priority: 1, postcode: '', city: '', postcodes: [], cities: [] }
  const limited = [{ ...rate, id: 227, postcode: '35*' }, { ...rate, id: 228, cities: ['FIXTURETOWN'] }, { ...rate, id: 229, postcodes: ['51001'] }, { ...rate, id: 230, city: 'FIXTURETOWN' }]
  const { sources } = recorderShop()
  const { recording } = await buildRecording({ ...sources, get: async (route, query) => (route === 'taxes' ? { status: 200, body: query?.page === '1' ? [rate, ...limited] : [], total: 5, totalPages: 1 } : sources.get(route, query)) }, ['processing'], () => {})
  assert.deepEqual([recording.taxRates.map((one) => one.id), recording.limitedTaxRates], [[226], 4])
})

test('a label the rules parser refuses stays refused after redaction', () => {
  const ctx = newRedactionContext(900_000)
  const row = (label: string, id: string) => ({ id, cart_title: 'Invented Deal', product_adjustments: JSON.stringify({ type: 'percentage', value: '5', apply_as_cart_rule: '0', cart_label: label }) })
  const labels = redactRuleRows(ctx, ['0', 'Black & White', 'a<b', 'c\\d', 'Plain Days'].map((label, i) => row(label, String(i + 1))))
    .map((one) => (JSON.parse(one.product_adjustments as string) as { cart_label: string }).cart_label)
  assert.deepEqual(labels, ['0', 'rule-label-1&', 'rule-label-2&', 'rule-label-3&', 'rule-label-4'])
  // A label of "0" is as good as none: a cart rule with it is named by its title.
  const [titled] = redactRuleRows(ctx, [{ id: '9', cart_title: 'Invented Deal', product_adjustments: JSON.stringify({ apply_as_cart_rule: '1', cart_label: '0' }) }])
  assert.equal((JSON.parse(titled!.product_adjustments as string) as { cart_label: string }).cart_label, 'rule-label-5')
})

test('a role slug has the same placeholder in a rule condition and on a customer', async () => {
  const conditions = JSON.stringify([{ type: 'user_role', options: { operator: 'in_list', value: ['jane_vip', 'wholesale', 'woo_discount_rules_guest'] } }])
  const { sources } = recorderShop()
  const { recording, serialised } = await buildRecording({
    ...sources,
    rules: async () => ({ ok: true, value: [{ id: '3', filters: '[]', conditions, usage_limit_reached: false }] }),
    roles: async (ids) => ({ ok: true, value: Object.fromEntries(ids.map((id) => [String(id), ['jane_vip', 'other_firm', 'customer']])) }),
  }, ['processing'], () => {})
  const roles = (JSON.parse(recording.shop!.rules[0]!.conditions as string) as { options: { value: string[] } }[])[0]!.options.value
  assert.deepEqual(roles, ['role-1', 'wholesale', 'woo_discount_rules_guest'])
  assert.deepEqual(recording.shop!.customerRoles, { 500001: ['customer', 'role-1', 'role-2'] })
  assert.doesNotMatch(serialised, /jane|other_firm/i)
})

test('a surname that is a field name of an order does not refuse the recording', () => {
  for (const surname of ['Lang', 'Compound']) {
    const order = personal(4791, 0)
    order.billing = { ...order.billing, last_name: surname }
    Object.assign(order, { lang: 'en' })
    const ctx = newRedactionContext(900_000)
    assert.doesNotThrow(() => assertNoPersonalData(ctx, JSON.stringify({ schemaVersion: 2, orders: [redactOrder(ctx, order, 0)] })), surname)
  }
})

test('the free-shipping slot of coupon_info survives', () => {
  const info = redactOrder(newRedactionContext(900_000), couponOrder([7, 'JANE-DOE-10', 'percent', '10', true]), 0).coupon_lines[0]!.meta_data!.find((m) => m.key === 'coupon_info')!
  assert.deepEqual(JSON.parse(info.value as string).slice(2), ['percent', '10', true])
})

test('a list longer than the recorder reads stops the recording', async () => {
  for (const [route, last] of [['orders', 200], ['taxes', 20]] as const) {
    const { sources } = recorderShop()
    const get = sources.get
    const rows = route === 'orders' ? [personal(4790, 0)] : [{ id: 1, country: 'FR', rate: '20.0000' }]
    if (route === 'orders') rows[0] = { ...rows[0]!, coupon_lines: [] } as never
    let pages = 0
    const endless = { ...sources, get: (async (asked, query) => (asked === route ? { status: 200, body: (pages = Number(query!.page), rows), total: null, totalPages: null } : get(asked, query))) as RecorderSources['get'] }
    await assert.rejects(buildRecording(endless, ['processing'], () => {}), new RegExp(`${route}.*page ${last}.*nothing was written`), route)
    assert.equal(pages, last, route)
  }
})

test('a read of the store has a deadline that covers its body', async (t) => {
  // Headers at once, a body that never ends.
  const server = createServer((_request, response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.write('[') })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => { server.closeAllConnections(); server.close() })
  const get = woocommerceGet(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'Basic x', 200)
  const started = Date.now()
  await assert.rejects(get('orders'), { name: 'TimeoutError' })
  assert.ok(Date.now() - started < 10_000)
})

test('the VAT number field the shop\'s VAT plugin writes is recorded as present, never as its value, and the replay reads the buyer as a business', () => {
  const order = { ...personal(4761, 0), meta_data: [{ id: 1, key: 'VAT Number', value: 'FR12345678901' }] } as WcFullOrder
  const ctx = newRedactionContext(900_000)
  const out = redactOrder(ctx, order, 0)
  assertNoPersonalData(ctx, JSON.stringify(out))
  assert.deepEqual(out.meta_data, [{ id: 1, key: 'VAT Number', value: 'redacted' }])
  assert.equal(identityOf(out as never).customerType, 'business')
  assert.equal(identityOf(order as never).customerType, 'business')
})
