import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import { backendPid, waitUntilParkedBehind } from '../helpers/lock-wait-observer'

/**
 * A SCANNER WRITE-OFF OR STOCK CHANGE judges its warehouse and reason again inside the booking transaction, against a real database.
 *
 *   1. a warehouse deactivated or bound to an external WMS, or a reason switched off, between the pre-check and the booking is refused
 *      (and a write-off from such a warehouse is refused outright, while an ordinary adjustment there still books)
 *   2. the booking holds those rows until it commits: the settings saves wait for it
 *   3. a booked request still replays after all of that
 *
 * The races are placed with locks another transaction holds, and observed in pg_stat_activity: nothing here sleeps for an order.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/scanner-booking-recheck.test.ts would have been skipped')
}

const session = { user: { id: 'sbr-op-1', role: 'ADMIN' } }
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => session,
    requireInternalUser: async () => session,
    requireFreshPermission: async () => session,
    freshAuthFailureResult: () => null,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined } })
mock.module('@/lib/activity-log', {
  namedExports: {
    logActivity: async () => undefined,
    logActivityPersisted: async () => true,
    logActivityInTransaction: async () => undefined,
    redactActivityLogText: (text: string) => text,
    sanitizeActivityLogMetadata: (value: unknown) => value,
  },
})

const WAREHOUSE_REFUSAL = 'The stock of this warehouse cannot be changed with a scanner: it is not active, or an external warehouse system runs it.'
const SCRAP_REFUSAL = 'This stock cannot be scrapped here: the warehouse is not active, or an external warehouse system runs it. Use a stock adjustment instead.'
const INACTIVE_REFUSAL = 'Choose an active adjustment reason.'

test('scanner bookings judge warehouse and reason inside the transaction', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { changeStockLevel, scrapStock } = await import('@/app/actions/goods-in')
  const { updateWarehouse, updateAdjustmentReason } = await import('@/app/actions/settings')
  const { saveMintsoftBinding } = await import('@/app/actions/mintsoft-sync')
  const { adjustStock } = await import('@/app/actions/stock')
  const { REQUEST_ID_CLAIM_LOCK_NAMESPACE } = await import('@/lib/db/advisory-locks')

  const RUN = `SBR-${process.pid}-${randomUUID().slice(0, 8)}`
  const warehouseIds: string[] = []
  const productIds: string[] = []
  const reasonIds: string[] = []
  t.after(async () => {
    const movements = await db.stockMovement.findMany({ where: { productId: { in: productIds } }, select: { id: true } })
    await db.cogsEntry.deleteMany({ where: { movementId: { in: movements.map((m) => m.id) } } })
    await db.stockMovement.deleteMany({ where: { productId: { in: productIds } } })
    await db.costLayer.deleteMany({ where: { productId: { in: productIds } } })
    await db.stockLevel.deleteMany({ where: { warehouseId: { in: warehouseIds } } })
    await db.externalWmsBinding.deleteMany({ where: { warehouseId: { in: warehouseIds } } })
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.warehouse.deleteMany({ where: { id: { in: warehouseIds } } })
    await db.adjustmentReason.deleteMany({ where: { id: { in: reasonIds } } })
  })

  /** A warehouse holding 10 of a new product, and a reason that goes both ways. */
  const fixture = async (suffix: string) => {
    const code = `${RUN}-${suffix}`
    // A warehouse code is at most 20 characters when the settings action saves it.
    const warehouseCode = `SBR-${randomUUID().slice(0, 12)}`
    const warehouse = await db.warehouse.create({ data: { code: warehouseCode, name: code, type: 'STANDARD', availableForSale: false }, select: { id: true } })
    warehouseIds.push(warehouse.id)
    const product = await db.product.create({ data: { sku: code, name: code, type: 'SIMPLE', countryOfOrigin: 'CN' }, select: { id: true } })
    productIds.push(product.id)
    await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: 10 } })
    await db.costLayer.create({ data: { productId: product.id, warehouseId: warehouse.id, receivedQty: 10, remainingQty: 10, unitCostBase: 2, receivedAt: new Date(Date.now() - 60_000) } })
    const reason = await db.adjustmentReason.create({ data: { name: code, active: true, direction: 'BOTH' }, select: { id: true } })
    reasonIds.push(reason.id)
    const change = (toQty: number) => ({ requestKey: randomUUID(), productId: product.id, warehouseId: warehouse.id, fromQty: 10, toQty, reasonId: reason.id })
    const scrap = () => ({ requestKey: randomUUID(), productId: product.id, warehouseId: warehouse.id, qty: 2, reasonId: reason.id })

    const deactivate = async () => {
      const result = await updateWarehouse(warehouse.id, { code: warehouseCode, name: code, type: 'STANDARD', country: 'GB', availableForSale: false, availableForPurchaseOrders: true, syncToStore: false, isDefault: false, defaultReturnWarehouse: false, active: false })
      assert.equal(result.success, true, result.error)
    }
    const bind = async () => {
      const result = await saveMintsoftBinding({ warehouseId: warehouse.id, externalWarehouseId: code })
      assert.equal(result.success, true, result.error)
    }
    const setReason = async (data: { active?: boolean; direction?: 'BOTH' | 'ADDS' | 'REDUCES' }) => {
      const result = await updateAdjustmentReason(reason.id, { name: code, accountCode: '', sortOrder: 0, active: true, direction: 'BOTH', ...data })
      assert.equal(result.success, true, result.message)
    }
    const stock = async () => ({
      onHand: Number((await db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: product.id, warehouseId: warehouse.id } } })).quantity),
      movements: await db.stockMovement.count({ where: { productId: product.id } }),
    })
    return { productId: product.id, warehouseId: warehouse.id, change, scrap, deactivate, bind, setReason, stock }
  }

  /** Run `take` in a transaction and keep it open until release(). */
  const hold = async (take: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>) => {
    let release!: () => void
    const released = new Promise<void>((resolve) => { release = resolve })
    let taken!: (pid: number) => void
    let failed!: (error: unknown) => void
    const pid = new Promise<number>((resolve, reject) => { taken = resolve; failed = reject })
    const done = db.$transaction(async (tx) => {
      await take(tx)
      taken(await backendPid(tx))
      await released
    }, { maxWait: 5000, timeout: 30000 })
    done.catch(failed)
    return { pid: await pid, release: async () => { release(); await done } }
  }

  /**
   * Start a booking and let `change` commit after the action's pre-check and before the booking judges anything: the first thing the
   * booking transaction does is claim the request id, and that claim is held here.
   */
  const between = async <T>(requestKey: string, book: () => Promise<T>, change: () => Promise<unknown>): Promise<T> => {
    const claim = await hold((tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(${REQUEST_ID_CLAIM_LOCK_NAMESPACE}::int4, hashtext(${requestKey})::int4)`)
    let booking: Promise<T>
    try {
      booking = book()
      await waitUntilParkedBehind(db, { holderPid: claim.pid, waitingOn: /pg_advisory_xact_lock/, describe: 'the booking at its request claim' })
      await change()
    } finally {
      await claim.release()
    }
    return booking
  }

  await t.test('a warehouse deactivated after the pre-check is refused', async () => {
    const f = await fixture('off')
    const input = f.change(8)
    const result = await between(input.requestKey, () => changeStockLevel(input), f.deactivate)
    assert.deepEqual(result, { ok: false, code: 'refused', message: WAREHOUSE_REFUSAL })
    assert.deepEqual(await f.stock(), { onHand: 10, movements: 0 })
  })

  await t.test('a warehouse bound to an external WMS after the pre-check is refused', async () => {
    const f = await fixture('bound')
    const input = f.change(8)
    const result = await between(input.requestKey, () => changeStockLevel(input), f.bind)
    assert.deepEqual(result, { ok: false, code: 'refused', message: WAREHOUSE_REFUSAL })
    assert.deepEqual(await f.stock(), { onHand: 10, movements: 0 })
  })

  await t.test('a write-off from an inactive, bound or returns warehouse is refused, before and after the pre-check', async () => {
    /** Bind another warehouse, with this one as its returns warehouse. */
    const bindAsReturns = async (returnsWarehouseId: string) => {
      const main = await fixture(`returns-main-${returnsWarehouseId}`)
      const result = await saveMintsoftBinding({ warehouseId: main.warehouseId, externalWarehouseId: `${RUN}-r-${main.warehouseId}`, returnsWarehouseId })
      assert.equal(result.success, true, result.error)
    }
    for (const kind of ['inactive', 'bound', 'returns'] as const) {
      for (const when of ['before', 'between'] as const) {
        const f = await fixture(`scrap-${kind}-${when}`)
        const change = () => kind === 'inactive' ? f.deactivate() : kind === 'bound' ? f.bind() : bindAsReturns(f.warehouseId)
        const input = f.scrap()
        if (when === 'before') await change()
        const result = when === 'before' ? await scrapStock(input) : await between(input.requestKey, () => scrapStock(input), change)
        assert.deepEqual(result, { ok: false, code: 'refused', message: SCRAP_REFUSAL }, `${kind} ${when}`)
        assert.deepEqual(await f.stock(), { onHand: 10, movements: 0 }, `${kind} ${when}`)
      }
    }
  })

  await t.test('an ordinary stock adjustment on a bound warehouse still books', async () => {
    const f = await fixture('ordinary')
    await f.bind()
    const form = new FormData()
    form.set('productId', f.productId)
    form.set('warehouseId', f.warehouseId)
    form.set('qty', '-2')
    assert.deepEqual(await adjustStock({}, form), { success: true })
    assert.deepEqual(await f.stock(), { onHand: 8, movements: 1 })
  })

  await t.test('a binding that is being saved as the booking reaches the warehouse is waited for, then seen', async () => {
    const f = await fixture('binding')
    const connection = await db.wmsConnection.findFirst({ where: { connector: 'mintsoft' }, select: { id: true } })
      ?? await db.wmsConnection.create({ data: { connector: 'mintsoft', label: RUN }, select: { id: true } })
    // As saveMintsoftBinding does: the warehouse lock, then the binding, not yet committed.
    const save = await hold(async (tx) => {
      await tx.$queryRaw`SELECT id FROM warehouses WHERE id = ${f.warehouseId} FOR NO KEY UPDATE`
      await tx.externalWmsBinding.create({ data: { connectionId: connection.id, connector: 'mintsoft', warehouseId: f.warehouseId, externalWarehouseId: `${RUN}-ext` } })
    })
    const booking = changeStockLevel(f.change(8))
    try {
      await waitUntilParkedBehind(db, { holderPid: save.pid, waitingOn: /warehouses[\s\S]*FOR SHARE/, describe: 'the booking at its warehouse lock' })
    } finally {
      await save.release()
    }
    assert.deepEqual(await booking, { ok: false, code: 'refused', message: WAREHOUSE_REFUSAL })
    assert.deepEqual(await f.stock(), { onHand: 10, movements: 0 })
  })

  await t.test('a reason switched off after the pre-check is refused, for a change either way and for a write-off', async () => {
    for (const toQty of [8, 12]) {
      const f = await fixture(`reason${toQty}`)
      const input = f.change(toQty)
      const result = await between(input.requestKey, () => changeStockLevel(input), () => f.setReason({ active: false }))
      assert.deepEqual(result, { ok: false, code: 'refused', message: INACTIVE_REFUSAL }, `to ${toQty}`)
      assert.deepEqual(await f.stock(), { onHand: 10, movements: 0 })
    }
    const f = await fixture('reason-scrap')
    const input = f.scrap()
    const result = await between(input.requestKey, () => scrapStock(input), () => f.setReason({ active: false }))
    assert.deepEqual(result, { ok: false, code: 'refused', message: INACTIVE_REFUSAL })
    assert.deepEqual(await f.stock(), { onHand: 10, movements: 0 })
  })

  await t.test('a reason turned reduces-only after the pre-check does not add stock', async () => {
    const f = await fixture('turned')
    const input = f.change(12)
    const result = await between(input.requestKey, () => changeStockLevel(input), () => f.setReason({ direction: 'REDUCES' }))
    assert.deepEqual(result, { ok: false, code: 'refused', message: 'That adjustment reason only reduces stock. Choose a reason that adds stock.' })
    assert.deepEqual(await f.stock(), { onHand: 10, movements: 0 })
  })

  await t.test('the settings saves wait for a booking that has passed its checks', async () => {
    for (const [suffix, writer, statement] of [
      ['wait-off', 'deactivate', /warehouses/],
      ['wait-bind', 'bind', /warehouses[\s\S]*FOR NO KEY UPDATE/],
      ['wait-reason', 'reason', /adjustment_reasons/],
    ] as const) {
      const f = await fixture(suffix)
      // The stock row is held, so the booking stops after its checks, holding what it checked.
      const stockRow = await hold((tx) => tx.$queryRaw`SELECT 1 FROM stock_levels WHERE "productId" = ${f.productId} AND "warehouseId" = ${f.warehouseId} FOR UPDATE`)
      const booking = changeStockLevel(f.change(8))
      let saved: Promise<void> | undefined
      try {
        const parked = await waitUntilParkedBehind(db, { holderPid: stockRow.pid, waitingOn: /stock_levels/, describe: `${suffix}: the booking at its stock row` })
        saved = writer === 'deactivate' ? f.deactivate() : writer === 'bind' ? f.bind() : f.setReason({ active: false })
        await waitUntilParkedBehind(db, { holderPid: parked.pid, waitingOn: statement, describe: `${suffix}: the save behind the booking` })
      } finally {
        await stockRow.release()
      }
      assert.deepEqual(await booking, { ok: true }, suffix)
      await saved
      assert.deepEqual(await f.stock(), { onHand: 8, movements: 1 }, suffix)
    }
  })

  await t.test('a booked request still replays after the warehouse and reason are switched off and bound', async () => {
    const f = await fixture('replay')
    const change = f.change(8)
    assert.deepEqual(await changeStockLevel(change), { ok: true })
    const scrap = f.scrap()
    assert.deepEqual(await scrapStock(scrap), { ok: true })
    await f.bind()
    await f.deactivate()
    await f.setReason({ active: false, direction: 'ADDS' })
    assert.deepEqual(await changeStockLevel(change), { ok: true, replayed: true })
    assert.deepEqual(await scrapStock(scrap), { ok: true, replayed: true })
    const changed = await scrapStock({ ...scrap, qty: 3 })
    assert.match(changed.ok ? '' : changed.message, /^Conflict: this request was already booked/)
    assert.deepEqual(await f.stock(), { onHand: 6, movements: 2 })
  })
})
