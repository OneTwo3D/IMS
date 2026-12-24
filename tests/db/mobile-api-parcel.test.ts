/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

import { restoreOutboundGrants, setOutboundGrant } from '../helpers/outbound-grants.ts'

/**
 * SCANNER API, THE PARCEL TO THE 3PL, against a real database and the SIMULATED 3PL: the HTTP boundary (`connectorFetch`) is
 * answered in process by the repository's fake Mintsoft (app/api/e2e/mintsoft), so the real ASN creator runs and nothing leaves
 * the machine. GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
const BASE_URL = 'https://mintsoft.example.invalid'
const CLIENT_ID = '89'

/** The simulated 3PL's ASNs, and what it does with the next create. */
const asns: any[] = []
const sent: Array<Record<string, any>> = []
let createMode: 'ok' | 'reject' | 'lose-answer' = 'ok'
let createDelayMs = 0

let fake: typeof import('../../app/api/e2e/mintsoft/[...slug]/route.ts')

mock.module('@/lib/security/connector-fetch', {
  namedExports: {
    connectorFetch: async (url: URL | string, init?: RequestInit) => {
      const u = new URL(String(url))
      assert.equal(u.origin, BASE_URL)
      const path = u.pathname.replace(/^\/+/, '')
      if (path === 'api/ASN' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body))
        sent.push(body)
        if (createDelayMs) await new Promise((resolve) => setTimeout(resolve, createDelayMs))
        if (createMode === 'reject') return Response.json({ ID: 0, Success: false, Message: 'The warehouse refuses this delivery' })
        const { response, created } = fake.fakeMintsoftAsnCreateResult(asns, body)
        if (created) asns.push(created)
        if (createMode === 'lose-answer') throw new Error('socket hang up')
        return response
      }
      if (path === 'api/ASN/List') return fake.fakeMintsoftAsnListResponse(asns, u.searchParams)
      const byId = fake.parseFakeMintsoftDirectAsnPath(path)
      const asn = byId == null ? null : asns.find((entry) => entry.id === byId)
      if (asn) return Response.json(fake.fakeMintsoftAsnById(asn))
      throw new Error(`the simulated 3PL does not serve ${init?.method ?? 'GET'} ${path}`)
    },
    DEFAULT_CONNECTOR_FETCH_TIMEOUT_MS: 30_000,
    DEFAULT_CONNECTOR_FETCH_MAX_RESPONSE_BYTES: 10 * 1024 * 1024,
    isAllAddressesLookup: () => false,
  },
})
mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined } })

const keys = (value: object) => Object.keys(value).sort()

