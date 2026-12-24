import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { pickTaxRate, type TaxRateCandidate } from '@/lib/tax/pick-tax-rate'
import * as resolver from '@/lib/tax/resolve-rate'
import { salesDestinationCountryText } from '@/lib/tax/export-shipping-zero-rate'

/**
 * WHICH VAT RATE A SALES LINE GETS WHEN SEVERAL MATCH - never the order the rows were read in. For a COUNTRY the highest effective rate: the extra rates are regional reductions and the picker only
 * knows the country, so the highest is the mainland one. Among the country-less GENERAL rates the lowest: they catch exports. Equal rates: not reverse-charge first, then one with an accounting
 * type, then name, then id.
 */

type Extra = Partial<TaxRateCandidate>
function rate(id: string, name: string, value: number, country: string | null, extra: Extra = {}): TaxRateCandidate {
  return { id, name, rate: value, accountingTaxType: `T-${id}`, countryCode: country, taxCategory: 'STANDARD', usedFor: 'SALES', isCompound: false, reverseCharge: false, reportingCategory: null, components: [], ...extra }
}
const component = (name: string, value: number, compound = false) => ({ name, rate: value, compoundOnPrevious: compound, accountingTaxType: null, sortOrder: 0 })

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items]
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]))
}
const NO_DEFAULT = { id: null, name: null, rate: 0, accountingTaxType: null }
function pickInEveryOrder(rates: TaxRateCandidate[], destination: string | null, extra: { usedFor?: 'SALES' | 'PURCHASE'; category?: TaxRateCandidate['taxCategory'] } = {}) {
  const results = permutations(rates).map((list) => pickTaxRate({ productCategory: extra.category ?? 'STANDARD', destinationCountry: destination, usedFor: extra.usedFor ?? 'SALES', rates: list, orderDefault: NO_DEFAULT }))
  for (const result of results) assert.deepEqual(result, results[0])
  return results[0]!
}

test('PT 23% and Azores 22%: the mainland rate in every list order, and the other one is named', () => {
  const picked = pickInEveryOrder([rate('az', 'PT-20 VAT', 0.22, 'PT'), rate('pt', 'PT VAT', 0.23, 'PT')], 'pt')
  assert.equal(picked.taxRateId, 'pt')
  assert.equal(picked.matched, 'exact')
  assert.equal(picked.warning, 'Several sales VAT rates match PT: PT VAT 23% is used (also PT-20 VAT 22%).')
})

test('ES 21% and Canaries 0%: 21% in every order', () => {
  const picked = pickInEveryOrder([rate('cn', 'ES Canary VAT', 0, 'ES'), rate('es', 'ES VAT', 0.21, 'ES')], 'es')
  assert.equal(picked.taxRateId, 'es')
  assert.match(picked.warning!, /ES VAT 21% is used \(also ES Canary VAT 0%\)/)
})

test('the EFFECTIVE rate decides, components included, not the stored rate column', () => {
  const low = rate('flat', 'A flat', 0.1, 'PT')
  const stacked = rate('stack', 'Z stacked', 0.01, 'PT', { components: [component('one', 0.06), component('two', 0.06)] })
  const picked = pickInEveryOrder([low, stacked], 'pt')
  assert.equal(picked.taxRateId, 'stack')
  assert.equal(picked.taxRateValue, 0.12)
})

test('the same rate with different tax types: by name, then id, with a warning', () => {
  const picked = pickInEveryOrder([rate('b', 'B VAT', 0.21, 'ES'), rate('a', 'A VAT', 0.21, 'ES')], 'es')
  assert.equal(picked.taxRateId, 'a')
  assert.match(picked.warning!, /also B VAT 21%/)
  const sameName = pickInEveryOrder([rate('2', 'ES VAT', 0.21, 'ES'), rate('1', 'ES VAT', 0.21, 'ES')], 'es')
  assert.equal(sameName.taxRateId, '1')
})

test('exact duplicates (same effective rate and tax type) are still deterministic and give no warning', () => {
  const picked = pickInEveryOrder([rate('b', 'PT VAT copy', 0.23, 'PT', { accountingTaxType: 'T' }), rate('a', 'PT VAT', 0.23, 'PT', { accountingTaxType: 'T' })], 'pt')
  assert.equal(picked.taxRateId, 'a')
  assert.equal(picked.warning, null)
})

