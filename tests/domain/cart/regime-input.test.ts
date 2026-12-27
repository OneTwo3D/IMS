import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveEuVatRegime, type EuVatRegimeDecision, type RateMappingFact } from '@/lib/domain/accounting/eu-vat-regime'
import { orderIdentifiers, regimeAgreesWithQuote, regimeInputFromQuote } from '@/lib/domain/cart/checkout/regime-input'
import type { CompleteQuote, QuoteFacts } from '@/lib/domain/cart/quote/types'
import type { TaxRateCandidate } from '@/lib/tax/resolve-rate'

import { quoted, rateCandidate, TEN_PERCENT_COUPON, type QuotedProduct, type QuoteSpec } from '../../helpers/cart-order-fixtures'

/** WHAT THE VAT DECISION OF A CART ORDER IS ASKED, built from the frozen quote, and whether it agrees with the quote. */

const AT = '2026-12-01T10:00:00.000Z'
const accounts = { ioss: '820', ddp: '821' }

const scheme = (countryCode: string, category: 'IOSS' | 'VOEC' = 'IOSS', rate = 0.2) =>
  rateCandidate(countryCode, rate, { reportingCategory: category })
const zero = rateCandidate('GB', 0, { id: 'gb-zero', name: 'GB zero', taxCategory: 'ZERO' })
const RATES: TaxRateCandidate[] = [rateCandidate('GB'), zero, scheme('DE', 'IOSS', 0.19), scheme('FR'), scheme('NO', 'VOEC', 0.25)]
/** The scheme rates carry a posting type, as the resolver wants of them. */
const mappings = (rates: TaxRateCandidate[]) => new Map<string, RateMappingFact>(rates.map((rate) => [rate.id, {
  state: 'mapped', imsRateId: rate.id, name: rate.name, active: true, countryCode: rate.countryCode, rate: String(rate.rate),
  reportingCategory: rate.reportingCategory, schemePostingTaxType: rate.reportingCategory ? 'ZERORATEDOUTPUT' : null,
}]))

