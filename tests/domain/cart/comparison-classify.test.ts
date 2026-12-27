import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import { classify, COMPARED_PARTS, FAILING_CAUSES, PASSING_CAUSES, type ChangeEvidence, type ClassifyArgs, type ComparisonCause } from '@/lib/domain/cart/comparison/classify'
import { allEqual, channelSkip, comparePartsOf, madeByStaff, storedTotalSkip, wooTreatmentOf } from '@/lib/domain/cart/comparison/compare'
import { quoteInputFromWcOrder, quotePartsOf, wooPartsOf, type ReplayCatalogue, type WooParts } from '@/lib/domain/cart/comparison/from-wc-order'
import type { CompleteQuote, IncompleteQuote, IncompleteReason, Quote, TaxTreatment } from '@/lib/domain/cart/quote/types'

// Every order and quote here is invented.

type Scheme = TaxTreatment['scheme']
type Q = { unit?: string; discount?: string; shipping?: string; duty?: string; vat?: string; total?: string; scheme?: Scheme }

/** A complete quote of one line. As it stands its seven parts are `WOO`. */
function quoteOf(over: Q = {}): CompleteQuote {
  const { unit = '10.00', discount = '0.00', shipping = '5.00', duty = '3.00', vat = '3.60', total = '21.60', scheme = 'eu_ioss' } = over
  return {
    status: 'complete', engineVersion: 1, currency: 'EUR', pricedAt: '2026-11-02T10:00:00Z', fxRateToBase: '1.2', businessIdUnverified: false,
    lines: [{
      productId: 'p1', sku: 'SKU-1', description: 'Widget', quantity: 1, unitPrice: unit, priceSource: 'converted', onSale: false, regularUnitPrice: unit,
      ruleDiscount: '0.00', couponDiscount: discount, net: unit, rulePriceChange: '0.00', taxRateId: 't', taxRate: '0.2', tax: '2.0000',
      hsCodes: [], countryOfOrigin: null, weightKg: null, categoryIds: [], categoryIdsWithAncestors: [], virtual: false,
    }],
    fees: [{ kind: 'duty_flat', label: 'Duty', net: duty, taxable: true, taxRateId: 't', taxRate: '0.2', tax: '0.6000', components: null }],
    shipping: { optionId: 'o', label: 'Courier', courierKey: null, net: shipping, taxRateId: 't', taxRate: '0.2', tax: '1.0000' },
    shippingOptions: [], treatment: { scheme, deliveryTerms: 'DDP', destination: 'DE', vatRemoved: false, thresholdCurrency: 'EUR', intrinsicValue: unit, convertedValue: unit },
    rejectedCodes: [], trace: [],
    totals: { goodsSubtotal: unit, ruleDiscountTotal: '0.00', couponDiscountTotal: discount, goodsNet: unit, shippingNet: shipping, feesNet: duty, taxByRate: [], taxTotal: vat, grandTotal: total },
    credit: { applied: [], total: '0.00' }, amountDue: total,
  }
}
const WOO: WooParts = { linePrices: '10.00', discounts: '0.00', shipping: '5.00', duty: '3.00', fees: '0.00', vat: '3.60', total: '21.60' }
const woo = (over: Partial<WooParts> = {}): WooParts => ({ ...WOO, ...over })

function incomplete(...reasons: IncompleteReason[]): IncompleteQuote {
  const body: Partial<CompleteQuote> = quoteOf()
  delete body.credit
  delete body.amountDue
  return { ...(body as CompleteQuote), status: 'incomplete', reasons, details: [], totals: { goodsNet: body.totals!.goodsNet } }
}

const NONE: ChangeEvidence = { priceChangedSince: false, ruleOrCouponChangedSince: false, manualEdit: false, fixedCurrencyPrice: false }
const evidence = (over: Partial<ChangeEvidence> = {}): ChangeEvidence => ({ ...NONE, ...over })
const judge = (over: Partial<ClassifyArgs> = {}) =>
  classify({ woo: WOO, live: quoteOf(), replays: {}, evidence: NONE, wooTreatment: 'eu_ioss', skip: null, currency: 'EUR', ...over })
