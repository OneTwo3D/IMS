import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * A TRANSFER MAY TAKE RESERVED UNITS THAT ARE ON HAND, AFTER A CONFIRM, AGAINST A REAL POSTGRES.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'rsv-op-1', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'rsv-op-1', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'rsv-op-1' } }),
    freshAuthFailureResult: () => null,
  },
})
const logged: Array<{ action: string; entityId?: string | null }> = []
mock.module('@/lib/activity-log', {
  namedExports: { logActivity: async (entry: { action: string; entityId?: string | null }) => { logged.push(entry) }, logActivityPersisted: async () => true, logActivityInTransaction: async () => undefined },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
const pushed: string[][] = []
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async (ids: string[]) => { pushed.push(ids) } } })

async function world() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db/index.ts')
  const actions = await import('../../app/actions/transfers.ts')
  return { db, actions }
}

type World = Awaited<ReturnType<typeof world>>

/** 10 on hand at the source, and one ALLOCATED order per entry of `reserved` (oldest first), each holding that many units. */
async function fixture({ db }: World, reserved: number[], codes?: { from: string; to: string }) {
  const tag = randomUUID().slice(0, 8).toUpperCase()
  const warehouse = (code: string) => db.warehouse.upsert({ where: { code }, update: {}, create: { code, name: code, type: 'STANDARD', availableForSale: false }, select: { id: true } })
  const from = await warehouse(codes?.from ?? `RS-A-${tag}`)
  const to = await warehouse(codes?.to ?? `RS-B-${tag}`)
  const product = await db.product.create({ data: { sku: `RSV-${tag}`, name: `reserved ${tag}`, type: 'SIMPLE' }, select: { id: true, sku: true } })
  const total = reserved.reduce((s, n) => s + n, 0)
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: from.id, quantity: 10, reservedQty: total } })
  await db.costLayer.create({ data: { productId: product.id, warehouseId: from.id, receivedQty: 10, remainingQty: 10, unitCostBase: 5, receivedAt: new Date(Date.now() - 86_400_000) } })
  const orders: Array<{ id: string; ref: string; lineId: string }> = []
  for (const [index, qty] of reserved.entries()) {
    const ref = `SO-${tag}-${index}`
    const order = await db.salesOrder.create({
      data: {
        orderNumber: ref, status: 'ALLOCATED', currency: 'GBP', fxRateToBase: 1, subtotalForeign: 0, subtotalBase: 0, taxForeign: 0, taxBase: 0, totalForeign: 0, totalBase: 0,
        createdAt: new Date(Date.now() - (reserved.length - index) * 3_600_000),
        lines: { create: { productId: product.id, sku: product.sku, description: 'x', qty, unitPriceForeign: 1, unitPriceBase: 1, totalForeign: qty, totalBase: qty } },
      },
      select: { id: true, lines: { select: { id: true } } },
    })
    await db.orderAllocation.create({ data: { orderId: order.id, lineId: order.lines[0].id, productId: product.id, warehouseId: from.id, qty } })
    orders.push({ id: order.id, ref, lineId: order.lines[0].id })
  }
  const state = async () => {
    const level = await db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: product.id, warehouseId: from.id } } })
    const allocations = await db.orderAllocation.findMany({ where: { productId: product.id }, select: { orderId: true, qty: true } })
    return {
      onHand: Number(level.quantity),
      reserved: Number(level.reservedQty),
      allocated: orders.map((o) => Number(allocations.find((a) => a.orderId === o.id)?.qty ?? 0)),
    }
  }
  const line = (qty: number) => [{ productId: product.id, sku: product.sku, productName: 'x', qty }]
  const cleanup = async () => {
    const ids = orders.map((o) => o.id)
    await db.qoblexDeltaApplied.deleteMany({ where: { sourceId: { contains: tag } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: ids } } })
    await db.wmsOrderPushLink.deleteMany({ where: { orderId: { in: ids } } })
    await db.shipment.deleteMany({ where: { orderId: { in: ids } } })
    await db.orderAllocation.deleteMany({ where: { productId: product.id } })
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: ids } } })
    await db.salesOrder.deleteMany({ where: { id: { in: ids } } })
    await db.stockMovement.deleteMany({ where: { productId: product.id } })
    await db.costLayer.deleteMany({ where: { productId: product.id } })
    await db.stockLevel.deleteMany({ where: { productId: product.id } })
    const transfers = (await db.stockTransferLine.findMany({ where: { productId: product.id }, select: { transferId: true } })).map((t) => t.transferId)
    await db.stockTransferLine.deleteMany({ where: { productId: product.id } })
    await db.stockTransfer.deleteMany({ where: { id: { in: transfers } } })
    await db.product.delete({ where: { id: product.id } }).catch(() => undefined)
  }
  return { tag, from, to, product, orders, state, line, cleanup }
}

