import assert from 'node:assert/strict'
import test from 'node:test'

import { computeSchemePostingDrift, MAPPING_ISSUES_ID, type SchemeDriftMapping, type SchemeDriftRate } from '@/lib/connectors/xero/scheme-posting-drift'
import { buildDriftSnapshot, sweepTaxRateDrift } from '@/lib/connectors/xero/tax-rate-drift-sweeper'
import { loadEuVatSeed } from '@/lib/tax/eu-vat-seed'
import { STORE, xeroType } from '../tax/eu-vat-fixtures'

const seed = loadEuVatSeed()
const declared = seed.rates.filter((r) => [220, 239, 112].includes(r.wooId))
const mapping = (wooId: number, over: Partial<SchemeDriftMapping> = {}): SchemeDriftMapping => {
  const r = seed.rates.find((x) => x.wooId === wooId)!
  return { externalTaxRateId: String(wooId), taxRateId: `r${wooId}`, storeIdentity: STORE, externalCountry: r.country, externalRatePct: r.ratePercent, externalClass: r.wooClass, ...over }
}
const rate = (wooId: number, over: Partial<SchemeDriftRate> = {}): SchemeDriftRate => {
  const r = seed.rates.find((x) => x.wooId === wooId)!
  return { taxRateId: `r${wooId}`, name: r.imsName, rate: (Number(r.ratePercent) / 100).toFixed(4), countryCode: r.imsCountry, taxCategory: r.taxCategory, active: true, usedFor: 'SALES', reverseCharge: false, accountingTaxType: r.accountingTaxType ?? `C${wooId}`, reportingCategory: r.reportingCategory, schemePostingTaxType: r.schemePostingTaxType, ...over }
}
const CHARGED = [xeroType('C220', 'DE VAT', '19.0000'), xeroType('TAX124', 'NO VAT', '25.0000'), xeroType('OUTPUT2', 'GB VAT (Income)', '20.0000')]
const XERO = [xeroType('TAX131', 'DE IOSS VAT', '0.0000'), xeroType('TAX122', 'NO VOEC VAT', '0.0000'), xeroType('TAX999', 'XX IOSS VAT', '0.0000'), ...CHARGED]
const run = (rates: SchemeDriftRate[], xero = XERO, over: { storeIdentity?: string | null; mappings?: SchemeDriftMapping[] } = {}): string[] => computeSchemePostingDrift({
  declared, mappings: over.mappings ?? [mapping(220), mapping(239), mapping(112)], rates, storeIdentity: over.storeIdentity === undefined ? STORE : over.storeIdentity, xero,
}).flatMap((d) => d.lines)
const good = (): SchemeDriftRate[] => [rate(220), rate(239), rate(112)]

test('rates as declared, with their types ACTIVE at 0% and named as declared, are not drift', () => {
  assert.deepEqual(run(good()), [])
})

test('a CLEARED scheme type is drift, which the old check on carriers of a type could not see', () => {
  const lines = run([rate(220, { schemePostingTaxType: null }), rate(239), rate(112)])
  assert.match(lines[0]!, /Scheme posting type is not set, declared TAX131 for Woo rate 220/)
})

test('a type swapped for another VALID zero-rated type is drift', () => {
  const lines = run([rate(220, { schemePostingTaxType: 'TAX999' }), rate(239), rate(112)])
  assert.match(lines[0]!, /Scheme posting type is TAX999, declared TAX131/)
})

test('IOSS turned into VOEC (or the reverse, or cleared) is drift; a marker on a rate that is not a scheme rate is drift', () => {
  assert.match(run([rate(220, { reportingCategory: 'VOEC' }), rate(239), rate(112)])[0]!, /Reporting category is "VOEC", declared IOSS/)
  assert.match(run([rate(220), rate(239, { reportingCategory: 'IOSS' }), rate(112)])[0]!, /Reporting category is "IOSS", declared VOEC/)
  assert.match(run([rate(220, { reportingCategory: null }), rate(239), rate(112)])[0]!, /declared IOSS/)
  assert.match(run([rate(220), rate(239), rate(112, { reportingCategory: 'IOSS' })])[0]!, /declared neither IOSS nor VOEC/)
  assert.match(run([rate(220), rate(239), rate(112, { schemePostingTaxType: 'TAX131' })])[0]!, /but the declaration has none for Woo rate 112/)
  assert.deepEqual(run([rate(220, { reportingCategory: ' ioss ' }), rate(239), rate(112)]), [], 'case and spaces are not drift')
})

