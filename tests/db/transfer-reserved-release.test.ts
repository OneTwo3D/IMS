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
mock.module('@/lib/activity-log', {
  namedExports: { logActivity: async () => undefined, logActivityPersisted: async () => true, logActivityInTransaction: async () => undefined },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined } })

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

const confirmationOf = (result: { needsReservedConfirm?: { releases: Array<{ orderId: string; productId: string; qty: number }> } }) =>
  result.needsReservedConfirm!.releases.map(({ orderId, productId, qty }) => ({ orderId, productId, qty }))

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

test('an order already sent to the warehouse, or with a committed shipment, is not released: refused by name and nothing changed', { skip }, async () => {
  const w = await world()
  const sent = await fixture(w, [1])
  const seen = await fixture(w, [1])
  const picked = await fixture(w, [1])
  try {
    await w.db.wmsOrderPushLink.create({ data: { orderId: sent.orders[0].id, connector: 'mintsoft', state: 'SYNCED', externalOrderId: '991', externalOrderNumber: 'MS-991' } })
    const refused = await w.actions.createTransfer(sent.from.id, sent.to.id, sent.line(10))
    assert.equal(refused.needsReservedConfirm, undefined)
    assert.match(refused.message ?? '', new RegExp(`order ${sent.orders[0].ref} \\(already sent to the warehouse as MS-991\\)`))
    assert.deepEqual(await sent.state(), { onHand: 10, reserved: 1, allocated: [1] })

    await w.db.wmsOrderStatusSnapshot.create({ data: { orderId: seen.orders[0].id, connector: 'mintsoft', connectorLabel: 'Mintsoft', externalOrderId: '992', externalOrderNumber: 'MS-992', status: 'NEW', statusLabel: 'New' } })
    const bridged = await w.actions.createTransfer(seen.from.id, seen.to.id, seen.line(10))
    assert.match(bridged.message ?? '', /already sent to the warehouse as Mintsoft MS-992/)
    assert.deepEqual(await seen.state(), { onHand: 10, reserved: 1, allocated: [1] })

    await w.db.shipment.create({ data: { orderId: picked.orders[0].id, warehouseId: picked.from.id, status: 'PICKING', lines: { create: { lineId: picked.orders[0].lineId, productId: picked.product.id, qty: 1 } } } })
    const committed = await w.actions.createTransfer(picked.from.id, picked.to.id, picked.line(10))
    assert.match(committed.message ?? '', /picked, packed or shipped shipment/)
    assert.deepEqual(await picked.state(), { onHand: 10, reserved: 1, allocated: [1] })
  } finally {
    await sent.cleanup()
    await seen.cleanup()
    await picked.cleanup()
  }
})

test('the Qoblex delta sync moves 10 with 1 reserved without a confirm and reports the order', { skip }, async () => {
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
    const result = await ports.applyTransfer(record, 'r1')
    assert.ok(result.ok, result.ok ? '' : result.reason)
    assert.match(result.ok ? result.note ?? '' : '', new RegExp(`released reserved units from order\\(s\\) ${f.orders[0].ref} \\(1 x ${f.product.sku}\\)`))
    assert.deepEqual(await f.state(), { onHand: 0, reserved: 0, allocated: [0] })
  } finally {
    await f.cleanup()
  }
})
