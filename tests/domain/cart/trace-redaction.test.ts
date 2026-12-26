import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

import { quoteInputFromWcOrder, replayCatalogueOf } from '@/lib/domain/cart/comparison/from-wc-order'
import { DETAIL_KEYS, redactTrace } from '@/lib/domain/cart/comparison/trace-redaction'
import { computeQuote } from '@/lib/domain/cart/quote/compute-quote'
import { quoteHash } from '@/lib/domain/cart/quote/quote-hash'
import type { CompleteQuote, IncompleteQuote, Quote, QuoteTraceEntry } from '@/lib/domain/cart/quote/types'
import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'

// Every value here is invented. The strings below must appear in no redacted quote.
const SECRET = {
  firstName: 'Zebedee', lastName: 'Quillfeather', email: 'zebedee@quillfeather.example', line1: '17 Marmalade Passage', city: 'Little Snoring',
  postcode: 'QX9 7ZZ', company: 'Quillfeather Widgets', vat: 'DE811222333', eori: 'DE1234567890123', coupon: 'secret-code-77',
}
const leaks = (value: unknown) => {
  const text = JSON.stringify(value)
  return Object.values(SECRET).filter((secret) => text.toLowerCase().includes(secret.toLowerCase()))
}

/** The redacted result, as the tests read it. */
type Redacted = Quote & { lines: Record<string, unknown>[] }

function quoteOfAnOrder(): Quote {
  const address = { first_name: SECRET.firstName, last_name: SECRET.lastName, company: SECRET.company, address_1: SECRET.line1, address_2: '', city: SECRET.city, state: '', postcode: SECRET.postcode, country: 'GB', email: SECRET.email }
  const order = {
    id: 1, status: 'completed', currency: 'GBP', customer_id: 0, date_created_gmt: '2026-11-02T10:00:00', total: '10.78', total_tax: '1.80', billing: address, shipping: address,
    meta_data: [{ id: 1, key: '_billing_vat_number', value: SECRET.vat }, { id: 2, key: '_billing_eori', value: SECRET.eori }],
    line_items: [{ id: 1, product_id: 10, variation_id: 0, quantity: 2, subtotal: '9.98', total: '8.98', total_tax: '1.80', sku: '', meta_data: [], taxes: [] }],
    shipping_lines: [{ id: 2, method_title: `Courier for ${SECRET.lastName}`, method_id: 'flat_rate', instance_id: '3', total: '0.00', total_tax: '0.00', taxes: [] }],
    fee_lines: [], tax_lines: [], refunds: [],
    coupon_lines: [{ id: 3, code: SECRET.coupon, discount: '1.00', discount_tax: '0.20', meta_data: [{ id: 1, key: 'coupon_info', value: JSON.stringify([5, SECRET.coupon, 'fixed_cart', 1]) }] }],
  } as unknown as WcFullOrder
  const entry = { productId: 10, variationId: 0, sku: 'INV-10', type: 'simple', status: 'publish', manageStock: false, stockQuantity: null, parentId: 0, regularPrice: '4.99', salePrice: null, saleFrom: null, saleTo: null, modifiedAt: null, categoryIds: ['15'], weight: '0.10', length: null, width: null, height: null, hsCode: '8477900000', countryOfOrigin: 'CN', taxClass: '', shippingClass: null, virtual: false }
  const coupon = { discount_type: 'fixed_cart', amount: '1', date_expires_gmt: null, minimum_amount: '', maximum_amount: '', product_ids: [], excluded_product_ids: [], product_categories: [], excluded_product_categories: [], exclude_sale_items: false, individual_use: false, free_shipping: false, usage_limit: null, usage_count: 0, usage_limit_per_user: null, limit_usage_to_x_items: null, date_modified_gmt: null, email_restricted: false, other_restrictions: false, meta_data: [] }
  const catalogue = replayCatalogueOf({
    schemaVersion: 2, recordedAt: '2026-12-01T00:00:00.000Z', method: 'GET-only', statuses: ['completed'], perPage: 100, pages: [], orders: [], catalogue: [entry],
    taxRates: [{ id: 1, country: 'GB', state: '', rate: '20.0000', name: 'VAT', class: 'standard', compound: false, shipping: true, priority: 1 }],
    shop: {
      catalogueMap: { defaultLanguage: 'en', products: [{ id: '10', parentId: null, variation: false, sku: 'INV-10', group: null, sellable: true, categoryIds: ['15'], brandIds: [] }], categories: [{ id: '15', parentId: null, group: null }], brands: [] },
      rules: [], coupons: [{ code: SECRET.coupon, row: coupon }], customerRoles: {}, parents: [],
    },
  })
  const read = quoteInputFromWcOrder(order, catalogue, 'recorded_all')
  assert.equal(read.skip, null)
  return computeQuote(read.input, read.overrides)
}

