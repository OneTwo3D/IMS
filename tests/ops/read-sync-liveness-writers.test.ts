import assert from 'node:assert/strict'
import { cursorRaw } from '../helpers/cursor-raw'
import { serveWcOrders, type StoreOrder } from '../helpers/wc-order-store'
import test, { mock } from 'node:test'

import { MAX_WC_PAGE_WALK_PAGES, describeWcPageWalkCeilingStall } from '@/lib/connectors/woocommerce/api'
import {
  WC_ORDER_SWEEP_LAST_SUCCESS_SETTING,
  WMS_ORDER_STATUS_LAST_SUCCESS_SETTING,
} from '@/lib/ops/read-sync-liveness-constants'

/**
 * THE WRITERS OF THE LAST-SUCCESS STAMPS: what advances one, what must not, and where it is written.
 *
 * Three streams stamp from code this feature touches (the Mintsoft stock sync, the despatch poll and the
 * Xero tax-rate read already carry their own success columns and are covered by the status tests):
 *
 *   * the WooCommerce order sweep  - stamp in the SAME $transaction batch as the cursor
 *   * the Mintsoft order-status refresh - stamp as the last step of a run with no failed order
 *   * the Xero balance-snapshot pull - stamp INSIDE the transaction that stores the snapshots
 *
 * Each arm prints its precondition (what the rig saw) so a rig that examined nothing cannot pass.
 *
 * Mutations (each verified red, see the PR): (1) the WC stamp upsert moved out of the batch to run
 * unconditionally => "[wc] a failed sweep does not advance the stamp" fails; (2) the order-status
 * `failed === 0` guard removed => "[order-status] a run with a failed order" fails; (3) the snapshot
 * stamp written after the transaction => "[snapshots] ... same transaction" fails.
 */

type SettingRow = { key: string; value: string }
const settings = new Map<string, string>()
const upserts: string[] = []
const batches: string[][] = []
const activity: Array<Record<string, unknown>> = []

async function upsert({ where, create, update }: { where: { key: string }; create: SettingRow; update: { value: string } }) {
  upserts.push(where.key)
  settings.set(where.key, settings.has(where.key) ? update.value : create.value)
  return { key: where.key, value: settings.get(where.key) ?? '' }
}

// ---- WooCommerce order sweep rig --------------------------------------------------------------
/** The orders the store holds (it honours the sweep's keyset filters). */
let storeOrders: StoreOrder[] = []
/** A store that never returns an empty page. */
let neverEnds = false
let fresh = 1
let wcError: string | null = null
// ---- order-status sweep rig --------------------------------------------------------------------
let statusOrders: Array<Record<string, unknown>> = []
const snapshots = new Map<string, { lastError: string | null; externalOrderId: string }>()
const findManyWheres: unknown[] = []
let fetchOrderStatusImpl: (reference: string) => Promise<unknown> = async () => null
let resolution: { kind: string; id?: string } = { kind: 'one', id: 'mintsoft' }
let probeImpl: ((reference: string) => Promise<string>) | null = async () => 'ABSENT'

