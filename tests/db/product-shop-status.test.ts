import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * Archiving in IMS switches the product off in the shop (lib/products/shop-status.ts), through the real writers, the real
 * outbox rows and the real runner against a real database. Only the WooCommerce edge is a double: a shop that holds a
 * status per object and records every write. Every assertion is scoped to this run's own products.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-shop-status.test.ts would have been skipped')
}

type Status = 'DRAFT' | 'ACTIVE' | 'EOL' | 'ARCHIVED' | 'COMPONENT'
type ShopObject = { sku: string; status: string; date_modified_gmt: string }

const session = { user: { id: undefined as unknown as string, role: 'ADMIN', name: 'Test', email: 'shop-status@example.test' } }

/** The shop: objects by path. */
const shop = {
  objects: new Map<string, ShopObject>(),
  puts: [] as Array<{ path: string; body: unknown }>,
  putAnswer: null as null | { data: null; error: string; held?: true } | { data: { status: string }; error?: undefined },
  onGet: null as null | (() => Promise<void>),
  /** Answers a read of exactly this path with this error instead. */
  getErrors: new Map<string, string>(),
  gets: [] as string[],
  /** A write waits here before it is applied: a PUT still on the wire. */
  putGate: null as null | Promise<void>,
  putsStarted: 0,
  /** wcPut throws: before anything left, after it left and was applied, or after it left and was lost. */
  putThrows: null as null | 'unsent' | 'applied' | 'lost',
  clock: Date.parse('2026-01-01T00:00:00Z'),
}
function shopStamp(): string {
  shop.clock += 1000
  return new Date(shop.clock).toISOString().slice(0, 19)
}

mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('next/navigation', { namedExports: { redirect: (url: string) => { throw new Error(`REDIRECT ${url}`) } } })
mock.module('@/lib/shopping', {
  namedExports: {
    enqueueStockSync: async () => {},
    pushProductMetadata: async () => ({ success: true }),
    scheduleShoppingProductStatusPush: async (tx: never, productId: string) =>
      (await import('@/lib/connectors/woocommerce/sync/product-status-jobs')).scheduleWcProductStatus(tx, productId),
    // The post-commit attempt is left to the test, which drains explicitly.
    processShoppingProductStatusPushes: async () => ({}),
  },
})
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string, params?: { sku?: string; page?: string }) => {
      if (shop.onGet) await shop.onGet()
      shop.gets.push(params?.sku ? `${path}?sku` : path)
      const failure = shop.getErrors.get(params?.sku ? `${path}?sku` : path)
      if (failure) return { data: null, totalPages: 0, totalItems: 0, error: failure }
      const notFound = { data: null, totalPages: 0, totalItems: 0, error: 'WC API error: 404 woocommerce_rest_product_invalid_id Invalid ID.' }
      // The variations of a product that is not there.
      if (path.endsWith('/variations') && !shop.objects.has(path.slice(0, -'/variations'.length))) return notFound
      // The variations page a product import reads.
      if (path.endsWith('/variations') && !params?.sku) {
        const data = [...shop.objects].filter(([key]) => key.startsWith(`${path}/`)).map(([key, object]) => ({
          id: Number(key.split('/').pop()), ...object, description: '', regular_price: '', sale_price: '', weight: '',
          dimensions: { length: '', width: '', height: '' }, image: null, attributes: [], meta_data: [],
        }))
        return { data: (params?.page ?? '1') === '1' ? data : [], totalPages: 1, totalItems: data.length }
      }
      if (params?.sku) {
        const prefix = path === '/products' ? /^\/products\/\d+$/ : new RegExp(`^${path}/\\d+$`)
        const data = [...shop.objects].filter(([key, object]) => prefix.test(key) && object.sku === params.sku)
          .map(([key, object]) => ({ id: Number(key.split('/').pop()), ...object }))
        return { data, totalPages: 1, totalItems: data.length }
      }
      const object = shop.objects.get(path)
      return object ? { data: { ...object }, totalPages: 1, totalItems: 1 } : notFound
    },
    wcPut: async (path: string, body: { status: string }) => {
      if (shop.putAnswer) return shop.putAnswer
      if (shop.putThrows === 'unsent') throw new Error('credentials unreadable')
      // The real transport counts a write immediately before it dispatches it.
      const { noteRemoteWriteDispatched } = await import('@/lib/security/write-ledger')
      noteRemoteWriteDispatched('PUT')
      shop.putsStarted += 1
      if (shop.putGate) await shop.putGate
      if (shop.putThrows === 'lost') throw new Error('socket hang up')
      const object = shop.objects.get(path)
      if (!object) return { data: null, error: 'WC API PUT error: 404 not found' }
      shop.puts.push({ path, body })
      object.status = body.status
      object.date_modified_gmt = shopStamp()
      if (shop.putThrows === 'applied') throw new Error('socket hang up')
      return { data: { ...object } }
    },
    wcPost: async () => ({ data: null, error: null }),
  },
})