test('a quote of a real-shaped order keeps its SKUs, amounts, rule ids and step codes and nothing of the customer', () => {
  const quote = quoteOfAnOrder()
  assert.equal(quote.status, 'complete', JSON.stringify(quote.trace))
  const redacted = redactTrace(quote) as Redacted
  assert.deepEqual(leaks(redacted), [])
  assert.equal(redacted.lines[0].sku, 'INV-10')
  assert.equal(redacted.lines[0].unitPrice, '4.99')
  assert.deepEqual(redacted.totals, quote.totals)
  assert.deepEqual(redacted.trace.map((t: QuoteTraceEntry) => [t.step, t.code]), quote.trace.map((t) => [t.step, t.code]))
  assert.equal(redacted.shipping!.net, quote.shipping!.net)
})

/** A quote with a secret in every place a text can be. */
function poisoned(): Quote {
  const base = quoteOfAnOrder() as Extract<Quote, { status: 'complete' }>
  const name = `${SECRET.firstName} ${SECRET.lastName}`
  const line = { ...base.lines[0]!, description: `Nameplate for ${name}`, customerName: name }
  const option = { id: 'calcurates:12', label: `Delivery to ${name}, ${SECRET.line1}`, courierKey: 'calcurates:12(DDP)', net: '3.95', dutiesIncluded: false, source: 'provider' as const, carrier: name, message: SECRET.email }
  return {
    ...base,
    lines: [line],
    fees: [{ kind: 'duty_fee', label: `Duty of ${name}`, net: '3.00', taxable: true, taxRateId: 't-1', taxRate: '0.2', tax: '0.6000', components: { duty: '2.00', tax: '0.50', handling: '0.50' } }],
    shipping: { optionId: 'calcurates:12', label: `Courier for ${name}`, courierKey: 'calcurates:12(DDP)', net: '3.95', taxRateId: 't-1', taxRate: '0.2', tax: '0.79' },
    shippingOptions: [option],
    treatment: { scheme: 'eu_business', deliveryTerms: 'DDU', destination: 'DE', vatRemoved: true, thresholdCurrency: null, intrinsicValue: null, convertedValue: null },
    rejectedCodes: [{ index: 1, reason: 'not_found', code: SECRET.coupon }] as never,
    trace: [
      { step: 2, code: 'rule_applied', detail: { ruleId: '7', productId: 'wc-10', amount: '1.00' } },
      { step: 3, code: 'coupon_unsupported', detail: { index: 0, why: 'usage limit reached' } },
      { step: 4, code: 'something_new', detail: { contact: SECRET.email, note: name } },
      { step: 4, code: SECRET.email, detail: { sku: SECRET.email, code: `${name}`, why: name, currency: SECRET.postcode, amount: SECRET.line1, ruleId: `x\n${name}`, provider: 'x'.repeat(81), index: SECRET.vat, [SECRET.email]: 1 } as never },
    ],
    email: SECRET.email, billTo: SECRET.line1, vatNumber: SECRET.vat,
  } as Quote
}