const confirmationOf = (result: { needsReservedConfirm?: { releases: Array<{ orderId: string; productId: string; qty: number; sentToWarehouse?: string }> } }) =>
  result.needsReservedConfirm!.releases.map(({ orderId, productId, qty, sentToWarehouse }) => ({ orderId, productId, qty, sentToWarehouse: Boolean(sentToWarehouse) }))

const tasksOf = (w: World, orderId: string) => w.db.wmsOperatorTask.findMany({ where: { orderId } })

/** Warned with the stronger line, confirmed, dispatched: the order is released, has one task, and IMS neither reallocates nor sends it until it is done. */
async function releaseSentOrder(w: World, f: Awaited<ReturnType<typeof fixture>>, warehouseRef: RegExp) {
  const { id: orderId, ref } = f.orders[0]
  const warned = await w.actions.createTransfer(f.from.id, f.to.id, f.line(10))
  assert.match(warned.needsReservedConfirm?.releases[0]?.sentToWarehouse ?? '', warehouseRef, warned.message)
  assert.match(warned.message ?? '', new RegExp(`Order ${ref} has already been sent to the warehouse\\. It will need changing or cancelling there\\.`))
  const draft = await w.actions.createTransfer(f.from.id, f.to.id, f.line(10), undefined, undefined, { confirmReservedReleases: confirmationOf(warned) })
  assert.equal(draft.success, true, draft.message)
  assert.equal((await tasksOf(w, orderId)).length, 0, 'a draft raises nothing')

  const unsentConfirm = await w.actions.dispatchTransfer(draft.transfer!.id, undefined, { confirmReservedReleases: confirmationOf(warned).map((r) => ({ ...r, sentToWarehouse: false })) })
  assert.equal(unsentConfirm.success, undefined, 'a confirm that did not say it was at the warehouse asks again')
  assert.equal((await tasksOf(w, orderId)).length, 0)

  const done = await w.actions.dispatchTransfer(draft.transfer!.id, undefined, { confirmReservedReleases: confirmationOf(warned) })
  assert.equal(done.success, true, done.message)
  assert.deepEqual(await f.state(), { onHand: 0, reserved: 0, allocated: [0] })
  await w.actions.dispatchTransfer(draft.transfer!.id, undefined, { confirmReservedReleases: confirmationOf(warned) })
  const tasks = await tasksOf(w, orderId)
  assert.deepEqual(tasks.map((t) => [t.reason, t.status]), [['STOCK_MOVED', 'OPEN']])
  assert.match(tasks[0].queryText, new RegExp(`10 x ${f.product.sku}|1 x ${f.product.sku}`))
  assert.match(tasks[0].queryText, new RegExp(`transfer ${draft.transfer!.reference}`))
  return tasks[0]
}

/** A second warehouse that orders can be allocated from, holding `quantity` of the fixture's product. */
async function otherSellableWarehouse(w: World, f: Awaited<ReturnType<typeof fixture>>, quantity: number) {
  const other = await w.db.warehouse.create({ data: { code: `RS-C-${f.tag}`, name: `RS-C-${f.tag}`, type: 'STANDARD', availableForSale: true }, select: { id: true } })
  await w.db.stockLevel.create({ data: { productId: f.product.id, warehouseId: other.id, quantity, reservedQty: 0 } })
  const claims = async () => (await w.db.orderAllocation.findMany({ where: { warehouseId: other.id }, select: { orderId: true, qty: true } }))
    .map((a) => [a.orderId, Number(a.qty)])
  // Allocations first (the fixture cleanup removes the stock level), then the warehouse itself, so no sellable warehouse is left behind.
  const remove = async () => {
    await w.db.orderAllocation.deleteMany({ where: { warehouseId: other.id } })
    await w.db.stockLevel.deleteMany({ where: { warehouseId: other.id } })
    await w.db.warehouse.delete({ where: { id: other.id } })
  }
  return { id: other.id, claims, remove }
}

