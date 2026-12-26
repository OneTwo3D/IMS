import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DOMESTIC_TERRITORIES, EU27, IOSS_THRESHOLD_EUR, REFUSAL_CODES, SCHEME_DESTINATIONS, assessImportThreshold, VOEC_THRESHOLD_NOK, WARNING_CODES,
  resolveEuVatRegime, type EuVatRegimeDecision, type EuVatRegimeInput, type RateFact, type RateMappingFact,
} from '@/lib/domain/accounting/eu-vat-regime'

/** A scheme rate as the seed declares it: the destination's own IMS rate, IOSS (VOEC for NO) category, the zero-rated posting type. */
function schemeRate(country: string, over: Partial<Extract<RateMappingFact, { state: 'mapped' }>> = {}): RateMappingFact {
  return {
    state: 'mapped', imsRateId: `ims-${country}`, name: `${country} VAT`, active: true, countryCode: country, rate: '0.1900',
    reportingCategory: country === 'NO' ? 'VOEC' : 'IOSS', schemePostingTaxType: `TAX-${country}`, ...over,
  }
}
const plainRate = (country: string | null, rate = '0.2000', over: Partial<Extract<RateMappingFact, { state: 'mapped' }>> = {}): RateMappingFact => ({
  state: 'mapped', imsRateId: `ims-plain-${country ?? 'none'}`, name: `${country ?? 'XX'} plain`, active: true, countryCode: country, rate, reportingCategory: null, schemePostingTaxType: null, ...over,
})

/** A German order in EUR: goods 100.00, VAT 19.00 on the DE scheme rate, plugin record agreeing, accounts configured. */
function order(over: Partial<EuVatRegimeInput> = {}): EuVatRegimeInput {
  return {
    unreadable: [], mode: 'decide', pluginThresholdBasis: 'absent', pluginFx: { state: 'absent' }, pluginFxConflict: false,
    shippingCountry: 'DE', billingCountry: 'DE', currency: 'EUR',
    goodsLines: [{ total: '100.00', voucher: 'no' }],
    rates: [{ wooRateId: 216, tax: '19.00', mapping: schemeRate('DE') }],
    orderTax: '19.00', vatExempt: 'no', vatRecord: { state: 'absent' }, eas: { state: 'absent' },
    thresholdFx: { state: 'ok', rate: '1', sameCurrency: true, asOf: '2026-11-01T00:00:00.000Z', source: 'same currency' },
    accounts: { ioss: '821', ddp: '232' }, pluginVatAccount: null, overThresholdDutyFee: false,
    giftCardFlag: 'off',
    ...over,
  }
}
const scheme = (d: EuVatRegimeDecision) => { assert.equal(d.kind, 'SCHEME', JSON.stringify(d)); return d as Extract<EuVatRegimeDecision, { kind: 'SCHEME' }> }
const refused = (d: EuVatRegimeDecision) => { assert.equal(d.kind, 'REFUSE', JSON.stringify(d)); return d as Extract<EuVatRegimeDecision, { kind: 'REFUSE' }> }
const eurOrderOf = (value: string, over: Partial<EuVatRegimeInput> = {}) => order({ goodsLines: [{ total: value, voucher: 'no' }], ...over })
const nokOrderOf = (value: string, over: Partial<EuVatRegimeInput> = {}) => order({
  shippingCountry: 'NO', billingCountry: 'NO', currency: 'NOK', goodsLines: [{ total: value, quantity: '1', voucher: 'no' }],
  rates: [{ wooRateId: 239, tax: '500.00', mapping: schemeRate('NO', { rate: '0.2500' }) }], orderTax: '500.00',
  thresholdFx: { state: 'ok', rate: '1', sameCurrency: true, asOf: '2026-11-01T00:00:00.000Z', source: 'same currency' },
  overThresholdDutyFee: false, ...over,
})

test('the thresholds and the destination allowlist are the law, as constants', () => {
  assert.equal(IOSS_THRESHOLD_EUR, '150')
  assert.equal(VOEC_THRESHOLD_NOK, '3000')
  assert.equal(EU27.size, 27)
  assert.equal(SCHEME_DESTINATIONS.size, 29)
  assert.ok(SCHEME_DESTINATIONS.has('MC') && SCHEME_DESTINATIONS.has('NO') && !EU27.has('MC') && !EU27.has('NO'))
  assert.ok(!SCHEME_DESTINATIONS.has('GB') && !SCHEME_DESTINATIONS.has('CH') && !SCHEME_DESTINATIONS.has('IM'))
  assert.deepEqual(Object.keys(DOMESTIC_TERRITORIES).sort(), ['GB', 'IM'])
})

// ---- the regime and the boundaries -------------------------------------------------------------------------------------------------------------------------------------------
const boundaryRows: Array<[string, EuVatRegimeInput, 'IOSS' | 'VOEC' | 'DDP', string]> = [
  ['EUR 149.99 is IOSS', eurOrderOf('149.99'), 'IOSS', '821'],
  ['EUR exactly 150.00 is IOSS (strictly above is DDP)', eurOrderOf('150.00'), 'IOSS', '821'],
  ['EUR 150.01 is DDP', eurOrderOf('150.01'), 'DDP', '232'],
  ['EUR 150.004 rounds to 150.00 at the minor unit: IOSS', eurOrderOf('150.004'), 'IOSS', '821'],
  ['EUR 150.005 rounds to 150.01: DDP', eurOrderOf('150.005'), 'DDP', '232'],
  ['NOK 2999.99 is VOEC', nokOrderOf('2999.99'), 'VOEC', '821'],
  ['NOK exactly 3000.00 is VOEC', nokOrderOf('3000.00'), 'VOEC', '821'],
  ['NOK 3000.01 is DDP', nokOrderOf('3000.01'), 'DDP', '232'],
  ['a coupon-reduced line below the threshold is IOSS', eurOrderOf('149.00'), 'IOSS', '821'],
  ['several lines add up past the threshold', order({ goodsLines: [{ total: '75.00', voucher: 'no' }, { total: '75.01', voucher: 'no' }] }), 'DDP', '232'],
  ['a gift card line is not goods: 100 + a 120 gift card is IOSS', order({ goodsLines: [{ total: '100.00', voucher: 'no' }, { total: '120.00', voucher: 'yes' }] }), 'IOSS', '821'],
  ['GBP 130 at 1.15 EUR is 149.50: IOSS', order({ currency: 'GBP', goodsLines: [{ total: '130.00', voucher: 'no' }], thresholdFx: { state: 'ok', rate: '1.15', sameCurrency: false, asOf: 'x', source: 'fx_rates' } }), 'IOSS', '821'],
  ['GBP 131 at 1.15 EUR is 150.65: DDP', order({ currency: 'GBP', goodsLines: [{ total: '131.00', voucher: 'no' }], thresholdFx: { state: 'ok', rate: '1.15', sameCurrency: false, asOf: 'x', source: 'fx_rates' } }), 'DDP', '232'],
  ['GBP 200 to Norway at 13.4 NOK is 2680: VOEC', nokOrderOf('200.00', { currency: 'GBP', thresholdFx: { state: 'ok', rate: '13.4', sameCurrency: false, asOf: 'x', source: 'fx_rates' } }), 'VOEC', '821'],
  ['GBP 230 to Norway at 13.4 NOK is 3082: DDP', nokOrderOf('230.00', { currency: 'GBP', thresholdFx: { state: 'ok', rate: '13.4', sameCurrency: false, asOf: 'x', source: 'fx_rates' } }), 'DDP', '232'],
]
for (const [name, input, regime, account] of boundaryRows) {
  test(`regime: ${name}`, () => {
    const decision = scheme(resolveEuVatRegime(input))
    assert.equal(decision.regime, regime)
    assert.equal(decision.vatAccount, account)
  })
}

test('a scheme decision states the VAT, the zero-rated posting type and what it rested on', () => {
  const d = scheme(resolveEuVatRegime(order({ thresholdFx: { state: 'ok', rate: '1', sameCurrency: true, asOf: '2026-11-01T10:00:00.000Z', source: 'same currency' } })))
  assert.equal(d.vatAmount, '19')
  assert.equal(d.schemePostingTaxType, 'TAX-DE')
  assert.deepEqual(d.basis, {
    source: 'ims', destination: 'DE', thresholdCurrency: 'EUR', threshold: '150', intrinsicValue: '100', convertedValue: '100.00',
    fx: { rate: '1', sameCurrency: true, asOf: '2026-11-01T10:00:00.000Z', source: 'same currency' }, pluginFx: notRecorded, vatTotal: '19', wooRateIds: [216], imsRateIds: ['ims-DE'], schemePostingTaxType: 'TAX-DE',
  })
  const no = scheme(resolveEuVatRegime(nokOrderOf('1000')))
  assert.equal(no.basis.thresholdCurrency, 'NOK')
  assert.equal(no.basis.threshold, '3000')
  assert.equal(no.schemePostingTaxType, 'TAX-NO')
})