test('a rate not used for sales is neither picked nor named', () => {
  const picked = pickInEveryOrder([rate('buy', 'PT purchases', 0.99, 'PT', { usedFor: 'PURCHASE' }), rate('pt', 'PT VAT', 0.23, 'PT', { usedFor: 'BOTH' }), rate('az', 'PT-20 VAT', 0.22, 'PT')], 'pt')
  assert.equal(picked.taxRateId, 'pt')
  assert.doesNotMatch(picked.warning!, /purchases/)
})

/** The four rates prisma/seed.ts creates: UK rates stored in upper case with no category (so STANDARD), and two general ones. */
const SEED = [
  rate('uks', 'UK Standard Rate (20%)', 0.2, 'GB', { accountingTaxType: null, usedFor: 'BOTH' }),
  rate('ukr', 'UK Reduced Rate (5%)', 0.05, 'GB', { accountingTaxType: null, usedFor: 'BOTH' }),
  rate('zero', 'Zero Rated (0%)', 0, null, { accountingTaxType: null, usedFor: 'BOTH' }),
  rate('eu', 'EU Standard Rate (20%)', 0.2, null, { accountingTaxType: null, usedFor: 'BOTH' }),
]

test('several general rates: the LOWEST - an export with the seed rates gets 0%, not the EU 20%', () => {
  for (const country of ['us', 'ch']) {
    const picked = pickInEveryOrder(SEED, country)
    assert.equal(picked.taxRateId, 'zero', country)
    assert.equal(picked.taxRateValue, 0)
    assert.equal(picked.matched, 'global')
    assert.equal(picked.warning, null, 'an export writes no warning, however many general rates there are')
  }
})

test('the seed rates for an EU country without a rate: 0%, warned; for the UK: its highest rate', () => {
  const de = pickInEveryOrder(SEED, 'de')
  assert.equal(de.taxRateId, 'zero')
  assert.equal(de.warning, 'No sales VAT rate for DE; the general rate Zero Rated (0%) 0% is used. Several general sales VAT rates match DE: Zero Rated (0%) 0% is used (also EU Standard Rate (20%) 20%).')
  assert.equal(pickInEveryOrder(SEED, 'gb').taxRateId, 'uks')
})

test('no destination at all: the lowest general rate, and the tie is still named', () => {
  const picked = pickInEveryOrder(SEED, null)
  assert.equal(picked.taxRateId, 'zero')
  assert.equal(picked.warning, 'Several general sales VAT rates match unknown country: Zero Rated (0%) 0% is used (also EU Standard Rate (20%) 20%).')
})

test('general 0% rates: ZERORATEDOUTPUT first', () => {
  const rates = [rate('n', 'A none', 0, null, { accountingTaxType: 'NONE' }), rate('z', 'Zero Rated', 0, null, { accountingTaxType: 'ZERORATEDOUTPUT' })]
  assert.equal(pickInEveryOrder(rates, 'us').taxRateId, 'z')
  // Not for a country rate, and not above 0%: the ordinary rules then.
  assert.equal(pickInEveryOrder(rates.map((r) => ({ ...r, countryCode: 'PT' })), 'pt').taxRateId, 'n')
  assert.equal(pickInEveryOrder(rates.map((r) => ({ ...r, rate: 0.1 })), 'us').taxRateId, 'n')
})

test('equal rates, both steps: not reverse-charge, then with an accounting type, then name, then id', () => {
  for (const country of ['ES', null]) {
    const to = country?.toLowerCase() ?? 'us'
    const rc = rate('a', 'A reverse', 0.21, country, { reverseCharge: true })
    const untyped = rate('b', 'B untyped', 0.21, country, { accountingTaxType: null })
    const typed = rate('c', 'C typed', 0.21, country)
    assert.equal(pickInEveryOrder([rc, untyped, typed], to).taxRateId, 'c', to)
    assert.equal(pickInEveryOrder([rc, untyped], to).taxRateId, 'b', to)
  }
})

test('rows that differ only in reverse charge are not exact duplicates', () => {
  const picked = pickInEveryOrder([rate('a', 'ES RC', 0.21, 'ES', { accountingTaxType: 'T', reverseCharge: true }), rate('b', 'ES VAT', 0.21, 'ES', { accountingTaxType: 'T' })], 'es')
  assert.equal(picked.taxRateId, 'b')
  assert.match(picked.warning!, /also ES RC 21%/)
})

test('Jersey and Guernsey count as outside (no warning), the Isle of Man as the UK', () => {
  const general = [rate('z', 'Zero Rated', 0, null)]
  for (const country of ['je', 'gg']) assert.equal(pickInEveryOrder(general, country).warning, null, country)
  assert.match(pickInEveryOrder(general, 'im').warning!, /No sales VAT rate for IM/)
})

