import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { loadEnv } from './po-landed-fixtures'

/**
 * STOCK COUNTS FROM THE SCANNER UNDER CONCURRENCY (lib/mobile/stock-counts.ts). Real Postgres, the real locks; each race is
 * forced by holding the lock the writers meet on until both are waiting.
 *
 *   1. two ROLLING starts in one warehouse never pick the same product (mutation: drop the start lock -> they do)
 *   2. one request id twice at once: one count, one line save, the same answer
 *   3. a save that holds the count while an authorise arrives: the authorise sees the new figure
 *   4. a save that arrives while an authorise holds the count is refused
 *   5. a save that waits behind a sale compares with the stock after the sale
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireRole: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

test('scanner stock counts under concurrency', SKIP, async (t) => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { startCount, saveCountLine } = await import('@/lib/mobile/stock-counts')
  const { postStockCount } = await import('@/app/actions/stock-counts')
  const { REQUEST_ID_CLAIM_LOCK_NAMESPACE, STOCK_COUNT_START_LOCK_NAMESPACE } = await import('@/lib/db/advisory-locks')
  const run = `SCS-${process.pid}-${randomUUID().slice(0, 8)}`
  let seq = 0

  async function seed(products: number, onHand = 10) {
    const tag = `${run}-${++seq}`
    const warehouse = await db.warehouse.create({ data: { code: tag, name: tag, type: 'STANDARD' } })
    const ids: string[] = []
    for (let i = 0; i < products; i++) {
      const p = await db.product.create({ data: { sku: `${tag}-${i}`, name: `${tag}-${i}`, type: 'SIMPLE', countryOfOrigin: 'CN' } })
      await db.stockLevel.create({ data: { productId: p.id, warehouseId: warehouse.id, quantity: onHand } })
      await db.costLayer.create({ data: { productId: p.id, warehouseId: warehouse.id, receivedQty: onHand, remainingQty: onHand, unitCostBase: 2, receivedAt: new Date(Date.now() - 60_000) } })
      ids.push(p.id)
    }
    return { warehouseId: warehouse.id, ids }
  }

  /** Holds whatever `take` locks until release(). */
  async function hold(take: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>, onRelease?: typeof take) {
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    let locked: () => void = () => {}
    const taken = new Promise<void>((resolve) => { locked = resolve })
    const done = db.$transaction(async (tx) => {
      await take(tx)
      locked()
      await held
      await onRelease?.(tx)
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
  const stockLock = (warehouseId: string, productId: string) => (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) =>
    tx.$queryRaw`SELECT id FROM stock_levels WHERE "productId" = ${productId} AND "warehouseId" = ${warehouseId} FOR UPDATE`
  const userId = 'test-user'

  await t.test('1. two rolling starts at once never pick the same product', async () => {
    await db.setting.upsert({ where: { key: 'stock_count_rolling_size' }, create: { key: 'stock_count_rolling_size', value: '3' }, update: { value: '3' } })
    const f = await seed(6)
    // Holding every stock row keeps the first start inside its transaction until the second has arrived.
    const release = await hold((tx) => tx.$queryRaw`SELECT id FROM stock_levels WHERE "warehouseId" = ${f.warehouseId} FOR UPDATE`)
    const starts = [1, 2].map(() => startCount({ requestId: randomUUID(), warehouseId: f.warehouseId, kind: 'ROLLING' }))
    await waiting(2)
    await release()
    const [a, b] = await Promise.all(starts)
    const lines = await db.stockCountLine.findMany({ where: { countId: { in: [a!.id, b!.id] } }, select: { productId: true } })
    assert.equal(lines.length, 6)
    assert.equal(new Set(lines.map((l) => l.productId)).size, 6, 'no product on both counts')
    await db.setting.deleteMany({ where: { key: 'stock_count_rolling_size' } })
  })

  await t.test('2. one request id twice at once: one count and one line save, both copies answered alike', async () => {
    const f = await seed(1)
    const claim = (id: string) => (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) =>
      tx.$executeRaw`SELECT pg_advisory_xact_lock(${REQUEST_ID_CLAIM_LOCK_NAMESPACE}::int4, hashtext(${id})::int4)`
    const startId = randomUUID()
    const releaseStart = await hold(claim(startId))
    const starts = [1, 2].map(() => startCount({ requestId: startId, warehouseId: f.warehouseId, kind: 'WHOLE' }))
    await waiting(2)
    await releaseStart()
    const [a, b] = await Promise.all(starts)
    assert.deepEqual(a, b)
    assert.equal(await db.stockCount.count({ where: { warehouseId: f.warehouseId } }), 1)

    const requestId = randomUUID()
    const releaseSave = await hold(claim(requestId))
    const saves = [1, 2].map(() => saveCountLine({ requestId, countId: a!.id, productId: f.ids[0]!, qty: 10 }, userId))
    await waiting(2)
    await releaseSave()
    const [x, y] = await Promise.all(saves)
    assert.deepEqual(x, y)
    assert.equal(x!.matches, true)
    assert.equal(await db.stockCountLineSave.count({ where: { countId: a!.id } }), 1)
  })

  await t.test('3. an authorise that waits behind a save sees the new figure', async () => {
    const f = await seed(1)
    const count = await startCount({ requestId: randomUUID(), warehouseId: f.warehouseId, kind: 'WHOLE' })
    await saveCountLine({ requestId: randomUUID(), countId: count.id, productId: f.ids[0]!, qty: 10 }, userId)
    const release = await hold(stockLock(f.warehouseId, f.ids[0]!))
    const save = saveCountLine({ requestId: randomUUID(), countId: count.id, productId: f.ids[0]!, qty: 8 }, userId)
    await waiting(1) // the save holds the count row and waits for the stock row
    const post = postStockCount({ countId: count.id })
    await waiting(2)
    await release()
    assert.equal((await save).matches, false)
    assert.equal((await post).success, true)
    assert.equal(Number((await db.stockLevel.findFirstOrThrow({ where: { productId: f.ids[0]! } })).quantity), 8, 'the newer figure was booked')
  })

  await t.test('4. a save that waits behind an authorise is refused and changes nothing', async () => {
    const f = await seed(1)
    const count = await startCount({ requestId: randomUUID(), warehouseId: f.warehouseId, kind: 'WHOLE' })
    await saveCountLine({ requestId: randomUUID(), countId: count.id, productId: f.ids[0]!, qty: 8 }, userId)
    const release = await hold(stockLock(f.warehouseId, f.ids[0]!))
    const post = postStockCount({ countId: count.id })
    await waiting(1) // the authorise holds the count row and waits for the stock row
    const save = saveCountLine({ requestId: randomUUID(), countId: count.id, productId: f.ids[0]!, qty: 3 }, userId)
    const refused = assert.rejects(save, (e: { status?: number; code?: string }) => e.status === 422 && e.code === 'refused')
    await waiting(2)
    await release()
    assert.equal((await post).success, true)
    await refused
    assert.equal(Number((await db.stockCountLine.findFirstOrThrow({ where: { countId: count.id } })).countedQty), 8)
    assert.equal(Number((await db.stockLevel.findFirstOrThrow({ where: { productId: f.ids[0]! } })).quantity), 8)
  })

  await t.test('5. a save that waits behind a sale compares with the stock after the sale', async () => {
    const f = await seed(1)
    const count = await startCount({ requestId: randomUUID(), warehouseId: f.warehouseId, kind: 'WHOLE' })
    const release = await hold(stockLock(f.warehouseId, f.ids[0]!), (tx) =>
      tx.stockLevel.update({ where: { productId_warehouseId: { productId: f.ids[0]!, warehouseId: f.warehouseId } }, data: { quantity: { decrement: 3 } } }))
    const save = saveCountLine({ requestId: randomUUID(), countId: count.id, productId: f.ids[0]!, qty: 7 }, userId)
    await waiting(1)
    await release()
    assert.equal((await save).matches, true)
    assert.equal(Number((await db.stockCountLine.findFirstOrThrow({ where: { countId: count.id } })).reconciledQty), 7)
  })
})
