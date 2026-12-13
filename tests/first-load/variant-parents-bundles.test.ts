/**
 * Variable-product families whose Qoblex variants are all BUNDLES (or bills of materials): Linneoflon wire FEP 6Y (10m) 2525727071-01..-05, a StealthMax
 * kit family whose variations carry a different number stem from the WooCommerce parent, and a plain simple family (regression).
 *
 * The products dataset is built the way the Qoblex API path builds it: the REAL native renderer (lib/first-load/qoblex-api/native.ts) writes the stock report (which
 * never lists a bundle) and the bundles file, and both are read through the shipped column maps with the bundles file superseding the stock rows. So the test
 * covers the whole chain a bundle variant travels: API variant.type -> Line Type "Bundle" -> KIT -> join by exact SKU -> KIT row with a parent.
 * The SKUs and titles are the real catalogue's (product identifiers only, no personal data); the numbers and the WooCommerce ids are invented.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { ingestDataset, mergeIngested, parseColumnMap } from '../../lib/first-load/ingest.ts'
import { QOBLEX_BUNDLES_MAP, QOBLEX_STOCK_ON_HAND_MAP } from '../../lib/first-load/qoblex-api/native-maps.ts'
import { renderNative, type ApiVariant, type QoblexPull } from '../../lib/first-load/qoblex-api/native.ts'
import { ds, findingCodes, precondition, rowsOf, run } from './helpers.ts'

const WAREHOUSES = ['1 MIL1', '2 Cambridge Warehouse', '3 Restock', '4 Quarantaine Cambridge ', '5 RXT2']
const enc = (text: string) => new TextEncoder().encode(text)

interface Family { productId: number; name: string; archived?: boolean; variants: Array<{ sku: string; type: 'simple' | 'bundle' | 'bill_of_material'; name: string }> }

const FAMILIES: Family[] = [
  {
    productId: 1, name: 'Linneoflon wire FEP 6Y (10m)',
    variants: ['01', '02', '03', '04', '05'].map((n) => ({ sku: `2525727071-${n}`, type: 'bundle' as const, name: `Linneoflon wire FEP 6Y (10m) - ${n}` })),
  },
  {
    // The WooCommerce parent is 49866124117 but the variations are 95166124117-0x: the join is by variation SKU, never by the stem.
    productId: 2, name: 'Nevermore StealthMax S Filter Kit Advanced',
    variants: ['01', '02'].map((n) => ({ sku: `95166124117-${n}`, type: 'bundle' as const, name: `StealthMax S Filter Kit Advanced - ${n}` })),
  },
  {
    productId: 3, name: 'Voron Stealthburner Fastener Kit',
    variants: [{ sku: '9479729796-01', type: 'bill_of_material' as const, name: 'Fastener Kit - small' }, { sku: '9479729796-02', type: 'bundle' as const, name: 'Fastener Kit - large' }],
  },
  {
    productId: 4, name: 'Linneoflon FEP wire (raw material)',
    variants: ['01', '02'].map((n) => ({ sku: `4323926717-${n}`, type: 'simple' as const, name: `Linneoflon FEP wire - ${n}` })),
  },
  {
    // A bundle of an ARCHIVED product is not in the bundles file (it would load as an ACTIVE kit, the file has no state column), so nothing of it can join.
    productId: 5, name: 'Voron 0.1 (0-S1) Full Kit by LDO', archived: true,
    variants: [{ sku: '466725759-01', type: 'bundle' as const, name: 'Voron 0.1 Full Kit - 01' }],
  },
]

const PARENTS: Array<[string, string, string]> = [
  // [WooCommerce parent SKU, title, variation SKU stem family]
  ['2525727071', 'Linneoflon wire FEP 6Y (10m)', '2525727071'],
  ['49866124117', 'Nevermore StealthMax S Filter Kit Advanced', '95166124117'],
  ['9479729796', 'Voron Stealthburner Fastener Kit (small)', '9479729796'],
  ['4323926717', 'Linneoflon FEP wire (raw material)', '4323926717'],
  ['466725759', 'Voron 0.1 (0-S1) Full Kit by LDO', '466725759'],
]

function pullOf(families: Family[]): QoblexPull {
  const variants: ApiVariant[] = families.flatMap((family) => family.variants.map((v, index) => ({
    id: family.productId * 100 + index, sku: v.sku, name: v.name, product_id: family.productId, product_type: 'variable', type: v.type, is_tracked: true,
    quantity: 3, moving_average_cost: 2.5, weight: 0.04, weight_unit: 'kg',
    components: v.type === 'simple' ? [] : [{ variant: { sku: 'COMPONENT-1', name: 'A component' }, quantity: 2 }],
  })))
  variants.push({ id: 9001, sku: 'COMPONENT-1', name: 'A component', product_id: 99, product_type: 'simple', type: 'simple', is_tracked: true, quantity: 50, moving_average_cost: 1 })
  return {
    locations: WAREHOUSES.map((name, index) => ({ id: index + 1, name, type: 'Warehouse' })),
    taxClasses: [], suppliers: [], purchaseOrders: [],
    products: [...families.map((f) => ({ id: f.productId, status: f.archived ? 'archived' : 'active', is_archived: f.archived === true })), { id: 99, status: 'active', is_archived: false }],
    variants,
  }
}

function datasetsFor(families: Family[], parents: Array<[string, string, string]>) {
  const files = renderNative(pullOf(families))
  const stock = parseColumnMap(QOBLEX_STOCK_ON_HAND_MAP, 'stock.map.json').datasets
  const bundles = parseColumnMap(QOBLEX_BUNDLES_MAP, 'bundles.map.json').datasets
  const a = ingestDataset('products', enc(files['stock-on-hand'].text), 'stock-on-hand.csv', stock.products!)
  const b = ingestDataset('products', enc(files.bundles.text), 'bundles.csv', bundles.products!)
  const recipes = ingestDataset('recipe-lines', enc(files.bundles.text), 'bundles.csv', bundles['recipe-lines']!)
  const vpRows = families.flatMap((family) => {
    const [parentSku, title] = parents.find(([, , stem]) => family.variants[0].sku.startsWith(`${stem}-`))!
    return family.variants.map((v, index) => ({
      variantSku: v.sku, wooVariationId: String(70000 + family.productId * 100 + index), parentSku, parentName: title, parentStatus: 'publish', variationStatus: 'publish', wooParentId: String(80000 + family.productId),
    }))
  })
  return { products: mergeIngested([a, b], [false, true]), 'recipe-lines': recipes, 'variant-parents': ds('variant-parents', vpRows) }
}

test('bundle variants of a variable product join their WooCommerce parent as KIT/BOM variations and keep their components', (t) => {
  const result = run(datasetsFor(FAMILIES.slice(0, 3), PARENTS))
  const rows = rowsOf(result, 'products')
  const kids = rows.filter((r) => r.parentSku !== '')
  precondition(t, 'variations under a parent', kids.length)
  assert.deepEqual(
    kids.map((r) => [r.sku, r.type, r.parentSku]).sort(),
    [
      ['2525727071-01', 'KIT', '2525727071'], ['2525727071-02', 'KIT', '2525727071'], ['2525727071-03', 'KIT', '2525727071'], ['2525727071-04', 'KIT', '2525727071'], ['2525727071-05', 'KIT', '2525727071'],
      ['9479729796-01', 'BOM', '9479729796'], ['9479729796-02', 'KIT', '9479729796'],
      ['95166124117-01', 'KIT', '49866124117'], ['95166124117-02', 'KIT', '49866124117'],
    ],
  )
  assert.deepEqual(rows.filter((r) => r.type === 'VARIABLE').map((r) => r.sku).sort(), ['2525727071', '49866124117', '9479729796'])
  assert.ok(kids.every((r) => r.components !== '' && r.components.includes('COMPONENT-1')), 'a bundle variation keeps its recipe')
  assert.ok(!findingCodes(result).includes('WOO_PARENT_WITHOUT_QOBLEX_VARIANT'), JSON.stringify(result.report.findings.filter((f) => f.code === 'WOO_PARENT_WITHOUT_QOBLEX_VARIANT')))
  assert.ok(!findingCodes(result, 'ERROR').includes('VARIANT_PARENT_UNCONFIRMED'))
  assert.deepEqual(result.report.variantParents, { supplied: true, rowsRead: 9, variantsJoined: 9, parentsEmitted: 3, parentsWithoutQoblexVariant: 0 })
  assert.ok(findingCodes(result).includes('VARIANT_CARRIES_RECIPE'))
})

test('regression: simple variants still join as VARIANT in the same run as the bundle families', (t) => {
  const result = run(datasetsFor(FAMILIES.slice(0, 4), PARENTS))
  const rows = rowsOf(result, 'products')
  const simple = rows.filter((r) => r.sku.startsWith('4323926717-'))
  precondition(t, 'simple variants', simple.length)
  assert.deepEqual(simple.map((r) => [r.sku, r.type, r.parentSku]).sort(), [['4323926717-01', 'VARIANT', '4323926717'], ['4323926717-02', 'VARIANT', '4323926717']])
  assert.equal(rows.find((r) => r.sku === '4323926717')?.type, 'VARIABLE')
  assert.deepEqual(result.report.variantParents?.parentsWithoutQoblexVariant, 0)
})

test('known limit, kept on purpose: the bundle of an ARCHIVED Qoblex product is not in the bundles file, so its WooCommerce parent is reported, not loaded', (t) => {
  const result = run(datasetsFor(FAMILIES, PARENTS))
  const finding = result.report.findings.find((f) => f.code === 'WOO_PARENT_WITHOUT_QOBLEX_VARIANT')
  precondition(t, 'orphan finding present', finding ? 1 : 0)
  assert.deepEqual(finding?.keys, ['466725759'], 'only the archived family is reported; the active bundle families all joined')
  assert.ok(rowsOf(result, 'products').every((r) => r.sku !== '466725759-01'))
})