const said = (over: Partial<ClassifyArgs>) => { const v = judge(over); return [v.status, v.cause] }

/** A live quote whose unit price differs from the order's 10.00, and a replay of the recorded price that matches the order. */
const LIVE_OFF = quoteOf({ unit: '11.00', vat: '3.80', total: '22.80' })
const MATCHING = { recorded_prices: quoteOf() }

test('all seven parts equal to the penny is MATCH', () => {
  const verdict = judge()
  assert.deepEqual([verdict.status, verdict.cause, verdict.skipReason], ['MATCH', null, null])
  assert.deepEqual(verdict.parts.map((p) => [p.part, p.woo, p.ims, p.diff]), COMPARED_PARTS.map((part) => [part, WOO[part], WOO[part], '0.00']))
})

test('a 0.01 difference in any one part is not a match', () => {
  for (const part of COMPARED_PARTS) {
    const off = { ...WOO, [part]: part === 'discounts' || part === 'fees' ? '0.01' : `${WOO[part].slice(0, -1)}1` }
    const verdict = judge({ woo: off })
    assert.equal(verdict.status, 'FAIL', part)
    assert.equal(verdict.parts.find((p) => p.part === part)!.diff, '-0.01', part)
    assert.equal(verdict.parts.filter((p) => p.diff !== '0.00').length, 1, part)
  }
})

test('price changed since, and the recorded-price replay matches: PASS_INPUT_CHANGED, price_changed', () => {
  const verdict = judge({ live: LIVE_OFF, replays: MATCHING, evidence: evidence({ priceChangedSince: true }) })
  assert.deepEqual([verdict.status, verdict.cause, verdict.skipReason], ['PASS_INPUT_CHANGED', 'price_changed', null])
  // The parts still describe the live quote.
  assert.deepEqual(verdict.parts[0], { part: 'linePrices', woo: '10.00', ims: '11.00', diff: '1.00' })
})

test('a fixed price in the order\'s currency, and the recorded-price replay matches: PASS_INPUT_CHANGED, fixed_currency_price', () => {
  const fixed = evidence({ fixedCurrencyPrice: true })
  assert.deepEqual(said({ live: LIVE_OFF, replays: MATCHING, evidence: fixed }), ['PASS_INPUT_CHANGED', 'fixed_currency_price'])
  // Named ahead of a staff edit and a price change.
  assert.deepEqual(said({ live: LIVE_OFF, replays: MATCHING, evidence: evidence({ fixedCurrencyPrice: true, manualEdit: true, priceChangedSince: true }) }), ['PASS_INPUT_CHANGED', 'fixed_currency_price'])
  // The replay does not match: FAIL, with the cause of what still differs there.
  assert.deepEqual(said({ live: LIVE_OFF, replays: { recorded_prices: quoteOf({ shipping: '6.00', vat: '3.80', total: '22.80' }) }, evidence: fixed }), ['FAIL', 'shipping_rate'])
  // An order in GBP: the evidence changes nothing.
  assert.deepEqual(said({ live: LIVE_OFF, replays: MATCHING, evidence: fixed, currency: 'GBP' }), ['FAIL', 'unexplained'])
})

test('the recorded-price replay matches but there is no evidence of a change: FAIL, unexplained', () => {
  assert.deepEqual(said({ live: LIVE_OFF, replays: MATCHING }), ['FAIL', 'unexplained'])
})

test('a product modified in WooCommerce with no new price observation is FAIL, unexplained', () => {
  // A modified date is not evidence, so there is nowhere to say it: price difference, all evidence false.
  assert.deepEqual(Object.keys(NONE).sort(), ['fixedCurrencyPrice', 'manualEdit', 'priceChangedSince', 'ruleOrCouponChangedSince'])
  assert.deepEqual(said({ live: LIVE_OFF, replays: MATCHING, evidence: NONE }), ['FAIL', 'unexplained'])
})