test('no label, description, unknown field, unknown detail key or misshapen value carries a secret through', () => {
  const redacted = redactTrace(poisoned()) as Redacted
  assert.deepEqual(leaks(redacted), [])
  assert.deepEqual(redacted.trace[0], { step: 2, code: 'rule_applied', detail: { ruleId: '7', productId: 'wc-10', amount: '1.00' } })
  assert.deepEqual(redacted.trace[1].detail, { index: 0, why: 'usage limit reached' })
  // An unlisted key shows, without its value.
  assert.deepEqual(redacted.trace[2].detail, { contact: 'redacted', note: 'redacted' })
  assert.deepEqual([redacted.trace[3].code, redacted.trace[3].detail], ['redacted', {
    sku: 'redacted', code: 'redacted', why: 'redacted', currency: 'redacted', amount: 'redacted', ruleId: 'redacted', provider: 'redacted', index: 'redacted',
  }])
  assert.deepEqual(redacted.shippingOptions, [{ id: 'calcurates:12', courierKey: 'calcurates:12(DDP)', net: '3.95', dutiesIncluded: false, source: 'provider' }])
  assert.deepEqual(redacted.shipping, { optionId: 'calcurates:12', courierKey: 'calcurates:12(DDP)', net: '3.95', taxRateId: 't-1', taxRate: '0.2', tax: '0.79' })
  assert.deepEqual(redacted.fees, [{ kind: 'duty_fee', net: '3.00', taxable: true, taxRateId: 't-1', taxRate: '0.2', tax: '0.6000', components: { duty: '2.00', tax: '0.50', handling: '0.50' } }])
  assert.deepEqual(redacted.treatment, poisoned().treatment)
  assert.deepEqual(redacted.rejectedCodes, [{ index: 1, reason: 'not_found' }])
  assert.ok(!('description' in redacted.lines[0]) && !('customerName' in redacted.lines[0]))
  const kept: Record<string, unknown> = { ...poisoned().lines[0]! }
  delete kept.description
  delete kept.customerName
  assert.deepEqual(redacted.lines[0], kept)
  // The result is a new object.
  const quote = poisoned()
  assert.notEqual((redactTrace(quote) as Quote).lines[0], quote.lines[0])
})

test('a name in a field of the wrong shape or kind is not kept', () => {
  const base = quoteOfAnOrder() as Extract<Quote, { status: 'complete' }>
  const name = SECRET.lastName // a plain word, as far as a shape can tell; `setting` takes such a word, so `key` gets two
  const quote = {
    ...base,
    lines: [{ ...base.lines[0]!, countryOfOrigin: name, onSale: name, categoryIds: name }],
    fees: name,
    shipping: name,
    shippingOptions: [{ id: 'o1', courierKey: null, net: '1.00', dutiesIncluded: name, source: 'provider' }],
    treatment: { scheme: 'export', deliveryTerms: 'DDU', destination: name, vatRemoved: name, thresholdCurrency: name, intrinsicValue: name, convertedValue: null },
    rejectedCodes: name,
    trace: [{ step: 6, code: 'fee_setting_unusable', detail: { key: `${SECRET.firstName} ${name}`, country: name, currency: name, for: name, why: 'jane', reason: 'jane' } }, { step: 3, code: 'jane', detail: {} }],
    totals: name,
    credit: name,
  } as unknown as Quote
  const redacted = redactTrace(quote) as Redacted
  assert.deepEqual(leaks(redacted), [])
  assert.equal(JSON.stringify(redacted).includes('jane'), false)
})

test('the words of why, reason and a trace code are the engine\'s own', () => {
  const base = quoteOfAnOrder()
  const redacted = redactTrace({
    ...base,
    rejectedCodes: [{ index: 0, reason: 'individual_use' }, { index: 1, reason: 'save10jane' as never }],
    trace: [
      { step: 3, code: 'coupon_unsupported', detail: { index: 0, why: 'unreadable date' } },
      { step: 4, code: 'provider_failed', detail: { provider: 'shipping', reason: 'timeout', code: 'timeout' } },
      { step: 4, code: 'quillfeather', detail: { why: 'jane doe', reason: 'jane' } },
    ],
  }) as Redacted
  assert.deepEqual(redacted.rejectedCodes, [{ index: 0, reason: 'individual_use' }, { index: 1, reason: 'redacted' }])
  assert.deepEqual(redacted.trace.map((t) => [t.code, t.detail]), [
    ['coupon_unsupported', { index: 0, why: 'unreadable date' }],
    ['provider_failed', { provider: 'shipping', reason: 'timeout', code: 'timeout' }],
    ['redacted', { why: 'redacted', reason: 'redacted' }],
  ])
})

