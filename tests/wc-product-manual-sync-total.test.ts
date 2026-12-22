import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

// The manual WooCommerce product pull reads "Imported X of N": N is the total of the WHOLE walk. Every request after the
// first is a keyset position further on, so its `x-wp-total` counts only what is left. Rows carry no SKU, so each is
// skipped without the import path: only the walk and the counting are under test.

const settings = new Map<string, string>()

mock.module('@/lib/db', {
  namedExports: {
    db: {
      setting: {
        findUnique: async ({ where }: { where: { key: string } }) =>
          settings.has(where.key) ? { key: where.key, value: settings.get(where.key)! } : null,
        findMany: async () => [],
        upsert: async ({ where, create, update }: { where: { key: string }; create: { value: string }; update: { value: string } }) => {
          settings.set(where.key, settings.has(where.key) ? update.value : create.value)
          return {}
        },
        deleteMany: async () => ({ count: 0 }),
      },
      product: { findFirst: async () => null },
      $executeRaw: async () => 1,
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn((await import('@/lib/db')).db),
    },
  },
})

const row = (id: number, hour: number) => ({ id, sku: '', date_modified_gmt: `2026-10-01T${String(hour).padStart(2, '0')}:00:00` })
let requests = 0
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async () => {
      requests++
      const page = requests === 1
        ? { data: [row(1, 1), row(2, 5), row(3, 9)], totalItems: 3 }
        : requests === 2
          ? { data: [row(3, 9), row(4, 13)], totalItems: 2 }
          : { data: [], totalItems: 0 }
      return { ...page, totalPages: 1, error: null }
    },
    wcPut: async () => ({ data: null, error: null }),
    describeWcPageWalkCeilingStall: () => 'ceiling',
    MAX_WC_PAGE_WALK_PAGES: 1000,
  },
})
// The manual pull hands its run to `after()`, which only exists inside a request.
mock.module('next/server', { namedExports: { after: (task: () => Promise<void>) => { void task() } } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })

test('the manual pull result counts against the whole walk, never against what was left at its last request', async () => {
  const { startManualWcProductSync, getManualWcProductSyncProgress } = await import('@/lib/connectors/woocommerce/sync/product-sync')
  await startManualWcProductSync()
  let progress = await getManualWcProductSyncProgress()
  for (let i = 0; i < 200 && progress.status === 'running'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    progress = await getManualWcProductSyncProgress()
  }
  assert.equal(progress.status, 'done', progress.message)
  // 4 rows were handled against a stated total of 3 (one appeared mid-walk): the total never trails the outcomes.
  assert.equal(progress.message, 'Imported 0 of 4 product(s) · 4 skipped')
})

test('a total stated by the first request is kept when later requests state fewer', async () => {
  const { syncAllWcProducts } = await import('@/lib/connectors/woocommerce/sync/product-sync')
  requests = 0
  const totals: number[] = []
  await syncAllWcProducts({ mode: 'manual_reconcile', onProgress: (snapshot) => { totals.push(snapshot.totalProducts) } })
  assert.ok(requests >= 2, 'the walk made a later request')
  assert.deepEqual([...new Set(totals)], [0, 3])
})