test('scanner API: the parcel to the 3PL', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct, qtyAt } = fx
  fake = await import('../../app/api/e2e/mintsoft/[...slug]/route.ts')
  const meta = await import('../../app/api/mobile/v1/meta/route.ts')
  const view = await import('../../app/api/mobile/v1/parcel/route.ts')
  const lines = await import('../../app/api/mobile/v1/parcel/lines/[productId]/route.ts')
  const dispatch = await import('../../app/api/mobile/v1/parcel/dispatch/route.ts')
  const notice = await import('../../app/api/mobile/v1/parcel/[id]/notice/route.ts')
  const moves = await import('../../app/api/mobile/v1/moves/route.ts')
  const transfers = await import('../../app/actions/transfers.ts')
  const { runAsMobilePrincipal } = await import('@/lib/mobile/principal')
  const { INTEGRATION_PLUGIN_SETTING_KEYS } = await import('@/lib/integration-plugin-keys')

  // Only this test's Restock warehouse and 3PL binding may count.
  const otherRestock = (await db.warehouse.findMany({ where: { type: 'RESTOCK', active: true }, select: { id: true } })).map((w) => w.id)
  const otherBindings = (await db.externalWmsBinding.findMany({ where: { active: true }, select: { id: true } })).map((b) => b.id)
  await db.warehouse.updateMany({ where: { id: { in: otherRestock } }, data: { active: false } })
  await db.externalWmsBinding.updateMany({ where: { id: { in: otherBindings } }, data: { active: false } })

  const settings: Record<string, string> = {
    [INTEGRATION_PLUGIN_SETTING_KEYS.mintsoft]: 'true',
    mintsoft_auth_mode: 'api_key',
    mintsoft_static_api_key: 'fixed-key',
    mintsoft_client_id: CLIENT_ID,
    mintsoft_webhook_secret: 'webhook-secret',
    public_app_url: 'https://ims.example.invalid',
  }
  const before = await db.setting.findMany({ where: { key: { in: Object.keys(settings) } } })
  const setSetting = (key: string, value: string) => db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  for (const [key, value] of Object.entries(settings)) await setSetting(key, value)
  setOutboundGrant('MINTSOFT_WRITE_ALLOWED', `${BASE_URL}|${CLIENT_ID}`)

  const transferIds = async () => (await db.stockTransfer.findMany({ where: { OR: [{ fromWarehouse: { code: { startsWith: run } } }, { toWarehouse: { code: { startsWith: run } } }] }, select: { id: true } })).map((x) => x.id)

  t.after(async () => {
    const products = (await db.product.findMany({ where: { sku: { startsWith: run } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: products } }
    const movements = (await db.stockMovement.findMany({ where: byProduct, select: { id: true } })).map((m) => m.id)
    const ids = await transferIds()
    const asnMaps = (await db.wmsAsnMap.findMany({ where: { sourceId: { in: ids } }, select: { id: true } })).map((a) => a.id)
    const orders = (await db.salesOrder.findMany({ where: { orderNumber: { startsWith: run } }, select: { id: true } })).map((o) => o.id)
    await db.activityLog.deleteMany({ where: { OR: [{ entityId: { in: [...products, ...movements, ...ids, ...asnMaps] } }, { tag: 'sync' }] } })
    await db.shoppingSyncLog.deleteMany({ where: { entityId: { in: products } } })
    await db.wmsMutationEvent.deleteMany({ where: { entityId: { in: asnMaps } } })
    await db.wmsSyncLog.deleteMany({ where: byProduct })
    await db.wmsSyncJob.deleteMany({ where: { connector: 'mintsoft', type: 'ASN_CREATE' } })
    await db.wmsAsnPushAttempt.deleteMany({ where: { sourceId: { in: ids } } })
    await db.wmsAsnLineMap.deleteMany({ where: { asnMapId: { in: asnMaps } } })
    await db.wmsAsnMap.deleteMany({ where: { id: { in: asnMaps } } })
    await db.orderAllocation.deleteMany({ where: { orderId: { in: orders } } })
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: orders } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orders } } })
    await db.cogsEntry.deleteMany({ where: { movementId: { in: movements } } })
    await db.costLayerSourceLine.deleteMany({ where: { costLayer: byProduct } })
    await db.costLayer.deleteMany({ where: byProduct })
    await db.stockMovement.deleteMany({ where: byProduct })
    await db.stockTransferLine.deleteMany({ where: { transferId: { in: ids } } })
    await db.stockTransfer.deleteMany({ where: { id: { in: ids } } })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.wmsProductLink.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { id: { in: products } } })
    await db.externalWmsBinding.deleteMany({ where: { externalWarehouseId: { in: ['7001', '7002'] } } })
    await db.wmsConnection.deleteMany({ where: { label: { startsWith: run } } })
    await db.warehouse.deleteMany({ where: { code: { startsWith: run } } })
    await db.warehouse.updateMany({ where: { id: { in: otherRestock } }, data: { active: true } })
    await db.externalWmsBinding.updateMany({ where: { id: { in: otherBindings } }, data: { active: true } })
    await db.setting.deleteMany({ where: { key: { in: Object.keys(settings) } } })
    for (const row of before) await db.setting.create({ data: { key: row.key, value: row.value } })
    restoreOutboundGrants()
    await fx.restore()
  })

  const device = await mkDevice({ requirePin: true, suffix: 'Par' })
  const finance = await mkDevice({ role: 'FINANCE', requirePin: false })
  const restock = await mkWarehouse('rst', { type: 'RESTOCK' })
  const threePl = await mkWarehouse('3pl')
  // The connector's configuration is the OLDEST connection row, and other files may leave one behind.
  const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `${run} wms`, baseUrl: BASE_URL, createdAt: new Date(0) } })
  const binding = await db.externalWmsBinding.create({ data: { connectionId: connection.id, connector: 'mintsoft', warehouseId: threePl.id, externalWarehouseId: '7001', active: true } })
  const admin = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } } as never
  const asIms = <T,>(fn: () => Promise<T>) => runAsMobilePrincipal(admin, fn)

  let linkNumber = Math.floor(Math.random() * 1_000_000) * 100
  const mkGoods = async (suffix: string, qty: number, options: { reserved?: number; linked?: boolean } = {}) => {
    const product = await mkProduct(suffix, { warehouseId: restock.id, qty, reserved: options.reserved }, { barcode: `${run}-${suffix}` })
    if (options.linked !== false) await db.wmsProductLink.create({ data: { productId: product.id, connector: 'mintsoft', externalProductId: String(++linkNumber) } })
    return product
  }

  const put = (productId: string, qty: number, expectedQty: number, extra: { token?: string; requestId?: string } = {}) =>
    call(lines.PUT, extra.token ?? device.token, { method: 'PUT', params: { productId }, body: { requestId: extra.requestId ?? randomUUID(), qty, expectedQty } })
  const getView = async () => {
    const res = await call(view.GET, device.token)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    return res.body
  }
  const openDrafts = () => db.stockTransfer.findMany({ where: { parcelOpenKey: `${restock.id}:${threePl.id}` }, include: { lines: true } })
  const shownLines = async () => ((await getView()).parcel?.lines ?? []).map((l: any) => ({ productId: l.productId, qty: Number(l.qty) }))
  const dispatchBody = async (extra: Record<string, unknown> = {}) => {
    const parcel = (await getView()).parcel
    return { requestId: randomUUID(), parcelId: parcel.id, lines: await shownLines(), ...extra }
  }
  const post = (body: Record<string, unknown>) => call(dispatch.POST, device.token, { body })
  const retry = (id: string, token = device.token) => call(notice.POST, token, { params: { id }, body: { requestId: randomUUID() } })
  /** Empties the open parcel, so each part starts with none packed. */
  const clear = async () => {
    for (const line of (await getView()).parcel?.lines ?? []) assert.equal((await put(line.productId, 0, Number(line.qty))).status, 200)
  }

  await t.test('meta.parcel: Restock to the 3PL, null whenever a notice could not or may not be sent', async () => {
    const parcelOf = async (token = device.token) => (await call(meta.GET, token)).body.parcel
    const ref = (w: { id: string; code: string; name: string }) => ({ id: w.id, code: w.code, name: w.name })
    assert.deepEqual(await parcelOf(), { from: ref(restock), to: ref(threePl) })
    assert.equal(await parcelOf(finance.token), null)

    const isNull = async (why: string, change: () => Promise<unknown>, undo: () => Promise<unknown>) => {
      await change()
      try {
        assert.equal(await parcelOf(), null, why)
      } finally {
        await undo()
      }
    }
    await isNull('no write grant', async () => setOutboundGrant('MINTSOFT_WRITE_ALLOWED', undefined), async () => setOutboundGrant('MINTSOFT_WRITE_ALLOWED', `${BASE_URL}|${CLIENT_ID}`))
    await isNull('grant for another destination', async () => setOutboundGrant('MINTSOFT_WRITE_ALLOWED', `https://other.example.invalid|${CLIENT_ID}`), async () => setOutboundGrant('MINTSOFT_WRITE_ALLOWED', `${BASE_URL}|${CLIENT_ID}`))
    await isNull('plugin off', () => setSetting(INTEGRATION_PLUGIN_SETTING_KEYS.mintsoft, 'false'), () => setSetting(INTEGRATION_PLUGIN_SETTING_KEYS.mintsoft, 'true'))
    await isNull('no webhook secret', () => setSetting('mintsoft_webhook_secret', ''), () => setSetting('mintsoft_webhook_secret', 'webhook-secret'))
    await isNull('binding off', () => db.externalWmsBinding.update({ where: { id: binding.id }, data: { active: false } }), () => db.externalWmsBinding.update({ where: { id: binding.id }, data: { active: true } }))
    await isNull('no Restock', () => db.warehouse.update({ where: { id: restock.id }, data: { active: false } }), () => db.warehouse.update({ where: { id: restock.id }, data: { active: true } }))
    let second = ''
    await isNull('two Restock', async () => { second = (await mkWarehouse('rst2', { type: 'RESTOCK' })).id }, () => db.warehouse.update({ where: { id: second }, data: { active: false } }))
    let secondBinding = ''
    await isNull('two 3PL warehouses', async () => {
      const other = await mkWarehouse('3pl2')
      secondBinding = (await db.externalWmsBinding.create({ data: { connectionId: connection.id, connector: 'mintsoft', warehouseId: other.id, externalWarehouseId: '7002', active: true } })).id
    }, () => db.externalWmsBinding.delete({ where: { id: secondBinding } }))

    // With no route the screen offers nothing and writes are refused.
    setOutboundGrant('MINTSOFT_WRITE_ALLOWED', undefined)
    const p = await mkGoods('noroute', 3)
    assert.deepEqual([(await getView()).parcel, (await getView()).stock], [null, []])
    const refusedPut = await put(p.id, 1, 0)
    assert.deepEqual([refusedPut.status, refusedPut.body.error.code], [422, 'refused'])
    setOutboundGrant('MINTSOFT_WRITE_ALLOWED', `${BASE_URL}|${CLIENT_ID}`)
    assert.equal((await openDrafts()).length, 0)
    assert.equal((await call(view.GET, finance.token)).status, 403)
    assert.equal((await put(p.id, 1, 0, { token: finance.token })).status, 403)
  })

  await t.test('PUT: the rules in order, whole units, and what is refused; an ordinary IMS draft is never picked up', async () => {
    const p = await mkGoods('put', 10, { reserved: 2 })
    const unlinked = await mkGoods('nolink', 4, { linked: false })
    const ordinary = await asIms(() => transfers.createTransfer(restock.id, threePl.id, [{ productId: p.id, sku: 'x', productName: 'x', qty: 1 }]))
    assert.ok(ordinary.success, ordinary.message)
    assert.equal((await getView()).parcel, null)

    const requestId = randomUUID()
    const first = await put(p.id, 3, 0, { requestId })
    assert.deepEqual([first.status, first.body], [200, { requestId, qty: '3' }])
    let [draft] = await openDrafts()
    assert.notEqual(draft.id, ordinary.transfer!.id)
    assert.deepEqual([draft.scannerParcel, draft.status, draft.lines.length], [true, 'DRAFT', 1])
    assert.equal(await qtyAt(p.id, restock.id), 10)

    const viewed = await getView()
    assert.deepEqual(keys(viewed.parcel), ['id', 'lines', 'reference'])
    assert.deepEqual(keys(viewed.parcel.lines[0]), ['barcode', 'imageUrl', 'name', 'productId', 'qty', 'sku'])
    assert.deepEqual(viewed.parcel.lines.map((l: any) => l.qty), ['3'])
    const row = viewed.stock.find((s: any) => s.productId === p.id)
    assert.deepEqual(keys(row), ['available', 'barcode', 'imageUrl', 'name', 'productId', 'qty', 'sku'])
    assert.deepEqual([row.qty, row.available], ['10', '5']) // 10 on hand, 2 reserved, 3 packed

    // Already that figure: 200 and nothing written when the caller was shown it, 409 changed when it was shown another.
    assert.equal((await put(p.id, 3, 3)).status, 200)
    const stale = await put(p.id, 3, 99)
    assert.deepEqual([stale.status, stale.body.error.code], [409, 'changed'])
    assert.equal((await openDrafts())[0].lines.length, 1)
    // Another figure than shown: 409 changed, nothing written. So a late repeat cannot undo a newer figure.
    assert.equal((await put(p.id, 5, 3)).status, 200)
    const late = await put(p.id, 3, 0, { requestId })
    assert.deepEqual([late.status, late.body.error.code], [409, 'changed'])
    assert.equal(Number((await openDrafts())[0].lines[0].qty), 5)

    const fraction = await put(p.id, 5.5, 5)
    assert.deepEqual([fraction.status, fraction.body.error.code], [422, 'refused'])
    assert.equal((await put('nope', 1, 0)).status, 404)
    const short = await put(p.id, 9, 5)
    assert.equal(short.status, 422)
    assert.match(short.body.error.message, /only 8 /)
    const noLink = await put(unlinked.id, 1, 0)
    assert.equal(noLink.status, 422)
    assert.ok(noLink.body.error.message.includes(unlinked.sku))
    assert.equal(Number((await openDrafts())[0].lines[0].qty), 5)

    // Fewer is always allowed, also when the stock has gone meanwhile; 0 takes the line out.
    await db.stockLevel.update({ where: { productId_warehouseId: { productId: p.id, warehouseId: restock.id } }, data: { reservedQty: 10 } })
    assert.equal((await put(p.id, 4, 5)).status, 200)
    assert.equal((await put(p.id, 0, 4)).status, 200)
    await db.stockLevel.update({ where: { productId_warehouseId: { productId: p.id, warehouseId: restock.id } }, data: { reservedQty: 2 } })
    ;[draft] = await openDrafts()
    assert.equal(draft.lines.length, 0)
    assert.equal((await getView()).parcel, null)
    assert.equal(await db.stockTransferLine.count({ where: { transferId: ordinary.transfer!.id } }), 1)
  })

  await t.test('two scanners at once: one draft, and the same line is taken once', async () => {
    await db.stockTransfer.updateMany({ where: { parcelOpenKey: { not: null } }, data: { parcelOpenKey: null, scannerParcel: false, status: 'CANCELLED' } })
    for (let round = 0; round < 4; round++) {
      const a = await mkGoods(`race-a${round}`, 5)
      const b = await mkGoods(`race-b${round}`, 5)
      const results = await Promise.all([put(a.id, 1, 0), put(b.id, 2, 0)])
      assert.deepEqual(results.map((r) => r.status), [200, 200], JSON.stringify(results.map((r) => r.body)))
      const drafts = await openDrafts()
      assert.equal(drafts.length, 1)
      assert.deepEqual(drafts[0].lines.map((l) => Number(l.qty)).sort(), [1, 2])
      const same = await Promise.all([put(a.id, 3, 1), put(a.id, 4, 1)])
      assert.deepEqual(same.map((r) => r.status).sort(), [200, 409], JSON.stringify(same.map((r) => r.body)))
      assert.equal(Number((await openDrafts())[0].lines.find((l) => l.productId === a.id)!.qty), same[0].status === 200 ? 3 : 4)
      await asIms(() => transfers.cancelTransfer(drafts[0].id))
    }
  })

  const storedQty = async (productId: string) => (await openDrafts())[0]?.lines.filter((l) => l.productId === productId).reduce((sum, l) => sum + Number(l.qty), 0) ?? 0
  const saveLogs = (productId: string) => db.activityLog.count({ where: { entityId: productId, action: 'parcel_line_set' } })
  const answer = (res: Awaited<ReturnType<typeof put>>) => [res.status, res.body.error?.code ?? res.body.qty]

  await t.test('two scanners each adding a unit: one is told the parcel changed, at once or one after the other', async () => {
    const p = await mkGoods('both', 30)
    assert.equal((await put(p.id, 2, 0)).status, 200)
    for (let shown = 2; shown < 8; shown++) {
      const results = await Promise.all([put(p.id, shown + 1, shown), put(p.id, shown + 1, shown)])
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409], JSON.stringify(results.map((r) => r.body)))
      assert.equal(results.find((r) => r.status === 409)!.body.error.code, 'changed')
      assert.equal(await storedQty(p.id), shown + 1)
    }
    assert.equal((await put(p.id, 9, 8)).status, 200)
    assert.deepEqual(answer(await put(p.id, 9, 8)), [409, 'changed'])
    assert.equal(await storedQty(p.id), 9)
    await clear()
  })

  await t.test('the same requestId again: success, nothing written twice, and never applied again', async () => {
    const p = await mkGoods('repeat', 30)
    const other = await mkGoods('repeat2', 30)
    const first = randomUUID()
    // The same request twice at once, the first one also making the parcel.
    const both = await Promise.all([put(p.id, 2, 0, { requestId: first }), put(p.id, 2, 0, { requestId: first })])
    assert.deepEqual(both.map(answer), [[200, '2'], [200, '2']])
    assert.deepEqual([(await openDrafts()).length, await storedQty(p.id), await saveLogs(p.id)], [1, 2, 1])
    assert.deepEqual(answer(await put(p.id, 2, 0, { requestId: first })), [200, '2'])
    assert.equal(await saveLogs(p.id), 1)

    // Other content, another product, or another kind of write under the same id.
    for (const res of [await put(p.id, 3, 0, { requestId: first }), await put(p.id, 2, 1, { requestId: first }), await put(other.id, 2, 0, { requestId: first })]) {
      assert.deepEqual(answer(res), [409, 'conflict'])
    }
    const move = await call(moves.POST, device.token, { body: { requestId: first, productId: p.id, qty: 1, fromWarehouseId: restock.id, toWarehouseId: threePl.id } })
    assert.deepEqual([move.status, move.body.error.code], [409, 'conflict'])
    const spent = await dispatchBody({ requestId: first })
    assert.deepEqual([(await post(spent)).status, (await openDrafts())[0].status], [409, 'DRAFT'])

    // Removed: the removal repeats; the older save is superseded and is not put back.
    const removal = randomUUID()
    assert.deepEqual(answer(await put(p.id, 0, 2, { requestId: removal })), [200, '0'])
    assert.deepEqual(answer(await put(p.id, 0, 2, { requestId: removal })), [200, '0'])
    assert.deepEqual(answer(await put(p.id, 2, 0, { requestId: first })), [409, 'changed'])
    assert.deepEqual([await storedQty(p.id), await saveLogs(p.id)], [0, 2])
    assert.deepEqual(answer(await put(p.id, 0, 2)), [409, 'changed'])

    // The repeat is answered also while the API is off.
    await fx.setSwitch(false)
    assert.deepEqual(answer(await put(p.id, 0, 2, { requestId: removal })), [200, '0'])
    await fx.setSwitch(true)
  })

  await t.test('two first scans at the same moment make one parcel with one unit', async () => {
    for (let round = 0; round < 6; round++) {
      await db.stockTransfer.updateMany({ where: { parcelOpenKey: { not: null } }, data: { parcelOpenKey: null, scannerParcel: false, status: 'CANCELLED' } })
      const p = await mkGoods(`first-${round}`, 5)
      const results = await Promise.all([put(p.id, 1, 0), put(p.id, 1, 0)])
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409], JSON.stringify(results.map((r) => r.body)))
      assert.deepEqual([(await openDrafts()).length, await storedQty(p.id)], [1, 1])
    }
    await clear()
  })

  await t.test('an IMS edit, a dispatch or a cancel in between: a repeat claims success only for the figure still there', async () => {
    const p = await mkGoods('between', 30)
    const id = randomUUID()
    assert.equal((await put(p.id, 3, 0, { requestId: id })).status, 200)
    const edit = async (qty: number) => {
      const [draft] = await openDrafts()
      const res = await asIms(() => transfers.updateTransferDraft(draft.id, restock.id, threePl.id, [{ productId: p.id, sku: 'x', productName: 'x', qty }]))
      assert.ok(res.success, res.message)
    }
    await edit(5)
    assert.deepEqual(answer(await put(p.id, 3, 0, { requestId: id })), [409, 'changed'])
    assert.equal(await storedQty(p.id), 5)
    await edit(3)
    assert.deepEqual(answer(await put(p.id, 3, 0, { requestId: id })), [200, '3'])

    const [sentDraft] = await openDrafts()
    assert.ok((await asIms(() => transfers.dispatchTransfer(sentDraft.id))).success)
    assert.deepEqual(answer(await put(p.id, 3, 0, { requestId: id })), [200, '3'])
    assert.equal((await openDrafts()).length, 0)

    const next = randomUUID()
    assert.equal((await put(p.id, 2, 0, { requestId: next })).status, 200)
    const [cancelled] = await openDrafts()
    assert.ok((await asIms(() => transfers.cancelTransfer(cancelled.id))).success)
    assert.deepEqual(answer(await put(p.id, 2, 0, { requestId: next })), [200, '2'])
    assert.equal((await openDrafts()).length, 0)
  })

  await t.test('a repeat of an applied save whose figure changed says it was saved; a new save from an old figure does not', async () => {
    const p = await mkGoods('saved', 30)
    const id = randomUUID()
    assert.equal((await put(p.id, 3, 0, { requestId: id })).status, 200)
    assert.equal((await put(p.id, 4, 3)).status, 200)
    const saidSaved = async () => {
      const res = await put(p.id, 3, 0, { requestId: id })
      assert.deepEqual([res.status, res.body.error], [409, { code: 'changed', message: 'Your change was saved, but the parcel has changed since. Look again.', saved: true }])
    }
    await saidSaved()
    const refused = await put(p.id, 3, 0)
    assert.deepEqual([refused.body.error.code, 'saved' in refused.body.error], ['changed', false])
    assert.match(refused.body.error.message, /Nothing was done/)
    // Changed, then dispatched: still the figure that left, not the one of the repeat.
    const [draft] = await openDrafts()
    assert.ok((await asIms(() => transfers.dispatchTransfer(draft.id))).success)
    await saidSaved()
    assert.equal((await openDrafts()).length, 0)
  })

  await t.test('a removal repeated after a new parcel holds the product answers for the old parcel only', async () => {
    const p = await mkGoods('removed', 30)
    const removal = randomUUID()
    assert.equal((await put(p.id, 2, 0)).status, 200)
    assert.equal((await put(p.id, 0, 2, { requestId: removal })).status, 200)
    const [old] = await openDrafts()
    assert.ok((await asIms(() => transfers.cancelTransfer(old.id))).success)
    assert.equal((await put(p.id, 5, 0)).status, 200)
    assert.deepEqual(answer(await put(p.id, 0, 2, { requestId: removal })), [200, '0'])
    assert.equal(await storedQty(p.id), 5)
    await clear()
  })

  await t.test('an unknown product is 404 also when both figures are 0, and nothing is remembered', async () => {
    const p = await mkGoods('known', 5)
    assert.equal((await put(p.id, 1, 0)).status, 200)
    const id = randomUUID()
    assert.deepEqual(answer(await put('nope', 0, 0, { requestId: id })), [404, 'not_found'])
    assert.equal(await db.parcelLineSave.count({ where: { requestId: id } }), 0)
    await clear()
  })

  await t.test('IMS pages: dispatch, cancel and a change of warehouses all end the open parcel', async () => {
    const p = await mkGoods('pages', 20)
    const start = async () => {
      assert.equal((await put(p.id, 2, 0)).status, 200)
      return (await openDrafts())[0]
    }
    const cancelled = await start()
    assert.ok((await asIms(() => transfers.cancelTransfer(cancelled.id))).success)
    assert.equal((await db.stockTransfer.findUniqueOrThrow({ where: { id: cancelled.id } })).parcelOpenKey, null)

    const dispatched = await start()
    assert.notEqual(dispatched.id, cancelled.id)
    const res = await asIms(() => transfers.dispatchTransfer(dispatched.id))
    assert.ok(res.success, res.message)
    const row = await db.stockTransfer.findUniqueOrThrow({ where: { id: dispatched.id } })
    assert.deepEqual([row.parcelOpenKey, row.scannerParcel], [null, true])
    // Sent from the IMS pages: listed as not confirmed, and Try again sends its notice.
    assert.equal((await getView()).sent.find((s: any) => s.id === dispatched.id).notice, 'MISSING')
    assert.equal((await retry(dispatched.id)).body.notice, 'SENT')

    const moved = await start()
    const elsewhere = await mkWarehouse('elsewhere')
    const edited = await asIms(() => transfers.updateTransferDraft(moved.id, restock.id, elsewhere.id, [{ productId: p.id, sku: 'x', productName: 'x', qty: 2 }]))
    assert.ok(edited.success, edited.message)
    const after = await db.stockTransfer.findUniqueOrThrow({ where: { id: moved.id } })
    assert.deepEqual([after.parcelOpenKey, after.scannerParcel], [null, false])
    assert.equal((await getView()).parcel, null)
    // The same warehouses: it stays the parcel, and the scanner is told the content changed.
    const kept = await start()
    const shown = await dispatchBody()
    assert.ok((await asIms(() => transfers.updateTransferDraft(kept.id, restock.id, threePl.id, [{ productId: p.id, sku: 'x', productName: 'x', qty: 4 }]))).success)
    assert.equal((await openDrafts())[0].id, kept.id)
    const stale = await post(shown)
    assert.deepEqual([stale.status, stale.body.error.code], [409, 'changed'])
    assert.equal(await qtyAt(p.id, restock.id), 18)
    await clear()
  })

  await t.test('dispatch refusals: nothing moves', async () => {
    const p = await mkGoods('refuse', 5)
    assert.equal((await put(p.id, 4, 0)).status, 200)
    const [draft] = await openDrafts()
    const refusedWith = async (pattern: RegExp, extra: Record<string, unknown> = {}) => {
      const res = await post({ requestId: randomUUID(), parcelId: draft.id, lines: [{ productId: p.id, qty: 4 }], ...extra })
      assert.deepEqual([res.status, res.body.error?.code], [422, 'refused'], JSON.stringify(res.body))
      assert.match(res.body.error.message, pattern)
      assert.equal((await db.stockTransfer.findUniqueOrThrow({ where: { id: draft.id } })).status, 'DRAFT')
    }
    const setLevel = (data: { quantity?: number; reservedQty?: number }) =>
      db.stockLevel.update({ where: { productId_warehouseId: { productId: p.id, warehouseId: restock.id } }, data })
    await setLevel({ reservedQty: 2 })
    await refusedWith(/reserved for an order\. Release it/)
    await setLevel({ reservedQty: 0, quantity: 3 })
    await refusedWith(/no longer has 4 /)
    await setLevel({ quantity: 5 })
    const link = await db.wmsProductLink.findFirstOrThrow({ where: { productId: p.id } })
    await db.wmsProductLink.delete({ where: { id: link.id } })
    await refusedWith(/does not know/)
    await db.wmsProductLink.create({ data: { productId: p.id, connector: 'mintsoft', externalProductId: link.externalProductId } })
    await db.stockTransfer.update({ where: { id: draft.id }, data: { skipWmsGoodsIn: true } })
    await refusedWith(/no goods-in notice/)
    await db.stockTransfer.update({ where: { id: draft.id }, data: { skipWmsGoodsIn: false } })
    // The dispatch's own rule (stock without cost layers) is a refusal with its text, and nothing is half booked.
    const layer = await db.costLayer.findFirstOrThrow({ where: { productId: p.id } })
    await db.costLayer.update({ where: { id: layer.id }, data: { remainingQty: 1 } })
    await refusedWith(/cost layers/)
    await db.costLayer.update({ where: { id: layer.id }, data: { remainingQty: 5 } })
    setOutboundGrant('MINTSOFT_WRITE_ALLOWED', undefined)
    await refusedWith(/not available/)
    setOutboundGrant('MINTSOFT_WRITE_ALLOWED', `${BASE_URL}|${CLIENT_ID}`)

    const ordinary = await asIms(() => transfers.createTransfer(restock.id, threePl.id, [{ productId: p.id, sku: 'x', productName: 'x', qty: 1 }]))
    const picked = await post({ requestId: randomUUID(), parcelId: ordinary.transfer!.id, lines: [{ productId: p.id, qty: 1 }] })
    assert.deepEqual([picked.status, picked.body.error.code], [409, 'changed'])
    assert.equal((await post({ requestId: randomUUID(), parcelId: 'nope', lines: [{ productId: p.id, qty: 1 }] })).status, 404)
    const other = await post({ requestId: randomUUID(), parcelId: draft.id, lines: [{ productId: p.id, qty: 3 }] })
    assert.deepEqual([other.status, other.body.error.code], [409, 'changed'])
    for (const bad of [{ carrier: 'x'.repeat(61) }, { trackingNumber: 'x'.repeat(101) }, { lines: [] }]) {
      assert.equal((await post({ requestId: randomUUID(), parcelId: draft.id, lines: [{ productId: p.id, qty: 4 }], ...bad })).status, 400)
    }
    const byFinance = await call(dispatch.POST, finance.token, { body: { requestId: randomUUID(), parcelId: draft.id, lines: [{ productId: p.id, qty: 4 }] } })
    assert.equal(byFinance.status, 403)
    assert.equal(await qtyAt(p.id, restock.id), 5)
    assert.equal(sent.filter((b) => b.POReference === draft.reference).length, 0)
    await clear()
  })

  const sentFor = (reference: string) => sent.filter((body) => body.POReference === reference)

  await t.test('dispatch: stock leaves, one notice, a repeat sends nothing, the id is spent', async () => {
    const p = await mkGoods('send', 10)
    assert.equal((await put(p.id, 3, 0)).status, 200)
    const body = await dispatchBody({ carrier: `  ${'c'.repeat(60)}  `, trackingNumber: ' TRACK-1 ' })
    const res = await post(body)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    const row = await db.stockTransfer.findUniqueOrThrow({ where: { id: body.parcelId as string } })
    assert.deepEqual(res.body, { requestId: body.requestId, reference: row.reference, notice: 'SENT', message: null })
    assert.deepEqual([row.status, row.parcelOpenKey, row.courier, row.trackingNumber], ['IN_TRANSIT', null, 'c'.repeat(60), 'TRACK-1'])
    assert.equal(await qtyAt(p.id, restock.id), 7)
    assert.equal(sentFor(row.reference).length, 1)
    assert.match(sentFor(row.reference)[0].SupplierNotes, /Carrier: c{60}/)
    assert.equal(sentFor(row.reference)[0].Items[0].Quantity, 3)

    assert.deepEqual((await post(body)).body, res.body)
    assert.equal(sentFor(row.reference).length, 1)
    assert.equal(await qtyAt(p.id, restock.id), 7)
    // Already there: SENT, nothing sent. Also for a role that may not send (nothing is done for it).
    assert.deepEqual((await retry(row.id)).body.notice, 'SENT')
    assert.equal(sentFor(row.reference).length, 1)

    for (const otherContent of [{ trackingNumber: 'TRACK-2' }, { carrier: null }, { lines: [{ productId: p.id, qty: 2 }] }, { parcelId: 'nope' }]) {
      const conflict = await post({ ...body, ...otherContent })
      assert.deepEqual([conflict.status, conflict.body.error.code], [409, 'conflict'], JSON.stringify(otherContent))
    }
    const move = await call(moves.POST, device.token, { body: { requestId: body.requestId, productId: p.id, qty: 1, fromWarehouseId: restock.id, toWarehouseId: threePl.id } })
    assert.equal(move.status, 409)

    // While the API is off the dispatch that was done is still acknowledged.
    await fx.setSwitch(false)
    assert.deepEqual((await post(body)).body, res.body)
    await fx.setSwitch(true)

    const listed = (await getView()).sent.find((s: any) => s.id === row.id)
    assert.deepEqual(keys(listed), ['dispatchedAt', 'id', 'message', 'notice', 'reference', 'units'])
    assert.deepEqual([listed.units, listed.notice, listed.message], ['3', 'SENT', null])
  })

  await t.test('a refused notice: the parcel stays sent, MISSING, a repeat never sends, Try again sends once', async () => {
    const p = await mkGoods('missing', 4)
    assert.equal((await put(p.id, 2, 0)).status, 200)
    const body = await dispatchBody()
    createMode = 'reject'
    const res = await post(body)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.notice, 'MISSING')
    assert.match(res.body.message, /The warehouse refuses this delivery/)
    assert.equal(await qtyAt(p.id, restock.id), 2)
    const reference = res.body.reference
    assert.equal(sentFor(reference).length, 1)
    createMode = 'ok'
    // A repeat answers the present state and never starts the notice (also after a crash before it was started).
    assert.deepEqual((await post(body)).body, res.body)
    await db.stockTransfer.update({ where: { id: body.parcelId as string }, data: { parcelNoticeError: null } })
    const afterCrash = await post(body)
    assert.deepEqual([afterCrash.body.notice, afterCrash.body.message], ['MISSING', 'The notice has not been confirmed by the 3PL.'])
    assert.equal(sentFor(reference).length, 1)

    const off = await retry(body.parcelId as string, finance.token)
    assert.equal(off.status, 403)
    setOutboundGrant('MINTSOFT_WRITE_ALLOWED', undefined)
    const held = await retry(body.parcelId as string)
    assert.deepEqual([held.status, held.body.notice], [200, 'MISSING'])
    assert.match(held.body.message, /not allowed to write/)
    setOutboundGrant('MINTSOFT_WRITE_ALLOWED', `${BASE_URL}|${CLIENT_ID}`)
    assert.equal(sentFor(reference).length, 1)

    const sentNow = await retry(body.parcelId as string)
    assert.deepEqual([sentNow.status, sentNow.body.notice, sentNow.body.message], [200, 'SENT', null])
    assert.equal(sentFor(reference).length, 2)
    assert.equal((await retry(body.parcelId as string)).body.notice, 'SENT')
    assert.equal(sentFor(reference).length, 2)
  })

  await t.test('a lost answer: not confirmed, and Try again adopts the notice the 3PL has', async () => {
    const p = await mkGoods('lost', 4)
    assert.equal((await put(p.id, 2, 0)).status, 200)
    const body = await dispatchBody()
    createMode = 'lose-answer'
    const res = await post(body)
    createMode = 'ok'
    assert.deepEqual([res.status, res.body.notice], [200, 'MISSING'], JSON.stringify(res.body))
    assert.equal(asns.filter((a) => a.reference === res.body.reference).length, 1)
    const again = await retry(body.parcelId as string)
    assert.deepEqual([again.body.notice, again.body.message], ['SENT', null])
    assert.equal(sentFor(res.body.reference).length, 1)
    assert.equal(asns.filter((a) => a.reference === res.body.reference).length, 1)
  })

  await t.test('two Try again at once send one notice; a running one is MISSING', async () => {
    const p = await mkGoods('twice', 4)
    assert.equal((await put(p.id, 1, 0)).status, 200)
    const body = await dispatchBody()
    createMode = 'reject'
    const res = await post(body)
    createMode = 'ok'
    createDelayMs = 500
    const results = await Promise.all([retry(body.parcelId as string), retry(body.parcelId as string)])
    createDelayMs = 0
    assert.equal(sentFor(res.body.reference).length, 2, 'the rejected first try and exactly one more')
    assert.deepEqual(results.map((r) => r.status), [200, 200])
    assert.ok(results.some((r) => r.body.notice === 'SENT'))
    assert.equal((await retry(body.parcelId as string)).body.notice, 'SENT')

    // Try again while the create is on the wire: it does not send, and does not claim SENT.
    assert.equal((await put(p.id, 1, 0)).status, 200)
    const next = await dispatchBody()
    createDelayMs = 1500
    const running = post(next)
    while (!sent.some((b) => b.POReference && b.Items[0].SKU === p.sku && b.POReference !== res.body.reference)) await new Promise((r) => setTimeout(r, 20))
    const during = await retry(next.parcelId as string)
    createDelayMs = 0
    assert.equal(during.body.notice, 'MISSING', JSON.stringify(during.body))
    const done = await running
    assert.equal(done.body.notice, 'SENT')
    assert.equal(sentFor(done.body.reference).length, 1)
  })

  await t.test('Try again: only for a scanner parcel', async () => {
    const p = await mkGoods('only', 4)
    const ordinary = await asIms(() => transfers.createTransfer(restock.id, threePl.id, [{ productId: p.id, sku: 'x', productName: 'x', qty: 1 }]))
    assert.ok((await asIms(() => transfers.dispatchTransfer(ordinary.transfer!.id))).success)
    assert.equal((await retry(ordinary.transfer!.id)).status, 404)
    assert.equal((await retry('nope')).status, 404)
    assert.equal((await put(p.id, 1, 0)).status, 200)
    const [draft] = await openDrafts()
    const early = await retry(draft.id)
    assert.deepEqual([early.status, early.body.notice], [200, 'MISSING'])
    assert.equal(sentFor(draft.reference).length, 0)
    await clear()
  })

  await t.test('a dispatch racing a scanner PUT or an IMS edit never sends what was not shown', async () => {
    for (let round = 0; round < 8; round++) {
      const p = await mkGoods(`versus-${round}`, 10)
      await clear()
      assert.equal((await put(p.id, 2, 0)).status, 200)
      const body = await dispatchBody()
      const parcelId = body.parcelId as string
      const rival = round % 2 === 0
        ? () => put(p.id, 5, 2)
        : () => asIms(() => transfers.updateTransferDraft(parcelId, restock.id, threePl.id, [{ productId: p.id, sku: 'x', productName: 'x', qty: 5 }]))
      const pair = round % 4 < 2
        ? await Promise.all([post(body), rival()])
        : (await Promise.all([rival(), post(body)])).reverse()
      const res = pair[0] as Awaited<ReturnType<typeof post>>
      const row = await db.stockTransfer.findUniqueOrThrow({ where: { id: parcelId }, include: { lines: true } })
      if (res.status === 200) {
        assert.equal(row.status, 'IN_TRANSIT')
        assert.deepEqual(row.lines.map((l) => Number(l.qty)), [2], 'what left is what was shown')
        assert.equal(await qtyAt(p.id, restock.id), 8)
      } else {
        assert.deepEqual([res.status, res.body.error.code], [409, 'changed'], JSON.stringify(res.body))
        assert.equal(row.status, 'DRAFT')
        assert.equal(await qtyAt(p.id, restock.id), 10)
      }
    }
    await clear()
  })

  await t.test('sent: the last five, and every older one still missing its notice', async () => {
    const p = await mkGoods('list', 30)
    const send = async (mode: typeof createMode) => {
      assert.equal((await put(p.id, 1, 0)).status, 200)
      const body = await dispatchBody()
      createMode = mode
      const res = await post(body)
      createMode = 'ok'
      assert.equal(res.status, 200, JSON.stringify(res.body))
      return body.parcelId as string
    }
    const oldMissing = await send('reject')
    const oldSent = await send('ok')
    const recent: string[] = []
    for (let i = 0; i < 5; i++) recent.unshift(await send('ok'))
    const listed = (await getView()).sent
    const mine = [...recent, oldMissing, oldSent]
    assert.deepEqual(listed.map((s: any) => s.id).filter((id: string) => mine.includes(id)), [...recent, oldMissing])
    assert.deepEqual(listed.slice(0, 5).map((s: any) => s.id), recent)
    assert.ok(listed.slice(5).every((s: any) => s.notice === 'MISSING'))
    // A cancelled dispatch is no parcel on its way.
    assert.equal((await put(p.id, 1, 0)).status, 200)
    const [draft] = await openDrafts()
    assert.ok((await asIms(() => transfers.dispatchTransfer(draft.id))).success)
    assert.ok((await getView()).sent.some((s: any) => s.id === draft.id))
    assert.ok((await asIms(() => transfers.cancelDispatchedTransfer(draft.id))).success)
    assert.ok(!(await getView()).sent.some((s: any) => s.id === draft.id))
  })
})