test('rule or coupon edited after the order, and the recorded-discount replay matches: PASS_INPUT_CHANGED, rule_or_coupon_changed', () => {
  const live = quoteOf({ discount: '1.00', vat: '3.40', total: '20.40' })
  const replays = { recorded_prices_and_discounts: quoteOf() }
  assert.deepEqual(said({ live, replays, evidence: evidence({ ruleOrCouponChangedSince: true }) }), ['PASS_INPUT_CHANGED', 'rule_or_coupon_changed'])
  assert.deepEqual(said({ live, replays }), ['FAIL', 'unexplained'])
  // The replay that evidence does not name is not judged.
  assert.deepEqual(said({ live, replays: MATCHING, evidence: evidence({ ruleOrCouponChangedSince: true }) }), ['FAIL', 'unexplained'])
  // Price evidence alone does not take the discount replay.
  assert.deepEqual(said({ live, replays, evidence: evidence({ priceChangedSince: true }) }), ['FAIL', 'unexplained'])
})

test('rule evidence alone does not excuse a price that differs', () => {
  const replays = { recorded_prices_and_discounts: quoteOf() }
  assert.deepEqual(said({ live: LIVE_OFF, replays, evidence: evidence({ ruleOrCouponChangedSince: true }) }), ['FAIL', 'unexplained'])
})

test('with both kinds of evidence the recorded-price replay is tried first, then the discount replay', () => {
  const both = evidence({ priceChangedSince: true, ruleOrCouponChangedSince: true })
  const off = quoteOf({ discount: '1.00', vat: '3.40', total: '20.40' })
  assert.deepEqual(said({ live: LIVE_OFF, replays: { recorded_prices: quoteOf(), recorded_prices_and_discounts: quoteOf() }, evidence: both }), ['PASS_INPUT_CHANGED', 'price_changed'])
  assert.deepEqual(said({ live: LIVE_OFF, replays: { recorded_prices: off, recorded_prices_and_discounts: quoteOf() }, evidence: both }), ['PASS_INPUT_CHANGED', 'rule_or_coupon_changed'])
  // Neither matches: the cause is that of the one judged last.
  const replays = { recorded_prices: off, recorded_prices_and_discounts: quoteOf({ duty: '4.00', vat: '3.80', total: '22.80' }) }
  assert.deepEqual(said({ live: LIVE_OFF, replays, evidence: both }), ['FAIL', 'duty_quote'])
})

test('an order made or edited by staff, and the recorded-price replay matches: PASS_INPUT_CHANGED, manual_edit', () => {
  assert.deepEqual(said({ live: LIVE_OFF, replays: MATCHING, evidence: evidence({ manualEdit: true, priceChangedSince: true }) }), ['PASS_INPUT_CHANGED', 'manual_edit'])
})

test('evidence of a change but no replay that matches is FAIL, with the cause of what still differs', () => {
  const changed = evidence({ priceChangedSince: true })
  const ship = quoteOf({ shipping: '6.00', vat: '3.80', total: '22.80' })
  assert.deepEqual(said({ live: LIVE_OFF, replays: { recorded_prices: ship }, evidence: changed }), ['FAIL', 'shipping_rate'])
  assert.deepEqual(said({ live: LIVE_OFF, replays: { recorded_prices: quoteOf({ scheme: 'eu_ddp', duty: '4.00' }) }, evidence: changed }), ['FAIL', 'tax_treatment'])
  assert.deepEqual(said({ live: LIVE_OFF, replays: { recorded_prices: incomplete('duty_unavailable') }, evidence: changed }), ['FAIL', 'duty_quote'])
  // The replay was not given: the live quote says what differs.
  assert.deepEqual(said({ live: ship, evidence: changed }), ['FAIL', 'shipping_rate'])
})

test('only shipping differs: FAIL, shipping_rate, also when the shop gave free shipping and the engine does not offer it', () => {
  assert.deepEqual(said({ live: quoteOf({ shipping: '6.00', vat: '3.80', total: '22.80' }) }), ['FAIL', 'shipping_rate'])
  assert.deepEqual(said({ woo: woo({ shipping: '0.00', vat: '2.60', total: '15.60' }) }), ['FAIL', 'shipping_rate'])
})

