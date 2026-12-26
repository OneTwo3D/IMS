import assert from 'node:assert/strict'
import test from 'node:test'

import { redactTrace } from '@/lib/domain/cart/comparison/trace-redaction'
import { computeQuote } from '@/lib/domain/cart/quote/compute-quote'
import { quoteHash } from '@/lib/domain/cart/quote/quote-hash'
import type { CompleteQuote, IncompleteQuote, ProductFact, QuoteFacts, QuoteInput } from '@/lib/domain/cart/quote/types'
import type { TaxRateCandidate } from '@/lib/tax/resolve-rate'

// What a refusal says beyond its code: the line, the entered code, the missing part of the address or the option, for a program to act on.
const input: QuoteInput = {
  lines: [{ productId: 'A', quantity: 1 }], customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null,
  shipTo: { country: 'GB', postcode: 'CB1 1AA' }, billTo: null, currency: 'GBP', codes: [], shippingOptionId: 'o1', pricedAt: '2026-12-24T10:00:00.000Z',
}
const product: ProductFact = {
  productId: 'A', sku: 'SKU-A', name: 'Part', type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true,
  salesPriceBase: '10.00', salePriceBase: null, salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  parentProductId: null, categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], hsCodes: [], countryOfOrigin: null, weightKg: '1', oversellAllowed: false, soldFree: false,
  lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: null, isBackorder: false, virtual: false,
}
const vat = (countryCode: string): TaxRateCandidate => ({
  id: `vat-${countryCode}`, name: `VAT ${countryCode}`, rate: 0.2, accountingTaxType: null, countryCode, taxCategory: 'STANDARD',
  usedFor: 'SALES', isCompound: false, reverseCharge: false, reportingCategory: null, components: [],
})
const option = { id: 'o1', label: 'Post', courierKey: null, net: '3.00', dutiesIncluded: false, source: 'provider' as const }
const facts = (over: Partial<QuoteFacts> = {}): QuoteFacts => ({
  baseCurrency: 'GBP', products: [product], rules: { ok: true, rules: [] }, taxRates: [vat('GB'), vat('ES'), vat('DE')],
  shipping: { ok: true, value: [option] }, freeShipping: { ok: true, methods: [] }, ...over,
})
const incomplete = (given: Partial<QuoteInput> = {}, over: Partial<QuoteFacts> = {}): IncompleteQuote => {
  const quote = computeQuote({ ...input, ...given }, facts(over))
  assert.ok(quote.status === 'incomplete', JSON.stringify(quote))
  return quote
}

test('a refused line is named by its position in the basket, its product and why', () => {
  const lines = [{ productId: 'A', quantity: 1 }, { productId: 'gone', quantity: 1 }, { productId: 'B', quantity: 0 }, { productId: 'gone', quantity: 2 }]
  const quote = incomplete({ lines }, { products: [product, { ...product, productId: 'B' }] })
  assert.deepEqual(quote.reasons, ['product_unavailable'])
  assert.deepEqual(quote.details, [
    { reason: 'product_unavailable', line: 1, productId: 'gone', why: 'unknown_product' },
    { reason: 'product_unavailable', line: 3, productId: 'gone', why: 'unknown_product' },
    { reason: 'product_unavailable', line: 2, productId: 'B', why: 'quantity' },
  ])
  const unpriced = incomplete({ currency: 'EUR' })
  assert.deepEqual(unpriced.details.filter((d) => d.reason === 'no_exchange_rate'), [{ reason: 'no_exchange_rate', line: 0, productId: 'A', why: 'no_exchange_rate' }])
})

test('an unsupported coupon is named by its position among the codes and why, never by the code', () => {
  const quote = incomplete({ codes: ['FIRST-CODE', 'SECOND-CODE'] }, { coupons: [{ index: 0, state: 'not_found' }, { index: 1, state: 'unsupported', why: 'item_limit' }] })
  assert.deepEqual(quote.details, [{ reason: 'unsupported_coupon', code: 1, why: 'item_limit' }])
  assert.ok(!JSON.stringify(quote).includes('SECOND-CODE'))
})