test('the destination is the shipping country, else the billing country; UK and EL are normalised', () => {
  assert.equal(scheme(resolveEuVatRegime(order({ shippingCountry: null, billingCountry: 'de' }))).basis.destination, 'DE')
  // Shipping wins over billing: shipping to DE with a French billing address is a DE sale.
  assert.equal(scheme(resolveEuVatRegime(order({ shippingCountry: 'DE', billingCountry: 'FR' }))).basis.destination, 'DE')
  assert.equal(scheme(resolveEuVatRegime(order({ shippingCountry: 'EL', billingCountry: 'EL', rates: [{ wooRateId: 1, tax: '19.00', mapping: schemeRate('GR') }] }))).basis.destination, 'GR')
})

test('Monaco is on the scheme with its own rate', () => {
  const d = scheme(resolveEuVatRegime(order({ shippingCountry: 'MC', billingCountry: 'MC', rates: [{ wooRateId: 236, tax: '19.00', mapping: schemeRate('MC') }] })))
  assert.equal(d.basis.destination, 'MC')
  assert.equal(d.basis.thresholdCurrency, 'EUR')
})

test('two rates of one country on the same posting type (a region and its country) add up', () => {
  const d = scheme(resolveEuVatRegime(order({
    shippingCountry: 'PT', billingCountry: 'PT',
    rates: [
      { wooRateId: 241, tax: '10.00', mapping: schemeRate('PT', { imsRateId: 'pt-a' }) },
      { wooRateId: 242, tax: '3.00', mapping: schemeRate('PT', { imsRateId: 'pt-b' }) },
    ],
    orderTax: '13.00',
  })))
  assert.equal(d.vatAmount, '13')
  assert.deepEqual(d.basis.wooRateIds, [241, 242])
})

// ---- not on the scheme -------------------------------------------------------------------------------------------------------------------------------------------------------
test('skip: a UK order on UK VAT, a US order with no tax, a Swiss order with no tax', () => {
  for (const country of ['GB', 'US', 'CH']) {
    const rates: RateFact[] = country === 'GB' ? [{ wooRateId: 112, tax: '20.00', mapping: plainRate('GB') }] : []
    const d = resolveEuVatRegime(order({ shippingCountry: country, billingCountry: country, rates, orderTax: country === 'GB' ? '20.00' : '0' }))
    assert.deepEqual(d, { kind: 'SKIP', reason: 'no_scheme_vat', vatExemptB2b: false, warnings: [] })
  }
})

test('skip: the Isle of Man and the Channel Islands on their own rates', () => {
  for (const country of ['IM', 'JE', 'GG']) {
    const d = resolveEuVatRegime(order({ shippingCountry: country, billingCountry: country, rates: [{ wooRateId: 231, tax: '20.00', mapping: plainRate('IM') }], orderTax: '20.00' }))
    // IM VAT is ordinary on IM and GB only; JE and GG are not its territory.
    assert.equal(d.kind, country === 'IM' ? 'SKIP' : 'REFUSE', country)
  }
})

test('B2B: an EU buyer flagged VAT-exempt with no tax is a skip that says so; Norway and Monaco are not zero-rated that way', () => {
  const eu = resolveEuVatRegime(order({ vatExempt: 'yes', rates: [], orderTax: '0' }))
  assert.deepEqual(eu, { kind: 'SKIP', reason: 'vat_exempt_b2b', vatExemptB2b: true, warnings: [] })
  for (const country of ['NO', 'MC', 'US']) {
    const d = resolveEuVatRegime(order({ shippingCountry: country, billingCountry: country, vatExempt: 'yes', rates: [], orderTax: '0' }))
    assert.deepEqual(d, { kind: 'SKIP', reason: 'no_scheme_vat', vatExemptB2b: false, warnings: [] }, country)
  }
})

test('a zero-percent or zero-money EU rate (Canary Islands, a zero-rated class) moves no money and is ignored', () => {
  const d = resolveEuVatRegime(order({ shippingCountry: 'ES', billingCountry: 'ES', rates: [{ wooRateId: 223, tax: '0.00', mapping: plainRate('ES', '0.0000') }], orderTax: '0' }))
  assert.equal(d.kind, 'SKIP')
})