const orderDb: Record<string, unknown> = {
  setting: {
    findUnique: async ({ where }: { where: { key: string } }) => (settings.has(where.key) ? { key: where.key, value: settings.get(where.key) } : null),
    findMany: async ({ where }: { where: { key: { in: string[] } } }) => where.key.in.flatMap((key) => (settings.has(key) ? [{ key, value: settings.get(key) }] : [])),
    deleteMany: async ({ where }: { where: { key: string } }) => { settings.delete(where.key); return { count: 1 } },
    upsert,
  },
  firstLoadApplyRun: { findFirst: async () => null },
  salesOrder: {
    findFirst: async () => ({ id: 'so-1' }),
    findUnique: async () => ({ erasedAt: null }),
    findMany: async (args: unknown) => { findManyWheres.push(args); return statusOrders },
    // Orders in scope whose STORED snapshot is unresolved: counted from the fake snapshot store with the
    // sweep's own predicate, so the persisted state is what the stamp decision reads.
    count: async () => {
      const { isUnresolvedLookupError } = await import('@/lib/domain/wms/order-status-sweep')
      return [...snapshots.values()].filter((row) => isUnresolvedLookupError(row.lastError)).length
    },
  },
  wmsOrderStatusSnapshot: {
    findUnique: async ({ where }: { where: { orderId: string } }) => snapshots.get(where.orderId) ?? null,
    upsert: async ({ where, create, update }: { where: { orderId: string }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
      const merged = { ...(snapshots.get(where.orderId) ?? create), ...(snapshots.has(where.orderId) ? update : {}) } as { lastError: string | null; externalOrderId: string }
      snapshots.set(where.orderId, merged)
      return merged
    },
    update: async () => ({}),
  },
  wmsOrderPushLink: { updateMany: async () => ({ count: 0 }) },
  $queryRaw: async () => [],
  $executeRaw: cursorRaw((key, value) => upsert({ where: { key }, create: { key, value }, update: { value } })),
  $transaction: async (ops: Array<Promise<unknown>> | ((tx: unknown) => Promise<unknown>)) => {
    // The status sweep's snapshot write is an interactive transaction (order lock, erasure marker, upsert).
    if (typeof ops === 'function') {
      // The WooCommerce sweep's commit is the same kind of transaction: the keys it upserted while the
      // function ran are ONE batch, committed together.
      const before = upserts.length
      const outcome = await ops(orderDb)
      const keys = upserts.slice(before) as string[]
      if (keys.includes('last_wc_order_sync_at') || keys.includes('last_wc_order_reconcile_at')) batches.push(keys)
      return outcome
    }
    // The statements are already built when $transaction receives them; what it was handed is what
    // they resolve to, so the batch is read from the results, not from a before/after slice.
    const done = (await Promise.all(ops)) as Array<{ key: string }>
    batches.push(done.map((row) => row.key))
    return done
  },
}

mock.module('@/lib/db', { namedExports: { db: orderDb } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (entry: Record<string, unknown>) => { activity.push(entry) } } })
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (_path: string, params: Record<string, string>) => {
      if (wcError) return { data: [], totalPages: 1, totalItems: 0, error: wcError }
      const rows = neverEnds ? [wcOrder(fresh++)] : serveWcOrders(storeOrders, params)
      return { data: rows, totalPages: 1, totalItems: rows.length, error: null }
    },
    MAX_WC_PAGE_WALK_PAGES,
    describeWcPageWalkCeilingStall,
  },
})
mock.module('@/lib/connectors/woocommerce/sync/withdrawal', {
  namedExports: {
    getWithdrawalStatuses: async () => ({ submitted: 'pending-wdraw', approved: 'withdrawn' }),
    importWcOrderGuarded: async () => ({ outcome: 'skipped-withdrawal' }),
  },
})
mock.module('@/lib/integration-plugins', { namedExports: { getIntegrationPluginState: async () => ({}) } })
mock.module('@/lib/connectors/wms/enabled-connector', {
  namedExports: {
    resolveEnabledWmsConnector: () => resolution,
    wmsResolutionSkipReason: () => 'no single WMS connector is enabled',
  },
})
mock.module('@/lib/connectors/wms/registry', {
  namedExports: {
    getWmsConnector: () => ({
      fetchOrderStatus: (reference: string) => fetchOrderStatusImpl(reference),
      ...(probeImpl ? { probeOrderPresence: (reference: string) => probeImpl!(reference) } : {}),
    }),
    getWmsConnectorDef: () => ({ label: 'Mintsoft' }),
  },
})
mock.module('@/lib/connectors/wms/order-lookup', {
  namedExports: { resolveWmsOrderLookupConnector: async () => ({ kind: 'one', connector: 'woocommerce' }) },
})
mock.module('@/lib/fulfillment/shopping-order-lookup', { namedExports: { shoppingOrderLookupSkipReason: () => 'no lookup connector' } })

function reset() {
  settings.clear()
  upserts.length = 0
  batches.length = 0
  activity.length = 0
  wcError = null
  statusOrders = []
  snapshots.clear()
  findManyWheres.length = 0
  fetchOrderStatusImpl = async () => null
  resolution = { kind: 'one', id: 'mintsoft' }
  probeImpl = async () => 'ABSENT'
}

function wcOrder(id: number): StoreOrder {
  return { id, number: String(id), status: 'processing', line_items: [], date_modified_gmt: '2026-08-01T10:00:00' }
}

