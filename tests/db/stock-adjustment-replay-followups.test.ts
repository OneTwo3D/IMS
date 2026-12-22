import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * A REPEATED STOCK ADJUSTMENT finishes the follow-up work a first attempt lost after its commit, against a real database.
 * The "crash" is the booking committed on its own (what the action's transaction writes), with nothing run after it.
 *
 *   1. crash then repeat: the waiting order is allocated and the stock sync queued; nothing is booked or logged again
 *   2. a plain repeat with nothing outstanding changes nothing, also when two arrive at once
 *   3. a repeat after stock has moved on works on current stock
 *   4. a scanner write-off repeated after a crash finishes the follow-ups and answers as documented
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/stock-adjustment-replay-followups.test.ts would have been skipped')
}

const synced: string[][] = []
const session = { user: { id: null, role: 'ADMIN' } }
mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => session,
    requireInternalUser: async () => session,
    requireFreshPermission: async () => session,
    freshAuthFailureResult: () => null,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async (ids: string[]) => { synced.push(ids) } } })

test('repeated stock adjustment: follow-ups', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, signIn, mkWarehouse, mkProduct, qtyAt } = fx
  const { adjustStock } = await import('@/app/actions/stock')
  const { applyStockAdjustment } = await import('@/lib/domain/inventory/stock-adjustment-apply')
  const moves = await import('../../app/api/mobile/v1/moves/route.ts')

  const warehouseIds: string[] = []
  const productIds: string[] = []
  const orderIds: string[] = []
  const reasonIds: string[] = []
  t.after(async () => {
    await db.orderAllocation.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: [...orderIds, ...productIds] } } })
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
    const movements = await db.stockMovement.findMany({ where: { productId: { in: productIds } }, select: { id: true } })
    await db.cogsEntry.deleteMany({ where: { movementId: { in: movements.map((m) => m.id) } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: movements.map((m) => m.id) } } })
    await db.stockMovement.deleteMany({ where: { productId: { in: productIds } } })
    await db.costLayer.deleteMany({ where: { productId: { in: productIds } } })
    await db.stockLevel.deleteMany({ where: { productId: { in: productIds } } })
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.warehouse.deleteMany({ where: { id: { in: warehouseIds } } })
    await db.adjustmentReason.deleteMany({ where: { id: { in: reasonIds } } })
    await fx.restore()
  })

  const warehouse = async (suffix: string) => {
    const w = await mkWarehouse(suffix, { availableForSale: true })
    warehouseIds.push(w.id)
    return w
  }
  /** A product with `qty` on hand at unit cost 2. */
  const product = async (suffix: string, warehouseId: string, qty: number) => {
    const p = await mkProduct(suffix, { warehouseId, qty })
    productIds.push(p.id)
    return p
  }
  const waitingOrder = async (productId: string, qty: number) => {
    const order = await db.salesOrder.create({
      data: {
        orderNumber: `${run}-${randomUUID().slice(0, 8)}`,
        status: 'PROCESSING',
        currency: 'GBP',
        fxRateToBase: 1,
        subtotalForeign: 10,
        totalForeign: 10,
        subtotalBase: 10,
        taxBase: 0,
        totalBase: 10,
        lines: { create: { productId, sku: productId, description: 'x', qty, unitPriceForeign: 1, unitPriceBase: 1, totalForeign: qty, totalBase: qty } },
      },
      select: { id: true },
    })
    orderIds.push(order.id)
    return order
  }
  const form = (fields: Record<string, string>) => {
    const data = new FormData()
    for (const [key, value] of Object.entries(fields)) data.set(key, value)
    return data
  }
  /** The booking alone, with nothing after it: the process stopped here. The action's entry is left out, so a count shows what a repeat writes. */
  const commitOnly = (input: { productId: string; warehouseId: string; qty: number; idempotencyToken: string; reasonId?: string; tokenBooksOnce?: boolean }) =>
    db.$transaction((tx) => applyStockAdjustment({ tx, ...input }))
  const repeat = (productId: string, warehouseId: string, qty: number, token: string) =>
    adjustStock({}, form({ productId, warehouseId, qty: String(qty), idempotencyToken: token }))
  const reserved = async (productId: string, warehouseId: string) =>
    Number((await db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId, warehouseId } } })).reservedQty)
  const allocated = async (orderId: string) =>
    (await db.orderAllocation.findMany({ where: { orderId } })).reduce((sum, a) => sum + Number(a.qty), 0)
  const bookings = (productId: string) => db.stockMovement.count({ where: { productId } })
  const logs = (entityId: string, action: string) => db.activityLog.count({ where: { entityId, action } })

  await t.test('after a crash, the repeat allocates the waiting order and queues the sync, booking and logging nothing', async () => {
    const w = await warehouse('crash')
    const p = await product('crash', w.id, 1)
    const order = await waitingOrder(p.id, 3)
    const token = randomUUID()
    await commitOnly({ productId: p.id, warehouseId: w.id, qty: 5, idempotencyToken: token })
    assert.equal(await allocated(order.id), 0)
    synced.length = 0

    assert.deepEqual(await repeat(p.id, w.id, 5, token), { success: true, replayed: true })
    assert.equal(await allocated(order.id), 3)
    assert.equal(await reserved(p.id, w.id), 3)
    assert.ok(synced.some((ids) => ids.includes(p.id)))
    assert.equal(await qtyAt(p.id, w.id), 6)
    assert.equal(await bookings(p.id), 1)
    assert.equal(await db.costLayer.count({ where: { productId: p.id } }), 2)
    assert.equal(await logs(p.id, 'adjusted'), 0)
  })

  await t.test('a repeat with nothing outstanding changes nothing, also when two arrive at once', async () => {
    const w = await warehouse('plain')
    const p = await product('plain', w.id, 1)
    const order = await waitingOrder(p.id, 3)
    const token = randomUUID()
    assert.deepEqual(await repeat(p.id, w.id, 5, token), { success: true })
    assert.equal(await allocated(order.id), 3)
    const allocationLogs = await logs(p.id, 'backorder_allocated')
    const rows = await db.orderAllocation.findMany({ where: { orderId: order.id } })

    assert.deepEqual(await repeat(p.id, w.id, 5, token), { success: true, replayed: true })
    assert.deepEqual(await db.orderAllocation.findMany({ where: { orderId: order.id } }), rows)
    assert.equal(await logs(p.id, 'backorder_allocated'), allocationLogs)
    await Promise.all([repeat(p.id, w.id, 5, token), repeat(p.id, w.id, 5, token)])
    assert.equal(await reserved(p.id, w.id), 3)
    assert.equal(await allocated(order.id), 3)
    assert.equal(await bookings(p.id), 1)
    assert.equal(await logs(p.id, 'adjusted'), 1)
  })

  await t.test('two repeats at once after a crash reserve the order once', async () => {
    const w = await warehouse('race')
    const p = await product('race', w.id, 1)
    const order = await waitingOrder(p.id, 3)
    const token = randomUUID()
    await commitOnly({ productId: p.id, warehouseId: w.id, qty: 5, idempotencyToken: token })
    const results = await Promise.all([repeat(p.id, w.id, 5, token), repeat(p.id, w.id, 5, token)])
    assert.deepEqual(results, [{ success: true, replayed: true }, { success: true, replayed: true }])
    assert.equal(await allocated(order.id), 3)
    assert.equal(await reserved(p.id, w.id), 3)
    assert.equal(await bookings(p.id), 1)
  })

  await t.test('a repeat after stock has moved on allocates only what is there now', async () => {
    const w = await warehouse('moved')
    const p = await product('moved', w.id, 1)
    const order = await waitingOrder(p.id, 6)
    const token = randomUUID()
    await commitOnly({ productId: p.id, warehouseId: w.id, qty: 5, idempotencyToken: token })
    await commitOnly({ productId: p.id, warehouseId: w.id, qty: -4, idempotencyToken: randomUUID() })

    assert.deepEqual(await repeat(p.id, w.id, 5, token), { success: true, replayed: true })
    assert.equal(await qtyAt(p.id, w.id), 2)
    assert.equal(await allocated(order.id), 2)
    assert.equal(await reserved(p.id, w.id), 2)
    assert.equal(await bookings(p.id), 2)
  })

  await t.test('a scanner write-off repeated after a crash queues the sync and keeps reservations within current stock', async () => {
    const w = await warehouse('scan')
    const p = await product('scan', w.id, 10)
    const order = await waitingOrder(p.id, 3)
    const reason = await db.adjustmentReason.create({ data: { name: `${run} damaged` } })
    reasonIds.push(reason.id)
    const device = await mkDevice()
    await signIn(device.deviceId, device.user.id)
    const requestId = randomUUID()
    await commitOnly({ productId: p.id, warehouseId: w.id, qty: -2, reasonId: reason.id, idempotencyToken: requestId, tokenBooksOnce: true })
    synced.length = 0

    const res = await call(moves.POST, device.token, {
      body: { requestId, scrap: true, productId: p.id, qty: 2, fromWarehouseId: w.id, reasonId: reason.id },
    })
    assert.deepEqual([res.status, res.body], [200, { requestId, replayed: true }])
    assert.ok(synced.some((ids) => ids.includes(p.id)))
    assert.equal(await qtyAt(p.id, w.id), 8)
    assert.equal(await allocated(order.id), 0, 'a removal allocates nothing')
    assert.equal(await reserved(p.id, w.id), 0)
    assert.equal(await bookings(p.id), 1)
    assert.equal(await logs(p.id, 'adjusted'), 0)
  })
})
