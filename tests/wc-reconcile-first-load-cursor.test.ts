import assert from 'node:assert/strict'
import { cursorRaw } from './helpers/cursor-raw'
import test, { mock } from 'node:test'

/**
 * A RECONCILE WITH NO CURSOR OF ITS OWN, AFTER A FIRST LOAD THAT IMPORTED ONLY OPEN ORDERS.
 *
 * The reconcile always reads `completed`. With IMS already holding orders but no `last_wc_order_reconcile_at`, the walk had no
 * `modified_after` and read the store's whole completed history. It now starts at the opening-stock instant the first load
 * recorded, less the pull-cursor overlap; with no instant on record (an empty install) the full walk stays.
 *
 * REVERT EVIDENCE: remove the `readOpeningStockCutoff` block after `let lastSync = ...` in order-import.ts and the first test fails
 * (modified_after is undefined).
 */

const state = {
  settings: new Map<string, string>(),
  facts: undefined as unknown,
  hasOrder: true,
  modifiedAfter: [] as Array<string | undefined>,
}

mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })
mock.module('@/lib/settings-store', {
  namedExports: {
    getSettingValue: async (key: string) => state.settings.get(key) ?? null,
    getSettingValues: async (keys: string[]) => new Map(keys.map((key) => [key, state.settings.get(key)])),
  },
})
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string, params: Record<string, string> = {}) => {
      if (path === '/orders' && params?.status !== 'cancelled' && params?.status !== 'trash') state.modifiedAfter.push(params.modified_after)
      return { data: [], totalPages: 1, totalItems: 0 }
    },
    wcPut: async () => ({ data: null }),
    MAX_WC_PAGE_WALK_PAGES: 1000,
    describeUnendedWcPageWalk: (collection: string, pagesRead: number) => `The WooCommerce ${collection} walk did not reach an empty page within ${pagesRead} page(s).`,
  },
})

const sweepDb: Record<string, unknown> = {}
mock.module('@/lib/db', {
  namedExports: {
    db: Object.assign(sweepDb, {
      setting: {
        findUnique: async ({ where }: { where: { key: string } }) => {
          const value = state.settings.get(where.key)
          return value === undefined ? null : { key: where.key, value }
        },
        findMany: async ({ where }: { where: { key: { in: string[] } } }) =>
          where.key.in.flatMap((key) => (state.settings.has(key) ? [{ key, value: state.settings.get(key)! }] : [])),
        deleteMany: async () => ({ count: 0 }),
        upsert: async ({ where, create }: { where: { key: string }; create: { value: string } }) => {
          state.settings.set(where.key, create.value)
          return {}
        },
      },
      salesOrder: { findFirst: async () => (state.hasOrder ? { id: 'so-any' } : null) },
      firstLoadApplyRun: { findFirst: async () => (state.facts === undefined ? null : { facts: state.facts }) },
      $queryRaw: async () => [],
      $executeRaw: cursorRaw((key, value) => { state.settings.set(key, value) }),
      $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(sweepDb),
    }),
  },
})

const CUTOFF = '2026-11-05T00:00:00.000Z'
/** The form the sweep sends: GMT, second precision, no zone suffix. */
const gmt = (iso: string) => iso.replace(/\.\d{3}Z$/, '')

function reset(overrides: Record<string, string> = {}, facts: unknown = { openingStockCutoffAt: CUTOFF }) {
  state.settings = new Map<string, string>([
    ['wc_initial_import_completed', 'true'],
    ['wc_sync_order_statuses', JSON.stringify(['processing'])],
    ...Object.entries(overrides),
  ])
  state.facts = facts
  state.hasOrder = true
  state.modifiedAfter = []
}

async function sweep(mode: 'poll' | 'reconcile') {
  const { syncNewWcOrders } = await import('@/lib/connectors/woocommerce/sync/order-import')
  return syncNewWcOrders({ mode })
}

test('reconcile with no cursor and an opening-stock cutoff starts at cutoff minus the overlap', async () => {
  reset()
  await sweep('reconcile')
  const { WC_PULL_CURSOR_OVERLAP_MS } = await import('@/lib/connectors/woocommerce/sync/read-cursor')
  const expected = gmt(new Date(Date.parse(CUTOFF) - WC_PULL_CURSOR_OVERLAP_MS).toISOString())
  assert.ok(state.modifiedAfter.length > 0, 'the walk ran')
  assert.ok(state.modifiedAfter.every((after) => after === expected), `every read is bounded at ${expected}, got ${state.modifiedAfter}`)
})

test('reconcile with no cursor and NO cutoff on record keeps the full walk', async () => {
  reset({}, null)
  await sweep('reconcile')
  assert.ok(state.modifiedAfter.length > 0)
  assert.ok(state.modifiedAfter.every((after) => after === undefined), 'no bound without a cutoff')
})

test('reconcile with a stored cursor ignores the cutoff', async () => {
  reset({ last_wc_order_reconcile_at: '2026-12-01T00:00:00.000Z' })
  await sweep('reconcile')
  assert.deepEqual([...new Set(state.modifiedAfter)], [gmt('2026-12-01T00:00:00.000Z')])
})

test('the poll is untouched: no cursor stays a full walk even with a cutoff on record', async () => {
  reset()
  await sweep('poll')
  assert.ok(state.modifiedAfter.every((after) => after === undefined))
})

test('an install holding no orders keeps the full walk', async () => {
  reset()
  state.hasOrder = false
  await sweep('reconcile')
  assert.ok(state.modifiedAfter.every((after) => after === undefined))
})

test('a malformed cutoff fails the run instead of walking the whole history', async () => {
  reset({}, { openingStockCutoffAt: 'not-a-date' })
  await assert.rejects(() => sweep('reconcile'), /not a readable date/)
  assert.equal(state.modifiedAfter.length, 0)
})