// ---- refusals ----------------------------------------------------------------------------------------------------------------------------------------------------------------
const refusalRows: Array<[string, EuVatRegimeInput, (typeof REFUSAL_CODES)[number]]> = [
  ['Q1: an EU rate that moved money and is not on the scheme (an OSS-style rate)', order({ rates: [{ wooRateId: 216, tax: '19.00', mapping: plainRate('DE', '0.1900') }] }), 'eu_rated_not_on_scheme'],
  ['Q1: the same on a destination outside the EU', order({ shippingCountry: 'US', billingCountry: 'US', rates: [{ wooRateId: 216, tax: '19.00', mapping: plainRate('DE', '0.1900') }] }), 'eu_rated_not_on_scheme'],
  ['Q1: Norway rated but not on the scheme', nokOrderOf('1000', { rates: [{ wooRateId: 239, tax: '250', mapping: plainRate('NO', '0.2500') }] }), 'eu_rated_not_on_scheme'],
  ['an id with money and no mapping', order({ rates: [{ wooRateId: 999, tax: '19.00', mapping: { state: 'unmapped' } }] }), 'rate_unmapped'],
  ['an unmapped id on a non-EU order', order({ shippingCountry: 'US', billingCountry: 'US', rates: [{ wooRateId: 999, tax: '5.00', mapping: { state: 'unmapped' } }] }), 'rate_unmapped'],
  ['an inactive mapped rate with money', order({ rates: [{ wooRateId: 216, tax: '19.00', mapping: schemeRate('DE', { active: false }) }] }), 'rate_inactive'],
  ['a scheme category without a posting type', order({ rates: [{ wooRateId: 216, tax: '19.00', mapping: schemeRate('DE', { schemePostingTaxType: null }) }] }), 'scheme_misconfigured'],
  ['a posting type without a scheme category', order({ rates: [{ wooRateId: 216, tax: '19.00', mapping: schemeRate('DE', { reportingCategory: null }) }] }), 'scheme_misconfigured'],
  ['a blank posting type counts as none', order({ rates: [{ wooRateId: 216, tax: '19.00', mapping: schemeRate('DE', { schemePostingTaxType: '  ' }) }] }), 'scheme_misconfigured'],
  ['UK VAT charged on an order to Germany', order({ rates: [{ wooRateId: 112, tax: '20.00', mapping: plainRate('GB') }] }), 'domestic_rate_abroad'],
  ['UK VAT charged on an order to the US', order({ shippingCountry: 'US', billingCountry: 'US', rates: [{ wooRateId: 112, tax: '20.00', mapping: plainRate('GB') }] }), 'domestic_rate_abroad'],
  ['IM VAT charged on an order to Jersey', order({ shippingCountry: 'JE', billingCountry: 'JE', rates: [{ wooRateId: 231, tax: '20.00', mapping: plainRate('IM') }] }), 'domestic_rate_abroad'],
  ['a scheme rate on an order to the US', order({ shippingCountry: 'US', billingCountry: 'US' }), 'scheme_rate_outside_destination'],
  ['a scheme rate on an order with no destination', order({ shippingCountry: null, billingCountry: null }), 'scheme_rate_outside_destination'],
  ['tax charged to Germany with no scheme rate identified (the evidence is gone)', order({ rates: [], orderTax: '19.00' }), 'tax_without_scheme_rate'],
  ['tax charged to Germany on a rate with no country', order({ rates: [{ wooRateId: 5, tax: '19.00', mapping: plainRate(null) }], orderTax: '19.00' }), 'tax_without_scheme_rate'],
  ['two scheme posting types on one order', order({ rates: [{ wooRateId: 216, tax: '10.00', mapping: schemeRate('DE') }, { wooRateId: 217, tax: '9.00', mapping: schemeRate('DE', { imsRateId: 'other', schemePostingTaxType: 'TAX-OTHER' }) }] }), 'multiple_scheme_types'],
  ['a scheme rate of France on an order to Germany', order({ rates: [{ wooRateId: 218, tax: '19.00', mapping: schemeRate('FR') }] }), 'rate_country_mismatch'],
  ['a scheme rate with no country', order({ rates: [{ wooRateId: 218, tax: '19.00', mapping: schemeRate('DE', { countryCode: null }) }] }), 'rate_country_mismatch'],
  ['an IOSS-marked rate on Norway', nokOrderOf('1000', { rates: [{ wooRateId: 239, tax: '500', mapping: schemeRate('NO', { reportingCategory: 'IOSS' }) }] }), 'rate_scheme_mismatch'],
  ['a VOEC-marked rate on Germany', order({ rates: [{ wooRateId: 216, tax: '19.00', mapping: schemeRate('DE', { reportingCategory: 'VOEC' }) }] }), 'rate_scheme_mismatch'],
  ['VAT-exempt with scheme VAT charged', order({ vatExempt: 'yes' }), 'exempt_but_vat_charged'],
  ['the VAT record in another currency', order({ vatRecord: { state: 'present', currency: 'GBP', total: '19.00' } }), 'vat_record_currency_mismatch'],
  ['the VAT record disagreeing with the tax lines', order({ vatRecord: { state: 'present', currency: 'EUR', total: '19.50' } }), 'vat_record_mismatch'],
  ['no exchange rate for the threshold', order({ currency: 'GBP', thresholdFx: { state: 'unavailable', reason: 'no rate' } }), 'threshold_value_unavailable'],
  ['no IOSS account configured', order({ accounts: { ioss: null, ddp: '232' } }), 'vat_account_not_configured'],
  ['no IOSS account configured (blank)', order({ accounts: { ioss: ' ', ddp: '232' } }), 'vat_account_not_configured'],
  ['adopt: scheme VAT and no plugin account', order({ mode: 'adopt_plugin', pluginVatAccount: null }), 'plugin_account_missing'],
  ['adopt: a plugin account that is neither configured account', order({ mode: 'adopt_plugin', pluginVatAccount: '330' }), 'plugin_account_unrecognised'],
  ['adopt: the plugin FX record incomplete', order({ mode: 'adopt_plugin', pluginVatAccount: '821', pluginFx: { state: 'incomplete', detail: 'pair missing' } }), 'plugin_fx_incomplete'],
  ['adopt: a conversion pair that is not the order\'s', order({ mode: 'adopt_plugin', pluginVatAccount: '821', pluginFx: { state: 'present', rate: '1', pair: 'USD>EUR', thresholdValue: '100.00' } }), 'plugin_fx_conflict'],
  ['an unreadable order figure', order({ unreadable: ['order tax unreadable'] }), 'order_figure_unreadable'],
  ['an unreadable EU VAT record', order({ vatRecord: { state: 'unreadable', detail: 'x' } }), 'vat_record_unreadable'],
  ['adopt: the plugin recorded DDP-sized evidence for an IOSS account', order({ mode: 'adopt_plugin', pluginVatAccount: '821', pluginFx: { state: 'present', rate: '1', pair: 'EUR>EUR', thresholdValue: '200.00' } }), 'plugin_evidence_contradicts'],
  ['adopt: the plugin left differing FX meta unchanged', order({ mode: 'adopt_plugin', pluginVatAccount: '821', pluginFxConflict: true }), 'plugin_fx_conflict'],
  ['tax on a rate that is not a scheme rate beside scheme VAT', order({ orderTax: '25.00' }), 'tax_not_explained_by_scheme_rates'],
  ['an unflagged line decides DDP', order({ goodsLines: [{ total: '400.00', voucher: 'unknown' }] }), 'voucher_status_unknown'],
  ['after the gift-card cut-in a line has no flag', order({ giftCardFlag: 'required', goodsLines: [{ total: '100.00', voucher: 'no' }, { total: '5.00', voucher: 'unknown' }] }), 'gift_card_flag_missing'],
  ['the gift-card cut-in setting is unreadable', order({ giftCardFlag: 'setting_unreadable' }), 'gift_card_cut_in_unreadable'],
  ['a zero-tax EU order with the exempt flag unknown', order({ vatExempt: 'unknown', rates: [], orderTax: '0' }), 'vat_exempt_status_unknown'],
  ['adopt: an unknown threshold basis', order({ mode: 'adopt_plugin', pluginVatAccount: '821', pluginThresholdBasis: 'unknown' }), 'plugin_threshold_basis_unknown'],
  ['no DDP account configured on a DDP order', eurOrderOf('200.00', { accounts: { ioss: '821', ddp: '' } }), 'vat_account_not_configured'],
]
for (const [name, input, code] of refusalRows) {
  test(`refuse: ${name}`, () => {
    const d = refused(resolveEuVatRegime(input))
    assert.equal(d.code, code)
    assert.ok(d.reason.length > 10)
  })
}

test('every refusal code is exercised by a row above', () => {
  const seen = new Set(refusalRows.map((row) => row[2]))
  assert.deepEqual(REFUSAL_CODES.filter((code) => !seen.has(code)), [])
})

test('a refusal on an IOSS account does not apply to a DDP order, which needs only the DDP account', () => {
  assert.equal(scheme(resolveEuVatRegime(eurOrderOf('200.00', { accounts: { ioss: null, ddp: '232' } }))).vatAccount, '232')
})

test('the VAT record: within 0.02 agrees, an absent one never refuses, tax on a zero-money rate is not counted', () => {
  assert.equal(resolveEuVatRegime(order({ vatRecord: { state: 'present', currency: 'EUR', total: '19.02' } })).kind, 'SCHEME')
  assert.equal(resolveEuVatRegime(order({ vatRecord: { state: 'present', currency: null, total: '19.00' } })).kind, 'SCHEME')
  assert.equal(resolveEuVatRegime(order({ vatRecord: { state: 'absent' } })).kind, 'SCHEME')
})

test('a non-EU order with an unrelated rate and no scheme rate is a skip (not every foreign rate is a contradiction)', () => {
  const d = resolveEuVatRegime(order({ shippingCountry: 'AU', billingCountry: 'AU', rates: [{ wooRateId: 7, tax: '10.00', mapping: plainRate('AU', '0.1000') }], orderTax: '10.00' }))
  assert.equal(d.kind, 'SKIP')
})

// ---- warnings ----------------------------------------------------------------------------------------------------------------------------------------------------------------
const warningCodes = (d: EuVatRegimeDecision) => (d.kind === 'REFUSE' ? [] : d.warnings.map((w) => w.code))

test('warning: a value within 5% of the threshold either side, and not just outside it', () => {
  const rows: Array<[string, boolean]> = [['142.50', true], ['142.49', false], ['150.00', true], ['157.50', true], ['157.51', false], ['100.00', false], ['200.00', false]]
  for (const [value, warned] of rows) {
    // the customs label agrees with accounting in every row, so only the band is in play
    const over = Number(value) > 150
    const d = resolveEuVatRegime(eurOrderOf(value, { overThresholdDutyFee: over }))
    assert.equal(warningCodes(d).includes('threshold_band'), warned, value)
  }
  assert.equal(warningCodes(resolveEuVatRegime(nokOrderOf('2850.00'))).includes('threshold_band'), true)
  assert.equal(warningCodes(resolveEuVatRegime(nokOrderOf('2849.99'))).includes('threshold_band'), false)
})

test('warning: the band is judged on the CONVERTED value (the order-date rate), and the basis records that rate', () => {
  const fx = { state: 'ok' as const, rate: '1.15', sameCurrency: false, asOf: '2026-11-01T00:00:00.000Z', source: 'fx_rates GBP/EUR' }
  const d = resolveEuVatRegime(order({ currency: 'GBP', goodsLines: [{ total: '130.00', voucher: 'no' }], thresholdFx: fx }))
  assert.ok(warningCodes(d).includes('threshold_band'))
  assert.equal(scheme(d).basis.convertedValue, '149.50')
  assert.equal(scheme(d).basis.fx?.rate, '1.15')
  // A rate that moves the same goods across the boundary changes the regime, which is exactly what the warning is for.
  assert.equal(scheme(resolveEuVatRegime(order({ currency: 'GBP', goodsLines: [{ total: '130.00', voucher: 'no' }], thresholdFx: { ...fx, rate: '1.16' } }))).regime, 'DDP')
})

