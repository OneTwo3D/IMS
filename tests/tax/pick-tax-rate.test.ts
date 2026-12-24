import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { pickTaxRate, type TaxRateCandidate } from '@/lib/tax/pick-tax-rate'
import * as resolver from '@/lib/tax/resolve-rate'

/**
 * WHICH VAT RATE A SALES LINE GETS WHEN A COUNTRY HAS SEVERAL: the highest effective rate, then the name, then the id - never the order the rows were read in. The extra rates are regional reductions
 * and the picker only knows the country, so the highest is the mainland one. A tie, and a UK or EU destination that lands on the country-less general rate, are warned about.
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

test('several general rates: the highest, with a warning', () => {
  const picked = pickInEveryOrder([rate('z', 'Zero', 0, null), rate('s', 'EU Standard', 0.2, null)], 'us')
  assert.equal(picked.taxRateId, 's')
  assert.equal(picked.matched, 'global')
  assert.equal(picked.warning, 'Several general sales VAT rates match US: EU Standard 20% is used (also Zero 0%).')
})

test('a UK or EU destination on the general rate is warned about; an export is not', () => {
  const general = [rate('z', 'Zero Rated', 0, null)]
  for (const country of ['gb', 'de', 'GB', 'xi']) {
    const picked = pickInEveryOrder(general, country)
    assert.equal(picked.matched, 'global')
    assert.equal(picked.warning, `No sales VAT rate for ${country.toUpperCase()}; the general rate Zero Rated 0% is used.`, country)
  }
  for (const country of ['us', 'ch', 'no', null]) assert.equal(pickInEveryOrder(general, country).warning, null, String(country))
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

test('resolve-rate re-exports the same picker', () => {
  assert.equal(resolver.pickTaxRate, pickTaxRate)
  assert.equal(typeof resolver.taxRateMatchesUsedFor, 'function')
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
