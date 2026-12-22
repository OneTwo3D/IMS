import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * QUICK MOVE against a real database (lib/domain/inventory/quick-move.ts).
 *
 *   1. one transaction books dispatch and receipt: stock, FIFO cost layers, one TRANSFER_OUT and one TRANSFER_IN, transfer RECEIVED
 *   2. the same request key answers once: a repeat (and two concurrent calls) move stock once and both report success
 *   3. a reused key with different content is a conflict and moves nothing
 *   4. more than the available quantity (stock net of reservations) is refused with the available figure, and nothing is written
 *   5. a warehouse run by a 3PL is refused
 *   6. a failure in the receive half rolls the whole move back
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/quick-move.test.ts would have been skipped')
}

const fail = { receive: false }
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'qm-op-1', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'qm-op-1', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'qm-op-1' } }),
    freshAuthFailureResult: () => null,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined } })
const activity: Array<{ action: string; entityId?: string | null }> = []
mock.module('@/lib/activity-log', {
  namedExports: {
    logActivity: async (p: { action: string; entityId?: string | null }) => { activity.push(p) },
    logActivityPersisted: async () => true,
    logActivityInTransaction: async (_tx: unknown, p: { action: string; entityId?: string | null }) => { activity.push(p) },
  },
})

async function setup() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const real = await import('@/lib/domain/inventory/transfer-execution')
  mock.module('@/lib/domain/inventory/transfer-execution', {
    namedExports: {
      ...real,
      receiveTransferInTx: async (...args: Parameters<typeof real.receiveTransferInTx>) => {
        if (fail.receive) throw new Error('receive failed on purpose')
        return real.receiveTransferInTx(...args)
      },
    },
  })
  const { quickMove } = await import('@/lib/domain/inventory/quick-move')
  return { db, quickMove }
}

