import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before, mock } from 'node:test'
import { config } from 'dotenv'

import { backendPid, waitUntilParkedBehind } from '@/tests/helpers/lock-wait-observer'

/**
 * VARIANT GENERATION AND PRODUCT DELETE ON A REAL POSTGRES: which combinations already exist is read from the children,
 * and a product is deleted whole or not at all. Both rest on row locks and foreign keys, which a fake database has none of.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const pushed: string[] = []

if (RUN) {
  mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })
  mock.module('next/navigation', { namedExports: { redirect: () => {} } })
  mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
  mock.module('@/lib/auth/server', {
    namedExports: { requireAuth: async () => ({}), requireInternalUser: async () => ({}), requirePermission: async () => ({ user: { id: null, role: 'ADMIN' } }) },
  })
  mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {}, pushProductMetadata: async (id: string) => { pushed.push(id) } } })
}

async function world() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const [{ db }, actions] = await Promise.all([import('@/lib/db'), import('@/app/actions/products')])
  return { db, actions }
}

let w: Awaited<ReturnType<typeof world>>
const productIds: string[] = []
const supplierIds: string[] = []
const warehouseIds: string[] = []
const fresh = () => `VD${randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`

async function product(data: Record<string, unknown> = {}) {
  const sku = fresh()
  const row = await w.db.product.create({ data: { sku, name: `Item ${sku}`, ...data } })
  productIds.push(row.id)
  return row
}

async function parentWith(...options: [string, string][]) {
  const parent = await product({ type: 'VARIABLE' })
  await setOptions(parent.id, ...options)
  return parent
}

async function setOptions(productId: string, ...options: [string, string][]) {
  await w.db.productOption.deleteMany({ where: { productId } })
  await w.db.productOption.createMany({ data: options.map(([name, values], sortOrder) => ({ productId, name, values, sortOrder })) })
}

const childrenOf = (parentId: string) => w.db.product.findMany({ where: { parentId }, orderBy: { sku: 'asc' } })
const generate = (parentId: string) => w.actions.generateVariantsFromOptions(parentId)

/** A product with the two auxiliary rows a delete removes first. */
async function stocked(data: Record<string, unknown> = {}) {
  const row = await product(data)
  const code = fresh()
  const warehouse = await w.db.warehouse.create({ data: { code, name: code } })
  const supplier = await w.db.supplier.create({ data: { name: code } })
  warehouseIds.push(warehouse.id)
  supplierIds.push(supplier.id)
  await w.db.stockLevel.create({ data: { productId: row.id, warehouseId: warehouse.id, quantity: 0 } })
  await w.db.supplierProduct.create({ data: { productId: row.id, supplierId: supplier.id, lastUnitCost: 4.5, currency: 'EUR' } })
  return row
}

async function assertWhole(id: string) {
  assert.ok(await w.db.product.findUnique({ where: { id } }), 'the product is still there')
  assert.equal(await w.db.stockLevel.count({ where: { productId: id } }), 1, 'its stock level row is still there')
  const supplierRow = await w.db.supplierProduct.findFirst({ where: { productId: id } })
  assert.deepEqual([Number(supplierRow?.lastUnitCost), supplierRow?.currency], [4.5, 'EUR'], 'its supplier cost is still there')
}

const deletionLogs = (id: string) => w.db.activityLog.count({ where: { entityType: 'PRODUCT', entityId: id, action: 'deleted', level: 'INFO' } })

async function kitUsing(componentId: string) {
  const kit = await product({ type: 'KIT' })
  await w.db.productComponent.create({ data: { productId: kit.id, componentId, qty: 1 } })
  return kit
}

before(async () => { if (RUN) w = await world() })
after(async () => {
  if (!RUN) return
  const where = { productId: { in: productIds } }
  await w.db.productComponent.deleteMany({ where })
  await w.db.stockLevel.deleteMany({ where })
  await w.db.supplierProduct.deleteMany({ where })
  await w.db.activityLog.deleteMany({ where: { entityType: 'PRODUCT', entityId: { in: productIds } } })
  await w.db.product.deleteMany({ where: { parentId: { in: productIds } } })
  await w.db.product.deleteMany({ where: { id: { in: productIds } } })
  await w.db.supplier.deleteMany({ where: { id: { in: supplierIds } } })
  await w.db.warehouse.deleteMany({ where: { id: { in: warehouseIds } } })
  await w.db.$disconnect()
})

