/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * SCANNER API, RECEIVING A TRANSFER, against a real database (app/api/mobile/v1/transfers).
 *
 * More than is outstanding books nothing (the page cuts down instead); a repeated requestId answers before any refusal that
 * depends on state, books once, finishes the follow-up work, and is a conflict when the content differs.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

/** The follow-up work of a receipt, recorded instead of run. */
const allocated: string[][] = []
const synced: string[][] = []

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async (ids: string[]) => { synced.push([...ids].sort()) } } })
mock.module('@/lib/fulfillment/backorder-allocator', {
  namedExports: { allocateBackordersForProducts: async (ids: string[]) => { allocated.push([...ids].sort()); return { orderIds: [], allocated: 0, skipped: 0, errors: 0 } } },
})

const keys = (value: object) => Object.keys(value).sort()
const EXPECTED_KEYS = ['courier', 'dispatchedAt', 'from', 'id', 'linesOpen', 'reference', 'to', 'trackingNumber']

test('scanner API: receive transfer', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct, qtyAt, setSwitch } = fx
  const route = async (path: string) => import(`../../app/api/mobile/v1/${path}/route.ts`)
  const expected = await route('transfers/expected')
  const detail = await route('transfers/[id]')
  const receive = await route('transfers/[id]/receive')
  const meta = await route('meta')
  const moves = await route('moves')
  const actions = await import('../../app/actions/transfers.ts')
  const { runAsMobilePrincipal } = await import('@/lib/mobile/principal')

  const transferIds: string[] = []
  const bindingIds: string[] = []
  const connectionIds: string[] = []
  const asnIds: string[] = []
  t.after(async () => {
    const products = (await db.product.findMany({ where: { sku: { startsWith: run } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: products } }
    // The quick moves made above are transfers too.
    transferIds.push(...(await db.stockTransfer.findMany({ where: { fromWarehouse: { code: { startsWith: run } } }, select: { id: true } })).map((x) => x.id))
    await db.wmsAsnMap.deleteMany({ where: { id: { in: asnIds } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: transferIds } } })
    await db.costLayerSourceLine.deleteMany({ where: { costLayer: byProduct } })
    await db.costLayer.deleteMany({ where: byProduct })
    await db.stockMovement.deleteMany({ where: byProduct })
    await db.stockTransferLine.deleteMany({ where: { transferId: { in: transferIds } } })
    await db.stockTransfer.deleteMany({ where: { id: { in: transferIds } } })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { id: { in: products } } })
    await db.externalWmsBinding.deleteMany({ where: { id: { in: bindingIds } } })
    await db.wmsConnection.deleteMany({ where: { id: { in: connectionIds } } })
    await db.warehouse.deleteMany({ where: { code: { startsWith: run } } })
    await fx.restore()
  })

  const device = await mkDevice({ requirePin: true, suffix: 'Trf' })
  const admin = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } } as never
  const asIms = <T,>(fn: () => Promise<T>) => runAsMobilePrincipal(admin, fn)

  const gic = await mkWarehouse('gic')
  const mil = await mkWarehouse('mil')
  const rxt = await mkWarehouse('rxt')
  const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `${run} wms`, baseUrl: 'https://wms.example.invalid' } }) // wms-connector-boundary-ok: a test fixture row, not a core flow branch
  connectionIds.push(connection.id)
  const binding = await db.externalWmsBinding.create({
    data: { connectionId: connection.id, connector: 'mintsoft', warehouseId: mil.id, returnsWarehouseId: rxt.id, externalWarehouseId: `${run}-mil`, active: true }, // wms-connector-boundary-ok: a test fixture row, not a core flow branch
  })
  bindingIds.push(binding.id)

  let serial = 0
  /** A dispatched transfer of new products, one line per quantity. */
  const mkTransfer = async (qtys: number[], options: { from?: { id: string }; to?: { id: string } } = {}) => {
    serial += 1
    const from = options.from ?? rxt
    const to = options.to ?? gic
    const products = await Promise.all(qtys.map((qty, i) => mkProduct(`t${serial}-${i}`, { warehouseId: from.id, qty }, { barcode: `${run}-t${serial}-${i}` })))
    const created = await asIms(() => actions.createTransfer(from.id, to.id, products.map((p, i) => ({ productId: p.id, sku: p.sku, productName: p.name, qty: qtys[i] }))))
    assert.equal(created.success, true, created.message)
    const id = created.transfer!.id
    transferIds.push(id)
    const sent = await asIms(() => actions.dispatchTransfer(id))
    assert.equal(sent.success, true, sent.message)
    const lines = await db.stockTransferLine.findMany({ where: { transferId: id } })
    return { id, products, lineIds: products.map((p) => lines.find((l) => l.productId === p.id)!.id) }
  }
  const post = (id: string, body: unknown, token = device.token) => call(receive.POST, token, { body, params: { id } })
  const get = (id: string, token = device.token) => call(detail.GET, token, { params: { id } })
  const list = async () => ((await call(expected.GET, device.token)).body.items as any[]).filter((item) => transferIds.includes(item.id))
  const statusOf = async (id: string) => (await db.stockTransfer.findUniqueOrThrow({ where: { id } })).status
  const receivedOf = async (lineId: string) => Number((await db.stockTransferLine.findUniqueOrThrow({ where: { id: lineId } })).qtyReceived)
  const movements = (id: string) => db.stockMovement.count({ where: { referenceId: id, type: 'TRANSFER_IN' } })
  const followUps = () => { const n = [allocated.length, synced.length]; allocated.length = 0; synced.length = 0; return n }
  const error = (res: { status: number; body: any }) => [res.status, res.body.error?.code]

  await t.test('meta.transfers, the list and the detail have exactly the contracted keys, RXT2 as source', async () => {
    assert.equal((await call(meta.GET, device.token)).body.transfers, true)
    const first = await mkTransfer([5, 2])
    await db.stockTransfer.update({ where: { id: first.id }, data: { dispatchedAt: new Date('2026-01-01T10:00:00Z'), courier: 'DPD', trackingNumber: 'TRK1' } })
    const second = await mkTransfer([1])
    const items = await list()
    assert.deepEqual(items.map((i) => i.id), [first.id, second.id])
    assert.deepEqual(keys(items[0]), EXPECTED_KEYS)
    assert.deepEqual(items[0].from, { id: rxt.id, code: rxt.code, name: rxt.name })
    assert.deepEqual(items[0].to, { id: gic.id, code: gic.code, name: gic.name })
    assert.deepEqual([items[0].linesOpen, items[0].courier, items[0].trackingNumber, items[0].dispatchedAt], [2, 'DPD', 'TRK1', '2026-01-01T10:00:00.000Z'])

    const one = await get(first.id)
    assert.equal(one.status, 200, JSON.stringify(one.body))
    assert.deepEqual(keys(one.body), [...EXPECTED_KEYS, 'lines'].sort())
    assert.deepEqual(keys(one.body.lines[0]), ['barcode', 'id', 'imageUrl', 'name', 'productId', 'qtyOutstanding', 'qtySent', 'sku'])
    assert.deepEqual(one.body.lines.map((l: any) => [l.id, l.qtySent, l.qtyOutstanding, l.barcode]), [
      [first.lineIds[0], '5', '5', `${run}-t${serial - 1}-0`],
      [first.lineIds[1], '2', '2', `${run}-t${serial - 1}-1`],
    ])
    assert.deepEqual(error(await get('nope')), [404, 'not_found'])
    assert.deepEqual(error(await post('nope', { requestId: randomUUID(), lines: [{ lineId: 'x', qty: 1 }] })), [404, 'not_found'])
  })

  await t.test('several lines, in parts; a repeat of the completing receipt succeeds and books nothing more', async () => {
    const trf = await mkTransfer([5, 2, 3])
    followUps()
    const part = { requestId: randomUUID(), lines: [{ lineId: trf.lineIds[0], qty: 4 }, { lineId: trf.lineIds[1], qty: 2 }] }
    const first = await post(trf.id, part)
    assert.deepEqual([first.status, first.body], [200, { requestId: part.requestId, complete: false }])
    assert.deepEqual(followUps(), [1, 1])
    assert.equal(await statusOf(trf.id), 'IN_TRANSIT')
    assert.deepEqual([await qtyAt(trf.products[0].id, gic.id), await qtyAt(trf.products[1].id, gic.id), await qtyAt(trf.products[2].id, gic.id)], [4, 2, 0])
    assert.deepEqual((await get(trf.id)).body.lines.map((l: any) => l.qtyOutstanding), ['1', '0', '3'])
    assert.equal((await list()).find((i) => i.id === trf.id).linesOpen, 2)

    const rest = { requestId: randomUUID(), lines: [{ lineId: trf.lineIds[0], qty: 1 }, { lineId: trf.lineIds[2], qty: 3 }] }
    assert.deepEqual((await post(trf.id, rest)).body, { requestId: rest.requestId, complete: true })
    assert.equal(await statusOf(trf.id), 'RECEIVED')
    assert.equal(await movements(trf.id), 4)
    followUps()

    // The lost answer: the transfer is complete, the same request still answers success and does the follow-up work again.
    const again = await post(trf.id, rest)
    assert.deepEqual([again.status, again.body], [200, { requestId: rest.requestId, complete: true }])
    assert.deepEqual([allocated.length, synced.length], [1, 1])
    assert.deepEqual(synced[0], [trf.products[0].id, trf.products[2].id].sort())
    // Lines in another order, and the first part (whose complete is now true).
    assert.equal((await post(trf.id, { ...rest, lines: [...rest.lines].reverse() })).status, 200)
    assert.deepEqual((await post(trf.id, part)).body, { requestId: part.requestId, complete: true })
    assert.equal(await movements(trf.id), 4)
    assert.deepEqual([await qtyAt(trf.products[0].id, gic.id), await qtyAt(trf.products[2].id, gic.id)], [5, 3])
    assert.equal(await db.activityLog.count({ where: { entityId: trf.id, action: { in: ['received', 'partially_received'] } } }), 2)
    assert.deepEqual(error(await get(trf.id)), [422, 'refused'])
    assert.equal((await list()).some((i) => i.id === trf.id), false)
    // A new request for the completed transfer is refused.
    assert.deepEqual(error(await post(trf.id, { ...rest, requestId: randomUUID() })), [422, 'refused'])
  })

  await t.test('the same requestId with other content is 409, and one of another kind of write too', async () => {
    const trf = await mkTransfer([5, 5])
    const other = await mkTransfer([5])
    const body = { requestId: randomUUID(), lines: [{ lineId: trf.lineIds[0], qty: 2 }] }
    assert.equal((await post(trf.id, body)).status, 200)
    for (const lines of [
      [{ lineId: trf.lineIds[0], qty: 3 }],
      [{ lineId: trf.lineIds[1], qty: 2 }],
      [{ lineId: trf.lineIds[0], qty: 2 }, { lineId: trf.lineIds[1], qty: 1 }],
    ]) {
      assert.deepEqual(error(await post(trf.id, { ...body, lines })), [409, 'conflict'])
    }
    assert.deepEqual(error(await post(other.id, { ...body, lines: [{ lineId: other.lineIds[0], qty: 2 }] })), [409, 'conflict'])
    // Used by the receipt, so no move may use it; used by a move, so no receipt may.
    const shelf = await mkWarehouse('shelf')
    const move = (requestId: string, productId: string) => call(moves.POST, device.token, { body: { requestId, productId, qty: 1, fromWarehouseId: gic.id, toWarehouseId: shelf.id } })
    assert.deepEqual(error(await move(body.requestId, trf.products[0].id)), [409, 'conflict'])
    const used = randomUUID()
    assert.equal((await move(used, trf.products[0].id)).status, 200)
    assert.deepEqual(error(await post(other.id, { requestId: used, lines: [{ lineId: other.lineIds[0], qty: 1 }] })), [409, 'conflict'])
    assert.deepEqual([await receivedOf(trf.lineIds[0]), await receivedOf(trf.lineIds[1]), await receivedOf(other.lineIds[0])], [2, 0, 0])
  })

  await t.test('more than outstanding on one line books nothing on any; bad figures and lines', async () => {
    const trf = await mkTransfer([5, 2])
    const over = await post(trf.id, { requestId: randomUUID(), lines: [{ lineId: trf.lineIds[0], qty: 5 }, { lineId: trf.lineIds[1], qty: 2.0001 }] })
    assert.deepEqual(error(over), [422, 'refused'])
    assert.match(over.body.error.message, /2\.0001 entered, 2 still outstanding/)
    assert.equal(await movements(trf.id), 0)
    assert.equal(await receivedOf(trf.lineIds[0]), 0)

    const bad = async (lines: unknown) => error(await post(trf.id, { requestId: randomUUID(), lines }))
    assert.deepEqual(await bad([{ lineId: trf.lineIds[0], qty: 1.00001 }]), [400, 'invalid'])
    assert.deepEqual(await bad([{ lineId: trf.lineIds[0], qty: 0 }]), [400, 'invalid'])
    assert.deepEqual(await bad([{ lineId: trf.lineIds[0], qty: '1' }]), [400, 'invalid'])
    assert.deepEqual(await bad([{ lineId: trf.lineIds[0], qty: 1 }, { lineId: trf.lineIds[0], qty: 1 }]), [400, 'invalid'])
    assert.deepEqual(await bad([]), [400, 'invalid'])
    assert.deepEqual(await bad([{ lineId: trf.lineIds[0], qty: 1 }, { lineId: 'not-a-line', qty: 1 }]), [422, 'refused'])
    assert.equal(await movements(trf.id), 0)
    // Four decimals are booked as entered.
    assert.equal((await post(trf.id, { requestId: randomUUID(), lines: [{ lineId: trf.lineIds[0], qty: 1.2345 }] })).status, 200)
    assert.equal(await receivedOf(trf.lineIds[0]), 1.2345)
    assert.equal((await get(trf.id)).body.lines[0].qtyOutstanding, '3.7655')
  })

  await t.test('units the warehouse connector already brought in are neither offered nor bookable again', async () => {
    const trf = await mkTransfer([10])
    const asn = await db.wmsAsnMap.create({
      data: {
        connector: 'mintsoft', // wms-connector-boundary-ok: a test fixture row, not a core flow branch
        externalAsnId: `${run}-asn`, sourceType: 'STOCK_TRANSFER', sourceId: trf.id, warehouseId: gic.id, status: 'OPEN',
        lines: { create: [{ externalAsnLineId: `${run}-asn-1`, sourceType: 'STOCK_TRANSFER_LINE', sourceLineId: trf.lineIds[0], productId: trf.products[0].id, sku: 'x', expectedQty: '10', qtyAccountedViaSnapshot: '6' }] },
      },
    })
    asnIds.push(asn.id)
    assert.equal((await get(trf.id)).body.lines[0].qtyOutstanding, '4')
    assert.deepEqual(error(await post(trf.id, { requestId: randomUUID(), lines: [{ lineId: trf.lineIds[0], qty: 5 }] })), [422, 'refused'])
    assert.equal(await movements(trf.id), 0)
    const res = await post(trf.id, { requestId: randomUUID(), lines: [{ lineId: trf.lineIds[0], qty: 4 }] })
    assert.deepEqual([res.status, res.body.complete], [200, true])
    assert.equal(await receivedOf(trf.lineIds[0]), 4)
    assert.equal(await statusOf(trf.id), 'RECEIVED')
  })

  await t.test('a destination run by the 3PL or switched off: not listed, not shown, not received', async () => {
    for (const to of [mil, rxt]) {
      const trf = await mkTransfer([3], { from: gic, to })
      assert.equal((await list()).some((i) => i.id === trf.id), false)
      assert.deepEqual(error(await get(trf.id)), [422, 'refused'])
      const res = await post(trf.id, { requestId: randomUUID(), lines: [{ lineId: trf.lineIds[0], qty: 1 }] })
      assert.deepEqual(error(res), [422, 'refused'])
      assert.match(res.body.error.message, /external warehouse system/)
      assert.equal(await movements(trf.id), 0)
    }
    const closed = await mkWarehouse('closed')
    const trf = await mkTransfer([3], { to: closed })
    await db.warehouse.update({ where: { id: closed.id }, data: { active: false } })
    assert.equal((await list()).some((i) => i.id === trf.id), false)
    assert.deepEqual(error(await get(trf.id)), [422, 'refused'])
    assert.deepEqual(error(await post(trf.id, { requestId: randomUUID(), lines: [{ lineId: trf.lineIds[0], qty: 1 }] })), [422, 'refused'])
    assert.equal(await movements(trf.id), 0)
  })

  await t.test('a role without transfer rights gets 403, but a repeat is answered; so is one after the destination changed and with the API off', async () => {
    const finance = await mkDevice({ role: 'FINANCE', requirePin: false })
    const own = await mkWarehouse('later3pl')
    const trf = await mkTransfer([4], { to: own })
    assert.equal((await call(meta.GET, finance.token)).body.transfers, false)
    assert.deepEqual(error(await call(expected.GET, finance.token)), [403, 'forbidden'])
    assert.deepEqual(error(await get(trf.id, finance.token)), [403, 'forbidden'])
    const body = { requestId: randomUUID(), lines: [{ lineId: trf.lineIds[0], qty: 4 }] }
    assert.deepEqual(error(await post(trf.id, body, finance.token)), [403, 'forbidden'])
    assert.equal(await movements(trf.id), 0)

    const operator = await mkDevice({ role: 'WAREHOUSE', requirePin: false })
    assert.equal((await post(trf.id, body, operator.token)).status, 200)
    await db.user.update({ where: { id: operator.user.id }, data: { role: 'FINANCE' } })
    await db.warehouse.update({ where: { id: own.id }, data: { active: false } })
    followUps()
    assert.deepEqual((await post(trf.id, body, operator.token)).body, { requestId: body.requestId, complete: true })
    assert.deepEqual(followUps(), [1, 1])

    await setSwitch(false)
    try {
      assert.deepEqual((await post(trf.id, body, operator.token)).body, { requestId: body.requestId, complete: true })
      assert.deepEqual(followUps(), [0, 0])
      assert.equal((await post(trf.id, { ...body, requestId: randomUUID() }, operator.token)).status, 404)
      assert.deepEqual(error(await post(trf.id, { ...body, lines: [{ lineId: trf.lineIds[0], qty: 1 }] }, operator.token)), [409, 'conflict'])
    } finally {
      await setSwitch(true)
    }
    assert.equal(await movements(trf.id), 1)
  })

  await t.test('a negative cost in the dispatch snapshot is refused with a text that names no cost, and nothing is booked', async () => {
    const trf = await mkTransfer([2])
    const line = await db.stockTransferLine.findUniqueOrThrow({ where: { id: trf.lineIds[0] } })
    const snapshot = (line.costLayerSnapshot as Array<Record<string, unknown>>).map((entry) => ({ ...entry, unitCostBase: '-4.000000' }))
    await db.stockTransferLine.update({ where: { id: line.id }, data: { costLayerSnapshot: snapshot as never } })
    const res = await post(trf.id, { requestId: randomUUID(), lines: [{ lineId: trf.lineIds[0], qty: 2 }] })
    assert.deepEqual(error(res), [422, 'refused'])
    assert.equal(res.body.error.message, 'The IMS cannot work out the cost of this transfer. Nothing was booked; tell an administrator.')
    assert.equal(await movements(trf.id), 0)
    assert.equal(await receivedOf(trf.lineIds[0]), 0)
  })

  await t.test('the page still cuts a figure down to what is left and says so', async () => {
    const trf = await mkTransfer([10])
    assert.equal((await post(trf.id, { requestId: randomUUID(), lines: [{ lineId: trf.lineIds[0], qty: 7 }] })).status, 200)
    const res = await asIms(() => actions.receiveTransferPartial(trf.id, [{ lineId: trf.lineIds[0], qty: 5 }], randomUUID()))
    assert.equal(res.success, true, res.message)
    assert.match(res.message ?? '', /5 entered, 3 still outstanding/)
    assert.equal(await receivedOf(trf.lineIds[0]), 10)
    assert.equal(await statusOf(trf.id), 'RECEIVED')
  })
})