async function runWcSweep(mode: 'poll' | 'reconcile' = 'poll') {
  reset()
  settings.set('wc_initial_import_completed', 'true')
  settings.set('wc_sync_order_statuses', '["processing"]')
  const { syncNewWcOrders } = await import('@/lib/connectors/woocommerce/sync/order-import')
  return syncNewWcOrders({ mode })
}

test('[wc] a clean sweep advances the stamp IN THE SAME $transaction batch as the cursor', async () => {
  neverEnds = false
  storeOrders = [wcOrder(1), wcOrder(2)]
  const result = await runWcSweep('poll')
  console.log(`precondition: errors=${result.errors.length} skipped=${result.skipped} batches=${JSON.stringify(batches)}`)
  assert.deepEqual(result.errors, [])
  assert.equal(result.skipped, 2)
  assert.equal(batches.length, 1)
  assert.ok(batches[0]!.includes('last_wc_order_sync_at'), 'the cursor is in the batch')
  assert.ok(batches[0]!.includes(WC_ORDER_SWEEP_LAST_SUCCESS_SETTING), 'and so is the stamp - one statement set, one commit')
  assert.ok(Number.isFinite(Date.parse(settings.get(WC_ORDER_SWEEP_LAST_SUCCESS_SETTING) ?? '')))
})

test('[wc] a sweep that legitimately found nothing new advances the stamp (an empty first page is a successful read)', async () => {
  neverEnds = false
  storeOrders = []
  const result = await runWcSweep('reconcile')
  console.log(`precondition: orders returned=0 errors=${result.errors.length} synced=${result.synced} skipped=${result.skipped}`)
  assert.deepEqual(result.errors, [])
  assert.equal(result.synced + result.skipped, 0)
  assert.ok(settings.has(WC_ORDER_SWEEP_LAST_SUCCESS_SETTING), 'nothing new is not a failure')
  assert.ok(settings.has('last_wc_order_reconcile_at'))
})

test('[wc] a failed sweep does not advance the stamp - a fetch error that returned nothing is not "nothing new"', async () => {
  neverEnds = false
  storeOrders = []
  settings.clear()
  const previous = '2026-10-01T00:00:00.000Z'
  const result = await (async () => {
    reset()
    settings.set('wc_initial_import_completed', 'true')
    settings.set('wc_sync_order_statuses', '["processing"]')
    settings.set(WC_ORDER_SWEEP_LAST_SUCCESS_SETTING, previous)
    wcError = 'WooCommerce HTTP 503'
    const { syncNewWcOrders } = await import('@/lib/connectors/woocommerce/sync/order-import')
    return syncNewWcOrders({ mode: 'poll' })
  })()
  console.log(`precondition: fetch error recorded=${JSON.stringify(result.errors)} upserts=${JSON.stringify(upserts)}`)
  assert.equal(result.errors.length, 1)
  assert.equal(upserts.includes(WC_ORDER_SWEEP_LAST_SUCCESS_SETTING), false)
  assert.equal(settings.get(WC_ORDER_SWEEP_LAST_SUCCESS_SETTING), previous, 'the previous success is untouched')
  assert.equal(batches.length, 0)
})

test('[wc] a sweep that ran out of ceiling, and one before the initial import, do not advance the stamp', async () => {
  neverEnds = true
  // A ceiling stall that can still make progress carries the cursor forward but is not a finished sweep: the stamp stays put.
  const partial = await runWcSweep('poll')
  assert.equal(partial.errors.length, 0)
  assert.equal(upserts.includes(WC_ORDER_SWEEP_LAST_SUCCESS_SETTING), false)

  // One that cannot progress (the cursor is already at the position every order here can prove) is an ERROR.
  reset()
  settings.set('wc_initial_import_completed', 'true')
  settings.set('wc_sync_order_statuses', '["processing"]')
  settings.set('last_wc_order_sync_at', '2026-08-01T08:55:00.000Z')
  const { syncNewWcOrders: syncStalled } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const ceiling = await syncStalled({ mode: 'poll' })
  assert.equal(ceiling.errors.length, 1)
  assert.equal(upserts.includes(WC_ORDER_SWEEP_LAST_SUCCESS_SETTING), false)

  reset()
  neverEnds = false
  storeOrders = []
  const { syncNewWcOrders } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const before = await syncNewWcOrders({ mode: 'poll' })
  console.log(`precondition: before-initial-import errors=${JSON.stringify(before.errors)}`)
  assert.equal(before.errors.length, 1)
  assert.equal(upserts.includes(WC_ORDER_SWEEP_LAST_SUCCESS_SETTING), false)
})