test('a ZERO or EXEMPT product on a 0% rate is never warned about', () => {
  for (const category of ['ZERO', 'EXEMPT'] as const) {
    const general = [rate('z', 'Zero', 0, null, { taxCategory: category }), rate('y', 'Zero too', 0, null, { taxCategory: category })]
    assert.equal(pickInEveryOrder(general, 'de', { category }).warning, null, category)
    assert.equal(pickInEveryOrder(general.map((r) => ({ ...r, countryCode: 'DE' })), 'de', { category }).warning, null, category)
    // Above 0% it is warned about like any other.
    assert.match(pickInEveryOrder([rate('t', 'Taxed', 0.1, null, { taxCategory: category })], 'de', { category }).warning!, /No sales VAT rate for DE/)
  }
})

test('a category with no rate of its own names the category', () => {
  const picked = pickInEveryOrder([rate('r', 'Reduced', 0.05, null, { taxCategory: 'REDUCED' })], 'gb', { category: 'REDUCED' })
  assert.equal(picked.warning, 'No sales VAT rate for GB (REDUCED); the general rate Reduced 5% is used.')
})

test('the choice is the same when it is made twice over re-read rows (the held-invoice check compares two resolutions)', () => {
  const rows = [rate('az', 'PT-20 VAT', 0.22, 'PT'), rate('pt', 'PT VAT', 0.23, 'PT'), rate('md', 'PT-30 VAT', 0.22, 'PT')]
  const first = pickTaxRate({ productCategory: 'STANDARD', destinationCountry: 'pt', usedFor: 'SALES', rates: rows, orderDefault: NO_DEFAULT })
  const second = pickTaxRate({ productCategory: 'STANDARD', destinationCountry: 'PT', usedFor: 'SALES', rates: [...rows].reverse(), orderDefault: NO_DEFAULT })
  assert.equal(first.accountingTaxType, second.accountingTaxType)
  assert.deepEqual(first, second)
})

/** A UK store: a general "No VAT" rate, the zero-rated output rate on GB only, and country rates. */
const STORE = [
  rate('none', 'Taxes & Duties', 0, null, { accountingTaxType: 'NONE', usedFor: 'BOTH' }),
  rate('gb', 'GB Standard', 0.2, 'gb', { accountingTaxType: 'OUTPUT2' }),
  rate('gbz', 'Zero Rated (0%)', 0, 'gb', { accountingTaxType: 'ZERORATEDOUTPUT', taxCategory: 'ZERO' }),
  rate('de', 'DE VAT', 0.19, 'de', { accountingTaxType: 'OSSOUTPUT' }),
]
const pick = (destination: string | null, extra: { category?: TaxRateCandidate['taxCategory']; rates?: TaxRateCandidate[]; usedFor?: 'SALES' | 'PURCHASE'; orderDefault?: Parameters<typeof pickTaxRate>[0]['orderDefault'] } = {}) =>
  pickTaxRate({ productCategory: extra.category ?? 'STANDARD', destinationCountry: destination, usedFor: extra.usedFor ?? 'SALES', rates: extra.rates ?? STORE, orderDefault: extra.orderDefault ?? NO_DEFAULT })

test('an export (Jersey and Guernsey included) takes the zero-rated output rate instead of a general 0% rate, without a warning', () => {
  for (const country of ['us', 'CH', 'je', 'gg', 'United States']) {
    for (const category of ['STANDARD', 'ZERO'] as const) {
      const picked = pick(country, { category })
      assert.equal(picked.taxRateId, 'gbz', `${country} ${category}`)
      assert.equal(picked.accountingTaxType, 'ZERORATEDOUTPUT')
      assert.equal(picked.warning, null)
      assert.equal(picked.matched, 'global')
    }
  }
})

test('the export zero rate is not taken at home, in the EU, with no country, for an EXEMPT product or for a purchase', () => {
  assert.equal(pick('gb').taxRateId, 'gb')
  assert.equal(pick('de').taxRateId, 'de')
  for (const country of ['fr', 'im', 'xi', null]) assert.equal(pick(country).taxRateId, 'none', String(country))
  assert.equal(pick('us', { category: 'EXEMPT' }).taxRateId, null)
  assert.equal(pick('us', { usedFor: 'PURCHASE' }).taxRateId, 'none')
})