test('after a dispatch releases reservations, the released orders are allocated from other stock at once, oldest first', { skip }, async () => {
  const w = await world()
  const f = await fixture(w, [2, 2])
  const other = await otherSellableWarehouse(w, f, 2)
  try {
    const draft = await w.actions.createTransfer(f.from.id, f.to.id, f.line(10), undefined, undefined, {
      confirmReservedReleases: confirmationOf(await w.actions.createTransfer(f.from.id, f.to.id, f.line(10))),
    })
    const asked = await w.actions.dispatchTransfer(draft.transfer!.id)
    assert.deepEqual(await other.claims(), [], 'nothing is allocated before the dispatch commits')
    const done = await w.actions.dispatchTransfer(draft.transfer!.id, undefined, { confirmReservedReleases: confirmationOf(asked) })
    assert.equal(done.success, true, done.message)
    assert.deepEqual(await other.claims(), [[f.orders[0].id, 2]], 'the older order takes the only stock left')
  } finally {
    await other.remove()
    await f.cleanup()
  }
})

test('a system dispatch allocates the released order from other stock but queues no store push', { skip }, async () => {
  const w = await world()
  const f = await fixture(w, [1])
  const other = await otherSellableWarehouse(w, f, 1)
  try {
    const draft = await w.actions.createTransfer(f.from.id, f.to.id, f.line(10), undefined, undefined, {
      confirmReservedReleases: confirmationOf(await w.actions.createTransfer(f.from.id, f.to.id, f.line(10))),
    })
    const { mintSystemImportContext } = await import('../../lib/first-load/apply/system-import-capability.ts')
    pushed.length = 0
    const done = await w.actions.dispatchTransfer(draft.transfer!.id, mintSystemImportContext({ runId: 'rsv-run', operator: 'rsv-test' }))
    assert.equal(done.success, true, done.message)
    assert.deepEqual(await other.claims(), [[f.orders[0].id, 1]])
    assert.deepEqual(pushed, [])
  } finally {
    await other.remove()
    await f.cleanup()
  }
})

test('a failing backorder allocation does not fail the dispatch', { skip }, async () => {
  const w = await world()
  const f = await fixture(w, [1])
  const components = w.db.productComponent as unknown as { findMany: unknown }
  const findMany = components.findMany
  const consoleError = mock.method(console, 'error', () => undefined)
  try {
    const draft = await w.actions.createTransfer(f.from.id, f.to.id, f.line(10), undefined, undefined, {
      confirmReservedReleases: confirmationOf(await w.actions.createTransfer(f.from.id, f.to.id, f.line(10))),
    })
    const asked = await w.actions.dispatchTransfer(draft.transfer!.id)
    // The allocator's first read.
    components.findMany = async () => { throw new Error('allocator down') }
    const done = await w.actions.dispatchTransfer(draft.transfer!.id, undefined, { confirmReservedReleases: confirmationOf(asked) })
    assert.equal(done.success, true, done.message)
    assert.ok(consoleError.mock.calls.some((c) => /allocator down/.test(String(c.arguments[0]))), 'the failure was reached and reported')
    assert.deepEqual(await f.state(), { onHand: 0, reserved: 0, allocated: [0] })
  } finally {
    components.findMany = findMany
    consoleError.mock.restore()
    await f.cleanup()
  }
})

