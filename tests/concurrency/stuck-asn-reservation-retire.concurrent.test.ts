import './scratch-database-setup' // FIRST: refuses to load unless the scratch database was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import * as fixtures from './po-landed-fixtures'
import type { SeededPo } from './po-landed-fixtures'

/**
 * Retiring a purchase-order or stock-transfer ASN reservation that no ASN create can reconcile (no active binding), over a real
 * PostgreSQL: the real actions, the real duplicate matcher, the real manual receipt and the real dispatch cancellation; and the views
 * after another warehouse system has taken over. Mintsoft is a fake list; nothing reaches the network.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const
const CONNECTOR = 'mintsoft' // wms-connector-boundary-ok: a test fixture value, not a core flow branch

globalThis.fetch = (async () => { throw new Error('Mintsoft is LIVE; nothing here may reach it.') }) as typeof fetch

let role: 'ADMIN' | 'WAREHOUSE' = 'ADMIN'
let pluginEnabled = true
/** The active warehouse connector; null = leave the real resolution (Mintsoft). 'acme-wms' is a replacement with no ASN flow. */
let activeConnector: string | null = null
/** Every permission the actions asked for. */
let permissions: string[] = []
/** What the fake tenant-wide ASN list answers; an Error is thrown. */
let remoteRows: Array<Record<string, unknown>> | Error = []
/** Runs inside the fake list read: after the action's first reads, before its transaction. */
let lookupHook: (() => Promise<void>) | null = null
let lookups = 0

