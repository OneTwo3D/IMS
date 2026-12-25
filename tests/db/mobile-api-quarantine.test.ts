/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * SCANNER API, QUARANTINE, against a real database: meta.quarantine, GET /quarantine, the holds, and what a hold limits.
 * GATED on RUN_DB_RETENTION_TESTS. The race of a hold against a move is tests/concurrency/quarantine-hold.concurrent.test.ts.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined } })

const keys = (value: object) => Object.keys(value).sort()

test('scanner API: quarantine', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct, qtyAt } = fx
  const meta = await import('../../app/api/mobile/v1/meta/route.ts')
  const list = await import('../../app/api/mobile/v1/quarantine/route.ts')
  const holds = await import('../../app/api/mobile/v1/quarantine/holds/route.ts')
  const hold = await import('../../app/api/mobile/v1/quarantine/holds/[id]/route.ts')
  const moves = await import('../../app/api/mobile/v1/moves/route.ts')
  const { moveStock, scrapStock } = await import('@/app/actions/goods-in')
  const { runAsMobilePrincipal } = await import('@/lib/mobile/principal')
  const { placeHold } = await import('@/lib/mobile/quarantine')

  const others = await db.warehouse.findMany({ where: { type: 'QUARANTINE', active: true }, select: { id: true } })
  await db.warehouse.updateMany({ where: { id: { in: others.map((w) => w.id) } }, data: { active: false } })
  t.after(async () => {
    const products = (await db.product.findMany({ where: { sku: { startsWith: run } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: products } }
    const movements = (await db.stockMovement.findMany({ where: byProduct, select: { id: true } })).map((m) => m.id)
    const transfers = (await db.stockTransfer.findMany({ where: { lines: { some: byProduct } }, select: { id: true } })).map((x) => x.id)
    await db.activityLog.deleteMany({ where: { entityId: { in: [...products, ...movements, ...transfers] } } })
    await db.shoppingSyncLog.deleteMany({ where: { entityId: { in: products } } })
    await db.cogsEntry.deleteMany({ where: { movementId: { in: movements } } })
    await db.costLayerSourceLine.deleteMany({ where: { costLayer: byProduct } })
    await db.costLayer.deleteMany({ where: byProduct })
    await db.stockMovement.deleteMany({ where: byProduct })
    await db.stockTransferLine.deleteMany({ where: { transferId: { in: transfers } } })
    await db.stockTransfer.deleteMany({ where: { id: { in: transfers } } })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { id: { in: products } } })
    await db.adjustmentReason.deleteMany({ where: { name: { startsWith: run } } })
    await db.externalWmsBinding.deleteMany({ where: { externalWarehouseId: { startsWith: run } } })
    await db.wmsConnection.deleteMany({ where: { label: { startsWith: run } } })
    await db.warehouse.deleteMany({ where: { code: { startsWith: run } } })
    await db.warehouse.updateMany({ where: { id: { in: others.map((w) => w.id) } }, data: { active: true } })
    await fx.restore()
  })

  const device = await mkDevice({ requirePin: false, suffix: 'Qua' })
  const finance = await mkDevice({ role: 'FINANCE', requirePin: false })
  const q = await mkWarehouse('qua', { type: 'QUARANTINE' })
  const shelf = await mkWarehouse('shelf')
  const reason = await db.adjustmentReason.create({ data: { name: `${run} damaged` } })
  const admin = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } } as never

  const quarantineOf = async () => (await call(meta.GET, device.token)).body.quarantine
  const getList = async () => (await call(list.GET, device.token)).body
  const itemOf = async (productId: string) => (await getList()).items.find((i: any) => i.productId === productId)
  const postHold = (body: Record<string, unknown>, token = device.token) => call(holds.POST, token, { body })
  const holdBody = (productId: string, qty: number, extra: Record<string, unknown> = {}) =>
    ({ requestId: randomUUID(), productId, qty, reason: 'waiting for part X', ...extra })
  const endHold = async (id: string, token = device.token) => {
    const res = await (hold.DELETE as any)(
      new Request('https://ims.example.test/x', { method: 'DELETE', headers: { 'x-api-version': '1', authorization: `Bearer ${token}` } }),
      { params: Promise.resolve({ id }) },
    )
    return res.status as number
  }
  const moveBody = (productId: string, qty: number) => ({ requestId: randomUUID(), productId, qty, fromWarehouseId: q.id, toWarehouseId: shelf.id })
  const scrapBody = (productId: string, qty: number) => ({ requestId: randomUUID(), scrap: true, productId, qty, fromWarehouseId: q.id, reasonId: reason.id })
  const post = (body: Record<string, unknown>) => call(moves.POST, device.token, { body })
  const movement = async (productId: string, direction: 'in' | 'out', qty: number, day: number) => {
    const layer = await db.costLayer.findFirstOrThrow({ where: { productId }, select: { id: true } })
    await db.stockMovement.create({
      data: {
        ...(direction === 'out' ? { cogsEntries: { create: { costLayerId: layer.id, qty, unitCostBase: 2, totalCostBase: qty * 2 } } } : {}),
        type: direction === 'in' ? 'TRANSFER_IN' : 'TRANSFER_OUT', productId, qty, createdAt: new Date(Date.UTC(2026, 0, day)),
        ...(direction === 'in' ? { toWarehouseId: q.id } : { fromWarehouseId: q.id }),
      },
    })
  }

  await t.test('meta: the one quarantine warehouse the IMS runs itself, else null', async () => {
    assert.deepEqual(await quarantineOf(), { id: q.id, code: q.code, name: q.name })
    const second = await mkWarehouse('qua2', { type: 'QUARANTINE' })
    assert.equal(await quarantineOf(), null)
    assert.deepEqual(await getList(), { warehouse: null, items: [] })
    const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `${run} wms` } })
    // Bound as the 3PL warehouse, then only as a binding's returns warehouse: neither is the IMS's own.
    const binding = await db.externalWmsBinding.create({ data: { connectionId: connection.id, connector: 'mintsoft', warehouseId: second.id, externalWarehouseId: run, active: true } })
    assert.equal((await quarantineOf()).id, q.id)
    const threePl = await mkWarehouse('3pl')
    await db.externalWmsBinding.update({ where: { id: binding.id }, data: { warehouseId: threePl.id, returnsWarehouseId: second.id } })
    assert.equal((await quarantineOf()).id, q.id)
    await db.externalWmsBinding.update({ where: { id: binding.id }, data: { returnsWarehouseId: q.id } })
    assert.equal((await quarantineOf()).id, second.id)
    await db.externalWmsBinding.delete({ where: { id: binding.id } })
    await db.warehouse.update({ where: { id: second.id }, data: { active: false } })
    assert.equal((await quarantineOf()).id, q.id)
  })

  await t.test('list: since the last rise from nothing, oldest first, unknown last; available', async () => {
    const again = await mkProduct('b-again', { warehouseId: q.id, qty: 5 })
    await movement(again.id, 'in', 5, 1)
    await movement(again.id, 'out', 5, 2)
    await movement(again.id, 'in', 3, 3)
    await movement(again.id, 'in', 2, 4)
    const older = await mkProduct('c-older', { warehouseId: q.id, qty: 4, reserved: 1 })
    await movement(older.id, 'in', 6, 2)
    await movement(older.id, 'out', 2, 5)
    const none = await mkProduct('a-nomovement', { warehouseId: q.id, qty: 1 })
    // Older movements purged: what is left never reaches nothing.
    const purged = await mkProduct('d-purged', { warehouseId: q.id, qty: 2 })
    await movement(purged.id, 'out', 1, 5)
    const empty = await mkProduct('e-empty', { warehouseId: q.id, qty: 0 })

    const body = await getList()
    assert.deepEqual(body.warehouse, { id: q.id, code: q.code, name: q.name })
    const mine = body.items.filter((i: any) => i.sku.startsWith(run))
    assert.deepEqual(mine.map((i: any) => [i.productId, i.since, i.qty, i.available]), [
      [older.id, '2026-01-02T00:00:00.000Z', '4', '3'],
      [again.id, '2026-01-03T00:00:00.000Z', '5', '5'],
      [none.id, null, '1', '1'],
      [purged.id, null, '2', '2'],
    ])
    assert.ok(!mine.some((i: any) => i.productId === empty.id))
    assert.deepEqual(keys(mine[0]), ['available', 'barcode', 'holds', 'imageUrl', 'name', 'productId', 'qty', 'since', 'sku'])
  })

  await t.test('holds: placed, replayed, refused beyond available, ended; permissions; activity', async () => {
    const p = await mkProduct('hold', { warehouseId: q.id, qty: 10, reserved: 2 })
    assert.equal((await postHold(holdBody(p.id, 1), finance.token)).status, 403)
    assert.equal((await call(list.GET, finance.token)).status, 403)
    for (const bad of [holdBody(p.id, 1, { reason: '   ' }), holdBody(p.id, 1, { reason: 'x'.repeat(201) }), holdBody(p.id, 0)]) {
      assert.equal((await postHold(bad)).status, 400)
    }
    assert.equal((await postHold(holdBody('nope', 1))).status, 404)
    const tooMany = await postHold(holdBody(p.id, 8.0001))
    assert.deepEqual([tooMany.status, tooMany.body.error.code], [422, 'refused'])

    const body = holdBody(p.id, 6)
    const res = await postHold(body)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.requestId, body.requestId)
    assert.deepEqual(keys(res.body.hold), ['at', 'by', 'id', 'qty', 'reason'])
    assert.deepEqual([res.body.hold.qty, res.body.hold.reason, res.body.hold.by], ['6', 'waiting for part X', 'Scanner Qua'])
    assert.deepEqual((await postHold(body)).body, res.body)
    for (const other of [{ qty: 5 }, { reason: 'else' }, { productId: 'nope' }]) {
      assert.equal((await postHold({ ...body, ...other })).status, 409)
    }
    assert.equal((await postHold(holdBody(p.id, 3))).status, 422) // 10 - 2 reserved - 6 held = 2
    assert.equal(await db.quarantineHold.count({ where: { productId: p.id } }), 1)
    const item = await itemOf(p.id)
    assert.deepEqual([item.qty, item.available, item.holds], ['10', '2', [res.body.hold]])

    // One requestId, one kind of write, both ways round.
    const moved = moveBody(p.id, 1)
    assert.equal((await post(moved)).status, 200)
    assert.equal((await postHold(holdBody(p.id, 1, { requestId: moved.requestId }))).status, 409)
    assert.equal((await post({ ...moveBody(p.id, 1), requestId: body.requestId })).status, 409)

    // Whoever placed it is gone: the same five fields, `by` still a string, in the list and on a replay.
    await db.quarantineHold.update({ where: { id: res.body.hold.id }, data: { createdById: `${run}-deleted` } })
    const orphan = { ...res.body.hold, by: '' }
    assert.deepEqual((await itemOf(p.id)).holds, [orphan])
    assert.deepEqual((await postHold(body)).body.hold, orphan)
    await db.quarantineHold.update({ where: { id: res.body.hold.id }, data: { createdById: device.user.id } })

    assert.equal(await endHold(res.body.hold.id, finance.token), 403)
    assert.equal(await endHold(res.body.hold.id), 204)
    assert.equal(await endHold(res.body.hold.id), 204)
    assert.equal(await endHold('nope'), 204)
    assert.equal((await itemOf(p.id)).holds.length, 0)
    const kept = await db.quarantineHold.findUniqueOrThrow({ where: { id: res.body.hold.id } })
    assert.ok(kept.endedAt)
    assert.equal(kept.endedById, device.user.id)
    // A replay of the hold still answers after it has ended.
    assert.deepEqual((await postHold(body)).body, res.body)
    const log = await db.activityLog.findMany({ where: { entityId: p.id, action: { startsWith: 'quarantine_hold_' } }, orderBy: { createdAt: 'asc' } })
    assert.deepEqual(log.map((l) => [l.action, l.userId]), [['quarantine_hold_placed', device.user.id], ['quarantine_hold_ended', device.user.id]])
    assert.ok(!JSON.stringify(log).includes('waiting for part X'))
  })

  await t.test('scanner moves and write-offs take only what is not on hold; a booked one still replays', async () => {
    const p = await mkProduct('limit', { warehouseId: q.id, qty: 10, reserved: 1 })
    const earlierMove = moveBody(p.id, 2)
    const earlierScrap = scrapBody(p.id, 1)
    assert.equal((await post(earlierMove)).status, 200)
    assert.equal((await post(earlierScrap)).status, 200)
    // 7 on hand, 1 reserved, 5 on hold: 1 is free.
    const placed = await postHold(holdBody(p.id, 5))
    assert.equal(placed.status, 200, JSON.stringify(placed.body))
    for (const body of [moveBody(p.id, 2), scrapBody(p.id, 2)]) {
      const res = await post(body)
      assert.deepEqual([res.status, res.body.error?.code], [422, 'refused'], JSON.stringify(res.body))
      assert.match(res.body.error.message, /on hold .* only 1 can be taken/)
    }
    assert.equal(await qtyAt(p.id, q.id), 7)
    assert.equal((await post(moveBody(p.id, 1))).status, 200)
    assert.equal((await post(scrapBody(p.id, 1))).status, 422)
    // Past the route's own look (a race lost to another kind of write): still the 409, not a server error.
    await assert.rejects(
      placeHold({ requestId: earlierMove.requestId, productId: p.id, qty: 1, reason: 'late' }, device.user.id),
      (error: any) => error.status === 409,
    )
    // Booked before the hold: the repeat is answered, whatever is on hold now.
    assert.deepEqual([(await post(earlierMove)).status, (await post(earlierScrap)).status], [200, 200])
    assert.equal(await qtyAt(p.id, q.id), 6)

    assert.equal(await endHold(placed.body.hold.id), 204)
    assert.equal((await post(scrapBody(p.id, 2))).status, 200)
    assert.equal((await post(moveBody(p.id, 3))).status, 200)
    assert.equal(await qtyAt(p.id, q.id), 1)
  })

  await t.test('the web pages are not limited; a hold on stock that has gone stays visible and endable', async () => {
    const p = await mkProduct('web', { warehouseId: q.id, qty: 5 })
    await movement(p.id, 'in', 5, 1)
    const placed = await postHold(holdBody(p.id, 5))
    assert.equal(placed.status, 200)
    const moved = await runAsMobilePrincipal(admin, () =>
      moveStock({ requestKey: randomUUID(), fromWarehouseId: q.id, toWarehouseId: shelf.id, lines: [{ productId: p.id, qty: 3 }] }))
    assert.equal(moved.ok, true, JSON.stringify(moved))
    assert.deepEqual([(await itemOf(p.id)).qty, (await itemOf(p.id)).available], ['2', '0'])
    const scrapped = await runAsMobilePrincipal(admin, () =>
      scrapStock({ requestKey: randomUUID(), productId: p.id, warehouseId: q.id, qty: 2, reasonId: reason.id }))
    assert.equal(scrapped.ok, true, JSON.stringify(scrapped))
    const item = await itemOf(p.id)
    assert.deepEqual([item.qty, item.available, item.since, item.holds.length], ['0', '0', null, 1])
    // The emptied warehouse becomes an ordinary one and is stocked again: the forgotten hold no longer limits anything.
    await db.warehouse.update({ where: { id: q.id }, data: { type: 'STANDARD' } })
    await db.stockLevel.update({ where: { productId_warehouseId: { productId: p.id, warehouseId: q.id } }, data: { quantity: 4 } })
    const layer = await db.costLayer.findFirstOrThrow({ where: { productId: p.id, warehouseId: q.id }, select: { id: true } })
    await db.costLayer.update({ where: { id: layer.id }, data: { remainingQty: 4 } })
    const freed = await post(moveBody(p.id, 4))
    assert.equal(freed.status, 200, JSON.stringify(freed.body))
    await db.warehouse.update({ where: { id: q.id }, data: { type: 'QUARANTINE' } })
    assert.equal(await endHold(placed.body.hold.id), 204)
    assert.equal(await itemOf(p.id), undefined)
  })
})
