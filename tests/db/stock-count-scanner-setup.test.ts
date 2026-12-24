import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { loadEnv } from '../helpers/mobile-api-fixtures'

/**
 * The rolling-count size setting, and the request ids of scanner stock counts (one id names one kind of write).
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }) } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

test('scanner stock counts: setting and request ids', { skip }, async (t) => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { getStockCountRollingSize, saveStockCountRollingSize } = await import('@/app/actions/stock-counts')
  const { claimRequestId, isRequestIdUsedByAnotherKind } = await import('@/lib/domain/inventory/request-claim')
  const run = `SCS-${process.pid}-${randomUUID().slice(0, 8)}`
  const warehouse = await db.warehouse.create({ data: { code: run, name: run, type: 'STANDARD' } })
  const before = await db.setting.findUnique({ where: { key: 'stock_count_rolling_size' } })
  await db.setting.deleteMany({ where: { key: 'stock_count_rolling_size' } })
  t.after(async () => {
    await db.stockCount.deleteMany({ where: { warehouseId: warehouse.id } })
    await db.warehouse.delete({ where: { id: warehouse.id } })
    await db.setting.deleteMany({ where: { key: 'stock_count_rolling_size' } })
    if (before) await db.setting.create({ data: { key: before.key, value: before.value } })
  })

  await t.test('the size is 10 until set, 1 to 100, and a change is logged', async () => {
    assert.equal(await getStockCountRollingSize(), 10)
    for (const bad of [0, 101, 2.5, '', 'ten', null]) {
      const res = await saveStockCountRollingSize({ size: bad })
      assert.equal(res.success, undefined, `${String(bad)}`)
      assert.match(res.message ?? '', /whole number from 1 to 100/)
    }
    assert.equal(await getStockCountRollingSize(), 10)
    assert.equal((await saveStockCountRollingSize({ size: '25' })).success, true)
    assert.equal(await getStockCountRollingSize(), 25)
    const log = await db.activityLog.findFirst({ where: { action: 'rolling_size_set' }, orderBy: { createdAt: 'desc' } })
    assert.match(log?.description ?? '', /to 25$/)
  })

  await t.test('a request id that started a count or saved a line cannot name another kind of write', async () => {
    const startId = randomUUID()
    const saveId = randomUUID()
    const count = await db.stockCount.create({ data: { reference: run, warehouseId: warehouse.id, kind: 'CHOSEN', prepared: true, requestId: startId } })
    await db.stockCountLineSave.create({ data: { requestId: saveId, countId: count.id, productId: 'p', qty: 1, matches: true } })
    for (const kind of ['move', 'scrap', 'receipt'] as const) {
      assert.equal(await isRequestIdUsedByAnotherKind(db, startId, kind), true, `start id as ${kind}`)
      assert.equal(await isRequestIdUsedByAnotherKind(db, saveId, kind), true, `save id as ${kind}`)
    }
    assert.equal(await isRequestIdUsedByAnotherKind(db, startId, 'count'), false)
    assert.equal(await isRequestIdUsedByAnotherKind(db, saveId, 'count_line'), false)
    assert.equal(await isRequestIdUsedByAnotherKind(db, startId, 'count_line'), true)
    assert.equal(await isRequestIdUsedByAnotherKind(db, saveId, 'count'), true)
    await assert.rejects(db.$transaction((tx) => claimRequestId(tx, saveId, 'move')), { name: 'RequestIdClaimedError' })
    // A parcel line save's id is taken too.
    const parcelId = randomUUID()
    const parcel = await db.stockTransfer.create({ data: { reference: `${run}-P`, fromWarehouseId: warehouse.id, toWarehouseId: warehouse.id } })
    try {
      await db.parcelLineSave.create({ data: { requestId: parcelId, transferId: parcel.id, productId: 'p', qty: 1, expectedQty: 0 } })
      for (const kind of ['move', 'count_line', 'parcel'] as const) assert.equal(await isRequestIdUsedByAnotherKind(db, parcelId, kind), true, `parcel line id as ${kind}`)
      assert.equal(await isRequestIdUsedByAnotherKind(db, parcelId, 'parcel_line'), false)
    } finally {
      await db.stockTransfer.delete({ where: { id: parcel.id } })
    }
    // And the other way round: a booked move's id cannot start a count or save a line.
    const moveId = randomUUID()
    const transfer = await db.stockTransfer.create({ data: { reference: `${run}-T`, fromWarehouseId: warehouse.id, toWarehouseId: warehouse.id, requestKey: moveId } })
    try {
      assert.equal(await isRequestIdUsedByAnotherKind(db, moveId, 'count'), true)
      assert.equal(await isRequestIdUsedByAnotherKind(db, moveId, 'count_line'), true)
    } finally {
      await db.stockTransfer.delete({ where: { id: transfer.id } })
    }
  })
})
