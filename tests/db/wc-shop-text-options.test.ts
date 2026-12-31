import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * A product option's name is its key. An import that cleans the shop's text must find the row an earlier import stored under
 * the shop's encoded spelling: it is renamed, never doubled. Against a real database; every assertion is scoped to this run.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/wc-shop-text-options.test.ts would have been skipped')
}

mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    // A variable product with no variation to write: the options of the parent are what is under test.
    wcFetch: async () => ({ data: [], totalPages: 1, totalItems: 0, totalItemsPresent: false, error: undefined }),
    wcPut: async () => { throw new Error('the shop is only read') },
    wcPost: async () => { throw new Error('the shop is only read') },
  },
})

test('an option stored under the shop\'s encoded name is matched after cleaning: renamed, never doubled', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { syncWcProductToIms } = await import('@/lib/connectors/woocommerce/sync/product-sync')

  const sku = `OPT-${randomUUID().slice(0, 8)}`
  const parent = await db.product.create({ data: { sku, name: 'Fan', type: 'VARIABLE' } })
  t.after(async () => {
    await db.activityLog.deleteMany({ where: { entityId: parent.id } })
    await db.shoppingSyncLog.deleteMany({ where: { entityId: parent.id } })
    await db.productSyncMark.deleteMany({ where: { productId: parent.id } })
    await db.product.deleteMany({ where: { id: parent.id } })
  })

  const RAW = 'Gr&ouml;&szlig;e &amp; Farbe'
  const CLEAN = 'Größe & Farbe'
  const shopId = randomInt(100_000_000, 2_000_000_000)
  const pull = async (shopName: string) => {
    const result = await syncWcProductToIms({
      id: shopId, sku, name: 'Fan', type: 'variable', status: 'publish', description: '', short_description: '',
      regular_price: '', sale_price: '', weight: '', dimensions: { length: '', width: '', height: '' }, images: [], categories: [], meta_data: [],
      variations: [1], attributes: [{ id: 1, name: shopName, position: 0, visible: true, variation: true, options: ['2&nbsp;m', '<b>5 m</b>'] }],
    } as unknown as Parameters<typeof syncWcProductToIms>[0])
    assert.equal(result.success, true, result.error)
  }
  const rows = () => db.productOption.findMany({ where: { productId: parent.id }, orderBy: { name: 'asc' }, select: { id: true, name: true, values: true } })

  // What an earlier import stored.
  const old = await db.productOption.create({ data: { productId: parent.id, name: RAW, values: '2&nbsp;m,5 m' } })
  await pull(RAW)
  assert.deepEqual(await rows(), [{ id: old.id, name: CLEAN, values: '2 m,5 m' }], 'the same row, renamed, with cleaned values')

  await pull(RAW)
  assert.deepEqual(await rows(), [{ id: old.id, name: CLEAN, values: '2 m,5 m' }], 'a second read matches it')

  // Both spellings present: the clean row stays, the encoded one goes.
  await db.productOption.create({ data: { productId: parent.id, name: RAW, values: 'x' } })
  await pull(RAW)
  assert.deepEqual(await rows(), [{ id: old.id, name: CLEAN, values: '2 m,5 m' }])
})
