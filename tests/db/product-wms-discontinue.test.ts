import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * A product archived in IMS is marked discontinued in Mintsoft (lib/domain/wms/product-discontinue.ts), through the real writers, the
 * real outbox rows and the real drain against a real database. Only the Mintsoft edge is a double: `mintsoftRequest` over an in-memory
 * warehouse. Every assertion is scoped to this run's own products. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-wms-discontinue.test.ts would have been skipped')
}

type Status = 'DRAFT' | 'ACTIVE' | 'EOL' | 'ARCHIVED' | 'COMPONENT'
type Remote = { ID: number; SKU: string; ClientId: number; DisCont: boolean; Bundle: boolean; stock: Record<string, number> }
type Answer = { data: unknown; status: number; error?: string; held?: boolean; redirectsFollowed?: number | null }

const session = { user: { id: undefined as unknown as string, role: 'ADMIN', name: 'Test', email: 'discontinue@example.test' } }

const warehouse = {
  products: new Map<string, Remote>(),
  warehouses: ['3', '7'],
  requests: [] as string[],
  posts: [] as Array<Record<string, unknown>>,
  postAnswer: null as null | Answer,
  /** The POST is answered as accepted but changes nothing. */
  ignorePost: false,
  /** The POST is applied and then the answer is lost. */
  losePost: false,
  getError: null as null | string,
  stockError: null as null | string,
  onStockRead: null as null | (() => Promise<void>),
  /** Laid over the stock rows of one product (by Mintsoft id). */
  stockRow: null as null | { id: string; over: Record<string, unknown> },
}
const ok = (data: unknown): Answer => ({ data, status: 200 })

async function fakeMintsoftRequest(path: string, init?: RequestInit): Promise<Answer> {
  const method = init?.method ?? 'GET'
  warehouse.requests.push(`${method} ${path}`)
  if (method === 'POST') {
    assert.equal(path, '/api/Product')
    if (warehouse.postAnswer) return warehouse.postAnswer
    const body = JSON.parse(String(init!.body)) as { ID: number; SKU: string; DisCont: boolean }
    warehouse.posts.push(body)
    const product = warehouse.products.get(String(body.ID))!
    if (!warehouse.ignorePost) product.DisCont = body.DisCont
    if (warehouse.losePost) return { data: null, status: 500, error: 'socket hang up' }
    return ok({ Success: true, Message: 'Product Successfully Updated!' })
  }
  if (path === '/api/Warehouse') return ok(warehouse.warehouses.map((id) => ({ ID: Number(id), Name: `W${id}` })))
  if (path.startsWith('/api/Product/StockLevels')) {
    if (warehouse.onStockRead) await warehouse.onStockRead()
    if (warehouse.stockError) return { data: null, status: 500, error: warehouse.stockError }
    const id = new URLSearchParams(path.split('?')[1]).get('WarehouseId')!
    return ok([...warehouse.products.values()].filter((p) => p.stock[id] !== undefined)
      .map((p) => ({ SKU: p.SKU, ProductId: p.ID, WarehouseId: Number(id), ClientId: p.ClientId, Level: p.stock[id], TotalStockLevel: p.stock[id], ...(warehouse.stockRow?.id === String(p.ID) ? warehouse.stockRow.over : {}) })))
  }
  if (warehouse.getError) return { data: null, status: 500, error: warehouse.getError }
  const product = warehouse.products.get(path.split('/').pop()!)
  if (!product) return { data: null, status: 404, error: 'not found' }
  return ok({ ID: product.ID, SKU: product.SKU, ClientId: product.ClientId, DisCont: product.DisCont, Bundle: product.Bundle })
}

mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('next/navigation', { namedExports: { redirect: (url: string) => { throw new Error(`REDIRECT ${url}`) } } })
let shopVariations: unknown[] = []
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string, params?: { page?: string }) => ({
      data: path.endsWith('/variations') && (params?.page ?? '1') === '1' ? shopVariations : [], totalPages: 1, totalItems: 0, error: null,
    }),
    wcPut: async () => ({ data: null, error: null }),
    wcPost: async () => ({ data: null, error: null }),
  },
})
mock.module('@/lib/shopping', {
  namedExports: {
    enqueueStockSync: async () => {},
    pushProductMetadata: async () => ({ success: true }),
    scheduleShoppingProductStatusPush: async () => true,
    processShoppingProductStatusPushes: async () => ({}),
  },
})

test('archiving in IMS marks the product discontinued in Mintsoft', { skip }, async (t) => {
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
  const client = await import('@/lib/connectors/mintsoft/api/client')
  mock.module('@/lib/connectors/mintsoft/api/client', { namedExports: { ...client, mintsoftRequest: fakeMintsoftRequest } })
  const mintsoftAuth = await import('@/lib/connectors/mintsoft/api/auth')
  mock.module('@/lib/connectors/mintsoft/api/auth', { namedExports: { ...mintsoftAuth, getMintsoftApiConfiguration: async () => ({ clientId: '89' }) } })

  const { db } = await import('@/lib/db')
  const { updateProduct, bulkDeactivateProducts } = await import('@/app/actions/products')
  const { importProductsCsv } = await import('@/app/actions/import')
  const { processMintsoftProductDiscontinueJobs } = await import('@/lib/connectors/mintsoft/sync/product-discontinue-jobs')
  const { archiveExhaustedEolProducts } = await import('@/lib/domain/inventory/product-lifecycle-archive')
  const { createProductCsvStore } = await import('@/lib/products/csv-roundtrip/store')
  const { PRODUCT_CSV_COLUMNS } = await import('@/lib/products/csv-roundtrip/columns')
  const { INTEGRATION_PLUGIN_SETTING_KEYS } = await import('@/lib/integration-plugin-keys')

  const RUN = `WD-${process.pid}-${randomUUID().slice(0, 8)}`
  const PLUGIN = INTEGRATION_PLUGIN_SETTING_KEYS.mintsoft
  const before = await db.setting.findUnique({ where: { key: PLUGIN } })
  const setPlugin = (value: string) => db.setting.upsert({ where: { key: PLUGIN }, create: { key: PLUGIN, value }, update: { value } })
  await setPlugin('true')
  // Warehouses other test files left connected are not in this file's Mintsoft: switched off for the run (the tier runs one file at a time).
  const leftConnected = (await db.externalWmsBinding.findMany({ where: { connector: 'mintsoft', active: true }, select: { id: true } })).map((b) => b.id)
  await db.externalWmsBinding.updateMany({ where: { id: { in: leftConnected } }, data: { active: false } })

  const own = () => db.product.findMany({ where: { sku: { startsWith: RUN } }, select: { id: true } })
  const myJobs = async (productId?: string) => {
    const ids = productId ? [productId] : (await own()).map((p) => p.id)
    return (await db.integrationOutbox.findMany({ where: { connector: 'mintsoft', operation: 'product.discontinue' }, orderBy: { createdAt: 'asc' } }))
      .filter((row) => ids.includes((row.payloadJson as { productId: string }).productId))
  }
  /** Run this file's queued jobs now, whatever their back-off says. */
  async function drain() {
    for (const row of await myJobs()) {
      if (row.status === 'RETRYABLE_FAILED') await db.integrationOutbox.update({ where: { id: row.id }, data: { nextAttemptAt: null } })
    }
    return processMintsoftProductDiscontinueJobs({ productIds: (await own()).map((p) => p.id), limit: 100, minIntervalMs: 0 })
  }

  t.after(async () => {
    const ids = (await own()).map((p) => p.id)
    await db.integrationOutbox.deleteMany({ where: { id: { in: (await myJobs()).map((j) => j.id) } } })
    await db.activityLog.deleteMany({ where: { OR: [{ entityId: { in: ids } }, { description: { contains: RUN } }] } })
    await db.productSyncMark.deleteMany({ where: { productId: { in: ids } } })
    await db.product.deleteMany({ where: { parentId: { in: ids } } })
    await db.product.deleteMany({ where: { id: { in: ids } } })
    await db.externalWmsBinding.updateMany({ where: { id: { in: leftConnected } }, data: { active: true } })
    await db.setting.deleteMany({ where: { key: PLUGIN } })
    if (before) await db.setting.create({ data: { key: before.key, value: before.value } })
  })

  let serial = 0
  const base = randomInt(1_000_000, 8_000_000) * 100
  type Made = { id: string; sku: string; remoteId: string }
  async function product(options: { status?: Status; type?: 'SIMPLE' | 'VARIABLE' | 'VARIANT'; parentId?: string; linked?: boolean; stock?: number; disCont?: boolean; bundle?: boolean } = {}): Promise<Made> {
    serial += 1
    const sku = `${RUN}-${serial}`
    const status = options.status ?? 'ACTIVE'
    const row = await db.product.create({ data: { sku, name: sku, type: options.type ?? 'SIMPLE', parentId: options.parentId, lifecycleStatus: status, ownLifecycleStatus: status } })
    const remoteId = String(base + serial)
    if (options.linked !== false && options.type !== 'VARIABLE') {
      await db.wmsProductLink.create({ data: { productId: row.id, connector: 'mintsoft', externalProductId: remoteId } })
      warehouse.products.set(remoteId, { ID: Number(remoteId), SKU: sku, ClientId: 89, DisCont: options.disCont ?? false, Bundle: options.bundle ?? false, stock: { '3': options.stock ?? 0, '7': 0 } })
    }
    return { id: row.id, sku, remoteId }
  }
  async function family(...owns: Status[]) {
    const parent = await product({ type: 'VARIABLE' })
    const children: Made[] = []
    for (const status of owns) children.push(await product({ type: 'VARIANT', parentId: parent.id, status }))
    return { parent, children }
  }

  /** The edit form. */
  async function setStatus(id: string, status: Status) {
    const p = await db.product.findUniqueOrThrow({ where: { id } })
    const form = new FormData()
    for (const [key, value] of Object.entries({ sku: p.sku, name: p.name, type: p.type, lifecycleStatus: status, stockUnit: p.stockUnit, parentId: p.parentId ?? '' })) form.set(key, value)
    await assert.rejects(() => updateProduct(id, {}, form), /REDIRECT/)
  }
  const remote = (p: Made) => warehouse.products.get(p.remoteId)!
  const link = (p: Made) => db.wmsProductLink.findFirstOrThrow({ where: { productId: p.id } })
  const postsFor = (p: Made) => warehouse.posts.filter((post) => post.ID === Number(p.remoteId))
  const marked = (p: Made) => ({ ID: Number(p.remoteId), SKU: p.sku, DisCont: true })
  const unmarkedPost = (p: Made) => ({ ID: Number(p.remoteId), SKU: p.sku, DisCont: false })
  const logs = (p: Made, action: string) => db.activityLog.count({ where: { entityId: p.id, action: `mintsoft_product_discontinue_${action}` } })

  await t.test('Archived marks it with exactly ID, SKU and DisCont, and a return removes the mark IMS set', async () => {
    for (const back of ['ACTIVE', 'EOL', 'DRAFT', 'COMPONENT'] as const) {
      const p = await product()
      await setStatus(p.id, 'ARCHIVED')
      assert.deepEqual(postsFor(p), [], 'nothing is sent from inside the save')
      await drain()
      assert.deepEqual(postsFor(p), [marked(p)], back)
      assert.equal((await link(p)).discontinuedByImsExternalId, p.remoteId)
      await setStatus(p.id, back)
      await drain()
      assert.deepEqual(postsFor(p), [marked(p), unmarkedPost(p)], back)
      assert.equal(remote(p).DisCont, false)
      assert.equal((await link(p)).discontinuedByImsExternalId, null)
      assert.deepEqual((await myJobs(p.id)).map((j) => j.status), ['SUCCEEDED', 'SUCCEEDED'])
    }
  })

  await t.test('End of life, Draft and Component send nothing', async () => {
    const p = await product()
    for (const status of ['EOL', 'DRAFT', 'COMPONENT', 'ACTIVE'] as const) await setStatus(p.id, status)
    assert.deepEqual(await myJobs(p.id), [])
  })

  await t.test('a mark set in Mintsoft by hand is not recorded as ours and stays', async () => {
    const p = await product({ disCont: true })
    await setStatus(p.id, 'ARCHIVED')
    await drain()
    assert.equal((await link(p)).discontinuedByImsExternalId, null)
    await setStatus(p.id, 'ACTIVE')
    await drain()
    assert.deepEqual(postsFor(p), [])
    assert.equal(remote(p).DisCont, true)
  })

  await t.test('a variation is marked with its archived parent; the return unmarks only those not Archived themselves', async () => {
    const { parent, children: [active, archived] } = await family('ACTIVE', 'ARCHIVED')
    await setStatus(parent.id, 'ARCHIVED')
    await drain()
    assert.deepEqual(postsFor(active!), [marked(active!)])
    assert.deepEqual(postsFor(archived!), [marked(archived!)])
    await setStatus(parent.id, 'ACTIVE')
    await drain()
    assert.deepEqual(postsFor(active!), [marked(active!), unmarkedPost(active!)])
    assert.deepEqual(postsFor(archived!), [marked(archived!)])
    assert.equal(remote(archived!).DisCont, true)
    assert.deepEqual(await myJobs(parent.id), [], 'a parent has no Mintsoft product')
  })

  await t.test('a product Mintsoft has no link for sends nothing', async () => {
    const p = await product({ linked: false })
    await setStatus(p.id, 'ARCHIVED')
    assert.deepEqual(await myJobs(p.id), [])
  })

  await t.test('a bundle is left alone, and says so', async () => {
    const p = await product({ bundle: true })
    await setStatus(p.id, 'ARCHIVED')
    await drain()
    assert.deepEqual(postsFor(p), [])
    assert.equal(await logs(p, 'left'), 1)
  })

  await t.test('stock in any warehouse sends nothing; it waits without spending attempts and goes out once the stock is gone', async () => {
    const p = await product()
    remote(p).stock['7'] = 4
    await setStatus(p.id, 'ARCHIVED')
    for (let i = 0; i < 10; i++) await drain()
    const [job] = await myJobs(p.id)
    assert.equal(job!.status, 'RETRYABLE_FAILED')
    assert.equal(job!.attempts, 0)
    assert.match(job!.lastError ?? '', /still holds 4/)
    assert.ok(job!.nextAttemptAt!.getTime() > Date.now() + 60 * 60_000)
    assert.equal(await logs(p, 'waiting_stock'), 1, 'said once, not at every look')
    assert.deepEqual(postsFor(p), [])
    remote(p).stock['7'] = 0
    await drain()
    assert.deepEqual(postsFor(p), [marked(p)])
  })

  await t.test('a failed stock read, or no stock record anywhere, sends nothing', async () => {
    const p = await product()
    await setStatus(p.id, 'ARCHIVED')
    warehouse.stockError = 'HTTP 502'
    try {
      await drain()
    } finally {
      warehouse.stockError = null
    }
    let [job] = await myJobs(p.id)
    assert.equal(job!.attempts, 1)
    assert.match(job!.lastError ?? '', /could not be read/)
    assert.deepEqual(postsFor(p), [])

    remote(p).stock = {}
    await drain();
    [job] = await myJobs(p.id)
    assert.match(job!.lastError ?? '', /no stock record/)
    assert.deepEqual(postsFor(p), [])
    assert.equal((await link(p)).discontinuedByImsExternalId, null)
  })

  await t.test('a warehouse list without a warehouse connected to IMS sends nothing', async () => {
    const missing = String(randomInt(100_000, 90_000_000))
    const bound = await db.warehouse.create({ data: { code: `${RUN}-MS`, name: `${RUN}-MS`, type: 'STANDARD' } })
    const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: RUN } })
    const p = await product()
    try {
      await db.externalWmsBinding.create({ data: { connectionId: connection.id, warehouseId: bound.id, connector: 'mintsoft', externalWarehouseId: missing } })
      remote(p).stock[missing] = 5
      await setStatus(p.id, 'ARCHIVED')
      await drain()
      const [job] = await myJobs(p.id)
      assert.equal(job!.status, 'RETRYABLE_FAILED')
      assert.match(job!.lastError ?? '', new RegExp(`does not list warehouse .*${missing}`))
      assert.deepEqual(postsFor(p), [])

      // Listed: its stock is seen, and the product waits for it.
      warehouse.warehouses.push(missing)
      await drain()
      assert.match((await myJobs(p.id))[0]!.lastError ?? '', /still holds 5/)
      remote(p).stock[missing] = 0
      await drain()
      assert.deepEqual(postsFor(p), [marked(p)])
    } finally {
      warehouse.warehouses = warehouse.warehouses.filter((id) => id !== missing)
      await db.externalWmsBinding.deleteMany({ where: { connectionId: connection.id } })
      await db.wmsConnection.delete({ where: { id: connection.id } })
      await db.warehouse.delete({ where: { id: bound.id } })
    }
  })

  await t.test('a refused key claims the mark only when the request may have been processed', async () => {
    for (const [redirectsFollowed, claimed] of [[0, false], [1, true], [null, true]] as const) {
      const p = await product()
      await setStatus(p.id, 'ARCHIVED')
      warehouse.postAnswer = { data: null, status: 401, error: 'Mintsoft request failed with status 401', redirectsFollowed }
      try {
        await drain()
      } finally {
        warehouse.postAnswer = null
      }
      const after = await link(p)
      assert.equal(after.discontinuedByImsExternalId, claimed ? p.remoteId : null, String(redirectsFollowed))
      assert.equal(after.discontinueUnconfirmedAt !== null, claimed, String(redirectsFollowed))
      assert.equal((await myJobs(p.id))[0]!.status, 'RETRYABLE_FAILED')
      await drain()
    }
  })

  await t.test('Success false is not taken as done: retried, nothing claimed, and parked after the last attempt', async () => {
    const p = await product()
    await setStatus(p.id, 'ARCHIVED')
    warehouse.postAnswer = ok({ Success: false, Message: 'One or more pallet sizes are not valid!' })
    try {
      await drain()
      assert.equal((await link(p)).discontinuedByImsExternalId, null)
      assert.equal((await link(p)).discontinueUnconfirmedAt, null)
      for (let i = 0; i < 8; i++) await drain()
    } finally {
      warehouse.postAnswer = null
    }
    const [job] = await myJobs(p.id)
    assert.equal(job!.status, 'PERMANENT_FAILED')
    assert.match(job!.lastError ?? '', /pallet sizes/)
    assert.equal(await logs(p, 'dead_lettered'), 1)
  })

  await t.test('a read-back that does not show the change needs an operator', async () => {
    const p = await product()
    await setStatus(p.id, 'ARCHIVED')
    warehouse.ignorePost = true
    try {
      await drain()
    } finally {
      warehouse.ignorePost = false
    }
    const [job] = await myJobs(p.id)
    assert.equal(job!.status, 'PERMANENT_FAILED')
    assert.match(job!.lastError ?? '', /does not read as discontinued/)
    assert.equal(await logs(p, 'set'), 0)
  })

  /** Move an unanswered write past the time in which it could still arrive. */
  const settle = async (p: Made) => db.wmsProductLink.updateMany({ where: { productId: p.id, discontinueUnconfirmedAt: { not: null } }, data: { discontinueUnconfirmedAt: new Date(Date.now() - 16 * 60_000) } })

  await t.test('a write whose answer is lost is still ours, and stays open until it can no longer arrive', async () => {
    const p = await product()
    await setStatus(p.id, 'ARCHIVED')
    warehouse.losePost = true
    try {
      await drain()
    } finally {
      warehouse.losePost = false
    }
    assert.equal((await link(p)).discontinuedByImsExternalId, p.remoteId)
    // Mintsoft shows the wanted value already, but the unanswered write may still arrive: the job is not finished.
    await drain()
    assert.notEqual((await link(p)).discontinueUnconfirmedAt, null)
    assert.deepEqual((await myJobs(p.id)).map((j) => [j.status, j.attempts]), [['RETRYABLE_FAILED', 1]])

    // Set back within that time: the mark is removed at once, and IMS keeps watching the product.
    await setStatus(p.id, 'ACTIVE')
    await drain()
    assert.equal(remote(p).DisCont, false)
    assert.notEqual((await link(p)).discontinueUnconfirmedAt, null)
    assert.equal((await link(p)).discontinuedByImsExternalId, p.remoteId)

    // The late write lands. It is removed by the job that waited for it.
    remote(p).DisCont = true
    await settle(p)
    await drain()
    assert.equal(remote(p).DisCont, false)
    assert.equal((await link(p)).discontinueUnconfirmedAt, null)
    assert.equal((await link(p)).discontinuedByImsExternalId, null)
    assert.deepEqual((await myJobs(p.id)).map((j) => j.status), ['SUCCEEDED', 'SUCCEEDED'])
  })

  await t.test('a held write keeps the job without spending an attempt, claims nothing, and goes out later', async () => {
    const p = await product()
    await setStatus(p.id, 'ARCHIVED')
    warehouse.postAnswer = { data: null, status: 500, error: 'writes to Mintsoft are held on this installation', held: true }
    try {
      await drain()
      await drain()
    } finally {
      warehouse.postAnswer = null
    }
    let [job] = await myJobs(p.id)
    assert.equal(job!.status, 'RETRYABLE_FAILED')
    assert.equal(job!.attempts, 0)
    assert.equal((await link(p)).discontinuedByImsExternalId, null)

    // The producer-side hold: enforced and not live, the drain claims nothing and reads nothing.
    const env = { PRODUCER_HOLD_ENFORCED_DESTINATIONS: process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS }
    process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'mintsoft'
    warehouse.requests.length = 0
    try {
      assert.equal((await drain()).claimed, 0)
      assert.deepEqual(warehouse.requests, [])
    } finally {
      if (env.PRODUCER_HOLD_ENFORCED_DESTINATIONS === undefined) delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
      else process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
    }

    // And with the Mintsoft integration off.
    await setPlugin('false')
    try {
      assert.equal((await drain()).claimed, 0)
    } finally {
      await setPlugin('true')
    }
    [job] = await myJobs(p.id)
    assert.equal(job!.attempts, 0)
    await drain()
    assert.deepEqual(postsFor(p), [marked(p)])
  })

  await t.test('set back to Active while the stock is being read: nothing is sent', async () => {
    const p = await product()
    await setStatus(p.id, 'ARCHIVED')
    let once = false
    warehouse.onStockRead = async () => {
      if (once) return
      once = true
      await setStatus(p.id, 'ACTIVE')
    }
    try {
      await drain()
    } finally {
      warehouse.onStockRead = null
    }
    assert.equal(once, true, 'precondition: the status changed during the attempt')
    await drain()
    assert.deepEqual(postsFor(p), [])
    assert.equal((await link(p)).discontinuedByImsExternalId, null)
    assert.ok((await myJobs(p.id)).every((j) => j.status === 'SUCCEEDED'))
  })

  await t.test('a zero on a row that names another warehouse, client or SKU is not a zero', async () => {
    for (const wrong of [{ WarehouseId: 99 }, { ClientId: 90 }, { ClientId: undefined }, { SKU: 'SOMETHING-ELSE' }]) {
      const p = await product()
      await setStatus(p.id, 'ARCHIVED')
      warehouse.stockRow = { id: p.remoteId, over: wrong }
      try {
        await drain()
      } finally {
        warehouse.stockRow = null
      }
      assert.deepEqual(postsFor(p), [], JSON.stringify(wrong))
      assert.match((await myJobs(p.id))[0]!.lastError ?? '', /does not name that warehouse, our client and that SKU/)
      await drain()
      assert.deepEqual(postsFor(p), [marked(p)])
    }
  })

  await t.test('the shop import that puts a product under an Archived parent marks it, once; one that changes nothing queues nothing', async () => {
    const { syncWcProductToIms } = await import('@/lib/connectors/woocommerce/sync/product-sync')
    const parent = await product({ type: 'VARIABLE', status: 'ARCHIVED' })
    const joining = await product()
    const wcId = 1_600_000_000 + randomInt(100_000_000)
    await db.product.update({ where: { id: parent.id }, data: { externalProductId: BigInt(wcId) } })
    const blank = { description: '', sale_price: '', weight: '', dimensions: { length: '', width: '', height: '' }, attributes: [], meta_data: [] }
    shopVariations = [{ ...blank, id: wcId + 1, sku: joining.sku, status: 'publish', regular_price: '10' }]
    const load = async () => {
      const result = await syncWcProductToIms({
        ...blank, id: wcId, sku: parent.sku, name: parent.sku, type: 'variable', status: 'publish', short_description: '', regular_price: '',
        images: [], categories: [], variations: [wcId + 1],
      } as never)
      assert.equal(result.success, true, JSON.stringify(result))
    }
    try {
      await load()
      const row = await db.product.findUniqueOrThrow({ where: { id: joining.id } })
      assert.deepEqual([row.parentId, row.lifecycleStatus, row.ownLifecycleStatus], [parent.id, 'ARCHIVED', 'ACTIVE'], 'precondition')
      assert.equal((await myJobs(joining.id)).length, 1)
      await load()
      assert.equal((await myJobs(joining.id)).length, 1)
      await drain()
      assert.deepEqual(postsFor(joining), [marked(joining)])
    } finally {
      shopVariations = []
    }
  })

  await t.test('another SKU under the stored id is never written to', async () => {
    const p = await product()
    remote(p).SKU = 'SOMETHING-ELSE'
    await setStatus(p.id, 'ARCHIVED')
    await drain()
    assert.deepEqual(postsFor(p), [])
    assert.equal((await myJobs(p.id))[0]!.status, 'PERMANENT_FAILED')
  })

  await t.test('the CSV import, the CSV bulk edit, the automatic archive and deactivating all reach the queue', async () => {
    const imported = await product()
    const form = new FormData()
    form.set('file', new File([`sku,name,type,lifecycleStatus\n${imported.sku},${imported.sku},SIMPLE,ARCHIVED\n`], 'products.csv', { type: 'text/csv' }))
    const result = await importProductsCsv(form)
    assert.equal((result as { updated?: number }).updated, 1, JSON.stringify(result))

    const bulk = await product()
    const store = createProductCsvStore(db)
    const found = (await store.findProductsBySku([bulk.sku]))[0]!
    await store.writeBatch([{
      id: found.id, sku: found.sku, expectedUpdatedAt: found.updatedAt,
      changes: [{ column: 'lifecycleStatus', label: 'Lifecycle status', field: 'lifecycleStatus', from: 'ACTIVE', to: 'ARCHIVED', value: 'ARCHIVED' }],
    }], PRODUCT_CSV_COLUMNS.filter((c) => c.key === 'lifecycleStatus'), { markWarehouse: true })

    const exhausted = await product({ status: 'EOL' })
    await archiveExhaustedEolProducts()

    await drain()
    for (const p of [imported, bulk, exhausted]) assert.deepEqual(postsFor(p), [marked(p)], p.sku)

    await bulkDeactivateProducts([imported.id])
    await drain()
    assert.deepEqual(postsFor(imported), [marked(imported), unmarkedPost(imported)], 'Archived to End of life is a return')
  })

  await t.test('without the sync permission the status is saved and nothing is queued: single, bulk, import and CSV', async () => {
    const single = await product()
    const bulk = await product()
    const imported = await product()
    const csv = await product()
    const importCsv = async () => {
      const form = new FormData()
      form.set('file', new File([`sku,name,type,lifecycleStatus\n${imported.sku},${imported.sku},SIMPLE,ARCHIVED\n`], 'products.csv', { type: 'text/csv' }))
      const result = await importProductsCsv(form)
      assert.equal((result as { updated?: number }).updated, 1, JSON.stringify(result))
    }
    const bulkEdit = async (markWarehouse: boolean) => {
      const store = createProductCsvStore(db)
      const found = (await store.findProductsBySku([csv.sku]))[0]!
      await store.writeBatch([{
        id: found.id, sku: found.sku, expectedUpdatedAt: found.updatedAt,
        changes: [{ column: 'lifecycleStatus', label: 'Lifecycle status', field: 'lifecycleStatus', from: 'ACTIVE', to: 'ARCHIVED', value: 'ARCHIVED' }],
      }], PRODUCT_CSV_COLUMNS.filter((c) => c.key === 'lifecycleStatus'), { markWarehouse })
    }
    const all = [single, bulk, imported, csv]
    // The bulk deactivate queues only a return, so its product is one IMS has already marked.
    await setStatus(bulk.id, 'ARCHIVED')
    await drain()
    const jobsBefore = (await myJobs()).length

    session.user.role = 'WAREHOUSE'
    try {
      await setStatus(single.id, 'ARCHIVED')
      await bulkDeactivateProducts([bulk.id])
      await importCsv()
      await bulkEdit(false)
    } finally {
      session.user.role = 'ADMIN'
    }
    for (const p of all) {
      assert.equal((await db.product.findUniqueOrThrow({ where: { id: p.id } })).lifecycleStatus, p === bulk ? 'EOL' : 'ARCHIVED', p.sku)
    }
    assert.equal((await myJobs()).length, jobsBefore, 'nothing was queued')
    await drain()
    for (const p of [single, imported, csv]) assert.deepEqual(postsFor(p), [], p.sku)
    assert.deepEqual(postsFor(bulk), [marked(bulk)], 'the mark stays')

    // With the permission each of the four queues a row.
    for (const p of all) await db.product.update({ where: { id: p.id }, data: { lifecycleStatus: p === bulk ? 'ARCHIVED' : 'ACTIVE', ownLifecycleStatus: p === bulk ? 'ARCHIVED' : 'ACTIVE' } })
    session.user.role = 'MANAGER'
    try {
      await setStatus(single.id, 'ARCHIVED')
      await bulkDeactivateProducts([bulk.id])
      await importCsv()
      await bulkEdit(true)
    } finally {
      session.user.role = 'ADMIN'
    }
    for (const p of all) assert.equal((await myJobs(p.id)).filter((j) => j.status === 'PENDING').length, 1, p.sku)
    await drain()
    for (const p of [single, imported, csv]) assert.deepEqual(postsFor(p), [marked(p)], p.sku)
    assert.deepEqual(postsFor(bulk), [marked(bulk), unmarkedPost(bulk)])
  })

  await t.test('before the Mintsoft step is live nothing is queued, and nothing is sent later', async () => {
    const p = await product()
    process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'mintsoft'
    try {
      await setStatus(p.id, 'ARCHIVED')
    } finally {
      delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
    }
    assert.deepEqual(await myJobs(p.id), [])
    await db.outboundShadowWrite.deleteMany({ where: { subjectId: p.id } })
  })
})