test('the declared type itself drifting in Xero is reported by code: gone, not ACTIVE, not 0, no rate, renamed; and on the charged code', () => {
  const lines = (xero: ReturnType<typeof xeroType>[], rates = good()): string => run(rates, xero).join(' | ')
  assert.match(lines(XERO.filter((x) => x.taxType !== 'TAX131')), /TAX131 is not in the Xero tax-rate list/)
  assert.match(lines([xeroType('TAX131', 'DE IOSS VAT', '0.0000', 'ARCHIVED'), ...XERO.filter((x) => x.taxType !== 'TAX131')]), /ARCHIVED in Xero, not ACTIVE/)
  assert.match(lines([{ ...xeroType('TAX131', 'DE IOSS VAT', '0.0000'), canApply: { assets: false, equity: false, expenses: true, liabilities: false, revenue: false } }, ...XERO.filter((x) => x.taxType !== 'TAX131')]), /cannot be applied to revenue in Xero/)
  assert.match(lines([{ ...xeroType('TAX131', 'DE IOSS VAT', '0.0000'), canApply: { assets: null, equity: null, expenses: null, liabilities: null, revenue: null } }, ...XERO.filter((x) => x.taxType !== 'TAX131')]), /cannot be applied to revenue in Xero/)
  assert.match(lines([xeroType('TAX131', 'DE IOSS VAT', '19.0000'), ...XERO.filter((x) => x.taxType !== 'TAX131')]), /19% in Xero, not 0%/)
  assert.match(lines([{ ...xeroType('TAX131', 'DE IOSS VAT', '0.0000'), effectiveRate: null, displayTaxRate: null }, ...XERO.filter((x) => x.taxType !== 'TAX131')]), /states no rate/)
  assert.match(lines([xeroType('TAX131', 'DE IOSS  VAT', '0.0000'), ...XERO.filter((x) => x.taxType !== 'TAX131')]), /named "DE IOSS  VAT" in Xero, declared "DE IOSS VAT"/)
  assert.match(lines(XERO, [rate(220, { accountingTaxType: 'TAX131' }), rate(239), rate(112)]), /post on the charged rate/)
})

test('a type carried by a rate no declared mapping names is drift', () => {
  const stray = { taxRateId: 'stray', name: 'Stray', rate: '0.1900', countryCode: 'DE', taxCategory: 'STANDARD', active: true, usedFor: 'SALES', reverseCharge: false, accountingTaxType: null, reportingCategory: 'IOSS', schemePostingTaxType: 'TAX131' }
  assert.match(run([...good(), stray]).join(' | '), /no declared WooCommerce mapping names it/)
})

