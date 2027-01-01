/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { mock } from 'node:test'

/**
 * SCANNER API, READ AND STOCK ENDPOINTS, against a real database (app/api/mobile/v1).
 *
 * The contract with the app: exact key sets; no cost/price/customer keys; a repeated write (same requestId) answers the
 * ORIGINAL success before any state-dependent refusal; refusals are 4xx with {error:{code,message}}.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

const FORBIDDEN_KEY = /cost|price|value|margin|customer|email/i

function assertNoMoneyKeys(value: unknown, path = '$') {
  if (Array.isArray(value)) value.forEach((v, i) => assertNoMoneyKeys(v, `${path}[${i}]`))
  else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      assert.doesNotMatch(key, FORBIDDEN_KEY, `${path}.${key}`)
      assertNoMoneyKeys(v, `${path}.${key}`)
    }
  }
}
const keys = (value: object) => Object.keys(value).sort()
const CARD_KEYS = ['active', 'barcode', 'hsCode', 'id', 'imageUrl', 'label', 'mpn', 'name', 'openPos', 'sku', 'stock']

test('scanner API: reads, moves, write-offs and barcodes', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct, qtyAt, signIn, setSwitch } = fx
  const route = async (path: string) => import(`../../app/api/mobile/v1/${path}/route.ts`)
  const meta = await route('meta')
  const lookup = await route('lookup')
  const changes = await route('products/changes')
  const product = await route('products/[id]')
  const barcode = await route('products/[id]/barcode')
  const goodsInRoute = await route('goods-in')
  const moves = await route('moves')
  const operator = await route('operator')
  const { GOODS_IN_WAREHOUSE_KEY } = await import('@/lib/domain/inventory/goods-in-warehouse')

  const previousGoodsIn = await db.setting.findUnique({ where: { key: GOODS_IN_WAREHOUSE_KEY } })
  const reason = await db.adjustmentReason.create({ data: { name: `${run} damaged` } })
  const goodsIn = await mkWarehouse('gic')
  const shelf = await mkWarehouse('shelf')
  await db.setting.upsert({ where: { key: GOODS_IN_WAREHOUSE_KEY }, create: { key: GOODS_IN_WAREHOUSE_KEY, value: goodsIn.id }, update: { value: goodsIn.id } })
  t.after(async () => {
    await db.setting.deleteMany({ where: { key: GOODS_IN_WAREHOUSE_KEY } })
    if (previousGoodsIn) await db.setting.create({ data: { key: previousGoodsIn.key, value: previousGoodsIn.value } })
    await fx.restore()
  })
  const device = await mkDevice()
  const movements = (productId: string, type: string) => db.stockMovement.count({ where: { productId, type: type as never } })

  await t.test('GET meta, lookup, products/:id and goods-in have exactly the contracted keys', async () => {
    const p = await mkProduct('read', { warehouseId: goodsIn.id, qty: 3 })
    const m = await call(meta.GET, device.token)
    assert.equal(m.status, 200)
    assert.deepEqual(keys(m.body), ['adjustReasons', 'apiVersion', 'app', 'device', 'goodsInWarehouseId', 'moveTargets', 'operator', 'parcel', 'pinRequired', 'push', 'quarantine', 'returnReasons', 'returns', 'scrapReasons', 'serverVersion', 'shortClosing', 'shortResolutions', 'stockCounts', 'stockWarehouses', 'supplierReturnOutcomes', 'supplierReturnReasons', 'transfers'])
    assert.equal(m.body.pinRequired, true)
    assert.equal(m.body.operator, null)
    assert.equal(m.body.goodsInWarehouseId, goodsIn.id)
    assert.deepEqual(keys(m.body.moveTargets.find((w: any) => w.id === shelf.id)), ['code', 'id', 'name', 'type'])
    assert.ok(!m.body.moveTargets.some((w: any) => w.id === goodsIn.id))
    assert.deepEqual(m.body.scrapReasons.find((r: any) => r.id === reason.id), { id: reason.id, name: reason.name })

    const found = await call(lookup.GET, device.token, { url: `lookup?code=${encodeURIComponent(p.sku)}` })
    assert.equal(found.status, 200)
    assert.deepEqual(keys(found.body), ['matchedBy', 'matches'])
    assert.equal(found.body.matchedBy, 'sku')
    assert.deepEqual(keys(found.body.matches[0]), CARD_KEYS)
    assert.deepEqual(found.body.matches[0].stock, [{ warehouseId: goodsIn.id, code: goodsIn.code, name: goodsIn.name, qty: '3', available: '3' }])
    const none = await call(lookup.GET, device.token, { url: 'lookup?code=nothing-like-this' })
    assert.deepEqual([none.status, none.body], [200, { matchedBy: null, matches: [] }])

    const card = await call(product.GET, device.token, { params: { id: p.id } })
    assert.deepEqual(keys(card.body), CARD_KEYS)
    const missing = await call(product.GET, device.token, { params: { id: 'nope' } })
    assert.deepEqual([missing.status, missing.body.error.code], [404, 'not_found'])

    const contents = await call(goodsInRoute.GET, device.token)
    assert.deepEqual(keys(contents.body), ['items', 'warehouse'])
    assert.deepEqual(keys(contents.body.items[0]), ['available', 'barcode', 'imageUrl', 'name', 'productId', 'qty', 'sku'])
    for (const body of [m.body, found.body, card.body, contents.body]) assertNoMoneyKeys(body)
  })

  await t.test('changes: since, archived as inactive, and 501 products sharing one updatedAt page without gap or repeat', async () => {
    const since = new Date(Date.now() + 3_600_000)
    const ids = Array.from({ length: 501 }, () => `${run}-${randomUUID()}`)
    const updatedAt = new Date(since.getTime() + 1000)
    await db.product.createMany({
      data: ids.map((id, i) => ({ id, sku: id, name: id, updatedAt, lifecycleStatus: i === 0 ? 'ARCHIVED' as const : 'ACTIVE' as const })),
    })
    try {
      const first = await call(changes.GET, device.token, { url: `products/changes?since=${since.toISOString()}` })
      assert.equal(first.status, 200)
      assert.deepEqual(keys(first.body), ['items', 'nextCursor', 'syncedAt'])
      assert.equal(first.body.items.length, 500)
      const second = await call(changes.GET, device.token, { url: `products/changes?since=${since.toISOString()}&cursor=${encodeURIComponent(first.body.nextCursor)}` })
      assert.equal(second.body.items.length, 1)
      assert.equal(second.body.nextCursor, null)
      const got = [...first.body.items, ...second.body.items]
      assert.deepEqual(got.map((i: any) => i.id).sort(), [...ids].sort())
      assert.equal(got.find((i: any) => i.id === ids[0]).active, false)
      assert.deepEqual(keys(got[0]), ['active', 'barcode', 'id', 'imageUrl', 'mpn', 'name', 'sku'])
      assertNoMoneyKeys(first.body)
      const bad = await call(changes.GET, device.token, { url: 'products/changes?since=yesterday' })
      assert.deepEqual([bad.status, bad.body.error.code], [400, 'invalid'])
    } finally {
      await db.product.deleteMany({ where: { id: { in: ids } } })
    }
  })

  await t.test('changes: a product written by a transaction still open while the page is read is not missed', async () => {
    const id = `${run}-${randomUUID()}`
    const startedAt = Date.now()
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let written!: () => void
    const wrote = new Promise<void>((resolve) => { written = resolve })
    const open = db.$transaction(async (tx) => {
      await tx.product.create({ data: { id, sku: id, name: id } })
      written()
      await held
    }, { timeout: 30_000 })
    try {
      await wrote
      // Longer than the fixed margin, so only the open transaction's start can explain an early enough watermark.
      await new Promise((resolve) => setTimeout(resolve, 6_000))
      const page = await call(changes.GET, device.token, { url: `products/changes?since=${new Date(startedAt - 1000).toISOString()}` })
      assert.ok(!page.body.items.some((i: any) => i.id === id), 'uncommitted: not on this page')
      release()
      await open
      const next = await call(changes.GET, device.token, { url: `products/changes?since=${page.body.syncedAt}` })
      assert.ok(next.body.items.some((i: any) => i.id === id), `missed: syncedAt ${page.body.syncedAt}`)
    } finally {
      release()
      await open.catch(() => undefined)
      await db.product.deleteMany({ where: { id } })
    }
  })

  await t.test('a move that takes the last unit, repeated: success both times, moved once, also after the switch is off', async () => {
    const p = await mkProduct('last', { warehouseId: goodsIn.id, qty: 1 })
    const body = { requestId: randomUUID(), productId: p.id, qty: 1, fromWarehouseId: goodsIn.id, toWarehouseId: shelf.id }
    const first = await call(moves.POST, device.token, { body })
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.deepEqual(keys(first.body), ['reference', 'replayed', 'requestId'])
    assert.deepEqual([first.body.requestId, first.body.replayed], [body.requestId, false])
    const again = await call(moves.POST, device.token, { body })
    assert.deepEqual([again.status, again.body], [200, { ...first.body, replayed: true }])

    await setSwitch(false)
    try {
      const off = await call(moves.POST, device.token, { body })
      assert.deepEqual([off.status, off.body], [200, { ...first.body, replayed: true }])
      const fresh = await call(moves.POST, device.token, { body: { ...body, requestId: randomUUID() } })
      assert.equal(fresh.status, 404)
      const garbage = await call(moves.POST, device.token, { body: { nonsense: true } })
      assert.equal(garbage.status, 404)
      assert.equal((await call(moves.POST, null, { body })).status, 404)
      const other = await call(moves.POST, device.token, { body: { ...body, qty: 2 } })
      assert.deepEqual([other.status, other.body.error.code], [409, 'conflict'])
    } finally {
      await setSwitch(true)
    }
    assert.deepEqual([await qtyAt(p.id, goodsIn.id), await qtyAt(p.id, shelf.id)], [0, 1])
    assert.equal(await movements(p.id, 'TRANSFER_OUT'), 1)

    const changed = await call(moves.POST, device.token, { body: { ...body, qty: 2 } })
    assert.deepEqual([changed.status, changed.body.error.code], [409, 'conflict'])
    const asScrap = await call(moves.POST, device.token, { body: { requestId: body.requestId, scrap: true, productId: p.id, qty: 1, fromWarehouseId: shelf.id, reasonId: reason.id } })
    assert.deepEqual([asScrap.status, asScrap.body.error.code], [409, 'conflict'])
    assert.equal(await qtyAt(p.id, shelf.id), 1)
  })

  await t.test('a committed write while the API is off still needs a supported X-Api-Version', async () => {
    const p = await mkProduct('version-off', { warehouseId: goodsIn.id, qty: 1 })
    const body = { requestId: randomUUID(), productId: p.id, qty: 1, fromWarehouseId: goodsIn.id, toWarehouseId: shelf.id }
    assert.equal((await call(moves.POST, device.token, { body })).status, 200)
    await setSwitch(false)
    try {
      for (const version of [null, '2']) {
        const res = await call(moves.POST, device.token, { body, version })
        assert.deepEqual([res.status, res.body.error?.code], [426, 'unsupported_version'], `version ${version}`)
      }
      assert.equal((await call(moves.POST, device.token, { body })).status, 200)
      assert.equal((await call(moves.POST, null, { body, version: '2' })).status, 404, 'no token: the API does not exist')
    } finally {
      await setSwitch(true)
    }
  })

  await t.test('two copies of one move at once both succeed and move once', async () => {
    const p = await mkProduct('race', { warehouseId: goodsIn.id, qty: 1 })
    const body = { requestId: randomUUID(), productId: p.id, qty: 1, fromWarehouseId: goodsIn.id, toWarehouseId: shelf.id }
    const both = await Promise.all([call(moves.POST, device.token, { body }), call(moves.POST, device.token, { body })])
    assert.deepEqual(both.map((r) => r.status), [200, 200], JSON.stringify(both.map((r) => r.body)))
    assert.equal(await qtyAt(p.id, shelf.id), 1)
    assert.equal(await movements(p.id, 'TRANSFER_OUT'), 1)
  })

  await t.test('a refused move is 422 refused with the IMS message; bad input is 400 invalid', async () => {
    const p = await mkProduct('short', { warehouseId: goodsIn.id, qty: 5, reserved: 3 })
    const body = { requestId: randomUUID(), productId: p.id, qty: 4, fromWarehouseId: goodsIn.id, toWarehouseId: shelf.id }
    try {
      const refused = await call(moves.POST, device.token, { body })
      assert.deepEqual([refused.status, refused.body.error.code], [422, 'refused'])
      assert.match(refused.body.error.message, /2 available/)
      assert.deepEqual(keys(refused.body), ['error'])
    } finally {
      // A reservation with no order behind it breaks the stock invariant for every later file on this database.
      await db.stockLevel.updateMany({ where: { productId: p.id }, data: { reservedQty: 0 } })
    }
    for (const bad of [{ ...body, qty: 0 }, { ...body, qty: -1 }, { ...body, requestId: 'abc' }]) {
      const res = await call(moves.POST, device.token, { body: bad })
      assert.deepEqual([res.status, res.body.error.code], [400, 'invalid'])
    }
    assert.equal(await qtyAt(p.id, goodsIn.id), 5)
  })

  await t.test('scrap needs the PIN; taking the last unit and repeating writes off once, after the PIN expired too', async () => {
    const d = await mkDevice()
    const p = await mkProduct('scrap', { warehouseId: goodsIn.id, qty: 1 })
    const body = { requestId: randomUUID(), scrap: true, productId: p.id, qty: 1, fromWarehouseId: goodsIn.id, reasonId: reason.id, note: ' cracked ' }
    const noPin = await call(moves.POST, d.token, { body })
    assert.deepEqual([noPin.status, noPin.body.error.code], [403, 'pin_required'])
    assert.equal(await qtyAt(p.id, goodsIn.id), 1)

    await signIn(d.deviceId, d.user.id)
    const first = await call(moves.POST, d.token, { body })
    assert.deepEqual([first.status, first.body], [200, { requestId: body.requestId, replayed: false }], JSON.stringify(first.body))
    const logs = () => db.activityLog.count({ where: { entityId: p.id, action: 'adjusted' } })
    assert.equal(await logs(), 1)

    const again = await call(moves.POST, d.token, { body })
    assert.deepEqual([again.status, again.body], [200, { requestId: body.requestId, replayed: true }])
    await signIn(d.deviceId, d.user.id, 31 * 60_000)
    const expired = await call(moves.POST, d.token, { body })
    assert.deepEqual([expired.status, expired.body], [200, { requestId: body.requestId, replayed: true }])
    // A reason deactivated or renamed afterwards does not turn the repeat into a refusal.
    await db.adjustmentReason.update({ where: { id: reason.id }, data: { active: false, name: `${run} renamed` } })
    try {
      const renamed = await call(moves.POST, d.token, { body })
      assert.deepEqual([renamed.status, renamed.body.replayed], [200, true])
      await signIn(d.deviceId, d.user.id)
      const fresh = await call(moves.POST, d.token, { body: { ...body, requestId: randomUUID() } })
      assert.deepEqual([fresh.status, fresh.body.error.code], [422, 'refused'])
    } finally {
      await db.adjustmentReason.update({ where: { id: reason.id }, data: { active: true, name: reason.name } })
    }
    const other = await call(moves.POST, d.token, { body: { ...body, note: 'different' } })
    assert.deepEqual([other.status, other.body.error.code], [409, 'conflict'])
    // Another reason under the same requestId is a conflict, even one edited since the booking.
    const second = await db.adjustmentReason.create({ data: { name: `${run} lost` } })
    await db.adjustmentReason.update({ where: { id: second.id }, data: { sortOrder: 9 } })
    const swapped = await call(moves.POST, d.token, { body: { ...body, reasonId: second.id } })
    assert.deepEqual([swapped.status, swapped.body.error.code], [409, 'conflict'])
    await db.adjustmentReason.delete({ where: { id: second.id } })
    // A booking whose reason was never stored cannot be verified.
    const stored = await db.activityLog.findFirstOrThrow({ where: { action: 'request_adjustment_booked', metadata: { path: ['reasonId'], equals: reason.id } }, orderBy: { createdAt: 'desc' } })
    await db.activityLog.delete({ where: { id: stored.id } })
    const unverified = await call(moves.POST, d.token, { body })
    assert.deepEqual([unverified.status, unverified.body.error.code], [409, 'conflict'])
    await db.activityLog.create({ data: stored as never })
    assert.equal((await call(moves.POST, d.token, { body })).status, 200)
    assert.equal(await movements(p.id, 'ADJUSTMENT'), 1)
    assert.equal(await qtyAt(p.id, goodsIn.id), 0)
    assert.equal(await logs(), 1, 'a replay logs nothing again')

    const empty = await call(moves.POST, d.token, { body: { ...body, requestId: randomUUID() } })
    assert.deepEqual([empty.status, empty.body.error.code], [422, 'refused'])
  })

  await t.test('an adds-only reason is left out of meta and refused for scrap; a booked write-off still replays', async () => {
    const d = await mkDevice({ requirePin: false })
    const p = await mkProduct('direction', { warehouseId: goodsIn.id, qty: 3 })
    const found = await db.adjustmentReason.create({ data: { name: `${run} found`, direction: 'ADDS' } })
    const broken = await db.adjustmentReason.create({ data: { name: `${run} broken`, direction: 'REDUCES' } })
    try {
      const offered = async () => (await call(meta.GET, d.token)).body.scrapReasons.map((r: any) => r.id)
      const ids = await offered()
      assert.deepEqual([found.id, broken.id, reason.id].map((id) => ids.includes(id)), [false, true, true])
      const body = { requestId: randomUUID(), scrap: true, productId: p.id, qty: 1, fromWarehouseId: goodsIn.id, reasonId: found.id }
      const refused = await call(moves.POST, d.token, { body })
      assert.deepEqual([refused.status, refused.body.error.code], [422, 'refused'])
      assert.match(refused.body.error.message, /only adds stock/)
      assert.equal(await qtyAt(p.id, goodsIn.id), 3)

      const booked = { ...body, requestId: randomUUID(), reasonId: broken.id }
      assert.equal((await call(moves.POST, d.token, { body: booked })).status, 200)
      await db.adjustmentReason.update({ where: { id: broken.id }, data: { direction: 'ADDS' } })
      const again = await call(moves.POST, d.token, { body: booked })
      assert.deepEqual([again.status, again.body], [200, { requestId: booked.requestId, replayed: true }])
      assert.equal(await qtyAt(p.id, goodsIn.id), 2)
    } finally {
      await db.adjustmentReason.deleteMany({ where: { id: { in: [found.id, broken.id] } } })
    }
  })

  await t.test('with the scanner PIN off: scrap and barcode need none, and POST operator is 409 pin_not_required', async () => {
    const d = await mkDevice({ requirePin: false })
    const p = await mkProduct('nopin', { warehouseId: goodsIn.id, qty: 2 })
    const scrap = await call(moves.POST, d.token, { body: { requestId: randomUUID(), scrap: true, productId: p.id, qty: 1, fromWarehouseId: goodsIn.id, reasonId: reason.id } })
    assert.equal(scrap.status, 200, JSON.stringify(scrap.body))
    const attach = await call(barcode.PUT, d.token, { method: 'PUT', body: { barcode: `${run}-NOPIN` }, params: { id: p.id } })
    assert.deepEqual([attach.status, attach.body], [200, { barcode: `${run}-NOPIN` }])
    const pin = await call(operator.POST, d.token, { body: { pin: '482915' } })
    assert.deepEqual([pin.status, pin.body.error.code, keys(pin.body.error)], [409, 'pin_not_required', ['code', 'message']])
    const m = await call(meta.GET, d.token)
    assert.deepEqual([m.body.pinRequired, m.body.operator], [false, null])
  })

  await t.test('barcode: PIN required, conflict carries the owner, a repeat succeeds without the PIN', async () => {
    const d = await mkDevice()
    const owner = await mkProduct('bc-owner', undefined, { barcode: `${run}-BC` })
    const target = await mkProduct('bc-target')
    const put = (body: object, id = target.id) => call(barcode.PUT, d.token, { method: 'PUT', body, params: { id } })
    assert.equal((await put({ barcode: `${run}-BC` })).status, 403)
    await signIn(d.deviceId, d.user.id)
    const clash = await put({ barcode: `${run}-BC` })
    assert.deepEqual([clash.status, clash.body.error.code, clash.body.error.owner], [409, 'conflict', { productId: owner.id, sku: owner.sku, name: owner.name }])
    const moved = await put({ barcode: `${run}-BC`, moveFromProductId: owner.id })
    assert.deepEqual([moved.status, moved.body], [200, { barcode: `${run}-BC` }])
    await signIn(d.deviceId, d.user.id, 31 * 60_000)
    const repeat = await put({ barcode: `${run}-BC`, moveFromProductId: owner.id })
    assert.deepEqual([repeat.status, repeat.body], [200, { barcode: `${run}-BC` }])
    await signIn(d.deviceId, d.user.id)
    assert.equal((await put({ barcode: 'x' }, 'nope')).status, 404)
  })

  await t.test('a finance user\'s scanner is read-only: a move is 403', async () => {
    const d = await mkDevice({ role: 'FINANCE' })
    const p = await mkProduct('ro', { warehouseId: goodsIn.id, qty: 1 })
    const res = await call(moves.POST, d.token, { body: { requestId: randomUUID(), productId: p.id, qty: 1, fromWarehouseId: goodsIn.id, toWarehouseId: shelf.id } })
    assert.deepEqual([res.status, res.body.error.code], [403, 'forbidden'])
    const m = await call(meta.GET, d.token)
    assert.deepEqual([m.status, m.body.moveTargets], [200, []])
  })

  await t.test('app update: meta names the newest build and GET app downloads it, for any X-Api-Version', async (s) => {
    const appRoute = await route('app')
    const previousRoot = process.env.UPLOAD_STORAGE_DIR
    const root = mkdtempSync(path.join(os.tmpdir(), 'mobile-app-update-'))
    process.env.UPLOAD_STORAGE_DIR = root
    s.after(async () => {
      if (previousRoot === undefined) delete process.env.UPLOAD_STORAGE_DIR
      else process.env.UPLOAD_STORAGE_DIR = previousRoot
      rmSync(root, { recursive: true, force: true })
      await setSwitch(true)
    })
    // requirePin is on and nobody is signed in: the download needs no PIN.
    const d = await mkDevice()
    const get = (token: string | null, version: string | null = '1', method = 'GET') => {
      const headers: Record<string, string> = {}
      if (token) headers.authorization = `Bearer ${token}`
      if (version !== null) headers['x-api-version'] = version
      return appRoute.GET(new Request('https://ims.example.test/api/mobile/v1/app', { method, headers }), { params: Promise.resolve({}) }) as Promise<Response>
    }
    const refusal = async (res: Response) => [res.status, (await res.json()).error.code]

    const before = await call(meta.GET, d.token)
    assert.deepEqual([before.status, before.body.app], [200, null])
    const none = await get(d.token)
    assert.equal(none.status, 404)
    assert.deepEqual(await none.json(), { error: { code: 'not_found', message: 'No scanner app has been uploaded to this server.' } })

    mkdirSync(path.join(root, 'scanner-app'))
    writeFileSync(path.join(root, 'scanner-app', 'ims-scanner-0.5.9-release.apk'), 'old')
    writeFileSync(path.join(root, 'scanner-app', 'ims-scanner-0.6.0-release.apk'), 'newest build')
    assert.deepEqual((await call(meta.GET, d.token)).body.app, { version: '0.6.0', size: 12 })

    for (const version of ['1', '999', 'nonsense', null]) {
      const res = await get(d.token, version)
      assert.equal(res.status, 200, `version ${version}`)
      assert.equal(res.headers.get('content-type'), 'application/vnd.android.package-archive')
      assert.equal(res.headers.get('content-length'), '12')
      assert.equal(res.headers.get('cache-control'), 'private, no-store')
      assert.equal(await res.text(), 'newest build')
    }
    const head = await get(d.token, '1', 'HEAD')
    assert.deepEqual([head.status, head.headers.get('content-length'), head.body], [200, '12', null])

    // Only this address ignores the version.
    for (const version of ['999', null]) {
      const res = await call(meta.GET, d.token, { version })
      assert.deepEqual([res.status, res.body.error.code], [426, 'unsupported_version'], `version ${version}`)
    }

    for (const token of [null, 'not-a-token']) assert.deepEqual(await refusal(await get(token, '999')), [401, 'unauthorized'])
    await db.mobileDevice.update({ where: { id: d.deviceId }, data: { revokedAt: new Date() } })
    assert.deepEqual(await refusal(await get(d.token)), [401, 'unauthorized'])

    const live = await mkDevice()
    await setSwitch(false)
    for (const token of [live.token, null]) assert.deepEqual(await refusal(await get(token, '999')), [404, 'not_found'])
  })
})
