/**
 * THE SECOND-CONNECTOR SEAM, THREE MORE PRODUCTION WRAPPERS ENTERED FROM OUTSIDE.
 *
 * tests/wms-second-connector-seam-production.test.ts enters the ASN, /sync, onboarding, product-sync
 * and dispatch-sweep entrypoints with the fictitious `acme-wms` connector active. Three wrappers were
 * still reached only at their core, which is where the connector, its id and its port are handed IN
 * by the test rather than derived by production:
 *
 *   - runPostMaintenanceRecheckForActiveConnector  (resolve connector, route on hooks.bookedInRecheck)
 *   - runWmsOrderPushSweep                         (resolve, pushOrder capability, schema gate, lock, port)
 *   - runWmsOrderReconcileSweep                    (resolve, fetchOrderStatus capability, deps, job row)
 *
 * Here each is called with no arguments that name a connector. What is observed is what the wrapper
 * derives: the id it passes to the lock, the id every query it issues is scoped to, the connector
 * whose methods the derived deps call, and the arms it takes when the connector lacks a capability.
 *
 * The database is a RECORDING double: every `db.<model>.<method>(args)` is logged and answered with
 * an empty result unless a case seeds one. The advisory lock is a process boundary (a pinned pg
 * session) and is replaced by a recorder that runs the body inline; nothing else under test is mocked.
 */
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import {
  ACME_WMS_ID,
  AcmeWmsConnector,
  SEAM_WMS_CONNECTOR_IDS,
  acmeWmsRegistration,
  makeAcmeWarehouse,
  seamRegistryExports,
  seamWmsTypesExports,
} from './helpers/fictitious-wms-connector.ts'
import * as realTypes from '../lib/connectors/wms/types.ts'
import * as realPlugins from '../lib/integration-plugins.ts'
import { createRegisteredWmsConnectorRegistry } from '../lib/connectors/wms/registry.ts'
import type { WmsConnectorHooks } from '../lib/connectors/wms/connector-hooks.ts'

const WMS_BOOKED_IN_RECHECK_DUE_KEY = 'wms_booked_in_recheck_due_since'
const WINDOW_ENDED_AT = '2026-09-11T22:15:00.000Z'

// --- the recording database ----------------------------------------------------------------

type Call = { model: string; method: string; args: unknown }
const calls: Call[] = []
const rows = new Map<string, string>()
let openAsns: Array<{ externalAsnId: string }> = []
/** Per-case seeds: `${model}.${method}` -> value returned instead of the empty default. */
const seeds = new Map<string, unknown>()

function emptyFor(method: string): unknown {
  if (method === 'findMany') return []
  if (method === 'count') return 0
  if (method === 'updateMany' || method === 'deleteMany' || method === 'createMany') return { count: 0 }
  if (method === 'create') return { id: 'job-1' }
  return null
}

function modelDouble(model: string): unknown {
  return new Proxy({}, {
    get: (_t, method: string) => async (args: Record<string, unknown> = {}) => {
      calls.push({ model, method, args })
      if (model === 'setting' && method === 'findUnique') {
        const key = (args as { where: { key: string } }).where.key
        const value = rows.get(key)
        return value === undefined ? null : { key, value }
      }
      if (model === 'setting' && method === 'deleteMany') {
        for (const k of (args as { where: { key: { in: string[] } } }).where.key.in) rows.delete(k)
        return { count: 0 }
      }
      if (model === 'wmsAsnMap' && method === 'findMany') return openAsns
      const key = `${model}.${method}`
      return seeds.has(key) ? seeds.get(key) : emptyFor(method)
    },
  })
}

const modelCache = new Map<string, unknown>()
const dbDouble: Record<string, unknown> = new Proxy({} as Record<string, unknown>, {
  get(_t, prop: string) {
    if (prop === 'then') return undefined
    if (prop === '$transaction') return async (fn: (tx: unknown) => Promise<unknown>) => fn(dbDouble)
    if (prop === '$executeRaw' || prop === '$executeRawUnsafe') return async () => 0
    if (prop === '$queryRawUnsafe') {
      // The push sweep's schema preflight asks which enum labels the column has: report them all.
      return async () => [{ enumlabel: 'AMBIGUOUS_CREATE' }]
    }
    if (prop === '$queryRaw') {
      return async (query: TemplateStringsArray, ...values: unknown[]) => {
        const sql = query.join(' ? ')
        if (/FROM settings WHERE key = ANY/.test(sql)) {
          const keys = (values[0] as string[]) ?? []
          return keys.filter((k) => rows.has(k)).map((k) => ({ key: k, value: rows.get(k) ?? null }))
        }
        return []
      }
    }
    if (!modelCache.has(prop)) modelCache.set(prop, modelDouble(prop))
    return modelCache.get(prop)
  },
})