test('only duty or fees differ: FAIL, duty_quote', () => {
  assert.deepEqual(said({ live: quoteOf({ duty: '4.00', vat: '3.80', total: '22.80' }) }), ['FAIL', 'duty_quote'])
  assert.deepEqual(said({ woo: woo({ fees: '1.00', total: '22.60' }) }), ['FAIL', 'duty_quote'])
  assert.deepEqual(said({ woo: woo({ duty: '0.00', fees: '3.00' }) }), ['FAIL', 'duty_quote'])
  // Shipping and duty together: the operator has to see both.
  assert.deepEqual(said({ live: quoteOf({ duty: '4.00', shipping: '6.00' }) }), ['FAIL', 'unexplained'])
})

test('the schemes differ: FAIL, tax_treatment, also when only VAT and total differ', () => {
  assert.deepEqual(said({ live: quoteOf({ vat: '3.61', total: '21.61', scheme: 'eu_ddp' }) }), ['FAIL', 'tax_treatment'])
  assert.deepEqual(said({ live: quoteOf({ duty: '4.00', scheme: 'eu_ddp' }) }), ['FAIL', 'tax_treatment'])
  // A side that does not know its scheme is not compared.
  assert.deepEqual(said({ live: quoteOf({ duty: '4.00', scheme: 'eu_ddp' }), wooTreatment: null }), ['FAIL', 'duty_quote'])
  assert.deepEqual(said({ live: { ...quoteOf({ duty: '4.00' }), treatment: null } }), ['FAIL', 'duty_quote'])
})

test('equal amounts do not hide another tax scheme', () => {
  // All seven parts equal, the order on IOSS and the quote delivered duty paid.
  const other = quoteOf({ scheme: 'eu_ddp' })
  assert.deepEqual(said({ live: other }), ['FAIL', 'tax_treatment'])
  // A changed price can move an order over the 150 EUR limit: a replay of the order's own prices, on the right scheme and with price evidence, proves it.
  const changed = evidence({ priceChangedSince: true })
  assert.deepEqual(said({ live: other, replays: MATCHING, evidence: changed }), ['PASS_INPUT_CHANGED', 'price_changed'])
  assert.deepEqual(said({ live: other, replays: { recorded_prices: quoteOf({ scheme: 'eu_ddp' }) }, evidence: changed }), ['FAIL', 'tax_treatment'])
  assert.deepEqual(said({ live: other, replays: { sale_as_shop: quoteOf({ scheme: 'eu_ddp' }) } }), ['FAIL', 'tax_treatment'])
  assert.deepEqual(said({ live: other, replays: { sale_as_shop: quoteOf() } }), ['PASS_INPUT_CHANGED', 'sale_price_kept'])
  // A scheme that is not known on one side is not compared.
  assert.deepEqual(said({ live: other, wooTreatment: null }), ['MATCH', null])
  assert.deepEqual(said({ live: { ...quoteOf(), treatment: null } }), ['MATCH', null])
})

test('only vat, discounts or total differ, each by at most 0.02, schemes equal: FAIL, rounding', () => {
  assert.deepEqual(said({ live: quoteOf({ vat: '3.62', total: '21.62' }) }), ['FAIL', 'rounding'])
  assert.deepEqual(said({ live: quoteOf({ vat: '3.58', total: '21.58' }), wooTreatment: null }), ['FAIL', 'rounding'])
  assert.deepEqual(said({ live: quoteOf({ discount: '0.02', total: '21.59' }) }), ['FAIL', 'rounding'])
  assert.deepEqual(said({ live: quoteOf({ vat: '3.63', total: '21.62' }) }), ['FAIL', 'unexplained'])
  assert.deepEqual(said({ live: quoteOf({ total: '21.63' }) }), ['FAIL', 'unexplained'])
  // A line price or shipping 0.01 off is never rounding.
  assert.deepEqual(said({ live: quoteOf({ unit: '10.01' }) }), ['FAIL', 'unexplained'])
  assert.deepEqual(said({ live: quoteOf({ shipping: '5.01', total: '21.61' }) }), ['FAIL', 'shipping_rate'])
})