test('10 on hand with 1 reserved: warned, draft releases nothing, dispatch asks again, then releases exactly the shortfall and moves all 10', { skip }, async () => {
  const w = await world()
  const f = await fixture(w, [1])
  try {
    const warned = await w.actions.createTransfer(f.from.id, f.to.id, f.line(10))
    assert.equal(warned.success, undefined)
    assert.deepEqual(warned.needsReservedConfirm?.releases.map((r) => [r.orderRef, r.qty, r.sku]), [[f.orders[0].ref, 1, f.product.sku]])
    assert.equal(warned.needsReservedConfirm?.shortfalls[0].unitsShort, 1)
    assert.equal(await w.db.stockTransferLine.count({ where: { productId: f.product.id } }), 0, 'no draft was saved')
    assert.deepEqual(await f.state(), { onHand: 10, reserved: 1, allocated: [1] })

    const draft = await w.actions.createTransfer(f.from.id, f.to.id, f.line(10), undefined, undefined, { confirmReservedReleases: confirmationOf(warned) })
    assert.equal(draft.success, true, draft.message)
    assert.deepEqual(await f.state(), { onHand: 10, reserved: 1, allocated: [1] }, 'saving the draft releases nothing')

    const asked = await w.actions.dispatchTransfer(draft.transfer!.id)
    assert.equal(asked.success, undefined, 'dispatch without a confirm never releases')
    assert.equal(asked.needsReservedConfirm?.releases.length, 1)
    assert.deepEqual(await f.state(), { onHand: 10, reserved: 1, allocated: [1] })

    const done = await w.actions.dispatchTransfer(draft.transfer!.id, undefined, { confirmReservedReleases: confirmationOf(asked) })
    assert.equal(done.success, true, done.message)
    assert.deepEqual(await f.state(), { onHand: 0, reserved: 0, allocated: [0] })
    assert.equal((await w.db.salesOrder.findUniqueOrThrow({ where: { id: f.orders[0].id } })).status, 'PROCESSING')
    const logs = await w.db.activityLog.findMany({ where: { entityId: f.orders[0].id, action: 'allocation_released' } })
    assert.equal(logs.length, 1)
    assert.match(logs[0].description, new RegExp(`transfer ${draft.transfer!.reference}`))
  } finally {
    await f.cleanup()
  }
})

test('the newest order gives way, only as far as needed; a changed set of orders asks again; more than on hand is refused', { skip }, async () => {
  const w = await world()
  const f = await fixture(w, [3, 2])
  try {
    const tooMany = await w.actions.createTransfer(f.from.id, f.to.id, f.line(11))
    assert.equal(tooMany.needsReservedConfirm, undefined)
    assert.match(tooMany.message ?? '', /Insufficient stock/)

    const warned = await w.actions.createTransfer(f.from.id, f.to.id, f.line(7))
    assert.deepEqual(warned.needsReservedConfirm?.releases.map((r) => [r.orderRef, r.qty]), [[f.orders[1].ref, 2]])
    const draft = await w.actions.createTransfer(f.from.id, f.to.id, f.line(7), undefined, undefined, { confirmReservedReleases: confirmationOf(warned) })
    assert.equal(draft.success, true, draft.message)

    const edit = await w.actions.updateTransferDraft(draft.transfer!.id, f.from.id, f.to.id, f.line(8))
    assert.deepEqual(edit.needsReservedConfirm?.releases.map((r) => [r.orderRef, r.qty]), [[f.orders[1].ref, 2], [f.orders[0].ref, 1]], 'editing a draft warns too')
    assert.equal(Number((await w.db.stockTransferLine.findFirstOrThrow({ where: { transferId: draft.transfer!.id } })).qty), 7)

    const stale = [{ orderId: f.orders[0].id, productId: f.product.id, qty: 2 }]
    const again = await w.actions.dispatchTransfer(draft.transfer!.id, undefined, { confirmReservedReleases: stale })
    assert.equal(again.success, undefined)
    assert.deepEqual(again.needsReservedConfirm?.releases.map((r) => r.orderRef), [f.orders[1].ref])
    assert.deepEqual(await f.state(), { onHand: 10, reserved: 5, allocated: [3, 2] })

    const done = await w.actions.dispatchTransfer(draft.transfer!.id, undefined, { confirmReservedReleases: confirmationOf(again) })
    assert.equal(done.success, true, done.message)
    assert.deepEqual(await f.state(), { onHand: 3, reserved: 3, allocated: [3, 0] })
  } finally {
    await f.cleanup()
  }
})

