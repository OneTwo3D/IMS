import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * Cancelling a DRAFT production order takes the order's row lock before it deletes the cost lines, as the
 * cost edit does, and acts on the status read under that lock. Without it an edit holding the lock could
 * write lines after the delete and leave them on the cancelled order.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

async function seedDraft() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const tag = `MOCANCEL-${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const warehouse = await db.warehouse.create({ data: { code: tag, name: tag, type: 'STANDARD' }, select: { id: true } })
  const product = await db.product.create({ data: { sku: tag, name: tag, type: 'SIMPLE', countryOfOrigin: 'CN' }, select: { id: true } })
  const bom = await db.bom.create({ data: { name: tag }, select: { id: true } })
  return db.productionOrder.create({
    data: { reference: tag, bomId: bom.id, outputProductId: product.id, warehouseId: warehouse.id, qtyPlanned: 1, status: 'DRAFT' },
    select: { id: true },
  })
}

/** Resolves once `count` backends of this database are waiting on a lock. */
async function lockWaiters(count: number) {
  const { db } = await import('@/lib/db')
  for (let i = 0; i < 500; i++) {
    const [row] = await db.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
    if (row!.n >= count) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.fail(`never saw ${count} lock waiter(s)`)
}

test('cost edit against draft cancellation: no cost line is left on the cancelled order', { skip }, async () => {
  const order = await seedDraft()
  const { db } = await import('@/lib/db')
  const { updateManufacturingCostLines, updateManufacturingOrderStatus } = await import('@/app/actions/manufacturing')

  // Hold the order row so both actions have read DRAFT and are queued behind it, the edit first.
  let edit!: ReturnType<typeof updateManufacturingCostLines>
  let cancel!: ReturnType<typeof updateManufacturingOrderStatus>
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM production_orders WHERE id = ${order.id} FOR UPDATE`
    edit = updateManufacturingCostLines(order.id, [{ description: 'overhead', amountForeign: 10, accountCode: '700' }])
    await lockWaiters(1)
    cancel = updateManufacturingOrderStatus(order.id, 'CANCELLED')
    await lockWaiters(2)
  }, { timeout: 30_000 })

  const [edited, cancelled] = await Promise.all([edit, cancel])
  assert.equal(edited.success, true, String(edited.error))
  assert.equal(cancelled.success, true, String(cancelled.error))
  const after = await db.productionOrder.findUniqueOrThrow({ where: { id: order.id }, select: { status: true, _count: { select: { manufacturingCostLines: true } } } })
  assert.equal(after.status, 'CANCELLED')
  assert.equal(after._count.manufacturingCostLines, 0, 'the edit ran first, so the cancel deletes its lines')
})

test('draft cancellation acts on the status read under the lock', { skip }, async () => {
  for (const status of ['IN_PROGRESS', 'COMPLETED'] as const) {
    const order = await seedDraft()
    const { db } = await import('@/lib/db')
    const { updateManufacturingOrderStatus } = await import('@/app/actions/manufacturing')
    let cancel!: ReturnType<typeof updateManufacturingOrderStatus>
    await db.$transaction(async (tx) => {
      // The order moves on while the cancel, which read DRAFT, waits for the row.
      await tx.productionOrder.update({ where: { id: order.id }, data: { status } })
      cancel = updateManufacturingOrderStatus(order.id, 'CANCELLED')
      await lockWaiters(1)
    }, { timeout: 30_000 })
    assert.equal((await cancel).success, false, `a ${status} order is not cancelled as a draft`)
    const after = await db.productionOrder.findUniqueOrThrow({ where: { id: order.id }, select: { status: true } })
    assert.equal(after.status, status)
  }
})
