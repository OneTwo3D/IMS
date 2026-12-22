import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * GOODS-IN SETTING AND SERVER ACTIONS against a real database (app/actions/goods-in.ts).
 *
 *   1. getGoodsInContents lists positive stock in the goods-in warehouse by SKU; nothing when the setting is empty
 *   2. every action asks for its permission first
 *   3. scrapStock removes stock once for a repeated requestKey, and needs a reason
 *   4. saveGoodsInWarehouse refuses an unsuitable warehouse, naming the setting to change
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/goods-in-actions.test.ts would have been skipped')
}

const auth = { asked: [] as string[], denyAll: false }
const session = { user: { id: 'gi-op-1', role: 'ADMIN' } }
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async (permission: string) => {
      auth.asked.push(permission)
      if (auth.denyAll) throw new Error('Forbidden')
      return session
    },
    requireInternalUser: async () => session,
    requireFreshPermission: async () => session,
    freshAuthFailureResult: () => null,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined } })
mock.module('@/lib/activity-log', {
  namedExports: { logActivity: async () => undefined, logActivityPersisted: async () => true, logActivityInTransaction: async () => undefined },
})

async function setup() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const actions = await import('@/app/actions/goods-in')
  const { GOODS_IN_WAREHOUSE_KEY } = await import('@/lib/domain/inventory/goods-in-warehouse')
  return { db, GOODS_IN_WAREHOUSE_KEY, ...actions }
}