test('an order already sent to the warehouse is released with a task, and is not reallocated, amended or sent again until it is done', { skip }, async () => {
  const w = await world()
  const f = await fixture(w, [1])
  let other: Awaited<ReturnType<typeof otherSellableWarehouse>> | undefined
  try {
    const { id: orderId, ref } = f.orders[0]
    await w.db.wmsOrderPushLink.create({ data: { orderId, connector: 'mintsoft', state: 'SYNCED', externalOrderId: `991-${f.tag}`, externalOrderNumber: `MS-${f.tag}` } })
    await w.db.salesOrder.update({ where: { id: orderId }, data: { paidAt: new Date(), shipFromWarehouseId: f.from.id } })
    // Another sellable warehouse that could serve the order: exactly what must not happen.
    other = await otherSellableWarehouse(w, f, 5)
    const { createPrismaWmsOrderPushPort } = await import('../../lib/domain/wms/order-push-sweep.ts')
    const { wmsCreateEligibleOrderWhere } = await import('../../lib/domain/wms/create-eligibility.ts')
    const { allocateSalesOrder } = await import('../../lib/domain/sales/allocation-service.ts')
    const amendable = async () => (await createPrismaWmsOrderPushPort().updatableLinks('mintsoft', 1000)).some((link) => link.order.id === orderId)
    const sendable = async () => Boolean(await w.db.salesOrder.findFirst({ where: { id: orderId, ...wmsCreateEligibleOrderWhere([f.from.id]) }, select: { id: true } }))
    assert.equal(await amendable(), true, 'control: the link is amendable before the transfer')
    assert.equal(await sendable(), true, 'control: the order is create-eligible before the transfer')

    await releaseSentOrder(w, f, new RegExp(`MS-${f.tag}`))
    assert.deepEqual(await other.claims(), [], 'the dispatch re-reserved nothing for the held order')
    assert.equal(logged.filter((l) => l.action === 'backorder_allocation_failed' && l.entityId === orderId).length, 0, 'a held order is not a failure')

    assert.equal(await amendable(), false)
    assert.equal(await sendable(), false)
    const held = await allocateSalesOrder(w.db, { orderId })
    assert.equal(held.success, false, ref)
    assert.match(held.error ?? '', /mark the "Stock moved" warehouse task done/)
    assert.equal(await w.db.orderAllocation.count({ where: { orderId } }), 0)

    await w.db.wmsOperatorTask.updateMany({ where: { orderId }, data: { status: 'DONE', doneAt: new Date() } })
    assert.equal(await sendable(), true)
    const after = await allocateSalesOrder(w.db, { orderId })
    assert.equal(after.success, true, after.error)
    assert.equal(await w.db.orderAllocation.count({ where: { orderId } }), 1)
  } finally {
    await other?.remove()
    await f.cleanup()
  }
})

test('orders seen at the warehouse only by the status sweep, a held push record, or a paid order under held writes are released the same way', { skip }, async () => {
  const w = await world()
  const seen = await fixture(w, [1])
  const shadow = await fixture(w, [1])
  const unrecorded = await fixture(w, [1])
  const previous = process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
  const connections: string[] = []
  try {
    await w.db.wmsOrderStatusSnapshot.create({ data: { orderId: seen.orders[0].id, connector: 'mintsoft', connectorLabel: 'Mintsoft', externalOrderId: `992-${seen.tag}`, externalOrderNumber: `MS-${seen.tag}`, status: 'NEW', statusLabel: 'New' } })
    await releaseSentOrder(w, seen, new RegExp(`Mintsoft MS-${seen.tag}`))

    process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'mintsoft'
    for (const f of [shadow, unrecorded]) {
      const connection = await w.db.wmsConnection.create({ data: { connector: 'mintsoft', label: f.tag }, select: { id: true } })
      connections.push(connection.id)
      await w.db.externalWmsBinding.create({ data: { connectionId: connection.id, warehouseId: f.from.id, connector: 'mintsoft', externalWarehouseId: f.tag } })
    }
    await w.db.outboundShadowWrite.create({
      data: { destination: 'mintsoft', operation: 'order.create', subjectType: 'SalesOrder', subjectId: shadow.orders[0].id, payloadDigest: 'a'.repeat(64), reason: 'not_live', owner: 'bridge', phase: 'P1', grantState: 'none' },
    })
    const shadowTask = await releaseSentOrder(w, shadow, /held push/)
    assert.equal(shadowTask.externalOrderId, shadow.orders[0].id, 'no warehouse id is known')

    await w.db.salesOrder.update({ where: { id: unrecorded.orders[0].id }, data: { paidAt: new Date() } })
    const unrecordedTask = await releaseSentOrder(w, unrecorded, /paid order/)
    assert.match(unrecordedTask.queryText, /search for it/)
  } finally {
    if (previous === undefined) delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
    else process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = previous
    await w.db.outboundShadowWrite.deleteMany({ where: { subjectId: shadow.orders[0].id } })
    await w.db.wmsConnection.deleteMany({ where: { id: { in: connections } } })
    await seen.cleanup()
    await shadow.cleanup()
    await unrecorded.cleanup()
  }
})