test('quick move', { skip }, async (t) => {
  const { db, quickMove } = await setup()
  const RUN = `QM-${process.pid}-${randomUUID().slice(0, 8)}`
  const warehouseIds: string[] = []
  const productIds: string[] = []
  const connectionIds: string[] = []
  t.after(async () => {
    const transfers = await db.stockTransfer.findMany({ where: { OR: [{ fromWarehouseId: { in: warehouseIds } }, { toWarehouseId: { in: warehouseIds } }] }, select: { id: true } })
    const movements = await db.stockMovement.findMany({ where: { productId: { in: productIds } }, select: { id: true } })
    await db.cogsEntry.deleteMany({ where: { movementId: { in: movements.map((m) => m.id) } } })
    await db.stockMovement.deleteMany({ where: { productId: { in: productIds } } })
    await db.stockTransferLine.deleteMany({ where: { transferId: { in: transfers.map((x) => x.id) } } })
    await db.stockTransfer.deleteMany({ where: { id: { in: transfers.map((x) => x.id) } } })
    await db.costLayer.deleteMany({ where: { productId: { in: productIds } } })
    await db.stockLevel.deleteMany({ where: { warehouseId: { in: warehouseIds } } })
    await db.externalWmsBinding.deleteMany({ where: { connectionId: { in: connectionIds } } })
    await db.wmsConnection.deleteMany({ where: { id: { in: connectionIds } } })
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.warehouse.deleteMany({ where: { id: { in: warehouseIds } } })
  })

  /** Two STANDARD warehouses and a product with 5 units at the source in two cost layers (3 @ 2.00, 2 @ 3.00). */
  async function seed(label: string, reserved = 0) {
    const tag = `${RUN}-${label}`
    const mk = (suffix: string) => db.warehouse.create({ data: { code: `${tag}-${suffix}`, name: `${tag}-${suffix}`, type: 'STANDARD' }, select: { id: true, code: true } })
    const [from, to] = await Promise.all([mk('A'), mk('B')])
    warehouseIds.push(from.id, to.id)
    const product = await db.product.create({ data: { sku: tag, name: tag, type: 'SIMPLE', countryOfOrigin: 'CN' }, select: { id: true, sku: true } })
    productIds.push(product.id)
    await db.stockLevel.create({ data: { productId: product.id, warehouseId: from.id, quantity: 5, reservedQty: reserved } })
    await db.costLayer.create({ data: { productId: product.id, warehouseId: from.id, receivedQty: 3, remainingQty: 3, unitCostBase: 2, receivedAt: new Date(Date.now() - 120_000) } })
    await db.costLayer.create({ data: { productId: product.id, warehouseId: from.id, receivedQty: 2, remainingQty: 2, unitCostBase: 3, receivedAt: new Date(Date.now() - 60_000) } })
    return { from, to, product }
  }
  const level = async (productId: string, warehouseId: string) =>
    Number((await db.stockLevel.findUnique({ where: { productId_warehouseId: { productId, warehouseId } }, select: { quantity: true } }))?.quantity ?? 0)

  await t.test('moves stock and cost layers in one step', async () => {
    const { from, to, product } = await seed('one')
    const result = await quickMove({ requestKey: randomUUID(), fromWarehouseId: from.id, toWarehouseId: to.id, lines: [{ productId: product.id, qty: 4 }] })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.replayed, false)
    assert.equal(await level(product.id, from.id), 1)
    assert.equal(await level(product.id, to.id), 4)
    const transfer = await db.stockTransfer.findUniqueOrThrow({ where: { id: result.transferId }, select: { status: true, dispatchedAt: true, completedAt: true } })
    assert.equal(transfer.status, 'RECEIVED')
    assert.ok(transfer.dispatchedAt && transfer.completedAt)
    const layers = await db.costLayer.findMany({ where: { productId: product.id, warehouseId: to.id }, select: { remainingQty: true, unitCostBase: true } })
    assert.equal(layers.reduce((n, l) => n + Number(l.remainingQty), 0), 4)
    assert.equal(layers.reduce((n, l) => n + Number(l.remainingQty) * Number(l.unitCostBase), 0), 9)
    const movements = await db.stockMovement.findMany({ where: { productId: product.id, referenceId: result.transferId }, select: { type: true } })
    assert.equal(movements.filter((m) => m.type === 'TRANSFER_OUT').length, 1)
    assert.equal(movements.filter((m) => m.type === 'TRANSFER_IN').length, 1)
    assert.ok(activity.some((a) => a.action === 'quick_moved' && a.entityId === result.transferId))
  })

  await t.test('replays the same request key once', async () => {
    const { from, to, product } = await seed('replay')
    const input = { requestKey: randomUUID(), fromWarehouseId: from.id, toWarehouseId: to.id, lines: [{ productId: product.id, qty: 4 }] }
    const first = await quickMove(input)
    const second = await quickMove(input)
    assert.equal(first.ok, true)
    assert.deepEqual(second, { ok: true, transferId: first.ok ? first.transferId : '', reference: first.ok ? first.reference : '', replayed: true })
    assert.equal(await level(product.id, to.id), 4)
    assert.equal(await level(product.id, from.id), 1)
  })

  await t.test('a repeat of a move that took the last unit answers success, moved once', async () => {
    const { from, to, product } = await seed('last')
    const input = { requestKey: randomUUID(), fromWarehouseId: from.id, toWarehouseId: to.id, lines: [{ productId: product.id, qty: 5 }] }
    const first = await quickMove(input)
    assert.equal(first.ok, true)
    assert.equal(await level(product.id, from.id), 0)
    const second = await quickMove(input)
    assert.equal(second.ok, true)
    if (first.ok && second.ok) {
      assert.equal(second.replayed, true)
      assert.equal(second.transferId, first.transferId)
    }
    assert.equal(await level(product.id, to.id), 5)
  })

  await t.test('refuses a reused key with different content', async () => {
    const { from, to, product } = await seed('conflict')
    const requestKey = randomUUID()
    await quickMove({ requestKey, fromWarehouseId: from.id, toWarehouseId: to.id, lines: [{ productId: product.id, qty: 4 }] })
    const result = await quickMove({ requestKey, fromWarehouseId: from.id, toWarehouseId: to.id, lines: [{ productId: product.id, qty: 1 }] })
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.code, 'conflict')
    assert.equal(await level(product.id, from.id), 1)
    assert.equal(await level(product.id, to.id), 4)
  })

  await t.test('a replay with split lines that do not add exactly in floating point is a replay, not a conflict', async () => {
    const { from, to, product } = await seed('split')
    const input = { requestKey: randomUUID(), fromWarehouseId: from.id, toWarehouseId: to.id, lines: [{ productId: product.id, qty: 0.1 }, { productId: product.id, qty: 0.2 }] }
    assert.equal((await quickMove(input)).ok, true)
    const again = await quickMove(input)
    assert.ok(again.ok && again.replayed, JSON.stringify(again))
    assert.equal(await level(product.id, to.id), 0.3)
  })

  await t.test('two concurrent calls with one key move once', async () => {
    const { from, to, product } = await seed('concurrent')
    const input = { requestKey: randomUUID(), fromWarehouseId: from.id, toWarehouseId: to.id, lines: [{ productId: product.id, qty: 4 }] }
    const [a, b] = await Promise.all([quickMove(input), quickMove(input)])
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    if (a.ok && b.ok) {
      assert.equal(a.transferId, b.transferId)
      assert.equal([a, b].filter((r) => r.replayed).length, 1)
    }
    assert.equal(await level(product.id, to.id), 4)
    assert.equal(await level(product.id, from.id), 1)
  })

  await t.test('refuses more than is available', async () => {
    const { from, to, product } = await seed('avail', 3)
    const result = await quickMove({ requestKey: randomUUID(), fromWarehouseId: from.id, toWarehouseId: to.id, lines: [{ productId: product.id, qty: 4 }] })
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.equal(result.code, 'refused')
      assert.match(result.message, /2 available/)
    }
    assert.equal(await db.stockTransfer.count({ where: { fromWarehouseId: from.id } }), 0)
    assert.equal(await level(product.id, from.id), 5)
  })

  await t.test('refuses a warehouse bound to a WMS', async () => {
    for (const side of ['from', 'to'] as const) {
      const { from, to, product } = await seed(`wms-${side}`)
      const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `${RUN}-${side}` } })
      connectionIds.push(connection.id)
      const bound = side === 'from' ? from : to
      await db.externalWmsBinding.create({ data: { connectionId: connection.id, warehouseId: bound.id, connector: 'mintsoft', externalWarehouseId: `${RUN}-${side}` } })
      const result = await quickMove({ requestKey: randomUUID(), fromWarehouseId: from.id, toWarehouseId: to.id, lines: [{ productId: product.id, qty: 1 }] })
      assert.equal(result.ok, false)
      if (!result.ok) assert.equal(result.message, `Use a normal transfer: ${bound.code} is run by the 3PL.`)
      assert.equal(await db.stockTransfer.count({ where: { fromWarehouseId: from.id } }), 0)
    }
  })

  await t.test('rolls back everything when the receive half fails', async () => {
    const { from, to, product } = await seed('rollback')
    fail.receive = true
    try {
      const result = await quickMove({ requestKey: randomUUID(), fromWarehouseId: from.id, toWarehouseId: to.id, lines: [{ productId: product.id, qty: 4 }] })
      assert.equal(result.ok, false)
    } finally {
      fail.receive = false
    }
    assert.equal(await db.stockTransfer.count({ where: { fromWarehouseId: from.id } }), 0)
    assert.equal(await db.stockMovement.count({ where: { productId: product.id } }), 0)
    assert.equal(await level(product.id, from.id), 5)
    assert.equal(await level(product.id, to.id), 0)
  })
})