test('warning: the EAS figure disagreeing, and not when absent, in another currency or within 0.02', () => {
  const eas = (merchandiseVatExcl: string, currency: string | null) => order({ eas: { state: 'present', merchandiseVatExcl, currency } })
  assert.ok(warningCodes(resolveEuVatRegime(eas('90.00', 'EUR'))).includes('eas_disagrees'))
  assert.ok(!warningCodes(resolveEuVatRegime(eas('100.02', 'EUR'))).includes('eas_disagrees'))
  assert.ok(!warningCodes(resolveEuVatRegime(eas('90.00', 'GBP'))).includes('eas_disagrees'))
  assert.ok(!warningCodes(resolveEuVatRegime(order())).includes('eas_disagrees'))
  // EAS never decides: the regime follows the WooCommerce lines even when EAS says otherwise.
  assert.equal(scheme(resolveEuVatRegime(order({ eas: { state: 'present', merchandiseVatExcl: '500.00', currency: 'EUR' } }))).regime, 'IOSS')
})

test('gift cards: a flagged line is left out of the value, an unflagged one is goods', () => {
  // 100 goods + a flagged 120 gift card: 100 is IOSS. The same 120 unflagged makes 220: DDP.
  assert.equal(scheme(resolveEuVatRegime(order({ goodsLines: [{ total: '100.00', voucher: 'no' }, { total: '120.00', voucher: 'yes' }], overThresholdDutyFee: false }))).regime, 'IOSS')
  assert.equal(scheme(resolveEuVatRegime(order({ goodsLines: [{ total: '100.00', voucher: 'no' }, { total: '120.00', voucher: 'no' }], overThresholdDutyFee: true }))).regime, 'DDP')
  // Only gift cards: nothing in the consignment, IOSS.
  assert.equal(scheme(resolveEuVatRegime(order({ goodsLines: [{ total: '500.00', voucher: 'yes' }] }))).basis.intrinsicValue, '0')
})

test('warning (Q6): accounting and the customs label disagree, never a refusal', () => {
  const ddpNoFee = resolveEuVatRegime(eurOrderOf('200.00', { overThresholdDutyFee: false }))
  assert.equal(scheme(ddpNoFee).regime, 'DDP')
  assert.ok(warningCodes(ddpNoFee).includes('label_regime_disagrees'))
  const iossWithFee = resolveEuVatRegime(eurOrderOf('100.00', { overThresholdDutyFee: true }))
  assert.equal(scheme(iossWithFee).regime, 'IOSS')
  assert.ok(warningCodes(iossWithFee).includes('label_regime_disagrees'))
  assert.ok(!warningCodes(resolveEuVatRegime(eurOrderOf('200.00', { overThresholdDutyFee: true }))).includes('label_regime_disagrees'))
  assert.ok(!warningCodes(resolveEuVatRegime(eurOrderOf('100.00', { overThresholdDutyFee: false }))).includes('label_regime_disagrees'))
  // Norway is not compared: the label keeps VOEC possible with a prepaid fee.
  assert.ok(!warningCodes(resolveEuVatRegime(nokOrderOf('1000', { overThresholdDutyFee: true }))).includes('label_regime_disagrees'))
})

test('warning: the plugin recorded another VAT account (Q8 cross-check); the same one, or none, is quiet', () => {
  assert.ok(warningCodes(resolveEuVatRegime(order({ pluginVatAccount: '232' }))).includes('plugin_account_differs'))
  assert.ok(!warningCodes(resolveEuVatRegime(order({ pluginVatAccount: '821' }))).includes('plugin_account_differs'))
  assert.ok(!warningCodes(resolveEuVatRegime(order({ pluginVatAccount: null }))).includes('plugin_account_differs'))
})

test('every warning code is declared (each is exercised by a test above or in the adopt-mode block below)', () => {
  assert.deepEqual([...WARNING_CODES].sort(), ['adopted_regime_differs', 'eas_disagrees', 'eas_unreadable', 'label_regime_disagrees', 'plugin_account_differs', 'threshold_band'])
})

test('the resolver does not mutate its input and is deterministic', () => {
  const input = order({ goodsLines: [{ total: '149.99', voucher: 'no' }] })
  const snapshot = JSON.stringify(input)
  const first = resolveEuVatRegime(input)
  assert.equal(JSON.stringify(input), snapshot)
  assert.deepEqual(resolveEuVatRegime(input), first)
})

// ---- adopt_plugin mode: the plugin's decision is adopted, not re-made -----------------------------------------------------------------------------------------------------
const adopt = (over: Partial<EuVatRegimeInput> = {}) => order({ mode: 'adopt_plugin', pluginVatAccount: '821', ...over })
const pluginFx = { state: 'present' as const, rate: '1', pair: 'EUR>EUR', thresholdValue: '100.00' }
const recorded = { recorded: true, rate: '1', pair: 'EUR>EUR', thresholdValue: '100.00' }
const notRecorded = { recorded: false, note: 'not recorded by the plugin' }

test('adopt: each account value determines the regime, whatever the value says', () => {
  const rows: Array<[string, Partial<EuVatRegimeInput>, 'IOSS' | 'VOEC' | 'DDP', string]> = [
    ['821 on an EU order is IOSS', { pluginVatAccount: '821' }, 'IOSS', '821'],
    ['232 on an EU order is DDP, even for goods of EUR 10', { pluginVatAccount: '232', goodsLines: [{ total: '10.00', voucher: 'no' }], overThresholdDutyFee: true }, 'DDP', '232'],
    ['821 on an order of EUR 500 is IOSS (the plugin decided; the value test only warns)', { pluginVatAccount: '821', goodsLines: [{ total: '500.00', voucher: 'no' }] }, 'IOSS', '821'],
    ['821 on a Norwegian order is VOEC', { ...nokOrderOf('1000'), mode: 'adopt_plugin', pluginVatAccount: '821' }, 'VOEC', '821'],
    ['232 on a Norwegian order is DDP', { ...nokOrderOf('1000'), mode: 'adopt_plugin', pluginVatAccount: '232' }, 'DDP', '232'],
    ['the account is compared after trimming', { pluginVatAccount: ' 821 ' }, 'IOSS', '821'],
  ]
  for (const [name, over, regime, account] of rows) {
    const d = scheme(resolveEuVatRegime(adopt(over)))
    assert.equal(d.regime, regime, name)
    assert.equal(d.vatAccount, account, name)
    assert.equal(d.basis.source, 'plugin', name)
  }
})

test('adopt: the account follows the configured accounts, not the literals 821 and 232', () => {
  const d = scheme(resolveEuVatRegime(adopt({ accounts: { ioss: '9001', ddp: '9002' }, pluginVatAccount: '9002' })))
  assert.equal(d.regime, 'DDP')
  assert.equal(d.vatAccount, '9002')
})

test('adopt: scheme VAT with the plugin account missing refuses, and so does an account that is neither configured account', () => {
  for (const missing of [null, '', '  ']) {
    assert.equal(refused(resolveEuVatRegime(adopt({ pluginVatAccount: missing }))).code, 'plugin_account_missing')
  }
  assert.equal(refused(resolveEuVatRegime(adopt({ pluginVatAccount: '330' }))).code, 'plugin_account_unrecognised')
  assert.equal(refused(resolveEuVatRegime(adopt({ accounts: { ioss: '821', ddp: '821' } }))).code, 'vat_account_not_configured')
  assert.equal(refused(resolveEuVatRegime(adopt({ accounts: { ioss: '821', ddp: null } }))).code, 'vat_account_not_configured')
})

test('adopt: an order with no scheme VAT needs no plugin account (a UK order is a skip, the rate checks still refuse)', () => {
  const uk = adopt({ shippingCountry: 'GB', billingCountry: 'GB', rates: [{ wooRateId: 112, tax: '20.00', mapping: plainRate('GB') }], orderTax: '20.00', pluginVatAccount: null })
  assert.equal(resolveEuVatRegime(uk).kind, 'SKIP')
  assert.equal(refused(resolveEuVatRegime(adopt({ rates: [{ wooRateId: 216, tax: '19.00', mapping: plainRate('DE', '0.1900') }], pluginVatAccount: '821' }))).code, 'eu_rated_not_on_scheme')
  assert.equal(refused(resolveEuVatRegime(adopt({ rates: [{ wooRateId: 9, tax: '19.00', mapping: { state: 'unmapped' } }], pluginVatAccount: '821' }))).code, 'rate_unmapped')
})