test('running the generator again creates nothing, and a new value adds only its own combination', { skip: !RUN }, async () => {
  const parent = await parentWith(['Size', 'S,M'])
  assert.deepEqual(await generate(parent.id), { created: 2, skipped: 0 })
  assert.deepEqual(await generate(parent.id), { created: 0, skipped: 2 })
  await setOptions(parent.id, ['Size', 'S,M,L'])
  assert.deepEqual(await generate(parent.id), { created: 1, skipped: 2 })
  assert.deepEqual((await childrenOf(parent.id)).map((c) => [c.sku, c.name]), ['S', 'M', 'L'].map((v, i) => [`${parent.sku}-0${i + 1}`, `${parent.name} - ${v}`]))
})

test('imported, hand-added, reordered and retired children all count as existing', { skip: !RUN }, async () => {
  const parent = await parentWith(['Size', 'S,M,L'], ['Colour', 'Dark Blue,Red'])
  const child = (name: string, lifecycleStatus = 'ACTIVE') => product({ name, parentId: parent.id, type: 'VARIANT', lifecycleStatus })
  await child(`${parent.name} — S / Dark Blue`) // WooCommerce import
  await child(`  ${parent.name.toUpperCase()}  -  red   s `) // attribute order, case, spaces
  await child(`${parent.name} - M Dark Blue`, 'EOL')
  await child(`Old parent name - M Red`, 'ARCHIVED')
  await child(`${parent.name} (L, Red)`)
  const stranger = await child('Spare lid')
  assert.deepEqual(await generate(parent.id), { created: 1, skipped: 5, unmatched: [stranger.sku] })
  assert.equal((await childrenOf(parent.id)).filter((c) => c.name === `${parent.name} - L Dark Blue`).length, 1)
})

test('values shared by two attributes are matched in attribute order', { skip: !RUN }, async () => {
  const parent = await parentWith(['Body', 'Black,White'], ['Lid', 'Black,White'])
  await product({ name: `${parent.name} - White Black`, parentId: parent.id, type: 'VARIANT' })
  assert.deepEqual(await generate(parent.id), { created: 3, skipped: 1 })
})

test('a removed attribute creates no coarser duplicate; an added one creates its combinations and reports the old children', { skip: !RUN }, async () => {
  const parent = await parentWith(['Size', 'S,M'], ['Colour', 'Red,Blue'])
  await generate(parent.id)
  const old = (await childrenOf(parent.id)).map((c) => c.sku)
  await setOptions(parent.id, ['Size', 'S,M,L'])
  // The old children may be what "S" and "M" now mean: not created, and said so.
  assert.deepEqual(await generate(parent.id), { created: 1, skipped: 0, blocked: [{ combination: 'S', sku: old[0] }, { combination: 'M', sku: old[2] }], unmatched: old })

  const grown = await parentWith(['Size', 'S'])
  await generate(grown.id)
  const [first] = await childrenOf(grown.id)
  await setOptions(grown.id, ['Size', 'S'], ['Colour', 'Red,Blue'])
  assert.deepEqual(await generate(grown.id), { created: 2, skipped: 0, unmatched: [first!.sku] })
  assert.deepEqual(await generate(grown.id), { created: 0, skipped: 2, unmatched: [first!.sku] })
})

test('a name that only contains the values is reported as the reason, never counted as existing', { skip: !RUN }, async () => {
  for (const [childValue, value] of [['Light Blue', 'Blue'], ['PLA CF', 'PLA'], ['Spare S hook', 'S']] as const) {
    const parent = await parentWith(['Kind', value])
    const child = await product({ name: `${parent.name} - ${childValue}`, parentId: parent.id, type: 'VARIANT' })
    assert.deepEqual(await generate(parent.id), { created: 0, skipped: 0, blocked: [{ combination: value, sku: child.sku }], unmatched: [child.sku] })
  }
})