function reset() {
  calls.length = 0
  rows.clear()
  seeds.clear()
  openAsns = []
  recheckLog.length = 0
  lockLog.length = 0
  statusLookups.length = 0
  presenceLookups.length = 0
  acmeHooks.bookedInRecheck = defaultRecheckHook
}

mock.module('@/lib/db', { namedExports: { db: dbDouble, prisma: dbDouble } })

// --- the fictitious connector, recording what the derived wiring calls on it ---------------

const statusLookups: string[] = []
const presenceLookups: string[] = []
const acmeWarehouse = makeAcmeWarehouse()

class RecordingAcme extends AcmeWmsConnector {
  override async fetchOrderStatus(orderNumber: string) {
    statusLookups.push(orderNumber)
    return super.fetchOrderStatus(orderNumber)
  }
  override async probeOrderPresence(orderNumber: string) {
    presenceLookups.push(orderNumber)
    return super.probeOrderPresence(orderNumber)
  }
}

/** What `create` hands back. Swapped per case to remove a capability; restored by `useFullAcme`. */
let acmeFactory: () => unknown = () => new RecordingAcme(acmeWarehouse)
const useFullAcme = () => { acmeFactory = () => new RecordingAcme(acmeWarehouse) }
let createCount = 0

const recheckLog: Array<{ externalAsnId: string; reason: string }> = []
const defaultRecheckHook: NonNullable<WmsConnectorHooks['bookedInRecheck']> = async () => ({
  recheckAsn: async (externalAsnId, options) => {
    recheckLog.push({ externalAsnId, reason: options.reason })
    return { processed: 1, failed: 0 }
  },
})
const acmeHooks: WmsConnectorHooks = { bookedInRecheck: defaultRecheckHook }

let pluginState: Record<string, boolean> = { [ACME_WMS_ID]: true }
mock.module('@/lib/connectors/wms/types', { namedExports: seamWmsTypesExports(realTypes) })
mock.module('@/lib/integration-plugins', {
  namedExports: { ...realPlugins, getIntegrationPluginState: async () => pluginState },
})

const seamRegistry = createRegisteredWmsConnectorRegistry<string>([...SEAM_WMS_CONNECTOR_IDS], {
  mintsoft: {
    label: 'Mintsoft',
    available: true,
    createReplayPolicy: 'remote-refuses-duplicate',
    // Inert on purpose: a wrapper that resolves the shipped connector instead of Acme fails an
    // assertion below rather than reaching a real server.
    create: (() => ({ id: 'mintsoft', name: 'Mintsoft', isConfigured: async () => false })) as never,
  },
  [ACME_WMS_ID]: {
    ...acmeWmsRegistration(acmeWarehouse),
    hooks: acmeHooks,
    create: () => { createCount += 1; return acmeFactory() as never },
  },
})
mock.module('@/lib/connectors/wms/registry', { namedExports: seamRegistryExports(() => seamRegistry) })

// The advisory lock is a pinned pg session: a process boundary. It records the id it was asked for
// and runs the body inline.
const lockLog: string[] = []
mock.module('@/lib/domain/wms/dispatch-sweep-lock', {
  namedExports: {
    DISPATCH_LOCK_SKIPPED: { lockSkipped: true },
    DISPATCH_SWEEP_LOCK_NAMESPACE: 1,
    dispatchSweepLockKey: (id: string) => id.length,
    withDispatchSweepLockOrSkip: async <T>(_id: string, fn: () => Promise<T>): Promise<T> => fn(),
    withOrderPushSweepLockOrSkip: async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
      lockLog.push(id)
      return fn()
    },
    withMergeCandidateLockOrSkip: async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
      lockLog.push(`merge:${id}`)
      return fn()
    },
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })

/** Every recorded query whose args mention a connector id, in any position. */
const mentioning = (id: string) => calls.filter((c) => JSON.stringify(c.args).includes(`"${id}"`))

// ---------------------------------------------------------------------------------------------
// runPostMaintenanceRecheckForActiveConnector
// ---------------------------------------------------------------------------------------------

