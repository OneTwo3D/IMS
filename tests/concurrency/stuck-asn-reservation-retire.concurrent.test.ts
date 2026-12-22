import './scratch-database-setup' // FIRST: refuses to load unless the scratch database was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import * as fixtures from './po-landed-fixtures'
import type { SeededPo } from './po-landed-fixtures'

/**
 * Retiring a purchase-order ASN reservation that no ASN create can reconcile (no active binding), over a real PostgreSQL: the real
 * action, the real duplicate matcher and the real manual receipt. Mintsoft is a fake list; nothing reaches the network.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const
const CONNECTOR = 'mintsoft' // wms-connector-boundary-ok: a test fixture value, not a core flow branch

globalThis.fetch = (async () => { throw new Error('Mintsoft is LIVE; nothing here may reach it.') }) as typeof fetch

let role: 'ADMIN' | 'WAREHOUSE' = 'ADMIN'
let pluginEnabled = true
/** What the fake tenant-wide ASN list answers; an Error is thrown. */
let remoteRows: Array<Record<string, unknown>> | Error = []
/** Runs inside the fake list read: after the action's first reads, before its transaction. */
let lookupHook: (() => Promise<void>) | null = null
let lookups = 0

const session = () => ({ user: { id: null as unknown as string, role } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => session(),
    requireAdmin: async () => {
      if (role !== 'ADMIN') throw new Error('Administrator access required.')
      return session()
    },
    requireFreshPermission: async () => session(),
    freshAuthFailureResult: () => null,
    requireInternalUser: async () => session(),
    requireRole: async () => session(),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })
mock.module('@/lib/fulfillment/backorder-allocator', { namedExports: { allocateBackordersForProducts: async () => ({}) } })
mock.module('@/lib/fulfillment/overallocation-rebalancer', { namedExports: { releaseOverallocations: async () => ({}) } })
mock.module('@/lib/domain/wms/mutation-audit', { namedExports: { recordWmsMutationEvent: async () => {} } })
mock.module('@/lib/integration-plugins', {
  namedExports: {
    isIntegrationPluginEnabled: async (id: string) => (id === CONNECTOR ? pluginEnabled : true),
    getIntegrationPluginState: async () => ({ enabled: true }),
  },
})

const { loadEnv, enableStockReceiptPosting, seedPo, receive, snapshotOf } = fixtures

test.before(async () => {
  if (!RUN) return
  loadEnv()
  await enableStockReceiptPosting()
  const real = await import('@/lib/connectors/mintsoft')
  const { normalizeMintsoftAsnListRowForRecovery } = await import('@/lib/connectors/mintsoft/api/client')
  mock.module('@/lib/connectors/mintsoft', {
    namedExports: {
      ...(real as unknown as Record<string, unknown>),
      fetchMintsoftAsnsForDuplicateRecovery: async () => {
        lookups += 1
        const hook = lookupHook
        lookupHook = null
        if (hook) await hook()
        if (remoteRows instanceof Error) throw remoteRows
        return remoteRows.map((row) => normalizeMintsoftAsnListRowForRecovery(row))
      },
    },
  })
})

function reset() {
  role = 'ADMIN'
  pluginEnabled = true
  remoteRows = []
  lookupHook = null
  lookups = 0
}

type Seeded = { po: SeededPo; asnMapId: string; bindingId: string }

/** A sent PO (10 units) with a pending reservation; the warehouse binding exists and is INACTIVE unless asked otherwise. */
async function seed(label: string, opts: {
  bindingActive?: boolean
  status?: 'CREATE_PENDING' | 'CREATE_IN_FLIGHT'
  stamped?: boolean
  viaSnapshot?: number
  ageMinutes?: number
} = {}): Promise<Seeded> {
  reset()
  const { db } = await import('@/lib/db')
  const po = await seedPo(label, [10])
  const line = po.lines[0]!
  const connection = await db.wmsConnection.create({ data: { connector: CONNECTOR, label: po.tag, active: true }, select: { id: true } })
  const binding = await db.externalWmsBinding.create({
    data: { connectionId: connection.id, warehouseId: po.warehouseId, connector: CONNECTOR, externalWarehouseId: `wh-${po.tag}`, active: opts.bindingActive === true },
    select: { id: true },
  })
  const asn = await db.wmsAsnMap.create({
    data: {
      connector: CONNECTOR,
      externalAsnId: `pending:${po.poId}:${randomUUID()}`,
      sourceType: 'PURCHASE_ORDER',
      sourceId: po.poId,
      warehouseId: po.warehouseId,
      status: opts.status ?? 'CREATE_PENDING',
      ...(opts.stamped === false ? {} : { remoteCreateAttemptedAt: new Date() }),
      lines: {
        create: [{
          externalAsnLineId: `pending:${line.poLineId}`,
          sourceType: 'PURCHASE_ORDER_LINE',
          sourceLineId: line.poLineId,
          productId: line.productId,
          sku: line.sku,
          expectedQty: '10.0000',
          ...(opts.viaSnapshot ? { qtyAccountedViaSnapshot: `${opts.viaSnapshot}.0000` } : {}),
        }],
      },
    },
    select: { id: true },
  })
  if (opts.ageMinutes) {
    await db.$executeRaw`UPDATE wms_asn_maps SET "updatedAt" = now() - make_interval(mins => ${opts.ageMinutes}::int) WHERE id = ${asn.id}`
  }
  return { po, asnMapId: asn.id, bindingId: binding.id }
}