test('an order the warehouse does not hold gives way first; a committed shipment is still refused by name', { skip }, async () => {
  const w = await world()
  const mixed = await fixture(w, [1, 1])
  const picked = await fixture(w, [1])
  try {
    // The newer order would normally give way first, but it is at the warehouse.
    await w.db.wmsOrderPushLink.create({ data: { orderId: mixed.orders[1].id, connector: 'mintsoft', state: 'SYNCED', externalOrderId: `993-${mixed.tag}` } })
    const one = await w.actions.createTransfer(mixed.from.id, mixed.to.id, mixed.line(9))
    assert.deepEqual(one.needsReservedConfirm?.releases.map((r) => [r.orderRef, r.sentToWarehouse]), [[mixed.orders[0].ref, undefined]])
    const both = await w.actions.createTransfer(mixed.from.id, mixed.to.id, mixed.line(10))
    assert.deepEqual(both.needsReservedConfirm?.releases.map((r) => [r.orderRef, Boolean(r.sentToWarehouse)]), [[mixed.orders[0].ref, false], [mixed.orders[1].ref, true]])

    await w.db.shipment.create({ data: { orderId: picked.orders[0].id, warehouseId: picked.from.id, status: 'PICKING', lines: { create: { lineId: picked.orders[0].lineId, productId: picked.product.id, qty: 1 } } } })
    const committed = await w.actions.createTransfer(picked.from.id, picked.to.id, picked.line(10))
    assert.equal(committed.needsReservedConfirm, undefined)
    assert.match(committed.message ?? '', /picked, packed or shipped shipment/)
    assert.deepEqual(await picked.state(), { onHand: 10, reserved: 1, allocated: [1] })
  } finally {
    await mixed.cleanup()
    await picked.cleanup()
  }
})

test('the Qoblex delta sync moves 10 with 1 reserved without a confirm, raises the warehouse task and reports the order', { skip }, async () => {
  const w = await world()
  const f = await fixture(w, [1], { from: 'MIL1', to: 'QAR' })
  try {
    const { createImsPorts } = await import('../../lib/qoblex-delta/apply-ims.ts')
    const { mintSystemImportContext } = await import('../../lib/first-load/apply/system-import-capability.ts')
    const ports = createImsPorts({ system: mintSystemImportContext({ runId: 'rsv-test', operator: 'test' }), runId: 'rsv-test', fetchSupplier: async () => { throw new Error('not used') } })
    const record = {
      sourceId: `rsv-${f.tag}`, number: `TR-${f.tag}`, fromLocation: '1 MIL1', toLocation: '4 Quarantaine Cambridge',
      lines: [{ sku: f.product.sku, quantity: 10 }],
    } as unknown as Parameters<typeof ports.applyTransfer>[0]
    await w.db.wmsOrderPushLink.create({ data: { orderId: f.orders[0].id, connector: 'mintsoft', state: 'SYNCED', externalOrderId: `994-${f.tag}` } })
    const result = await ports.applyTransfer(record, 'r1')
    assert.ok(result.ok, result.ok ? '' : result.reason)
    assert.match(result.ok ? result.note ?? '' : '', new RegExp(`released reserved units from order\\(s\\) ${f.orders[0].ref} \\(1 x ${f.product.sku}, already sent to the warehouse: change or cancel it there\\)`))
    assert.deepEqual(await f.state(), { onHand: 0, reserved: 0, allocated: [0] })
    assert.deepEqual((await tasksOf(w, f.orders[0].id)).map((t) => t.reason), ['STOCK_MOVED'])
  } finally {
    await f.cleanup()
  }
})
