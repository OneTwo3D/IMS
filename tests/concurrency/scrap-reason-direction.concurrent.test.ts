import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * A write-off reason switched to "Adds stock" while a write-off is under way. The direction is judged again inside the
 * booking transaction, with the reason row held until commit, for the Goods in action and for the scanner route.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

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
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

test('write-off against a reason whose direction is changing', SKIP, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, signIn, mkWarehouse, mkProduct, qtyAt } = fx
  const { scrapStock } = await import('@/app/actions/goods-in')
  const moves = await import('../../app/api/mobile/v1/moves/route.ts')
  const { ADDS_ONLY_SCRAP_REFUSAL } = await import('@/lib/domain/inventory/adjustment-reason-direction')

  const warehouseIds: string[] = []
  const productIds: string[] = []
  const reasonIds: string[] = []
  t.after(async () => {
    const movements = await db.stockMovement.findMany({ where: { productId: { in: productIds } }, select: { id: true } })
    await db.cogsEntry.deleteMany({ where: { movementId: { in: movements.map((m) => m.id) } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: [...productIds, ...movements.map((m) => m.id)] } } })
    await db.stockMovement.deleteMany({ where: { productId: { in: productIds } } })
    await db.costLayer.deleteMany({ where: { productId: { in: productIds } } })
    await db.stockLevel.deleteMany({ where: { productId: { in: productIds } } })
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.warehouse.deleteMany({ where: { id: { in: warehouseIds } } })
    await db.adjustmentReason.deleteMany({ where: { id: { in: reasonIds } } })
    await fx.restore()
  })

  const fixture = async (suffix: string) => {
    const warehouse = await mkWarehouse(suffix)
    warehouseIds.push(warehouse.id)
    const product = await mkProduct(suffix, { warehouseId: warehouse.id, qty: 10 })
    productIds.push(product.id)
    const reason = await db.adjustmentReason.create({ data: { name: `${run}-${suffix}` } })
    reasonIds.push(reason.id)
    return { warehouseId: warehouse.id, productId: product.id, reasonId: reason.id }
  }
  const bookings = (productId: string) => db.stockMovement.count({ where: { productId } })
  const gate = () => {
    let open!: () => void
    const opened = new Promise<void>((resolve) => { open = resolve })
    return { open, opened }
  }
  /** Resolves once a backend of this database is waiting for a lock in a statement that names `table`. */
  const waitingOn = async (table: string) => {
    for (let attempt = 0; attempt < 400; attempt++) {
      const rows = await db.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE ${`%${table}%`}`
      if (rows[0].n > 0) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.fail(`nothing waited for a lock on ${table}`)
  }

  type Input = { productId: string; warehouseId: string; reasonId: string }
  const writers: Array<[string, (input: Input) => Promise<void>]> = [
    ['the Goods in action', async (input) => {
      const result = await scrapStock({ requestKey: randomUUID(), qty: 2, ...input })
      assert.deepEqual(result, { ok: false, code: 'refused', message: ADDS_ONLY_SCRAP_REFUSAL })
    }],
    ['the scanner route', async (input) => {
      const device = await mkDevice()
      await signIn(device.deviceId, device.user.id)
      const res = await call(moves.POST, device.token, {
        body: { requestId: randomUUID(), scrap: true, productId: input.productId, qty: 2, fromWarehouseId: input.warehouseId, reasonId: input.reasonId },
      })
      assert.equal(res.status, 422)
      assert.deepEqual(res.body.error, { code: 'refused', message: ADDS_ONLY_SCRAP_REFUSAL })
    }],
  ]

  for (const [name, writeOff] of writers) {
    await t.test(`${name}: a change not yet committed at the early check refuses and books nothing`, async () => {
      const input = await fixture(randomUUID().slice(0, 8))
      const changed = gate()
      const commit = gate()
      const change = db.$transaction(async (tx) => {
        await tx.adjustmentReason.update({ where: { id: input.reasonId }, data: { direction: 'ADDS' } })
        changed.open()
        await commit.opened
      }, { timeout: 30_000 })
      await changed.opened
      // The early check still reads the old direction; the booking then waits for the settings change.
      const attempt = writeOff(input)
      try {
        await waitingOn('adjustment_reasons')
      } finally {
        commit.open()
        await change
      }
      await attempt
      assert.equal(await bookings(input.productId), 0)
      assert.equal(await qtyAt(input.productId, input.warehouseId), 10)
    })
  }

  await t.test('a change arriving while a write-off holds the reason waits for the booking to commit', async () => {
    const input = await fixture('held')
    const held = gate()
    const release = gate()
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM stock_levels WHERE "productId" = ${input.productId} FOR UPDATE`
      held.open()
      await release.opened
    }, { timeout: 30_000 })
    await held.opened
    const order: string[] = []
    const scrap = scrapStock({ requestKey: randomUUID(), qty: 2, ...input }).then((result) => { order.push('write-off'); return result })
    let change: Promise<unknown> | undefined
    try {
      await waitingOn('stock_levels')
      change = db.adjustmentReason.update({ where: { id: input.reasonId }, data: { direction: 'ADDS' } }).then(() => order.push('change'))
      await waitingOn('adjustment_reasons')
    } finally {
      release.open()
      await holder
    }
    assert.deepEqual(await scrap, { ok: true })
    await change
    assert.equal(await bookings(input.productId), 1)
    assert.equal(await qtyAt(input.productId, input.warehouseId), 8)
  })
})
