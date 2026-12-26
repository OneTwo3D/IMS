import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * The sweep's claim takes at most `limit` marks WHATEVER PLAN PostgreSQL picks. `UPDATE ... WHERE id IN (SELECT ... LIMIT n
 * FOR UPDATE SKIP LOCKED)` does not promise that: a nested loop may run the subquery again for every outer row, and each rerun
 * skips the rows the statement already updated and locks the next ones. The planner settings below force that plan for this
 * process's connections only.
 */
test(
  'the sync sweep claims no more marks than its limit under a plan that reruns subqueries',
  { skip: process.env.RUN_DB_CONCURRENCY_TESTS !== '1' },
  async () => {
    config({ path: '.env.local', quiet: true })
    config({ quiet: true })
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_CONCURRENCY_TESTS=1')
    const url = new URL(process.env.DATABASE_URL)
    const forced = ['hashjoin', 'mergejoin', 'hashagg', 'material', 'sort'].map((name) => `-c enable_${name}=off`).join(' ')
    // Added to the URL's own options (before lib/db builds its pool); encodeURIComponent because `+` is not a space to PostgreSQL.
    const options = [url.searchParams.get('options'), forced].filter(Boolean).join(' ')
    url.searchParams.delete('options')
    process.env.DATABASE_URL = `${url.toString()}${url.search ? '&' : '?'}options=${encodeURIComponent(options)}`

    mock.module('@/lib/shopping', { namedExports: {
      pushProductMetadata: async () => ({ success: true }),
      enqueueStockSync: async () => {},
    } })
    mock.module('@/lib/domain/wms/product-sync-dispatch', { namedExports: {
      isAnyWmsConnectorEnabled: async () => false,
      syncWmsProductNow: async () => {},
    } })

    const { db } = await import('../../lib/db/index.ts')
    const { runProductSyncSweep } = await import('../../lib/products/csv-roundtrip/sync-sweep.ts')

    const [setting] = await db.$queryRawUnsafe<Array<{ enable_sort: string }>>('SHOW enable_sort')
    assert.equal(setting.enable_sort, 'off', 'the forced plan settings reached the connection')

    const tag = `sweepcap-${process.pid}-${Math.floor(performance.now())}`
    try {
      for (let i = 0; i < 3; i++) {
        const product = await db.product.create({ data: { sku: `${tag}-${i}`, name: `N${i}` } })
        // Older than anything another file may have left behind, so these are the ones the claim reaches first.
        await db.productSyncMark.create({ data: { productId: product.id, createdAt: new Date(Date.UTC(2000, 0, 1, 0, i)) } })
      }
      const out = await runProductSyncSweep({ limit: 2 })
      assert.equal(out.claimed, 2)
      const left = await db.productSyncMark.findMany({ where: { product: { sku: { startsWith: tag } } }, select: { attempts: true, product: { select: { sku: true } } } })
      assert.deepEqual(left.map((mark) => [mark.product.sku, mark.attempts]), [[`${tag}-2`, 0]], 'the third mark was neither claimed nor drained')
    } finally {
      await db.product.deleteMany({ where: { sku: { startsWith: tag } } })
    }
  },
)