test("adopt: the plugin's rate, pair and converted value are recorded in the basis; absent means null", () => {
  const withFx = scheme(resolveEuVatRegime(adopt({ pluginFx })))
  assert.deepEqual(withFx.basis.pluginFx, recorded)
  assert.deepEqual(scheme(resolveEuVatRegime(adopt())).basis.pluginFx, notRecorded)
  // IMS's own rate and value are still recorded beside it when it has them.
  assert.equal(withFx.basis.convertedValue, '100.00')
  assert.notEqual(withFx.basis.fx, null)
})

test("adopt: with no IMS rate the plugin's converted value stands in and the missing rate does not refuse", () => {
  const d = scheme(resolveEuVatRegime(adopt({ currency: 'GBP', goodsLines: [{ total: '130.00', voucher: 'no' }], thresholdFx: { state: 'unavailable', reason: 'no rate' }, pluginFx: { state: 'present', rate: '1.15', pair: 'GBP>EUR', thresholdValue: '149.50' } })))
  assert.equal(d.basis.fx, null)
  assert.equal(d.basis.convertedValue, '149.50')
  const none = scheme(resolveEuVatRegime(adopt({ currency: 'GBP', thresholdFx: { state: 'unavailable', reason: 'no rate' } })))
  assert.equal(none.basis.convertedValue, null)
  assert.deepEqual(none.warnings.map((w) => w.code).filter((c) => c !== 'label_regime_disagrees'), [])
})

test('adopt: the value test is a cross-check that warns on disagreement and never raises the 5% band', () => {
  const disagree = resolveEuVatRegime(adopt({ pluginVatAccount: '232', goodsLines: [{ total: '40.00', voucher: 'no' }], overThresholdDutyFee: true }))
  assert.equal(scheme(disagree).regime, 'DDP')
  assert.ok(warningCodes(disagree).includes('adopted_regime_differs'))
  const agree = resolveEuVatRegime(adopt({ pluginVatAccount: '821' }))
  assert.ok(!warningCodes(agree).includes('adopted_regime_differs'))
  // 149.00 is inside the band: decide mode warns, adopt mode does not.
  const nearEdge: Partial<EuVatRegimeInput> = { goodsLines: [{ total: '149.00', voucher: 'no' }] }
  assert.ok(warningCodes(resolveEuVatRegime(order(nearEdge))).includes('threshold_band'))
  assert.ok(!warningCodes(resolveEuVatRegime(adopt(nearEdge))).includes('threshold_band'))
})

test("adopt: the customs-label and EAS checks still run on the adopted regime", () => {
  assert.ok(warningCodes(resolveEuVatRegime(adopt({ pluginVatAccount: '232', overThresholdDutyFee: false }))).includes('label_regime_disagrees'))
  assert.ok(warningCodes(resolveEuVatRegime(adopt({ eas: { state: 'present', merchandiseVatExcl: '90.00', currency: 'EUR' } }))).includes('eas_disagrees'))
  assert.ok(warningCodes(resolveEuVatRegime(adopt({ eas: { state: 'unreadable', detail: 'x' } }))).includes('eas_unreadable'))
  assert.ok(warningCodes(resolveEuVatRegime(order({ eas: { state: 'unreadable', detail: 'x' } }))).includes('eas_unreadable'))
})

test("adopt: a complete conversion record whose pair is not order currency > threshold currency refuses (plugin_fx_conflict)", () => {
  const pair = (value: string) => ({ ...pluginFx, pair: value })
  // EUR order to Germany converts EUR>EUR; GBP order GBP>EUR; GBP order to Norway GBP>NOK
  assert.equal(scheme(resolveEuVatRegime(adopt({ pluginFx: pair('EUR>EUR') }))).regime, 'IOSS')
  for (const wrong of ['GBP>EUR', 'USD>EUR', 'EUR>NOK', 'EUR>GBP']) assert.equal(refused(resolveEuVatRegime(adopt({ pluginFx: pair(wrong) }))).code, 'plugin_fx_conflict', wrong)
  assert.equal(scheme(resolveEuVatRegime(adopt({ currency: 'GBP', pluginFx: pair('GBP>EUR') }))).regime, 'IOSS')
  assert.equal(refused(resolveEuVatRegime(adopt({ currency: 'GBP', pluginFx: pair('GBP>NOK') }))).code, 'plugin_fx_conflict')
  const norway = nokOrderOf('1000', { mode: 'adopt_plugin', currency: 'GBP', pluginVatAccount: '821' })
  assert.equal(scheme(resolveEuVatRegime({ ...norway, pluginFx: { ...pair('GBP>NOK'), thresholdValue: '1000.00' } })).regime, 'VOEC')
  assert.equal(refused(resolveEuVatRegime({ ...norway, pluginFx: pair('GBP>EUR') })).code, 'plugin_fx_conflict')
  // decide mode does not read the pair
  assert.equal(resolveEuVatRegime(order({ pluginFx: pair('USD>NOK') })).kind, 'SCHEME')
})

test('unreadable order figures refuse before anything is decided, in both modes and for a non-scheme order too', () => {
  const unreadable = ['goods line 1 (id 7) has an unreadable total']
  for (const mode of ['decide', 'adopt_plugin'] as const) {
    const d = refused(resolveEuVatRegime(order({ mode, pluginVatAccount: '821', unreadable })))
    assert.equal(d.code, 'order_figure_unreadable')
    assert.ok(d.reason.includes('goods line 1'))
  }
  assert.equal(refused(resolveEuVatRegime(order({ shippingCountry: 'US', billingCountry: 'US', rates: [], orderTax: '0', unreadable }))).code, 'order_figure_unreadable')
})

test('an unreadable EU VAT record refuses a scheme order; an absent one does not; it is not looked at on an order with no scheme VAT', () => {
  assert.equal(refused(resolveEuVatRegime(order({ vatRecord: { state: 'unreadable', detail: 'total is missing or not a number' } }))).code, 'vat_record_unreadable')
  assert.equal(refused(resolveEuVatRegime(adopt({ vatRecord: { state: 'unreadable', detail: 'x' } }))).code, 'vat_record_unreadable')
  assert.equal(resolveEuVatRegime(order({ shippingCountry: 'US', billingCountry: 'US', rates: [], orderTax: '0', vatRecord: { state: 'unreadable', detail: 'x' } })).kind, 'SKIP')
})

test('decide mode ignores the plugin fields except for the account cross-check', () => {
  const d = scheme(resolveEuVatRegime(order({ pluginFx, pluginVatAccount: '232' })))
  assert.equal(d.regime, 'IOSS')
  assert.equal(d.basis.source, 'ims')
  assert.deepEqual(d.basis.pluginFx, recorded)
  assert.ok(warningCodes(d).includes('plugin_account_differs'))
})

// ---- Codex R1 and the plugin's FX record ------------------------------------------------------------------------------------------------------------------------------
const unflagged = (total: string) => ({ total, voucher: 'unknown' as const })

test('decide: an unflagged line that decides DDP over IOSS refuses; one that cannot change the outcome does not', () => {
  const flips = resolveEuVatRegime(order({ goodsLines: [{ total: '100.00', voucher: 'no' }, unflagged('60.00')], overThresholdDutyFee: true }))
  assert.equal(refused(flips).code, 'voucher_status_unknown')
  // all unflagged and over the threshold: they could all be gift cards, so it refuses too
  assert.equal(refused(resolveEuVatRegime(order({ goodsLines: [unflagged('400.00')] }))).code, 'voucher_status_unknown')
  // known goods alone already decide DDP: the unflagged extra changes nothing
  assert.equal(scheme(resolveEuVatRegime(order({ goodsLines: [{ total: '400.00', voucher: 'no' }, unflagged('10.00')], overThresholdDutyFee: true }))).regime, 'DDP')
  // under the threshold with the unflagged line counted: removing it can only lower the value, so IOSS stands
  assert.equal(scheme(resolveEuVatRegime(order({ goodsLines: [unflagged('40.00')] }))).regime, 'IOSS')
  // the flag settles it: the same 60 flagged as goods or as a gift card decides without refusal
  assert.equal(scheme(resolveEuVatRegime(order({ goodsLines: [{ total: '100.00', voucher: 'no' }, { total: '60.00', voucher: 'yes' }] }))).regime, 'IOSS')
  // adopt mode does not refuse on it: the plugin decided
  assert.equal(resolveEuVatRegime(adopt({ pluginVatAccount: '232', goodsLines: [{ total: '100.00', voucher: 'no' }, unflagged('60.00')], overThresholdDutyFee: true })).kind, 'SCHEME')
})