const AWKWARD: Array<[string, [string, string][]]> = [
  ['a value in brackets', [['Side', '(Left),(Right)']]],
  ['two values in brackets', [['A', '(A)'], ['C', '(C)']]],
  ['a value that is only a dash', [['Size', 'S'], ['Mid', '-'], ['Colour', 'Red']]],
  ['separators inside values', [['Thread', 'M3 - 8,[x], / ']]],
]
for (const [name, options] of AWKWARD) {
  test(`a second run adds nothing for ${name}`, { skip: !RUN }, async () => {
    const parent = await parentWith(...options)
    const first = await generate(parent.id)
    assert.ok(first.created > 0)
    assert.deepEqual(await generate(parent.id), { created: 0, skipped: first.created })
    // Imported form, and after the parent is renamed, for the values that survive it.
    if (name.includes('brackets')) {
      await w.db.product.update({ where: { id: parent.id }, data: { name: `Renamed ${parent.sku}` } })
      assert.deepEqual(await generate(parent.id), { created: 0, skipped: first.created })
    }
  })
}

test('of two combinations with the same name one is created and the other is reported, on every run', { skip: !RUN }, async () => {
  const parent = await parentWith(['Material', 'PLA, PLA Matte'], ['Colour', 'Black, Matte Black'])
  const first = await generate(parent.id)
  assert.deepEqual([first.created, first.skipped, first.blocked?.map((b) => b.combination)], [3, 0, ['PLA Matte Black']])
  const again = await generate(parent.id)
  assert.deepEqual([again.created, again.skipped, again.blocked], [0, 3, first.blocked])
  await product({ parentId: parent.id, name: `${parent.name} - PLA Matte / Black` })
  assert.deepEqual(await generate(parent.id), { created: 0, skipped: 4 })
})

test('a SKU number held by another product is passed over, not counted as an existing combination', { skip: !RUN }, async () => {
  const parent = await parentWith(['Size', 'S,M'])
  await product({ sku: `${parent.sku}-01`, name: 'Unrelated' })
  assert.deepEqual(await generate(parent.id), { created: 2, skipped: 0 })
  assert.deepEqual((await childrenOf(parent.id)).map((c) => c.sku), [`${parent.sku}-02`, `${parent.sku}-03`])
})

