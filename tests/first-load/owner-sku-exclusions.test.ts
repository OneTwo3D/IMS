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

test('owner exclusion file: header, one row per SKU, a reason on each, the eight ruled-out parents and their 18 variations', (t) => {
  precondition(t, 'rows read', rows.length)
  assert.deepEqual(parsed.header, ['sku', 'reason'])
  const skus = rows.map((r) => r.sku ?? '')
  assert.equal(new Set(skus).size, skus.length, 'one row per SKU')
  const parents = ['14216122063', '26777122123', '27942122044', '425415627', '466725759', '47835122109', '54589120284', '8377219']
  assert.deepEqual(skus.filter((s) => parents.includes(s)).sort(), parents.slice().sort())
  assert.equal(skus.length, parents.length + 18, 'the 18 variations of the four archived parents')
  // every variation row belongs to one of the four archived parents: by its stem, except StealthMax (56836120284-NN is a variation of 54589120284)
  const archivedParents = ['425415627', '466725759', '8377219', '54589120284']
  for (const sku of skus.filter((s) => !parents.includes(s))) {
    const stem = sku.split('-')[0]!
    assert.ok(archivedParents.includes(stem === '56836120284' ? '54589120284' : stem), `${sku} belongs to one of the four archived parents`)
  }
  for (const r of rows) assert.ok((r.reason ?? '').trim().length >= 15, `${r.sku} needs a written reason`)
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