test('the export zero rate never replaces a country rate, a rate above 0% or a reverse-charge rate, and nothing changes without one', () => {
  const us = rate('us', 'US none', 0, 'us', { accountingTaxType: 'NONE' })
  assert.equal(pick('us', { rates: [...STORE, us] }).taxRateId, 'us')
  assert.equal(pick('us', { rates: STORE.map((r) => (r.id === 'none' ? { ...r, rate: 0.05 } : r)) }).taxRateId, 'none')
  assert.equal(pick('us', { rates: STORE.map((r) => (r.id === 'none' ? { ...r, reverseCharge: true } : r)) }).taxRateId, 'none')
  assert.equal(pick('us', { rates: STORE.filter((r) => r.id !== 'gbz') }).taxRateId, 'none')
})

test('an order default of 0% is replaced for an export only when it is not already zero-rated output', () => {
  const rates = STORE.filter((r) => r.id !== 'none')
  const orderDefault = { id: 'x', name: 'Header', rate: 0, accountingTaxType: 'NONE' }
  assert.equal(pick('us', { rates, orderDefault }).taxRateId, 'gbz')
  assert.equal(pick('us', { rates, orderDefault: { ...orderDefault, accountingTaxType: 'ZERORATEDOUTPUT' } }).taxRateId, 'x')
  assert.equal(pick('us', { rates, orderDefault: { ...orderDefault, rate: 0.2 } }).taxRateId, 'x')
})

test('country text that names no country is warned about and never takes the export rate', () => {
  for (const text of ['Germny', 'DE.', 'zz']) {
    const picked = pick(text)
    assert.equal(picked.taxRateId, 'none', text)
    assert.equal(picked.warning, `Destination country "${text}" is not a recognised country code or name; the general rate Taxes & Duties 0% is used.`)
  }
})

test('the destination country text: shipping, then billing, then the company, a blank value counting as missing', () => {
  assert.equal(salesDestinationCountryText('', 'DE', 'GB'), 'DE')
  assert.equal(salesDestinationCountryText('  ', null, 'GB'), 'GB')
  assert.equal(salesDestinationCountryText('US', 'DE'), 'US')
  assert.equal(salesDestinationCountryText(undefined, ''), null)
})

test('resolve-rate re-exports the same picker', () => {
  assert.equal(resolver.pickTaxRate, pickTaxRate)
  assert.equal(typeof resolver.taxRateMatchesUsedFor, 'function')
})

test('a country with a sales rate of its own above 0% takes no export rate for any category, the effective rate from components counting', () => {
  const standard = rate('no', 'NO VAT', 0.25, 'no', { accountingTaxType: 'OUTPUT' })
  const stacked = rate('mc', 'MC stacked', 0, 'mc', { taxCategory: 'REDUCED', accountingTaxType: 'OUTPUT', components: [component('one', 0.06)] })
  for (const [country, own] of [['no', standard], ['Norway', standard], ['mc', stacked]] as const) {
    for (const category of ['REDUCED', 'ZERO'] as const) {
      assert.notEqual(pick(country, { category, rates: [...STORE, own] }).accountingTaxType, 'ZERORATEDOUTPUT', `${country} ${category}`)
    }
  }
  // A purchase rate, or a 0% rate of its own in another category, does not make it a VAT country.
  assert.equal(pick('us', { rates: [...STORE, rate('buy', 'US purchases', 0.1, 'us', { usedFor: 'PURCHASE' }), rate('r0', 'US zero reduced', 0, 'us', { taxCategory: 'REDUCED' })] }).taxRateId, 'gbz')
})

test('the sales form uses the shared picker, not a copy, and the picker imports nothing server-only', () => {
  const form = readFileSync('app/(dashboard)/sales/so-form.tsx', 'utf8')
  assert.match(form, /from '@\/lib\/tax\/pick-tax-rate'/)
  assert.match(form, /pickTaxRate\(\{/)
  assert.doesNotMatch(form, /Step 2: country STANDARD/)
  // Walk the value imports from the module the browser bundles: no database, no server Prisma client.
  const seen = new Set<string>()
  const walk = (specifier: string) => {
    if (seen.has(specifier)) return
    seen.add(specifier)
    if (!specifier.startsWith('@/') || specifier.startsWith('@/app/generated/')) return
    const source = readFileSync(`${specifier.slice(2)}.ts`, 'utf8')
    for (const match of source.matchAll(/^(?:import|export)(?! type)[^'"]*?from\s+['"]([^'"]+)['"]/gm)) walk(match[1]!)
  }
  walk('@/lib/tax/pick-tax-rate')
  assert.ok(!seen.has('@/lib/db'), [...seen].join(', '))
  assert.ok(!seen.has('@/app/generated/prisma/client'), [...seen].join(', '))
})