test('archiving in IMS switches the product off in the shop', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const auth = await import('@/lib/auth/server')
  mock.module('@/lib/auth/server', {
    namedExports: { ...auth, ...Object.fromEntries(Object.keys(auth).filter((k) => k.startsWith('require')).map((k) => [k, async () => session])) },
  })
  const dispatch = await import('@/lib/domain/wms/product-sync-dispatch')
  mock.module('@/lib/domain/wms/product-sync-dispatch', {
    namedExports: { ...dispatch, isAnyWmsConnectorEnabled: async () => false, scheduleWmsProductSync: () => undefined, syncWmsProductNow: async () => undefined },
  })
  const { db } = await import('@/lib/db')
  const { updateProduct, bulkDeactivateProducts } = await import('@/app/actions/products')
  const { syncWcProductToIms } = await import('@/lib/connectors/woocommerce/sync/product-sync')
  const { processWcProductStatusJobs } = await import('@/lib/connectors/woocommerce/sync/product-status-jobs')
  const { archiveExhaustedEolProducts } = await import('@/lib/domain/inventory/product-lifecycle-archive')
  const { createProductCsvStore } = await import('@/lib/products/csv-roundtrip/store')

  const { INTEGRATION_PLUGIN_SETTING_KEYS: PLUGIN_SETTING_KEYS } = await import('@/lib/integration-plugin-keys')
  const RUN = `SS-${process.pid}-${randomUUID().slice(0, 8)}`
  const SETTINGS = { wc_url: 'https://shop.example.test', wc_sync_product_enabled: 'true', wc_sync_product_direction: 'from_wc', [PLUGIN_SETTING_KEYS.woocommerce]: 'true' }
  const before = await db.setting.findMany({ where: { key: { in: Object.keys(SETTINGS) } } })
  async function setting(key: string, value: string) {
    await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  }
  for (const [key, value] of Object.entries(SETTINGS)) await setting(key, value)
  const warehouses = await Promise.all([1, 2].map((n) => db.warehouse.create({ data: { code: `${RUN}-W${n}`, name: `${RUN}-W${n}`, type: 'STANDARD' } })))

  const own = () => db.product.findMany({ where: { sku: { startsWith: RUN } }, select: { id: true } })
  const myJobs = async () => {
    const ids = (await own()).map((p) => p.id)
    return (await db.integrationOutbox.findMany({ where: { connector: 'woocommerce', operation: 'product.status' }, orderBy: { createdAt: 'asc' } }))
      .filter((row) => ids.includes((row.payloadJson as { productId: string }).productId))
  }
  /** Run this file's queued jobs now, whatever their back-off says. */
  async function drain() {
    const ids = (await own()).map((p) => p.id)
    for (const row of await myJobs()) {
      if (row.status === 'RETRYABLE_FAILED') await db.integrationOutbox.update({ where: { id: row.id }, data: { nextAttemptAt: null } })
    }
    return processWcProductStatusJobs({ productIds: ids, limit: 100 })
  }

  t.after(async () => {
    const ids = (await own()).map((p) => p.id)
    const jobs = await myJobs()
    await db.integrationOutbox.deleteMany({ where: { id: { in: jobs.map((j) => j.id) } } })
    const byProduct = { productId: { in: ids } }
    await db.activityLog.deleteMany({ where: { OR: [{ entityId: { in: ids } }, { description: { contains: RUN } }] } })
    await db.shoppingSyncLog.deleteMany({ where: { entityId: { in: ids } } })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { parentId: { in: ids } } })
    await db.product.deleteMany({ where: { id: { in: ids } } })
    await db.warehouse.deleteMany({ where: { id: { in: warehouses.map((w) => w.id) } } })
    await db.setting.deleteMany({ where: { key: { in: Object.keys(SETTINGS) } } })
    for (const row of before) await db.setting.create({ data: { key: row.key, value: row.value } })
  })

  let serial = 0
  const wcBase = randomInt(1_000_000, 8_000_000) * 100
  /** A simple product linked to a shop product that is published there. */
  async function simple(status: Status = 'ACTIVE', shopStatus = 'publish') {
    serial += 1
    const wcId = wcBase + serial * 10
    const sku = `${RUN}-S${serial}`
    const product = await db.product.create({ data: { sku, name: sku, type: 'SIMPLE', lifecycleStatus: status, ownLifecycleStatus: status, externalProductId: BigInt(wcId) } })
    const path = `/products/${wcId}`
    shop.objects.set(path, { sku, status: shopStatus, date_modified_gmt: shopStamp() })
    return { id: product.id, sku, wcId, path }
  }
  async function family(...owns: Status[]) {
    const parent = await simple()
    await db.product.update({ where: { id: parent.id }, data: { type: 'VARIABLE' } })
    const children = []
    for (const [index, status] of owns.entries()) {
      const sku = `${parent.sku}-${index}`
      const wcId = parent.wcId + index + 1
      const product = await db.product.create({
        data: { sku, name: sku, type: 'VARIANT', parentId: parent.id, lifecycleStatus: status, ownLifecycleStatus: status, externalProductId: BigInt(wcId) },
      })
      const path = `${parent.path}/variations/${wcId}`
      shop.objects.set(path, { sku, status: 'publish', date_modified_gmt: shopStamp() })
      children.push({ id: product.id, sku, wcId, path })
    }
    return { parent, children }
  }

  /** The edit form. */
  async function setStatus(id: string, status: Status) {
    const p = await db.product.findUniqueOrThrow({ where: { id } })
    const form = new FormData()
    for (const [key, value] of Object.entries({ sku: p.sku, name: p.name, type: p.type, lifecycleStatus: status, stockUnit: p.stockUnit, parentId: p.parentId ?? '' })) form.set(key, value)
    await assert.rejects(() => updateProduct(id, {}, form), /REDIRECT/)
  }
  /** A shop import of one simple product, as the webhook or the poll would do it. */
  async function importShop(object: { sku: string; wcId: number; path: string }) {
    const state = shop.objects.get(object.path)!
    const result = await syncWcProductToIms({
      id: object.wcId, sku: object.sku, name: object.sku, type: 'simple', status: state.status, date_modified_gmt: state.date_modified_gmt,
      description: '', short_description: '', regular_price: '', sale_price: '', weight: '', dimensions: { length: '', width: '', height: '' },
      images: [], categories: [], attributes: [], meta_data: [], variations: [],
    } as never)
    assert.equal(result.success, true, JSON.stringify(result))
  }
  /** A shop import of a variable product with its variations. */
  async function importFamily(parent: { sku: string; wcId: number; path: string }, children: Array<{ wcId: number }>) {
    const state = shop.objects.get(parent.path)!
    const result = await syncWcProductToIms({
      id: parent.wcId, sku: parent.sku, name: parent.sku, type: 'variable', status: state.status, date_modified_gmt: state.date_modified_gmt,
      description: '', short_description: '', regular_price: '', sale_price: '', weight: '', dimensions: { length: '', width: '', height: '' },
      images: [], categories: [], attributes: [], meta_data: [], variations: children.map((child) => child.wcId),
    } as never)
    assert.equal(result.success, true, JSON.stringify(result))
  }
  const row = (id: string) => db.product.findUniqueOrThrow({ where: { id } })
  const shopStatus = (o: { path: string }) => shop.objects.get(o.path)!.status
  const changeByHand = (o: { path: string }, status: string) => {
    const object = shop.objects.get(o.path)!
    object.status = status
    object.date_modified_gmt = shopStamp()
  }
  const putsTo = (o: { path: string }) => shop.puts.filter((put) => put.path === o.path).map((put) => put.body)

  await t.test('Archived drafts the shop product with the status alone, and Active publishes it again', async () => {
    const p = await simple()
    await setStatus(p.id, 'ARCHIVED')
    assert.equal(shopStatus(p), 'publish', 'nothing is sent from inside the save')
    await drain()
    assert.deepEqual(putsTo(p), [{ status: 'draft' }])
    assert.ok((await row(p.id)).shopHiddenByImsAt, 'IMS remembers it set the draft')

    await importShop(p)
    assert.equal((await row(p.id)).lifecycleStatus, 'ARCHIVED')

    await setStatus(p.id, 'ACTIVE')
    await drain()
    assert.deepEqual(putsTo(p), [{ status: 'draft' }, { status: 'publish' }])
    assert.equal((await row(p.id)).shopHiddenByImsAt, null)
    assert.deepEqual((await myJobs()).filter((j) => (j.payloadJson as { productId: string }).productId === p.id).map((j) => j.status), ['SUCCEEDED', 'SUCCEEDED'])
  })

  await t.test('a product drafted in the shop by hand stays a draft when it comes back to Active', async () => {
    const p = await simple('ACTIVE', 'draft')
    await setStatus(p.id, 'ARCHIVED')
    await drain()
    await setStatus(p.id, 'ACTIVE')
    await drain()
    assert.deepEqual(putsTo(p), [])
    assert.equal(shopStatus(p), 'draft')
    assert.equal((await row(p.id)).shopHiddenByImsAt, null)
  })

  await t.test('End of life sends nothing', async () => {
    const p = await simple()
    await setStatus(p.id, 'EOL')
    await setStatus(p.id, 'DRAFT')
    await drain()
    assert.deepEqual(putsTo(p), [])
  })

  await t.test('a change made in the shop afterwards ends the IMS claim on it', async () => {
    const p = await simple()
    await setStatus(p.id, 'ARCHIVED')
    await drain()
    changeByHand(p, 'publish')
    await importShop(p)
    assert.equal((await row(p.id)).lifecycleStatus, 'ARCHIVED', 'publish does not undo an archive made in IMS')
    assert.equal((await row(p.id)).shopHiddenByImsAt, null)
    changeByHand(p, 'draft')
    await setStatus(p.id, 'ACTIVE')
    await drain()
    assert.deepEqual(putsTo(p), [{ status: 'draft' }])
    assert.equal(shopStatus(p), 'draft')
  })

  // Where the webshop's own rules meet the switch-off: an Archived product somebody publishes in the shop again is not shown by the webshop at any moment, and the shop is switched off again.
  await t.test('a republished Archived product stays off the webshop while the shop is switched off again', async () => {
    const { SHOWN_TO_PUBLIC } = await import('@/lib/domain/product-master/copy/shown')
    const { webshopStatus } = await import('@/lib/products/lifecycle')
    const p = await simple()
    await db.productPublication.create({ data: { productId: p.id, version: 1, snapshot: {}, snapshotHash: p.sku, publishedAt: new Date() } })
    const shown = async () => (await db.product.count({ where: { AND: [{ id: p.id }, SHOWN_TO_PUBLIC] } })) === 1
    assert.equal(await shown(), true, 'PRECONDITION')
    await setStatus(p.id, 'ARCHIVED')
    await drain()
    changeByHand(p, 'publish')
    await importShop(p)
    const after = await row(p.id)
    assert.deepEqual([after.lifecycleStatus, Boolean(webshopStatus(after).hidden), webshopStatus(after).sold, await shown()], ['ARCHIVED', true, false, false])
    await drain()
    assert.equal(shopStatus(p), 'draft', 'switched off in the shop again')
    assert.deepEqual(putsTo(p), [{ status: 'draft' }, { status: 'draft' }])
    // The publication itself is kept: Active shows the page again, unless a mark of the shop or of a person says otherwise.
    await setStatus(p.id, 'ACTIVE')
    assert.equal(await shown(), true)
    await drain()
  })

  await t.test('without an import, a hand publish seen at send time also ends the claim', async () => {
    const p = await simple()
    await setStatus(p.id, 'ARCHIVED')
    await drain()
    changeByHand(p, 'pending')
    await setStatus(p.id, 'ACTIVE')
    await drain()
    assert.equal(shopStatus(p), 'pending')
    assert.equal((await row(p.id)).shopHiddenByImsAt, null)
  })

  await t.test('while the republish waits, a shop import of the draft does not turn the product into Draft', async () => {
    const p = await simple()
    const published = { ...shop.objects.get(p.path)! }
    await setStatus(p.id, 'ARCHIVED')
    await drain()
    await setStatus(p.id, 'ACTIVE')
    await importShop(p)
    assert.equal((await row(p.id)).lifecycleStatus, 'ACTIVE')
    await drain()
    assert.equal(shopStatus(p), 'publish')

    // A delivery made before IMS's own write says nothing about the status now.
    await setStatus(p.id, 'ARCHIVED')
    await drain()
    const current = shop.objects.get(p.path)!
    shop.objects.set(p.path, published)
    await importShop(p)
    shop.objects.set(p.path, current)
    assert.ok((await row(p.id)).shopHiddenByImsAt, 'a stale publish does not clear the mark')
  })

  await t.test('a held write is kept without spending an attempt, and goes out later', async () => {
    const p = await simple()
    await setStatus(p.id, 'ARCHIVED')
    shop.putAnswer = { data: null, error: 'writes to WooCommerce are held on this installation', held: true }
    await drain()
    await drain()
    shop.putAnswer = null
    let job = (await myJobs()).at(-1)!
    assert.equal(job.status, 'RETRYABLE_FAILED')
    assert.equal(job.attempts, 0)
    assert.equal((await row(p.id)).shopHiddenByImsAt, null, 'nothing was sent, so nothing is claimed')

    await setting('wc_sync_product_enabled', 'false')
    await drain()
    await setting('wc_sync_product_enabled', 'true')
    job = (await myJobs()).at(-1)!
    assert.equal(job.attempts, 0)
    assert.match(job.lastError ?? '', /product sync is switched off/)
    assert.deepEqual(putsTo(p), [])

    await drain()
    assert.equal(shopStatus(p), 'draft')
    assert.equal((await myJobs()).at(-1)!.status, 'SUCCEEDED')
  })

  await t.test('repeated shop deliveries while product sync is off leave one open job, and a later change still goes out', async () => {
    await drain()
    const p = await simple()
    await setStatus(p.id, 'COMPONENT')
    await drain()
    const open = async () => (await myJobs()).filter((j) => (j.payloadJson as { productId: string }).productId === p.id && j.status !== 'SUCCEEDED')
    await setting('wc_sync_product_enabled', 'false')
    try {
      changeByHand(p, 'publish')
      await importShop(p)
      await importShop(p)
      assert.equal((await open()).length, 1, 'two deliveries, one waiting job')
      await drain()
      assert.equal((await open())[0]!.status, 'RETRYABLE_FAILED', 'precondition: held while sync is off')
      await importShop(p)
      assert.deepEqual((await open()).map((j) => [j.status, j.attempts]), [['PENDING', 0]], 'a held job is replaced too, and is due at once')
      await setStatus(p.id, 'ACTIVE')
      assert.equal((await open()).length, 1)
    } finally {
      await setting('wc_sync_product_enabled', 'true')
    }
    await drain()
    assert.equal(shopStatus(p), 'publish', 'the shop already shows what Active wants')
    assert.equal((await row(p.id)).shopHiddenByImsAt, null)
    assert.deepEqual(await open(), [])
    await setStatus(p.id, 'ARCHIVED')
    await drain()
    assert.equal(shopStatus(p), 'draft')
  })

  await t.test('a job that has failed and is being retried is not replaced by a later change', async () => {
    await drain()
    const p = await simple()
    await setStatus(p.id, 'ARCHIVED')
    shop.putAnswer = { data: null, error: 'WC API PUT error: 500 boom' }
    try {
      await drain()
    } finally {
      shop.putAnswer = null
    }
    await setStatus(p.id, 'ACTIVE')
    await setStatus(p.id, 'ARCHIVED')
    const rows = (await myJobs()).filter((j) => (j.payloadJson as { productId: string }).productId === p.id)
    assert.deepEqual(rows.map((j) => [j.status, j.attempts]), [['RETRYABLE_FAILED', 1], ['PENDING', 0]])
    await drain()
    assert.equal(shopStatus(p), 'draft')
  })

  await t.test('with the WooCommerce integration off nothing is claimed or sent, and the job waits', async () => {
    const p = await simple()
    await setting(PLUGIN_SETTING_KEYS.woocommerce, 'false')
    try {
      await setStatus(p.id, 'ARCHIVED')
      const result = await drain()
      assert.equal(result.claimed, 0)
      assert.deepEqual(putsTo(p), [])
      const [job] = (await myJobs()).slice(-1)
      assert.equal(job!.status, 'PENDING')
      assert.equal(job!.attempts, 0)
    } finally {
      await setting(PLUGIN_SETTING_KEYS.woocommerce, 'true')
    }
    await drain()
    assert.deepEqual(putsTo(p), [{ status: 'draft' }])
  })

  await t.test('an integration switched off during an attempt stops the write, and the mark is withdrawn', async () => {
    const p = await simple()
    await setStatus(p.id, 'ARCHIVED')
    let reads = 0
    shop.onGet = async () => { reads += 1; await setting(PLUGIN_SETTING_KEYS.woocommerce, 'false') }
    try {
      await drain()
      assert.equal(reads, 1, 'precondition: the attempt reached the shop')
      assert.deepEqual(putsTo(p), [])
      assert.equal((await row(p.id)).shopHiddenByImsAt, null)
    } finally {
      shop.onGet = null
      await setting(PLUGIN_SETTING_KEYS.woocommerce, 'true')
    }
    await drain()
    assert.deepEqual(putsTo(p), [{ status: 'draft' }])
  })

  await t.test('a write that throws after it left keeps the mark, so Active publishes it again', async () => {
    const applied = await simple()
    const lost = await simple()
    const unsent = await simple()
    for (const [p, how] of [[applied, 'applied'], [lost, 'lost'], [unsent, 'unsent']] as const) {
      await setStatus(p.id, 'ARCHIVED')
      shop.putThrows = how
      try {
        await drain()
      } finally {
        shop.putThrows = null
      }
      // The other jobs of this loop are done or are drained again below; each case reads its own mark now.
      assert.equal((await row(p.id)).shopHiddenByImsAt !== null, how !== 'unsent', how)
      await drain()
      assert.equal(shopStatus(p), 'draft', how)
      assert.ok((await row(p.id)).shopHiddenByImsAt, how)
      await setStatus(p.id, 'ACTIVE')
      await drain()
      assert.equal(shopStatus(p), 'publish', how)
      assert.equal((await row(p.id)).shopHiddenByImsAt, null, how)
    }
  })

  /** The settle window of an unconfirmed write has passed (the column is written back; nothing else reads a clock). */
  const settle = (id: string) => db.product.update({ where: { id }, data: { shopWriteUnconfirmedAt: new Date(Date.now() - 60 * 60_000) } })

  await t.test('a write that never arrived, followed by Active, clears the mark once it can no longer arrive', async () => {
    const p = await simple()
    await setStatus(p.id, 'ARCHIVED')
    shop.putThrows = 'lost'
    try {
      await drain()
    } finally {
      shop.putThrows = null
    }
    await setStatus(p.id, 'ACTIVE')
    await drain()
    assert.ok((await row(p.id)).shopHiddenByImsAt, 'the lost write may still arrive')
    await settle(p.id)
    await drain()
    assert.deepEqual(putsTo(p), [])
    assert.equal(shopStatus(p), 'publish')
    assert.equal((await row(p.id)).shopHiddenByImsAt, null)
  })

  await t.test('a failed write is retried, and the failure is visible', async () => {
    const p = await simple()
    await setStatus(p.id, 'ARCHIVED')
    shop.putAnswer = { data: null, error: 'WC API PUT error: 503 unavailable' }
    await drain()
    shop.putAnswer = null
    const job = (await myJobs()).at(-1)!
    assert.equal(job.status, 'RETRYABLE_FAILED')
    assert.equal(job.attempts, 1)
    assert.ok(await db.activityLog.findFirst({ where: { entityId: p.id, action: 'wc_product_status_retry' } }))
    await drain()
    assert.equal(shopStatus(p), 'draft')
  })

  await t.test('a product set back before the send goes out is not drafted', async () => {
    const p = await simple()
    await setStatus(p.id, 'ARCHIVED')
    await setStatus(p.id, 'ACTIVE')
    await drain()
    assert.deepEqual(putsTo(p), [])
  })

  await t.test('a product set back while the shop is being read is not drafted', async () => {
    const p = await simple()
    await setStatus(p.id, 'ARCHIVED')
    shop.onGet = async () => { shop.onGet = null; await setStatus(p.id, 'ACTIVE') }
    await drain()
    shop.onGet = null
    assert.deepEqual(putsTo(p), [])
    assert.equal((await row(p.id)).shopHiddenByImsAt, null)
  })

  await t.test('variations: own Archived goes private; an inherited Archived sends nothing', async () => {
    const { parent, children: [archived, active] } = await family('ACTIVE', 'ACTIVE')
    await setStatus(archived!.id, 'ARCHIVED')
    await drain()
    assert.deepEqual(putsTo(archived!), [{ status: 'private' }])

    await setStatus(parent.id, 'ARCHIVED')
    await drain()
    assert.deepEqual(putsTo(parent), [{ status: 'draft' }])
    assert.deepEqual(putsTo(active!), [])

    await setStatus(parent.id, 'ACTIVE')
    await drain()
    assert.deepEqual(putsTo(parent), [{ status: 'draft' }, { status: 'publish' }])
    assert.deepEqual(putsTo(active!), [])
    assert.equal(shopStatus(archived!), 'private', 'its own status is still Archived')

    await setStatus(archived!.id, 'ACTIVE')
    await drain()
    assert.deepEqual(putsTo(archived!), [{ status: 'private' }, { status: 'publish' }])
  })

  await t.test('a variation archived under a Draft parent goes private at once, and no parent change publishes it', async () => {
    const { parent, children: [child] } = await family('ACTIVE')
    await setStatus(parent.id, 'DRAFT')
    await setStatus(child!.id, 'ARCHIVED')
    await drain()
    assert.deepEqual(putsTo(child!), [{ status: 'private' }])
    for (const status of ['ACTIVE', 'EOL', 'ARCHIVED', 'ACTIVE'] as const) {
      await setStatus(parent.id, status)
      await drain()
    }
    assert.deepEqual(putsTo(child!), [{ status: 'private' }])
  })

  await t.test('a Component variation of a Draft parent goes private when the parent is deactivated to End of life', async () => {
    const { parent, children: [child] } = await family('ACTIVE')
    await setStatus(parent.id, 'DRAFT')
    await setStatus(child!.id, 'COMPONENT')
    await drain()
    assert.deepEqual(putsTo(child!), [])
    await bulkDeactivateProducts([parent.id])
    await drain()
    assert.deepEqual(putsTo(child!), [{ status: 'private' }])
  })

  await t.test('CSV bulk edit sends the same write', async () => {
    const p = await simple()
    const store = createProductCsvStore(db)
    const found = (await store.findProductsBySku([p.sku]))[0]!
    const columns = (await import('@/lib/products/csv-roundtrip/columns')).PRODUCT_CSV_COLUMNS.filter((c) => c.key === 'lifecycleStatus')
    const written = await store.writeBatch([{
      id: found.id, sku: found.sku, expectedUpdatedAt: found.updatedAt,
      changes: [{ column: 'lifecycleStatus', label: 'Lifecycle status', field: 'lifecycleStatus', from: 'ACTIVE', to: 'ARCHIVED', value: 'ARCHIVED' }],
    }], columns)
    assert.equal(written.written, 1)
    await drain()
    assert.deepEqual(putsTo(p), [{ status: 'draft' }])
  })

  await t.test('the automatic archive drafts an exhausted End of life product, and not one with stock in any warehouse, its variations included', async () => {
    const empty = await simple('EOL')
    const stocked = await simple('EOL')
    const { parent, children: [child] } = await family('ACTIVE')
    await setStatus(parent.id, 'EOL')
    await db.stockLevel.create({ data: { productId: stocked.id, warehouseId: warehouses[1]!.id, quantity: 1 } })
    await db.stockLevel.create({ data: { productId: child!.id, warehouseId: warehouses[1]!.id, quantity: 2 } })
    await archiveExhaustedEolProducts()
    await drain()
    assert.deepEqual(putsTo(empty), [{ status: 'draft' }])
    assert.equal((await row(stocked.id)).lifecycleStatus, 'EOL')
    assert.equal((await row(parent.id)).lifecycleStatus, 'EOL')

    await db.stockLevel.deleteMany({ where: { productId: child!.id } })
    await archiveExhaustedEolProducts()
    await drain()
    assert.deepEqual(putsTo(parent), [{ status: 'draft' }])
    assert.deepEqual(putsTo(child!), [])
  })

  await t.test('a product not linked by id is found by its SKU', async () => {
    const p = await simple()
    await db.product.update({ where: { id: p.id }, data: { externalProductId: null } })
    await setStatus(p.id, 'ARCHIVED')
    await drain()
    assert.deepEqual(putsTo(p), [{ status: 'draft' }])
  })

  /** The shop object now lives under another id (deleted and created again). */
  const move = (from: string, to: string) => {
    shop.objects.set(to, shop.objects.get(from)!)
    shop.objects.delete(from)
  }

  await t.test('a stored id the shop answers 404 for is looked up by SKU, and is not rewritten', async () => {
    const p = await simple()
    const moved = { path: `/products/${p.wcId + 500_000_000}` }
    move(p.path, moved.path)
    await setStatus(p.id, 'ARCHIVED')
    await drain()
    assert.equal(shopStatus(moved), 'draft')
    assert.equal((await row(p.id)).externalProductId, BigInt(p.wcId))
    await setStatus(p.id, 'ACTIVE')
    await drain()
    assert.equal(shopStatus(moved), 'publish')
  })

  await t.test('a stale variation id, and a stale parent id, are looked up by SKU too', async () => {
    const stale = await family('ACTIVE')
    const moved = { path: `${stale.parent.path}/variations/${stale.parent.wcId + 500_000_000}` }
    move(stale.children[0]!.path, moved.path)
    await setStatus(stale.children[0]!.id, 'ARCHIVED')
    await drain()
    assert.equal(shopStatus(moved), 'private')

    const both = await family('ACTIVE')
    const parent = { path: `/products/${both.parent.wcId + 500_000_000}` }
    const child = { path: `${parent.path}/variations/${both.parent.wcId + 500_000_001}` }
    move(both.parent.path, parent.path)
    move(both.children[0]!.path, child.path)
    await setStatus(both.children[0]!.id, 'ARCHIVED')
    await drain()
    assert.equal(shopStatus(child), 'private')
    await setStatus(both.parent.id, 'ARCHIVED')
    await drain()
    assert.equal(shopStatus(parent), 'draft')
    assert.equal((await row(both.parent.id)).externalProductId, BigInt(both.parent.wcId))
  })

  await t.test('gone from the shop altogether is left, not retried', async () => {
    const p = await simple()
    shop.objects.delete(p.path)
    const f = await family('ACTIVE')
    shop.objects.delete(f.parent.path)
    shop.objects.delete(f.children[0]!.path)
    await setStatus(p.id, 'ARCHIVED')
    await setStatus(f.children[0]!.id, 'ARCHIVED')
    await drain()
    for (const id of [p.id, f.children[0]!.id]) {
      const [job] = (await myJobs()).filter((j) => (j.payloadJson as { productId: string }).productId === id)
      assert.equal(job!.status, 'SUCCEEDED')
      assert.equal(await db.activityLog.count({ where: { entityId: id, action: 'wc_product_status_left' } }), 1)
      assert.equal((await row(id)).shopHiddenByImsAt, null)
    }
  })

  await t.test('a failed read is retried and is not looked up by SKU', async () => {
    for (const error of ['WC API error: 500 internal', 'WC API error: 404 rest_no_route No route was found']) {
      const p = await simple()
      shop.getErrors.set(p.path, error)
      shop.gets.length = 0
      try {
        await setStatus(p.id, 'ARCHIVED')
        await drain()
        assert.deepEqual(shop.gets, [p.path], error)
        const [job] = (await myJobs()).filter((j) => (j.payloadJson as { productId: string }).productId === p.id)
        assert.equal(job!.status, 'RETRYABLE_FAILED', error)
      } finally {
        shop.getErrors.clear()
      }
      await drain()
      assert.equal(shopStatus(p), 'draft', error)
    }
  })

  /** Hold the shop's next writes until released. */
  function holdWrites() {
    let release!: () => void
    shop.putGate = new Promise<void>((resolve) => { release = resolve })
    shop.putsStarted = 0
    return () => { shop.putGate = null; release() }
  }
  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 1000 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.ok(condition(), 'timed out waiting')
  }
  const runFor = (id: string) => processWcProductStatusJobs({ productIds: [id], limit: 10 })

  const logged = (id: string) => db.activityLog.count({ where: { entityId: id, action: 'component_published_in_shop' } })
  const jobsFor = async (id: string) => (await myJobs()).filter((j) => (j.payloadJson as { productId: string }).productId === id)

  await t.test('Component drafts the shop product with the status alone, and Active publishes it again', async () => {
    const p = await simple()
    await setStatus(p.id, 'COMPONENT')
    await drain()
    assert.deepEqual(putsTo(p), [{ status: 'draft' }])
    assert.ok((await row(p.id)).shopHiddenByImsAt)
    await setStatus(p.id, 'ACTIVE')
    await drain()
    assert.deepEqual(putsTo(p), [{ status: 'draft' }, { status: 'publish' }])
    assert.equal((await row(p.id)).shopHiddenByImsAt, null)
  })

  await t.test('a Component drafted in the shop by hand is not published when it comes back to Active', async () => {
    const p = await simple('ACTIVE', 'draft')
    await setStatus(p.id, 'COMPONENT')
    await drain()
    await setStatus(p.id, 'ACTIVE')
    await drain()
    assert.deepEqual(putsTo(p), [])
  })

  await t.test('the shop never changes a Component: a draft there does not make it Draft', async () => {
    const p = await simple('COMPONENT', 'draft')
    await importShop(p)
    assert.equal((await row(p.id)).lifecycleStatus, 'COMPONENT')
    assert.equal((await row(p.id)).ownLifecycleStatus, 'COMPONENT')
    assert.deepEqual(await jobsFor(p.id), [])
    assert.equal(await logged(p.id), 0)
  })

  await t.test('a Component published in the shop stays a Component, is switched off again, and our own draft queues nothing', async () => {
    const p = await simple()
    await setStatus(p.id, 'COMPONENT')
    await drain()
    const published = { ...shop.objects.get(p.path)!, status: 'publish' }
    changeByHand(p, 'publish')
    await importShop(p)
    assert.equal((await row(p.id)).lifecycleStatus, 'COMPONENT', 'publish does not make it Active')
    assert.equal(await logged(p.id), 1)
    assert.equal((await jobsFor(p.id)).length, 2)
    await drain()
    assert.equal(shopStatus(p), 'draft')
    assert.ok((await row(p.id)).shopHiddenByImsAt)

    await importShop(p)
    assert.equal((await jobsFor(p.id)).length, 2, 'the draft IMS set queues nothing')

    // A delivery made before IMS's last write says nothing about the status now.
    const current = shop.objects.get(p.path)!
    shop.objects.set(p.path, { ...published, date_modified_gmt: '2025-01-01T00:00:00' })
    await importShop(p)
    shop.objects.set(p.path, current)
    assert.equal((await jobsFor(p.id)).length, 2)
    assert.equal(await logged(p.id), 1)
  })

  await t.test('a variation that is a Component under an Active parent goes private, and is switched off again if published', async () => {
    const { parent, children: [component, other] } = await family('ACTIVE', 'ACTIVE')
    await setStatus(component!.id, 'COMPONENT')
    await drain()
    assert.equal(shopStatus(component!), 'private')
    assert.equal(shopStatus(other!), 'publish')

    changeByHand(component!, 'publish')
    await importFamily(parent, [component!, other!])
    assert.equal((await row(component!.id)).lifecycleStatus, 'COMPONENT')
    assert.equal(await logged(component!.id), 1)
    assert.equal(await logged(other!.id), 0)
    await drain()
    assert.equal(shopStatus(component!), 'private')

    await importFamily(parent, [component!, other!])
    assert.equal((await jobsFor(component!.id)).length, 2, 'private is what IMS set')
    assert.equal(await logged(component!.id), 1)
  })

  await t.test('variations of a Component parent show Component, keep their own status, and only the parent is drafted', async () => {
    const { parent, children: [child] } = await family('ACTIVE')
    await setStatus(parent.id, 'COMPONENT')
    assert.equal((await row(child!.id)).lifecycleStatus, 'COMPONENT')
    assert.equal((await row(child!.id)).ownLifecycleStatus, 'ACTIVE')
    await drain()
    assert.equal(shopStatus(parent), 'draft')
    assert.deepEqual(putsTo(child!), [])
    await importFamily(parent, [child!])
    assert.equal(await logged(child!.id), 0)
    assert.equal((await row(child!.id)).ownLifecycleStatus, 'ACTIVE', 'the publish of a variation under a drafted parent changes nothing')
  })

  await t.test('a Component that was never in the shop: nothing is sent or created', async () => {
    const sku = `${RUN}-NEW`
    const product = await db.product.create({ data: { sku, name: sku, type: 'SIMPLE' } })
    const before = shop.puts.length
    const objects = shop.objects.size
    await setStatus(product.id, 'COMPONENT')
    await drain()
    assert.equal(shop.puts.length, before)
    assert.equal(shop.objects.size, objects)
    assert.deepEqual((await jobsFor(product.id)).map((j) => j.status), ['SUCCEEDED'])
  })

  await t.test('a CSV bulk edit to Component drafts it, and the automatic archive leaves it', async () => {
    const p = await simple()
    const store = createProductCsvStore(db)
    const found = (await store.findProductsBySku([p.sku]))[0]!
    const columns = (await import('@/lib/products/csv-roundtrip/columns')).PRODUCT_CSV_COLUMNS.filter((c) => c.key === 'lifecycleStatus')
    const written = await store.writeBatch([{
      id: found.id, sku: found.sku, expectedUpdatedAt: found.updatedAt,
      changes: [{ column: 'lifecycleStatus', label: 'Lifecycle status', field: 'lifecycleStatus', from: 'ACTIVE', to: 'COMPONENT', value: 'COMPONENT' }],
    }], columns)
    assert.equal(written.written, 1)
    await drain()
    assert.equal(shopStatus(p), 'draft')
    await archiveExhaustedEolProducts()
    assert.equal((await row(p.id)).lifecycleStatus, 'COMPONENT')
  })

  const count = (id: string, action: string) => db.activityLog.count({ where: { entityId: id, action } })

  await t.test('an Archived product published in the shop by hand is switched off again, and our own draft queues nothing', async () => {
    await drain()
    const p = await simple()
    await setStatus(p.id, 'ARCHIVED')
    await drain()
    changeByHand(p, 'publish')
    await importShop(p)
    assert.equal((await row(p.id)).lifecycleStatus, 'ARCHIVED')
    assert.equal(await count(p.id, 'archived_published_in_shop'), 1)
    assert.equal(await logged(p.id), 0, 'not called a Component')
    await drain()
    assert.equal(shopStatus(p), 'draft')
    assert.deepEqual(putsTo(p), [{ status: 'draft' }, { status: 'draft' }])
    await importShop(p)
    assert.equal((await jobsFor(p.id)).length, 2, 'the draft IMS set queues nothing')
  })

  await t.test('an Archived product that IMS never switched off is switched off when the shop shows it as published', async () => {
    await drain()
    const p = await simple('ARCHIVED')
    await importShop(p)
    await drain()
    assert.equal(shopStatus(p), 'draft')
    await setStatus(p.id, 'ACTIVE')
    await drain()
    assert.equal(shopStatus(p), 'publish')
  })

  await t.test('an Archived variation published by hand goes private again; under an Archived parent only the parent is drafted', async () => {
    await drain()
    const { parent, children: [archived, other] } = await family('ACTIVE', 'ACTIVE')
    await setStatus(archived!.id, 'ARCHIVED')
    await drain()
    changeByHand(archived!, 'publish')
    await importFamily(parent, [archived!, other!])
    await drain()
    assert.equal(shopStatus(archived!), 'private')
    assert.equal(shopStatus(other!), 'publish')
    assert.equal(await count(archived!.id, 'archived_published_in_shop'), 1)

    const inherited = await family('ACTIVE')
    const child = inherited.children[0]!
    await setStatus(inherited.parent.id, 'ARCHIVED')
    await drain()
    changeByHand(inherited.parent, 'publish')
    await importFamily(inherited.parent, [child])
    await drain()
    assert.equal(shopStatus(inherited.parent), 'draft')
    assert.deepEqual(putsTo(child), [])
    assert.equal(await count(inherited.parent.id, 'archived_published_in_shop'), 1)
    assert.equal(await count(child.id, 'archived_published_in_shop'), 0)
  })

  await t.test('something that publishes again after every write is answered a bounded number of times', async () => {
    await drain()
    const p = await simple()
    await setStatus(p.id, 'ARCHIVED')
    await drain()
    for (let round = 0; round < 6; round += 1) {
      changeByHand(p, 'publish')
      await importShop(p)
      await drain()
    }
    assert.equal(putsTo(p).length, 3)
    assert.equal(shopStatus(p), 'publish')
    assert.equal(await count(p.id, 'published_in_shop_left'), 1, 'said once, not per delivery')
    assert.equal((await jobsFor(p.id)).length, 3)
  })

  await t.test('a variation that has had its writes is not queued again through its published parent', async () => {
    await drain()
    const { parent, children: [child] } = await family('ACTIVE')
    await setStatus(child!.id, 'ARCHIVED')
    await drain()
    for (let round = 0; round < 2; round += 1) {
      changeByHand(child!, 'publish')
      await importFamily(parent, [child!])
      await drain()
    }
    assert.equal(putsTo(child!).length, 3, 'precondition: the writes of the day are spent')
    await setStatus(parent.id, 'ARCHIVED')
    await drain()
    const jobsBefore = (await jobsFor(child!.id)).length

    changeByHand(child!, 'publish')
    changeByHand(parent, 'publish')
    await importFamily(parent, [child!])
    await drain()
    assert.equal(shopStatus(parent), 'draft', 'the parent still gets its own write')
    assert.equal((await jobsFor(child!.id)).length, jobsBefore)
    assert.equal(putsTo(child!).length, 3)
    assert.equal(shopStatus(child!), 'publish')
    assert.equal(await count(child!.id, 'published_in_shop_left'), 1)
  })

  await t.test('a switch-off the shop refuses for good stops being queued again by later deliveries', async () => {
    await drain()
    const p = await simple('ARCHIVED')
    shop.putAnswer = { data: { status: 'publish' } }
    try {
      for (let round = 0; round < 6; round += 1) {
        changeByHand(p, 'publish')
        await importShop(p)
        await drain()
      }
    } finally {
      shop.putAnswer = null
    }
    assert.deepEqual((await jobsFor(p.id)).map((j) => j.status), ['PERMANENT_FAILED', 'PERMANENT_FAILED', 'PERMANENT_FAILED'])
    assert.equal(await count(p.id, 'published_in_shop_left'), 1)
  })

  await t.test('CONCURRENT: restored while the archive write is on the wire, the show job waits and the product ends published', async () => {
    await drain()
    const p = await simple()
    await setStatus(p.id, 'ARCHIVED')
    const release = holdWrites()
    const hiding = runFor(p.id)
    try {
      await until(() => shop.putsStarted === 1)
      await setStatus(p.id, 'ACTIVE')
      const meanwhile = await runFor(p.id)
      assert.equal(meanwhile.claimed, 0, 'one attempt per product at a time')
      const waiting = (await jobsFor(p.id)).at(-1)!
      assert.equal(waiting.status, 'PENDING')
      assert.equal(waiting.attempts, 0)
      assert.ok((await row(p.id)).shopHiddenByImsAt, 'the mark of the write on the wire is kept')
    } finally {
      release()
      await hiding
    }
    await drain()
    assert.equal(shopStatus(p), 'publish')
    assert.equal((await row(p.id)).shopHiddenByImsAt, null)
    assert.deepEqual((await jobsFor(p.id)).map((j) => j.status), ['SUCCEEDED', 'SUCCEEDED'])
  })

  await t.test('CONCURRENT: two workers claiming two rows of one product at the same instant: one proceeds, the other waits', async () => {
    await drain()
    const p = await simple()
    await setStatus(p.id, 'ARCHIVED')
    // Enqueueing replaces a waiting row, so the second one is written directly (two enqueuers at once can still leave two).
    const [first] = await jobsFor(p.id)
    await db.integrationOutbox.create({
      data: { connector: first!.connector, operation: first!.operation, idempotencyKey: `${first!.idempotencyKey}-twin`, payloadJson: first!.payloadJson as object, status: 'PENDING' },
    })
    assert.equal((await jobsFor(p.id)).length, 2, 'precondition: two rows')
    const release = holdWrites()
    let finished = 0
    const workers = [runFor(p.id), runFor(p.id)].map((run) => run.then((summary) => { finished++; return summary }))
    try {
      await until(() => shop.putsStarted === 2 || (shop.putsStarted === 1 && finished === 1))
      assert.equal(shop.putsStarted, 1)
    } finally {
      release()
      await Promise.all(workers)
    }
    await drain()
    assert.equal(shopStatus(p), 'draft')
    assert.deepEqual((await jobsFor(p.id)).map((j) => [j.status, j.attempts]), [['SUCCEEDED', 0], ['SUCCEEDED', 0]])
  })

  await t.test('a worker that died blocks only for its lease, and its write is still undone whether it landed or lands late', async () => {
    for (const landed of [true, false]) {
      await drain()
      const p = await simple()
      await setStatus(p.id, 'ARCHIVED')
      // The worker marked, sent and died.
      const sentAt = new Date(Date.now() - 11 * 60_000)
      const [dead] = await jobsFor(p.id)
      await db.integrationOutbox.update({ where: { id: dead!.id }, data: { status: 'PROCESSING', lockedBy: 'dead', lockedAt: new Date() } })
      await db.product.update({ where: { id: p.id }, data: { shopHiddenByImsAt: sentAt, shopWriteUnconfirmedAt: sentAt } })
      if (landed) changeByHand(p, 'draft')
      await setStatus(p.id, 'ACTIVE')
      assert.equal((await runFor(p.id)).claimed, 0, 'inside the lease')
      await db.integrationOutbox.update({ where: { id: dead!.id }, data: { lockedAt: sentAt } })
      await drain()
      if (!landed) {
        assert.ok((await row(p.id)).shopHiddenByImsAt, 'it may still land')
        changeByHand(p, 'draft')
        await drain()
      }
      assert.equal(shopStatus(p), 'publish', `landed=${landed}`)
      assert.equal((await row(p.id)).shopHiddenByImsAt, null)
    }
  })

  await t.test('a timed-out archive write that lands after the restore is undone, and a shop import meanwhile keeps the mark', async () => {
    await drain()
    const p = await simple()
    await setStatus(p.id, 'ARCHIVED')
    shop.putThrows = 'lost'
    try {
      await drain()
    } finally {
      shop.putThrows = null
    }
    await setStatus(p.id, 'ACTIVE')
    await drain()
    const waiting = (await jobsFor(p.id)).at(-1)!
    assert.equal(waiting.status, 'RETRYABLE_FAILED')
    assert.equal(waiting.attempts, 0)
    changeByHand(p, 'publish')
    await importShop(p)
    assert.ok((await row(p.id)).shopHiddenByImsAt)
    changeByHand(p, 'draft')
    await drain()
    assert.equal(shopStatus(p), 'publish')
    assert.equal((await row(p.id)).shopHiddenByImsAt, null)
    assert.equal((await row(p.id)).lifecycleStatus, 'ACTIVE')
  })

  await t.test('a timed-out republish that lands after the product is archived again is undone', async () => {
    await drain()
    const p = await simple()
    await setStatus(p.id, 'ARCHIVED')
    await drain()
    await setStatus(p.id, 'ACTIVE')
    shop.putThrows = 'lost'
    try {
      await drain()
    } finally {
      shop.putThrows = null
    }
    await setStatus(p.id, 'ARCHIVED')
    await drain()
    assert.equal((await jobsFor(p.id)).at(-1)!.status, 'RETRYABLE_FAILED', 'the draft it reads is not final yet')
    changeByHand(p, 'publish')
    await drain()
    assert.equal(shopStatus(p), 'draft')
  })

  await t.test('with the producer hold standing, nothing is queued for sending', async () => {
    const p = await simple()
    const previous = process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
    process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'woocommerce'
    try {
      await setStatus(p.id, 'ARCHIVED')
    } finally {
      if (previous === undefined) delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
      else process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = previous
    }
    assert.equal((await myJobs()).filter((j) => (j.payloadJson as { productId: string }).productId === p.id).length, 0)
    await db.outboundShadowWrite.deleteMany({ where: { subjectId: p.id } })
  })
})