test('a shipping option id that is not offered has a code of its own', () => {
  const stale = incomplete({ shippingOptionId: 'o9' })
  assert.deepEqual(stale.reasons, ['shipping_option_unknown'])
  assert.deepEqual(stale.details, [{ reason: 'shipping_option_unknown', optionId: 'o9' }])
  for (const shippingOptionId of [null, '']) assert.deepEqual(incomplete({ shippingOptionId }).reasons, ['shipping_not_chosen'])
  // Not where the source that would list it could not be read.
  const unread = incomplete({ shippingOptionId: 'free_shipping:1' }, { freeShipping: { ok: false } })
  assert.deepEqual(unread.reasons, ['shipping_unavailable', 'shipping_not_chosen'])
})

test('which parts of the address are missing', () => {
  const missing = (given: Partial<QuoteInput>, over: Partial<QuoteFacts> = {}) =>
    incomplete(given, over).details.flatMap((d) => ('missing' in d ? [[d.reason, d.missing]] : []))
  assert.deepEqual(missing({ shipTo: null }), [['no_address', ['country']]])
  assert.deepEqual(missing({ shipTo: { country: 'ZZ' } }), [['no_address', ['country']]])
  const noAddress = { ok: false as const, reason: 'error' as const, code: 'calcurates_no_address' }
  assert.deepEqual(missing({ shipTo: { country: 'GB', postcode: ' ' } }, { shipping: noAddress }), [['shipping_unavailable', ['postcode']]])
  // A region with its own VAT rates that the address does not show: without a postcode, the state would settle it too.
  const es = { shipTo: { country: 'ES' }, shippingOptionId: 'o1' }
  const unjudged = incomplete(es, { thresholdFx: { ok: true, currency: 'EUR', rate: '1.17' }, euFeeConfig: {} })
  assert.deepEqual(unjudged.details.filter((d) => d.reason === 'tax_rate_missing'), [{ reason: 'tax_rate_missing', missing: ['state', 'postcode'] }])
  assert.deepEqual(incomplete({ shipTo: { country: 'GB' }, shippingOptionId: null }).details, [])
})

test('an accepted but unverified business id is part of the quote and of its hash', () => {
  const eu = { shipTo: { country: 'DE', postcode: '10115' }, customerType: 'business' as const, eori: 'DE1234567890123' }
  const thresholdFx = { ok: true as const, currency: 'EUR' as const, rate: '1.17' }
  const quoted = (state: 'valid' | 'unverified') =>
    computeQuote({ ...input, ...eu }, facts({ thresholdFx, businessId: { state, identifier: { kind: 'eori', value: 'DE1234567890123' } } })) as CompleteQuote
  const [valid, unverified] = [quoted('valid'), quoted('unverified')]
  assert.deepEqual([valid.status, unverified.status], ['complete', 'complete'])
  assert.deepEqual([valid.businessIdUnverified, unverified.businessIdUnverified], [false, true])
  assert.notEqual(quoteHash({ ...valid, trace: [] }), quoteHash({ ...unverified, trace: [] }))
  assert.equal((redactTrace(unverified) as CompleteQuote).businessIdUnverified, true)
})

test('a stored comparison keeps the details as codes and positions only', () => {
  const quote = incomplete({ lines: [{ productId: 'gone', quantity: 1 }], codes: ['SECRET-CODE'], shipTo: { country: 'GB', postcode: 'QX9 7ZZ' }, shippingOptionId: 'o9' },
    { coupons: [{ index: 0, state: 'unsupported', why: 'other' }] })
  const redacted = redactTrace({ ...quote, details: [...quote.details, { reason: 'shipping_option_unknown', optionId: 'zebedee@quillfeather.example' }] }) as IncompleteQuote
  const text = JSON.stringify(redacted.details)
  assert.ok(!text.includes('SECRET') && !text.includes('QX9') && !text.includes('quillfeather'), text)
  assert.deepEqual(redacted.details[0], { reason: 'product_unavailable', line: 0, productId: 'gone', why: 'unknown_product' })
  assert.deepEqual(redacted.details.find((d) => d.reason === 'unsupported_coupon'), { reason: 'unsupported_coupon', code: 0, why: 'other' })
  assert.deepEqual(redacted.details.at(-1), { reason: 'shipping_option_unknown' })
})