/** Holds the parent row as a sync would (it does not hold up the foreign key of a new child), until `act` waits behind it. */
async function whileHoldingParent<T>(parentId: string, act: () => Promise<T>, during: (tx: Tx) => Promise<unknown> = async () => {}): Promise<T> {
  let pending!: Promise<T>
  await w.db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "products" WHERE id = ${parentId} FOR NO KEY UPDATE`
    const holderPid = await backendPid(tx)
    pending = act()
    pending.catch(() => {})
    await waitUntilParkedBehind(w.db, { holderPid, waitingOn: /FOR NO KEY UPDATE/i, describe: 'waits for the parent row' })
    await during(tx)
  }, { timeout: 30_000 })
  return pending
}

test('the generator waits for the parent row, however long, and reads the children again', { skip: !RUN }, async () => {
  const parent = await parentWith(['Size', 'S,M'])
  const result = await whileHoldingParent(parent.id, () => generate(parent.id), async (tx) => {
    const sku = fresh()
    productIds.push((await tx.product.create({ data: { sku, name: `${parent.name} - S`, parentId: parent.id, type: 'VARIANT' } })).id)
    // Longer than the default transaction timeout.
    await new Promise((resolve) => setTimeout(resolve, 6_000))
  })
  assert.deepEqual(result, { created: 1, skipped: 1 })
})

test('a parent that stops being variable while the run waits gets no children', { skip: !RUN }, async () => {
  const parent = await parentWith(['Size', 'S'])
  const result = await whileHoldingParent(parent.id, () => generate(parent.id), (tx) => tx.product.update({ where: { id: parent.id }, data: { type: 'SIMPLE' } }))
  assert.equal(result.created, 0)
  assert.ok(result.error)
  assert.equal((await childrenOf(parent.id)).length, 0)
})

test('a failure part way keeps, logs and pushes what was created, and says so', { skip: !RUN }, async () => {
  const parent = await parentWith(['Size', 'S,M,L'])
  const name = `vd_stop_${parent.sku.toLowerCase()}`
  await w.db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by test'; END $$`)
  await w.db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE INSERT ON products FOR EACH ROW WHEN (NEW.sku = '${parent.sku}-02') EXECUTE FUNCTION ${name}()`)
  const errors = mock.method(console, 'error', () => {})
  try {
    pushed.length = 0
    const result = await generate(parent.id)
    assert.equal(result.created, 1)
    assert.match(result.error ?? '', /Created 1 of 3.*again/)
    assert.deepEqual(pushed, (await childrenOf(parent.id)).map((c) => c.id))
    const log = await w.db.activityLog.findFirst({ where: { entityType: 'PRODUCT', entityId: parent.id, action: 'created' } })
    assert.equal(log?.level, 'ERROR')
    assert.equal((log?.metadata as { created?: number }).created, 1)
  } finally {
    errors.mock.restore()
    await w.db.$executeRawUnsafe(`DROP TRIGGER ${name} ON products`)
    await w.db.$executeRawUnsafe(`DROP FUNCTION ${name}()`)
  }
})

test('saving options waits for the parent row, and simultaneous saves and runs all succeed', { skip: !RUN }, async () => {
  const options = [{ name: 'Size', values: 'S,M' }, { name: 'Colour', values: 'Red' }]
  const held = await product({ type: 'VARIABLE' })
  assert.deepEqual(await whileHoldingParent(held.id, () => w.actions.saveProductOptions(held.id, options)), { success: true })
  for (let round = 0; round < 5; round++) {
    const parent = await product({ type: 'VARIABLE' })
    const run = async () => {
      await w.actions.saveProductOptions(parent.id, options)
      return generate(parent.id)
    }
    const results = await Promise.all([run(), run(), run()])
    assert.deepEqual(results.map((r) => r.error), [undefined, undefined, undefined])
    assert.equal(results.reduce((sum, r) => sum + r.created, 0), 2)
  }
})

test('malformed input is refused before anything is written', { skip: !RUN }, async () => {
  const parent = await parentWith(['Size', 'S'])
  const bad = [[{ name: 'Size', values: 5 }], [{ name: ' ', values: 'S' }], [{ name: 'A', values: '1' }, { name: 'A', values: '2' }], 'x']
  for (const options of bad) assert.equal((await w.actions.saveProductOptions(parent.id, options as never)).success, false)
  assert.equal(await w.db.productOption.count({ where: { productId: parent.id } }), 1)
  await assert.rejects(() => w.actions.bulkDeleteProducts([{ not: 'an id' }] as never))
  await assert.rejects(() => w.actions.deleteOrDeactivateVariant(undefined as never))
  await assert.rejects(() => generate({ contains: '' } as never))
})

test('two simultaneous runs create each combination once', { skip: !RUN }, async () => {
  for (let round = 0; round < 3; round++) {
    const parent = await parentWith(['Size', 'S,M,L,XL'], ['Colour', 'Red,Blue'])
    // Both runs pass over the taken number. (The parent row lock itself is proven by "the generator waits for the parent row" above.)
    await product({ sku: `${parent.sku}-01`, name: 'Unrelated' })
    const results = await Promise.all([generate(parent.id), generate(parent.id)])
    assert.equal(results[0]!.created + results[1]!.created, 8)
    assert.deepEqual(results.map((r) => r.created + r.skipped), [8, 8])
    const names = (await childrenOf(parent.id)).map((c) => c.name)
    assert.deepEqual([names.length, new Set(names).size], [8, 8])
  }
})

test('bulk delete skips a product another table holds, whole, and deletes and logs the others', { skip: !RUN }, async () => {
  const first = await stocked()
  const held = await stocked()
  const last = await stocked()
  await kitUsing(held.id)
  const result = await w.actions.bulkDeleteProducts([first.id, held.id, last.id])
  assert.deepEqual(result, { deleted: 2, skipped: [{ sku: held.sku, reason: 'in use' }] })
  await assertWhole(held.id)
  assert.equal(await w.db.product.count({ where: { id: { in: [first.id, last.id] } } }), 0)
  assert.deepEqual(await Promise.all([first.id, held.id, last.id].map(deletionLogs)), [1, 0, 1])
})

test('variant delete of a component is refused and leaves the variant whole', { skip: !RUN }, async () => {
  const parent = await product({ type: 'VARIABLE' })
  const variant = await stocked({ parentId: parent.id, type: 'VARIANT' })
  await kitUsing(variant.id)
  const result = await w.actions.deleteOrDeactivateVariant(variant.id)
  assert.equal(result.action, 'error')
  assert.match(result.error!, /in use/)
  await assertWhole(variant.id)
  assert.equal(await deletionLogs(variant.id), 0)
})

test('any other failure leaves that product whole, and the rest are still deleted', { skip: !RUN }, async () => {
  const broken = await stocked()
  const other = await stocked()
  const name = `vd_refuse_${broken.sku.toLowerCase()}`
  await w.db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by test'; END $$`)
  await w.db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE DELETE ON products FOR EACH ROW WHEN (OLD.id = '${broken.id}') EXECUTE FUNCTION ${name}()`)
  const errors = mock.method(console, 'error', () => {})
  try {
    assert.deepEqual(await w.actions.bulkDeleteProducts([broken.id, other.id]), { deleted: 1, skipped: [{ sku: broken.sku, reason: 'could not be deleted' }] })
    await assertWhole(broken.id)
    const parent = await product({ type: 'VARIABLE' })
    await w.db.product.update({ where: { id: broken.id }, data: { parentId: parent.id, type: 'VARIANT' } })
    assert.equal((await w.actions.deleteOrDeactivateVariant(broken.id)).action, 'error')
    await assertWhole(broken.id)
  } finally {
    errors.mock.restore()
    await w.db.$executeRawUnsafe(`DROP TRIGGER ${name} ON products`)
    await w.db.$executeRawUnsafe(`DROP FUNCTION ${name}()`)
  }
})

type Tx = Parameters<Parameters<Awaited<ReturnType<typeof world>>['db']['$transaction']>[0]>[0]

/** Runs `remove` while a sync that has linked the product is still uncommitted, and commits once the delete waits on it. */
async function whileLinking<T>(link: (tx: Tx) => Promise<unknown>, remove: () => Promise<T>): Promise<T> {
  let pending!: Promise<T>
  await w.db.$transaction(async (tx) => {
    await link(tx)
    const holderPid = await backendPid(tx)
    pending = remove()
    await waitUntilParkedBehind(w.db, { holderPid, waitingOn: /products/i, describe: 'product delete' })
  }, { timeout: 30_000 })
  return pending
}

const LINKS: Array<[string, (tx: Tx, id: string) => Promise<unknown>]> = [
  ['WooCommerce id', (tx, id) => tx.product.update({ where: { id }, data: { externalProductId: BigInt(Date.now()) } })],
  ['link row', (tx, id) => tx.shoppingProductLink.create({ data: { productId: id, connector: 'woocommerce', externalProductId: id } })],
]
for (const [kind, link] of LINKS) {
  test(`a ${kind} committed while the delete runs is seen, by both delete paths`, { skip: !RUN }, async () => {
    const simple = await stocked()
    assert.deepEqual(await whileLinking((tx) => link(tx, simple.id), () => w.actions.bulkDeleteProducts([simple.id])), { deleted: 0, skipped: [{ sku: simple.sku, reason: 'linked to WooCommerce' }] })
    await assertWhole(simple.id)

    const parent = await product({ type: 'VARIABLE' })
    const variant = await stocked({ parentId: parent.id, type: 'VARIANT' })
    const result = await whileLinking((tx) => link(tx, variant.id), () => w.actions.deleteOrDeactivateVariant(variant.id))
    assert.match(result.error ?? '', /linked to WooCommerce/)
    await assertWhole(variant.id)
  })
}