test('an incomplete live quote fails with the cause of its reason, and its totals are never compared', () => {
  const causes: Record<IncompleteReason, ComparisonCause> = {
    unsupported_rule: 'unsupported', unsupported_coupon: 'unsupported', balance_unavailable: 'unsupported', no_address: 'unsupported', no_lines: 'unsupported',
    product_unavailable: 'unsupported', no_exchange_rate: 'unsupported', tax_rate_missing: 'tax_treatment', shipping_unavailable: 'shipping_rate',
    shipping_not_chosen: 'shipping_rate', shipping_option_unknown: 'shipping_rate', duty_unavailable: 'duty_quote',
  }
  for (const [reason, cause] of Object.entries(causes)) {
    const verdict = judge({ live: incomplete(reason as IncompleteReason), replays: MATCHING, evidence: evidence({ priceChangedSince: true }) })
    assert.deepEqual([verdict.status, verdict.cause], ['FAIL', cause], reason)
    assert.deepEqual(verdict.parts.map((p) => [p.woo, p.ims, p.diff]), COMPARED_PARTS.map((part) => [WOO[part], null, null]), reason)
  }
  // Several at once: unsupported, tax, shipping, duty.
  assert.equal(judge({ live: incomplete('duty_unavailable', 'shipping_not_chosen', 'tax_rate_missing', 'unsupported_rule') }).cause, 'unsupported')
  assert.equal(judge({ live: incomplete('duty_unavailable', 'shipping_not_chosen', 'tax_rate_missing') }).cause, 'tax_treatment')
  assert.equal(judge({ live: incomplete('duty_unavailable', 'shipping_not_chosen') }).cause, 'shipping_rate')
})

test('anything else: FAIL, unexplained', () => {
  assert.deepEqual(said({ live: quoteOf({ unit: '12.00', vat: '4.00', total: '24.00' }) }), ['FAIL', 'unexplained'])
})

test('PASSING_CAUSES and FAILING_CAUSES together are every cause, with no overlap', () => {
  const every: Record<ComparisonCause, true> = {
    rounding: true, price_changed: true, rule_or_coupon_changed: true, fixed_currency_price: true, shipping_rate: true, duty_quote: true, tax_treatment: true,
    manual_edit: true, unsupported: true, unexplained: true, sale_price_kept: true,
  }
  assert.deepEqual([...PASSING_CAUSES], ['price_changed', 'rule_or_coupon_changed', 'fixed_currency_price', 'manual_edit', 'sale_price_kept'])
  assert.deepEqual([...FAILING_CAUSES], ['rounding', 'shipping_rate', 'duty_quote', 'tax_treatment', 'unsupported', 'unexplained'])
  assert.deepEqual([...PASSING_CAUSES, ...FAILING_CAUSES].sort(), Object.keys(every).sort())
})

test('with both kinds of evidence and only one replay given, the cause is that of the replay there is', () => {
  const both = evidence({ priceChangedSince: true, ruleOrCouponChangedSince: true })
  const duty = quoteOf({ duty: '4.00', vat: '3.80', total: '22.80' })
  assert.deepEqual(said({ live: LIVE_OFF, replays: { recorded_prices: duty }, evidence: both }), ['FAIL', 'duty_quote'])
})

test('a replay whose regular price differs from the live one does not pass on rule evidence', () => {
  const at = (regular: string, discount: string) => {
    const quote = quoteOf({ discount, ...(discount !== '0.00' && { vat: '3.20', total: '19.20' }) })
    return { ...quote, lines: [{ ...quote.lines[0]!, onSale: true, regularUnitPrice: regular }] }
  }
  const changed = evidence({ ruleOrCouponChangedSince: true })
  assert.deepEqual(said({ live: at('20.00', '2.00'), replays: { recorded_prices_and_discounts: at('12.00', '0.00') }, evidence: changed }), ['FAIL', 'unexplained'])
  assert.deepEqual(said({ live: at('20.00', '2.00'), replays: { recorded_prices_and_discounts: at('20.00', '0.00') }, evidence: changed }), ['PASS_INPUT_CHANGED', 'rule_or_coupon_changed'])
})

