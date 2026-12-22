import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { loadEnv } from '../helpers/mobile-api-fixtures'

/**
 * A MATCHED LINE IS FINISHED. A line whose counted figure equalled on-hand when it was reconciled books nothing and no later
 * movement blocks the count; booking "counted minus live" for it would put a sale made after counting back into stock.
 * A line that did not match keeps the drift refusal. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

const user = { user: { id: 'test-user', role: 'ADMIN' } }
mock.module('@/lib/auth/server', {
  namedExports: { requirePermission: async () => user, requireInternalUser: async () => user, requireRole: async () => user, requireFreshPermission: async () => user },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined } })

test('matched lines at authorise, refresh and bulk accept', { skip }, async (t) => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { createStockCount, reconcileStockCount, postStockCount, bulkAcceptStockCountLines } = await import('@/app/actions/stock-counts')
  const run = `SCM-${process.pid}-${randomUUID().slice(0, 8)}`
  let seq = 0

  /** A warehouse with one product per on-hand figure and a whole count of it. */
  async function seed(...onHand: number[]) {
    const tag = `${run}-${++seq}`
    const warehouse = await db.warehouse.create({ data: { code: tag, name: tag, type: 'STANDARD' } })
    const products: Array<{ id: string }> = []
    for (const [i, qty] of onHand.entries()) {
      const product = await db.product.create({ data: { sku: `${tag}-${i}`, name: `${tag}-${i}`, type: 'SIMPLE', countryOfOrigin: 'CN' } })
      await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: qty } })
      await db.costLayer.create({ data: { productId: product.id, warehouseId: warehouse.id, receivedQty: qty, remainingQty: qty, unitCostBase: 2, receivedAt: new Date(Date.now() - 60_000) } })
      products.push(product)
    }
    const created = await createStockCount({ warehouseId: warehouse.id })
    assert.ok(created.success && created.count, JSON.stringify(created))
    const count = created.count!
    const line = (i: number) => count.lines.find((l) => l.productId === products[i]!.id)!.id
    const at = (i: number) => ({ productId: products[i]!.id, warehouseId: warehouse.id })
    const onHandOf = async (i: number) => Number((await db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: at(i) } })).quantity)
    /** A sale-like movement: on-hand and the layer change together, with no stock movement row. */
    const move = async (i: number, delta: number) => {
      await db.$transaction([
        db.stockLevel.update({ where: { productId_warehouseId: at(i) }, data: { quantity: { increment: delta } } }),
        db.costLayer.updateMany({ where: at(i), data: { remainingQty: { increment: delta } } }),
      ])
    }
    const movements = (i: number) => db.stockMovement.count({ where: { productId: products[i]!.id } })
    const stored = async (i: number) => db.stockCountLine.findUniqueOrThrow({ where: { id: line(i) } })
    return { countId: count.id, line, onHandOf, move, movements, stored }
  }
  const status = async (id: string) => (await db.stockCount.findUniqueOrThrow({ where: { id } })).status

  await t.test('a sale between a matching count and authorising: the count posts, stock stays at the live figure, nothing is booked', async () => {
    const f = await seed(10)
    assert.equal((await reconcileStockCount({ countId: f.countId, counts: [{ lineId: f.line(0), countedQty: 10 }] })).success, true)
    await f.move(0, -3)
    const res = await postStockCount({ countId: f.countId })
    assert.equal(res.success, true, JSON.stringify(res))
    assert.equal(await f.onHandOf(0), 7)
    assert.equal(await f.movements(0), 0)
    assert.equal(Number((await f.stored(0)).variance), 0)
    assert.equal(await status(f.countId), 'COMPLETED')
  })

  await t.test('a line that did not match is still refused after a sale, also beside a matched line that moved', async () => {
    const f = await seed(10, 5)
    assert.equal((await reconcileStockCount({ countId: f.countId, counts: [{ lineId: f.line(0), countedQty: 10 }, { lineId: f.line(1), countedQty: 4 }] })).success, true)
    await f.move(0, -3)
    await f.move(1, -1)
    const res = await postStockCount({ countId: f.countId })
    assert.equal(res.success, undefined)
    assert.deepEqual(res.drift?.map((d) => [d.lineId, d.earlierOnHand, d.currentOnHand]), [[f.line(1), 5, 4]])
    assert.deepEqual([await f.onHandOf(0), await f.onHandOf(1), await f.movements(0), await f.movements(1)], [7, 4, 0, 0])
  })

  await t.test('a mixed count books only the lines that did not match', async () => {
    const f = await seed(10, 5)
    assert.equal((await reconcileStockCount({ countId: f.countId, counts: [{ lineId: f.line(0), countedQty: 10 }, { lineId: f.line(1), countedQty: 4 }] })).success, true)
    await f.move(0, -3)
    const res = await postStockCount({ countId: f.countId })
    assert.equal(res.success, true, JSON.stringify(res))
    assert.deepEqual([await f.onHandOf(0), await f.onHandOf(1), await f.movements(0), await f.movements(1)], [7, 4, 0, 1])
  })

  await t.test('refresh after a sale leaves a matched line alone and re-stamps a line that did not match', async () => {
    const f = await seed(10, 5)
    assert.equal((await reconcileStockCount({ countId: f.countId, counts: [{ lineId: f.line(0), countedQty: 10 }, { lineId: f.line(1), countedQty: 4 }] })).success, true)
    await f.move(0, -3)
    await f.move(1, -1)
    // The page sends the same figure again, or none at all: neither un-finishes the line.
    for (const counts of [undefined, [{ lineId: f.line(0), countedQty: 10 }]]) {
      const res = await reconcileStockCount({ countId: f.countId, counts })
      assert.equal(res.success, true, JSON.stringify(res))
      const matched = await f.stored(0)
      assert.deepEqual([Number(matched.reconciledQty), Number(matched.expectedQty), Number(matched.variance)], [10, 10, 0])
      const other = await f.stored(1)
      assert.deepEqual([Number(other.reconciledQty), Number(other.variance)], [4, 0])
    }
    assert.equal((await postStockCount({ countId: f.countId })).success, true)
    assert.deepEqual([await f.onHandOf(0), await f.onHandOf(1), await f.movements(0), await f.movements(1)], [7, 4, 0, 0])
  })

  await t.test('a count where every line matched can be refreshed and posted', async () => {
    const f = await seed(10)
    assert.equal((await reconcileStockCount({ countId: f.countId, counts: [{ lineId: f.line(0), countedQty: 10 }] })).success, true)
    assert.equal((await reconcileStockCount({ countId: f.countId })).success, true)
    assert.equal((await postStockCount({ countId: f.countId })).success, true)
    assert.equal(await status(f.countId), 'COMPLETED')
  })

  await t.test('a new figure for a matched line, sent with the authorise, has no stamp and is refused', async () => {
    const f = await seed(10)
    assert.equal((await reconcileStockCount({ countId: f.countId, counts: [{ lineId: f.line(0), countedQty: 10 }] })).success, true)
    const res = await postStockCount({ countId: f.countId, counts: [{ lineId: f.line(0), countedQty: 9 }] })
    assert.equal(res.drift?.[0]?.earlierOnHand, null)
    assert.deepEqual([await f.onHandOf(0), await f.movements(0)], [10, 0])
  })

  await t.test('matching is exact: a figure that only rounds to the on-hand is not matched', async () => {
    // On hand 10.00001 (6 decimals), counted 10: the 4 decimal variance reads 0, but the line did not match.
    const f = await seed(10.00001)
    assert.equal((await reconcileStockCount({ countId: f.countId, counts: [{ lineId: f.line(0), countedQty: 10 }] })).success, true)
    await f.move(0, -3)
    const res = await postStockCount({ countId: f.countId })
    assert.equal(res.drift?.length, 1, JSON.stringify(res))
  })

  await t.test('bulk accept counts an already matched line as accepted and does not re-stamp it', async () => {
    const f = await seed(10)
    assert.equal((await reconcileStockCount({ countId: f.countId, counts: [{ lineId: f.line(0), countedQty: 10 }] })).success, true)
    await f.move(0, -3)
    const res = await bulkAcceptStockCountLines({ countId: f.countId, mode: 'NO_VARIANCE', lines: [{ lineId: f.line(0), countedQty: 10, onHand: 10 }] })
    assert.deepEqual([res.success, res.accepted, res.excluded], [true, 1, 0], JSON.stringify(res))
    assert.equal(Number((await f.stored(0)).reconciledQty), 10)
  })
})
