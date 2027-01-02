import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * A draft shop product must not bring archived variants back, and the re-attempt of stored conflicts stops for a product that is
 * Archived in IMS and not published in the shop, and for its product webhook. Drives the real import, webhook and reconcile against Postgres.
 *
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/wc-product-draft-parent-archived.test.ts would have been skipped')
}

type Status = 'DRAFT' | 'ACTIVE' | 'EOL' | 'ARCHIVED'

const CONFLICTS = 'wc_product_permanent_conflicts'
const VERSION = 'wc_settings_version'
const SETTINGS = [CONFLICTS, VERSION, 'wc_product_conflict_overflow', 'last_wc_product_sync_at', 'last_wc_product_reconcile_at', 'wc_product_pull_excluded_skus', 'wc_url', 'wc_sync_product_enabled', 'wc_sync_product_direction']

/** What the shop serves: by id for a direct read, `walk` for the modified-after page walk. */
const store = {
  products: new Map<number, unknown>(),
  variations: new Map<number, unknown[]>(),
  errors: new Map<number, string>(),
  walk: [] as unknown[],
  walkServed: false,
  /** Runs while the shop answers a direct read. */
  onRead: null as null | (() => Promise<void>),
}

mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string, params: Record<string, string> = {}) => {
      const variations = /^\/products\/(\d+)\/variations$/.exec(path)
      if (variations) return { data: (params.page ?? '1') === '1' ? store.variations.get(Number(variations[1])) ?? [] : [], totalPages: 1, totalItems: 0 }
      const one = /^\/products\/(\d+)$/.exec(path)
      if (one) {
        await store.onRead?.()
        const error = store.errors.get(Number(one[1]))
        if (error) return { data: null, totalPages: 0, totalItems: 0, error }
        return { data: store.products.get(Number(one[1])) ?? null, totalPages: 1, totalItems: 1 }
      }
      if (path !== '/products' || store.walkServed) return { data: [], totalPages: 1, totalItems: 0 }
      store.walkServed = true
      return { data: store.walk, totalPages: 1, totalItems: store.walk.length }
    },
    wcPut: async () => ({ data: null }),
    wcPost: async () => ({ data: null }),
    MAX_WC_PAGE_WALK_PAGES: 1000,
    describeUnendedWcPageWalk: () => 'unended walk',
  },
})

