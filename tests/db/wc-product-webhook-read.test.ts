import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * A product webhook body built in a shopper's request carries that shopper's currency and WooCommerce's own variation title.
 * Drives the real webhook and import against Postgres: IMS must hold what the REST read says.
 *
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/wc-product-webhook-read.test.ts would have been skipped')
}

const SETTINGS = ['wc_url', 'wc_sync_product_enabled', 'wc_sync_product_direction', 'wc_product_webhook_last_processed_at']

const store = { products: new Map<number, unknown>(), variations: new Map<number, unknown[]>(), reads: [] as string[] }

mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string, params: Record<string, string> = {}) => {
      store.reads.push(path)
      const variations = /^\/products\/(\d+)\/variations$/.exec(path)
      if (variations) return { data: (params.page ?? '1') === '1' ? store.variations.get(Number(variations[1])) ?? [] : [], totalPages: 1, totalItems: 0 }
      const one = /^\/products\/(\d+)$/.exec(path)
      return { data: one ? store.products.get(Number(one[1])) ?? null : [], totalPages: 1, totalItems: 0 }
    },
    wcPut: async () => ({ data: null }),
    wcPost: async () => ({ data: null }),
    MAX_WC_PAGE_WALK_PAGES: 1000,
    describeUnendedWcPageWalk: () => 'unended walk',
  },
})

test('a product webhook imports the shop read, not the delivered price or name', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const [current] = await db.$queryRaw<Array<{ n: string }>>`SELECT current_database()::text AS n`
  if (/^(postgres|template|pg_)|onetwo3d|onetwoinventory|prod|live/i.test(current!.n) || !/scratch|_ci$|_test$/i.test(current!.n)) {
    throw new Error(`refusing to run against database "${current!.n}": it is not a scratch/CI database`)
  }
  const { processWcWebhookPayload } = await import('@/lib/connectors/woocommerce/webhooks')

  const RUN = `WHR-${process.pid}-${randomUUID().slice(0, 8)}`
  const wcId = 1_700_000_000 + randomInt(100_000_000)
  const saved = await db.setting.findMany({ where: { key: { in: SETTINGS } }, select: { key: true, value: true } })
  await db.setting.deleteMany({ where: { key: { in: SETTINGS } } })
  await db.setting.create({ data: { key: 'wc_url', value: 'https://shop.example.com' } })
  t.after(async () => {
    const ids = (await db.product.findMany({ where: { sku: { startsWith: RUN } }, select: { id: true } })).map((p) => p.id)
    await db.activityLog.deleteMany({ where: { OR: [{ entityId: { in: ids } }, { description: { contains: RUN } }] } })
    await db.shoppingSyncLog.deleteMany({ where: { entityId: { in: ids } } })
    await db.productOption.deleteMany({ where: { productId: { in: ids } } })
    await db.product.deleteMany({ where: { parentId: { in: ids } } })
    await db.product.deleteMany({ where: { id: { in: ids } } })
    await db.setting.deleteMany({ where: { key: { in: SETTINGS } } })
    for (const row of saved) await db.setting.create({ data: row })
  })

  const common = {
    description: '', short_description: '', sale_price: '', weight: '', dimensions: { length: '', width: '', height: '' },
    images: [], categories: [], meta_data: [], global_unique_id: '', status: 'publish', date_modified_gmt: '2026-11-14T09:00:00',
  }
  const variation = (n: number, colour: string, price: string) => ({
    ...common, id: wcId + n, sku: `${RUN}-${n}`, regular_price: price, attributes: [{ id: 1, name: 'Colour', option: colour }],
  })
  const parent = {
    ...common, id: wcId, sku: RUN, name: `${RUN} Nozzle`, type: 'variable', regular_price: '', variations: [wcId + 1, wcId + 2],
    attributes: [{ id: 1, name: 'Colour', position: 0, visible: true, variation: true, options: ['Red', 'Blue'] }],
  }
  store.products.set(wcId, parent)
  store.variations.set(wcId, [variation(1, 'Red', '163.29'), variation(2, 'Blue', '232.46')])

  /** The body WooCommerce builds in a shopper's request: another currency, its own variation title. */
  const body = (n: number, price: string) => ({
    ...common, id: wcId + n, parent_id: wcId, sku: `${RUN}-${n}`, type: 'variation', name: `${RUN} Nozzle - Shop title`,
    regular_price: price, price, attributes: [], variations: [],
  })

  const receivedAt = new Date(Date.now() - 5_000)
  for (const payload of [body(1, '199.95'), body(2, '284.64')]) {
    const response = await processWcWebhookPayload({ resource: 'products', topic: 'product.updated', payload, originAttestation: 'store:shop.example.com', receivedAt })
    assert.equal(response.status, 200, await response.clone().text())
  }

  const rows = await db.product.findMany({ where: { sku: { startsWith: `${RUN}-` } }, orderBy: { sku: 'asc' }, select: { name: true, type: true, salesPriceBase: true } })
  assert.deepEqual(rows.map((row) => [row.name, row.type, Number(row.salesPriceBase)]), [
    [`${RUN} Nozzle — Red`, 'VARIANT', 163.29],
    [`${RUN} Nozzle — Blue`, 'VARIANT', 232.46],
  ])
  assert.equal(store.reads.filter((path) => path === `/products/${wcId}`).length, 1, 'one read serves both deliveries')
})