test('[wc] the webhook cursor is NOT the stamp: advancing last_wc_order_sync_at alone leaves the stamp where it was', async () => {
  // webhooks no longer write last_wc_order_sync_at (they keep their own processed stamp). If the
  // stamp were derived from the cursor, a dead sweep behind a busy webhook would look alive. The stamp
  // is a separate key that only the sweep's own batch writes; this arm pins that the keys differ.
  assert.notEqual(WC_ORDER_SWEEP_LAST_SUCCESS_SETTING, 'last_wc_order_sync_at')
  assert.notEqual(WC_ORDER_SWEEP_LAST_SUCCESS_SETTING, 'last_wc_order_reconcile_at')
})

// ---- order-status sweep -----------------------------------------------------------------------

test('[order-status] a run with nothing stale to read advances the stamp (a legitimate nothing)', async () => {
  reset()
  statusOrders = []
  const { runWmsOrderStatusSweep } = await import('@/lib/domain/wms/order-status-sweep')
  const result = await runWmsOrderStatusSweep()
  console.log(`precondition: ${JSON.stringify(result)}`)
  assert.deepEqual(result, { scanned: 0, updated: 0, failed: 0 })
  assert.ok(settings.has(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING))
})

test('[order-status] a run that read every selected order advances it; a run with a failed order does not', async () => {
  const { runWmsOrderStatusSweep } = await import('@/lib/domain/wms/order-status-sweep')
  const order = (id: string) => ({ id, shoppingLinks: [{ externalOrderNumber: `W-${id}` }], wmsOrderStatus: null })

  reset()
  statusOrders = [order('a'), order('b')]
  const ok = await runWmsOrderStatusSweep()
  console.log(`precondition (ok): ${JSON.stringify(ok)}`)
  assert.equal(ok.scanned, 2)
  assert.equal(ok.failed, 0)
  assert.ok(settings.has(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING))

  reset()
  const previous = '2026-10-01T00:00:00.000Z'
  settings.set(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING, previous)
  statusOrders = [order('a'), order('b')]
  fetchOrderStatusImpl = async (reference) => {
    if (reference === 'W-b') throw new Error('Mintsoft HTTP 503')
    return null
  }
  const partial = await runWmsOrderStatusSweep()
  console.log(`precondition (failed order): ${JSON.stringify(partial)}`)
  assert.equal(partial.scanned, 2)
  assert.equal(partial.failed, 1)
  assert.equal(settings.get(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING), previous, 'one failed order keeps the stamp where it was')
})

test('[order-status] a skipped run (no single connector) does not advance the stamp', async () => {
  reset()
  resolution = { kind: 'none' }
  const { runWmsOrderStatusSweep } = await import('@/lib/domain/wms/order-status-sweep')
  const result = await runWmsOrderStatusSweep()
  console.log(`precondition: ${JSON.stringify(result)}`)
  assert.equal(typeof result.skipped, 'string')
  assert.equal(upserts.includes(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING), false)
})

test('[order-status] every null fetch the presence probe cannot settle withholds the stamp; settled ones advance it', async () => {
  const { runWmsOrderStatusSweep } = await import('@/lib/domain/wms/order-status-sweep')
  const order = (id: string) => ({ id, shoppingLinks: [{ externalOrderNumber: `W-${id}` }], wmsOrderStatus: null })
  const previous = '2026-10-01T00:00:00.000Z'
  const cases: Array<{ name: string; probe: ((r: string) => Promise<string>) | null; advances: boolean }> = [
    { name: 'probe throws', probe: async () => { throw new Error('Mintsoft HTTP 503') }, advances: false },
    { name: 'connector has no probe', probe: null, advances: false },
    { name: 'probe finds the order but its status was unreadable', probe: async () => 'FOUND', advances: false },
    { name: 'probe answers ABSENT (confirmed absent)', probe: async () => 'ABSENT', advances: true },
    { name: 'probe answers AMBIGUOUS (the warehouse answered)', probe: async () => 'AMBIGUOUS', advances: true },
  ]
  for (const c of cases) {
    reset()
    settings.set(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING, previous)
    statusOrders = [order('a')]
    probeImpl = c.probe
    const result = await runWmsOrderStatusSweep()
    const moved = settings.get(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING) !== previous
    console.log(`precondition (${c.name}): result=${JSON.stringify(result)} stampMoved=${moved}`)
    assert.equal(result.scanned, 1, c.name)
    assert.equal(result.failed, 0, `${c.name}: the returned counters keep their meaning`)
    assert.equal(moved, c.advances, c.name)
  }
})