test('a draft shop product and an archived IMS product', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const [current] = await db.$queryRaw<Array<{ n: string }>>`SELECT current_database()::text AS n`
  if (/^(postgres|template|pg_)|onetwo3d|onetwoinventory|prod|live/i.test(current!.n) || !/scratch|_ci$|_test$/i.test(current!.n)) {
    throw new Error(`refusing to run against database "${current!.n}": it is not a scratch/CI database`)
  }
  const { syncWcProductToIms, syncAllWcProducts } = await import('@/lib/connectors/woocommerce/sync/product-sync')

  const RUN = `DPA-${process.pid}-${randomUUID().slice(0, 8)}`
  const saved = await db.setting.findMany({ where: { key: { in: SETTINGS } }, select: { key: true, value: true } })
  await db.setting.deleteMany({ where: { key: { in: SETTINGS } } })
  t.after(async () => {
    const ids = (await db.product.findMany({ where: { sku: { startsWith: RUN } }, select: { id: true } })).map((p) => p.id)
    for (const id of ids) await db.integrationOutbox.deleteMany({ where: { connector: 'woocommerce', operation: 'product.status', payloadJson: { path: ['productId'], equals: id } } })
    await db.activityLog.deleteMany({ where: { OR: [{ entityId: { in: ids } }, { description: { contains: RUN } }] } })
    await db.shoppingSyncLog.deleteMany({ where: { OR: [{ entityId: { in: ids } }, { externalId: { in: wcIds.map(String) } }] } })
    await db.productOption.deleteMany({ where: { productId: { in: ids } } })
    await db.product.deleteMany({ where: { parentId: { in: ids } } })
    await db.product.deleteMany({ where: { id: { in: ids } } })
    await db.setting.deleteMany({ where: { key: { in: SETTINGS } } })
    for (const row of saved) await db.setting.create({ data: row })
  })

  const wcIds: number[] = []
  let serial = 0

  const wcVariation = (id: number, sku: string) => ({
    id, sku, status: 'publish', description: '', regular_price: '10', sale_price: '', weight: '',
    dimensions: { length: '', width: '', height: '' }, attributes: [], meta_data: [], date_modified_gmt: '2026-11-14T09:00:00',
  })

  /**
   * An IMS variable parent with one variation per [own, shown] pair, and its shop product (draft, every variation published).
   * `foreign` adds a shop variation whose SKU is another parent's child: a structure conflict.
   */
  async function family(options: { parent: Status; children: Status[]; foreign?: boolean; extra?: boolean }) {
    serial += 1
    const sku = `${RUN}-P${serial}`
    const wcId = 1_500_000_000 + randomInt(100_000_000)
    wcIds.push(wcId)
    const columns = (own: Status, shown: Status) => ({ ownLifecycleStatus: own, lifecycleStatus: shown, active: shown !== 'ARCHIVED' })
    const parent = await db.product.create({
      data: { sku, name: sku, type: 'VARIABLE', externalProductId: BigInt(wcId), ...columns(options.parent, options.parent) },
    })
    const variations: Array<ReturnType<typeof wcVariation>> = []
    for (const [index, own] of options.children.entries()) {
      const childSku = `${sku}-${index}`
      await db.product.create({
        data: {
          sku: childSku, name: childSku, type: 'VARIANT', parentId: parent.id, externalProductId: BigInt(wcId + 1 + index),
          ...columns(own, options.parent === 'ACTIVE' ? own : options.parent),
        },
      })
      variations.push(wcVariation(wcId + 1 + index, childSku))
    }
    if (options.extra) variations.push(wcVariation(wcId + 40, `${sku}-new`))
    if (options.foreign) {
      const other = await db.product.create({ data: { sku: `${sku}-other`, name: `${sku}-other`, type: 'VARIABLE', ownLifecycleStatus: 'ACTIVE' } })
      await db.product.create({ data: { sku: `${sku}-foreign`, name: `${sku}-foreign`, type: 'VARIANT', parentId: other.id, ownLifecycleStatus: 'ACTIVE' } })
      variations.push(wcVariation(wcId + 50, `${sku}-foreign`))
    }
    const shop = (status: string | undefined, name = sku) => ({
      id: wcId, sku, name, type: 'variable', status, description: '', short_description: '', regular_price: '', sale_price: '',
      weight: '', dimensions: { length: '', width: '', height: '' }, images: [], categories: [], attributes: [], meta_data: [],
      variations: variations.map((v) => v.id), global_unique_id: '', date_modified_gmt: '2026-11-14T09:00:00',
    })
    store.variations.set(wcId, variations)
    store.products.set(wcId, shop('draft'))
    return { sku, wcId, parent, shop }
  }

  /** "shown/own/active" of the parent and then every variation, by SKU. */
  const statuses = async (sku: string) => (await db.product.findMany({ where: { sku: { startsWith: sku } }, orderBy: { sku: 'asc' } }))
    .filter((row) => !/-(other|foreign)$/.test(row.sku))
    .map((row) => `${row.sku.slice(sku.length) || 'parent'} ${row.lifecycleStatus}/${row.ownLifecycleStatus}/${row.active ? 'on' : 'off'}`)

  const stored = async () => (JSON.parse((await db.setting.findUnique({ where: { key: CONFLICTS } }))?.value ?? '[]') as Array<{ id: number }>).map((e) => e.id)
  const inbox = (wcId: number) => db.shoppingSyncLog.count({ where: { connector: 'woocommerce', entityType: 'Product', status: 'QUARANTINED', externalId: String(wcId) } })

  /** One nightly reconcile that finds `walk` changed in the shop. The cursor is set, so stored conflicts are re-attempted. */
  async function reconcile(walk: unknown[] = []) {
    store.walk = walk
    store.walkServed = false
    await db.setting.upsert({ where: { key: 'last_wc_product_reconcile_at' }, create: { key: 'last_wc_product_reconcile_at', value: '2026-11-01T00:00:00.000Z' }, update: {} })
    const result = await syncAllWcProducts({ mode: 'reconcile' })
    assert.deepEqual(result.errors, [])
    return result
  }

  /** The state the nightly run starts from: the conflict recorded by a real import and its id on the re-attempt list. */
  async function bury(entry: { wcId: number; sku: string }, payload: unknown) {
    const first = await syncWcProductToIms(payload as never)
    assert.equal(first.permanent, true, JSON.stringify(first))
    assert.equal(await inbox(entry.wcId), 1)
    await db.setting.upsert({
      where: { key: CONFLICTS },
      create: { key: CONFLICTS, value: JSON.stringify([{ id: entry.wcId, sku: entry.sku, since: '2026-11-01T00:00:00.000Z', lastAttemptAt: null }]) },
      update: { value: JSON.stringify([{ id: entry.wcId, sku: entry.sku, since: '2026-11-01T00:00:00.000Z', lastAttemptAt: null }]) },
    })
  }

  await t.test('import: archived parent and variations (own or inherited) stay Archived under a draft shop parent', async () => {
    const own = await family({ parent: 'ARCHIVED', children: ['ARCHIVED', 'ARCHIVED'] })
    assert.equal((await syncWcProductToIms(own.shop('draft') as never)).success, true)
    assert.deepEqual(await statuses(own.sku), ['parent ARCHIVED/ARCHIVED/off', '-0 ARCHIVED/ARCHIVED/off', '-1 ARCHIVED/ARCHIVED/off'])

    const inherited = await family({ parent: 'ARCHIVED', children: ['ACTIVE', 'DRAFT'], extra: true })
    assert.equal((await syncWcProductToIms(inherited.shop('draft') as never)).success, true)
    // The own status of a hidden variation follows the shop's variation status; what it shows stays the parent's.
    assert.deepEqual(await statuses(inherited.sku), [
      'parent ARCHIVED/ARCHIVED/off', '-0 ARCHIVED/ACTIVE/off', '-1 ARCHIVED/ACTIVE/off', '-new ARCHIVED/ACTIVE/off',
    ])
  })

  await t.test('import: a draft shop parent hides published variations, new ones included', async () => {
    const f = await family({ parent: 'ACTIVE', children: ['ACTIVE'], extra: true })
    assert.equal((await syncWcProductToIms(f.shop('draft') as never)).success, true)
    assert.deepEqual(await statuses(f.sku), ['parent DRAFT/DRAFT/on', '-0 DRAFT/ACTIVE/on', '-new DRAFT/ACTIVE/on'])
  })

  await t.test('re-attempt: archived and not published is not imported and leaves the list and the inbox; publishing reports it again', async () => {
    for (const shopStatus of ['draft', 'private', 'trash']) {
      const f = await family({ parent: 'ARCHIVED', children: ['ARCHIVED'], foreign: true })
      await bury(f, f.shop(shopStatus))
      // A name the import would apply shows whether it ran.
      store.products.set(f.wcId, f.shop(shopStatus, `${f.sku} renamed`))

      const night = await reconcile()
      assert.equal(night.synced, 0)
      assert.deepEqual(await stored(), [], shopStatus)
      assert.equal(await inbox(f.wcId), 0, shopStatus)
      assert.equal((await db.product.findUniqueOrThrow({ where: { id: f.parent.id } })).name, f.sku, 'not imported')

      // Published again: the shop moved, so the walk brings it, and the conflict is reported and stored again.
      store.products.set(f.wcId, f.shop('publish'))
      const again = await reconcile([f.shop('publish')])
      assert.equal(again.permanentErrors.length, 1)
      assert.deepEqual(await stored(), [f.wcId])
      assert.equal(await inbox(f.wcId), 1)
      assert.deepEqual(await statuses(f.sku), ['parent ARCHIVED/ARCHIVED/off', '-0 ARCHIVED/ARCHIVED/off'])
      // Still published: it stays listed.
      await reconcile()
      assert.deepEqual(await stored(), [f.wcId])
      assert.equal(await inbox(f.wcId), 1)
      await db.setting.deleteMany({ where: { key: CONFLICTS } })
    }
  })

  await t.test('page walk: a draft edit of an archived product records no conflict; a published one is reported', async () => {
    for (const shopStatus of ['draft', 'private', 'trash']) {
      const f = await family({ parent: 'ARCHIVED', children: ['ARCHIVED'], foreign: true })
      const night = await reconcile([f.shop(shopStatus, `${f.sku} renamed`)])
      assert.deepEqual(night.permanentErrors, [], shopStatus)
      assert.equal(night.synced, 0)
      assert.equal(night.skipped, 1)
      assert.deepEqual(await stored(), [], shopStatus)
      assert.equal(await inbox(f.wcId), 0, shopStatus)
      assert.equal((await db.product.findUniqueOrThrow({ where: { id: f.parent.id } })).name, f.sku, 'not imported')

      const published = await reconcile([f.shop('publish')])
      assert.equal(published.permanentErrors.length, 1)
      assert.deepEqual(await stored(), [f.wcId])
      assert.equal(await inbox(f.wcId), 1)
      await db.setting.deleteMany({ where: { key: CONFLICTS } })
    }
  })

  const switchOffJobs = (productId: string) => db.integrationOutbox.count({ where: { connector: 'woocommerce', operation: 'product.status', payloadJson: { path: ['productId'], equals: productId } } })

  await t.test('page walk: an archived product published in the shop queues its switch-off and says so', async () => {
    await db.setting.upsert({ where: { key: 'wc_url' }, create: { key: 'wc_url', value: 'https://shop.example.com' }, update: { value: 'https://shop.example.com' } })
    const f = await family({ parent: 'ARCHIVED', children: ['ACTIVE'] })
    await reconcile([f.shop('publish')])
    assert.equal(await switchOffJobs(f.parent.id), 1)
    assert.equal(await db.activityLog.count({ where: { entityId: f.parent.id, action: 'archived_published_in_shop' } }), 1)
    assert.deepEqual(await statuses(f.sku), ['parent ARCHIVED/ARCHIVED/off', '-0 ARCHIVED/ACTIVE/off'])
  })

  await t.test('page walk: a draft product that is not archived is imported and reported', async () => {
    const f = await family({ parent: 'DRAFT', children: ['ACTIVE'], foreign: true })
    const night = await reconcile([f.shop('draft', `${f.sku} renamed`)])
    assert.equal(night.permanentErrors.length, 1)
    assert.equal(await inbox(f.wcId), 1)
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: f.parent.id } })).name, `${f.sku} renamed`, 'imported')
    await db.setting.deleteMany({ where: { key: CONFLICTS } })
  })

  /** The product webhook of the bound store, as the inbox processes it. The import reads the shop's CURRENT product, by default what the body says. */
  async function deliver(payload: unknown, shopNow: unknown = payload) {
    store.products.set((payload as { id: number }).id, shopNow)
    await db.setting.upsert({ where: { key: 'wc_url' }, create: { key: 'wc_url', value: 'https://shop.example.com' }, update: { value: 'https://shop.example.com' } })
    const { processWcWebhookPayload } = await import('@/lib/connectors/woocommerce/webhooks')
    const response = await processWcWebhookPayload({ resource: 'products', topic: 'product.updated', payload, originAttestation: 'store:shop.example.com' })
    assert.equal(response.status, 200, await response.clone().text())
  }
  /** A shop change made just now. The shop's time has no milliseconds, so one second ahead (capped to now by the import) is after every row already written. */
  const changedNow = <T extends object>(payload: T) => ({ ...payload, date_modified_gmt: new Date(Date.now() + 1000).toISOString().slice(0, 19) })
  const skipLogs = (sku: string) => db.activityLog.count({ where: { action: 'wc_product_webhook_import_skipped', description: { contains: sku } } })

  await t.test('webhook: a draft edit of an archived product is not imported and records no conflict; a published one is reported', async () => {
    for (const shopStatus of ['draft', 'private', 'trash']) {
      const f = await family({ parent: 'ARCHIVED', children: ['ARCHIVED'], foreign: true })
      await deliver(changedNow(f.shop(shopStatus, `${f.sku} renamed`)))
      assert.equal(await inbox(f.wcId), 0, shopStatus)
      assert.equal((await db.product.findUniqueOrThrow({ where: { id: f.parent.id } })).name, f.sku, 'not imported')
      assert.equal(await skipLogs(f.sku), 1)

      await deliver(changedNow(f.shop('publish')))
      assert.equal(await inbox(f.wcId), 1, 'published: reported')
      assert.equal(await switchOffJobs(f.parent.id), 1, 'published while Archived: switched off again')

      // A late delivery of a draft state from before the publish drops nothing: the shop is read, and it says published.
      await deliver(f.shop(shopStatus), changedNow(f.shop('publish')))
      assert.equal(await inbox(f.wcId), 1, 'late draft delivery')

      // Unpublished again since: the conflict goes.
      await deliver(changedNow(f.shop(shopStatus)))
      assert.equal(await inbox(f.wcId), 0, shopStatus)
    }
  })

  await t.test('webhook: a draft product that is not archived is imported and reported', async () => {
    const f = await family({ parent: 'DRAFT', children: ['ACTIVE'], foreign: true })
    await deliver(changedNow(f.shop('draft', `${f.sku} renamed`)))
    assert.equal(await inbox(f.wcId), 1)
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: f.parent.id } })).name, `${f.sku} renamed`, 'imported')
    assert.equal(await skipLogs(f.sku), 0)
  })

  await t.test('re-attempt: nothing is dropped when the shop could not be read', async () => {
    const f = await family({ parent: 'ARCHIVED', children: ['ARCHIVED'], foreign: true })
    await bury(f, f.shop('draft'))
    store.errors.set(f.wcId, 'WC API error: 503 unavailable')
    await reconcile()
    assert.deepEqual(await stored(), [f.wcId])
    assert.equal(await inbox(f.wcId), 1)
    store.errors.delete(f.wcId)
    // An answer that says nothing about the status is imported as before, never taken as "not published".
    store.products.set(f.wcId, f.shop(undefined))
    await reconcile()
    assert.deepEqual(await stored(), [f.wcId])
    assert.equal(await inbox(f.wcId), 1)
  })

  await t.test('re-attempt: a product that is not archived keeps its conflict', async () => {
    for (const parent of ['ACTIVE', 'DRAFT', 'EOL'] as const) {
      const f = await family({ parent, children: ['ACTIVE'], foreign: true })
      await bury(f, f.shop('draft'))
      store.products.set(f.wcId, f.shop('draft', `${f.sku} renamed`))
      await reconcile()
      assert.deepEqual(await stored(), [f.wcId], parent)
      assert.equal(await inbox(f.wcId), 1, parent)
      assert.equal((await db.product.findUniqueOrThrow({ where: { id: f.parent.id } })).name, `${f.sku} renamed`, 'imported')
      await db.setting.deleteMany({ where: { key: CONFLICTS } })
    }
  })

  await t.test('re-attempt: a product restored while the shop is being read keeps its conflict', async () => {
    const f = await family({ parent: 'ARCHIVED', children: ['ARCHIVED'], foreign: true })
    await bury(f, f.shop('draft'))
    let restored: Promise<unknown> | undefined
    store.onRead = async () => {
      store.onRead = null
      // Changed but not yet committed when the run looks at the row; committed while it waits.
      await new Promise<void>((ready) => {
        restored = db.$transaction(async (tx) => {
          await tx.product.update({ where: { id: f.parent.id }, data: { lifecycleStatus: 'DRAFT', ownLifecycleStatus: 'DRAFT', active: true } })
          ready()
          await new Promise((resolve) => setTimeout(resolve, 700))
        })
      })
    }
    await reconcile()
    await restored
    assert.deepEqual(await stored(), [f.wcId])
    assert.equal(await inbox(f.wcId), 1)
    await db.setting.deleteMany({ where: { key: CONFLICTS } })
  })

  await t.test('re-attempt: an answer read before the shop settings changed drops nothing', async () => {
    const f = await family({ parent: 'ARCHIVED', children: ['ARCHIVED'], foreign: true })
    await bury(f, f.shop('draft'))
    store.onRead = async () => {
      store.onRead = null
      await db.setting.upsert({ where: { key: VERSION }, create: { key: VERSION, value: 'changed' }, update: { value: 'changed' } })
    }
    await reconcile()
    assert.deepEqual(await stored(), [f.wcId])
    assert.equal(await inbox(f.wcId), 1)
    await db.setting.deleteMany({ where: { key: { in: [CONFLICTS, VERSION] } } })
  })

  await t.test('re-attempt: a failed look-up is that product\'s failure, and the run carries on', async () => {
    const f = await family({ parent: 'ARCHIVED', children: ['ARCHIVED'], foreign: true })
    await bury(f, f.shop('draft'))
    // Postgres refuses a NUL in a text value.
    store.products.set(f.wcId, { ...f.shop('draft'), sku: `${f.sku}\u0000x` })
    await reconcile()
    assert.deepEqual(await stored(), [f.wcId])
    assert.equal(await inbox(f.wcId), 1)
    await db.setting.deleteMany({ where: { key: CONFLICTS } })
  })
})