test('wrapper-seam/recheck: with acme-wms active the resolver routes to ACME’s declared hook and scopes the query to it', async () => {
  reset()
  rows.set(WMS_BOOKED_IN_RECHECK_DUE_KEY, WINDOW_ENDED_AT)
  openAsns = [{ externalAsnId: 'ACME-ASN-1' }, { externalAsnId: 'ACME-ASN-2' }]

  const { runPostMaintenanceRecheckForActiveConnector } = await import('../lib/domain/wms/post-maintenance-recheck.ts')
  const result = await runPostMaintenanceRecheckForActiveConnector()

  assert.notEqual(result, null, 'a connector that declares a re-check is enabled; the drain must not report "nothing to do"')
  assert.equal(result!.connector, ACME_WMS_ID, 'the wrapper named the connector it resolved, which is not the shipped one')
  assert.equal(result!.attempted, 2)
  assert.equal(result!.drained, true)
  assert.deepEqual(
    recheckLog.map((r) => r.externalAsnId), ['ACME-ASN-1', 'ACME-ASN-2'],
    'every open ASN went through ACME’s hook, derived from the resolved id',
  )
  assert.match(recheckLog[0]!.reason, new RegExp(`after maintenance window ended ${WINDOW_ENDED_AT}`))

  const asnQuery = calls.find((c) => c.model === 'wmsAsnMap' && c.method === 'findMany')
  assert.equal(
    (asnQuery!.args as { where: { connector: string } }).where.connector, ACME_WMS_ID,
    'the open-ASN query is scoped to the id the wrapper resolved',
  )
})

test('wrapper-seam/recheck: an active connector that declares NO booked-in hook yields null and leaves the marker', async () => {
  reset()
  delete acmeHooks.bookedInRecheck
  rows.set(WMS_BOOKED_IN_RECHECK_DUE_KEY, WINDOW_ENDED_AT)
  openAsns = [{ externalAsnId: 'ACME-ASN-1' }]

  const { runPostMaintenanceRecheckForActiveConnector } = await import('../lib/domain/wms/post-maintenance-recheck.ts')
  const result = await runPostMaintenanceRecheckForActiveConnector()

  assert.equal(result, null, 'the capability is DECLARED by the connector; a push-primary WMS gets null for its own reason')
  assert.deepEqual(recheckLog, [])
  assert.equal(calls.some((c) => c.model === 'wmsAsnMap'), false, 'and no ASN was even read')
  assert.equal(rows.get(WMS_BOOKED_IN_RECHECK_DUE_KEY), WINDOW_ENDED_AT, 'the marker is kept: the work is still owed')
})

test('wrapper-seam/recheck: with the shipped connector disabled and no plugin on, the wrapper answers null', async () => {
  reset()
  pluginState = {}
  try {
    rows.set(WMS_BOOKED_IN_RECHECK_DUE_KEY, WINDOW_ENDED_AT)
    const { runPostMaintenanceRecheckForActiveConnector } = await import('../lib/domain/wms/post-maintenance-recheck.ts')
    assert.equal(await runPostMaintenanceRecheckForActiveConnector(), null)
    assert.deepEqual(recheckLog, [])
  } finally {
    pluginState = { [ACME_WMS_ID]: true }
  }
})

// ---------------------------------------------------------------------------------------------
// runWmsOrderPushSweep
// ---------------------------------------------------------------------------------------------

test('wrapper-seam/push: the wrapper derives acme-wms for the lock and for every query the sweep issues', async () => {
  reset()
  useFullAcme()
  const { runWmsOrderPushSweep } = await import('../lib/domain/wms/order-push-sweep.ts')
  const result = await runWmsOrderPushSweep()

  assert.equal(result.skipped, undefined, `the sweep ran (got: ${result.skipped})`)
  assert.deepEqual(lockLog.filter((id) => !id.startsWith('merge:')), [ACME_WMS_ID], 'the push lock is taken for the resolved connector, once')
  assert.equal(mentioning(ACME_WMS_ID).length > 0, true, 'the Prisma port the wrapper built filters by the derived connector id')
  assert.deepEqual(
    mentioning('mintsoft'), [],
    'and NO query names the shipped connector: a hard-coded or defaulted id would show up here',
  )
  assert.ok(createCount > 0, 'the connector came from the registry for the resolved id')
})

test('wrapper-seam/push: a connector with NO pushOrder is refused by name before the lock or any query', async () => {
  reset()
  acmeFactory = () => {
    const full = new RecordingAcme(acmeWarehouse)
    return {
      id: full.id, name: full.name, isConfigured: () => full.isConfigured(),
      fetchOrderStatus: (n: string) => full.fetchOrderStatus(n),
    }
  }
  try {
    const { runWmsOrderPushSweep } = await import('../lib/domain/wms/order-push-sweep.ts')
    const result = await runWmsOrderPushSweep()
    assert.equal(result.skipped, 'Active WMS connector has no order-push support')
    assert.deepEqual(lockLog, [], 'no lock: nothing was attempted')
    assert.deepEqual(calls, [], 'and the database was never touched')
  } finally {
    useFullAcme()
  }
})