test('unexplained tax: money on a rate that is not a scheme rate, or an order tax that is not the scheme total, refuses', () => {
  const other = { wooRateId: 300, tax: '6.00', mapping: plainRate('US', '0.0600') }
  const d = refused(resolveEuVatRegime(order({ rates: [{ wooRateId: 216, tax: '19.00', mapping: schemeRate('DE') }, other], orderTax: '25.00' })))
  assert.equal(d.code, 'tax_not_explained_by_scheme_rates')
  // a UK-territory rate alongside is also unexplained
  assert.equal(refused(resolveEuVatRegime(order({ shippingCountry: 'DE', rates: [{ wooRateId: 216, tax: '19.00', mapping: schemeRate('DE') }, { wooRateId: 112, tax: '2.00', mapping: plainRate('GB') }], orderTax: '21.00' }))).code, 'domestic_rate_abroad')
  // the order total is more than the rates: 19 on the scheme rate against 25 in WooCommerce
  assert.equal(refused(resolveEuVatRegime(order({ orderTax: '25.00' }))).code, 'tax_not_explained_by_scheme_rates')
  // within 0.02 is rounding
  assert.equal(resolveEuVatRegime(order({ orderTax: '19.02' })).kind, 'SCHEME')
  // a rate that moved no money is not unexplained tax
  assert.equal(resolveEuVatRegime(order({ rates: [{ wooRateId: 216, tax: '19.00', mapping: schemeRate('DE') }, { wooRateId: 182, tax: '0.00', mapping: plainRate('XX', '0.0000') }] })).kind, 'SCHEME')
  // a skipped order with unrelated money is untouched: this rule is only for scheme orders
  assert.equal(resolveEuVatRegime(order({ shippingCountry: 'AU', billingCountry: 'AU', rates: [{ wooRateId: 7, tax: '10.00', mapping: plainRate('AU', '0.1000') }], orderTax: '10.00' })).kind, 'SKIP')
})

test('exempt status unknown: a zero-tax EU-27 order is deferred, not stamped as outside the scheme', () => {
  const zeroTax = (vatExempt: 'yes' | 'no' | 'unknown', country = 'DE') => order({ shippingCountry: country, billingCountry: country, vatExempt, rates: [], orderTax: '0' })
  assert.equal(refused(resolveEuVatRegime(zeroTax('unknown'))).code, 'vat_exempt_status_unknown')
  assert.deepEqual(resolveEuVatRegime(zeroTax('no')), { kind: 'SKIP', reason: 'no_scheme_vat', vatExemptB2b: false, warnings: [] })
  assert.equal(resolveEuVatRegime(zeroTax('yes')).kind === 'SKIP' && (resolveEuVatRegime(zeroTax('yes')) as { vatExemptB2b: boolean }).vatExemptB2b, true)
  // not EU-27 (Norway, Monaco) or outside the allowlist: the flag changes nothing there
  for (const country of ['NO', 'MC', 'US', 'GB']) assert.equal(resolveEuVatRegime(zeroTax('unknown', country)).kind, 'SKIP', country)
  // with scheme VAT charged, an unknown flag does not block the decision
  assert.equal(resolveEuVatRegime(order({ vatExempt: 'unknown' })).kind, 'SCHEME')
})

test("adopt: the plugin's FX record - incomplete or conflicting refuses; none at all (an order from before it) is stamped as not recorded", () => {
  assert.equal(refused(resolveEuVatRegime(adopt({ pluginFx: { state: 'incomplete', detail: 'pair missing or unreadable' } }))).code, 'plugin_fx_incomplete')
  assert.equal(refused(resolveEuVatRegime(adopt({ pluginFx, pluginFxConflict: true }))).code, 'plugin_fx_conflict')
  assert.equal(refused(resolveEuVatRegime(adopt({ pluginFxConflict: true }))).code, 'plugin_fx_conflict')
  const historic = scheme(resolveEuVatRegime(adopt({ pluginFx: { state: 'absent' }, pluginVatAccount: '232' })))
  assert.equal(historic.regime, 'DDP')
  assert.deepEqual(historic.basis.pluginFx, notRecorded)
  // a complete record with no conflict stamps and is recorded
  assert.deepEqual(scheme(resolveEuVatRegime(adopt({ pluginFx }))).basis.pluginFx, recorded)
  // the checks only apply once the account is known: no account still says so first
  assert.equal(refused(resolveEuVatRegime(adopt({ pluginVatAccount: null, pluginFx: { state: 'incomplete', detail: 'x' } }))).code, 'plugin_account_missing')
  // decide mode ignores an incomplete or conflicting record
  assert.equal(resolveEuVatRegime(order({ pluginFx: { state: 'incomplete', detail: 'x' }, pluginFxConflict: true })).kind, 'SCHEME')
})

// ---- each half of the tax reconciliation, alone (found by the mutation pass) -------------------------------------------------------------------------------------------
test('tax reconciliation: money on a non-scheme rate refuses even when the order tax equals the scheme total', () => {
  const rates: RateFact[] = [{ wooRateId: 216, tax: '19.00', mapping: schemeRate('DE') }, { wooRateId: 300, tax: '6.00', mapping: plainRate('US', '0.0600') }]
  assert.equal(refused(resolveEuVatRegime(order({ rates, orderTax: '19.00' }))).code, 'tax_not_explained_by_scheme_rates')
  // and the same for a UK-territory rate on its own territory beside a scheme rate (a GB order cannot carry a scheme rate, so use the IM/GB pair on a DE order: domestic_rate_abroad wins)
  const ukRates: RateFact[] = [{ wooRateId: 216, tax: '19.00', mapping: schemeRate('DE') }, { wooRateId: 112, tax: '0.00', mapping: plainRate('GB') }]
  assert.equal(resolveEuVatRegime(order({ rates: ukRates })).kind, 'SCHEME')
})

test('tax reconciliation: an order tax above the scheme total by more than 0.02 refuses on its own; 0.02 is rounding', () => {
  assert.equal(refused(resolveEuVatRegime(order({ orderTax: '19.50' }))).code, 'tax_not_explained_by_scheme_rates')
  assert.equal(refused(resolveEuVatRegime(order({ orderTax: '18.50' }))).code, 'tax_not_explained_by_scheme_rates')
  assert.equal(resolveEuVatRegime(order({ orderTax: '19.02' })).kind, 'SCHEME')
  assert.equal(resolveEuVatRegime(order({ orderTax: '18.98' })).kind, 'SCHEME')
})

test('tax to a covered destination with no scheme rate refuses from 0.01 up, not only for large amounts', () => {
  for (const tax of ['0.01', '1.00', '-1.00']) assert.equal(refused(resolveEuVatRegime(order({ rates: [], orderTax: tax }))).code, 'tax_without_scheme_rate', tax)
  assert.equal(resolveEuVatRegime(order({ rates: [], orderTax: '0.004', vatExempt: 'no' })).kind, 'SKIP')
})

test('the WooCommerce rate ids in the basis are sorted as numbers', () => {
  const d = scheme(resolveEuVatRegime(order({
    shippingCountry: 'PT', billingCountry: 'PT', orderTax: '13.00',
    rates: [{ wooRateId: 100, tax: '3.00', mapping: schemeRate('PT', { imsRateId: 'pt-b' }) }, { wooRateId: 9, tax: '10.00', mapping: schemeRate('PT', { imsRateId: 'pt-a' }) }],
  })))
  assert.deepEqual(d.basis.wooRateIds, [9, 100])
})

// ---- adopt: the plugin's own evidence must be consistent -----------------------------------------------------------------------------------------------------------------
const evidence = (over: Partial<EuVatRegimeInput>, value: string, rate = '1', pair = 'EUR>EUR') => adopt({ pluginFx: { state: 'present', rate, pair, thresholdValue: value }, ...over })

test('adopt evidence: EUR 100 goods, a recorded value of 100.00 and the DDP account is a contradiction', () => {
  const d = refused(resolveEuVatRegime(evidence({ pluginVatAccount: '232' }, '100.00')))
  assert.equal(d.code, 'plugin_evidence_contradicts')
  assert.ok(d.reason.includes('232'))
})

