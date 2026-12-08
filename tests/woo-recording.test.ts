import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import { assertNoPersonalData, censusRecording, newRedactionContext, recordedPastEnd, redactOrder, validateRecording, type WooRecording } from '@/lib/ops/woo-recording'
import { startFakeWooCommerce } from '@/tests/helpers/fake-woocommerce'
import { parseRecordArgs } from '@/scripts/record-woo-store'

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
  // The scan is the backstop for a field the redactor keeps on purpose: a shipping title that names the address is REFUSED, not stored.
  const leaky = personal(4714, 5)
  leaky.shipping_lines[0]!.method_title = 'Courier to 12 Private Lane'
  const leakyCtx = newRedactionContext(900_000)
  const leakyOut = JSON.stringify(redactOrder(leakyCtx, leaky, 0))
  assert.throws(() => assertNoPersonalData(leakyCtx, leakyOut), /personal data survived redaction/)
  // The control: put one personal value back and the scan REFUSES.
  assert.throws(() => assertNoPersonalData(ctx, `${text} ${REAL_EMAIL}`), /personal data survived redaction/)
  assert.throws(() => assertNoPersonalData(ctx, `${text} 12 Private Lane`), /personal data survived redaction/)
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
  assert.deepEqual(a.line_items[0]!.meta_data.map((m) => [m.key, m.value]), [['pa_size', '10m'], ['_gift_message', 'redacted']])
  assert.equal(a.meta_data.find((m) => m.key === '_base_currency_exchange_rate')!.value, '0.8367')
  assert.equal(a.meta_data.find((m) => m.key === '_ebay_user_id')!.value, 'redacted', 'a plugin value is replaced, its key stays')
  assert.deepEqual(a.meta_data.find((m) => m.key === '_plugin_blob')!.value, {}, 'an object value keeps its type, loses its content')
  assert.equal('_links' in (a as unknown as Record<string, unknown>), false)
  assert.equal((a.coupon_lines[0] as { code: string }).code.startsWith('COUPON'), true)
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
