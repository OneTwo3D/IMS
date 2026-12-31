import assert from 'node:assert/strict'
import test from 'node:test'

import { computeQuote, emptyState } from '../../../lib/domain/cart/quote/compute-quote'
import { applyLines } from '../../../lib/domain/cart/quote/steps/lines'
import type { FxFact, ProductFact, QuoteFacts, QuoteInput } from '../../../lib/domain/cart/quote/types'

const input: QuoteInput = {
  lines: [{ productId: 'p1', quantity: 1 }],
  customer: { kind: 'guest' },
  customerType: 'private',
  vatNumber: null,
  eori: null,
  shipTo: { country: 'GB', postcode: 'CB1 1AA' },
  billTo: null,
  currency: 'GBP',
  codes: [],
  shippingOptionId: null,
  pricedAt: '2026-12-24T10:00:00.000Z',
}

const product = (over: Partial<ProductFact> = {}): ProductFact => ({
  productId: 'p1', sku: 'SKU-1', name: 'Part', type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true,
  salesPriceBase: '4.99', salePriceBase: null, salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  parentProductId: null, categoryIds: ['c1'], categoryIdsWithAncestors: ['c1'], brandIds: [], hsCodes: ['848590'], countryOfOrigin: 'GB', weightKg: '0.1', soldFree: false,
  lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: null, isBackorder: false, virtual: false, ...over,
})

const rate = (surchargePercent: string): FxFact => ({ ok: true, rate: '1.17300000', surchargePercent, asOf: '2026-12-24T00:00:00.000Z' })

type Case = { quantity?: number; currency?: string; product?: Partial<ProductFact>; fx?: FxFact }

function run({ quantity = 1, currency = 'GBP', product: over, fx }: Case = {}) {
  const facts: QuoteFacts = { baseCurrency: 'GBP', products: [product(over)], fx }
  return applyLines(emptyState(), { ...input, currency, lines: [{ productId: 'p1', quantity }] }, facts)
}

const onlyLine = (c: Case) => {
  const state = run(c)
  assert.deepEqual(state.reasons, [])
  assert.equal(state.lines.length, 1)
  return state.lines[0]
}

test('prices a GBP line at the list price', () => {
  assert.deepEqual(onlyLine({ quantity: 3 }), {
    productId: 'p1', sku: 'SKU-1', description: 'Part', quantity: 3,
    unitPrice: '4.99', priceSource: 'base', onSale: false, regularUnitPrice: '4.99',
    ruleDiscount: '0.00', couponDiscount: '0.00', net: '14.97', rulePriceChange: '0.00',
    taxRateId: null, taxRate: null, tax: null,
    hsCodes: ['848590'], countryOfOrigin: 'GB', weightKg: '0.1', categoryIds: ['c1'], categoryIdsWithAncestors: ['c1'], virtual: false,
  })
})

test('uses the sale price when one is set', () => {
  const sale = onlyLine({ product: { salesPriceBase: '12.49', salePriceBase: '9.99' } })
  assert.deepEqual([sale.unitPrice, sale.regularUnitPrice, sale.onSale, sale.net], ['9.99', '12.49', true, '9.99'])
  const plain = onlyLine({ product: { salesPriceBase: '12.49' } })
  assert.deepEqual([plain.unitPrice, plain.regularUnitPrice, plain.onSale], ['12.49', '12.49', false])
})

test('converts at the plain rate when the currency has no surcharge', () => {
  const line = onlyLine({ currency: 'EUR', fx: rate('0') })
  assert.deepEqual([line.unitPrice, line.priceSource], ['5.85', 'converted'])
})

test('adds the surcharge once', () => {
  const state = run({ currency: 'EUR', fx: rate('2') })
  assert.equal(state.lines[0].unitPrice, '5.97')
  assert.deepEqual(state.trace, [{ step: 1, code: 'converted', detail: { rate: '1.17300000', surchargePercent: '2' } }])
})

test('rounds once, after the surcharge', () => {
  assert.equal(onlyLine({ currency: 'EUR', fx: rate('2'), product: { salesPriceBase: '3.33' } }).unitPrice, '3.98')
})

test('the sale price is converted the same way', () => {
  const line = onlyLine({ currency: 'EUR', fx: rate('2'), product: { salesPriceBase: '12.49', salePriceBase: '9.99' } })
  assert.deepEqual([line.unitPrice, line.regularUnitPrice, line.onSale], ['11.95', '14.94', true])
})

test('the unit price is rounded before the quantity', () => {
  assert.equal(onlyLine({ quantity: 3, currency: 'EUR', fx: rate('2'), product: { salesPriceBase: '3.33' } }).net, '11.94')
})

test('a missing rate is incomplete, not 1:1', () => {
  for (const fx of [{ ok: false } as const, undefined]) {
    const state = run({ currency: 'EUR', fx })
    assert.deepEqual(state.reasons, ['no_exchange_rate'])
    assert.deepEqual(state.lines, [])
    assert.deepEqual(state.trace, [{ step: 1, code: 'line_refused', detail: { productId: 'p1', why: 'no_exchange_rate' } }])
  }
})