test('adopt evidence: the recorded value selects the account at the minor unit, strictly above the threshold is DDP', () => {
  const rows: Array<[string, string, string, boolean]> = [
    ['150.00', '821', '150.00', true], ['150.00', '232', '150.00', false], ['150.01', '232', '150.01', true], ['150.01', '821', '150.01', false],
    ['150.004', '821', '150.00', true], ['150.005', '232', '150.01', true], ['149.99', '232', '149.99', false],
  ]
  for (const [value, account, goods, ok] of rows) {
    const d = resolveEuVatRegime(evidence({ pluginVatAccount: account, goodsLines: [{ total: goods, voucher: 'no' }], overThresholdDutyFee: account === '232' }, value))
    assert.equal(d.kind, ok ? 'SCHEME' : 'REFUSE', `${value} on ${account}`)
    if (!ok) assert.equal(d.kind === 'REFUSE' && d.code, 'plugin_evidence_contradicts')
  }
  // Norway: NOK 3000.00 is VOEC, 3000.01 is DDP
  const no = (value: string, account: string) => resolveEuVatRegime({ ...nokOrderOf(value), mode: 'adopt_plugin', pluginVatAccount: account, pluginFx: { state: 'present', rate: '1', pair: 'NOK>NOK', thresholdValue: value } })
  assert.equal(no('3000.00', '821').kind, 'SCHEME')
  assert.equal(no('3000.00', '232').kind, 'REFUSE')
  assert.equal(no('3000.01', '232').kind, 'SCHEME')
  assert.equal(no('3000.01', '821').kind, 'REFUSE')
})

test("adopt evidence: the plugin's rate times IMS's goods must give its recorded value within 0.02", () => {
  const gbp = (value: string, rate = '1.15') => resolveEuVatRegime(evidence({ currency: 'GBP', goodsLines: [{ total: '130.00', voucher: 'no' }] }, value, rate, 'GBP>EUR'))
  assert.equal(gbp('149.50').kind, 'SCHEME')
  assert.equal(gbp('149.52').kind, 'SCHEME')
  assert.equal(gbp('149.48').kind, 'SCHEME')
  for (const bad of ['149.53', '149.47', '100.00']) assert.equal(gbp(bad).kind === 'REFUSE' && (gbp(bad) as { code: string }).code, 'plugin_evidence_contradicts', bad)
  // a rate that does not produce the value from these goods
  assert.equal(gbp('149.50', '1.30').kind, 'REFUSE')
})

test('adopt evidence: unflagged lines may be gift cards the plugin left out whole, so the value must be the known goods plus some choice of them', () => {
  const lines = [{ total: '100.00', voucher: 'no' as const }, { total: '40.00', voucher: 'unknown' as const }]
  for (const ok of ['100.00', '100.02', '139.98', '140.00']) assert.equal(resolveEuVatRegime(evidence({ goodsLines: lines }, ok)).kind, 'SCHEME', ok)
  for (const bad of ['99.00', '100.03', '120.00', '139.97', '141.00']) assert.equal(resolveEuVatRegime(evidence({ goodsLines: lines }, bad)).kind, 'REFUSE', bad)
  assert.match(refused(resolveEuVatRegime(evidence({ goodsLines: lines }, '120.00'))).reason, /no choice of which unflagged lines are gift cards gives a value of the 120\.00 it recorded/)
  // two unflagged lines: each alone and both, never a part of one
  const two = [...lines, unflagged('7.50')]
  for (const ok of ['100.00', '107.50', '140.00', '147.50']) assert.equal(resolveEuVatRegime(evidence({ goodsLines: two }, ok)).kind, 'SCHEME', ok)
  assert.equal(resolveEuVatRegime(evidence({ goodsLines: two }, '120.00')).kind, 'REFUSE')
  // the sum is converted and rounded once, as the plugin does, not line by line
  const gbp = [{ total: '10.00', voucher: 'no' as const }, unflagged('0.01'), unflagged('0.01'), unflagged('50.00')]
  assert.equal(resolveEuVatRegime(evidence({ currency: 'GBP', goodsLines: gbp }, '11.52', '1.15', 'GBP>EUR')).kind, 'SCHEME')
  assert.equal(resolveEuVatRegime(evidence({ currency: 'GBP', goodsLines: gbp }, '40.00', '1.15', 'GBP>EUR')).kind, 'REFUSE')
  // past the cap on distinct sums (13 lines of doubling value: 8192) only the range is checked
  const many = (n: number) => [{ total: '1.00', voucher: 'no' as const }, ...Array.from({ length: n }, (_, i) => unflagged(String(2 ** i)))]
  const between = (n: number) => resolveEuVatRegime(evidence({ goodsLines: many(n), pluginVatAccount: '232', overThresholdDutyFee: true }, '200.50')).kind
  assert.equal(between(12), 'REFUSE')
  assert.equal(between(13), 'SCHEME')
  // many equal lines make few distinct sums, so they are still checked exactly
  const equal = [{ total: '1.00', voucher: 'no' as const }, ...Array.from({ length: 500 }, () => unflagged('10.00'))]
  assert.equal(resolveEuVatRegime(evidence({ goodsLines: equal, pluginVatAccount: '232', overThresholdDutyFee: true }, '205.00')).kind, 'REFUSE')
  assert.equal(resolveEuVatRegime(evidence({ goodsLines: equal, pluginVatAccount: '232', overThresholdDutyFee: true }, '201.00')).kind, 'SCHEME')
  // a flagged gift card is simply not goods
  assert.equal(resolveEuVatRegime(evidence({ goodsLines: [{ total: '100.00', voucher: 'no' }, { total: '60.00', voucher: 'yes' }] }, '100.00')).kind, 'SCHEME')
  assert.equal(resolveEuVatRegime(evidence({ goodsLines: [{ total: '100.00', voucher: 'no' }, { total: '60.00', voucher: 'yes' }] }, '160.00')).kind, 'REFUSE')
})

test('adopt evidence: an order with no conversion record is exempt (before the plugin wrote one); decide mode never reads it', () => {
  assert.equal(resolveEuVatRegime(adopt({ pluginVatAccount: '232', pluginFx: { state: 'absent' } })).kind, 'SCHEME')
  assert.equal(resolveEuVatRegime(order({ pluginFx: { state: 'present', rate: '1', pair: 'EUR>EUR', thresholdValue: '900.00' } })).kind, 'SCHEME')
})

test('gift-card cut-in: required refuses ANY unflagged line in either mode and for any destination; flagged lines, off and absent keep today\'s behaviour', () => {
  const lines = [{ total: '100.00', voucher: 'no' as const }, { total: '3.00', voucher: 'unknown' as const }]
  for (const mode of ['decide', 'adopt_plugin'] as const) {
    assert.equal(refused(resolveEuVatRegime(order({ mode, giftCardFlag: 'required', goodsLines: lines }))).code, 'gift_card_flag_missing', mode)
  }
  // a non-scheme (UK) order is refused too: the rule is on the order's lines, not on the regime
  const uk = order({ giftCardFlag: 'required', shippingCountry: 'GB', billingCountry: 'GB', rates: [], orderTax: '0.00', goodsLines: lines })
  assert.equal(refused(resolveEuVatRegime(uk)).code, 'gift_card_flag_missing')
  // every line flagged (yes or no): resolves
  assert.equal(resolveEuVatRegime(order({ giftCardFlag: 'required', goodsLines: [{ total: '100.00', voucher: 'no', voucherStrict: 'no' }, { total: '3.00', voucher: 'yes', voucherStrict: 'yes' }] })).kind, 'SCHEME')
  // the strict reading decides: a lenient 'no' whose strict reading is unknown (an empty flag) refuses, and an absent strict reading fails closed
  assert.equal(refused(resolveEuVatRegime(order({ giftCardFlag: 'required', goodsLines: [{ total: '100.00', voucher: 'no', voucherStrict: 'unknown' }] }))).code, 'gift_card_flag_missing')
  assert.equal(refused(resolveEuVatRegime(order({ giftCardFlag: 'required', goodsLines: [{ total: '100.00', voucher: 'no' }] }))).code, 'gift_card_flag_missing')
  // off / absent: a small unflagged line that cannot change the regime still resolves, as before
  assert.equal(resolveEuVatRegime(order({ giftCardFlag: 'off', goodsLines: lines })).kind, 'SCHEME')
  assert.equal(resolveEuVatRegime(order({ goodsLines: lines })).kind, 'SCHEME')
})