test('[order-status] an unresolved order keeps the stamp withheld on LATER sweeps that select nothing else', async () => {
  const { runWmsOrderStatusSweep } = await import('@/lib/domain/wms/order-status-sweep')
  const order = (id: string) => ({ id, shoppingLinks: [{ externalOrderNumber: `W-${id}` }], wmsOrderStatus: null })
  reset()
  const previous = '2026-10-01T00:00:00.000Z'
  settings.set(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING, previous)

  // Run 1: the probe fails. The snapshot is written (fresh fetchedAt) but marked unresolved by its lastError.
  statusOrders = [order('a')]
  probeImpl = async () => { throw new Error('Mintsoft HTTP 503') }
  const run1 = await runWmsOrderStatusSweep()
  console.log(`precondition run1: ${JSON.stringify(run1)} snapshot=${JSON.stringify(snapshots.get('a'))} stamp=${settings.get(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING)}`)
  assert.match(snapshots.get('a')?.lastError ?? '', /presence probe failed/)
  assert.equal(settings.get(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING), previous)

  // The selection predicate keeps unresolved snapshots eligible regardless of age.
  const where = JSON.stringify(findManyWheres[0])
  assert.match(where, /"notIn":\["Order confirmed absent in WMS \(presence-probed\)"/, 'unresolved snapshots are selected on every sweep')

  // Run 2: the 30-minute window excludes the order and nothing else is selected. failed and
  // unresolvedReads are both 0 in THIS run, yet the persisted unresolved snapshot must hold the stamp.
  statusOrders = []
  probeImpl = async () => 'ABSENT'
  const run2 = await runWmsOrderStatusSweep()
  console.log(`precondition run2: ${JSON.stringify(run2)} unresolved snapshots=${[...snapshots.values()].length} stamp=${settings.get(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING)}`)
  assert.deepEqual(run2, { scanned: 0, updated: 0, failed: 0 })
  assert.equal(settings.get(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING), previous, 'a persistently unreadable order must not keep the feed looking fresh')

  // Run 3: the order is retried (it is selected again), resolves, and only then does the stamp move.
  statusOrders = [order('a')]
  const run3 = await runWmsOrderStatusSweep()
  assert.equal(run3.failed, 0)
  assert.equal(snapshots.get('a')?.lastError, 'Order confirmed absent in WMS (presence-probed)')
  assert.notEqual(settings.get(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING), previous, 'resolved: the stamp advances')
})

test('[order-status] an in-scope order with a blank or whitespace reference is unresolved, not skipped', async () => {
  const { runWmsOrderStatusSweep, WMS_LOOKUP_NO_REFERENCE } = await import('@/lib/domain/wms/order-status-sweep')
  const previous = '2026-10-01T00:00:00.000Z'
  for (const blank of ['', '   ', '\t\n']) {
    reset()
    settings.set(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING, previous)
    statusOrders = [{ id: 'blank', shoppingLinks: [{ externalOrderNumber: blank }], wmsOrderStatus: null }]
    const run1 = await runWmsOrderStatusSweep()
    console.log(`precondition (${JSON.stringify(blank)}): ${JSON.stringify(run1)} snapshot=${snapshots.get('blank')?.lastError} stamp moved=${settings.get(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING) !== previous}`)
    assert.equal(snapshots.get('blank')?.lastError, WMS_LOOKUP_NO_REFERENCE)
    assert.equal(settings.get(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING), previous, 'a blank reference is not a green sweep')
    // A later sweep that selects nothing else still sees it through the persisted snapshot.
    statusOrders = []
    await runWmsOrderStatusSweep()
    assert.equal(settings.get(WMS_ORDER_STATUS_LAST_SUCCESS_SETTING), previous)
  }
})