test('a GBP quote needs no rate', () => {
  assert.equal(onlyLine({ fx: { ok: false } }).unitPrice, '4.99')
})

test('quantity 1 and 9999 are priced', () => {
  assert.equal(onlyLine({ quantity: 1 }).net, '4.99')
  assert.equal(onlyLine({ quantity: 9999 }).net, '49895.01')
})

const refused: [string, Case, string][] = [
  ['quantity 0', { quantity: 0 }, 'quantity'],
  ['quantity -1', { quantity: -1 }, 'quantity'],
  ['quantity 1.5', { quantity: 1.5 }, 'quantity'],
  ['quantity 10000', { quantity: 10000 }, 'quantity'],
  ['a VARIABLE parent', { product: { type: 'VARIABLE' } }, 'variable_parent'],
  ['a product that is not sellable', { product: { sellable: false } }, 'not_sellable'],
  ['a Component, a part that is never sold on its own', { product: { lifecycleStatus: 'COMPONENT', sellable: false } }, 'component'],
  ['a product with no price', { product: { salesPriceBase: null } }, 'no_price'],
  ['a sale price without a list price', { product: { salesPriceBase: null, salePriceBase: '9.99' } }, 'no_price'],
  ['a price that includes VAT', { product: { salesPriceTaxInclusive: true } }, 'tax_inclusive_price'],
  ['a product with no fact', { product: { productId: 'other' } }, 'unknown_product'],
]

for (const [name, c, why] of refused) {
  test(`refuses ${name}`, () => {
    const state = run(c)
    assert.deepEqual(state.reasons, ['product_unavailable'])
    assert.deepEqual(state.lines, [])
    assert.deepEqual(state.trace, [{ step: 1, code: 'line_refused', detail: { productId: 'p1', why } }])
  })
}

test('a refused line leaves the others priced, in basket order', () => {
  const lines = [{ productId: 'p2', quantity: 1 }, { productId: 'gone', quantity: 1 }, { productId: 'p1', quantity: 2 }]
  const facts: QuoteFacts = { baseCurrency: 'GBP', products: [product(), product({ productId: 'p2' })] }
  const state = applyLines(emptyState(), { ...input, lines }, facts)
  assert.deepEqual(state.lines.map((l) => [l.productId, l.quantity]), [['p2', 1], ['p1', 2]])
  assert.deepEqual(state.reasons, ['product_unavailable'])
})

test('the same product on two input lines is merged into one line with the summed quantity', () => {
  const lines = [{ productId: 'p1', quantity: 2 }, { productId: 'p1', quantity: 3 }]
  const state = applyLines(emptyState(), { ...input, lines }, { baseCurrency: 'GBP', products: [product()] })
  assert.deepEqual(state.lines.map((l) => [l.productId, l.quantity, l.net]), [['p1', 5, '24.95']])
})

test('merged input lines are refused when one quantity is bad or the sum is above 9999', () => {
  for (const quantities of [[3, -1], [2.5, 2.5], [5000, 5000]]) {
    const lines = quantities.map((quantity) => ({ productId: 'p1', quantity }))
    const state = applyLines(emptyState(), { ...input, lines }, { baseCurrency: 'GBP', products: [product()] })
    assert.deepEqual(state.lines, [], quantities.join('+'))
    assert.deepEqual(state.trace, [{ step: 1, code: 'line_refused', detail: { productId: 'p1', why: 'quantity' } }])
  }
})

test('computeQuote runs the step', () => {
  const quote = computeQuote(input, { baseCurrency: 'GBP', products: [product()], rules: { ok: true, rules: [] } })
  assert.deepEqual(quote.lines.map((l) => l.net), ['4.99'])
  assert.ok(quote.status === 'incomplete')
  assert.deepEqual(quote.reasons, ['shipping_unavailable', 'tax_rate_missing']) // neither shipping nor rates were gathered; step 1 adds no reason
})

test('a sale price that is not below the list price does not count', () => {
  for (const salePriceBase of ['4.99', '6.00']) {
    const line = onlyLine({ quantity: 2, product: { salePriceBase } })
    assert.deepEqual([line.unitPrice, line.regularUnitPrice, line.onSale, line.net], ['4.99', '4.99', false, '9.98'], salePriceBase)
  }
})

test('a rate of zero or less is no rate', () => {
  for (const value of ['0', '0.00000000', '-1.17300000']) {
    const state = run({ currency: 'EUR', fx: { ok: true, rate: value, surchargePercent: '2', asOf: '2026-12-24T00:00:00.000Z' } })
    assert.deepEqual([state.lines, state.reasons], [[], ['no_exchange_rate']], value)
    assert.deepEqual(state.trace, [{ step: 1, code: 'line_refused', detail: { productId: 'p1', why: 'no_exchange_rate' } }])
  }
})

