import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

// The shared product-picker search. Doubles only: the db double below evaluates the Prisma `where` the action builds against an
// in-memory catalogue, so the tests prove what the query MATCHES (not just its shape).

type Row = { id: string; sku: string; name: string; barcode: string | null; mpn: string | null; type: string; lifecycleStatus: string }
let catalogue: Row[] = []
let authorised = true
let role = 'WAREHOUSE'
const stockCalls: Array<string[] | undefined> = []

function str(v: unknown, mode?: string) { return mode === 'insensitive' ? String(v ?? '').toLowerCase() : String(v ?? '') }
function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'AND') return (cond as Record<string, unknown>[]).every((w) => matches(row, w))
    if (key === 'OR') return (cond as Record<string, unknown>[]).some((w) => matches(row, w))
    const c = cond as Record<string, unknown>
    const value = row[key]
    if (typeof c !== 'object' || c === null) return value === c
    const mode = c.mode as string | undefined
    if ('contains' in c) return value != null && str(value, mode).includes(str(c.contains, mode))
    if ('startsWith' in c) return value != null && str(value, mode).startsWith(str(c.startsWith, mode))
    if ('equals' in c) return value != null && str(value, mode) === str(c.equals, mode)
    if ('in' in c) return (c.in as unknown[]).includes(value)
    if ('notIn' in c) return !(c.notIn as unknown[]).includes(value)
    throw new Error(`unsupported condition ${JSON.stringify(c)}`)
  })
}

const dbDouble = {
  product: {
    findMany: async (args: { where: Record<string, unknown>; take?: number; orderBy?: Array<Partial<Record<'name' | 'sku' | 'id', 'asc'>>> }) => {
      const order = (Array.isArray(args.orderBy) ? args.orderBy : []).map((o) => Object.keys(o)[0] as 'name' | 'sku' | 'id')
      const rows = catalogue.filter((r) => matches(r, args.where)).sort((a, b) => order.reduce((found, key) => found || a[key].localeCompare(b[key]), 0))
      return rows.slice(0, args.take ?? rows.length).map((r) => ({
        ...r, taxCategory: 'STANDARD', salesPriceBase: '12.50', salePriceBase: '9.99', salesPriceTaxInclusive: false, imageUrl: null, parent: null,
      }))
    },
  },
}

mock.module('@/lib/db', { namedExports: { db: dbDouble } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requireInternalUser: async () => { if (!authorised) throw new Error('Unauthorized'); return { user: { id: 'u1', role } } },
    requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }),
  },
})
mock.module('../../app/actions/stock.ts', {
  namedExports: {
    getScopedStockLevelMap: async (scope: { productIds?: string[] }) => { stockCalls.push(scope.productIds); return {} },
    getAvgCogsMap: async () => null,
  },
})

