/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * SCANNER API, STOCK COUNTS, against a real database (app/api/mobile/v1/counts).
 *
 * The contract with the app: exact keys; BLIND (no expected quantity, variance, cost or value, also not in a refusal); a
 * repeated write answers its first answer before any refusal that depends on state. GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined } })

const FORBIDDEN_KEY = /expected|variance|reconciled|onhand|on_hand|book|cost|price|value|margin|customer|email/i
function assertBlind(value: unknown, path = '$') {
  if (Array.isArray(value)) value.forEach((v, i) => assertBlind(v, `${path}[${i}]`))
  else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      assert.doesNotMatch(key, FORBIDDEN_KEY, `${path}.${key}`)
      assertBlind(v, `${path}.${key}`)
    }
  }
}
const keys = (value: object) => Object.keys(value).sort()
const SUMMARY_KEYS = ['counted', 'createdAt', 'id', 'kind', 'lines', 'reference', 'warehouse']
const BOOK = 4321 // an on-hand figure that no response or refusal may carry

test('scanner API: stock counts', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call: rawCall, mkDevice, mkWarehouse, mkProduct, setSwitch } = fx
  const counts = await import('../../app/api/mobile/v1/counts/route.ts')
  const one = await import('../../app/api/mobile/v1/counts/[id]/route.ts')
  const lineRoute = await import('../../app/api/mobile/v1/counts/[id]/lines/[productId]/route.ts')
  const meta = await import('../../app/api/mobile/v1/meta/route.ts')
  const moves = await import('../../app/api/mobile/v1/moves/route.ts')
  const actions = await import('@/app/actions/stock-counts')
  const { runAsMobilePrincipal } = await import('@/lib/mobile/principal')

  const device = await mkDevice()
  const admin = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } } as never
  /** The Stock Counts page's side of the same count. */
  const page = <T>(fn: () => Promise<T>) => runAsMobilePrincipal(admin, fn)
  const sizeBefore = await db.setting.findUnique({ where: { key: 'stock_count_rolling_size' } })
  const setSize = (size: number) => db.setting.upsert({ where: { key: 'stock_count_rolling_size' }, create: { key: 'stock_count_rolling_size', value: String(size) }, update: { value: String(size) } })
  t.after(async () => {
    await db.setting.deleteMany({ where: { key: 'stock_count_rolling_size' } })
    if (sizeBefore) await db.setting.create({ data: { key: sizeBefore.key, value: sizeBefore.value } })
    await fx.restore()
  })

  /** Every response of this file is checked for blindness. */
  const call = async (...args: Parameters<typeof rawCall>) => {
    const res = await rawCall(...args)
    assertBlind(res.body)
    assert.doesNotMatch(JSON.stringify(res.body).replaceAll(run, '').replaceAll(/[0-9a-f-]{36}|c[a-z0-9]{20,}|\d{4}-\d\d-\d\dT[\d:.]+Z|SC-\d{8}-\w{4}/g, ''), new RegExp(String(BOOK)), 'the on-hand figure leaked')
    return res
  }
  const start = (warehouseId: string, kind: string, requestId: string = randomUUID(), token = device.token) =>
    call(counts.POST, token, { body: { requestId, warehouseId, kind } })
  const put = (countId: string, productId: string, qty: number, requestId: string = randomUUID(), token = device.token) =>
    call(lineRoute.PUT, token, { method: 'PUT', body: { requestId, qty }, params: { id: countId, productId } })
  const get = (countId: string) => call(one.GET, device.token, { params: { id: countId } })
  const stockOf = (productId: string, warehouseId: string, delta: number) =>
    db.stockLevel.update({ where: { productId_warehouseId: { productId, warehouseId } }, data: { quantity: { increment: delta } } })
  const mark = (productId: string) => db.stockCountLine.findFirstOrThrow({ where: { productId }, orderBy: { id: 'desc' } })

  await t.test('GET meta says stockCounts; GET counts lists own warehouses only, open counts newest first, also page ones', async () => {
    const own = await mkWarehouse('own')
    const inactive = await mkWarehouse('inactive', { active: false })
    const external = await mkWarehouse('3pl')
    const returns = await mkWarehouse('3pl-returns', { type: 'RESTOCK' })
    const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `${run} wms` } })
    await db.externalWmsBinding.create({ data: { connectionId: connection.id, connector: 'mintsoft', warehouseId: external.id, returnsWarehouseId: returns.id, externalWarehouseId: run, active: true } })
    const p = await mkProduct('list', { warehouseId: own.id, qty: BOOK })
    assert.equal((await call(meta.GET, device.token)).body.stockCounts, true)

    const made = await page(() => actions.createPreparedStockCount({ warehouseId: own.id, productIds: [p.id] }))
    const older = made.count!.id
    const newer = (await start(own.id, 'CHOSEN')).body.count.id
    const hidden = await page(() => actions.createPreparedStockCount({ warehouseId: external.id, productIds: [p.id] }))

    const res = await call(counts.GET, device.token)
    assert.equal(res.status, 200)
    assert.deepEqual(keys(res.body), ['open', 'rollingSize', 'warehouses'])
    const ids = res.body.warehouses.map((w: any) => w.id)
    assert.ok(ids.includes(own.id))
    for (const w of [inactive, external, returns]) assert.ok(!ids.includes(w.id), w.code)
    assert.deepEqual(keys(res.body.warehouses.find((w: any) => w.id === own.id)), ['code', 'id', 'name'])
    const mine = res.body.open.filter((c: any) => c.warehouse.id === own.id)
    assert.deepEqual(mine.map((c: any) => [c.id, c.kind, c.lines, c.counted]), [[newer, 'CHOSEN', 0, 0], [older, 'CHOSEN', 1, 0]])
    assert.deepEqual(keys(mine[0]), SUMMARY_KEYS)
    assert.ok(!res.body.open.some((c: any) => c.id === hidden.count!.id))

    for (const w of [inactive, external, returns]) {
      const refused = await start(w.id, 'CHOSEN')
      assert.deepEqual([refused.status, refused.body.error.code], [422, 'refused'], w.code)
    }
    assert.equal((await start('nope', 'WHOLE')).status, 422)
    assert.equal((await get(hidden.count!.id)).status, 422)
    const save = await put(hidden.count!.id, p.id, 1)
    assert.deepEqual([save.status, save.body.error.code], [422, 'refused'])
  })

  await t.test('start: WHOLE, CHOSEN, a repeat answers with the same count, other content is 409, nothing to count is 422', async () => {
    const w = await mkWarehouse('start')
    const empty = await mkWarehouse('empty')
    const a = await mkProduct('start-a', { warehouseId: w.id, qty: BOOK })
    const requestId = randomUUID()
    const first = await start(w.id, 'WHOLE', requestId)
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.deepEqual(keys(first.body), ['count', 'requestId'])
    assert.deepEqual(keys(first.body.count), SUMMARY_KEYS)
    assert.deepEqual([first.body.requestId, first.body.count.kind, first.body.count.lines], [requestId, 'WHOLE', 1])
    const again = await start(w.id, 'WHOLE', requestId)
    assert.deepEqual([again.status, again.body], [200, first.body])
    for (const [warehouseId, kind] of [[empty.id, 'WHOLE'], [w.id, 'CHOSEN']] as const) {
      const other = await start(warehouseId, kind, requestId)
      assert.deepEqual([other.status, other.body.error.code], [409, 'conflict'])
    }
    assert.equal(await db.stockCount.count({ where: { warehouseId: w.id } }), 1)
    for (const kind of ['WHOLE', 'ROLLING']) {
      const res = await start(empty.id, kind)
      assert.deepEqual([res.status, res.body.error.code], [422, 'refused'], kind)
    }
    assert.equal((await start(empty.id, 'CHOSEN')).body.count.lines, 0)
    assert.equal((await start(w.id, 'WEEKLY')).status, 400)
    // Cancelled since: the repeat still answers with the count it made.
    await page(() => actions.cancelStockCount(first.body.count.id))
    assert.equal((await start(w.id, 'WHOLE', requestId)).status, 200)
    assert.ok(a)
  })

  await t.test('ROLLING: never counted first, then longest ago, then SKU; in stock only; not on an open count; size from the setting', async () => {
    const w = await mkWarehouse('roll')
    const mk = async (suffix: string, qty: number, data: Record<string, unknown> = {}) => mkProduct(`roll-${suffix}`, { warehouseId: w.id, qty }, data)
    const [c, a, b, old, recent, open] = [await mk('c', 1), await mk('a', 1), await mk('b', 1), await mk('old', 1), await mk('recent', 1), await mk('open', 1)]
    const zero = await mkProduct('roll-zero')
    await db.stockLevel.create({ data: { productId: zero.id, warehouseId: w.id, quantity: 0 } })
    await mk('archived', 5, { lifecycleStatus: 'ARCHIVED' })
    const history = (productId: string, sku: string, status: 'COMPLETED' | 'CANCELLED' | 'IN_PROGRESS', daysAgo: number, countedQty: number | null) =>
      db.stockCount.create({
        data: {
          reference: `${run}-h-${randomUUID().slice(0, 8)}`, warehouseId: w.id, status, completedAt: status === 'COMPLETED' ? new Date(Date.now() - daysAgo * 86_400_000) : null,
          lines: { create: { productId, sku, expectedQty: 1, countedQty } },
        },
      })
    await history(old.id, old.sku, 'COMPLETED', 30, 1)
    await history(recent.id, recent.sku, 'COMPLETED', 2, 1)
    await history(a.id, a.sku, 'CANCELLED', 1, 1) // thrown away: still "never counted"
    await history(b.id, b.sku, 'COMPLETED', 1, null) // on a count but not counted
    await history(open.id, open.sku, 'IN_PROGRESS', 0, null)

    const picked = async (size: number) => {
      await setSize(size)
      const res = await start(w.id, 'ROLLING')
      assert.equal(res.status, 200, JSON.stringify(res.body))
      const items = (await get(res.body.count.id)).body.items.map((i: any) => i.productId)
      await page(() => actions.cancelStockCount(res.body.count.id))
      return { res, items: items.sort() }
    }
    const ids = (...p: Array<{ id: string }>) => p.map((x) => x.id).sort()
    assert.deepEqual((await picked(3)).items, ids(a, b, c))
    assert.deepEqual((await picked(4)).items, ids(a, b, c, old))
    const all = await picked(100)
    assert.deepEqual(all.items, ids(a, b, c, old, recent))
    assert.equal(all.res.body.count.kind, 'ROLLING')
    assert.equal((await call(counts.GET, device.token)).body.rollingSize, 100)

    // Two rolling counts one after another never share a product; when everything is on an open count, the next is refused.
    await setSize(3)
    const one1 = await start(w.id, 'ROLLING')
    const two = await start(w.id, 'ROLLING')
    const set1 = (await get(one1.body.count.id)).body.items.map((i: any) => i.productId)
    const set2 = (await get(two.body.count.id)).body.items.map((i: any) => i.productId)
    assert.deepEqual(set2.sort(), ids(old, recent))
    assert.ok(!set1.some((id: string) => set2.includes(id)))
    const none = await start(w.id, 'ROLLING')
    assert.deepEqual([none.status, none.body.error.code], [422, 'refused'])
  })

  await t.test('GET counts/:id: exact keys; PUT sets (does not add), compares, stamps only that line', async () => {
    const w = await mkWarehouse('line')
    const a = await mkProduct('line-a', { warehouseId: w.id, qty: BOOK }, { barcode: `${run}-bc` })
    const b = await mkProduct('line-b', { warehouseId: w.id, qty: 5 })
    const countId = (await start(w.id, 'WHOLE')).body.count.id
    const before = await get(countId)
    assert.deepEqual(keys(before.body), ['counted', 'createdAt', 'id', 'items', 'kind', 'lines', 'open', 'reference', 'warehouse'])
    assert.deepEqual(before.body.items[0], { productId: a.id, sku: a.sku, name: a.name, barcode: a.barcode, imageUrl: null, countedQty: null })
    assert.equal(before.body.open, true)

    const requestId = randomUUID()
    const first = await put(countId, a.id, 7, requestId)
    assert.deepEqual([first.status, first.body], [200, { requestId, qty: '7', matches: false }])
    const second = await put(countId, b.id, 5)
    assert.equal(second.body.matches, true)
    const lineA = await mark(a.id)
    assert.deepEqual([Number(lineA.countedQty), Number(lineA.reconciledQty), Number(lineA.expectedQty)], [7, BOOK, BOOK])
    assert.equal(Number((await put(countId, b.id, 4)).body.qty), 4, 'a save sets the figure')
    assert.equal(Number((await mark(b.id)).countedQty), 4)

    // Stock moves; the same figure under a NEW id is compared and stamped again. The repeat of the old id is not.
    const match = randomUUID()
    assert.equal((await put(countId, b.id, 5, match)).body.matches, true)
    await stockOf(b.id, w.id, -2)
    assert.deepEqual((await put(countId, b.id, 5, match)).body.matches, true, 'a repeat answers the stored result')
    assert.equal(Number((await mark(b.id)).reconciledQty), 5, 'and changes nothing')
    assert.equal((await put(countId, b.id, 5)).body.matches, false)
    assert.equal(Number((await mark(b.id)).reconciledQty), 3)
    assert.equal((await put(countId, b.id, 3)).body.matches, true)

    const done = await get(countId)
    assert.deepEqual([done.body.counted, done.body.lines, done.body.items.map((i: any) => i.countedQty)], [2, 2, ['7', '3']])
    assert.equal((await db.stockCount.findUniqueOrThrow({ where: { id: countId } })).status, 'IN_PROGRESS')
    assert.equal(await db.stockMovement.count({ where: { productId: { in: [a.id, b.id] } } }), 0, 'saving books no stock')
  })

  await t.test('PUT: a product not on the count is added; unknown count or product 404; uncountable 422; bad input 400', async () => {
    const w = await mkWarehouse('add')
    const a = await mkProduct('add-a', { warehouseId: w.id, qty: 2 })
    const nowhere = await mkProduct('add-nowhere')
    const kit = await mkProduct('add-kit', undefined, { type: 'KIT' })
    const archived = await mkProduct('add-arch', undefined, { lifecycleStatus: 'ARCHIVED' })
    for (const kind of ['WHOLE', 'ROLLING', 'CHOSEN']) {
      const countId = (await start(w.id, kind)).body.count.id
      const res = await put(countId, nowhere.id, 0)
      assert.deepEqual([res.status, res.body.matches], [200, true], `${kind} ${JSON.stringify(res.body)}`)
      assert.ok((await get(countId)).body.items.some((i: any) => i.productId === nowhere.id))
      await page(() => actions.cancelStockCount(countId))
    }
    const countId = (await start(w.id, 'CHOSEN')).body.count.id
    for (const [c, p, status, code] of [['nope', a.id, 404, 'not_found'], [countId, 'nope', 404, 'not_found'], [countId, kit.id, 422, 'refused'], [countId, archived.id, 422, 'refused']] as const) {
      const res = await put(c, p, 1)
      assert.deepEqual([res.status, res.body.error.code], [status, code], `${c} ${p}`)
    }
    assert.equal((await get('nope')).status, 404)
    for (const qty of [-1, 1e8]) assert.equal((await put(countId, a.id, qty)).status, 400, String(qty))
    assert.equal((await put(countId, a.id, 1, 'not-a-uuid')).status, 400)
    assert.equal(await db.stockCountLine.count({ where: { countId } }), 0, 'a refused save adds no line')
  })

  await t.test('PUT repeats: after a newer figure, after posting, after cancel; other content and other kinds are 409', async () => {
    const w = await mkWarehouse('repeat')
    const a = await mkProduct('rep-a', { warehouseId: w.id, qty: 5 })
    const b = await mkProduct('rep-b', { warehouseId: w.id, qty: 5 })
    const startId = randomUUID()
    const countId = (await start(w.id, 'WHOLE', startId)).body.count.id
    const requestId = randomUUID()
    const first = await put(countId, a.id, 5, requestId)
    await put(countId, a.id, 4)
    const afterNewer = await put(countId, a.id, 5, requestId)
    assert.deepEqual([afterNewer.status, afterNewer.body], [200, first.body])
    assert.equal(Number((await mark(a.id)).countedQty), 4, 'the newer figure stands')
    for (const [productId, qty, c] of [[a.id, 6, countId], [b.id, 5, countId], [a.id, 5, 'another']] as const) {
      const res = await put(c, productId, qty, requestId)
      assert.deepEqual([res.status, res.body.error.code], [409, 'conflict'], `${productId} ${qty} ${c}`)
    }
    // One id names one kind of write, both directions.
    assert.equal((await put(countId, a.id, 5, startId)).status, 409)
    assert.equal((await start(w.id, 'CHOSEN', requestId)).status, 409)
    const move = await rawCall(moves.POST, device.token, { body: { requestId, productId: a.id, qty: 1, fromWarehouseId: w.id, toWarehouseId: (await mkWarehouse('to')).id } })
    assert.equal(move.status, 409, JSON.stringify(move.body))
    const movedId = randomUUID()
    const to = await mkWarehouse('to2')
    assert.equal((await rawCall(moves.POST, device.token, { body: { requestId: movedId, productId: b.id, qty: 1, fromWarehouseId: w.id, toWarehouseId: to.id } })).status, 200)
    assert.equal((await put(countId, a.id, 4, movedId)).status, 409)
    assert.equal((await start(w.id, 'CHOSEN', movedId)).status, 409)

    // Posted: a new save is refused, a repeat still answers, also with the API switched off.
    await put(countId, a.id, 5)
    await put(countId, b.id, 4)
    const posted = await page(() => actions.postStockCount({ countId }))
    assert.equal(posted.success, true, JSON.stringify(posted))
    const late = await put(countId, a.id, 1)
    assert.deepEqual([late.status, late.body.error.code], [422, 'refused'])
    assert.deepEqual((await put(countId, a.id, 5, requestId)).body, first.body)
    assert.equal((await get(countId)).body.open, false)
    await setSwitch(false)
    try {
      assert.deepEqual((await put(countId, a.id, 5, requestId)).body, first.body)
      assert.equal((await put(countId, a.id, 5)).status, 404)
    } finally {
      await setSwitch(true)
    }

    const cancelled = (await start(w.id, 'CHOSEN')).body.count.id
    const savedId = randomUUID()
    const saved = await put(cancelled, a.id, 1, savedId)
    await page(() => actions.cancelStockCount(cancelled))
    const after = await put(cancelled, a.id, 2)
    assert.deepEqual([after.status, after.body.error.code], [422, 'refused'])
    assert.deepEqual((await put(cancelled, a.id, 1, savedId)).body, saved.body)
  })

  await t.test('a role without stock_control.adjust may do none of it', async () => {
    const w = await mkWarehouse('role')
    const a = await mkProduct('role-a', { warehouseId: w.id, qty: 1 })
    const countId = (await start(w.id, 'CHOSEN')).body.count.id
    const finance = await mkDevice({ role: 'FINANCE' })
    const answers = [
      await call(counts.GET, finance.token),
      await start(w.id, 'CHOSEN', randomUUID(), finance.token),
      await call(one.GET, finance.token, { params: { id: countId } }),
      await put(countId, a.id, 1, randomUUID(), finance.token),
    ]
    for (const res of answers) assert.deepEqual([res.status, res.body.error.code], [403, 'forbidden'])
    assert.equal((await call(counts.GET, null)).status, 401)
    assert.equal(await db.stockCountLine.count({ where: { countId } }), 0)
  })

  await t.test('scanner to authorise: a sale after a matching save leaves stock at the live figure; a mismatch after a sale is refused', async () => {
    const w = await mkWarehouse('flow')
    const a = await mkProduct('flow-a', { warehouseId: w.id, qty: 10 })
    const b = await mkProduct('flow-b', { warehouseId: w.id, qty: 10 })
    const sale = async (productId: string) => {
      await stockOf(productId, w.id, -3)
      await db.costLayer.updateMany({ where: { productId, warehouseId: w.id }, data: { remainingQty: { decrement: 3 } } })
    }
    const matched = (await start(w.id, 'CHOSEN')).body.count.id
    assert.equal((await put(matched, a.id, 10)).body.matches, true)
    await sale(a.id)
    assert.equal((await page(() => actions.postStockCount({ countId: matched }))).success, true)
    assert.equal(await fx.qtyAt(a.id, w.id), 7)
    assert.equal(await db.stockMovement.count({ where: { productId: a.id } }), 0)

    const differs = (await start(w.id, 'CHOSEN')).body.count.id
    assert.equal((await put(differs, b.id, 9)).body.matches, false)
    await sale(b.id)
    const refused = await page(() => actions.postStockCount({ countId: differs }))
    assert.equal(refused.drift?.length, 1)
    assert.equal(await fx.qtyAt(b.id, w.id), 7)
    assert.equal((await page(() => actions.reconcileStockCount({ countId: differs }))).success, true)
    assert.equal((await page(() => actions.postStockCount({ countId: differs }))).success, true)
    assert.equal(await fx.qtyAt(b.id, w.id), 9)
  })
})
