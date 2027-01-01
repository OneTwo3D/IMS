import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * The fields of the printed product label: what the WooCommerce import stores, the origin provenance the database keeps, and what
 * the scanner's product card answers. Drives the real import against Postgres. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-label-fields.test.ts would have been skipped')
}

const variations = new Map<number, unknown[]>()

const session = async () => ({ user: { id: null, role: 'ADMIN' } })
mock.module('@/lib/auth/server', {
  namedExports: { requirePermission: session, requireFreshPermission: session, requireInternalUser: session, requireAuth: session, requireRole: session, requireApiAuth: session, freshAuthFailureResult: () => null },
})

mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string, params: Record<string, string> = {}) => {
      const match = /^\/products\/(\d+)\/variations$/.exec(path)
      return { data: match && (params.page ?? '1') === '1' ? variations.get(Number(match[1])) ?? [] : [], totalPages: 1, totalItems: 0 }
    },
    wcPut: async () => { throw new Error('the import writes nothing to the shop') },
    wcPost: async () => { throw new Error('the import writes nothing to the shop') },
    MAX_WC_PAGE_WALK_PAGES: 1000,
    describeUnendedWcPageWalk: () => 'unended walk',
  },
})

test('product label fields', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { syncWcProductToIms } = await import('@/lib/connectors/woocommerce/sync/product-sync')
  const { loadProductCards } = await import('@/lib/mobile/dto')

  const RUN = `LBL-${process.pid}-${randomUUID().slice(0, 8)}`
  t.after(async () => {
    const ids = (await db.product.findMany({ where: { sku: { startsWith: RUN } }, select: { id: true } })).map((p) => p.id)
    await db.activityLog.deleteMany({ where: { entityId: { in: ids } } })
    await db.shoppingSyncLog.deleteMany({ where: { entityId: { in: ids } } })
    await db.productOption.deleteMany({ where: { productId: { in: ids } } })
    await db.product.deleteMany({ where: { parentId: { in: ids } } })
    await db.product.deleteMany({ where: { id: { in: ids } } })
  })

  const maker = (manufacturer: string, city: string) => [
    { id: 1, name: 'Manufacturer', slug: 'pa_manufacturer', position: 0, visible: true, variation: false, options: [manufacturer] },
    { id: 2, name: 'Manufacturer City', slug: 'pa_manufacturer-city', position: 1, visible: true, variation: false, options: [city] },
  ]
  const shop = (sku: string, wcId: number, extra: Record<string, unknown> = {}) => ({
    id: wcId, sku, name: sku, type: 'simple', status: 'publish', description: '', short_description: '', regular_price: '10', sale_price: '',
    weight: '', dimensions: { length: '', width: '', height: '' }, images: [], categories: [], attributes: [] as unknown, meta_data: [],
    variations: [] as number[], global_unique_id: '', date_modified_gmt: '2026-11-14T09:00:00', ...extra,
  })
  const newId = () => 1_600_000_000 + randomInt(90_000_000)
  const sync = async (payload: unknown) => assert.equal((await syncWcProductToIms(payload as never)).success, true)
  const row = (sku: string) => db.product.findUniqueOrThrow({ where: { sku } })
  const label = async (sku: string) => (await loadProductCards([(await row(sku)).id]))[0]!.label
  const provenance = async (sku: string) => {
    const p = await row(sku)
    return [p.countryOfOrigin, p.countryOfOriginStandIn]
  }

  await t.test('a new product without a shop origin stores the stand-in, which the label does not state', async () => {
    const sku = `${RUN}-a`
    const wcId = newId()
    await sync(shop(sku, wcId, { attributes: maker('Acme', 'Brno') }))
    assert.deepEqual(await provenance(sku), ['CN', true])
    assert.deepEqual(await label(sku), { countryOfOrigin: null, manufacturer: 'Acme', manufacturerCity: 'Brno' })

    // The shop says China: the same stored value, now a real one.
    await sync(shop(sku, wcId, { attributes: maker('Acme', 'Brno'), customs_country_of_origin: 'CN' }))
    assert.deepEqual(await provenance(sku), ['CN', false])
    assert.equal((await label(sku)).countryOfOrigin, 'China')

    // A later answer without an origin keeps it as it is.
    await sync(shop(sku, wcId, { attributes: maker('Acme', 'Brno') }))
    assert.deepEqual(await provenance(sku), ['CN', false])
  })

  await t.test('manufacturer: kept on an answer without attributes, from a translation not read, cleared on a complete answer', async () => {
    const sku = `${RUN}-b`
    const wcId = newId()
    await sync(shop(sku, wcId, { attributes: maker('Acme', 'Brno') }))
    await sync(shop(sku, wcId, { attributes: undefined }))
    assert.equal((await row(sku)).manufacturer, 'Acme')
    await sync(shop(sku, wcId, { attributes: maker('Autre', 'Lyon'), lang: 'fr' }))
    assert.equal((await row(sku)).manufacturer, 'Acme')
    await sync(shop(sku, wcId))
    assert.deepEqual([(await row(sku)).manufacturer, (await row(sku)).manufacturerCity], [null, null])
  })

  await t.test('a row from before provenance is settled by the next import', async () => {
    const sku = `${RUN}-c`
    const wcId = newId()
    await db.product.create({ data: { sku, name: sku, type: 'SIMPLE', countryOfOrigin: 'CN', externalProductId: BigInt(wcId) } })
    assert.equal((await label(sku)).countryOfOrigin, null)
    await sync(shop(sku, wcId))
    assert.deepEqual(await provenance(sku), ['CN', true])
  })

  await t.test('any write that changes the origin makes it a real one; writing the same value does not', async () => {
    const sku = `${RUN}-d`
    const { id } = await db.product.create({ data: { sku, name: sku, type: 'SIMPLE', countryOfOrigin: 'CN', countryOfOriginStandIn: true } })
    await db.product.update({ where: { id }, data: { countryOfOrigin: 'CN', name: `${sku} saved` } })
    assert.deepEqual(await provenance(sku), ['CN', true])
    await db.product.update({ where: { id }, data: { countryOfOrigin: 'DE' } })
    assert.deepEqual(await provenance(sku), ['DE', false])
    await db.product.update({ where: { id }, data: { countryOfOrigin: 'CN' } })
    assert.deepEqual(await provenance(sku), ['CN', false])
  })

  await t.test('a variant takes what it lacks from its parent, field by field, a stand-in origin included', async () => {
    const sku = `${RUN}-v`
    const wcId = newId()
    const variation = (id: number, suffix: string, extra: Record<string, unknown> = {}) => ({
      id, sku: `${sku}-${suffix}`, status: 'publish', description: '', regular_price: '10', sale_price: '', weight: '',
      dimensions: { length: '', width: '', height: '' }, attributes: [], meta_data: [], date_modified_gmt: '2026-11-14T09:00:00', ...extra,
    })
    variations.set(wcId, [variation(wcId + 1, '1'), variation(wcId + 2, '2', { customs_country_of_origin: 'DE' })])
    await sync(shop(sku, wcId, { type: 'variable', variations: [wcId + 1, wcId + 2], attributes: maker('Acme', 'Brno') }))
    assert.deepEqual(await provenance(`${sku}-1`), ['CN', true])
    assert.deepEqual(await provenance(`${sku}-2`), ['DE', false])
    assert.deepEqual(await label(`${sku}-1`), { countryOfOrigin: null, manufacturer: 'Acme', manufacturerCity: 'Brno' })
    assert.deepEqual(await label(`${sku}-2`), { countryOfOrigin: 'Germany', manufacturer: 'Acme', manufacturerCity: 'Brno' })

    // The parent's real origin fills a variant that holds only the stand-in; a variant's own value wins.
    await db.product.update({ where: { sku }, data: { countryOfOrigin: 'FR' } })
    await db.product.update({ where: { sku: `${sku}-2` }, data: { manufacturer: 'Own' } })
    assert.deepEqual(await label(`${sku}-1`), { countryOfOrigin: 'France', manufacturer: 'Acme', manufacturerCity: 'Brno' })
    assert.deepEqual(await label(`${sku}-2`), { countryOfOrigin: 'Germany', manufacturer: 'Own', manufacturerCity: 'Brno' })
    // The product page is told the same origin as the label.
    const { getProduct } = await import('@/app/actions/products')
    const page = await getProduct((await row(`${sku}-1`)).id)
    assert.deepEqual([page!.countryOfOrigin, page!.originStandIn, page!.labelOrigin], ['CN', true, 'France'])
  })
})