test('refuses a negative list or sale price', () => {
  for (const over of [{ salesPriceBase: '-0.01' }, { salePriceBase: '-1.00' }]) {
    const state = run({ product: over })
    assert.deepEqual([state.lines, state.reasons], [[], ['product_unavailable']], JSON.stringify(over))
    assert.deepEqual(state.trace, [{ step: 1, code: 'line_refused', detail: { productId: 'p1', why: 'no_price' } }])
  }
})

const zeroRefused = (c: Case) => {
  const state = run(c)
  assert.deepEqual([state.lines, state.reasons, state.details], [[], ['product_unavailable'], [{ reason: 'product_unavailable', line: 0, productId: 'p1', why: 'zero_price' }]], JSON.stringify(c))
  assert.deepEqual(state.trace.filter((entry) => entry.code === 'line_refused'), [{ step: 1, code: 'line_refused', detail: { productId: 'p1', why: 'zero_price' } }])
}

test('a price of 0 is refused unless the product is marked as sold free of charge', () => {
  zeroRefused({ product: { salesPriceBase: '0' } })
  zeroRefused({ product: { salePriceBase: '0' } })
  zeroRefused({ product: { salesPriceBase: '0.0000', salePriceBase: '0' } })
})

test('an amount that rounds to 0 in the currency of the basket is a price of 0', () => {
  zeroRefused({ product: { salesPriceBase: '0.0049' } })
  zeroRefused({ currency: 'EUR', fx: rate('0'), product: { salesPriceBase: '0.0042' } }) // 0.0042 x 1.173 = 0.0049
  assert.equal(onlyLine({ currency: 'EUR', fx: rate('0'), product: { salesPriceBase: '0.0043' } }).unitPrice, '0.01')
})

test('a marked product is priced at 0', () => {
  for (const over of [{ salesPriceBase: '0' }, { salePriceBase: '0' }, { salesPriceBase: '0.001' }]) {
    assert.equal(onlyLine({ product: { ...over, soldFree: true } }).unitPrice, '0.00', JSON.stringify(over))
  }
})

test('the mark on a product with a price does nothing', () => {
  assert.deepEqual(onlyLine({ product: { soldFree: true } }), onlyLine({}))
  assert.deepEqual(onlyLine({ product: { soldFree: true, salePriceBase: '1.00' } }), onlyLine({ product: { salePriceBase: '1.00' } }))
})

test('a missing price stays no_price, also for a marked product', () => {
  for (const over of [{ salesPriceBase: null }, { salesPriceBase: null, salePriceBase: '0' }]) {
    const state = run({ product: { ...over, soldFree: true } })
    assert.deepEqual(state.details.map((detail) => 'why' in detail && detail.why), ['no_price'], JSON.stringify(over))
  }
})

test('a replay that takes the recorded prices as sold needs no mark', () => {
  const facts: QuoteFacts = { baseCurrency: 'GBP', products: [product({ salesPriceBase: '0' })], zeroPriceAsSold: true }
  const state = applyLines(emptyState(), input, facts)
  assert.deepEqual([state.lines.map((l) => l.unitPrice), state.reasons], [['0.00'], []])
})

test('facts without a base currency need a rate, also for a GBP quote', () => {
  const state = applyLines(emptyState(), input, { products: [product()] })
  assert.deepEqual([state.lines, state.reasons], [[], ['no_exchange_rate']])
})

test('a GBP quote is not converted when a usable rate is given', () => {
  const state = run({ fx: rate('2') })
  assert.deepEqual([state.lines[0].unitPrice, state.lines[0].priceSource], ['4.99', 'base'])
  assert.deepEqual(state.trace, [])
})

test('a foreign basket traces the conversion first, then the refused lines in basket order', () => {
  const lines = [{ productId: 'gone', quantity: 1 }, { productId: 'p1', quantity: 1 }, { productId: 'p2', quantity: 0 }]
  const facts: QuoteFacts = { baseCurrency: 'GBP', products: [product(), product({ productId: 'p2' })], fx: rate('2') }
  const state = applyLines(emptyState(), { ...input, currency: 'EUR', lines }, facts)
  assert.deepEqual(state.lines.map((l) => l.productId), ['p1'])
  assert.deepEqual(state.reasons, ['product_unavailable', 'product_unavailable'])
  assert.deepEqual(state.trace, [
    { step: 1, code: 'converted', detail: { rate: '1.17300000', surchargePercent: '2' } },
    { step: 1, code: 'line_refused', detail: { productId: 'gone', why: 'unknown_product' } },
    { step: 1, code: 'line_refused', detail: { productId: 'p2', why: 'quantity' } },
  ])
})

test('the quote holds the plain exchange rate, without the surcharge, and 1 in the base currency', () => {
  assert.equal(run().fxRateToBase, '1')
  assert.equal(run({ fx: rate('2') }).fxRateToBase, '1')
  assert.equal(run({ currency: 'EUR', fx: rate('2') }).fxRateToBase, '1.17300000')
  assert.equal(run({ currency: 'EUR' }).fxRateToBase, null)
  assert.equal(computeQuote({ ...input, currency: 'EUR' }, { baseCurrency: 'GBP', products: [product()], fx: rate('2') }).fxRateToBase, '1.17300000')
})
