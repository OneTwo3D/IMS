/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * SCANNER API, CHANGING ONE PRODUCT'S STOCK, against a real database (app/api/mobile/v1/adjustments).
 *
 * The change books only while on-hand is still the figure the operator was shown, once per request id, as an ordinary IMS stock
 * adjustment; a repeat answers its first answer before any refusal that depends on state. GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

const stockSyncs: string[][] = []
mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async (ids: string[]) => { stockSyncs.push(ids) } } })

const keys = (value: object) => Object.keys(value).sort()
const RELEASE_KEY = 'stock_adjustment_release_reserved'

test('scanner API: change the stock of one product', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, signIn, mkWarehouse, mkProduct, qtyAt, setSwitch } = fx
  const route = await import('../../app/api/mobile/v1/adjustments/route.ts')
  const meta = await import('../../app/api/mobile/v1/meta/route.ts')
  const counts = await import('../../app/api/mobile/v1/counts/route.ts')
  const moves = await import('../../app/api/mobile/v1/moves/route.ts')
  const { changeStockLevel } = await import('@/app/actions/goods-in')
  const { runAsMobilePrincipal } = await import('@/lib/mobile/principal')

  const device = await mkDevice({ requirePin: false })
  const admin = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } } as never
  const releaseBefore = await db.setting.findUnique({ where: { key: RELEASE_KEY } })
  const setRelease = (on: boolean) => db.setting.upsert({ where: { key: RELEASE_KEY }, create: { key: RELEASE_KEY, value: String(on) }, update: { value: String(on) } })
  t.after(async () => {
    await db.setting.deleteMany({ where: { key: RELEASE_KEY } })
    if (releaseBefore) await db.setting.create({ data: { key: releaseBefore.key, value: releaseBefore.value } })
    await fx.restore()
  })

  const mkReason = (suffix: string, direction: 'REDUCES' | 'ADDS' | 'BOTH', active = true) =>
    db.adjustmentReason.create({ data: { name: `${run}-${suffix}`, direction, active } })
  const both = await mkReason('both', 'BOTH')
  const reduces = await mkReason('reduces', 'REDUCES')
  const adds = await mkReason('adds', 'ADDS')
  const inactive = await mkReason('inactive', 'BOTH', false)
  const w = await mkWarehouse('main')

  const body = (productId: string, fromQty: number, toQty: number, extra: Record<string, unknown> = {}) =>
    ({ requestId: randomUUID(), productId, warehouseId: w.id, fromQty, toQty, reasonId: both.id, ...extra })
  const post = (payload: Record<string, unknown>, token = device.token) => call(route.POST, token, { body: payload })
  const movements = (productId: string) => db.stockMovement.findMany({ where: { productId, type: 'ADJUSTMENT' }, orderBy: { createdAt: 'asc' } })
  const refusal = (res: { status: number; body: Record<string, any> }) => [res.status, res.body.error?.code]

  await t.test('meta: the warehouses of GET /counts and the active reasons; both empty without the permission', async () => {
    const external = await mkWarehouse('3pl')
    const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `${run} wms` } })
    await db.externalWmsBinding.create({ data: { connectionId: connection.id, connector: 'mintsoft', warehouseId: external.id, externalWarehouseId: run, active: true } })
    const res = (await call(meta.GET, device.token)).body
    assert.deepEqual(res.stockWarehouses, (await call(counts.GET, device.token)).body.warehouses)
    assert.ok(res.stockWarehouses.some((x: any) => x.id === w.id))
    assert.ok(!res.stockWarehouses.some((x: any) => x.id === external.id))
    const mine = res.adjustReasons.filter((r: any) => r.name.startsWith(run))
    assert.deepEqual(mine.map((r: any) => [r.id, r.effect]).sort(), [[adds.id, 'ADDS'], [both.id, 'BOTH'], [reduces.id, 'REDUCES']].sort())
    assert.deepEqual(keys(mine[0]), ['effect', 'id', 'name'])

    const finance = await mkDevice({ role: 'FINANCE', requirePin: false })
    const none = (await call(meta.GET, finance.token)).body
    assert.deepEqual([none.stockWarehouses, none.adjustReasons], [[], []])
    const p = await mkProduct('perm', { warehouseId: w.id, qty: 5 })
    assert.deepEqual(refusal(await post(body(p.id, 5, 4), finance.token)), [403, 'forbidden'])
    // A warehouse run by an external system, an inactive one and an unknown one.
    const off = await mkWarehouse('off', { active: false })
    for (const warehouseId of [external.id, off.id, 'nope']) {
      assert.deepEqual(refusal(await post(body(p.id, 0, 1, { warehouseId }))), [422, 'refused'], warehouseId)
    }
    assert.equal((await movements(p.id)).length, 0)
  })

  await t.test('books the difference both ways and to zero, through the IMS adjustment', async () => {
    const p = await mkProduct('book', { warehouseId: w.id, qty: 5 })
    stockSyncs.length = 0
    const down = body(p.id, 5, 3)
    const res = await post(down)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.deepEqual(res.body, { requestId: down.requestId, qty: '3', replayed: false })
    assert.deepEqual((await post(body(p.id, 3, 7.0005))).body.qty, '7.0005')
    assert.equal((await post(body(p.id, 7.0005, 0))).body.qty, '0')
    assert.equal(await qtyAt(p.id, w.id), 0)
    const rows = await movements(p.id)
    assert.deepEqual(rows.map((m) => [Number(m.qty), m.fromWarehouseId === w.id, m.note]), [[2, true, both.name], [4.0005, false, both.name], [7.0005, true, both.name]])
    assert.ok(stockSyncs.some((ids) => ids.includes(p.id)), 'the store stock sync is queued')
    assert.ok(await db.activityLog.findFirst({ where: { entityType: 'STOCK_ADJUSTMENT', entityId: p.id, action: 'adjusted', level: 'INFO', userId: device.user.id } }))
  })

  await t.test('on-hand changed since it was read: refused with the current figure, nothing booked; no stock row is 0', async () => {
    const p = await mkProduct('sale', { warehouseId: w.id, qty: 5 })
    await db.stockLevel.update({ where: { productId_warehouseId: { productId: p.id, warehouseId: w.id } }, data: { quantity: { decrement: 1 } } })
    for (const toQty of [3, 9]) {
      const res = await post(body(p.id, 5, toQty))
      assert.deepEqual(refusal(res), [422, 'refused'])
      assert.equal(res.body.error.message, `${w.code} has 4 now, not 5. Look again.`)
    }
    assert.equal(await qtyAt(p.id, w.id), 4)
    assert.equal((await movements(p.id)).length, 0)

    const none = await mkProduct('norow')
    const res = await post(body(none.id, 1, 2))
    assert.equal(res.body.error.message, `${w.code} has 0 now, not 1. Look again.`)
    assert.equal(await db.stockLevel.count({ where: { productId: none.id } }), 0)
    // An addition with no cost to default to is the IMS's own refusal.
    const noCost = await post(body(none.id, 0, 2))
    assert.deepEqual(refusal(noCost), [422, 'refused'])
    assert.match(noCost.body.error.message, /unit cost/i)
    assert.equal((await movements(none.id)).length, 0)
  })

  await t.test('refused: same figure, inactive or wrong-direction reason, a kit, an unknown product, bad figures', async () => {
    const p = await mkProduct('refuse', { warehouseId: w.id, qty: 5 })
    for (const [toQty, reasonId] of [[5, both.id], [4, inactive.id], [4, adds.id], [6, reduces.id], [4, 'nope']] as const) {
      assert.deepEqual(refusal(await post(body(p.id, 5, toQty, { reasonId }))), [422, 'refused'], `${toQty} ${reasonId}`)
    }
    const kit = await mkProduct('kit', undefined, { type: 'KIT' })
    assert.deepEqual(refusal(await post(body(kit.id, 0, 1))), [422, 'refused'])
    assert.deepEqual(refusal(await post(body('nope', 0, 1))), [404, 'not_found'])
    for (const [fromQty, toQty] of [[-1, 2], [5, -1], [5, 4.00001], [5.00001, 4], [5, 10_000_001]] as const) {
      assert.deepEqual(refusal(await post(body(p.id, fromQty, toQty))), [400, 'invalid'], `${fromQty} ${toQty}`)
    }
    assert.equal((await movements(p.id)).length, 0)
    // The action checks the reason itself, not only the route.
    const direct = await runAsMobilePrincipal(admin, () =>
      changeStockLevel({ requestKey: randomUUID(), productId: p.id, warehouseId: w.id, fromQty: 5, toQty: 4, reasonId: adds.id }))
    assert.equal(direct.ok, false)
    assert.equal((await post(body(p.id, 5, 6, { reasonId: adds.id }))).status, 200)
    assert.equal((await post(body(p.id, 6, 5, { reasonId: reduces.id }))).status, 200)
  })

  await t.test('a repeat answers the booked figure before every other check; other content under the id is 409', async () => {
    const p = await mkProduct('repeat', { warehouseId: w.id, qty: 5 })
    const reason = await mkReason('repeat', 'BOTH')
    const payload = body(p.id, 5, 3, { reasonId: reason.id })
    assert.equal((await post(payload)).status, 200)
    // Since: a sale, the reason turned around and switched off.
    await db.stockLevel.update({ where: { productId_warehouseId: { productId: p.id, warehouseId: w.id } }, data: { quantity: { decrement: 1 } } })
    await db.adjustmentReason.update({ where: { id: reason.id }, data: { active: false, direction: 'ADDS', name: `${run}-renamed` } })
    stockSyncs.length = 0
    const again = await post(payload)
    assert.deepEqual([again.status, again.body], [200, { requestId: payload.requestId, qty: '3', replayed: true }])
    assert.ok(stockSyncs.some((ids) => ids.includes(p.id)), 'the follow-ups are finished')
    await setSwitch(false)
    assert.deepEqual((await post(payload)).body, again.body)
    await setSwitch(true)
    for (const change of [{ fromQty: 4, toQty: 2 }, { toQty: 2 }, { reasonId: both.id }, { warehouseId: 'other' }]) {
      assert.deepEqual(refusal(await post({ ...payload, ...change })), [409, 'conflict'], JSON.stringify(change))
    }
    assert.equal((await movements(p.id)).length, 1)

    // The booking transaction compares both figures too (two requests under one id arriving at once).
    const direct = await runAsMobilePrincipal(admin, () =>
      changeStockLevel({ requestKey: payload.requestId, productId: p.id, warehouseId: w.id, fromQty: 4, toQty: 2, reasonId: reason.id }))
    assert.equal(direct.ok, false)
    assert.match(direct.ok ? '' : direct.message, /Conflict/)
    assert.equal(await qtyAt(p.id, w.id), 2)
  })

  await t.test('two copies at once book once; two different requests under one id book one', async () => {
    for (let round = 0; round < 5; round++) {
      const p = await mkProduct(`twice-${round}`, { warehouseId: w.id, qty: 5 })
      const payload = body(p.id, 5, 3)
      const [a, b] = await Promise.all([post(payload), post(payload)])
      assert.deepEqual([a.status, b.status], [200, 200], JSON.stringify([a.body, b.body]))
      assert.deepEqual([a.body.qty, b.body.qty], ['3', '3'])
      assert.equal((await movements(p.id)).length, 1)
      assert.equal(await qtyAt(p.id, w.id), 3)

      const requestId = randomUUID()
      const answers = await Promise.all([post(body(p.id, 3, 1, { requestId })), post(body(p.id, 3, 2, { requestId }))])
      assert.deepEqual(answers.map((r) => r.status).sort(), [200, 409].sort(), JSON.stringify(answers.map((r) => r.body)))
      assert.equal((await movements(p.id)).length, 2)
    }
  })

  await t.test('one request id is not both a write-off and a change', async () => {
    const p = await mkProduct('kinds', { warehouseId: w.id, qty: 9 })
    const scrap = (requestId: string) => call(moves.POST, device.token, { body: { requestId, scrap: true, productId: p.id, qty: 2, fromWarehouseId: w.id, reasonId: both.id } })
    const written = randomUUID()
    assert.equal((await scrap(written)).status, 200)
    assert.deepEqual(refusal(await post(body(p.id, 7, 5, { requestId: written }))), [409, 'conflict'])
    const changed = randomUUID()
    assert.equal((await post(body(p.id, 7, 5, { requestId: changed }))).status, 200)
    assert.deepEqual(refusal(await scrap(changed)), [409, 'conflict'])
    assert.equal((await scrap(written)).body.replayed, true)
    assert.equal(await qtyAt(p.id, w.id), 5)

    for (let round = 0; round < 5; round++) {
      const q = await mkProduct(`race-${round}`, { warehouseId: w.id, qty: 9 })
      const requestId = randomUUID()
      const answers = await Promise.all([
        post(body(q.id, 9, 7, { requestId })),
        call(moves.POST, device.token, { body: { requestId, scrap: true, productId: q.id, qty: 2, fromWarehouseId: w.id, reasonId: both.id } }),
      ])
      assert.deepEqual(answers.map((r) => r.status).sort(), [200, 409].sort(), JSON.stringify(answers.map((r) => r.body)))
      assert.equal((await movements(q.id)).length, 1)
    }
  })

  await t.test('reserved stock follows stock_adjustment_release_reserved; a refused change releases nothing', async () => {
    const p = await mkProduct('reserved', { warehouseId: w.id, qty: 5, reserved: 4 })
    const order = async (qty: number) => db.salesOrder.create({
      data: {
        orderNumber: `${run}-${randomUUID().slice(0, 8)}`, status: 'ALLOCATED', currency: 'GBP', fxRateToBase: 1,
        subtotalForeign: 10, totalForeign: 10, subtotalBase: 10, taxBase: 0, totalBase: 10,
        lines: { create: [{ productId: p.id, description: 'l', qty, unitPriceForeign: 1, unitPriceBase: 1, taxForeign: 0, taxBase: 0, totalForeign: qty, totalBase: qty }] },
      },
      include: { lines: true },
    })
    const allocate = async (qty: number) => {
      const o = await order(qty)
      await db.orderAllocation.create({ data: { orderId: o.id, lineId: o.lines[0].id, productId: p.id, warehouseId: w.id, qty } })
      return o.id
    }
    await allocate(2)
    await allocate(2)
    const allocated = async () => (await db.orderAllocation.findMany({ where: { productId: p.id } })).reduce((sum, a) => sum + Number(a.qty), 0)
    const reserved = async () => Number((await db.stockLevel.findFirstOrThrow({ where: { productId: p.id, warehouseId: w.id } })).reservedQty)

    await setRelease(false)
    const off = await post(body(p.id, 5, 2))
    assert.deepEqual(refusal(off), [422, 'refused'])
    assert.match(off.body.error.message, /reserved for orders/)
    assert.deepEqual([await qtyAt(p.id, w.id), await reserved(), await allocated()], [5, 4, 4])

    await setRelease(true)
    // Stale figure, and a removal that needs a release: refused, and the release made earlier in the transaction is undone.
    const stale = await post(body(p.id, 6, 1))
    assert.equal(stale.body.error.message, `${w.code} has 5 now, not 6. Look again.`)
    assert.deepEqual([await qtyAt(p.id, w.id), await reserved(), await allocated()], [5, 4, 4])

    const on = await post(body(p.id, 5, 2))
    assert.equal(on.status, 200, JSON.stringify(on.body))
    assert.deepEqual([await qtyAt(p.id, w.id), await reserved(), await allocated()], [2, 2, 2])
  })

  await t.test('PIN: needed while the scanner asks for one; a repeat is acknowledged without it', async () => {
    const pinned = await mkDevice()
    const p = await mkProduct('pin', { warehouseId: w.id, qty: 5 })
    const payload = body(p.id, 5, 4)
    assert.deepEqual(refusal(await post(payload, pinned.token)), [403, 'pin_required'])
    assert.equal((await movements(p.id)).length, 0)
    await signIn(pinned.deviceId, pinned.user.id)
    assert.equal((await post(payload, pinned.token)).status, 200)
    await db.mobileDevice.update({ where: { id: pinned.deviceId }, data: { operatorUserId: null } })
    stockSyncs.length = 0
    assert.equal((await post(payload, pinned.token)).body.replayed, true)
    assert.equal(stockSyncs.length, 0, 'no work without the PIN sign-in')
  })
})
