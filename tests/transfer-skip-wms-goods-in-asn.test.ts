import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A transfer booked without a goods-in notice never raises an ASN, whichever connector is active. The connector-neutral facade
 * (createWmsTransferAsn / getWmsTransferAsnStates) and the Mintsoft action both refuse BEFORE a connector, a sync job or a reservation is touched.
 * The control: the same facade call for an UNFLAGGED transfer goes on to resolve the connector (so the refusal is the flag, not a wall).
 */

let flaggedIds = new Set<string>()
const dbCalls: string[] = []
const fakeDb: object = new Proxy({}, {
  get: (_t, prop: string) => {
    if (prop === 'then') return undefined
    if (prop === 'stockTransfer') {
      return { findMany: async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.filter((id) => flaggedIds.has(id)).map((id) => ({ id })) }
    }
    return new Proxy({}, { get: (_m, method: string) => async () => { dbCalls.push(`${prop}.${method}`); return method === 'findMany' ? [] : null } })
  },
})
mock.module('@/lib/db', { namedExports: { db: fakeDb } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'op-1', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'op-1' } }),
    freshAuthFailureResult: () => null,
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => undefined, logActivityPersisted: async () => true } })
mock.module('@/lib/integration-plugins', {
  namedExports: { getIntegrationPluginState: async () => ({ mintsoft: true }), isIntegrationPluginEnabled: async () => true, INTEGRATION_PLUGIN_SETTING_KEYS: {} },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
let resolved = 0
let activeConnector = false
mock.module('@/lib/connectors/wms/active-connector', {
  namedExports: { resolveActiveWmsConnector: async () => { resolved += 1; return activeConnector ? { kind: 'one', id: 'acme' } : { kind: 'none' } } },
})
mock.module('@/lib/connectors/wms/registry', {
  namedExports: {
    findWmsConnectorLabel: () => 'Acme',
    getWmsConnectorHooks: () => ({
      asn: async () => ({
        getTransferAsnStates: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, { pluginEnabled: true, canCreate: true, canManage: true, blockedReason: null, destinationWarehouseCode: 'MIL1', bindingExternalWarehouseId: '1', existingAsns: [] }])),
      }),
    }),
  },
})

test('createWmsTransferAsn refuses a flagged transfer before any connector is resolved', async () => {
  const { createWmsTransferAsn } = await import('../app/actions/wms-asn.ts')
  flaggedIds = new Set(['t-flagged'])
  resolved = 0
  const result = await createWmsTransferAsn('t-flagged', {})
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /booked without a goods-in notice/)
  assert.equal(resolved, 0, 'no connector was resolved')
})

test('CONTROL: createWmsTransferAsn for an unflagged transfer goes on to resolve the connector', async () => {
  const { createWmsTransferAsn } = await import('../app/actions/wms-asn.ts')
  flaggedIds = new Set(['t-flagged'])
  resolved = 0
  const result = await createWmsTransferAsn('t-plain', {})
  assert.equal(resolved, 1)
  assert.equal(result.success, false)
  assert.doesNotMatch(result.error ?? '', /goods-in notice/)
})

test('createMintsoftTransferAsn refuses a flagged transfer before any sync job or reservation is written', async () => {
  const { createMintsoftTransferAsn } = await import('../app/actions/mintsoft-sync.ts')
  flaggedIds = new Set(['t-flagged'])
  dbCalls.length = 0
  const result = await createMintsoftTransferAsn('t-flagged', { autoCallback: false })
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /booked without a goods-in notice/)
  assert.equal(dbCalls.some((c) => c.startsWith('wmsSyncJob.') || c.startsWith('wmsAsnMap.')), false)
})

test('getWmsTransferAsnStates: a flagged transfer is not creatable (with the reason), an unflagged one is left as the connector said', async () => {
  const { getWmsTransferAsnStates } = await import('../app/actions/wms-asn.ts')
  flaggedIds = new Set(['t-flagged'])
  activeConnector = true
  try {
    const states = await getWmsTransferAsnStates(['t-flagged', 't-plain'])
    assert.equal(states['t-flagged']!.canCreate, false)
    assert.match(states['t-flagged']!.blockedReason ?? '', /booked without a goods-in notice/)
    assert.equal(states['t-plain']!.canCreate, true)
  } finally {
    activeConnector = false
  }
})

test('createWmsTransferAsn: a non-string id is normalised before the flag check', async () => {
  const { createWmsTransferAsn } = await import('../app/actions/wms-asn.ts')
  flaggedIds = new Set(['42'])
  resolved = 0
  const result = await createWmsTransferAsn(42, {})
  assert.match(result.error ?? '', /booked without a goods-in notice/)
  assert.equal(resolved, 0)
})