// ---- Norway: the limit is per item, the EU's is per consignment -------------------------------------------------------------------------------------------------------------
type Line = EuVatRegimeInput['goodsLines'][number]
const line = (total: string, quantity: string | undefined = '1', voucher: Line['voucher'] = 'no'): Line => ({ total, voucher, ...(quantity === undefined ? {} : { quantity }) })
const noOf = (lines: Line[], over: Partial<EuVatRegimeInput> = {}) => nokOrderOf('0', { goodsLines: lines, ...over })

const norwayRows: Array<[string, Line[], 'VOEC' | 'DDP']> = [
  ['2 x 2000 on one line', [line('4000.00', '2')], 'VOEC'],
  ['two lines of 2000', [line('2000.00'), line('2000.00')], 'VOEC'],
  ['1 x 3500 and 1 x 10', [line('3500.00'), line('10.00')], 'DDP'],
  ['exactly 3000', [line('3000.00')], 'VOEC'],
  ['3 x exactly 3000', [line('9000.00', '3')], 'VOEC'],
  ['3000.004 is 3000.00 at the minor unit', [line('3000.004')], 'VOEC'],
  ['3000.01', [line('3000.01')], 'DDP'],
  ['a discount brings 3200 to 2900', [line('2900.00')], 'VOEC'],
  ['a gift card of 5000 beside an item of 100', [line('5000.00', '1', 'yes'), line('100.00')], 'VOEC'],
  ['free lines, whatever their quantity, and a negative line', [line('0.00', '0'), line('0.00', undefined), line('-4000.00', '1'), line('100.00')], 'VOEC'],
  ['no goods lines at all', [], 'VOEC'],
]
for (const [name, lines, regime] of norwayRows) {
  test(`Norway per item (decide): ${name}`, () => {
    assert.equal(scheme(resolveEuVatRegime(noOf(lines))).regime, regime)
  })
}

test('Norway per item: a priced line with no positive quantity refuses in decide mode, and the EU never needs one', () => {
  for (const quantity of [undefined, '0', '-1', 'two']) {
    const d = refused(resolveEuVatRegime(noOf([{ total: '10.00', voucher: 'no', quantity }])))
    assert.equal(d.code, 'order_figure_unreadable', String(quantity))
    assert.equal(scheme(resolveEuVatRegime(order({ goodsLines: [{ total: '10.00', voucher: 'no', quantity }] }))).regime, 'IOSS')
  }
})

test('Norway per item: the basis, the warning band and an unflagged line are judged on the dearest unit price', () => {
  const d = scheme(resolveEuVatRegime(noOf([line('2900.00'), line('2900.00')])))
  assert.equal(d.basis.thresholdBasis, 'item')
  assert.equal(d.basis.intrinsicValue, '5800')
  assert.equal(d.basis.convertedValue, '2900.00')
  assert.deepEqual(d.warnings.map((w) => w.code), ['threshold_band'])
  assert.match(d.warnings[0]!.message, /dearest item value 2900\.00/)
  assert.deepEqual(scheme(resolveEuVatRegime(noOf([line('2000.00', '1'), line('2000.00', '1')]))).warnings, [])
  // an unflagged line that cannot be the dearest over the limit does not matter; one that decides refuses
  assert.equal(scheme(resolveEuVatRegime(noOf([line('2000.00'), line('2000.00', '1', 'unknown')]))).regime, 'VOEC')
  assert.equal(refused(resolveEuVatRegime(noOf([line('100.00'), line('3500.00', '1', 'unknown')]))).code, 'voucher_status_unknown')
})

const adoptNo = (lines: Line[], account: string, value: string, basis: EuVatRegimeInput['pluginThresholdBasis'], over: Partial<EuVatRegimeInput> = {}) =>
  resolveEuVatRegime(noOf(lines, { mode: 'adopt_plugin', pluginVatAccount: account, pluginThresholdBasis: basis, pluginFx: { state: 'present', rate: '1', pair: 'NOK>NOK', thresholdValue: value }, ...over }))

test('adopt, older record (no basis key): checked against the order sum as before', () => {
  const two = [line('4000.00', '2')]
  const d = scheme(adoptNo(two, '232', '4000.00', 'absent'))
  assert.equal(d.regime, 'DDP')
  assert.deepEqual(d.warnings.map((w) => w.code), ['adopted_regime_differs'])
  assert.equal(refused(adoptNo(two, '821', '2000.00', 'absent')).code, 'plugin_evidence_contradicts')
  assert.equal(refused(adoptNo(two, '821', '4000.00', 'absent')).code, 'plugin_evidence_contradicts')
  // it needs no quantity
  assert.equal(scheme(adoptNo([{ total: '4000.00', voucher: 'no' }], '232', '4000.00', 'absent')).basis.thresholdBasis, 'order')
})

test('adopt, per-item record: the recorded value is the dearest unit price and selects the account', () => {
  const two = [line('4000.00', '2')]
  const d = scheme(adoptNo(two, '821', '2000.00', 'item'))
  assert.equal(d.regime, 'VOEC')
  assert.equal(d.basis.thresholdBasis, 'item')
  assert.deepEqual(d.warnings, [])
  assert.equal(scheme(adoptNo([line('3500.00'), line('10.00')], '232', '3500.00', 'item')).regime, 'DDP')
  assert.equal(scheme(adoptNo(two, '821', '2000.02', 'item')).regime, 'VOEC')
  for (const [account, value] of [['821', '2000.03'], ['232', '4000.00'], ['232', '2000.00'], ['821', '4000.00']] as const) {
    assert.equal(refused(adoptNo(two, account, value, 'item')).code, 'plugin_evidence_contradicts', `${value} on ${account}`)
  }
  assert.equal(refused(adoptNo([{ total: '10.00', voucher: 'no' }], '821', '10.00', 'item')).code, 'plugin_evidence_contradicts')
  assert.equal(scheme(adoptNo([line('0.00', '1')], '821', '0.00', 'item')).regime, 'VOEC')
  // a foreign currency: unit price times the plugin's rate
  const gbp = { currency: 'GBP', thresholdFx: { state: 'unavailable' as const, reason: 'no rate' }, pluginFx: { state: 'present' as const, rate: '13.4', pair: 'GBP>NOK', thresholdValue: '1340.00' } }
  assert.equal(scheme(adoptNo([line('300.00', '3')], '821', '1340.00', 'item', gbp)).regime, 'VOEC')
  // an unflagged line may be a gift card the plugin left out
  const lines = [line('100.00'), line('5000.00', '1', 'unknown'), line('200.00', '1', 'unknown')]
  for (const ok of ['100.00', '200.00']) assert.equal(adoptNo(lines, '821', ok, 'item').kind, 'SCHEME', ok)
  assert.equal(adoptNo(lines, '232', '5000.00', 'item').kind, 'SCHEME')
  assert.equal(adoptNo(lines, '821', '300.00', 'item').kind, 'REFUSE')
  assert.equal(refused(adoptNo(two, '821', '2000.00', 'item', { pluginFx: { state: 'absent' } })).code, 'plugin_fx_incomplete')
})

test('adopt: an unknown basis refuses, and so does a per-item basis on an EU order', () => {
  assert.equal(refused(adoptNo([line('100.00')], '821', '100.00', 'unknown')).code, 'plugin_threshold_basis_unknown')
  assert.equal(refused(resolveEuVatRegime(order({ mode: 'adopt_plugin', pluginVatAccount: '821', pluginThresholdBasis: 'item' }))).code, 'plugin_threshold_basis_unknown')
  // decide mode does not adopt the record, so its basis does not matter
  assert.equal(resolveEuVatRegime(noOf([line('100.00')], { pluginThresholdBasis: 'unknown' })).kind, 'SCHEME')
})

test('assessImportThreshold: the shared rule', () => {
  const lines = [{ total: '4000.00', quantity: '2' }]
  assert.deepEqual(assessImportThreshold('NO', lines, '1'), { ok: true, basis: 'item', thresholdCurrency: 'NOK', threshold: '3000', converted: '2000.00', over: false })
  assert.deepEqual(assessImportThreshold('DE', [{ total: '100.00' }, { total: '50.01' }], '1'), { ok: true, basis: 'order', thresholdCurrency: 'EUR', threshold: '150', converted: '150.01', over: true })
  assert.equal(assessImportThreshold('NO', [{ total: '1.00' }], '1').ok, false)
})