/** A complete quote with these lines, `[product, quantity, unit price]`, and the amounts of `quoteOf`. */
const linesOf = (lines: [string, number, string][], over: Q = {}): CompleteQuote => {
  const quote = quoteOf(over)
  return { ...quote, lines: lines.map(([productId, quantity, unitPrice]) => ({ ...quote.lines[0]!, productId, quantity, unitPrice, regularUnitPrice: unitPrice })) }
}
const RULE = evidence({ ruleOrCouponChangedSince: true })
const offBy = (lines: [string, number, string][]) => linesOf(lines, { discount: '1.00', vat: '3.40', total: '20.40' })
/** The order is what the replay quotes, so that only the lines of the two quotes decide. */
const passes = (live: [string, number, string][], replay: [string, number, string][]) => {
  const quoted = linesOf(replay)
  return judge({ woo: quotePartsOf(quoted), live: offBy(live), replays: { recorded_prices_and_discounts: quoted }, evidence: RULE }).status
}

test('rule evidence passes only where every line, its product, quantity and price, is alike', () => {
  assert.equal(passes([['p1', 1, '10.00'], ['p2', 1, '4.00']], [['p2', 1, '4.00'], ['p1', 1, '10.00']]), 'PASS_INPUT_CHANGED', 'order of lines')
  // One product on two lines: each of them counts.
  assert.equal(passes([['p1', 1, '9.00'], ['p1', 1, '10.00']], [['p1', 1, '10.00'], ['p1', 1, '10.00']]), 'FAIL', 'two lines of one product')
  assert.equal(passes([['p1', 1, '10.00']], [['p1', 2, '10.00']]), 'FAIL', 'quantity')
  assert.equal(passes([['p1', 1, '10.00'], ['p2', 1, '10.00']], [['p1', 1, '10.00']]), 'FAIL', 'a line fewer')
  assert.equal(passes([['p1', 1, '10.00']], [['p2', 1, '10.00']]), 'FAIL', 'another product')
})

test('a skipped order with no readable amounts has a verdict with no parts; without a skip that is a mistake', () => {
  const verdict = judge({ woo: null, live: null, skip: 'blank_amount' })
  assert.deepEqual([verdict.status, verdict.skipReason, verdict.parts], ['SKIPPED', 'blank_amount', []])
  assert.throws(() => judge({ woo: null }), /without a skip/)
})

// --- Skips ---

const order = (over: Record<string, unknown> = {}) => ({
  id: 1, status: 'completed', currency: 'GBP', customer_id: 0, date_created_gmt: '2026-11-02T10:00:00', total: '21.60', total_tax: '3.60', meta_data: [],
  billing: { country: 'DE' }, shipping: { country: 'DE' }, line_items: [{ subtotal: '10.00', total: '10.00', product_id: 1, quantity: 1 }],
  shipping_lines: [{ total: '5.00', method_title: 'Courier' }], fee_lines: [{ total: '3.00', meta_data: [{ key: '_wclc_fee_kind', value: 'duty_flat' }] }],
  coupon_lines: [], refunds: [], ...over,
}) as unknown as WcFullOrder

test('a cancelled or failed order is SKIPPED with its reason, neither a match nor a failure', () => {
  for (const status of ['cancelled', 'failed']) {
    const read = quoteInputFromWcOrder(order({ status }), {} as ReplayCatalogue, 'live')
    assert.equal(read.skip, status)
    const verdict = judge({ skip: read.skip, live: null })
    assert.deepEqual([verdict.status, verdict.cause, verdict.skipReason], ['SKIPPED', null, status])
    assert.deepEqual(verdict.parts.map((p) => [p.ims, p.diff]), COMPARED_PARTS.map(() => [null, null]))
  }
  // A skip wins over everything.
  assert.deepEqual([judge({ skip: 'other_channel' }).status, judge({ skip: 'stored_total_rewritten' }).skipReason], ['SKIPPED', 'stored_total_rewritten'])
  assert.throws(() => judge({ live: null }), /without a skip/)
})