async function retire(asnMapId: string, confirmNotInWarehouse = false) {
  const { retireMintsoftPurchaseOrderAsnReservation } = await import('@/app/actions/mintsoft-sync')
  return retireMintsoftPurchaseOrderAsnReservation(asnMapId, 'the warehouse was closed', { confirmNotInWarehouse })
}

async function rowOf(asnMapId: string) {
  const { db } = await import('@/lib/db')
  return db.wmsAsnMap.findUnique({ where: { id: asnMapId }, select: { status: true, closedAt: true, lines: { select: { expectedQty: true, qtyAccountedViaSnapshot: true } } } })
}

async function auditOf(poId: string) {
  const { db } = await import('@/lib/db')
  return db.activityLog.findMany({ where: { entityId: poId, action: 'mintsoft_asn_reservation_retired' }, select: { level: true, metadata: true } })
}

async function remoteRowFor(po: SeededPo, qty = 10): Promise<Record<string, unknown>> {
  return { ID: 4242, POReference: po.tag, WarehouseId: 7, Items: [{ ID: 1, SourceLineId: po.lines[0]!.poLineId, QuantityExpected: qty }] }
}

async function assertKept(s: Seeded) {
  const row = await rowOf(s.asnMapId)
  assert.ok(row, 'the reservation is still there')
  assert.equal(row.closedAt, null)
  assert.equal((await auditOf(s.po.poId)).length, 0, 'nothing was audited as retired')
}

test('retire: verified absent in Mintsoft, then the manual receipt that was refused goes through', SKIP, async () => {
  const s = await seed('rt-ok')
  role = 'WAREHOUSE' // purchasing.receive is enough when the warehouse could be checked
  const before = await receive(s.po, s.po.lines[0]!, 10)
  assert.equal(before.success, false, 'PRECONDITION: the reservation blocks manual receipt')
  assert.match(before.error ?? '', /can be retired/)
  const { getMintsoftPurchaseOrderAsnState } = await import('@/app/actions/mintsoft-sync')
  role = 'ADMIN'
  assert.equal((await getMintsoftPurchaseOrderAsnState(s.po.poId)).existingAsns[0]?.canRetireReservation, true, 'the order page offers it')
  role = 'WAREHOUSE'

  const result = await retire(s.asnMapId)
  assert.equal(result.success, true, result.error)
  assert.equal(lookups, 1)
  assert.equal(await rowOf(s.asnMapId), null, 'an uncredited reservation is deleted')
  const audit = await auditOf(s.po.poId)
  assert.equal(audit.length, 1)
  assert.equal(audit[0]!.level, 'WARNING')
  assert.equal((audit[0]!.metadata as { remoteCheck: string }).remoteCheck, 'verified_absent')

  const after = await receive(s.po, s.po.lines[0]!, 10)
  assert.equal(after.success, true, after.error)
  assert.equal((await snapshotOf(s.po, s.po.lines[0]!)).qtyReceived, 10)
})

test('retire: a credited reservation is closed with its credit kept, not deleted', SKIP, async () => {
  const s = await seed('rt-cred', { viaSnapshot: 6 })
  const result = await retire(s.asnMapId)
  assert.equal(result.success, true, result.error)
  const row = await rowOf(s.asnMapId)
  assert.ok(row?.closedAt)
  assert.equal(Number(row.lines[0]!.expectedQty), 6)
  assert.equal(Number(row.lines[0]!.qtyAccountedViaSnapshot), 6)
})

test('retire: a stale in-flight claim can be retired; a recent one cannot', SKIP, async () => {
  const fresh = await seed('rt-fresh', { status: 'CREATE_IN_FLIGHT' })
  assert.equal((await retire(fresh.asnMapId)).success, false)
  assert.equal(lookups, 0)
  await assertKept(fresh)

  const stale = await seed('rt-stale', { status: 'CREATE_IN_FLIGHT', ageMinutes: 30 })
  const result = await retire(stale.asnMapId)
  assert.equal(result.success, true, result.error)
})

