import assert from 'node:assert/strict'
import test, { beforeEach, mock } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

/** Variant generation multiplies the option value counts, so a few long lists can ask for millions of rows. */
const state = { options: [] as { name: string; values: string }[], created: 0, activity: [] as { level: string; description: string }[] }
const list = (count: number) => Array.from({ length: count }, (_, i) => `v${i}`).join(', ')
const options = (...counts: number[]) => counts.map((count, i) => ({ name: `O${i}`, values: list(count) }))

mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })
mock.module('next/navigation', { namedExports: { redirect: () => {}, useRouter: () => ({ refresh() {}, push() {} }) } })
mock.module('next/link', { defaultExport: ({ children, href }: { children?: React.ReactNode; href: string }) => React.createElement('a', { href }, children) })
mock.module('@/components/providers/base-currency-provider', { namedExports: { useBaseCurrency: () => ({ code: 'GBP', symbol: '£', symbolPosition: 'PREFIX' }) } })
mock.module('@/components/inventory/stock-flow-dialog', { namedExports: { StockFlowButton: () => null } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (entry: { level: string; description: string }) => { state.activity.push(entry) } } })
mock.module('@/lib/auth/server', {
  namedExports: { requireAuth: async () => ({}), requireInternalUser: async () => ({}), requirePermission: async () => ({ user: { id: 'u', role: 'ADMIN' } }) },
})
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {}, pushProductMetadata: async () => {} } })
mock.module('@/lib/products/sku-write-lock', { namedExports: { lockProductSkusForWrite: async () => {} } })
mock.module('@/lib/db', {
  namedExports: {
    db: {
      product: { findUnique: async () => ({ sku: 'P', name: 'Parent', type: 'VARIABLE' }), findMany: async () => [] },
      productOption: { findMany: async () => state.options },
      $transaction: async (run: (tx: unknown) => Promise<unknown>) => run({
        product: { findUnique: async () => null, findFirst: async () => null, findMany: async () => [], create: async () => ({ id: `c${++state.created}` }) },
        $queryRaw: async () => [{ type: 'VARIABLE' }],
      }),
    },
  },
})

const generate = async () => (await import('@/app/actions/products')).generateVariantsFromOptions('p1')
const render = async () => {
  const { VariantGenerator } = await import('@/components/inventory/variant-generator')
  const initialOptions = state.options.map((o, i) => ({ id: `${i}`, sortOrder: i, ...o }))
  return renderToStaticMarkup(React.createElement(VariantGenerator, { productId: 'p1', initialOptions, variants: [] }))
}

beforeEach(() => { state.options = []; state.created = 0; state.activity = [] })

test('exactly 500 combinations are generated', async () => {
  state.options = options(20, 25)
  assert.deepEqual(await generate(), { created: 500, skipped: 0 })
})

test('501 combinations are refused before anything is written', async () => {
  state.options = options(3, 167)
  const result = await generate()
  assert.match(result.error ?? '', /501 variant combinations.*limit is 500/)
  assert.deepEqual([result.created, result.skipped, state.created], [0, 0, 0])
  assert.equal(state.activity[0]?.level, 'ERROR')
})

test('a product far too large to build in memory is refused without building it', async () => {
  state.options = options(100, 100, 100, 100, 100, 100)
  assert.match((await generate()).error ?? '', /limit is 500/)
  assert.equal(state.created, 0)
})

// A list such as "," parses to no values. The count is then 0, which is under the limit, while building from the first
// list to the last would still make every combination of the earlier ones before discarding them. The lists here are
// small enough (27,000 combinations) that building them cannot exhaust memory; flatMap is what would do the building.
for (const [name, emptyIndex, values] of [['last', 3, [list(30), list(30), list(30), ',']], ['first', 0, [' , ', list(30)]]] as const) {
  test(`an attribute with no values (${name}) is refused before anything is built`, async () => {
    state.options = values.map((v, i) => ({ name: `O${i}`, values: v }))
    await import('@/app/actions/products')
    // mock.method refuses Array.prototype (it is itself an array), so the method is wrapped and put back by hand.
    const flatMap = Array.prototype.flatMap
    let built = 0
    Array.prototype.flatMap = function (this: unknown[], ...args: Parameters<typeof flatMap>) {
      built++
      return flatMap.apply(this, args)
    } as typeof flatMap
    const result = await generate().finally(() => { Array.prototype.flatMap = flatMap })
    assert.match(result.error ?? '', new RegExp(`Attribute "O${emptyIndex}" has no values`))
    assert.deepEqual([result.created, result.skipped, state.created, built], [0, 0, 0, 0])
    assert.equal(state.activity[0]?.level, 'ERROR')
  })
}