test('a partly refunded order is compared on its original figures', () => {
  const refunded = order({ refunds: [{ id: 9, total: '-12.00', line_items: [{ subtotal: '-10.00', total: '-10.00' }] }] })
  assert.deepEqual(wooPartsOf(refunded), WOO)
  assert.equal(judge({ woo: wooPartsOf(refunded) }).status, 'MATCH')
})

// --- compare.ts ---

test('parts without a complete quote are never equal', () => {
  for (const quote of [null, incomplete('no_lines') as Quote]) {
    const parts = comparePartsOf(WOO, quote)
    assert.equal(parts.length, 7)
    assert.equal(allEqual(parts), false)
  }
  assert.equal(allEqual(comparePartsOf(WOO, quoteOf())), true)
  assert.equal(allEqual([]), false)
  assert.equal(comparePartsOf(woo({ total: '30.00' }), quoteOf())[6]!.diff, '-8.40')
})

test('only an eBay order is another channel; only an order made in the shop admin is made by staff', () => {
  assert.equal(channelSkip('ebay'), 'other_channel')
  for (const other of ['checkout', 'store-api', 'admin', '', undefined, null, 'eBay']) assert.equal(channelSkip(other), null, String(other))
  assert.equal(madeByStaff('admin'), true)
  // A missing or unknown channel is no evidence that a person set a price.
  for (const other of ['checkout', 'store-api', 'ebay', 'rest-api', 'Admin', '', ' ', undefined, null, 5]) assert.equal(madeByStaff(other), false, String(other))
})

test('the treatment the shop gave is read from the destination, the exemption and the fee lines', () => {
  const fee = (kind: string) => ({ total: '3.00', meta_data: [{ key: '_wclc_fee_kind', value: kind }] })
  const at = (country: string, over: Record<string, unknown> = {}) => wooTreatmentOf(order({ shipping: { country }, fee_lines: [], ...over }))
  const exempt = { meta_data: [{ key: 'is_vat_exempt', value: 'yes' }] }
  assert.deepEqual(['GB', 'IM', 'uk'].map((c) => at(c)), ['domestic', 'domestic', 'domestic'])
  assert.equal(at('GB', exempt), 'domestic')
  // The engine gives Monaco no business scheme (the ruling is for the EU-27), so an exempt Monaco order compares no scheme.
  assert.equal(at('MC', exempt), null)
  assert.equal(at('DE', exempt), 'eu_business')
  for (const country of ['DE', 'MC']) {
    // Every combination of the three kinds. The handling fee (`uhf`) stands beside the flat duty on one order, and says nothing by itself.
    const combinations: [string[], Scheme | null][] = [
      [[], null], [['duty_flat'], 'eu_ioss'], [['duty_fee'], 'eu_ddp'], [['uhf'], null], [['duty_flat', 'uhf'], 'eu_ioss'],
      [['duty_fee', 'uhf'], 'eu_ddp'], [['duty_flat', 'duty_fee'], null], [['duty_flat', 'duty_fee', 'uhf'], null],
    ]
    for (const [kinds, scheme] of combinations) assert.equal(at(country, { fee_lines: kinds.map(fee) }), scheme, `${country} ${kinds.join('+')}`)
    assert.equal(at(country, { fee_lines: [{ total: '1.00', name: 'Import Duty' }] }), null, country)
  }
  assert.equal(at('NO', { total_tax: '0.01' }), 'voec')
  assert.equal(at('NO', { total_tax: '0.00' }), 'export')
  assert.equal(at('NO', { total_tax: '' }), null)
  // No VAT and nothing shipped (vouchers only): the engine says `voec` there, so no scheme is read. A dispatch line is not shipping.
  assert.equal(at('NO', { total_tax: '0.00', shipping_lines: [] }), null)
  assert.equal(at('NO', { total_tax: '0.00', shipping_lines: [{ total: '0.00', method_title: 'Shipped by FedEx' }] }), null)
  assert.equal(at('NO', { total_tax: '0.50', shipping_lines: [] }), 'voec')
  assert.deepEqual(['US', 'CH', 'JE'].map((c) => at(c, exempt)), ['export', 'export', 'export'])
  assert.equal(wooTreatmentOf(order({ shipping: {}, billing: { country: 'US' } })), 'export')
  assert.equal(wooTreatmentOf(order({ shipping: {}, billing: {} })), null)
  assert.equal(at('ZZ'), null)
})

