/**
 * The owner's recorded first-load exclusions (ops/first-load/sku-exclusions.csv) stay well formed: the canonical sku,reason header, one row per SKU, a
 * written reason on every row, and exactly the eight WooCommerce draft parents the owner ruled out on 2026-12-15.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseCsvStrict } from '../../lib/first-load/csv.ts'
import { dispositionCodes, ds, findingCodes, precondition, product, rowsOf, run } from './helpers.ts'

const parsed = parseCsvStrict(readFileSync(new URL('../../ops/first-load/sku-exclusions.csv', import.meta.url), 'utf8'))
const rows = parsed.rows.map((r) => ({ sku: r.cells[0], reason: r.cells[1] }))

const PARENTS = ['14216122063', '26777122123', '27942122044', '425415627', '466725759', '47835122109', '54589120284', '8377219']
const ARCHIVED_PARENTS = ['425415627', '466725759', '8377219', '54589120284']
const POD_PARENTS = ['14216122063', '26777122123', '27942122044', '47835122109']
const SHOP_ONLY = ['22771122402-01', '3861623673', '4418610682', '56836120285', '646759424', '7662137-1', '8628823642']
const LEGACY = ['AV261-1-01', 'AV261-1-02', 'AV261-1-03', 'AV261-1-04', 'AV261-1-05', 'AV261-1-06']

test('owner exclusion file: header, one row per SKU, a reason on each, and exactly the decided groups', (t) => {
  precondition(t, 'rows read', rows.length)
  assert.deepEqual(parsed.header, ['sku', 'reason'])
  const skus = rows.map((r) => r.sku ?? '')
  assert.equal(new Set(skus).size, skus.length, 'one row per SKU')
  for (const r of rows) assert.ok((r.reason ?? '').trim().length >= 15, `${r.sku} needs a written reason`)
  assert.deepEqual(skus.filter((s) => PARENTS.includes(s)).sort(), PARENTS.slice().sort(), 'the eight draft parents')
  assert.deepEqual(SHOP_ONLY.filter((s) => skus.includes(s)), SHOP_ONLY, 'the seven shop-only SKUs')
  assert.deepEqual(LEGACY.filter((s) => skus.includes(s)), LEGACY, 'the six legacy duplicates')
  assert.ok(!skus.includes('2298245018'), 'ERCF Easy Board is NOT excluded: the owner creates it in Qoblex')
  const variations = skus.filter((s) => !PARENTS.includes(s) && !SHOP_ONLY.includes(s) && !LEGACY.includes(s))
  // every other row is a variation of one of the eight parents: by stem for the archived ones (StealthMax 56836120284-NN belongs to 54589120284), by the POD prefix for the POD ones
  const archivedVariations = variations.filter((s) => /^\d+-\d+$/.test(s))
  assert.equal(archivedVariations.length, 18, 'the 18 variations of the four archived parents')
  for (const sku of archivedVariations) {
    const stem = sku.split('-')[0]!
    assert.ok(ARCHIVED_PARENTS.includes(stem === '56836120284' ? '54589120284' : stem), `${sku} belongs to one of the four archived parents`)
  }
  const podVariations = variations.filter((s) => !archivedVariations.includes(s))
  assert.equal(podVariations.length, 31, 'the 31 variations of the four POD parents')
  assert.ok(podVariations.every((s) => /^64F3[0-9A-F]+_/.test(s)), 'POD variation SKUs')
  assert.equal(skus.length, PARENTS.length + SHOP_ONLY.length + LEGACY.length + 18 + 31)
  assert.ok(POD_PARENTS.every((p) => skus.includes(p)))
})

test('owner exclusion file: every POD variation prefix maps to exactly one excluded POD parent, and its written reason names that parent', (t) => {
  precondition(t, 'rows read', rows.length)
  // POD variation SKUs read PREFIX_variant; the prefix is the print-on-demand product, not the Woo parent id, so the owner list is the only record of which parent each prefix belongs to
  const EXPECTED_PARENT_OF_PREFIX = new Map([
    ['64F39F2A19B65', '14216122063'],
    ['64F3A6CFAB2BA', '26777122123'],
    ['64F3929E86481', '27942122044'],
    ['64F3A4279E797', '47835122109'],
  ])
  const counts = new Map<string, number>()
  for (const r of rows) {
    const sku = r.sku ?? ''
    if (!/^64F3[0-9A-F]+_/.test(sku)) continue
    const prefix = sku.split('_')[0]!
    const named = /excluded parent (\d+)/.exec(r.reason ?? '')?.[1]
    assert.equal(named, EXPECTED_PARENT_OF_PREFIX.get(prefix), `${sku}: its reason names the parent of prefix ${prefix}`)
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1)
  }
  assert.deepEqual([...counts.keys()].sort(), [...EXPECTED_PARENT_OF_PREFIX.keys()].sort(), 'exactly the four POD prefixes')
  assert.deepEqual([...new Set(EXPECTED_PARENT_OF_PREFIX.values())].sort(), POD_PARENTS.slice().sort(), 'the prefixes cover exactly the four POD parents, one each')
  assert.deepEqual([...counts.entries()].sort(), [['64F3929E86481', 2], ['64F39F2A19B65', 25], ['64F3A4279E797', 2], ['64F3A6CFAB2BA', 2]])
})

test('owner exclusion file: an excluded Woo-only parent is not reported and not loaded', (t) => {
  const result = run({
    products: ds('products', [product('KEEP-01', 'VARIANT')]),
    'variant-parents': ds('variant-parents', [
      { variantSku: 'KEEP-01', wooVariationId: '1', parentSku: 'KEEP', parentName: 'Keep', parentStatus: 'publish', variationStatus: 'publish', wooParentId: '10' },
      { variantSku: '425415627-01', wooVariationId: '2', parentSku: '425415627', parentName: 'Draft', parentStatus: 'draft', variationStatus: 'publish', wooParentId: '11' },
    ]),
    'sku-exclusions': ds('sku-exclusions', rows.map((r) => ({ sku: r.sku ?? '', reason: r.reason ?? '' }))),
  })
  precondition(t, 'exclusions in force', rows.length)
  assert.ok(!findingCodes(result).includes('WOO_PARENT_WITHOUT_QOBLEX_VARIANT'))
  assert.deepEqual(dispositionCodes(result, 'sku-exclusions', 'REJECTED'), [], 'no exclusion row is rejected')
  assert.deepEqual(dispositionCodes(result, 'variant-parents', 'EXCLUDED'), ['EXCLUDED_BY_LIST'], '425415627-01 is excluded by the list')
  assert.ok(!rowsOf(result, 'products').some((r) => r.sku === '425415627'))
})
