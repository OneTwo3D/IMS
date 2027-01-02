import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * Two edits of the same plain stock adjustment that overlap are applied one after the other, never both on top of the
 * figure the adjustment had before either of them. Real server actions against a real Postgres.
 *
 * The overlap is forced, not hoped for: the test holds the stock_levels row, starts the edits, waits until the lock
 * manager says both are queued behind it, and only then lets go.
 */
const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'
const session = { user: { id: '00000000-0000-4000-8000-0000000000e7', role: 'ADMIN' } }
const permitted = async () => session
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: permitted, requireInternalUser: permitted, requireRole: permitted, requireFreshPermission: permitted } })
// No users row is created (CI runs every file in one database), so nothing may write an activity row naming this user.
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => undefined, logActivityInTransaction: async () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined, pushProductMetadata: async () => ({ success: true }) } })
mock.module('@/lib/fulfillment/backorder-allocator', { namedExports: { allocateBackordersForProducts: async () => undefined } })

const productIds: string[] = []
const warehouseIds: string[] = []

async function load() {
  const { db } = await import('@/lib/db')
  const stock = await import('@/app/actions/stock')
  return { db, stock }
}

test.after(async () => {
  if (skip) return
  const { db } = await load()
  const movementIds = (await db.stockMovement.findMany({ where: { productId: { in: productIds } }, select: { id: true } })).map((m) => m.id)
  await db.accountingSyncLog.deleteMany({ where: { referenceType: 'StockMovement', referenceId: { in: movementIds } } })
  await db.accountingPostingRefusal.deleteMany({ where: { referenceType: 'StockMovement', referenceId: { in: movementIds } } })
  await db.cogsEntry.deleteMany({ where: { movementId: { in: movementIds } } })
  await db.costLayer.deleteMany({ where: { productId: { in: productIds } } })
  await db.stockMovement.deleteMany({ where: { productId: { in: productIds } } })
  await db.stockLevel.deleteMany({ where: { productId: { in: productIds } } })
  await db.product.deleteMany({ where: { id: { in: productIds } } })
  await db.warehouse.deleteMany({ where: { id: { in: warehouseIds } } })
  await db.$disconnect()
})

/** A product in its own warehouse, with one adjustment per quantity, each booked through the real form action. */
async function booked(...quantities: number[]) {
  const { db, stock } = await load()
  const run = randomUUID().slice(0, 8)
  const productId = (await db.product.create({ data: { sku: `ADJ2-${run}`, name: 'edit twice', type: 'SIMPLE' }, select: { id: true } })).id
  productIds.push(productId)
  const warehouseId = (await db.warehouse.create({ data: { code: `AE${run}`, name: `edit twice ${run}` }, select: { id: true } })).id
  warehouseIds.push(warehouseId)
  for (const qty of quantities) {
    const form = new FormData()
    form.set('productId', productId)
    form.set('warehouseId', warehouseId)
    form.set('qty', String(qty))
    if (qty > 0) form.set('unitCostBase', '2')
    const result = await stock.adjustStock({}, form)
    assert.equal(result.success, true, JSON.stringify(result))
  }
  const movements = await db.stockMovement.findMany({ where: { productId }, orderBy: { createdAt: 'asc' }, select: { id: true } })
  return { db, stock, productId, warehouseId, movementId: movements.at(-1)!.id }
}

type Rig = Awaited<ReturnType<typeof booked>>

/**
 * Hold the stock_levels row, start `work`, and let go only once `waiters` backends are queued behind the holder (directly,
 * or behind another of those waiters, which is how Postgres queues a second row-lock waiter). `whileBlocked` runs then.
 */
async function behindStockLock<T>({ db, productId, warehouseId }: Rig, waiters: number, work: () => Promise<T>[], whileBlocked?: () => Promise<void>): Promise<T[]> {
  let started: Promise<T>[] = []
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT quantity FROM stock_levels WHERE "productId" = ${productId} AND "warehouseId" = ${warehouseId} FOR UPDATE`
    const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`
    started = work()
    const deadline = Date.now() + 15_000
    for (;;) {
      const [{ n }] = await db.$queryRaw<[{ n: bigint }]>`
        WITH RECURSIVE queued(pid) AS (
          SELECT a.pid FROM pg_stat_activity a WHERE a.datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(a.pid))
          UNION
          SELECT a.pid FROM pg_stat_activity a JOIN queued q ON q.pid = ANY(pg_blocking_pids(a.pid)) WHERE a.datname = current_database()
        )
        SELECT count(*)::bigint AS n FROM queued`
      if (Number(n) >= waiters) break
      assert.ok(Date.now() < deadline, `only ${n} of ${waiters} requests queued behind the stock-level lock`)
      await new Promise((resolve) => setImmediate(resolve))
    }
    await whileBlocked?.()
  }, { timeout: 30_000 })
  return Promise.all(started)
}