const session = () => ({ user: { id: null as unknown as string, role } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async (permission: string) => {
      permissions.push(permission)
      return session()
    },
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
  const activeModule = await import('@/lib/connectors/wms/active-connector')
  const realActive = { ...activeModule }
  mock.module('@/lib/connectors/wms/active-connector', {
    namedExports: {
      ...realActive,
      resolveActiveWmsConnector: async () => (activeConnector ? { kind: 'one', id: activeConnector } : realActive.resolveActiveWmsConnector()),
    },
  })
  const registryModule = await import('@/lib/connectors/wms/registry')
  const realRegistry = { ...registryModule }
  mock.module('@/lib/connectors/wms/registry', {
    namedExports: {
      ...realRegistry,
      findWmsConnectorLabel: (id: string) => (id === 'acme-wms' ? 'Acme WMS' : realRegistry.findWmsConnectorLabel(id)),
      getWmsConnectorHooks: (id: Parameters<typeof realRegistry.getWmsConnectorHooks>[0]) =>
        (String(id) === 'acme-wms' ? {} : realRegistry.getWmsConnectorHooks(id)),
    },
  })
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
  activeConnector = null
  permissions = []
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

// ---------------------------------------------------------------------------------------------
// Stock transfers
// ---------------------------------------------------------------------------------------------

type SeededTransfer = { po: SeededPo; transferId: string; transferLineId: string; asnMapId: string; bindingId: string }

/** An in-transit transfer (10 units) with a pending reservation into a warehouse whose binding is INACTIVE unless asked otherwise. */
async function seedTransfer(label: string, opts: Parameters<typeof seed>[1] = {}): Promise<SeededTransfer> {
  const s = await seed(label, opts)
  const { db } = await import('@/lib/db')
  const line = s.po.lines[0]!
  // The purchase order only supplies the product, warehouse and binding; its own reservation is removed.
  await db.wmsAsnMap.delete({ where: { id: s.asnMapId } })
  const source = await db.warehouse.create({ data: { code: `${fixtures.uid()}-S`, name: `${s.po.tag} src`, type: 'STANDARD' }, select: { id: true } })
  const transfer = await db.stockTransfer.create({
    data: {
      reference: `${s.po.tag}-TR`,
      fromWarehouseId: source.id,
      toWarehouseId: s.po.warehouseId,
      status: 'IN_TRANSIT',
      dispatchedAt: new Date(),
      lines: { create: [{ productId: line.productId, sku: line.sku, productName: label, qty: '10.0000', qtyReceived: '0.0000' }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const transferLineId = transfer.lines[0]!.id
  const asn = await db.wmsAsnMap.create({
    data: {
      connector: CONNECTOR,
      externalAsnId: `pending:transfer:${transfer.id}:${randomUUID()}`,
      sourceType: 'STOCK_TRANSFER',
      sourceId: transfer.id,
      warehouseId: s.po.warehouseId,
      status: opts.status ?? 'CREATE_PENDING',
      ...(opts.stamped === false ? {} : { remoteCreateAttemptedAt: new Date() }),
      lines: {
        create: [{
          externalAsnLineId: `pending:${transferLineId}`,
          sourceType: 'STOCK_TRANSFER_LINE',
          sourceLineId: transferLineId,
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
  permissions = []
  return { po: s.po, transferId: transfer.id, transferLineId, asnMapId: asn.id, bindingId: s.bindingId }
}

async function retireTransfer(asnMapId: string, confirmNotInWarehouse = false) {
  const { retireWmsTransferAsnReservation } = await import('@/app/actions/wms-asn')
  return retireWmsTransferAsnReservation(asnMapId, 'the warehouse was closed', { confirmNotInWarehouse })
}

async function cancelDispatch(transferId: string) {
  const { cancelDispatchedTransfer } = await import('@/app/actions/transfers')
  return cancelDispatchedTransfer(transferId)
}

async function transferStateOf(transferId: string) {
  const { getWmsTransferAsnStates } = await import('@/app/actions/wms-asn')
  return (await getWmsTransferAsnStates([transferId]))[transferId]
}

async function assertTransferKept(s: SeededTransfer) {
  const row = await rowOf(s.asnMapId)
  assert.ok(row, 'the reservation is still there')
  assert.equal(row.closedAt, null)
  assert.equal((await auditOf(s.transferId)).length, 0, 'nothing was audited as retired')
}

test('transfer retire: verified absent, then the dispatch cancel that was refused goes through', SKIP, async () => {
  const s = await seedTransfer('tr-ok')
  role = 'WAREHOUSE'
  const before = await cancelDispatch(s.transferId)
  assert.notEqual(before.success, true, 'PRECONDITION: the reservation blocks the dispatch cancel')
  assert.match(before.message ?? '', /can be retired/)
  assert.equal((await transferStateOf(s.transferId))?.existingAsns[0]?.canRetireReservation, true, 'the transfer dialog offers it')

  permissions = []
  const result = await retireTransfer(s.asnMapId)
  assert.equal(result.success, true, result.error)
  assert.match(result.message ?? '', /dispatch can now be cancelled/)
  assert.ok(permissions.length > 0 && permissions.every((p) => p === 'stock_control.transfer'), `asked only for the transfer permission: ${permissions.join()}`)
  assert.equal(lookups, 1)
  assert.equal(await rowOf(s.asnMapId), null)
  const audit = await auditOf(s.transferId)
  assert.equal(audit.length, 1)
  assert.equal((audit[0]!.metadata as { remoteCheck: string }).remoteCheck, 'verified_absent')

  const after = await cancelDispatch(s.transferId)
  assert.equal(after.success, true, after.message)
})

test('transfer retire: a credited reservation keeps its credit, and the landed units still refuse the cancel', SKIP, async () => {
  const s = await seedTransfer('tr-cred', { viaSnapshot: 6 })
  const result = await retireTransfer(s.asnMapId)
  assert.equal(result.success, true, result.error)
  const row = await rowOf(s.asnMapId)
  assert.ok(row?.closedAt)
  assert.equal(Number(row.lines[0]!.qtyAccountedViaSnapshot), 6)
  const cancel = await cancelDispatch(s.transferId)
  assert.notEqual(cancel.success, true)
  assert.match(cancel.message ?? '', /partly received/)
})

test('transfer retire refused: active binding, recent in-flight claim, not in transit, Mintsoft holds it', SKIP, async () => {
  const { db } = await import('@/lib/db')

  const bound = await seedTransfer('tr-bound', { bindingActive: true })
  assert.notEqual((await transferStateOf(bound.transferId))?.existingAsns[0]?.canRetireReservation, true)
  assert.match((await retireTransfer(bound.asnMapId, true)).error ?? '', /active Mintsoft binding/)
  await assertTransferKept(bound)

  const fresh = await seedTransfer('tr-fresh', { status: 'CREATE_IN_FLIGHT' })
  assert.equal((await retireTransfer(fresh.asnMapId, true)).success, false)
  assert.equal(lookups, 0)
  await assertTransferKept(fresh)

  const done = await seedTransfer('tr-done')
  await db.stockTransfer.update({ where: { id: done.transferId }, data: { status: 'RECEIVED' } })
  assert.notEqual((await transferStateOf(done.transferId))?.existingAsns[0]?.canRetireReservation, true)
  assert.match((await retireTransfer(done.asnMapId, true)).error ?? '', /no longer in transit/)
  await assertTransferKept(done)

  const held = await seedTransfer('tr-held')
  remoteRows = [{ ID: 4343, POReference: `${held.po.tag}-TR`, WarehouseId: 7, Items: [{ ID: 1, SourceLineId: held.transferLineId, QuantityExpected: 10 }] }]
  const result = await retireTransfer(held.asnMapId, true)
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /4343/)
  await assertTransferKept(held)

  // A purchase-order action cannot be used on a transfer row, nor the other way round.
  const other = await seedTransfer('tr-cross')
  assert.equal((await retire(other.asnMapId, true)).success, false)
  await assertTransferKept(other)
})

test('transfer retire: with Mintsoft disabled only an administrator confirmation retires', SKIP, async () => {
  const s = await seedTransfer('tr-off', { bindingActive: true })
  pluginEnabled = false
  assert.equal((await retireTransfer(s.asnMapId)).needsConfirmation, true)
  role = 'WAREHOUSE'
  assert.match((await retireTransfer(s.asnMapId, true)).error ?? '', /Administrator/)
  await assertTransferKept(s)
  role = 'ADMIN'
  const confirmed = await retireTransfer(s.asnMapId, true)
  assert.equal(confirmed.success, true, confirmed.error)
  assert.equal(((await auditOf(s.transferId))[0]!.metadata as { remoteCheck: string }).remoteCheck, 'operator_confirmed')
})

test('transfer retire refused: binding reactivated, create claim, or the transfer received while Mintsoft is being read', SKIP, async () => {
  const { db } = await import('@/lib/db')

  const reactivated = await seedTransfer('tr-race-bind')
  lookupHook = async () => { await db.externalWmsBinding.update({ where: { id: reactivated.bindingId }, data: { active: true } }) }
  assert.match((await retireTransfer(reactivated.asnMapId)).error ?? '', /active Mintsoft binding/)
  await assertTransferKept(reactivated)

  for (const status of ['CREATE_IN_FLIGHT', 'CREATE_PENDING'] as const) {
    const claimed = await seedTransfer(`tr-race-${status.length}`)
    lookupHook = async () => {
      await db.wmsAsnMap.update({ where: { id: claimed.asnMapId }, data: { status, remoteCreateAttemptedAt: new Date(Date.now() + 1000) } })
    }
    assert.match((await retireTransfer(claimed.asnMapId)).error ?? '', /changed while/)
    await assertTransferKept(claimed)
  }

  const received = await seedTransfer('tr-race-recv')
  lookupHook = async () => { await db.stockTransfer.update({ where: { id: received.transferId }, data: { status: 'RECEIVED' } }) }
  assert.match((await retireTransfer(received.asnMapId)).error ?? '', /no longer in transit/)
  await assertTransferKept(received)
})

test('transfer retire waits for the transfer row lock the dispatch cancel and the ASN creator take', SKIP, async () => {
  const { db } = await import('@/lib/db')
  const s = await seedTransfer('tr-lock')
  let release!: () => void
  let held!: () => void
  const holding = new Promise<void>((resolve) => { held = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  const holder = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM stock_transfers WHERE id = ${s.transferId} FOR UPDATE`
    held()
    await gate
  }, { timeout: 15000 })
  await holding
  let settled = false
  const retiring = retireTransfer(s.asnMapId).then((result) => { settled = true; return result })
  await new Promise((resolve) => setTimeout(resolve, 1500))
  assert.equal(settled, false, 'the retirement is waiting on the transfer row')
  assert.ok(await rowOf(s.asnMapId), 'and has disposed of nothing')
  release()
  await holder
  assert.equal((await retiring).success, true)
})

test('a warehouse answer that arrives after the retirement is not recorded against the reservation', SKIP, async () => {
  const { db } = await import('@/lib/db')
  const { assertPendingAsnReservationStillOurs, PendingAsnFinalizationConflictError } = await import('@/lib/domain/wms/pending-asn-finalization')
  // A claim older than the grace, so it can be retired while its request is (for this arm) still unanswered. Credited, so the row survives.
  for (const viaSnapshot of [0, 6]) {
    const s = await seedTransfer(`tr-late-${viaSnapshot}`, { status: 'CREATE_IN_FLIGHT', ageMinutes: 30, viaSnapshot })
    const lines = await db.wmsAsnLineMap.findMany({ where: { asnMapId: s.asnMapId }, select: { id: true, expectedQty: true } })
    assert.equal((await retireTransfer(s.asnMapId)).success, true)
    await assert.rejects(
      db.$transaction((tx) => assertPendingAsnReservationStillOurs(tx, {
        parent: { kind: 'STOCK_TRANSFER', id: s.transferId },
        asnMapId: s.asnMapId,
        expectedStatus: 'CREATE_IN_FLIGHT',
        lines: lines.map((line) => ({ asnLineMapId: line.id, expectedQty: Number(line.expectedQty) })),
        remoteExternalAsnId: '999',
        alreadyRecorded: false,
      })),
      PendingAsnFinalizationConflictError,
    )
  }
})

// ---------------------------------------------------------------------------------------------
// After another warehouse system has taken over
// ---------------------------------------------------------------------------------------------

test('after a switch, the old connector\'s blocking rows are still shown and can be retired through the facade', SKIP, async () => {
  const { db } = await import('@/lib/db')
  const { getWmsPurchaseOrderAsnState, retireWmsAsnReservation } = await import('@/app/actions/wms-asn')
  const s = await seed('sw-po', { bindingActive: true })
  // Rows that block nothing are left out: a never-sent placeholder and a closed ASN.
  for (const extra of [{ status: 'CREATE_PENDING' as const }, { status: 'BOOKED_IN' as const, closedAt: new Date() }]) {
    await db.wmsAsnMap.create({
      data: { connector: CONNECTOR, externalAsnId: `pending:${randomUUID()}`, sourceType: 'PURCHASE_ORDER', sourceId: s.po.poId, warehouseId: s.po.warehouseId, ...extra },
    })
  }

  // While Mintsoft is the active connector the view is its own: every row, no per-row label, no duplicates.
  const own = await getWmsPurchaseOrderAsnState(s.po.poId)
  assert.equal(own.existingAsns.length, 3)
  assert.ok(own.existingAsns.every((asn) => asn.connectorLabel === undefined))

  activeConnector = 'acme-wms'
  pluginEnabled = false
  const switched = await getWmsPurchaseOrderAsnState(s.po.poId)
  assert.equal(switched.connectorLabel, 'Acme WMS')
  assert.deepEqual(switched.existingAsns.map((asn) => [asn.id, asn.connectorLabel, asn.canRetireReservation]), [[s.asnMapId, 'Mintsoft', true]])

  assert.equal((await retireWmsAsnReservation(s.asnMapId, 'replaced', {})).needsConfirmation, true)
  const done = await retireWmsAsnReservation(s.asnMapId, 'replaced', { confirmNotInWarehouse: true })
  assert.equal(done.success, true, done.error)
  assert.deepEqual((await getWmsPurchaseOrderAsnState(s.po.poId)).existingAsns, [])
  const after = await receive(s.po, s.po.lines[0]!, 10)
  assert.equal(after.success, true, after.error)
})

test('after a switch, a transfer still shows the old connector\'s reservation although the new one has no ASN flow', SKIP, async () => {
  const s = await seedTransfer('sw-tr', { bindingActive: true })
  activeConnector = 'acme-wms'
  pluginEnabled = false
  const state = await transferStateOf(s.transferId)
  assert.ok(state)
  assert.equal(state.connectorLabel, 'Acme WMS')
  assert.equal(state.canCreate, false)
  assert.deepEqual(
    state.existingAsns.map((asn) => [asn.id, asn.connectorLabel, asn.canRetireReservation, asn.canConfirmRetirement]),
    [[s.asnMapId, 'Mintsoft', true, true]],
  )
  const done = await retireTransfer(s.asnMapId, true)
  assert.equal(done.success, true, done.error)
  assert.equal((await cancelDispatch(s.transferId)).success, true)
})

test('after a switch, a never-sent transfer reservation is shown only when received units make it block the dispatch cancel', SKIP, async () => {
  const credited = await seedTransfer('sw-cred', { bindingActive: true, stamped: false, viaSnapshot: 6 })
  const empty = await seedTransfer('sw-empty', { bindingActive: true, stamped: false })
  activeConnector = 'acme-wms'
  pluginEnabled = false
  assert.deepEqual((await transferStateOf(credited.transferId))?.existingAsns.map((asn) => asn.id), [credited.asnMapId])
  assert.notEqual((await cancelDispatch(credited.transferId)).success, true)
  assert.deepEqual((await transferStateOf(empty.transferId))?.existingAsns ?? [], [])
  assert.equal((await cancelDispatch(empty.transferId)).success, true)
})

test('transfer retire refused: Mintsoft is switched back on after the first check, before the reservation is released', SKIP, async () => {
  const { db } = await import('@/lib/db')
  const s = await seedTransfer('tr-reenabled', { bindingActive: true })
  pluginEnabled = false
  let release!: () => void
  let held!: () => void
  const holding = new Promise<void>((resolve) => { held = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  const holder = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM stock_transfers WHERE id = ${s.transferId} FOR UPDATE`
    held()
    await gate
  }, { timeout: 15000 })
  await holding
  const retiring = retireTransfer(s.asnMapId, true)
  await new Promise((resolve) => setTimeout(resolve, 1500))
  pluginEnabled = true
  release()
  await holder
  assert.match((await retiring).error ?? '', /active Mintsoft binding/)
  await assertTransferKept(s)
})
