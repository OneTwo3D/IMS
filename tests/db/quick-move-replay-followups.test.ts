import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * A REPEATED QUICK MOVE finishes the follow-up work a first attempt lost after its commit, against a real database.
 * The "crash" is the move booked on its own (what quickMove's transaction writes), with nothing run after it.
 *
 *   1. crash then repeat (Goods in): the waiting order is allocated and the stock sync queued; nothing is moved or logged again
 *   2. the same through the scanner, answering as documented
 *   3. a repeated scanner move or write-off does no work while the API is off or a needed PIN session has expired
 *   4. a repeated bulk adjustment writes its Activity log entry once
 *   5. the Activity log entry of an adjustment, bulk adjustment and quick move is committed with its booking, once per booking
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/quick-move-replay-followups.test.ts would have been skipped')
}

const synced: string[][] = []
const session = { user: { id: null as string | null, role: 'ADMIN' } }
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
/** Set to look at the database at the first step after a commit. */
const afterCommit: { look: (() => Promise<void>) | null } = { look: null }
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async (ids: string[]) => { synced.push(ids); await afterCommit.look?.() } } })

test('repeated quick move and bulk adjustment: follow-ups and logging', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, setSwitch, mkDevice, signIn, mkWarehouse, mkProduct, qtyAt } = fx
  const { quickMove } = await import('@/lib/domain/inventory/quick-move')
  const { adjustStock, bulkAdjustStock } = await import('@/app/actions/stock')
  const { dispatchTransferInTx, receiveTransferInTx } = await import('@/lib/domain/inventory/transfer-execution')
  const { applyStockAdjustment } = await import('@/lib/domain/inventory/stock-adjustment-apply')
  const moves = await import('../../app/api/mobile/v1/moves/route.ts')

  const warehouseIds: string[] = []
  const productIds: string[] = []
  const orderIds: string[] = []
  const reasonIds: string[] = []
  const transferIds: string[] = []
  const bulkLogs = (productId: string) => ({ action: 'bulk_adjusted', metadata: { path: ['lines', '0', 'productId'], equals: productId } })
  t.after(async () => {
    const movements = await db.stockMovement.findMany({ where: { productId: { in: productIds } }, select: { id: true } })
    const transfers = await db.stockTransfer.findMany({ where: { fromWarehouseId: { in: warehouseIds } }, select: { id: true } })
    const entityIds = [...orderIds, ...productIds, ...transferIds, ...transfers.map((x) => x.id), ...movements.map((m) => m.id)]
    await db.orderAllocation.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: entityIds } } })
    for (const productId of productIds) await db.activityLog.deleteMany({ where: bulkLogs(productId) })
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
    await db.cogsEntry.deleteMany({ where: { movementId: { in: movements.map((m) => m.id) } } })
    await db.stockMovement.deleteMany({ where: { productId: { in: productIds } } })
    await db.stockTransferLine.deleteMany({ where: { transferId: { in: transfers.map((x) => x.id) } } })
    await db.stockTransfer.deleteMany({ where: { id: { in: transfers.map((x) => x.id) } } })
    await db.costLayer.deleteMany({ where: { productId: { in: productIds } } })
    await db.stockLevel.deleteMany({ where: { productId: { in: productIds } } })
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.warehouse.deleteMany({ where: { id: { in: warehouseIds } } })
    await db.adjustmentReason.deleteMany({ where: { id: { in: reasonIds } } })
    await fx.restore()
  })

  /** A source that no order allocates from, a destination that orders do, a product with 5 at the source, and an order for 3. */
  const seed = async (suffix: string) => {
    const from = await mkWarehouse(`${suffix}-from`)
    const to = await mkWarehouse(`${suffix}-to`, { availableForSale: true })
    warehouseIds.push(from.id, to.id)
    const product = await mkProduct(suffix, { warehouseId: from.id, qty: 5 })
    productIds.push(product.id)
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
        lines: { create: { productId: product.id, sku: product.id, description: 'x', qty: 3, unitPriceForeign: 1, unitPriceBase: 1, totalForeign: 3, totalBase: 3 } },
      },
      select: { id: true },
    })
    orderIds.push(order.id)
    return { from, to, product, order }
  }
  /** What quickMove commits, without anything after it: the process stopped here. */
  const commitMoveOnly = (requestKey: string, fromWarehouseId: string, toWarehouseId: string, productId: string, qty: number) =>
    db.$transaction(async (tx) => {
      const transfer = await tx.stockTransfer.create({
        data: {
          reference: `TRF-${randomUUID().slice(0, 12)}`,
          requestKey,
          fromWarehouseId,
          toWarehouseId,
          lines: { create: [{ productId, sku: productId, productName: 'x', qty }] },
        },
        select: { id: true, reference: true },
      })
      transferIds.push(transfer.id)
      await dispatchTransferInTx(tx, transfer.id)
      await receiveTransferInTx(tx, transfer.id)
      return transfer
    })
  const allocated = async (orderId: string) =>
    (await db.orderAllocation.findMany({ where: { orderId } })).reduce((sum, a) => sum + Number(a.qty), 0)
  const bookings = (productId: string) => db.stockMovement.count({ where: { productId } })
  const queued = (productId: string) => synced.some((ids) => ids.includes(productId))

  await t.test('after a crash, the repeat allocates the waiting order and queues the sync, moving and logging nothing', async () => {
    const { from, to, product, order } = await seed('crash')
    const requestKey = randomUUID()
    const transfer = await commitMoveOnly(requestKey, from.id, to.id, product.id, 4)
    const booked = await bookings(product.id)
    assert.equal(await allocated(order.id), 0)
    synced.length = 0

    const input = { requestKey, fromWarehouseId: from.id, toWarehouseId: to.id, lines: [{ productId: product.id, qty: 4 }] }
    const expected = { ok: true, transferId: transfer.id, reference: transfer.reference, replayed: true }
    assert.deepEqual(await quickMove(input), expected)
    assert.equal(await allocated(order.id), 3)
    assert.ok(queued(product.id))
    assert.deepEqual(await Promise.all([quickMove(input), quickMove(input)]), [expected, expected])
    assert.equal(await allocated(order.id), 3)
    assert.equal(await qtyAt(product.id, from.id), 1)
    assert.equal(await qtyAt(product.id, to.id), 4)
    assert.equal(await bookings(product.id), booked)
    assert.equal(await db.costLayer.count({ where: { productId: product.id, warehouseId: to.id } }), 1)
    assert.equal(await db.activityLog.count({ where: { entityId: transfer.id, action: 'quick_moved' } }), 0)
  })

  const autoAllocated = async (orderId: string, transferId: string) => ({
    order: await db.activityLog.count({ where: { entityId: orderId, action: 'allocated' } }),
    pass: await db.activityLog.count({ where: { entityId: transferId, action: 'backorder_allocated' } }),
  })

  await t.test('two overlapping repeats of one move write one Auto-allocated entry', async () => {
    const { from, to, product, order } = await seed('overlap')
    const requestKey = randomUUID()
    const transfer = await commitMoveOnly(requestKey, from.id, to.id, product.id, 4)
    const input = { requestKey, fromWarehouseId: from.id, toWarehouseId: to.id, lines: [{ productId: product.id, qty: 4 }] }

    // Hold the order's row until both repeats are queued on it, so both have chosen it as needing stock.
    let repeats: Promise<unknown> | null = null
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${order.id} FOR UPDATE`
      repeats = Promise.all([quickMove(input), quickMove(input)])
      let waiting = 0
      for (let i = 0; i < 200 && waiting < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        const rows = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
        waiting = rows[0].n
      }
      assert.equal(waiting, 2, 'PRECONDITION: both repeats reached the order')
    }, { timeout: 30_000 })
    await repeats

    assert.equal(await allocated(order.id), 3)
    assert.deepEqual(await autoAllocated(order.id, transfer.id), { order: 1, pass: 1 })
  })

  await t.test('a repeat on an order still short of stock adds no Auto-allocated entry', async () => {
    const { from, to, product, order } = await seed('short')
    const requestKey = randomUUID()
    const transfer = await commitMoveOnly(requestKey, from.id, to.id, product.id, 2)
    const input = { requestKey, fromWarehouseId: from.id, toWarehouseId: to.id, lines: [{ productId: product.id, qty: 2 }] }

    await quickMove(input)
    assert.equal(await allocated(order.id), 2)
    assert.deepEqual(await autoAllocated(order.id, transfer.id), { order: 1, pass: 1 })
    await quickMove(input)
    assert.equal(await allocated(order.id), 2)
    assert.deepEqual(await autoAllocated(order.id, transfer.id), { order: 1, pass: 1 })
  })

  await t.test('a reused key with different content runs nothing', async () => {
    const { from, to, product, order } = await seed('conflict')
    const requestKey = randomUUID()
    await commitMoveOnly(requestKey, from.id, to.id, product.id, 4)
    synced.length = 0
    const result = await quickMove({ requestKey, fromWarehouseId: from.id, toWarehouseId: to.id, lines: [{ productId: product.id, qty: 1 }] })
    assert.equal(result.ok, false)
    assert.equal(await allocated(order.id), 0)
    assert.equal(synced.length, 0)
  })

  await t.test('a scanner move repeated while the API is off is acknowledged without work; switched on, it finishes', async () => {
    const { from, to, product, order } = await seed('scan-move')
    const device = await mkDevice()
    const requestId = randomUUID()
    const transfer = await commitMoveOnly(requestId, from.id, to.id, product.id, 4)
    const body = { requestId, productId: product.id, qty: 4, fromWarehouseId: from.id, toWarehouseId: to.id }
    const answer = [200, { requestId, reference: transfer.reference, replayed: true }]
    synced.length = 0

    await setSwitch(false)
    try {
      const off = await call(moves.POST, device.token, { body })
      assert.deepEqual([off.status, off.body], answer)
      assert.equal(await allocated(order.id), 0)
      assert.equal(synced.length, 0)
    } finally {
      await setSwitch(true)
    }

    const on = await call(moves.POST, device.token, { body })
    assert.deepEqual([on.status, on.body], answer)
    assert.equal(await allocated(order.id), 3)
    assert.ok(queued(product.id))
    assert.equal(await qtyAt(product.id, to.id), 4)
  })

  await t.test('a scanner write-off repeated while the API is off or the PIN session expired does no work', async () => {
    const { from, product } = await seed('scan-scrap')
    const reason = await db.adjustmentReason.create({ data: { name: `${run} damaged` } })
    reasonIds.push(reason.id)
    const device = await mkDevice()
    const requestId = randomUUID()
    await db.$transaction((tx) => applyStockAdjustment({ tx, productId: product.id, warehouseId: from.id, qty: -2, reasonId: reason.id, idempotencyToken: requestId, tokenBooksOnce: true }))
    const body = { requestId, scrap: true, productId: product.id, qty: 2, fromWarehouseId: from.id, reasonId: reason.id }
    const answer = [200, { requestId, replayed: true }]
    synced.length = 0

    await signIn(device.deviceId, device.user.id, 365 * 24 * 3_600_000)
    const expired = await call(moves.POST, device.token, { body })
    assert.deepEqual([expired.status, expired.body], answer)
    assert.equal(synced.length, 0)

    await signIn(device.deviceId, device.user.id)
    await setSwitch(false)
    try {
      const off = await call(moves.POST, device.token, { body })
      assert.deepEqual([off.status, off.body], answer)
      assert.equal(synced.length, 0)
    } finally {
      await setSwitch(true)
    }

    const on = await call(moves.POST, device.token, { body })
    assert.deepEqual([on.status, on.body], answer)
    assert.ok(queued(product.id))
    assert.equal(await qtyAt(product.id, from.id), 3)
  })

  await t.test('a repeated bulk adjustment writes its Activity log entry once', async () => {
    const { from, product } = await seed('bulk')
    const lines = [{ productId: product.id, warehouseId: from.id, reasonId: '', qty: -1, lineId: 'a' }]
    const token = randomUUID()
    assert.deepEqual(await bulkAdjustStock(lines, token), { success: true, count: 1 })
    assert.deepEqual(await bulkAdjustStock(lines, token), { success: true, count: 1 })
    assert.equal(await qtyAt(product.id, from.id), 4)
    assert.equal(await db.activityLog.count({ where: bulkLogs(product.id) }), 1)

    // A repeat that carries a further line logs only what it booked.
    const more = [...lines, { productId: product.id, warehouseId: from.id, reasonId: '', qty: -2, lineId: 'b' }]
    assert.deepEqual(await bulkAdjustStock(more, token), { success: true, count: 2 })
    assert.equal(await qtyAt(product.id, from.id), 2)
    const entries = await db.activityLog.findMany({ where: bulkLogs(product.id), orderBy: { createdAt: 'asc' } })
    assert.deepEqual(entries.map((e) => (e.metadata as { lineCount: number }).lineCount), [1, 1])
  })

  /** How many matching entries exist when the first follow-up step after the commit runs (a process stopping there keeps exactly those). */
  const loggedAtCommit = async (where: object, write: () => Promise<unknown>) => {
    let seen: number | null = null
    afterCommit.look = async () => { seen ??= await db.activityLog.count({ where }) }
    try {
      await write()
    } finally {
      afterCommit.look = null
    }
    return seen
  }

  await t.test('the entry is committed with the booking, and a repeat adds none', async () => {
    const { from, to, product } = await seed('atomic')

    const form = new FormData()
    for (const [key, value] of Object.entries({ productId: product.id, warehouseId: from.id, qty: '-1', idempotencyToken: randomUUID() })) form.set(key, value)
    const adjusted = { entityId: product.id, action: 'adjusted' }
    assert.equal(await loggedAtCommit(adjusted, () => adjustStock({}, form)), 1)
    assert.deepEqual(await adjustStock({}, form), { success: true, replayed: true })
    assert.equal(await db.activityLog.count({ where: adjusted }), 1)

    const lines = [{ productId: product.id, warehouseId: from.id, reasonId: '', qty: -1, lineId: 'a' }]
    assert.equal(await loggedAtCommit(bulkLogs(product.id), () => bulkAdjustStock(lines, randomUUID())), 1)

    const input = { requestKey: randomUUID(), fromWarehouseId: from.id, toWarehouseId: to.id, lines: [{ productId: product.id, qty: 1 }] }
    const moved = { action: 'quick_moved', metadata: { path: ['fromWarehouseId'], equals: from.id } }
    assert.equal(await loggedAtCommit(moved, () => quickMove(input)), 1)
    const replay = await quickMove(input)
    assert.ok(replay.ok && replay.replayed)
    assert.equal(await db.activityLog.count({ where: moved }), 1)
  })

  await t.test('an entry that cannot be written rolls the booking back', async () => {
    const { from, to, product } = await seed('rollback')
    const before = await bookings(product.id)
    const form = new FormData()
    for (const [key, value] of Object.entries({ productId: product.id, warehouseId: from.id, qty: '-1', idempotencyToken: randomUUID() })) form.set(key, value)
    // A user that does not exist: the entry's foreign key refuses the row.
    session.user.id = `${run}-nobody`
    try {
      assert.equal((await adjustStock({}, form)).success, undefined)
      const lines = [{ productId: product.id, warehouseId: from.id, reasonId: '', qty: -1, lineId: 'a' }]
      assert.equal((await bulkAdjustStock(lines, randomUUID())).success, undefined)
    } finally {
      session.user.id = null
    }
    const move = await quickMove(
      { requestKey: randomUUID(), fromWarehouseId: from.id, toWarehouseId: to.id, lines: [{ productId: product.id, qty: 1 }] },
      { userId: `${run}-nobody` },
    )
    assert.equal(move.ok, false)
    assert.equal(await bookings(product.id), before)
    assert.equal(await qtyAt(product.id, from.id), 5)
  })

  await t.test('a scanner move and write-off write one entry each, none on a repeat', async () => {
    const { from, to, product } = await seed('scan-log')
    const reason = await db.adjustmentReason.create({ data: { name: `${run} broken` } })
    reasonIds.push(reason.id)
    const device = await mkDevice()
    await signIn(device.deviceId, device.user.id)
    const common = { productId: product.id, qty: 1, fromWarehouseId: from.id }
    const move = { ...common, requestId: randomUUID(), toWarehouseId: to.id }
    const scrap = { ...common, requestId: randomUUID(), scrap: true, reasonId: reason.id }
    for (const body of [move, scrap, move, scrap]) {
      const res = await call(moves.POST, device.token, { body })
      assert.equal(res.status, 200)
    }
    assert.equal(await db.activityLog.count({ where: { action: 'quick_moved', metadata: { path: ['fromWarehouseId'], equals: from.id } } }), 1)
    assert.equal(await db.activityLog.count({ where: { entityId: product.id, action: 'adjusted' } }), 1)
  })
})