/** On hand, the cost layers, the movement, its COGS rows and the journal queue all say the same thing. */
async function assertBooks({ db, productId, warehouseId, movementId }: Rig, expected: { onHand: number; movementQty: number; removal: boolean }) {
  const level = await db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId, warehouseId } } })
  assert.equal(Number(level.quantity), expected.onHand, 'on hand')
  const layers = await db.costLayer.findMany({ where: { productId, warehouseId } })
  assert.equal(layers.reduce((sum, layer) => sum + Number(layer.remainingQty), 0), expected.onHand, 'cost layers')
  const movement = await db.stockMovement.findUniqueOrThrow({ where: { id: movementId }, include: { cogsEntries: true } })
  assert.equal(Number(movement.qty), expected.movementQty, 'movement quantity')
  assert.equal(Number(movement.totalValueBase), expected.movementQty * 2, 'movement value')
  assert.equal(movement.cogsEntries.reduce((sum, entry) => sum + Number(entry.qty), 0), expected.removal ? expected.movementQty : 0, 'COGS entries')
  assert.equal(movement.fromWarehouseId, expected.removal ? warehouseId : null)
  assert.equal(movement.toWarehouseId, expected.removal ? null : warehouseId)
  assert.equal(await db.accountingSyncLog.count({ where: { referenceType: 'StockMovement', referenceId: movementId } }), 0, 'journal rows')
}

test('+5 edited to +7 twice at once leaves 7', { skip }, async () => {
  const rig = await booked(5)
  const edit = () => rig.stock.updateAdjustmentMovement(rig.movementId, 7, null)
  const results = await behindStockLock(rig, 2, () => [edit(), edit()])
  assert.deepEqual(results, [{ success: true }, { success: true }])
  await assertBooks(rig, { onHand: 7, movementQty: 7, removal: false })
})

test('-5 edited to -7 twice at once, from 100, leaves 93', { skip }, async () => {
  const rig = await booked(100, -5)
  const edit = () => rig.stock.updateAdjustmentMovement(rig.movementId, -7, null)
  const results = await behindStockLock(rig, 2, () => [edit(), edit()])
  assert.deepEqual(results, [{ success: true }, { success: true }])
  await assertBooks(rig, { onHand: 93, movementQty: 7, removal: true })
})

test('two different quantities at once: one applies on top of the other and the books agree', { skip }, async () => {
  const rig = await booked(100, -5)
  const results = await behindStockLock(rig, 2, () => [-7, -9].map((qty) => rig.stock.updateAdjustmentMovement(rig.movementId, qty, null)))
  assert.deepEqual(results, [{ success: true }, { success: true }])
  const last = Number((await rig.db.stockMovement.findUniqueOrThrow({ where: { id: rig.movementId } })).qty)
  assert.ok(last === 7 || last === 9, `movement ${last}`)
  await assertBooks(rig, { onHand: 100 - last, movementQty: last, removal: true })
})

test('an edit whose adjustment is removed while it waits is refused and changes nothing', { skip }, async () => {
  const rig = await booked(100, -5)
  const { db, movementId, productId, warehouseId } = rig
  const [result] = await behindStockLock(rig, 1, () => [rig.stock.updateAdjustmentMovement(movementId, -7, null)], async () => {
    // What the data-retention purge does to one movement; it takes no stock-level lock.
    await db.cogsEntry.deleteMany({ where: { movementId } })
    await db.stockMovement.delete({ where: { id: movementId } })
  })
  assert.deepEqual(result, { message: 'This adjustment no longer exists. Reload the page.' })
  const level = await db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId, warehouseId } } })
  assert.equal(Number(level.quantity), 95)
  const layers = await db.costLayer.findMany({ where: { productId, warehouseId } })
  assert.equal(layers.reduce((sum, layer) => sum + Number(layer.remainingQty), 0), 95)
})