test('a declared mapping that is missing, never adopted, made against another store, recording another store rate, or naming a missing or inactive rate is DRIFT, in one item', () => {
  const issues = (mappings: SchemeDriftMapping[], rates = good(), store: string | null = STORE): string[] => computeSchemePostingDrift({ declared, mappings, rates, storeIdentity: store, xero: XERO }).filter((d) => d.taxRateId === MAPPING_ISSUES_ID).flatMap((d) => d.lines)
  assert.deepEqual(issues([mapping(220), mapping(239), mapping(112)]), [])
  assert.match(issues([mapping(239), mapping(112)])[0]!, /Declared Woo rate 220 has no storefront mapping/)
  assert.match(issues([mapping(220, { storeIdentity: null }), mapping(239), mapping(112)])[0]!, /never adopted/)
  assert.match(issues([mapping(220, { storeIdentity: 'https://other.example' }), mapping(239), mapping(112)])[0]!, /another store/)
  assert.match(issues([mapping(220, { externalRatePct: '21.0000' }), mapping(239), mapping(112)])[0]!, /another country, percentage or class/)
  assert.match(issues([mapping(220, { externalCountry: 'AT' }), mapping(239), mapping(112)])[0]!, /another country, percentage or class/)
  assert.match(issues([mapping(220, { externalClass: 'zero-rate' }), mapping(239), mapping(112)])[0]!, /another country, percentage or class/)
  assert.match(issues([mapping(220, { taxRateId: 'gone' }), mapping(239), mapping(112)])[0]!, /names a tax rate that does not exist/)
  assert.match(issues([mapping(220), mapping(239), mapping(112)], [rate(220, { active: false }), rate(239), rate(112)])[0]!, /inactive tax rate/)
  assert.match(issues([mapping(220), mapping(239), mapping(112)], [rate(220, { usedFor: 'PURCHASE' }), rate(239), rate(112)])[0]!, /not used for sales \(PURCHASE\)/)
  assert.match(issues([mapping(220), mapping(239), mapping(112)], [rate(220, { reverseCharge: true }), rate(239), rate(112)])[0]!, /reverse-charge tax rate/)
  assert.deepEqual(issues([mapping(220), mapping(239), mapping(112)], [rate(220, { usedFor: 'BOTH' }), rate(239), rate(112)]), [], 'BOTH is a sales rate')
  assert.match(issues([mapping(220), mapping(239), mapping(112)], good(), null)[0]!, /No usable WooCommerce store/)
  const item = computeSchemePostingDrift({ declared, mappings: [mapping(220, { storeIdentity: null })], rates: good(), storeIdentity: STORE, xero: XERO }).find((d) => d.taxRateId === MAPPING_ISSUES_ID)
  assert.equal(item?.name, 'EU VAT declaration: storefront mappings')
})

test('only a rate named by a mapping that PASSED the identity checks counts as declared: a rate behind a foreign or mismatched mapping that carries a type is also a stray', () => {
  for (const bad of [{ storeIdentity: 'https://other.example' }, { storeIdentity: null }, { externalRatePct: '21.0000' }]) {
    const lines = computeSchemePostingDrift({ declared, mappings: [mapping(220, bad), mapping(239), mapping(112)], rates: good(), storeIdentity: STORE, xero: XERO }).flatMap((d) => d.lines).join(' | ')
    assert.match(lines, /Carries scheme posting type TAX131 but no declared WooCommerce mapping names it/, JSON.stringify(bad))
  }
  assert.deepEqual(run(broken(), XERO, { storeIdentity: null }).filter((l) => /no declared WooCommerce mapping/.test(l)), [], 'with no store identifiable nothing is called a stray')
})

function broken(): SchemeDriftRate[] { return [rate(220, { schemePostingTaxType: null }), rate(239), rate(112)] }

test('the sweep reports it even for a rate with no components, records it, and the snapshot holds one entry per rate with the lines of both checks', async () => {
  const items = () => Promise.resolve(computeSchemePostingDrift({ declared, mappings: [mapping(220), mapping(239), mapping(112)], rates: broken(), storeIdentity: STORE, xero: XERO }))
  const recorded: string[] = []
  const result = await sweepTaxRateDrift({
    loadImsProfiles: async () => [],
    fetchXeroTaxRates: async () => { throw new Error('no Xero call for an empty profile list') },
    checkSchemePosting: items,
    recordDrift: async (item) => { recorded.push(item.taxRateId) },
  })
  assert.equal(result.drifted, 1)
  assert.deepEqual(recorded, ['r220'])
  assert.equal(buildDriftSnapshot(result).length, 1)

  const both = await sweepTaxRateDrift({
    loadImsProfiles: async () => [{ taxRateId: 'r220', profile: { name: 'DE VAT', components: [{ name: 'VAT', rate: 0.19, compoundOnPrevious: false }] } }],
    fetchXeroTaxRates: async () => [{ Name: 'DE VAT', TaxComponents: [{ Name: 'VAT', Rate: 20, IsCompound: false }] }] as never,
    checkSchemePosting: items,
    recordDrift: async () => undefined,
  })
  const snapshot = buildDriftSnapshot(both)
  assert.equal(snapshot.length, 1, 'one entry per rate')
  assert.equal(snapshot[0]!.lines.length, 2)
  assert.match(snapshot[0]!.lines.join(' | '), /Scheme posting type is not set.*\|.*component rate: IMS 19%, Xero 20%/)
})