// The scans below read source text by pattern. They see literal codes and keys only: a code or a `detail` that is passed in a variable or spread in
// (`...providerFailure(...)`), and code outside the scanned files, are not seen. Such a miss is safe: the value reads `redacted`.
test('every trace code the engine writes is known', () => {
  const root = path.join(process.cwd(), 'lib/domain/cart/quote')
  const files = ['compute-quote.ts', ...readdirSync(path.join(root, 'steps')).map((name) => `steps/${name}`)]
  const found = new Set<string>(['recorded_discounts_missing', 'recorded_discounts']) // chosen by a condition
  for (const file of files) {
    const source = readFileSync(path.join(root, file), 'utf8')
    for (const match of source.matchAll(/(?:code: '|entry\('|unusable\('|failed\('|incomplete\('[a-z_]+', '|without\('[a-z_]+', ')([a-z_]+)'(?=[^\n]*)/g)) found.add(match[1]!)
  }
  assert.ok(found.size > 40 && found.has('duty_not_asked'), [...found].join())
  const trace = [...found].map((code) => ({ step: 1 as const, code, detail: {} }))
  const kept = (redactTrace({ ...quoteOfAnOrder(), trace }) as Quote).trace.map((entry) => entry.code)
  assert.deepEqual([...found].filter((code) => !kept.includes(code)), [])
})

test('an incomplete quote without totals is redacted without a throw', () => {
  const body: Record<string, unknown> = { ...quoteOfAnOrder() }
  delete body.credit
  delete body.amountDue
  const quote = { ...body, status: 'incomplete', reasons: ['no_address', SECRET.email], totals: {}, shipping: null, treatment: null } as unknown as IncompleteQuote
  const redacted = redactTrace(quote) as Record<string, unknown>
  assert.deepEqual([redacted.status, redacted.reasons, redacted.totals, redacted.shipping, redacted.treatment], ['incomplete', ['no_address', 'redacted'], {}, null, null])
  assert.ok(!('credit' in redacted) && !('amountDue' in redacted))
  assert.doesNotThrow(() => redactTrace({ ...quote, totals: undefined } as never))
})

test('every detail key the engine writes is listed', () => {
  const root = path.join(process.cwd(), 'lib/domain/cart/quote')
  const files = ['compute-quote.ts', ...readdirSync(path.join(root, 'steps')).map((name) => `steps/${name}`)]
  const found = new Set<string>(['provider', 'reason', 'code']) // spread from providerFailure
  for (const file of files) {
    const source = readFileSync(path.join(root, file), 'utf8')
    for (const [, body] of source.matchAll(/(?:detail: |entry\('[a-z_]+', |incomplete\('[a-z_]+', '[a-z_]+', |unusable\('[a-z_]+', |failed\('[a-z_]+', |without\('[a-z_]+', '[a-z_]+', |miss\()\{([^{}]*)\}/g)) {
      for (const part of body!.split(',')) {
        const key = part.split(':')[0]!.trim()
        if (/^[A-Za-z]+$/.test(key)) found.add(key)
      }
    }
  }
  assert.ok(found.size > 15 && found.has('currency'), [...found].join())
  assert.deepEqual([...found].filter((key) => !(DETAIL_KEYS as readonly string[]).includes(key)), [])
})

test('the plain exchange rate of the quote is kept, and it is part of the hash', () => {
  const quote = quoteOfAnOrder()
  assert.equal(quote.fxRateToBase, '1')
  assert.equal((redactTrace(quote) as Quote).fxRateToBase, '1')
  assert.notEqual(quoteHash(quote as CompleteQuote), quoteHash({ ...quote, fxRateToBase: '1.1' } as CompleteQuote))
})

test('the refusal of a price of 0 keeps its word in a stored trace', () => {
  const redacted = redactTrace({ status: 'incomplete', reasons: ['product_unavailable'], details: [], trace: [{ step: 1, code: 'line_refused', detail: { productId: 'p1', why: 'zero_price' } }], lines: [], fees: [], rejectedCodes: [] } as never)
  assert.match(JSON.stringify(redacted), /"why":"zero_price"/)
})

test('the unit value Norway compared keeps its line position and its two amounts', () => {
  const redacted = redactTrace({ status: 'incomplete', reasons: [], details: [], trace: [{ step: 5, code: 'unit_value_compared', detail: { index: 1, amount: '2000.00', converted: '2000.00' } }], lines: [], fees: [], rejectedCodes: [] } as never) as { trace: unknown[] }
  assert.deepEqual(redacted.trace, [{ step: 5, code: 'unit_value_compared', detail: { index: 1, amount: '2000.00', converted: '2000.00' } }])
})