// Ten attributes sharing their values: a name that cannot be read must be given up on without trying every order (10! of them).
test('an unreadable child of many attributes that share values is given up on quickly', async () => {
  const { createCombinationReader } = await import('@/lib/products/variant-combinations')
  // The slowest shape the limits allow (6 attributes, 243 combinations): about 0.5 s, and over 6 s when dead ends are retried.
  const values = [...Array.from({ length: 5 }, () => ['x', 'x x', 'x x x']), ['x']]
  const started = Date.now()
  const children = Array.from({ length: 500 }, (_, i) => ({ sku: `c${i}`, name: `P - ${'x '.repeat(8)}y${i}` }))
  const short = { sku: 'short', name: 'P - x x' }
  assert.equal(createCombinationReader('P', values)([...children, short]).unmatched.length, 501)
  assert.ok(Date.now() - started < 4000)
})

test('more than six attributes are refused before anything is written, however few combinations they make', async () => {
  state.options = options(1, 1, 1, 1, 1, 1, 1)
  assert.match((await generate()).error ?? '', /at most 6 attributes/)
  const saved = await (await import('@/app/actions/products')).saveProductOptions('p1', state.options)
  assert.match(saved.error ?? '', /at most 6 attributes/)
  assert.deepEqual([state.created, state.activity.map((a) => a.level)], [0, ['ERROR']])
})

const readChildren = async (parent: string, values: string[][], names: string[]) => {
  const { createCombinationReader } = await import('@/lib/products/variant-combinations')
  return createCombinationReader(parent, values)(names.map((name, i) => ({ sku: `c${i}`, name })))
}

test('two combinations with the same name: one child stands for one of them, and the other is named, not skipped', async () => {
  const values = [['PLA', 'PLA Matte'], ['Black', 'Matte Black']]
  const one = await readChildren('Fil', values, ['Fil - PLA Matte Black'])
  assert.deepEqual([one.match(['PLA', 'Matte Black']), one.match(['PLA Matte', 'Black'])], [{ exists: true }, { likeSku: 'c0' }])
  for (const names of [['Fil - PLA Matte Black', 'Fil - PLA Matte / Black'], ['Fil - PLA Matte Black', 'Fil - PLA / Matte Black']]) {
    const both = await readChildren('Fil', values, names)
    assert.deepEqual([both.match(['PLA', 'Matte Black']), both.match(['PLA Matte', 'Black'])], [{ exists: true }, { exists: true }], names[1])
  }
})

test('a child named exactly like its parent holds no values', async () => {
  const read = await readChildren('Filament - PLA', [['PLA', 'PETG']], ['Filament - PLA'])
  assert.deepEqual([read.match(['PLA']), read.unmatched], [null, ['c0']])
})

test('a minus sign before a number stays part of a hand-typed value', async () => {
  const read = await readChildren('Sensor', [['5', '-5', 'Red']], ['Sensor -5', 'Sensor -Red'])
  assert.deepEqual([read.match(['5']), read.match(['-5']), read.match(['Red'])], [null, { exists: true }, { exists: true }])
})

test('the preview lists up to 500 combinations and offers to generate them', async () => {
  state.options = options(20, 25)
  const html = await render()
  assert.match(html, /500 combinations/)
  assert.match(html, /Generate Variants/)
})

test('the preview does not build more than 500 combinations; it says why instead', async () => {
  state.options = options(100, 100, 100, 100, 100, 100)
  const html = await render()
  assert.match(html, /limit is 500/)
  assert.doesNotMatch(html, /Generate Variants/)
  assert.doesNotMatch(html, /v0 \/ v0/)
})