test('without the scheme check the sweep is what it was', async () => {
  const result = await sweepTaxRateDrift({ loadImsProfiles: async () => [], fetchXeroTaxRates: async () => [], recordDrift: async () => undefined })
  assert.deepEqual(result, { checked: 0, drifted: 0, items: [] })
})

test('an instance the declaration has not touched (no declared rate mapped, no scheme posting type anywhere) has nothing to drift from', () => {
  const untouched = [{ taxRateId: 'x', name: 'X', rate: '0.2000', countryCode: 'GB', taxCategory: 'STANDARD', active: true, usedFor: 'SALES', reverseCharge: false, accountingTaxType: 'OUTPUT2', reportingCategory: null, schemePostingTaxType: null }]
  assert.deepEqual(computeSchemePostingDrift({ declared, mappings: [], rates: untouched, storeIdentity: null, xero: XERO }), [])
  assert.deepEqual(computeSchemePostingDrift({ declared, mappings: [], rates: untouched, storeIdentity: STORE, xero: XERO }), [])
  assert.notDeepEqual(computeSchemePostingDrift({ declared, mappings: [mapping(220)], rates: untouched, storeIdentity: STORE, xero: XERO }), [], 'one declared mapping engages it')
  assert.notDeepEqual(computeSchemePostingDrift({ declared, mappings: [], rates: [{ ...untouched[0]!, schemePostingTaxType: 'TAX131' }], storeIdentity: STORE, xero: XERO }), [], 'one scheme posting type engages it')
})

test('an undeclared WooCommerce rate mapped to a declared rate, or a declared one mapped to a rate of another Xero rate, is reported as a sharer', () => {
  const stray: SchemeDriftMapping = { externalTaxRateId: '88888', taxRateId: 'r220', storeIdentity: STORE, externalCountry: 'DE', externalRatePct: '19.0000', externalClass: 'standard' }
  const lines = computeSchemePostingDrift({ declared, mappings: [mapping(220), mapping(239), mapping(112), stray], rates: good(), storeIdentity: STORE, xero: XERO }).flatMap((d) => d.lines)
  assert.match(lines.join(' | '), /Woo rate 88888 is mapped to this rate but the declaration does not declare it/)
  const other = computeSchemePostingDrift({ declared, mappings: [mapping(220), mapping(239), mapping(112, { taxRateId: 'r220' })], rates: good(), storeIdentity: STORE, xero: XERO }).flatMap((d) => d.lines)
  assert.match(other.join(' | '), /Woo rate 112 is mapped to this rate but the declaration declares it as another Xero rate/)
  assert.deepEqual(run(good()), [], 'control: the declared mappings alone are clean')
})

