import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * BOOK ARRIVAL, against a real database (app/actions/returns-in-transit.ts): an operator books by hand a customer return that reached the returns
 * warehouse (or goods-in), through the same booking as the handheld scanner; then the three ways on from the returns warehouse. Also the scanner
 * against units already booked in elsewhere. GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined } })

const XERO = { plugin_xero_enabled: 'true', xero_sync_enabled: 'true', xero_inventory_account: '630', xero_transit_account: '631', xero_cogs_account: '310' }
const SETTINGS = ['goods_in_warehouse_id', 'scanned_return_adjustment_reason_id', 'return_condition_check_enabled', 'refund_returns_in_transit_enabled', ...Object.keys(XERO)]

test('book arrival', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct, qtyAt } = fx
  const { Prisma } = await import('@/app/generated/prisma/client')
  const actions = await import('../../app/actions/returns-in-transit.ts')
  const transfers = await import('../../app/actions/transfers.ts')
  const stock = await import('../../app/actions/stock.ts')
  const sales = await import('../../app/actions/sales.ts')
  const scanner = await import('../../app/api/mobile/v1/returns/route.ts')
  const { runAsMobilePrincipal } = await import('@/lib/mobile/principal')

  const device = await mkDevice({ requirePin: false })
  const as = <T>(role: string, fn: () => Promise<T>) => runAsMobilePrincipal(
    { user: { id: device.user.id, email: device.user.email, name: 'x', role, supplierId: null, totpEnabled: false, totpVerified: true } } as never, fn)
  const admin = <T>(fn: () => Promise<T>) => as('ADMIN', fn)

  const before = await db.setting.findMany({ where: { key: { in: SETTINGS } } })
  const set = (key: string, value: string | null) => (value === null
    ? db.setting.deleteMany({ where: { key } })
    : db.setting.upsert({ where: { key }, create: { key, value }, update: { value } }))
  for (const key of SETTINGS) await set(key, null)

  const orderIds: string[] = []
  const bindingIds: string[] = []
  const connectionIds: string[] = []
  t.after(async () => {
    const mine = { orderId: { in: orderIds } }
    await db.salesOrderRefundInboxAdoption.deleteMany({ where: { inbox: mine } })
    await db.wmsReturnsInbox.deleteMany({ where: mine })
    await db.returnExpectationLine.deleteMany({ where: { expectation: mine } })
    await db.returnExpectation.deleteMany({ where: mine })
    await db.salesOrderRefund.updateMany({ where: mine, data: { deletedAt: new Date() } })
    // The invariant check, run by a later test, reports a refund status without refunds and a shipment without an allocation behind it.
    await db.salesOrder.updateMany({ where: { id: { in: orderIds } }, data: { refundStatus: 'NONE' } })
    await db.shipment.deleteMany({ where: mine })
    await db.externalWmsBinding.deleteMany({ where: { id: { in: bindingIds } } })
    await db.wmsConnection.deleteMany({ where: { id: { in: connectionIds } } })
    await db.taxRate.update({ where: { id: zeroRate.id }, data: { active: false } })
    for (const key of SETTINGS) await set(key, before.find((row) => row.key === key)?.value ?? null)
    await fx.restore()
  })

  const goodsIn = await mkWarehouse('gic')
  const mil = await mkWarehouse('mil')
  const rxt = await mkWarehouse('rxt')
  const qar = await mkWarehouse('qar', { type: 'QUARANTINE' })
  const other = await mkWarehouse('oth')
  const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `${run}-wms` } })
  connectionIds.push(connection.id)
  const binding = await db.externalWmsBinding.create({ data: { connectionId: connection.id, warehouseId: mil.id, connector: 'mintsoft', externalWarehouseId: `${run}-x`, returnsWarehouseId: rxt.id } })
  bindingIds.push(binding.id)
  const gain = await db.adjustmentReason.create({ data: { name: `${run}-gain`, direction: 'ADDS', accountCode: '425' } })
  const scrapReason = await db.adjustmentReason.create({ data: { name: `${run}-scrap`, direction: 'REDUCES', accountCode: '320' } })
  const why = await db.returnReason.create({ data: { name: `${run}-damaged` } })
  const zeroRate = await db.taxRate.create({ data: { name: `${run}-zero`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT', active: true } })
  await set('goods_in_warehouse_id', goodsIn.id)
  await set('scanned_return_adjustment_reason_id', gain.id)

  const stocked = (suffix: string) => mkProduct(suffix, { warehouseId: mil.id, qty: 10 })

  let orderNo = 0
  const mkOrder = async (lines: Array<{ productId: string; qty: number }>) => {
    orderNo += 1
    const number = `${Date.now()}${orderNo}`
    const order = await db.salesOrder.create({
      data: {
        orderNumber: number, status: 'SHIPPED', currency: 'GBP', taxRateName: zeroRate.name, taxRatePercent: 0, fxRateToBase: 1, subtotalForeign: 100, totalForeign: 100, subtotalBase: 100, taxBase: 0, totalBase: 100,
        lines: { create: lines.map((line) => ({ productId: line.productId, description: 'line', qty: line.qty, unitPriceForeign: 10, unitPriceBase: 10, taxRateId: zeroRate.id, taxForeign: 0, taxBase: 0, totalForeign: 10 * line.qty, totalBase: 10 * line.qty })) },
      },
      select: { id: true, lines: { select: { id: true, productId: true } } },
    })
    orderIds.push(order.id)
    await db.shipment.create({
      data: {
        orderId: order.id, warehouseId: mil.id, status: 'SHIPPED', shippedAt: new Date(),
        lines: { create: lines.map((line) => ({ lineId: order.lines.find((l) => l.productId === line.productId)!.id, productId: line.productId, qty: line.qty, costLayerSnapshot: [{ costLayerId: 'issued', qty: String(line.qty), unitCostBase: '4' }] })) },
      },
    })
    return { id: order.id, number, lineId: (productId: string) => order.lines.find((l) => l.productId === productId)!.id }
  }
  type Order = Awaited<ReturnType<typeof mkOrder>>

  let refundNo = 0
  const refund = async (order: Order, productId: string, qty: number, returnWarehouseId = rxt.id) => {
    refundNo += 1
    const result = await admin(() => sales.createRefund(order.id, [{ lineId: order.lineId(productId), productId, description: 'line', qty, totalBase: 10 * qty }] as never, `test refund ${refundNo}`, returnWarehouseId))
    assert.equal((result as { success?: boolean }).success, true, JSON.stringify(result))
  }

  const request = (order: Order, lines: Array<[string, number]>, warehouseId = rxt.id, extra: Record<string, unknown> = {}) =>
    ({ requestKey: randomUUID(), orderId: order.id, warehouseId, lines: lines.map(([productId, qty]) => ({ productId, qty, reasonId: why.id })), ...extra })
  const book = (payload: unknown, role = 'ADMIN') => as(role, () => actions.bookReturnArrival(payload))
  const booked = async (payload: unknown) => { const result = await book(payload); assert.equal(result.success, true, JSON.stringify(result)); return result }
  const refused = async (payload: unknown, pattern: RegExp) => {
    const result = await book(payload)
    assert.equal(result.success, false, JSON.stringify(result))
    assert.match((result as { error: string }).error, pattern)
    return result as { success: false; error: string; extras?: Array<{ productId: string; quantity: string }> }
  }
  const scan = (order: Order, lines: Array<[string, number]>, extra: Record<string, unknown> = {}) =>
    call(scanner.POST, device.token, { body: { requestId: randomUUID(), orderId: order.id, rma: `RMA${order.number}`, lines: lines.map(([productId, qty]) => ({ productId, qty, reasonId: why.id })), ...extra } })
  const rowsOf = (orderId: string) => db.wmsReturnsInbox.findMany({ where: { orderId } })
  const tasksOf = (orderId: string) => db.wmsOperatorTask.findMany({ where: { orderId, reason: 'SCANNED_RETURN_EXTRA' } })
  const expectationOf = async (orderId: string) => {
    const doc = await db.returnExpectation.findFirstOrThrow({ where: { orderId }, include: { lines: true } })
    return [doc.status, new Prisma.Decimal(doc.lines[0].qtyReceived).toString()]
  }

  await t.test('permission, eligible warehouses and setup: refused, nothing booked', async () => {
    const p = await stocked('gate')
    const order = await mkOrder([{ productId: p.id, qty: 1 }])
    for (const role of ['FINANCE', 'SALES', 'READONLY']) {
      await assert.rejects(book(request(order, [[p.id, 1]]), role), role)
      await assert.rejects(as(role, () => actions.getBookArrivalContext({ orderId: order.id })), role)
    }
    const context = await admin(() => actions.getBookArrivalContext({ orderNumber: `RMA${order.number}` }))
    assert.ok(context.ok, JSON.stringify(context))
    const mine = context.warehouses.filter((w) => w.code.startsWith(run))
    assert.deepEqual(mine.map((w) => [w.id, w.kind]), [[rxt.id, 'returns'], [goodsIn.id, 'goods_in']])
    for (const warehouse of [mil, qar, other]) await refused(request(order, [[p.id, 1]], warehouse.id), /returns warehouse .* or the goods-in warehouse/)
    // An inactive binding, then an inactive returns warehouse.
    await db.externalWmsBinding.update({ where: { id: binding.id }, data: { active: false } })
    await refused(request(order, [[p.id, 1]]), /returns warehouse/)
    await db.externalWmsBinding.update({ where: { id: binding.id }, data: { active: true } })
    await db.warehouse.update({ where: { id: rxt.id }, data: { active: false } })
    await refused(request(order, [[p.id, 1]]), /returns warehouse/)
    await db.warehouse.update({ where: { id: rxt.id }, data: { active: true } })
    await set('return_condition_check_enabled', 'true')
    await refused(request(order, [[p.id, 1]]), /condition check is switched on/)
    assert.equal((await admin(() => actions.getBookArrivalContext({ orderId: order.id }))).ok, false)
    await set('return_condition_check_enabled', null)
    await set('scanned_return_adjustment_reason_id', null)
    await refused(request(order, [[p.id, 1]]), /No adjustment reason is set/)
    await set('scanned_return_adjustment_reason_id', gain.id)
    assert.equal((await rowsOf(order.id)).length, 0)
    assert.equal(await qtyAt(p.id, rxt.id), 0)
  })

  await t.test('clears an in-transit refund, partly then fully; the panel and the dialog agree', async () => {
    await set('refund_returns_in_transit_enabled', 'true')
    const p = await stocked('clear')
    const order = await mkOrder([{ productId: p.id, qty: 3 }])
    await refund(order, p.id, 3)
    const line = async () => {
      const context = await admin(() => actions.getBookArrivalContext({ orderId: order.id }))
      assert.ok(context.ok)
      return [context.lines[0].returned, context.lines[0].inTransit]
    }
    assert.deepEqual(await line(), ['0', '3'])
    await booked(request(order, [[p.id, 1]]))
    assert.deepEqual(await expectationOf(order.id), ['PARTIALLY_RECEIVED', '1'])
    assert.deepEqual(await line(), ['1', '2'])
    await booked(request(order, [[p.id, 2]]))
    assert.deepEqual(await expectationOf(order.id), ['RECEIVED', '3'])
    assert.deepEqual(await line(), ['3', '0'])
    assert.equal(await qtyAt(p.id, rxt.id), 3)
    const layers = await db.costLayer.findMany({ where: { productId: p.id, warehouseId: rxt.id } })
    assert.deepEqual(layers.map((l) => [Number(l.remainingQty), Number(l.unitCostBase)]).sort(), [[1, 4], [2, 4]])
    assert.deepEqual((await rowsOf(order.id)).map((r) => [r.connector, r.status]), [['manual-arrival', 'RESTOCKED'], ['manual-arrival', 'RESTOCKED']])
    assert.equal(await db.activityLog.count({ where: { entityId: order.id, action: 'return_arrival_booked' } }), 2)
    await set('refund_returns_in_transit_enabled', null)
  })

  await t.test('arrival before refund, refund after: one unit came back and is counted once', async () => {
    await set('refund_returns_in_transit_enabled', 'true')
    const p = await stocked('adopt')
    const order = await mkOrder([{ productId: p.id, qty: 1 }])
    await booked(request(order, [[p.id, 1]]))
    await refund(order, p.id, 1)
    assert.equal(await qtyAt(p.id, rxt.id), 1)
    assert.equal(await db.salesOrderRefundInboxAdoption.count({ where: { refund: { orderId: order.id } } }), 1)
    assert.equal(await db.returnExpectation.count({ where: { orderId: order.id } }), 0)
    await set('refund_returns_in_transit_enabled', null)
  })

  await t.test('one key books once; the same key with other content is refused', async () => {
    const a = await stocked('key-a')
    const b = await stocked('key-b')
    const order = await mkOrder([{ productId: a.id, qty: 2 }, { productId: b.id, qty: 1 }])
    const payload = request(order, [[a.id, 1], [b.id, 1]])
    await booked(payload)
    // Also once the setup is gone.
    await set('scanned_return_adjustment_reason_id', null)
    assert.equal(((await booked(payload)) as { replayed: boolean }).replayed, true)
    await set('scanned_return_adjustment_reason_id', gain.id)
    for (const changed of [
      { ...payload, lines: [payload.lines[0]] },
      { ...payload, lines: [{ ...payload.lines[0], qty: 2 }, payload.lines[1]] },
      { ...payload, warehouseId: goodsIn.id },
    ]) await refused(changed, /already used to book something else/)
    assert.deepEqual([await qtyAt(a.id, rxt.id), await qtyAt(b.id, rxt.id), await qtyAt(a.id, goodsIn.id)], [1, 1, 0])
    // A key that booked an arrival cannot be a scan or a stock change, and the other way round.
    const res = await scan(order, [[a.id, 1]], { requestId: payload.requestKey })
    assert.equal(res.status, 409, JSON.stringify(res.body))
    const scanned = randomUUID()
    assert.equal((await scan(order, [[a.id, 1]], { requestId: scanned })).status, 200)
    await refused({ ...request(order, [[a.id, 1]]), requestKey: scanned }, /already used/)
  })

  await t.test('two operators at once cannot both book the last unit; a double click books once', async () => {
    const p = await stocked('race')
    const order = await mkOrder([{ productId: p.id, qty: 1 }])
    const [x, y] = await Promise.all([book(request(order, [[p.id, 1]])), book(request(order, [[p.id, 1]]))])
    assert.deepEqual([x.success, y.success].sort(), [false, true], JSON.stringify([x, y]))
    assert.ok([x, y].some((r) => !r.success && r.extras?.length === 1))
    assert.equal(await qtyAt(p.id, rxt.id), 1)
    const again = await mkOrder([{ productId: p.id, qty: 1 }])
    const payload = request(again, [[p.id, 1]])
    const both = await Promise.all([book(payload), book(payload)])
    assert.deepEqual(both.map((r) => r.success), [true, true], JSON.stringify(both))
    assert.equal((await rowsOf(again.id)).length, 1)
    assert.equal(await qtyAt(p.id, rxt.id), 2)
  })

  await t.test('extras need their own confirmation, of at least those units, and raise a task', async () => {
    const a = await stocked('extra')
    const stray = await stocked('stray')
    const order = await mkOrder([{ productId: a.id, qty: 1 }])
    const payload = request(order, [[a.id, 3], [stray.id, 1]])
    const first = await refused(payload, /Confirm to book anyway/)
    assert.deepEqual(first.extras!.map((e) => [e.productId, e.quantity]).sort(), [[a.id, '2'], [stray.id, '1']].sort())
    assert.equal((await rowsOf(order.id)).length, 0)
    // A confirmation of less than is extra now does not carry.
    await refused({ ...payload, confirmedExtras: [{ productId: a.id, quantity: '1' }, { productId: stray.id, quantity: '1' }] }, /Confirm to book anyway/)
    await refused({ ...payload, confirmedExtras: [{ productId: a.id, quantity: '2' }] }, /Confirm to book anyway/)
    assert.equal((await rowsOf(order.id)).length, 0)
    await booked({ ...payload, confirmedExtras: first.extras!.map(({ productId, quantity }) => ({ productId, quantity })) })
    assert.deepEqual([await qtyAt(a.id, rxt.id), await qtyAt(stray.id, rxt.id)], [3, 1])
    const tasks = await tasksOf(order.id)
    assert.deepEqual(tasks.map((task) => task.connector), ['manual-arrival'])
    assert.match(tasks[0].queryText, /booked by hand into/)
  })

  await t.test('what a refund already restocked is never booked again, confirmed or not', async () => {
    const p = await stocked('already')
    const order = await mkOrder([{ productId: p.id, qty: 1 }])
    await refund(order, p.id, 1, other.id)
    for (const extra of [{}, { confirmedExtras: [{ productId: p.id, quantity: '5' }] }]) {
      await refused(request(order, [[p.id, 1]], rxt.id, extra), /booked back by a refund/)
    }
    assert.equal((await rowsOf(order.id)).length, 0)
  })

  await t.test('units booked in at the returns warehouse are not booked again as a return at goods-in: scanner and Book arrival', async () => {
    const p = await stocked('onward')
    const order = await mkOrder([{ productId: p.id, qty: 2 }])
    await booked(request(order, [[p.id, 1]]))
    // One unit is still with the customer: a scan of one is an ordinary return.
    assert.equal((await scan(order, [[p.id, 1]])).status, 200)
    for (const confirmExtra of [false, true]) {
      const res = await scan(order, [[p.id, 1]], { confirmExtra })
      assert.deepEqual([res.status, res.body.error?.code], [422, 'already_in_stock'], JSON.stringify(res.body))
      assert.ok(res.body.error.message.includes(`1 x ${p.sku} (in ${rxt.code})`), res.body.error.message)
      assert.match(res.body.error.message, /receive the stock transfer instead/)
    }
    await refused(request(order, [[p.id, 1]], goodsIn.id, { confirmedExtras: [{ productId: p.id, quantity: '1' }] }), /receive the stock transfer instead/)
    // Judged by quantity: one unit is explained, the whole scan is refused and names only that one.
    const two = await scan(order, [[p.id, 2]], { confirmExtra: true })
    assert.ok(two.body.error.message.includes(`1 x ${p.sku}`), two.body.error.message)
    assert.deepEqual([await qtyAt(p.id, goodsIn.id), await qtyAt(p.id, rxt.id)], [1, 1])

    // No arrival elsewhere: a genuine extra is offered for confirmation as before.
    const q = await stocked('genuine')
    const plain = await mkOrder([{ productId: q.id, qty: 1 }])
    assert.equal((await scan(plain, [[q.id, 1]])).status, 200)
    const extra = await scan(plain, [[q.id, 1]])
    assert.deepEqual([extra.status, extra.body.error?.code], [422, 'not_on_order'], JSON.stringify(extra.body))
    assert.equal((await scan(plain, [[q.id, 1]], { confirmExtra: true })).status, 200)
  })

  await t.test('from the returns warehouse: scrap, to quarantine, and to the main warehouse without a goods-in notice, with cost and journals', async () => {
    for (const [key, value] of Object.entries(XERO)) await set(key, value)
    await set('refund_returns_in_transit_enabled', 'true')
    const p = await stocked('routes')
    const order = await mkOrder([{ productId: p.id, qty: 3 }])
    // The sale's cost of goods sold was posted, so the refund stages its reversal (into Stock in Transit).
    await db.shipment.updateMany({ where: { orderId: order.id }, data: { shipmentJournalDate: new Date(), cogsRelievedFromInventoryAt: new Date() } })
    await refund(order, p.id, 3)
    const journals = async (referenceId: string) => (await db.accountingSyncLog.findMany({ where: { referenceId }, orderBy: { createdAt: 'asc' } }))
      .map((log) => [log.type, (log.payload as { lines?: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines?.map((l) => [l.accountCode, Number(l.debit ?? 0), Number(l.credit ?? 0)])])
    const levels = async () => [await qtyAt(p.id, rxt.id), await qtyAt(p.id, qar.id), await qtyAt(p.id, mil.id)]
    const layersAt = async (warehouseId: string) => (await db.costLayer.findMany({ where: { productId: p.id, warehouseId, remainingQty: { gt: 0 } } }))
      .reduce((sum, l) => [sum[0] + Number(l.remainingQty), sum[1] + Number(l.remainingQty) * Number(l.unitCostBase)], [0, 0])

    const reversal = (await journals((await db.salesOrderRefund.findFirstOrThrow({ where: { orderId: order.id } })).id)).find(([type]) => type === 'COGS_REVERSAL')
    assert.deepEqual(reversal, ['COGS_REVERSAL', [['631', 12, 0], ['310', 0, 12]]])
    await booked(request(order, [[p.id, 3]]))
    assert.deepEqual(await expectationOf(order.id), ['RECEIVED', '3'])
    assert.deepEqual(await levels(), [3, 0, 10])
    assert.deepEqual(await layersAt(rxt.id), [3, 12])
    const [row] = await rowsOf(order.id)
    // No refund-free units, so the arrival itself books no value adjustment.
    assert.deepEqual(await journals(row.id), [])
    // The arrival releases Stock in Transit to Inventory at the refund's own cost.
    const document = await db.returnExpectation.findFirstOrThrow({ where: { orderId: order.id } })
    assert.deepEqual(await journals(document.id), [['STOCK_RECEIPT', [['630', 12, 0], ['631', 0, 12]]]])

    // (a) Scrapped at the returns warehouse.
    const form = new FormData()
    for (const [key, value] of Object.entries({ productId: p.id, warehouseId: rxt.id, qty: '-1', reasonId: scrapReason.id })) form.set(key, value)
    const scrapped = await admin(() => stock.adjustStock({}, form))
    assert.equal(scrapped.success, true, JSON.stringify(scrapped))
    assert.deepEqual(await levels(), [2, 0, 10])
    assert.deepEqual(await layersAt(rxt.id), [2, 8])
    const movement = await db.stockMovement.findFirstOrThrow({ where: { productId: p.id, type: 'ADJUSTMENT', fromWarehouseId: rxt.id } })
    const scrapLogs = await db.accountingSyncLog.findMany({ where: { type: 'INVENTORY_ADJUSTMENT', referenceId: { in: [movement.id, movement.referenceId ?? movement.id, p.id] } } })
    assert.deepEqual(scrapLogs.map((log) => (log.payload as { lines: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines.map((l) => [l.accountCode, Number(l.debit ?? 0), Number(l.credit ?? 0)])), [[['320', 4, 0], ['630', 0, 4]]])

    // (b) Back to quarantine in Cambridge, (c) into the main 3PL warehouse without a goods-in notice.
    const journalCount = await db.accountingSyncLog.count()
    for (const [to, options] of [[qar, undefined], [mil, { skipWmsGoodsIn: true }]] as const) {
      const created = await admin(() => transfers.createTransfer(rxt.id, to.id, [{ productId: p.id, sku: p.sku, productName: p.sku, qty: 1 }], undefined, undefined, options))
      assert.equal(created.success, true, created.message)
      assert.equal(created.transfer!.skipWmsGoodsIn, Boolean(options))
      for (const step of [transfers.dispatchTransfer, transfers.receiveTransfer]) {
        const result = await admin(() => step(created.transfer!.id))
        assert.equal(result.success, true, result.message)
      }
      assert.equal(await db.wmsAsnMap.count({ where: { sourceType: 'STOCK_TRANSFER', sourceId: created.transfer!.id } }), 0)
    }
    assert.deepEqual(await levels(), [0, 1, 11])
    assert.deepEqual(await layersAt(rxt.id), [0, 0])
    assert.deepEqual(await layersAt(qar.id), [1, 4])
    assert.deepEqual(await layersAt(mil.id), [11, 24])
    // Stock moving between warehouses stays in Inventory: no journal.
    assert.equal(await db.accountingSyncLog.count(), journalCount)
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: [row.id, order.id, movement.id, p.id, document.id, document.refundId] } } })
    for (const key of [...Object.keys(XERO), 'refund_returns_in_transit_enabled']) await set(key, null)
  })
})