function row(sku: string, over: Partial<Row> = {}): Row {
  return { id: `id-${sku}`, sku, name: `Widget ${sku}`, barcode: null, mpn: null, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', ...over }
}

test('a product beyond the first 1000 by sort order is found by SKU', async () => {
  catalogue = Array.from({ length: 1500 }, (_, i) => row(`AA-${String(i).padStart(5, '0')}`))
  catalogue.push(row('ZZ-LAST-ONE'))
  const { searchPickerProducts } = await import('../../app/actions/product-picker.ts')
  const found = await searchPickerProducts({ query: 'zz-last', profile: 'stock-transfer' })
  assert.deepEqual(found.products.map((p) => p.sku), ['ZZ-LAST-ONE'])
})

test('matches name, barcode and MPN case-insensitively, and every word must match', async () => {
  catalogue = [
    row('A1', { name: 'Red Anodised Bracket', barcode: '5012345678900' }),
    row('A2', { name: 'Blue Bracket', mpn: 'MPN-Q-77' }),
    row('A3', { name: 'Red Spanner' }),
  ]
  const { searchPickerProducts } = await import('../../app/actions/product-picker.ts')
  const skus = async (query: string) => (await searchPickerProducts({ query, profile: 'stock-transfer' })).products.map((p) => p.sku)
  assert.deepEqual(await skus('ANODISED'), ['A1'])
  assert.deepEqual(await skus('5012345678900'), ['A1'])
  assert.deepEqual(await skus('mpn-q'), ['A2'])
  assert.deepEqual(await skus('red bracket'), ['A1'])
  assert.deepEqual(await skus('   '), [])
})

test('a SKU that starts with the query is listed before a name match', async () => {
  catalogue = [row('AAA-1', { name: 'Contains BOLT inside' }), row('BOLT-9', { name: 'Zed' })]
  const { searchPickerProducts } = await import('../../app/actions/product-picker.ts')
  const found = await searchPickerProducts({ query: 'bolt', profile: 'stock-transfer' })
  assert.deepEqual(found.products.map((p) => p.sku), ['BOLT-9', 'AAA-1'])
})

test('matches are listed by name, then SKU', async () => {
  catalogue = [row('NUT-1', { name: 'Zinc nut' }), row('NUT-3', { name: 'Brass nut' }), row('NUT-2', { name: 'Brass nut' })]
  const { searchPickerProducts } = await import('../../app/actions/product-picker.ts')
  const found = await searchPickerProducts({ query: 'nut', profile: 'stock-transfer' })
  assert.deepEqual(found.products.map((p) => p.sku), ['NUT-2', 'NUT-3', 'NUT-1'])
})

test('each profile keeps its own type rules', async () => {
  catalogue = ['SIMPLE', 'VARIANT', 'BOM', 'VARIABLE', 'NON_INVENTORY', 'KIT'].map((type) => row(`T-${type}`, { type }))
  const { searchPickerProducts } = await import('../../app/actions/product-picker.ts')
  const types = async (profile: 'stock-transfer' | 'stock-adjustment' | 'purchase-order' | 'sales-order' | 'exchange') =>
    (await searchPickerProducts({ query: 'T-', profile })).products.map((p) => p.type).sort()
  const stocked = ['BOM', 'SIMPLE', 'VARIANT']
  assert.deepEqual(await types('stock-transfer'), stocked)
  assert.deepEqual(await types('stock-adjustment'), stocked)
  assert.deepEqual(await types('purchase-order'), stocked)
  assert.deepEqual(await types('sales-order'), ['BOM', 'KIT', 'SIMPLE', 'VARIANT'])
  assert.deepEqual(await types('exchange'), ['BOM', 'KIT', 'SIMPLE', 'VARIANT'])
})

test('inactive products are excluded, and each profile keeps its own lifecycle rules', async () => {
  catalogue = ['DRAFT', 'ACTIVE', 'EOL', 'DISCONTINUED', 'ARCHIVED'].map((lifecycleStatus) => row(`L-${lifecycleStatus}`, { lifecycleStatus }))
  const { searchPickerProducts } = await import('../../app/actions/product-picker.ts')
  const states = async (profile: 'stock-transfer' | 'purchase-order' | 'sales-order') =>
    (await searchPickerProducts({ query: 'L-', profile })).products.map((p) => p.lifecycleStatus).sort()
  assert.deepEqual(await states('stock-transfer'), ['ACTIVE', 'DRAFT', 'EOL'])
  assert.deepEqual(await states('purchase-order'), ['ACTIVE', 'DRAFT'])
  assert.deepEqual(await states('sales-order'), ['ACTIVE', 'EOL'])
})

test('the kit component picker offers every type but variable and non-inventory, in draft, active and end-of-life', async () => {
  catalogue = [
    ...['SIMPLE', 'VARIANT', 'BOM', 'VARIABLE', 'NON_INVENTORY', 'KIT'].map((type) => row(`K-${type}`, { type })),
    ...['DRAFT', 'EOL', 'DISCONTINUED', 'ARCHIVED'].map((lifecycleStatus) => row(`K-L-${lifecycleStatus}`, { lifecycleStatus })),
  ]
  const { searchPickerProducts } = await import('../../app/actions/product-picker.ts')
  const found = await searchPickerProducts({ query: 'K-', profile: 'kit-component' })
  assert.deepEqual(found.products.map((p) => p.sku).sort(), ['K-BOM', 'K-KIT', 'K-L-DRAFT', 'K-L-EOL', 'K-SIMPLE', 'K-VARIANT'])
})

test('excluded products are left out before the cap, so they never crowd out other matches', async () => {
  catalogue = Array.from({ length: 30 }, (_, i) => row(`EX-${String(i).padStart(2, '0')}`))
  const { searchPickerProducts } = await import('../../app/actions/product-picker.ts')
  const excludeIds = catalogue.slice(0, 25).map((r) => r.id)
  // Both passes: a SKU prefix (best match) and a name-only match.
  for (const query of ['ex-', 'widget ex']) {
    const found = await searchPickerProducts({ query, profile: 'kit-component', excludeIds })
    assert.deepEqual(found.products.map((p) => p.sku), ['EX-25', 'EX-26', 'EX-27', 'EX-28', 'EX-29'], query)
  }
})

test('results are capped at 20, even when more are asked for, and stock is read for those products only', async () => {
  catalogue = Array.from({ length: 60 }, (_, i) => row(`CAP-${String(i).padStart(3, '0')}`))
  stockCalls.length = 0
  const { searchPickerProducts } = await import('../../app/actions/product-picker.ts')
  const found = await searchPickerProducts({ query: 'cap', profile: 'sales-order', limit: 500 })
  assert.equal(found.products.length, 20)
  assert.equal((await searchPickerProducts({ query: 'cap', profile: 'sales-order', limit: 8 })).products.length, 8)
  assert.equal(stockCalls[0]?.length, 20)
})

test('an unknown profile and an unauthorised caller are refused', async () => {
  catalogue = [row('X1')]
  const { searchPickerProducts, getPickerProductsByIds } = await import('../../app/actions/product-picker.ts')
  await assert.rejects(searchPickerProducts({ query: 'x', profile: 'everything' as never }), /Unknown product picker/)
  authorised = false
  await assert.rejects(searchPickerProducts({ query: 'x', profile: 'stock-transfer' }), /Unauthorized/)
  await assert.rejects(getPickerProductsByIds({ ids: ['id-X1'] }), /Unauthorized/)
  authorised = true
})

test('getPickerProductsByIds returns the products on a document whatever their status', async () => {
  catalogue = [row('OLD', { lifecycleStatus: 'ARCHIVED' }), row('OTHER')]
  const { getPickerProductsByIds } = await import('../../app/actions/product-picker.ts')
  const got = await getPickerProductsByIds({ ids: ['id-OLD', 'id-OLD'] })
  assert.deepEqual(got.products.map((p) => p.sku), ['OLD'])
  assert.deepEqual((await getPickerProductsByIds({ ids: [] })).products, [])
})

test('prices are returned only to roles with inventory.prices, by both actions', async () => {
  catalogue = [row('PRICED')]
  const { searchPickerProducts, getPickerProductsByIds } = await import('../../app/actions/product-picker.ts')
  for (const noPrices of ['WAREHOUSE', 'READONLY']) {
    role = noPrices
    const [a] = (await searchPickerProducts({ query: 'priced', profile: 'sales-order' })).products
    const [b] = (await getPickerProductsByIds({ ids: ['id-PRICED'] })).products
    for (const p of [a, b]) { assert.equal(p.salesPriceBase, null, noPrices); assert.equal(p.salePriceBase, null, noPrices) }
  }
  for (const withPrices of ['ADMIN', 'MANAGER']) {
    role = withPrices
    const [a] = (await searchPickerProducts({ query: 'priced', profile: 'sales-order' })).products
    const [b] = (await getPickerProductsByIds({ ids: ['id-PRICED'] })).products
    for (const p of [a, b]) { assert.equal(p.salesPriceBase, '12.50', withPrices); assert.equal(p.salePriceBase, '9.99', withPrices) }
  }
  role = 'WAREHOUSE'
})

test('the excluded id list is validated and bounded', async () => {
  const { pickerExcludedIds, PICKER_MAX_EXCLUDED_IDS } = await import('../../lib/products/picker-search.ts')
  assert.deepEqual(pickerExcludedIds('id-A'), [])
  assert.deepEqual(pickerExcludedIds(undefined), [])
  assert.deepEqual(pickerExcludedIds(['a', 'a', '', 7, null, { in: ['x'] }, 'x'.repeat(65), 'b']), ['a', 'b'])
  const many = Array.from({ length: PICKER_MAX_EXCLUDED_IDS + 50 }, (_, i) => `id-${i}`)
  assert.equal(pickerExcludedIds(many).length, PICKER_MAX_EXCLUDED_IDS)
})

test('a search tolerates a malformed excluded id list', async () => {
  catalogue = [row('M-1'), row('M-2')]
  const { searchPickerProducts } = await import('../../app/actions/product-picker.ts')
  const found = await searchPickerProducts({ query: 'm-', profile: 'stock-transfer', excludeIds: ['id-M-1', 5, null] as never })
  assert.deepEqual(found.products.map((p) => p.sku), ['M-2'])
})

test('the margin override search leaves products that already have an override out before its cap', async () => {
  catalogue = Array.from({ length: 14 }, (_, i) => row(`MO-${String(i).padStart(2, '0')}`))
  const { searchProductsForMarginOverride } = await import('../../app/actions/po-margin-threshold.ts')
  const found = await searchProductsForMarginOverride('mo-', catalogue.slice(0, 10).map((r) => r.id))
  assert.deepEqual(found.map((p) => p.id), catalogue.slice(10).map((r) => r.id))
})