test('an order whose stored total was rounded again before the fix is skipped, and no other', () => {
  const paid = (total: string, created = '2026-12-24T10:31:59', fee = '1.00', net = '20.60') =>
    storedTotalSkip(order({ total, date_created_gmt: created, meta_data: [{ key: '_stripe_fee', value: fee }, { key: '_stripe_net', value: net }, { key: '_stripe_currency', value: 'GBP' }] }))
  for (const total of ['21.61', '21.63', '21.57']) assert.equal(paid(total), 'stored_total_rewritten', total)
  assert.equal(paid('21.60'), null, 'as paid')
  assert.equal(paid('21.64'), null, 'too far')
  assert.equal(paid('21.61', '2026-12-24T10:32:00'), null, 'after the fix it is a new fault')
  assert.equal(paid('21.61', 'nonsense'), null)
  assert.equal(paid(''), null)
  assert.equal(storedTotalSkip(order({ total: '21.61' })), null, 'nothing says what was paid')
})

test("the shop's way with a sale item: a matching replay of it passes as sale_price_kept, before any evidence", () => {
  const verdict = judge({ live: LIVE_OFF, replays: { sale_as_shop: quoteOf() } })
  assert.deepEqual([verdict.status, verdict.cause], ['PASS_INPUT_CHANGED', 'sale_price_kept'])
  assert.deepEqual(verdict.parts.find((p) => p.part === 'linePrices')!.diff, '1.00', "the parts stay the live quote's")
  assert.deepEqual(said({ live: LIVE_OFF, replays: { sale_as_shop: quoteOf(), ...MATCHING }, evidence: evidence({ priceChangedSince: true }) }), ['PASS_INPUT_CHANGED', 'sale_price_kept'])
})

test("the shop's way with a sale item that does not match changes nothing of the verdict", () => {
  for (const sale of [quoteOf({ discount: '0.50' }), incomplete('shipping_unavailable')]) {
    assert.deepEqual(said({ live: LIVE_OFF, replays: { sale_as_shop: sale } }), said({ live: LIVE_OFF }))
    assert.deepEqual(said({ live: LIVE_OFF, replays: { sale_as_shop: sale, ...MATCHING }, evidence: evidence({ priceChangedSince: true }) }), ['PASS_INPUT_CHANGED', 'price_changed'])
  }
})

test('a failure is named from the shop way quote with a sale item, where that is complete', () => {
  const off = quoteOf({ shipping: '6.00', total: '22.60' })
  assert.deepEqual(said({ live: LIVE_OFF }), ['FAIL', 'unexplained'])
  assert.deepEqual(said({ live: LIVE_OFF, replays: { sale_as_shop: off } }), ['FAIL', 'shipping_rate'])
  assert.deepEqual(said({ live: LIVE_OFF, replays: { sale_as_shop: incomplete('shipping_unavailable') } }), ['FAIL', 'unexplained'])
  // A replay the evidence names still comes first.
  assert.deepEqual(said({ live: LIVE_OFF, replays: { sale_as_shop: off, recorded_prices: quoteOf({ discount: '0.50' }) }, evidence: evidence({ priceChangedSince: true }) }), ['FAIL', 'unexplained'])
})
