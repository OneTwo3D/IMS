import assert from 'node:assert/strict'
import { cursorRaw } from './helpers/cursor-raw'
import test, { mock } from 'node:test'

/**
 * The initial import stamps the poll cursor and must seed the reconcile cursor beside it, at the opening-stock cutoff less the
 * overlap, so a fresh install never reaches the cursorless reconcile. No cutoff on record: nothing is seeded.
 *
 * REVERT EVIDENCE: remove the `last_wc_order_reconcile_at` advance in initial-import.ts and the seeding test fails.
 */

const settings = new Map<string, string>()
let facts: unknown

mock.module('next/server', { namedExports: { after: (fn: () => Promise<void> | void) => { void Promise.resolve(fn()) } } })
mock.module('@/lib/db', {
  namedExports: {
    db: {
      setting: {
        findUnique: async ({ where }: { where: { key: string } }) => (settings.has(where.key) ? { key: where.key, value: settings.get(where.key)! } : null),
        findMany: async ({ where }: { where: { key: { in: string[] } } }) => where.key.in.filter((k) => settings.has(k)).map((k) => ({ key: k, value: settings.get(k)! })),
        upsert: async ({ where, create, update }: { where: { key: string }; create: { key: string; value: string }; update: { value: string } }) => {
          settings.set(where.key, settings.has(where.key) ? update.value : create.value)
          return { key: where.key, value: settings.get(where.key) ?? '' }
        },
      },
      shoppingOrderLink: { findMany: async () => [] },
      firstLoadApplyRun: { findFirst: async () => (facts === undefined ? null : { facts }) },
      $transaction: async function (this: unknown, fn: (tx: unknown) => Promise<unknown>) { return fn(this) },
      $executeRaw: cursorRaw((key, value) => settings.set(key, value)),
    },
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: () => {} } })

import { MAX_WC_PAGE_WALK_PAGES, describeUnendedWcPageWalk, describeUnreadWcPage } from '@/lib/connectors/woocommerce/api'

mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (_path: string, params: Record<string, string>) => {
      const rows = String(params.page ?? '1') === '1' ? [{ id: 1, number: '1', line_items: [], status: 'processing' }] : []
      return { data: rows, totalPages: 1, totalItems: rows.length, error: null }
    },
    MAX_WC_PAGE_WALK_PAGES,
    describeUnendedWcPageWalk,
    describeUnreadWcPage,
  },
})
mock.module('@/lib/connectors/woocommerce/sync/withdrawal', {
  namedExports: {
    getWithdrawalStatuses: async () => ({ submitted: 'pending-wdraw', approved: 'withdrawn' }),
    importWcOrderGuarded: async (order: { id: number }) => ({ outcome: 'imported', result: { success: true, orderId: `ims-${order.id}` }, compensationFailed: false }),
  },
})

const CUTOFF = '2026-11-05T00:00:00.000Z'

async function run() {
  settings.clear()
  settings.set('wc_sync_order_statuses', '["processing"]')
  const { runInitialImport } = await import('@/lib/connectors/woocommerce/sync/initial-import')
  return runInitialImport({ status: 'running' as const, message: '', activeOrdersImported: 0, activeOrdersSkipped: 0, totalOrders: 0, currentPage: 0, totalPages: 0, errors: [] as string[] })
}

test('a real pass seeds the reconcile cursor at cutoff minus the overlap, beside the poll cursor', async () => {
  facts = { openingStockCutoffAt: CUTOFF }
  const result = await run()
  assert.equal(result.stamped, true)
  const { WC_PULL_CURSOR_OVERLAP_MS } = await import('@/lib/connectors/woocommerce/sync/read-cursor')
  assert.equal(settings.get('last_wc_order_reconcile_at'), new Date(Date.parse(CUTOFF) - WC_PULL_CURSOR_OVERLAP_MS).toISOString())
  assert.ok(settings.has('last_wc_order_sync_at'), 'the poll cursor is still stamped')
  assert.deepEqual(JSON.parse(settings.get('last_wc_order_reconcile_at_statuses') ?? 'null'), ['completed', 'pending-wdraw', 'processing', 'withdrawn'], 'the seeded cursor carries its selection, so a later widening is detectable')
})

test('a failing cutoff read leaves completion UNSTAMPED, so the import can be retried', async () => {
  facts = { openingStockCutoffAt: 'not-a-date' }
  const failed = await run()
  assert.equal(failed.outcome, 'threw')
  assert.equal(failed.stamped, false)
  assert.match(failed.progress.message, /not a readable date/)
  assert.equal(settings.has('wc_initial_import_completed'), false)
  assert.equal(settings.has('last_wc_order_sync_at'), false)
  facts = { openingStockCutoffAt: CUTOFF }
  const retry = await run()
  assert.equal(retry.stamped, true, 'the retry completes')
  assert.equal(settings.get('wc_initial_import_completed'), 'true')
})

test('no cutoff on record: the reconcile cursor is not seeded', async () => {
  facts = undefined
  const result = await run()
  assert.equal(result.stamped, true)
  assert.equal(settings.has('last_wc_order_reconcile_at'), false)
  assert.ok(settings.has('last_wc_order_sync_at'))
})