test('the CHARGED code of each declared rate is judged against its declared Xero type: code, existence, status, name, percentage and revenue use (no components needed)', () => {
  const lines = (xero: ReturnType<typeof xeroType>[], rates = good()): string => run(rates, xero).join(' | ')
  const without = (code: string) => XERO.filter((x) => x.taxType !== code)
  assert.deepEqual(run(good()), [], 'control')
  assert.match(lines(XERO, [rate(220, { accountingTaxType: 'OTHER' }), rate(239), rate(112)]), /Charged tax type is OTHER, declared C220 for Woo rate 220/, 'declared by name, resolved from the list')
  assert.match(lines(XERO, [rate(220), rate(239, { accountingTaxType: 'TAX001' }), rate(112)]), /Charged tax type is TAX001, declared TAX124 for Woo rate 239/, 'a declared code')
  assert.match(lines(XERO, [rate(220), rate(239, { accountingTaxType: null }), rate(112)]), /Charged tax type is not set, declared TAX124/)
  assert.match(lines(without('TAX124')), /Charged tax type TAX124 is not in the Xero tax-rate list/)
  assert.match(lines([...without('TAX124'), xeroType('TAX124', 'NO VAT', '25.0000', 'ARCHIVED')]), /Charged tax type TAX124 is ARCHIVED in Xero, not ACTIVE/)
  assert.match(lines([...without('TAX124'), xeroType('TAX124', 'No VAT', '25.0000')]), /Charged tax type TAX124 is named "No VAT" in Xero, declared "NO VAT"/)
  assert.match(lines([...without('TAX124'), xeroType('TAX124', 'NO VAT', '20.0000')]), /Charged tax type TAX124 is 20% in Xero, declared 25%/)
  assert.match(lines([...without('TAX124'), { ...xeroType('TAX124', 'NO VAT', '25.0000'), effectiveRate: null, displayTaxRate: null }]), /is unstated in Xero, declared 25%/)
  assert.match(lines([...without('TAX124'), { ...xeroType('TAX124', 'NO VAT', '25.0000'), canApply: { assets: false, equity: false, expenses: true, liabilities: false, revenue: false } }]), /Charged tax type TAX124 cannot be applied to revenue in Xero/)
  assert.match(lines([...XERO, xeroType('C220B', 'DE VAT', '19.0000')]), /No single ACTIVE Xero type is named "DE VAT" \(2 found\)/)
  assert.match(lines(without('C220')), /No single ACTIVE Xero type is named "DE VAT" \(0 found\)/)
})

test('the rate\'s own identity is judged against the declaration: name, country, tax category and the percentage tax is computed at (components or the column), with or without components', () => {
  const comp = (rateId: string, rate: string, over: Partial<{ active: boolean; compoundOnPrevious: boolean; sortOrder: number }> = {}) => ({ taxRateId: rateId, rate, compoundOnPrevious: false, active: true, sortOrder: 0, ...over })
  const lines = (rates: SchemeDriftRate[], componentRates: ReturnType<typeof comp>[] = []): string => computeSchemePostingDrift({ declared, mappings: [mapping(220), mapping(239), mapping(112)], rates, storeIdentity: STORE, xero: XERO, componentRates }).flatMap((d) => d.lines).join(' | ')
  assert.equal(lines(good()), '', 'control')
  assert.match(lines([rate(220, { name: 'Germany VAT' }), rate(239), rate(112)]), /Named "Germany VAT", declared "DE VAT" for Woo rate 220/)
  assert.equal(lines([rate(220, { name: '  de   vat ' }), rate(239), rate(112)]), '', 'case and whitespace are not drift')
  assert.match(lines([rate(220, { countryCode: 'AT' }), rate(239), rate(112)]), /Country is "AT", declared DE/)
  assert.match(lines([rate(220), rate(239), rate(112, { taxCategory: 'ZERO' })]), /Tax category is ZERO, declared STANDARD for Woo rate 112/)
  assert.match(lines([rate(220, { rate: '0.2100' }), rate(239), rate(112)]), /Tax is computed at 21%, declared 19% for Woo rate 220/, 'the column alone, no components')
  assert.match(lines(good(), [comp('r220', '0.2100')]), /Tax is computed at 21%, declared 19%/, 'an active component that differs from the column')
  assert.equal(lines(good(), [comp('r220', '0.2100', { active: false })]), '', 'an inactive component is ignored')
  assert.equal(lines(good(), [comp('r220', '0.1900')]), '')
})

test('an applied declaration is still checked when every declared mapping and every posting type is gone; a never-applied installation stays quiet', () => {
  const stripped = good().map((r) => ({ ...r, schemePostingTaxType: null }))
  const run = (declarationApplied: boolean) => computeSchemePostingDrift({ declared, mappings: [], rates: stripped, storeIdentity: STORE, xero: XERO, declarationApplied })
  assert.deepEqual(run(false), [])
  const items = run(true)
  assert.deepEqual(items.map((i) => i.taxRateId), [MAPPING_ISSUES_ID])
  assert.equal(items[0]!.lines.length, declared.length)
})