test('retire refused: active binding, unstamped reservation, short reason', SKIP, async () => {
  const bound = await seed('rt-bound', { bindingActive: true })
  const { getMintsoftPurchaseOrderAsnState } = await import('@/app/actions/mintsoft-sync')
  assert.equal((await getMintsoftPurchaseOrderAsnState(bound.po.poId)).existingAsns[0]?.canRetireReservation, false, 'not offered while the binding is active')
  const refused = await retire(bound.asnMapId)
  assert.equal(refused.success, false)
  assert.match(refused.error ?? '', /active Mintsoft binding/)
  await assertKept(bound)

  const unstamped = await seed('rt-unstamped', { stamped: false })
  assert.equal((await retire(unstamped.asnMapId)).success, false)
  await assertKept(unstamped)

  const s = await seed('rt-reason')
  const { retireMintsoftPurchaseOrderAsnReservation } = await import('@/app/actions/mintsoft-sync')
  assert.match((await retireMintsoftPurchaseOrderAsnReservation(s.asnMapId, ' ')).error ?? '', /reason/)
  await assertKept(s)
})

test('retire refused: Mintsoft holds the ASN, or one that cannot be ruled out; a confirmation does not override it', SKIP, async () => {
  for (const qty of [10, 3]) {
    const s = await seed(`rt-present-${qty}`)
    remoteRows = [await remoteRowFor(s.po, qty)]
    const result = await retire(s.asnMapId, true)
    assert.equal(result.success, false)
    assert.match(result.error ?? '', /4242/)
    assert.equal(result.needsConfirmation, undefined)
    await assertKept(s)
  }
})

test('retire: when Mintsoft cannot be checked, only an administrator confirmation retires', SKIP, async () => {
  for (const cause of ['lookup-fails', 'disabled'] as const) {
    const s = await seed(`rt-unver-${cause}`, { bindingActive: cause === 'disabled' })
    if (cause === 'disabled') pluginEnabled = false
    else remoteRows = new Error('connect ECONNREFUSED')

    const asked = await retire(s.asnMapId)
    assert.equal(asked.success, false)
    assert.equal(asked.needsConfirmation, true)
    await assertKept(s)

    role = 'WAREHOUSE'
    const notAdmin = await retire(s.asnMapId, true)
    assert.equal(notAdmin.success, false)
    assert.match(notAdmin.error ?? '', /Administrator/)
    await assertKept(s)

    role = 'ADMIN'
    const confirmed = await retire(s.asnMapId, true)
    assert.equal(confirmed.success, true, confirmed.error)
    assert.equal(await rowOf(s.asnMapId), null)
    assert.equal(((await auditOf(s.po.poId))[0]!.metadata as { remoteCheck: string }).remoteCheck, 'operator_confirmed')
  }
})

test('retire refused: the binding is reactivated, or a create claims the row, while Mintsoft is being read', SKIP, async () => {
  const { db } = await import('@/lib/db')

  const reactivated = await seed('rt-race-bind')
  lookupHook = async () => { await db.externalWmsBinding.update({ where: { id: reactivated.bindingId }, data: { active: true } }) }
  const first = await retire(reactivated.asnMapId)
  assert.equal(first.success, false)
  assert.match(first.error ?? '', /active Mintsoft binding/)
  await assertKept(reactivated)

  // Claimed and still in flight, and claimed then demoted after a failed push (a NEW stamp on the same status).
  for (const status of ['CREATE_IN_FLIGHT', 'CREATE_PENDING'] as const) {
    const claimed = await seed(`rt-race-${status.length}`)
    lookupHook = async () => {
      await db.wmsAsnMap.update({ where: { id: claimed.asnMapId }, data: { status, remoteCreateAttemptedAt: new Date(Date.now() + 1000) } })
    }
    const result = await retire(claimed.asnMapId)
    assert.equal(result.success, false)
    assert.match(result.error ?? '', /changed while/)
    await assertKept(claimed)
  }
})

test('retire waits for the purchase-order row lock the receipt and the ASN creators take', SKIP, async () => {
  const { db } = await import('@/lib/db')
  const s = await seed('rt-lock')
  let release!: () => void
  let held!: () => void
  const holding = new Promise<void>((resolve) => { held = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  const holder = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${s.po.poId} FOR UPDATE`
    held()
    await gate
  }, { timeout: 15000 })
  await holding
  let settled = false
  const retiring = retire(s.asnMapId).then((result) => { settled = true; return result })
  await new Promise((resolve) => setTimeout(resolve, 1500))
  assert.equal(settled, false, 'the retirement is waiting on the order row')
  assert.ok(await rowOf(s.asnMapId), 'and has disposed of nothing')
  release()
  await holder
  assert.equal((await retiring).success, true)
})
