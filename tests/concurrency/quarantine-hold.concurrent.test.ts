import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { loadEnv } from './po-landed-fixtures'

/**
 * A QUARANTINE HOLD AGAINST A SCANNER MOVE OR WRITE-OFF. Real Postgres, the real locks. Each race is forced by holding the stock row
 * both sides lock until both are waiting, in both arrival orders: of 10 units, one side wants 8 on hold and the other wants 8 out.
 * Exactly one may pass. (Mutation: let the move or write-off read the holds before it has the row lock -> both pass.)
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

test('quarantine hold against stock leaving', SKIP, async (t) => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { placeHold } = await import('@/lib/mobile/quarantine')
  const { quickMove } = await import('@/lib/domain/inventory/quick-move')
  const { applyStockAdjustment } = await import('@/lib/domain/inventory/stock-adjustment-apply')
  const run = `QHC-${process.pid}-${randomUUID().slice(0, 8)}`
  let seq = 0

  // Only one active quarantine warehouse may exist, or there is none as far as holds go.
  const others = await db.warehouse.findMany({ where: { type: 'QUARANTINE', active: true }, select: { id: true } })
  await db.warehouse.updateMany({ where: { id: { in: others.map((w) => w.id) } }, data: { active: false } })
  const user = await db.user.create({ data: { email: `${run}@example.test`, name: run, passwordHash: 'x', role: 'WAREHOUSE' } })
  const quarantine = await db.warehouse.create({ data: { code: `${run}-QUA`, name: `${run}-QUA`, type: 'QUARANTINE' } })
  const shelf = await db.warehouse.create({ data: { code: `${run}-TO`, name: `${run}-TO`, type: 'STANDARD' } })
  const reason = await db.adjustmentReason.create({ data: { name: `${run} scrap` } })
  t.after(async () => {
    const products = (await db.product.findMany({ where: { sku: { startsWith: run } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: products } }
    const movements = (await db.stockMovement.findMany({ where: byProduct, select: { id: true } })).map((m) => m.id)
    const transfers = (await db.stockTransfer.findMany({ where: { lines: { some: byProduct } }, select: { id: true } })).map((x) => x.id)
    await db.activityLog.deleteMany({ where: { entityId: { in: [...products, ...movements, ...transfers] } } })
    await db.cogsEntry.deleteMany({ where: { movementId: { in: movements } } })
    await db.costLayerSourceLine.deleteMany({ where: { costLayer: byProduct } })
    await db.costLayer.deleteMany({ where: byProduct })
    await db.stockMovement.deleteMany({ where: byProduct })
    await db.stockTransferLine.deleteMany({ where: { transferId: { in: transfers } } })
    await db.stockTransfer.deleteMany({ where: { id: { in: transfers } } })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { id: { in: products } } })
    await db.adjustmentReason.delete({ where: { id: reason.id } })
    await db.warehouse.deleteMany({ where: { id: { in: [quarantine.id, shelf.id] } } })
    await db.warehouse.updateMany({ where: { id: { in: others.map((w) => w.id) } }, data: { active: true } })
    await db.user.delete({ where: { id: user.id } })
  })

  async function seed() {
    const sku = `${run}-${++seq}`
    const p = await db.product.create({ data: { sku, name: sku, type: 'SIMPLE', countryOfOrigin: 'CN' } })
    await db.stockLevel.create({ data: { productId: p.id, warehouseId: quarantine.id, quantity: 10 } })
    await db.costLayer.create({ data: { productId: p.id, warehouseId: quarantine.id, receivedQty: 10, remainingQty: 10, unitCostBase: 2, receivedAt: new Date(Date.now() - 60_000) } })
    return p.id
  }

  async function holdRow(productId: string) {
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    let locked: () => void = () => {}
    const taken = new Promise<void>((resolve) => { locked = resolve })
    const done = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM stock_levels WHERE "productId" = ${productId} AND "warehouseId" = ${quarantine.id} FOR UPDATE`
      locked()
      await held
    }, { timeout: 30_000 })
    await taken
    return async () => { release(); await done }
  }
  /** Until `n` backends wait for a lock. */
  async function waiting(n: number) {
    for (let i = 0; i < 200; i++) {
      const rows = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      if (Number(rows[0]!.n) >= n) return
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.fail(`never saw ${n} waiting backends`)
  }

  const hold = (productId: string) => async () => {
    await placeHold({ requestId: randomUUID(), productId, qty: 8, reason: 'waiting for a part' }, user.id)
  }
  const move = (productId: string) => async () => {
    const result = await quickMove(
      { requestKey: randomUUID(), fromWarehouseId: quarantine.id, toWarehouseId: shelf.id, lines: [{ productId, qty: 8 }] },
      { userId: null },
      { respectHolds: true },
    )
    if (!result.ok) throw new Error(result.message)
  }
  const scrap = (productId: string) => async () => {
    await db.$transaction((tx) => applyStockAdjustment({
      tx, productId, warehouseId: quarantine.id, qty: -8, reasonId: reason.id, idempotencyToken: randomUUID(), tokenBooksOnce: true, respectHolds: true,
    }))
  }

  for (const [name, out] of [['move', move], ['write-off', scrap]] as const) {
    for (const first of ['hold', name]) {
      await t.test(`hold against ${name}, ${first} first: exactly one passes`, async () => {
        const productId = await seed()
        const [a, b] = first === 'hold' ? [hold(productId), out(productId)] : [out(productId), hold(productId)]
        const release = await holdRow(productId)
        const one = a()
        const settledOne = Promise.allSettled([one])
        await waiting(1)
        const two = b()
        const settledTwo = Promise.allSettled([two])
        await waiting(2)
        await release()
        const results = [...(await settledOne), ...(await settledTwo)]
        assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected'], JSON.stringify(results.map((r) => r.status === 'rejected' ? String(r.reason) : 'ok')))
        const onHand = Number((await db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId, warehouseId: quarantine.id } } })).quantity)
        const held = await db.quarantineHold.count({ where: { productId, endedAt: null } })
        assert.deepEqual([onHand, held], first === 'hold' ? [10, 1] : [2, 0])
      })
    }
  }
})
