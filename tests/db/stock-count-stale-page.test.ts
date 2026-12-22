import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { loadEnv } from '../helpers/mobile-api-fixtures'

/**
 * A STOCK COUNTS PAGE OPENED BEFORE SOMEBODY ELSE COUNTED (the scanner, another tab) must not write its old figures over theirs.
 * The page sends each changed line with the figure it loaded; a line whose saved figure is no longer that one is refused, and
 * authorising is refused when the count is not the one the page showed. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

const user = { user: { id: 'test-user', role: 'ADMIN' } }
mock.module('@/lib/auth/server', {
  namedExports: { requirePermission: async () => user, requireInternalUser: async () => user, requireRole: async () => user, requireFreshPermission: async () => user },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined } })

test('a stale Stock Counts page cannot overwrite figures saved since it loaded', { skip }, async (t) => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { createStockCount, saveStockCountCounts, reconcileStockCount, postStockCount, getStockCount } = await import('@/app/actions/stock-counts')
  const run = `SCP-${process.pid}-${randomUUID().slice(0, 8)}`
  let seq = 0

  async function seed() {
    const tag = `${run}-${++seq}`
    const warehouse = await db.warehouse.create({ data: { code: tag, name: tag, type: 'STANDARD' } })
    for (const i of [0, 1]) {
      const product = await db.product.create({ data: { sku: `${tag}-${i}`, name: `${tag}-${i}`, type: 'SIMPLE', countryOfOrigin: 'CN' } })
      await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: 10 } })
      await db.costLayer.create({ data: { productId: product.id, warehouseId: warehouse.id, receivedQty: 10, remainingQty: 10, unitCostBase: 2, receivedAt: new Date(Date.now() - 60_000) } })
    }
    const created = await createStockCount({ warehouseId: warehouse.id })
    assert.ok(created.success && created.count, JSON.stringify(created))
    const [first, second] = created.count!.lines
    return { countId: created.count!.id, first: first!, second: second! }
  }
  const figures = async (countId: string) => (await getStockCount(countId))!.lines.map((l) => l.countedQty)
  /** What the page sends with Authorise: what it showed for every line. */
  const shownNow = async (countId: string) => (await getStockCount(countId))!.lines.map((l) => ({ lineId: l.id, countedQty: l.countedQty, reconciledQty: l.reconciledQty }))
  /** The scanner counts the first line after the page loaded. */
  const scan = (f: Awaited<ReturnType<typeof seed>>, qty: number) => reconcileStockCount({ countId: f.countId, counts: [{ lineId: f.first.id, countedQty: qty }] })

  for (const [name, send] of [['save', saveStockCountCounts], ['reconcile', reconcileStockCount], ['post', postStockCount]] as const) {
    await t.test(`${name}: a blank and an old figure from the page are refused, and nothing changes`, async () => {
      const f = await seed()
      assert.equal((await scan(f, 8)).success, true)
      for (const countedQty of [null, 7]) {
        const res = await send({ countId: f.countId, counts: [{ lineId: f.first.id, countedQty, loadedQty: null }, { lineId: f.second.id, countedQty: 10, loadedQty: null }] })
        assert.equal(res.success, undefined, JSON.stringify(res))
        assert.equal(res.changedElsewhere, true)
        assert.match(res.message ?? '', new RegExp(`${f.first.sku} \\(now 8, this page had no figure\\)`))
        assert.deepEqual(await figures(f.countId), [8, null])
      }
    })
  }

  await t.test('a line the page did not change is not sent, so a figure saved since stays; a figure equal to the saved one is not a conflict', async () => {
    const f = await seed()
    assert.equal((await scan(f, 8)).success, true)
    assert.equal((await saveStockCountCounts({ countId: f.countId, counts: [{ lineId: f.second.id, countedQty: 10, loadedQty: null }] })).success, true)
    assert.equal((await saveStockCountCounts({ countId: f.countId, counts: [{ lineId: f.first.id, countedQty: 8, loadedQty: null }] })).success, true)
    assert.deepEqual(await figures(f.countId), [8, 10])
    assert.equal((await saveStockCountCounts({ countId: f.countId, counts: [{ lineId: f.first.id, countedQty: 9, loadedQty: 8 }] })).success, true)
    assert.deepEqual(await figures(f.countId), [9, 10])
  })

  await t.test('authorise is refused when the count is not the one the page showed, even with nothing changed on the page', async () => {
    const f = await seed()
    assert.equal((await reconcileStockCount({ countId: f.countId, counts: [{ lineId: f.second.id, countedQty: 10 }] })).success, true)
    const shown = await shownNow(f.countId)
    assert.equal((await scan(f, 8)).success, true)
    const res = await postStockCount({ countId: f.countId, shown })
    assert.equal(res.success, undefined, JSON.stringify(res))
    assert.equal(res.changedElsewhere, true)
    assert.match(res.message ?? '', new RegExp(`Nothing was posted.*${f.first.sku}`))
    assert.equal((await db.stockCount.findUniqueOrThrow({ where: { id: f.countId } })).status, 'IN_PROGRESS')
    assert.equal((await postStockCount({ countId: f.countId, shown: await shownNow(f.countId) })).success, true)
  })

  await t.test('authorise is refused when a counted line the page showed was removed; a removed line without a figure is not a conflict', async () => {
    const counted = await seed()
    assert.equal((await reconcileStockCount({ countId: counted.countId, counts: [{ lineId: counted.first.id, countedQty: 8 }, { lineId: counted.second.id, countedQty: 10 }] })).success, true)
    const shown = await shownNow(counted.countId)
    await db.stockCountLine.delete({ where: { id: counted.first.id } })
    const res = await postStockCount({ countId: counted.countId, shown })
    assert.equal(res.success, undefined, JSON.stringify(res))
    assert.equal(res.changedElsewhere, true)
    assert.match(res.message ?? '', /Nothing was posted.*1 counted line\(s\) removed from the count/)
    assert.equal((await db.stockCount.findUniqueOrThrow({ where: { id: counted.countId } })).status, 'IN_PROGRESS')

    const blank = await seed()
    assert.equal((await reconcileStockCount({ countId: blank.countId, counts: [{ lineId: blank.second.id, countedQty: 10 }] })).success, true)
    const shownBlank = await shownNow(blank.countId)
    await db.stockCountLine.delete({ where: { id: blank.first.id } })
    assert.equal((await postStockCount({ countId: blank.countId, shown: shownBlank })).success, true)
  })
})
