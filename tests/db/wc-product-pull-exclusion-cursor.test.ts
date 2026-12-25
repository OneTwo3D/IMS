import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * A SKU put on the never-create list DURING a product pull and taken off again before it ends was skipped by that pull, so the pull must
 * not write its cursors over the reset the removal made. Drives the real pull against Postgres.
 *
 * GATED on RUN_DB_RETENTION_TESTS with the REQUIRE_DB_RETENTION_TESTS tripwire (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error(
    'REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in '
    + 'tests/db/wc-product-pull-exclusion-cursor.test.ts would have been skipped. Fix the invocation (npm run test:db).',
  )
}

const EXCLUDED = 'wc_product_pull_excluded_skus'
const CURSORS = ['last_wc_product_sync_at', 'last_wc_product_reconcile_at']

/** What the store serves for the current run, and what the operator does while it is being read. */
const store = {
  products: [] as unknown[],
  variations: [] as unknown[],
  served: false,
  onFirstPage: async () => {},
  onLaterPage: async () => {},
}

mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string, params: Record<string, string> = {}) => {
      if (/\/variations$/.test(path)) {
        const data = params.page === '1' ? store.variations : []
        return { data, totalPages: 1, totalItems: store.variations.length }
      }
      if (path !== '/products') return { data: [], totalPages: 1, totalItems: 0 }
      if (!store.served) {
        store.served = true
        await store.onFirstPage()
        return { data: store.products, totalPages: 1, totalItems: store.products.length }
      }
      await store.onLaterPage()
      return { data: [], totalPages: 1, totalItems: 0 }
    },
    wcPut: async () => ({ data: null }),
    MAX_WC_PAGE_WALK_PAGES: 1000,
    describeUnendedWcPageWalk: () => 'unended walk',
  },
})

async function getDb() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const db = (await import('../../lib/db')).db
  const [row] = await db.$queryRaw<Array<{ n: string }>>`SELECT current_database()::text AS n`
  if (/^(postgres|template|pg_)|onetwo3d|onetwoinventory|prod|live/i.test(row!.n) || !/scratch|_ci$|_test$/i.test(row!.n)) {
    throw new Error(`refusing to run against database "${row!.n}": it is not a scratch/CI database`)
  }
  return db
}

async function setExcluded(value: string) {
  const db = await getDb()
  await db.setting.upsert({ where: { key: EXCLUDED }, create: { key: EXCLUDED, value }, update: { value } })
}

function wooProduct(sku: string, extra: Record<string, unknown> = {}) {
  return {
    id: 900_000 + Math.floor(Math.random() * 90_000), sku, name: sku, type: 'simple', status: 'publish', description: '',
    short_description: '', regular_price: '10.00', sale_price: '', weight: '', dimensions: { length: '', width: '', height: '' },
    images: [], attributes: [], categories: [], meta_data: [], variations: [], global_unique_id: '',
    date_modified_gmt: '2026-11-14T09:00:00', ...extra,
  }
}

/** One reconcile, during which `sku` is added to the list and, unless `keepListed`, removed again the way the settings save does it. */
async function pullWithListChange(sku: string, keepListed: boolean) {
  const { syncAllWcProducts } = await import('../../lib/connectors/woocommerce/sync/product-sync')
  const db = await getDb()
  store.served = false
  store.onFirstPage = () => setExcluded(sku)
  store.onLaterPage = async () => {
    if (keepListed) return
    await setExcluded('')
    await db.setting.deleteMany({ where: { key: { in: CURSORS } } })
  }
  const result = await syncAllWcProducts({ mode: 'reconcile' })
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.permanentErrors, [])
  return db.setting.findMany({ where: { key: { in: CURSORS } } })
}

async function scenario(fn: (tag: string) => Promise<void>) {
  const db = await getDb()
  const keys = [EXCLUDED, ...CURSORS]
  const saved = await db.setting.findMany({ where: { key: { in: keys } }, select: { key: true, value: true } })
  await db.setting.deleteMany({ where: { key: { in: keys } } })
  const tag = `XCL-${randomUUID().slice(0, 8)}`
  try {
    await fn(tag)
  } finally {
    store.products = []
    store.variations = []
    await db.setting.deleteMany({ where: { key: { in: keys } } })
    for (const row of saved) await db.setting.create({ data: row })
    await db.product.deleteMany({ where: { sku: { startsWith: tag }, parentId: { not: null } } })
    await db.product.deleteMany({ where: { sku: { startsWith: tag } } })
  }
}

test('a parent SKU added and removed during one pull leaves both cursors unwritten', { skip }, async () => {
  await scenario(async (tag) => {
    store.products = [wooProduct(tag)]
    assert.deepEqual(await pullWithListChange(tag, false), [])
    assert.equal(await (await getDb()).product.count({ where: { sku: tag } }), 0, 'the pull did skip it')
  })
})

test('a variation SKU added and removed during one pull leaves both cursors unwritten', { skip }, async () => {
  await scenario(async (tag) => {
    const variation = `${tag}-V1`
    store.products = [wooProduct(tag, { type: 'variable', variations: [990_001] })]
    store.variations = [{
      id: 990_001, sku: variation, status: 'publish', regular_price: '5.00', sale_price: '', description: '', weight: '',
      dimensions: { length: '', width: '', height: '' }, images: [], attributes: [], meta_data: [], global_unique_id: '',
    }]
    assert.deepEqual(await pullWithListChange(variation, false), [])
    const db = await getDb()
    assert.equal(await db.product.count({ where: { sku: variation } }), 0, 'the pull did skip it')
    assert.equal(await db.product.count({ where: { sku: tag } }), 1)
  })
})

test('a SKU still on the list when the pull ends does not hold the cursors', { skip }, async () => {
  await scenario(async (tag) => {
    store.products = [wooProduct(tag)]
    assert.equal((await pullWithListChange(tag, true)).length, 2)
  })
})
