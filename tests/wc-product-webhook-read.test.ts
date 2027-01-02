import assert from 'node:assert/strict'
import test, { beforeEach, mock } from 'node:test'

/**
 * The product webhook is a signal: the product (a variation's parent) is read over REST and imported, never the delivered body.
 * Mocked: no database, no network.
 */
const shop = {
  products: new Map<number, unknown>(),
  errors: new Map<number, string>(),
  throws: false,
  version: '3',
  reads: [] as string[],
  imports: [] as unknown[][],
  result: { success: true } as { success: boolean; error?: string },
}

mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string) => {
      shop.reads.push(path)
      if (shop.throws) throw new Error('The operation was aborted due to timeout')
      const id = Number(path.split('/').pop())
      const error = shop.errors.get(id)
      return error ? { data: null, error } : { data: shop.products.get(id) ?? null }
    },
  },
})
mock.module('@/lib/connectors/woocommerce/sync/product-sync', {
  namedExports: {
    snapshotProductSyncContext: async () => ({ creds: null, syncVersion: shop.version }),
    syncWcProductToIms: async (...args: unknown[]) => { shop.imports.push(args); return shop.result },
  },
})

const load = () => import('@/lib/connectors/woocommerce/sync/product-webhook-import')

let nextId = 100
function family() {
  const parentId = (nextId += 10)
  const parent = { id: parentId, sku: `P-${parentId}`, type: 'variable', status: 'publish', name: 'Nozzle', regular_price: '' }
  shop.products.set(parentId, parent)
  const variation = (n: number) => ({
    id: parentId + n, parent_id: parentId, sku: `P-${parentId}-${n}`, type: 'variation', status: 'publish',
    name: 'Nozzle - 0.4', regular_price: '199.95',
  })
  return { parent, variation }
}
const before = () => new Date(Date.now() - 5_000)

beforeEach(() => {
  shop.errors.clear()
  shop.throws = false
  shop.version = '3'
  shop.reads = []
  shop.imports = []
  shop.result = { success: true }
})

test('a variation delivery imports the parent as read from the shop, not the delivered body', async () => {
  const { importWcProductForWebhook } = await load()
  const f = family()
  assert.deepEqual(await importWcProductForWebhook(f.variation(1), before()), { success: true })
  assert.deepEqual(shop.reads, [`/products/${f.parent.id}`])
  assert.deepEqual(shop.imports, [[f.parent, '3', undefined, { skipArchivedUnpublished: true }]])
})

test('a simple product delivery imports what the shop answers, not the price in the body', async () => {
  const { importWcProductForWebhook } = await load()
  const read = { id: 7, sku: 'S-7', type: 'simple', status: 'publish', name: 'Widget', regular_price: '14.16' }
  shop.products.set(7, read)
  await importWcProductForWebhook({ ...read, regular_price: '17.34' } as never, before())
  assert.deepEqual(shop.imports.map((args) => args[0]), [read])
})

test('a body that does not say it is a variation is followed to the parent', async () => {
  const { importWcProductForWebhook } = await load()
  const f = family()
  shop.products.set(f.parent.id + 1, f.variation(1))
  await importWcProductForWebhook({ id: f.parent.id + 1, type: 'simple' })
  assert.deepEqual(shop.reads, [`/products/${f.parent.id + 1}`, `/products/${f.parent.id}`])
  assert.deepEqual(shop.imports.map((args) => args[0]), [f.parent])
})

test('deliveries received before a read started share that read; a later one reads again', async () => {
  const { importWcProductForWebhook } = await load()
  const f = family()
  const received = before()
  for (const n of [1, 2, 3]) assert.equal((await importWcProductForWebhook(f.variation(n), received)).success, true)
  assert.equal(shop.reads.length, 1)
  assert.equal(shop.imports.length, 1)
  await importWcProductForWebhook(f.variation(1), new Date(Date.now() + 5_000))
  assert.equal(shop.reads.length, 2, 'received after the read: the shop may have changed since')
  await importWcProductForWebhook(f.variation(1))
  assert.equal(shop.reads.length, 3, 'no receipt time: always read')
  shop.version = '4'
  await importWcProductForWebhook(f.variation(2), received)
  assert.equal(shop.reads.length, 4, 'the shop settings changed: read again')
})

test('a failed read or import is reported for retry and is not remembered as read', async () => {
  const { importWcProductForWebhook } = await load()
  const f = family()
  const received = before()
  shop.errors.set(f.parent.id, 'WC API error: 429 Too Many Requests')
  const limited = await importWcProductForWebhook(f.variation(1), received)
  assert.equal(limited.success, false)
  assert.match(limited.error ?? '', /429/)
  shop.errors.clear()
  shop.throws = true
  assert.equal((await importWcProductForWebhook(f.variation(1), received)).success, false)
  shop.throws = false
  shop.result = { success: false, error: 'db connection reset' }
  assert.equal((await importWcProductForWebhook(f.variation(1), received)).success, false)
  shop.result = { success: true }
  assert.equal((await importWcProductForWebhook(f.variation(1), received)).success, true)
  assert.equal(shop.reads.length, 4)
  assert.equal(shop.imports.length, 2)
})

test('an unusable answer imports nothing and is retried', async () => {
  const { importWcProductForWebhook } = await load()
  assert.equal((await importWcProductForWebhook({ id: 999_999, type: 'simple' })).success, false)
  assert.equal(shop.imports.length, 0)
})

test('a product the shop no longer has is acknowledged and nothing is imported', async () => {
  const { importWcProductForWebhook } = await load()
  shop.errors.set(8, 'WC API error: 404 Invalid ID.')
  assert.deepEqual(await importWcProductForWebhook({ id: 8, type: 'simple' }), { success: true, gone: true })
  assert.equal(shop.imports.length, 0)
})