test('wrapper-seam/push: with no plugin enabled the wrapper skips without resolving any connector', async () => {
  reset()
  pluginState = {}
  const before = createCount
  try {
    const { runWmsOrderPushSweep } = await import('../lib/domain/wms/order-push-sweep.ts')
    const result = await runWmsOrderPushSweep()
    assert.equal(typeof result.skipped, 'string')
    assert.deepEqual(lockLog, [])
    assert.equal(createCount, before, 'no connector was constructed')
  } finally {
    pluginState = { [ACME_WMS_ID]: true }
  }
})

// ---------------------------------------------------------------------------------------------
// runWmsOrderReconcileSweep
// ---------------------------------------------------------------------------------------------

test('wrapper-seam/reconcile: the derived deps and job row are scoped to acme-wms and call ACME’s own methods', async () => {
  reset()
  useFullAcme()
  acmeWarehouse.orders.clear()
  acmeWarehouse.orders.set('SO-ACME-1', {
    externalOrderId: 'ACME-1', externalOrderNumber: 'SO-ACME-1', status: 'NEW', dispatched: false, trackingNumber: null,
  })
  seeds.set('wmsOrderPushLink.findMany', [{
    orderId: 'order-1', state: 'SYNCED', externalOrderNumber: 'SO-ACME-1', order: { orderNumber: 'SO-ACME-1' },
  }])

  const { runWmsOrderReconcileSweep } = await import('../lib/domain/wms/order-reconcile-sweep.ts')
  const result = await runWmsOrderReconcileSweep('wrapper-seam')

  assert.equal(result.skippedReason, undefined, `the sweep ran (got: ${result.skippedReason})`)
  const job = calls.find((c) => c.model === 'wmsSyncJob' && c.method === 'create')
  assert.ok(job, 'a job row was written')
  const jobData = (job!.args as { data: { connector: string; type: string; triggeredBy: string } }).data
  assert.equal(jobData.connector, ACME_WMS_ID, 'the job is recorded against the resolved connector')
  assert.equal(jobData.triggeredBy, 'wrapper-seam')

  const retire = calls.find((c) => c.model === 'wmsOrderDiscrepancy' && c.method === 'updateMany'
    && JSON.stringify(c.args).includes('"not"'))
  assert.deepEqual(
    (retire!.args as { where: { connector: unknown } }).where.connector, { not: ACME_WMS_ID },
    'the connector-switch retirement spares the derived connector’s findings',
  )

  const linkQuery = calls.find((c) => c.model === 'wmsOrderPushLink' && c.method === 'findMany')
  assert.equal((linkQuery!.args as { where: { connector: string } }).where.connector, ACME_WMS_ID, 'the link scan is scoped to the derived connector')

  // The seed answers every wmsOrderPushLink.findMany, so checks B and C each look the link up.
  assert.ok(statusLookups.length >= 1 && statusLookups.every((n) => n === 'SO-ACME-1'), 'deps.fetchOrderStatus reached the ACTIVE connector')
  assert.ok(result.counters.linksVerified >= 1)
  assert.deepEqual(mentioning('mintsoft'), [], 'nothing was scoped to the shipped connector')
})

test('wrapper-seam/reconcile: a connector with NO fetchOrderStatus is refused by name, with no job row and no retirement', async () => {
  reset()
  acmeFactory = () => ({ id: ACME_WMS_ID, name: 'Acme', isConfigured: async () => true })
  try {
    const { runWmsOrderReconcileSweep } = await import('../lib/domain/wms/order-reconcile-sweep.ts')
    const result = await runWmsOrderReconcileSweep('wrapper-seam')
    assert.equal(result.status, 'SKIPPED')
    assert.equal(result.skippedReason, 'Active WMS connector has no order-status support')
    assert.deepEqual(calls, [], 'no job row, no retirement: the capability check precedes every write')
  } finally {
    useFullAcme()
  }
})

test('wrapper-seam/reconcile: with no plugin enabled the wrapper retires open findings and names why', async () => {
  reset()
  pluginState = {}
  try {
    const { runWmsOrderReconcileSweep } = await import('../lib/domain/wms/order-reconcile-sweep.ts')
    const result = await runWmsOrderReconcileSweep('wrapper-seam')
    assert.equal(result.skippedReason, 'No WMS connector enabled')
    assert.equal(calls.some((c) => c.model === 'wmsSyncJob'), false)
  } finally {
    pluginState = { [ACME_WMS_ID]: true }
  }
})