test('goods-in actions', { skip }, async (t) => {
  const { db, GOODS_IN_WAREHOUSE_KEY, getGoodsInContents, moveStock, scrapStock, saveGoodsInWarehouse } = await setup()
  const RUN = `GI-${process.pid}-${randomUUID().slice(0, 8)}`
  const warehouseIds: string[] = []
  const productIds: string[] = []
  const reasonIds: string[] = []
  const connectionIds: string[] = []
  const previousSetting = await db.setting.findUnique({ where: { key: GOODS_IN_WAREHOUSE_KEY } })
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
    await db.adjustmentReason.deleteMany({ where: { id: { in: reasonIds } } })
    await db.setting.deleteMany({ where: { key: GOODS_IN_WAREHOUSE_KEY } })
    if (previousSetting) await db.setting.create({ data: { key: previousSetting.key, value: previousSetting.value } })
  })

  const mkWarehouse = async (suffix: string, data: { availableForSale?: boolean; availableForPurchaseOrders?: boolean; syncToStore?: boolean; active?: boolean } = {}) => {
    const w = await db.warehouse.create({
      data: { code: `${RUN}-${suffix}`, name: `${RUN}-${suffix}`, type: 'STANDARD', availableForSale: false, availableForPurchaseOrders: true, ...data },
      select: { id: true, code: true, name: true },
    })
    warehouseIds.push(w.id)
    return w
  }
  const mkProduct = async (suffix: string, warehouseId: string, qty: number) => {
    const p = await db.product.create({ data: { sku: `${RUN}-${suffix}`, name: `${RUN}-${suffix}`, type: 'SIMPLE', countryOfOrigin: 'CN' }, select: { id: true, sku: true } })
    productIds.push(p.id)
    if (qty !== 0) {
      await db.stockLevel.create({ data: { productId: p.id, warehouseId, quantity: qty } })
      if (qty > 0) await db.costLayer.create({ data: { productId: p.id, warehouseId, receivedQty: qty, remainingQty: qty, unitCostBase: 2, receivedAt: new Date(Date.now() - 60_000) } })
    }
    return p
  }
  const level = async (productId: string, warehouseId: string) =>
    Number((await db.stockLevel.findUnique({ where: { productId_warehouseId: { productId, warehouseId } }, select: { quantity: true } }))?.quantity ?? 0)

  await t.test('returns no warehouse and no items when the setting is empty', async () => {
    await db.setting.deleteMany({ where: { key: GOODS_IN_WAREHOUSE_KEY } })
    assert.deepEqual(await getGoodsInContents(), { warehouse: null, items: [], problem: null })
  })

  await t.test('lists only positive stock in the goods-in warehouse, sorted by SKU', async () => {
    const gi = await mkWarehouse('gi-list')
    const other = await mkWarehouse('other-list')
    const b = await mkProduct('b', gi.id, 2)
    const a = await mkProduct('a', gi.id, 1)
    await mkProduct('zero', gi.id, 0)
    await db.stockLevel.create({ data: { productId: (await mkProduct('none', gi.id, 0)).id, warehouseId: gi.id, quantity: 0 } })
    await mkProduct('elsewhere', other.id, 7)
    assert.deepEqual(await saveGoodsInWarehouse(gi.id), { ok: true })
    const contents = await getGoodsInContents()
    assert.equal(contents.warehouse?.id, gi.id)
    assert.deepEqual(contents.items.map((i) => i.productId), [a.id, b.id])
    assert.equal(contents.items[0].qty, '1')
    assert.equal(contents.items[1].available, '2')
  })

  await t.test('each action asks for its permission', async () => {
    const gi = await mkWarehouse('gi-perm')
    const other = await mkWarehouse('other-perm')
    const p = await mkProduct('perm', gi.id, 1)
    const asked = async (fn: () => Promise<unknown>) => {
      auth.asked = []
      await fn()
      return auth.asked[0]
    }
    assert.equal(await asked(() => getGoodsInContents()), 'stock_control')
    assert.equal(await asked(() => moveStock({ requestKey: randomUUID(), fromWarehouseId: gi.id, toWarehouseId: other.id, lines: [{ productId: p.id, qty: 1 }] })), 'stock_control.transfer')
    assert.equal(await asked(() => scrapStock({ requestKey: randomUUID(), productId: p.id, warehouseId: gi.id, qty: 1, reasonId: '' })), 'stock_control.adjust')
    assert.equal(await asked(() => saveGoodsInWarehouse(null)), 'settings.company')
    const before = await level(p.id, gi.id)
    auth.denyAll = true
    try {
      await assert.rejects(() => moveStock({ requestKey: randomUUID(), fromWarehouseId: gi.id, toWarehouseId: other.id, lines: [{ productId: p.id, qty: 1 }] }))
      assert.equal(await level(p.id, gi.id), before)
    } finally {
      auth.denyAll = false
    }
  })

  await t.test('moveStock moves out of goods-in', async () => {
    const gi = await mkWarehouse('gi-move')
    const res = await mkWarehouse('res-move')
    const p = await mkProduct('move', gi.id, 3)
    const result = await moveStock({ requestKey: randomUUID(), fromWarehouseId: gi.id, toWarehouseId: res.id, lines: [{ productId: p.id, qty: 1 }] })
    assert.equal(result.ok, true)
    assert.equal(await level(p.id, gi.id), 2)
    assert.equal(await level(p.id, res.id), 1)
  })

  await t.test('scrapStock requires a reason', async () => {
    const gi = await mkWarehouse('gi-noreason')
    const p = await mkProduct('noreason', gi.id, 2)
    const result = await scrapStock({ requestKey: randomUUID(), productId: p.id, warehouseId: gi.id, qty: 1, reasonId: '' })
    assert.deepEqual(result, { ok: false, code: 'refused', message: 'Choose a reason.' })
    assert.equal(await level(p.id, gi.id), 2)
  })

  await t.test('scrapStock removes the stock once for a repeated requestKey', async () => {
    const gi = await mkWarehouse('gi-scrap')
    const p = await mkProduct('scrap', gi.id, 5)
    const reason = await db.adjustmentReason.create({ data: { name: `${RUN}-damaged`, active: true }, select: { id: true } })
    reasonIds.push(reason.id)
    const input = { requestKey: randomUUID(), productId: p.id, warehouseId: gi.id, qty: 2, reasonId: reason.id }
    assert.deepEqual(await scrapStock(input), { ok: true })
    assert.deepEqual(await scrapStock(input), { ok: true, replayed: true })
    assert.equal(await level(p.id, gi.id), 3)
  })

  await t.test('an adds-only reason is neither offered nor accepted for scrap, and a booked request still replays', async () => {
    const { getScrapReasons } = await import('@/app/actions/goods-in')
    const gi = await mkWarehouse('dir')
    const p = await mkProduct('dir', gi.id, 5)
    const mk = async (suffix: string, direction?: 'REDUCES' | 'ADDS') => {
      const r = await db.adjustmentReason.create({ data: { name: `${RUN}-${suffix}`, ...(direction ? { direction } : {}) }, select: { id: true } })
      reasonIds.push(r.id)
      return r.id
    }
    const [reduces, adds, both] = [await mk('dir-reduces', 'REDUCES'), await mk('dir-adds', 'ADDS'), await mk('dir-both')]
    const offered = (await getScrapReasons()).map((r) => r.id)
    assert.deepEqual([reduces, adds, both].map((id) => offered.includes(id)), [true, false, true])

    const input = { requestKey: randomUUID(), productId: p.id, warehouseId: gi.id, qty: 1, reasonId: adds }
    assert.deepEqual(await scrapStock(input), { ok: false, code: 'refused', message: 'That adjustment reason only adds stock. Choose a reason that reduces stock.' })
    assert.equal(await level(p.id, gi.id), 5)

    const booked = { ...input, requestKey: randomUUID(), reasonId: reduces }
    assert.deepEqual(await scrapStock(booked), { ok: true })
    await db.adjustmentReason.update({ where: { id: reduces }, data: { direction: 'ADDS' } })
    assert.deepEqual(await scrapStock(booked), { ok: true, replayed: true })
    assert.equal(await level(p.id, gi.id), 4)
  })

  await t.test('the reason settings actions store the stock effect and refuse an unknown one', async () => {
    const { createAdjustmentReason, updateAdjustmentReason, getAdjustmentReasons } = await import('@/app/actions/settings')
    const base = { name: `${RUN}-settings`, accountCode: '', sortOrder: 0, active: true }
    for (const direction of [undefined, 'SIDEWAYS']) {
      const refused = await createAdjustmentReason({ ...base, direction } as never)
      assert.ok(refused.errors?.direction, String(direction))
    }
    assert.equal(await db.adjustmentReason.count({ where: { name: base.name } }), 0)
    const created = await createAdjustmentReason({ ...base, direction: 'ADDS' })
    assert.equal(created.item?.direction, 'ADDS', created.message)
    reasonIds.push(created.item!.id)
    assert.ok((await updateAdjustmentReason(created.item!.id, { ...base, direction: 'NOPE' } as never)).errors?.direction)
    assert.equal((await updateAdjustmentReason(created.item!.id, { ...base, direction: 'REDUCES' })).item?.direction, 'REDUCES')
    assert.equal((await getAdjustmentReasons()).find((r) => r.id === created.item!.id)?.direction, 'REDUCES')
  })

  await t.test('saveGoodsInWarehouse refuses an unsuitable warehouse', async () => {
    const inactive = await mkWarehouse('inactive', { active: false })
    const sellable = await mkWarehouse('sellable', { availableForSale: true })
    const synced = await mkWarehouse('synced', { syncToStore: true })
    const noPo = await mkWarehouse('nopo', { availableForPurchaseOrders: false })
    const bound = await mkWarehouse('bound')
    const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `${RUN}-conn` } })
    connectionIds.push(connection.id)
    await db.externalWmsBinding.create({ data: { connectionId: connection.id, warehouseId: bound.id, connector: 'mintsoft', externalWarehouseId: `${RUN}-ext` } })
    const good = await mkWarehouse('good')
    assert.deepEqual(await saveGoodsInWarehouse(good.id), { ok: true })
    const cases: Array<[{ id: string }, RegExp]> = [
      [inactive, /inactive/],
      [sellable, /Available for sale/],
      [synced, /Sync to store/],
      [noPo, /Available for purchase orders/],
      [bound, /run by the 3PL/],
    ]
    for (const [warehouse, pattern] of cases) {
      const result = await saveGoodsInWarehouse(warehouse.id)
      assert.equal(result.ok, false)
      assert.match(result.message ?? '', pattern)
    }
    assert.equal((await db.setting.findUnique({ where: { key: GOODS_IN_WAREHOUSE_KEY } }))?.value, good.id)
  })

  await t.test('a goods-in warehouse that later becomes unsuitable is reported, and the edit that does it is refused', async () => {
    const { updateWarehouse } = await import('@/app/actions/settings')
    const gi = await mkWarehouse('later')
    assert.deepEqual(await saveGoodsInWarehouse(gi.id), { ok: true })
    const full = await db.warehouse.findUniqueOrThrow({ where: { id: gi.id } })
    const input = {
      code: 'GIL', name: full.name, type: 'STANDARD' as const, country: 'GB', availableForSale: false,
      availableForPurchaseOrders: true, syncToStore: false, isDefault: false, defaultReturnWarehouse: false, active: true,
    }
    for (const change of [{ availableForSale: true }, { syncToStore: true }, { active: false }, { availableForPurchaseOrders: false }]) {
      const result = await updateWarehouse(gi.id, { ...input, ...change } as never)
      assert.equal(result.success, false)
      assert.match(result.error ?? '', /goods-in warehouse[\s\S]*Choose another goods-in warehouse first/)
    }
    // Changed behind the action's back (a direct write), the read reports it instead of using it.
    await db.warehouse.update({ where: { id: gi.id }, data: { syncToStore: true } })
    const contents = await getGoodsInContents()
    assert.equal(contents.warehouse, null)
    assert.match(contents.problem ?? '', /no longer suitable[\s\S]*Sync to store/)
    await db.warehouse.update({ where: { id: gi.id }, data: { syncToStore: false } })
    assert.equal((await getGoodsInContents()).warehouse?.id, gi.id)
  })

  await t.test('re-activating a 3PL binding whose stored returns warehouse is goods-in is refused', async () => {
    const { saveMintsoftBinding } = await import('@/app/actions/mintsoft-sync')
    const gi = await mkWarehouse('ret')
    const main = await mkWarehouse('main')
    assert.deepEqual(await saveGoodsInWarehouse(gi.id), { ok: true })
    const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `${RUN}-conn2` } })
    connectionIds.push(connection.id)
    const binding = await db.externalWmsBinding.create({
      data: { connectionId: connection.id, warehouseId: main.id, connector: 'mintsoft', externalWarehouseId: `${RUN}-ext2`, returnsWarehouseId: gi.id, active: false },
    })
    // returnsWarehouseId omitted: the stored one comes back with the binding.
    const result = await saveMintsoftBinding({ id: binding.id, warehouseId: main.id, externalWarehouseId: `${RUN}-ext2`, active: true })
    assert.equal(result.success, false)
    assert.match(result.error ?? '', /is the goods-in warehouse/)
    assert.equal((await db.externalWmsBinding.findUniqueOrThrow({ where: { id: binding.id } })).active, false)
  })

  await t.test('a scrap request key books once: a repeat replays, changed content is a conflict', async () => {
    const gi = await mkWarehouse('once')
    const p = await mkProduct('once', gi.id, 10)
    const reason = await db.adjustmentReason.create({ data: { name: `${RUN}-once`, active: true }, select: { id: true } })
    reasonIds.push(reason.id)
    const input = { requestKey: randomUUID(), productId: p.id, warehouseId: gi.id, qty: 2, reasonId: reason.id, note: 'broken' }
    const [first, second] = await Promise.all([scrapStock(input), scrapStock(input)])
    // One of the two books; the other is told it is a replay.
    assert.deepEqual([first, second].sort((a, b) => Number('replayed' in a) - Number('replayed' in b)), [{ ok: true }, { ok: true, replayed: true }])
    assert.deepEqual(await scrapStock(input), { ok: true, replayed: true })
    for (const changed of [{ qty: 3 }, { note: 'other' }, { qty: 100 }]) {
      const result = await scrapStock({ ...input, ...changed })
      assert.equal(result.ok, false)
      if (!result.ok) assert.match(result.message, /Conflict: this request was already booked as 2 × /)
    }
    assert.equal(await level(p.id, gi.id), 8)
    assert.equal(await db.stockMovement.count({ where: { productId: p.id } }), 1)
  })
})