const fxFact = (currency: 'EUR' | 'NOK', rate: string) => ({ ok: true as const, currency, rate, asOf: AT, source: 'same_currency' })
type Spec = QuoteSpec & { rate?: string }
function judge({ rate = '1', ...spec }: Spec) {
  const currency = spec.country === 'NO' ? 'NOK' : 'EUR'
  const made = quoted({
    rates: RATES, currency, fxRate: '1', ...spec, // prices in the cases are in the order currency
    facts: { thresholdFx: fxFact(currency, rate), euFeeConfig: {}, dutyConfig: { ddpCountries: ['US'], includeHandling: false, transportMode: 'courier', preferentialRates: false, exportCountry: 'GB' },
      duty: { ok: true, value: { state: 'usable', duty: '10.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: spec.currency ?? currency } }, ...spec.facts } as Partial<QuoteFacts>,
  })
  const input = regimeInputFromQuote({ quote: made.quote, input: made.input, rates: mappings(spec.rates ?? RATES), accounts })
  const decision = resolveEuVatRegime(input)
  return { ...made, resolverInput: input, decision, agreement: regimeAgreesWithQuote(decision, made.quote, mappings(spec.rates ?? RATES)) }
}
const item = (price: string, over: Partial<QuotedProduct> = {}): QuotedProduct => ({ id: 'a', price, ...over })
const card = (price = '50.00'): QuotedProduct => ({ id: 'card', price, virtual: true, taxCategory: 'ZERO' })

const answer = (decision: EuVatRegimeDecision) =>
  decision.kind === 'SCHEME' ? decision.regime : decision.kind === 'SKIP' ? (decision.vatExemptB2b ? 'SKIP b2b' : 'SKIP') : `REFUSE ${decision.code}`
/** The quote's scheme and the resolver's answer; they must agree. */
function agrees(spec: Spec) {
  const result = judge(spec)
  assert.deepEqual(result.agreement, { ok: true }, answer(result.decision))
  return [result.quote.treatment!.scheme, answer(result.decision)]
}
/** A case the two judge differently: the order is refused. */
function disagrees(spec: Spec) {
  const result = judge(spec)
  assert.ok(!result.agreement.ok, answer(result.decision))
  return [result.quote.treatment!.scheme, answer(result.decision)]
}

const business = (kind: 'eori' | 'vat_number', state: 'valid' | 'unverified' = 'valid') => ({
  input: { customerType: 'business' as const, vatNumber: 'FR 123', eori: 'FR999' },
  facts: { businessId: { state, identifier: { kind, value: kind === 'eori' ? 'FR999' : 'FR123' } } as NonNullable<QuoteFacts['businessId']> },
})

test('an IOSS quote resolves to SCHEME IOSS', () => {
  assert.deepEqual(agrees({ country: 'DE', products: [item('100.00')] }), ['eu_ioss', 'IOSS'])
})

test('a VOEC quote to VOEC', () => {
  assert.deepEqual(agrees({ country: 'NO', products: [item('1000.00')] }), ['voec', 'VOEC'])
})

test('an eu_ddp quote to DDP', () => {
  const result = judge({ country: 'DE', products: [item('200.00')] })
  assert.deepEqual([answer(result.decision), result.agreement], ['DDP', { ok: true }])
  assert.equal(result.resolverInput.overThresholdDutyFee, true)
  assert.ok(result.decision.kind === 'SCHEME' && result.decision.vatAccount === '821')
  assert.ok(result.decision.kind === 'SCHEME' && !result.decision.warnings.some((warning) => warning.code === 'label_regime_disagrees'))
})

test('an eu_business quote to SKIP with vatExemptB2b, also with an unverified identifier', () => {
  for (const [kind, state] of [['vat_number', 'valid'], ['eori', 'valid'], ['eori', 'unverified']] as const) {
    assert.deepEqual(agrees({ country: 'FR', products: [item('500.00')], ...business(kind, state) }), ['eu_business', 'SKIP b2b'])
  }
})

test('a domestic and an export quote to SKIP', () => {
  assert.deepEqual(agrees({ country: 'GB', currency: 'GBP', products: [item('100.00')] }), ['domestic', 'SKIP'])
  assert.deepEqual(agrees({ country: 'US', products: [item('100.00')] }), ['export', 'SKIP'])
  // Over Norway's limit the order is an export.
  assert.deepEqual(agrees({ country: 'NO', products: [item('4000.00')] }), ['export', 'SKIP'])
})

test('every field of the resolver input is stated', () => {
  const { resolverInput, quote } = judge({ country: 'DE', products: [item('100.00', { quantity: 1 })] })
  assert.deepEqual(resolverInput, {
    unreadable: [], mode: 'decide', pluginFx: { state: 'absent' }, pluginThresholdBasis: 'absent', shippingCountry: 'DE', billingCountry: 'DE', currency: 'EUR',
    goodsLines: [{ total: '100.00', quantity: '1', voucher: 'no', voucherStrict: 'no' }],
    rates: [{ wooRateId: 0, tax: quote.totals.taxTotal, mapping: mappings(RATES).get('vat-DE') }],
    orderTax: quote.totals.taxTotal, vatExempt: 'no', pluginFxConflict: false, vatRecord: { state: 'absent' }, eas: { state: 'absent' },
    thresholdFx: { state: 'ok', rate: '1', sameCurrency: true, asOf: AT, source: 'same_currency' }, accounts, pluginVatAccount: null, giftCardFlag: 'off', overThresholdDutyFee: false,
  })
})

test('the tax of the rates adds up to the order\'s tax, penny for penny', () => {
  const rates = [...RATES, scheme('DE', 'IOSS', 0.07)].map((rate, i) => (i === RATES.length ? { ...rate, id: 'de-reduced', taxCategory: 'REDUCED' as const } : rate))
  // 19% of 10.03 is 1.9057 and 7% of 10.07 is 0.7049; each rounds to a penny less or more than the two together.
  const { resolverInput, quote } = judge({ country: 'DE', rates, shippingNet: '0.00', products: [item('10.03'), { id: 'b', price: '10.07', taxCategory: 'REDUCED' }] })
  assert.equal(resolverInput.rates.length, 2)
  assert.equal(resolverInput.rates.reduce((sum, rate) => sum + Number(rate.tax), 0).toFixed(2), quote.totals.taxTotal)
})

test('regimeAgreesWithQuote refuses when the two disagree: an IOSS quote whose value, recomputed, is over the threshold', () => {
  const { quote, input } = judge({ country: 'DE', products: [item('100.00')] })
  const changed: CompleteQuote = { ...quote, treatment: { ...quote.treatment!, thresholdRate: '1.6' } }
  const decision = resolveEuVatRegime(regimeInputFromQuote({ quote: changed, input, rates: mappings(RATES), accounts }))
  const agreement = regimeAgreesWithQuote(decision, changed, mappings(RATES))
  assert.equal(answer(decision), 'DDP')
  assert.ok(!agreement.ok && /eu_ioss/.test(agreement.reason) && /DDP/.test(agreement.reason), JSON.stringify(agreement))
})

test('the threshold rate is passed as threshold currency per one unit of the order currency', () => {
  // USD, with 0.92 EUR to the dollar: 163.00 USD are 149.96 EUR, 164.00 are 150.88. Turned round, both would be far over.
  const usd = (price: string) => ({ country: 'DE', currency: 'USD', rate: '0.92', products: [item(price)] })
  assert.deepEqual(agrees(usd('163.00')), ['eu_ioss', 'IOSS'])
  assert.deepEqual(agrees(usd('164.00')), ['eu_ddp', 'DDP'])
  const result = judge(usd('163.00'))
  assert.ok(result.decision.kind === 'SCHEME')
  assert.deepEqual([result.decision.basis.convertedValue, result.decision.basis.fx?.rate, result.decision.basis.fx?.sameCurrency], ['149.96', '0.92', false])
})

test('a judged threshold without the date and source of its rate is refused', () => {
  const { quote, input } = judge({ country: 'DE', products: [item('100.00')] })
  const { thresholdRateAsOf: _asOf, ...rest } = quote.treatment!
  void _asOf
  const decision = resolveEuVatRegime(regimeInputFromQuote({ quote: { ...quote, treatment: rest }, input, rates: mappings(RATES), accounts }))
  assert.equal(answer(decision), 'REFUSE order_figure_unreadable')
})

test('goods at exactly 150.00 EUR are IOSS, a penny more is DDP', () => {
  assert.deepEqual(agrees({ country: 'DE', products: [item('150.00')] }), ['eu_ioss', 'IOSS'])
  assert.deepEqual(agrees({ country: 'DE', products: [item('150.01')] }), ['eu_ddp', 'DDP'])
})

test('Norway is judged by the dearest item', () => {
  assert.deepEqual(agrees({ country: 'NO', products: [item('3000.00')] }), ['voec', 'VOEC'])
  assert.deepEqual(agrees({ country: 'NO', products: [item('3000.01')] }), ['export', 'SKIP'])
  assert.deepEqual(agrees({ country: 'NO', products: [item('2000.00', { quantity: 3 })] }), ['voec', 'VOEC'])
})

test('a line that does not divide evenly by its quantity, at the limit, is judged alike', () => {
  const off = (amount: string) => ({ country: 'NO', coupon: true, products: [item('3000.34', { quantity: 3 })], facts: { coupons: [{ ...TEN_PERCENT_COUPON, kind: 'fixed_cart' as const, amount }] } })
  // 9000.02 for three is 3000.00666 each; 9000.01 is 3000.00333.
  assert.deepEqual(agrees(off('1.00')), ['export', 'SKIP'])
  assert.deepEqual(agrees(off('1.01')), ['voec', 'VOEC'])
  // The same with a conversion: 666.66 GBP for three is 2999.9989 a unit at 13.50013, and 3000.0078 at 13.50017.
  const converted = (rate: string) => ({ country: 'NO', currency: 'GBP', rate, products: [item('222.22', { quantity: 3 })] })
  assert.deepEqual(agrees(converted('13.50013')), ['voec', 'VOEC'])
  assert.deepEqual(agrees(converted('13.50017')), ['export', 'SKIP'])
})

test('a basket of gift cards only: the quote names the destination\'s scheme without terms, the resolver skips', () => {
  assert.deepEqual(agrees({ country: 'DE', products: [card('500.00')] }), ['eu_ioss', 'SKIP'])
  assert.deepEqual(agrees({ country: 'NO', products: [card('9000.00')] }), ['voec', 'SKIP'])
  assert.deepEqual(agrees({ country: 'US', products: [card()] }), ['export', 'SKIP'])
  assert.deepEqual(agrees({ country: 'FR', products: [card()], ...business('vat_number') }), ['eu_business', 'SKIP b2b'])
})

test('a gift card beside goods counts as no goods, at the threshold', () => {
  assert.deepEqual(agrees({ country: 'DE', products: [item('150.00'), card()] }), ['eu_ioss', 'IOSS'])
  assert.deepEqual(agrees({ country: 'DE', products: [item('150.01'), card()] }), ['eu_ddp', 'DDP'])
  assert.equal(judge({ country: 'DE', products: [item('150.00'), card()] }).resolverInput.goodsLines[1]!.voucher, 'yes')
})

test('a gift card beside goods counts as no goods at the Norwegian limit', () => {
  assert.deepEqual(agrees({ country: 'NO', products: [item('3000.00'), card('9000.00')] }), ['voec', 'VOEC'])
  assert.deepEqual(agrees({ country: 'NO', products: [item('3000.01'), card('9000.00')] }), ['export', 'SKIP'])
})

test('virtual goods only going abroad', () => {
  const download = (price: string) => item(price, { virtual: true })
  assert.deepEqual(agrees({ country: 'US', products: [download('20.00')] }), ['export', 'SKIP'])
  assert.deepEqual(agrees({ country: 'DE', products: [download('20.00')] }), ['eu_ioss', 'IOSS'])
})

test('Monaco: with its own scheme rate the two agree; on the French rate the resolver refuses', () => {
  assert.deepEqual(agrees({ country: 'MC', products: [item('100.00')], rates: [...RATES, scheme('MC')] }), ['eu_ioss', 'IOSS'])
  assert.deepEqual(disagrees({ country: 'MC', products: [item('100.00')] }), ['eu_ioss', 'REFUSE rate_country_mismatch'])
})

test('Northern Ireland is domestic', () => {
  const address = { country: 'GB', postcode: 'BT1 1AA', city: 'Belfast', line1: '1 Test Street' }
  assert.deepEqual(agrees({ country: 'GB', currency: 'GBP', products: [item('500.00')], input: { shipTo: address } }), ['domestic', 'SKIP'])
})

test('the Canaries: only a gift card can be quoted, and the two agree on it', () => {
  const canaries = { shipTo: { country: 'ES', postcode: '35001', city: 'Las Palmas', line1: '1 Calle' } }
  assert.throws(() => quoted({ rates: [...RATES, scheme('ES')], country: 'ES', currency: 'EUR', products: [item('10.00')], input: canaries }), /tax_rate_missing/)
  assert.deepEqual(agrees({ country: 'ES', products: [card()], input: canaries }), ['eu_ioss', 'SKIP'])
})

test('the one case the two judge differently is refused: a download beside goods at the limit', () => {
  // The quote leaves virtual goods out of the value of the consignment; the resolver leaves out gift cards only.
  assert.deepEqual(disagrees({ country: 'DE', products: [item('140.00'), { id: 'd', price: '20.00', virtual: true }] }), ['eu_ioss', 'DDP'])
})

const FREE = { ...TEN_PERCENT_COUPON, amount: '100' }
const free = (spec: Spec): Spec => ({ shippingNet: '0.00', coupon: true, ...spec, facts: { coupons: [FREE], ...spec.facts } as Partial<QuoteFacts> })
const FEES_OFF = { euFeeConfig: { dutyEnabled: false, uhfEnabled: false } } as Partial<QuoteFacts>

test('an EU order whose goods are free still pays VAT on its fees, and is IOSS in both', () => {
  const spec = free({ country: 'DE', products: [item('10.00')] })
  assert.deepEqual(agrees(spec), ['eu_ioss', 'IOSS'])
  assert.notEqual(judge(spec).quote.totals.taxTotal, '0.00')
})

const zeroRate = (countryCode: string, category: 'IOSS' | 'VOEC' = 'IOSS') =>
  rateCandidate(countryCode, 0, { id: `${countryCode}-zero`, name: `${countryCode} zero`, taxCategory: 'ZERO', reportingCategory: category })
const WITH_ZERO = [...RATES, zeroRate('DE'), zeroRate('NO', 'VOEC')]
const zeroRated = (price: string): QuotedProduct => item(price, { taxCategory: 'ZERO' })

test('a scheme quote with no tax at all agrees with the resolver\'s skip where nothing with an amount is at 0%', () => {
  const cases: [string, Spec][] = [
    ['voec', free({ country: 'NO', products: [item('100.00')] })],
    ['voec', free({ country: 'NO', products: [item('100.00'), card()] })],
    ['eu_ioss', free({ country: 'DE', products: [item('10.00')], facts: FEES_OFF })],
    // Free goods and free shipping on a 0% rate: there is nothing to charge on.
    ['eu_ioss', free({ country: 'DE', rates: WITH_ZERO, products: [zeroRated('10.00')], facts: FEES_OFF })],
    // A tiny amount on a positive rate, whose tax rounds to nothing.
    ['voec', { country: 'NO', shippingNet: '0.00', products: [item('0.01')] }],
  ]
  for (const [scheme, spec] of cases) {
    assert.equal(judge(spec).quote.totals.taxTotal, '0.00', scheme)
    assert.deepEqual(agrees(spec), [scheme, 'SKIP'])
  }
})

test('goods or shipping with an amount on a 0% rate do not agree with a skip, and the reason names the rate', () => {
  const cases: [string, string, Spec][] = [
    ['eu_ioss', 'DE zero', { country: 'DE', shippingNet: '0.00', rates: WITH_ZERO, products: [zeroRated('100.00')], facts: FEES_OFF }],
    ['eu_ddp', 'DE zero', { country: 'DE', shippingNet: '0.00', rates: WITH_ZERO, products: [zeroRated('200.00')], facts: FEES_OFF }],
    ['voec', 'NO zero', { country: 'NO', shippingNet: '0.00', rates: WITH_ZERO, products: [zeroRated('100.00')] }],
    // Free goods, paid shipping: the shipping follows the goods' 0%.
    ['voec', 'NO zero', { ...free({ country: 'NO', rates: WITH_ZERO, products: [zeroRated('100.00')] }), shippingNet: '3.95' }],
  ]
  for (const [scheme, rate, spec] of cases) {
    const { quote, decision, agreement } = judge(spec)
    assert.deepEqual([quote.treatment!.scheme, quote.totals.taxTotal, answer(decision)], [scheme, '0.00', 'SKIP'])
    assert.ok(!agreement.ok, rate)
    assert.equal(agreement.code, 'scheme_sale_at_zero_rate')
    assert.equal(agreement.reason, `the quote says ${scheme} and goods or shipping with an amount carry the 0% tax rate "${rate}"`)
    assert.ok(!/Quillfeather|example\.invalid/.test(agreement.reason))
  }
})

test('one taxed item does not hide goods on a 0% rate, in any scheme', () => {
  const atZero = (price: string): QuotedProduct => ({ ...zeroRated(price), id: 'b' })
  const cases: [string, string, string, Spec][] = [
    ['eu_ioss', 'IOSS', 'DE zero', { country: 'DE', rates: WITH_ZERO, products: [item('50.00'), atZero('20.00')], facts: FEES_OFF }],
    ['eu_ddp', 'DDP', 'DE zero', { country: 'DE', rates: WITH_ZERO, products: [item('200.00'), atZero('20.00')], facts: FEES_OFF }],
    ['voec', 'VOEC', 'NO zero', { country: 'NO', rates: WITH_ZERO, products: [item('100.00'), atZero('20.00')] }],
  ]
  for (const [scheme, resolved, rate, spec] of cases) {
    const { quote, decision, agreement } = judge(spec)
    assert.notEqual(quote.totals.taxTotal, '0.00', scheme)
    assert.deepEqual([quote.treatment!.scheme, answer(decision)], [scheme, resolved])
    assert.ok(!agreement.ok, scheme)
    assert.equal(agreement.code, 'scheme_sale_at_zero_rate')
    assert.equal(agreement.reason, `the quote says ${scheme} and goods or shipping with an amount carry the 0% tax rate "${rate}"`)
    const taxedItem = spec.products![0]!
    // A gift card in the place of the 0% item passes.
    assert.deepEqual(agrees({ ...spec, products: [taxedItem, card('20.00')] }), [scheme, resolved])
  }
})

test('free goods with paid shipping on a positive rate are on the scheme as before', () => {
  const spec: Spec = { ...free({ country: 'NO', products: [item('100.00')] }), shippingNet: '3.95' }
  assert.deepEqual(agrees(spec), ['voec', 'VOEC'])
})

test('a scheme quote with any tax at all and a skip still disagrees', () => {
  const { quote, decision } = judge(free({ country: 'NO', products: [item('100.00')] }))
  const taxed = { ...quote, totals: { ...quote.totals, taxTotal: '0.01' } }
  assert.ok(!regimeAgreesWithQuote(decision, taxed, mappings(RATES)).ok)
})

test('a rate that is no scheme rate, an unmapped rate and missing accounts are refused', () => {
  const plain = [...RATES.filter((rate) => rate.countryCode !== 'DE'), rateCandidate('DE', 0.19)]
  assert.deepEqual(disagrees({ country: 'DE', products: [item('100.00')], rates: plain }), ['eu_ioss', 'REFUSE eu_rated_not_on_scheme'])
  const { quote, input } = judge({ country: 'DE', products: [item('100.00')] })
  assert.equal(answer(resolveEuVatRegime(regimeInputFromQuote({ quote, input, rates: new Map(), accounts }))), 'REFUSE rate_unmapped')
  assert.equal(answer(resolveEuVatRegime(regimeInputFromQuote({ quote, input, rates: mappings(RATES), accounts: { ioss: null, ddp: null } }))), 'REFUSE vat_account_not_configured')
})

test('an order holds the identifier the checker accepted, never a refused one', () => {
  const typed = { customerType: 'business' as const, vatNumber: 'el 123', eori: 'EL 999', shipTo: { country: 'GR' } }
  const eori = { kind: 'eori' as const, value: 'GR999' }
  const vat = { kind: 'vat_number' as const, value: 'EL123' }
  assert.deepEqual(orderIdentifiers(typed, vat), { customerVatNumber: 'EL123', customerEori: null })
  assert.deepEqual(orderIdentifiers(typed, eori), { customerVatNumber: 'el 123', customerEori: 'GR999' }, 'the VAT number was not asked about')
  assert.deepEqual(orderIdentifiers(typed, eori, true), { customerVatNumber: null, customerEori: 'GR999' }, 'unverified: the VAT number was asked about and not accepted')
  assert.deepEqual(orderIdentifiers(typed, null), { customerVatNumber: null, customerEori: null })
  // Nobody is asked about a private customer or a business outside the EU-27: the VAT number stays as typed, as before.
  assert.deepEqual(orderIdentifiers({ ...typed, customerType: 'private' }, null), { customerVatNumber: 'el 123', customerEori: null })
  assert.deepEqual(orderIdentifiers({ ...typed, shipTo: { country: 'GB' } }, null), { customerVatNumber: 'el 123', customerEori: null })
})
