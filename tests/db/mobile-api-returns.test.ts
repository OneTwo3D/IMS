/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * SCANNER API, RETURNS BY RMA, against a real database (app/api/mobile/v1/returns).
 *
 * One returns-inbox row per product and reason, restocked into goods-in by the returns inbox's own transaction body, all products or none, once per request
 * id; a unit a refund already restocked is never booked again, whichever way round the refund and the scan happen. GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

const stockSyncs: string[][] = []
mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async (ids: string[]) => { stockSyncs.push(ids) } } })

const keys = (value: object) => Object.keys(value).sort()
const SETTINGS = ['goods_in_warehouse_id', 'scanned_return_adjustment_reason_id', 'return_condition_check_enabled', 'refund_returns_in_transit_enabled']

test('scanner API: returns by RMA', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, signIn, mkWarehouse, mkProduct, qtyAt } = fx
  const { Prisma } = await import('@/app/generated/prisma/client')
  const meta = await import('../../app/api/mobile/v1/meta/route.ts')
  const returns = await import('../../app/api/mobile/v1/returns/route.ts')
  const lookup = await import('../../app/api/mobile/v1/returns/order/route.ts')
  const moves = await import('../../app/api/mobile/v1/moves/route.ts')
  const { createSalesOrderRefund } = await import('@/lib/domain/sales/refund-service')
  const { getPermissions } = await import('@/lib/permissions')

  const device = await mkDevice({ requirePin: false })
  const before = await db.setting.findMany({ where: { key: { in: SETTINGS } } })
  const set = (key: string, value: string | null) => (value === null
    ? db.setting.deleteMany({ where: { key } })
    : db.setting.upsert({ where: { key }, create: { key, value }, update: { value } }))
  for (const key of SETTINGS) await set(key, null)
  const orderIds: string[] = []
  t.after(async () => {
    // The database tier shares one database and later tests read whole tables: leave no refund, document or parcel behind.
    const mine = { orderId: { in: orderIds } }
    await db.salesOrderRefundInboxAdoption.deleteMany({ where: { inbox: mine } })
    await db.wmsReturnsInbox.deleteMany({ where: mine })
    await db.returnExpectationLine.deleteMany({ where: { expectation: mine } })
    await db.returnExpectation.deleteMany({ where: mine })
    await db.salesOrderRefund.updateMany({ where: mine, data: { deletedAt: new Date() } })
    // The invariant check, run by a later test, reports a refund status without refunds and a shipment without an allocation behind it.
    await db.salesOrder.updateMany({ where: { id: { in: orderIds } }, data: { refundStatus: 'NONE' } })
    await db.shipment.deleteMany({ where: mine })
    for (const key of SETTINGS) await set(key, before.find((row) => row.key === key)?.value ?? null)
    await fx.restore()
  })

  const goodsIn = await mkWarehouse('gic')
  const main = await mkWarehouse('main')
  const quarantine = await mkWarehouse('qar', { type: 'QUARANTINE' })
  const gain = await db.adjustmentReason.create({ data: { name: `${run}-gain`, direction: 'ADDS', accountCode: '425' } })
  const why = await db.returnReason.create({ data: { name: `${run}-damaged` } })
  const other = await db.returnReason.create({ data: { name: `${run}-unwanted`, sortOrder: 1 } })

  const stocked = (suffix: string) => mkProduct(suffix, { warehouseId: main.id, qty: 10 })

  let orderNo = 0
  /** A shipped order of the given lines; `ship: false` leaves it without any shipment record. */
  const mkOrder = async (lines: Array<{ productId: string; qty: number; shipAs?: Array<{ productId: string; qty: number }> }>, options: { ship?: boolean; status?: 'SHIPPED' | 'PROCESSING'; external?: string | null; orderNumber?: string } = {}) => {
    orderNo += 1
    const number = `${Date.now()}${orderNo}`
    const order = await db.salesOrder.create({
      data: {
        orderNumber: options.orderNumber ?? number,
        externalOrderNumber: options.external ?? null,
        status: options.status ?? 'SHIPPED',
        currency: 'GBP',
        fxRateToBase: 1,
        subtotalForeign: 100,
        totalForeign: 100,
        subtotalBase: 100,
        taxBase: 0,
        totalBase: 100,
        customerName: 'Jane Private',
        lines: { create: lines.map((line) => ({ productId: line.productId, description: 'line', qty: line.qty, unitPriceForeign: 10, unitPriceBase: 10, taxForeign: 0, taxBase: 0, totalForeign: 10 * line.qty, totalBase: 10 * line.qty })) },
      },
      select: { id: true, orderNumber: true, externalOrderNumber: true, lines: { select: { id: true, productId: true } } },
    })
    orderIds.push(order.id)
    if (options.ship !== false) {
      await db.shipment.create({
        data: {
          orderId: order.id,
          warehouseId: main.id,
          status: 'SHIPPED',
          shippedAt: new Date(),
          lines: {
            create: lines.flatMap((line) => {
              const lineId = order.lines.find((l) => l.productId === line.productId)!.id
              return (line.shipAs ?? [{ productId: line.productId, qty: line.qty }]).map((s) => ({ lineId, productId: s.productId, qty: s.qty, costLayerSnapshot: [{ costLayerId: 'issued', qty: String(s.qty), unitCostBase: '4' }] }))
            }),
          },
        },
      })
    }
    return { ...order, number: order.externalOrderNumber ?? order.orderNumber!, lineId: (productId: string) => order.lines.find((l) => l.productId === productId)!.id }
  }
  type Order = Awaited<ReturnType<typeof mkOrder>>

  const body = (order: Order, lines: Array<[string, number]>, extra: Record<string, unknown> = {}) =>
    ({ requestId: randomUUID(), orderId: order.id, rma: `RMA${order.number}`, lines: lines.map(([productId, qty]) => ({ productId, qty, reasonId: why.id })), ...extra })
  const post = (payload: Record<string, unknown>, token = device.token) => call(returns.POST, token, { body: payload })
  const get = (rma: string, token = device.token) => call(lookup.GET, token, { url: `returns/order?rma=${encodeURIComponent(rma)}` })
  const refusal = (res: { status: number; body: Record<string, any> }) => [res.status, res.body.error?.code]
  const rowsOf = (orderId: string) => db.wmsReturnsInbox.findMany({ where: { orderId }, orderBy: { sku: 'asc' } })
  const lineOf = async (order: Order, productId: string) => (await get(order.number)).body.lines.find((l: any) => l.productId === productId)
  const tasksOf = (orderId: string) => db.wmsOperatorTask.findMany({ where: { orderId, reason: 'SCANNED_RETURN_EXTRA' } })

  let refundNo = 0
  const refund = async (order: Order, productId: string, qty: number, returnWarehouseId: string) => {
    refundNo += 1
    const result = await createSalesOrderRefund(db as never, {
      orderId: order.id,
      lines: [{ lineId: order.lineId(productId), productId, description: 'line', qty, totalBase: 10 * qty }],
      reason: 'test refund',
      returnWarehouseId,
      creditNotePrefix: `SR${refundNo}-${String(process.pid)}-`,
    } as never)
    assert.ok((result as { success?: boolean }).success !== false, JSON.stringify(result))
  }

  await t.test('meta and POST: off until a goods-in warehouse, a return reason and an adjustment reason with an account are there, and with the condition check on', async () => {
    const p = await stocked('setup')
    const order = await mkOrder([{ productId: p.id, qty: 1 }])
    const off = async (pattern: RegExp) => {
      assert.equal((await call(meta.GET, device.token)).body.returns, false, String(pattern))
      const res = await post(body(order, [[p.id, 1]]))
      assert.deepEqual(refusal(res), [422, 'refused'])
      assert.match(res.body.error.message, pattern)
      assert.equal((await rowsOf(order.id)).length, 0)
    }
    await off(/goods-in warehouse/)
    await set('goods_in_warehouse_id', goodsIn.id)
    await off(/adjustment reason/)
    const bare = await db.adjustmentReason.create({ data: { name: `${run}-noaccount`, direction: 'ADDS' } })
    await set('scanned_return_adjustment_reason_id', bare.id)
    await off(/no GL account/)
    await set('scanned_return_adjustment_reason_id', gain.id)
    await db.returnReason.updateMany({ where: {}, data: { active: false } })
    await off(/active return reason/)
    await db.returnReason.updateMany({ where: { id: { in: [why.id, other.id] } }, data: { active: true } })
    await set('return_condition_check_enabled', 'true')
    await off(/condition check/)
    await set('return_condition_check_enabled', null)
    const on = (await call(meta.GET, device.token)).body
    assert.equal(on.returns, true)
    assert.deepEqual(on.returnReasons.filter((r: any) => r.name.startsWith(run)), [{ id: why.id, name: why.name }, { id: other.id, name: other.name }])
  })

  await t.test('order lookup: every spelling of the RMA, the storefront number first, never a guess, no customer data', async () => {
    const p = await stocked('look')
    const order = await mkOrder([{ productId: p.id, qty: 2 }])
    for (const text of [order.number, `RMA${order.number}`, `rma ${order.number}`, `rma-${order.number}`]) {
      const res = await get(text)
      assert.equal(res.status, 200, `${text} ${JSON.stringify(res.body)}`)
      assert.equal(res.body.orderId, order.id)
    }
    const res = await get(order.number)
    assert.deepEqual(keys(res.body), ['lines', 'orderId', 'orderNumber', 'orderedAt', 'refunded', 'status'])
    assert.deepEqual(keys(res.body.lines[0]), ['barcode', 'imageUrl', 'name', 'productId', 'restockedByRefund', 'returned', 'shipped', 'sku'])
    assert.deepEqual([res.body.lines[0].shipped, res.body.lines[0].returned, res.body.lines[0].restockedByRefund, res.body.refunded], ['2', '0', '0', false])
    assert.ok(!JSON.stringify(res.body).includes('Jane'))

    // With a storefront number, the IMS's own number is not the shop order number.
    const shop = await mkOrder([{ productId: p.id, qty: 1 }], { external: `${order.number}9`, orderNumber: `IMS-${run}` })
    assert.equal((await get(`RMA${order.number}9`)).body.orderId, shop.id)
    assert.deepEqual(refusal(await get(`IMS-${run}`)), [404, 'not_found'])
    // Two orders under one number.
    await mkOrder([{ productId: p.id, qty: 1 }], { external: order.number, orderNumber: `IMS2-${run}` })
    const two = await get(order.number)
    assert.deepEqual(refusal(two), [422, 'refused'])
    assert.match(two.body.error.message, /More than one order/)

    const unshipped = await mkOrder([{ productId: p.id, qty: 1 }], { ship: false, status: 'PROCESSING' })
    assert.deepEqual(refusal(await get(unshipped.number)), [422, 'refused'])
    assert.deepEqual(refusal(await post(body(unshipped, [[p.id, 1]], { confirmExtra: true }))), [422, 'refused'])
    const finance = await mkDevice({ role: 'FINANCE', requirePin: false })
    assert.deepEqual(refusal(await get(order.number, finance.token)), [403, 'forbidden'])
    assert.deepEqual(refusal(await post(body(shop, [[p.id, 1]]), finance.token)), [403, 'forbidden'])
  })

  await t.test('POST refuses an order whose number a second order has taken since the lookup; a booked request still answers', async () => {
    const p = await stocked('shared-number')
    const order = await mkOrder([{ productId: p.id, qty: 2 }])
    const booked = body(order, [[p.id, 1]])
    const first = await post(booked)
    assert.equal(first.status, 200, JSON.stringify(first.body))
    await mkOrder([{ productId: p.id, qty: 1 }], { external: order.number, orderNumber: `IMS3-${run}` })

    const refused = await post(body(order, [[p.id, 1]]))
    assert.deepEqual(refusal(refused), [422, 'refused'])
    assert.equal(refused.body.error.message, (await get(order.number)).body.error.message)
    assert.equal((await rowsOf(order.id)).length, 1)
    assert.equal(await qtyAt(p.id, goodsIn.id), 1)
    assert.deepEqual([(await post(booked)).status, (await post(booked)).body], [200, first.body])
  })

  await t.test('kits come back as what shipped, with and without a shipment record', async () => {
    const part = await stocked('part')
    const kit = await mkProduct('kit', undefined, { type: 'KIT' })
    await db.productComponent.create({ data: { productId: kit.id, componentId: part.id, qty: 3 } })
    const shipped = await mkOrder([{ productId: kit.id, qty: 2, shipAs: [{ productId: part.id, qty: 6 }] }])
    const legacy = await mkOrder([{ productId: kit.id, qty: 2 }], { ship: false })
    for (const order of [shipped, legacy]) {
      const res = await get(order.number)
      assert.deepEqual(res.body.lines.map((l: any) => [l.productId, l.shipped]), [[part.id, '6']])
    }
    const res = await post(body(legacy, [[kit.id, 1]], { confirmExtra: true }))
    assert.match(res.body.error.message, /holds no stock of its own/)
    assert.equal((await post(body(legacy, [[part.id, 6]]))).status, 200)
  })

  await t.test('books one inbox row per product and reason into goods-in, once per request id', async () => {
    const a = await stocked('a')
    const b = await stocked('b')
    const order = await mkOrder([{ productId: a.id, qty: 2 }, { productId: b.id, qty: 1 }])
    stockSyncs.length = 0
    const request = body(order, [[b.id, 1], [a.id, 2]])
    request.rma = `rma-${order.number}`
    const res = await post(request)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.deepEqual(res.body, { requestId: request.requestId, lines: [{ productId: b.id, qty: '1' }, { productId: a.id, qty: '2' }] })
    assert.deepEqual([await qtyAt(a.id, goodsIn.id), await qtyAt(b.id, goodsIn.id)], [2, 1])
    const rows = await rowsOf(order.id)
    assert.deepEqual(rows.map((r) => [r.connector, r.externalReturnId, r.status, r.reference, r.reason, r.warehouseId]), [
      ['cambridge-scan', `${request.requestId}:${a.id}:${why.id}`, 'RESTOCKED', request.rma, why.name, goodsIn.id],
      ['cambridge-scan', `${request.requestId}:${b.id}:${why.id}`, 'RESTOCKED', request.rma, why.name, goodsIn.id],
    ])
    assert.ok(stockSyncs.some((ids) => ids.includes(a.id) && ids.includes(b.id)))
    assert.equal((await lineOf(order, a.id)).returned, '2')

    // A repeat answers the same, books nothing, also with the setup gone.
    await set('scanned_return_adjustment_reason_id', null)
    assert.deepEqual((await post(request)).body, res.body)
    await set('scanned_return_adjustment_reason_id', gain.id)
    assert.equal((await rowsOf(order.id)).length, 2)
    assert.equal(await qtyAt(a.id, goodsIn.id), 2)
    // Other content under the same id.
    for (const changed of [
      { ...request, lines: [request.lines[0]] },
      { ...request, lines: [request.lines[0], { ...request.lines[1], qty: 1 }] },
      { ...request, lines: [request.lines[0], { ...request.lines[1], reasonId: other.id }] },
      { ...request, rma: order.number },
    ]) assert.deepEqual(refusal(await post(changed)), [409, 'conflict'])
    // One request id, one kind of write, both ways round.
    const move = { requestId: request.requestId, productId: a.id, qty: 1, fromWarehouseId: main.id, toWarehouseId: quarantine.id }
    assert.deepEqual(refusal(await call(moves.POST, device.token, { body: move })), [409, 'conflict'])
    const moved = { ...move, requestId: randomUUID() }
    assert.equal((await call(moves.POST, device.token, { body: moved })).status, 200)
    assert.deepEqual(refusal(await post({ ...body(order, [[a.id, 1]], { confirmExtra: true }), requestId: moved.requestId })), [409, 'conflict'])

    const wrong = await post({ ...body(order, [[a.id, 1]]), rma: 'RMA1' })
    assert.deepEqual(refusal(wrong), [422, 'refused'])
  })

  /** Lines with their own reason: [productId, qty, reasonId]. */
  const reasoned = (order: Order, lines: Array<[string, number, string]>, extra: Record<string, unknown> = {}) =>
    ({ ...body(order, [], extra), lines: lines.map(([productId, qty, reasonId]) => ({ productId, qty, reasonId })) })
  const rowFacts = async (orderId: string) => (await db.wmsReturnsInbox.findMany({ where: { orderId } }))
    .map((r) => [r.reason, new Prisma.Decimal(r.qty!).toString(), r.status]).sort()

  await t.test('two reasons on one product: a row each, exact duplicates merged, a repeat in any order, judged on the sum', async () => {
    const a = await stocked('reasons')
    const order = await mkOrder([{ productId: a.id, qty: 4 }])
    // 5 out of 4: each line alone fits, the sum does not. Nothing is left behind, not even the request id.
    const over = reasoned(order, [[a.id, 3, why.id], [a.id, 2, other.id]])
    const res = await post(over)
    assert.deepEqual(refusal(res), [422, 'not_on_order'])
    assert.ok(res.body.error.message.includes(`1 x ${a.sku}`), res.body.error.message)
    assert.equal((await rowsOf(order.id)).length, 0)
    const move = { requestId: over.requestId, productId: a.id, qty: 1, fromWarehouseId: main.id, toWarehouseId: quarantine.id }
    assert.equal((await call(moves.POST, device.token, { body: move })).status, 200)

    // Each line within the limit, merged beyond what the column holds: refused as invalid, not a server error.
    const huge = await post(reasoned(order, Array.from({ length: 10 }, () => [a.id, 10_000_000, why.id] as [string, number, string]), { confirmExtra: true }))
    assert.equal(huge.status, 400, JSON.stringify(huge.body))

    const request = reasoned(order, [[a.id, 1, why.id], [a.id, 1, other.id], [a.id, 2, why.id]])
    const booked = await post(request)
    assert.equal(booked.status, 200, JSON.stringify(booked.body))
    assert.deepEqual(booked.body.lines, [{ productId: a.id, qty: '4' }])
    assert.deepEqual(await rowFacts(order.id), [[why.name, '3', 'RESTOCKED'], [other.name, '1', 'RESTOCKED']])
    assert.equal(await qtyAt(a.id, goodsIn.id), 4)
    // The same content, merged and the other way round, is the same request.
    assert.deepEqual((await post({ ...request, lines: [{ productId: a.id, qty: 1, reasonId: other.id }, { productId: a.id, qty: 3, reasonId: why.id }] })).body, booked.body)
    // The same sum split differently over the reasons is not.
    assert.deepEqual(refusal(await post({ ...request, lines: [{ productId: a.id, qty: 2, reasonId: other.id }, { productId: a.id, qty: 2, reasonId: why.id }] })), [409, 'conflict'])
    assert.equal(await qtyAt(a.id, goodsIn.id), 4)
  })

  for (const [name, first, second] of [['the refund covers less than one line', 2, 1], ['the refund covers more than one line', 1, 2]] as const) {
    await t.test(`two reasons, a return expectation for part of the sum (${name}): all of it is booked, the expectation once`, async () => {
      await set('refund_returns_in_transit_enabled', 'true')
      const a = await stocked(`expect-${first}`)
      const order = await mkOrder([{ productId: a.id, qty: 4 }])
      const units = first === 2 ? 1 : 2
      await refund(order, a.id, units, quarantine.id)
      const res = await post(reasoned(order, [[a.id, first, why.id], [a.id, second, other.id]]))
      assert.equal(res.status, 200, JSON.stringify(res.body))
      const expectation = await db.returnExpectation.findFirstOrThrow({ where: { orderId: order.id }, include: { lines: true } })
      assert.deepEqual([expectation.status, new Prisma.Decimal(expectation.lines[0].qtyReceived).toString()], ['RECEIVED', String(units)])
      assert.deepEqual([await qtyAt(a.id, goodsIn.id), await qtyAt(a.id, quarantine.id)], [3, 0])
      const line = await lineOf(order, a.id)
      assert.deepEqual([line.returned, line.restockedByRefund], ['3', '0'])
      await set('refund_returns_in_transit_enabled', null)
    })
  }

  await t.test('two reasons, a refund that restocked part of the sum: already in stock by exactly that, nothing left behind', async () => {
    await set('refund_returns_in_transit_enabled', null)
    for (const refunded of [1, 2]) {
      const a = await stocked(`sum-${refunded}`)
      const order = await mkOrder([{ productId: a.id, qty: 3 }])
      await refund(order, a.id, refunded, quarantine.id)
      // 2 reasons of 1 and 2 units, over a refund of `refunded`: the units covered are counted once over both.
      for (const confirmExtra of [false, true]) {
        const res = await post(reasoned(order, [[a.id, 1, why.id], [a.id, 2, other.id]], { confirmExtra }))
        assert.deepEqual(refusal(res), [422, 'already_in_stock'], JSON.stringify(res.body))
        assert.ok(res.body.error.message.includes(`${refunded} x ${a.sku}`), res.body.error.message)
      }
      assert.equal((await rowsOf(order.id)).length, 0)
      assert.equal(await qtyAt(a.id, goodsIn.id), 0)
    }
  })

  await t.test('confirming an extra is a stock change: PIN while the scanner asks for one, and the adjust permission', async () => {
    const a = await stocked('guard')
    const order = await mkOrder([{ productId: a.id, qty: 1 }])
    const scanner = await mkDevice()
    const extra = body(order, [[a.id, 2]], { confirmExtra: true })
    assert.deepEqual(refusal(await post(extra, scanner.token)), [403, 'pin_required'])
    assert.equal((await rowsOf(order.id)).length, 0)

    // No role today has one permission without the other, so take it from the scanner's role for the length of the call.
    const granted = getPermissions('WAREHOUSE')
    granted.delete('stock_control.adjust')
    try {
      assert.deepEqual(refusal(await post(extra)), [403, 'forbidden'])
      assert.equal((await rowsOf(order.id)).length, 0)
      assert.equal(await qtyAt(a.id, goodsIn.id), 0)
    } finally {
      granted.add('stock_control.adjust')
    }

    // An ordinary return needs no PIN.
    assert.equal((await post(body(order, [[a.id, 1]]), scanner.token)).status, 200)
    await signIn(scanner.deviceId, scanner.user.id)
    const booked = await post(extra, scanner.token)
    assert.equal(booked.status, 200, JSON.stringify(booked.body))
    assert.equal(await qtyAt(a.id, goodsIn.id), 3)
    // The repeat of a booked request is answered before the PIN and the permission are asked about.
    await signIn(scanner.deviceId, scanner.user.id, 24 * 60 * 60_000)
    granted.delete('stock_control.adjust')
    try {
      assert.deepEqual((await post(extra, scanner.token)).body, booked.body)
    } finally {
      granted.add('stock_control.adjust')
    }
    assert.equal(await qtyAt(a.id, goodsIn.id), 3)
  })

  await t.test('not_on_order books nothing; confirmed, it books and raises one task', async () => {
    const a = await stocked('on')
    const stray = await stocked('stray')
    const order = await mkOrder([{ productId: a.id, qty: 1 }])
    const request = body(order, [[a.id, 3], [stray.id, 1]])
    const res = await post(request)
    assert.deepEqual(refusal(res), [422, 'not_on_order'])
    assert.ok(res.body.error.message.includes(a.sku) && res.body.error.message.includes(stray.sku), res.body.error.message)
    assert.equal((await rowsOf(order.id)).length, 0)
    assert.equal(await qtyAt(a.id, goodsIn.id), 0)
    assert.equal((await tasksOf(order.id)).length, 0)

    const confirmed = { ...request, confirmExtra: true }
    assert.equal((await post(confirmed)).status, 200)
    assert.equal((await post(confirmed)).status, 200)
    assert.deepEqual([await qtyAt(a.id, goodsIn.id), await qtyAt(stray.id, goodsIn.id)], [3, 1])
    const tasks = await tasksOf(order.id)
    assert.equal(tasks.length, 1)
    assert.ok(tasks[0].queryText.includes(`2 x ${a.sku}`) && tasks[0].queryText.includes(`1 x ${stray.sku}`), tasks[0].queryText)
    assert.ok(!tasks[0].queryText.includes('Jane'))
  })

  await t.test('two scanners cannot both book the last unit; two copies of one request both succeed', async () => {
    const a = await stocked('race')
    const order = await mkOrder([{ productId: a.id, qty: 1 }])
    const [x, y] = await Promise.all([post(body(order, [[a.id, 1]])), post(body(order, [[a.id, 1]]))])
    assert.deepEqual([x.status, y.status].sort(), [200, 422], JSON.stringify([x.body, y.body]))
    assert.equal(await qtyAt(a.id, goodsIn.id), 1)
    const again = await mkOrder([{ productId: a.id, qty: 1 }])
    const request = body(again, [[a.id, 1]])
    const [p, q] = await Promise.all([post(request), post(request)])
    assert.deepEqual([p.status, q.status], [200, 200], JSON.stringify([p.body, q.body]))
    assert.equal((await rowsOf(again.id)).length, 1)
    assert.equal(await qtyAt(a.id, goodsIn.id), 2)
  })

  await t.test('a product with no unit cost refuses the whole booking', async () => {
    const a = await stocked('costed')
    const free = await mkProduct('nocost')
    const order = await mkOrder([{ productId: a.id, qty: 1 }, { productId: free.id, qty: 1 }])
    const res = await post(body(order, [[a.id, 1], [free.id, 1]]))
    assert.deepEqual(refusal(res), [422, 'refused'])
    assert.match(res.body.error.message, new RegExp(`${free.sku}: .*no unit cost`))
    assert.equal((await rowsOf(order.id)).length, 0)
    assert.equal(await qtyAt(a.id, goodsIn.id), 0)
    // Unconfirmed extra with no cost: asked to confirm first, and only then refused for the cost.
    const extra = await mkOrder([{ productId: a.id, qty: 1 }])
    assert.deepEqual(refusal(await post(body(extra, [[free.id, 1]]))), [422, 'not_on_order'])
    assert.deepEqual(refusal(await post(body(extra, [[free.id, 1]], { confirmExtra: true }))), [422, 'refused'])
  })

  await t.test('refund then return, in-transit switch off: what the refund restocked is already in stock, confirmed or not, whole or in part', async () => {
    await set('refund_returns_in_transit_enabled', null)
    const a = await stocked('off-a')
    const b = await stocked('off-b')
    const order = await mkOrder([{ productId: a.id, qty: 2 }, { productId: b.id, qty: 1 }])
    await refund(order, a.id, 1, quarantine.id)
    const line = await lineOf(order, a.id)
    assert.deepEqual([line.shipped, line.returned, line.restockedByRefund], ['2', '1', '1'])
    for (const lines of [[[b.id, 1], [a.id, 1]], [[b.id, 1], [a.id, 2]]] as Array<Array<[string, number]>>) {
      for (const confirmExtra of [false, true]) {
        const res = await post(body(order, lines, { confirmExtra }))
        assert.deepEqual(refusal(res), [422, 'already_in_stock'], JSON.stringify(res.body))
        assert.ok(res.body.error.message.includes(`1 x ${a.sku}`), res.body.error.message)
      }
    }
    assert.equal((await rowsOf(order.id)).length, 0)
    assert.equal(await qtyAt(b.id, goodsIn.id), 0)
    assert.equal((await post(body(order, [[b.id, 1]]))).status, 200)
  })

  await t.test('refund then return, in-transit switch on: the scan receives the expectation into goods-in, counted once', async () => {
    await set('refund_returns_in_transit_enabled', 'true')
    const a = await stocked('on-a')
    const order = await mkOrder([{ productId: a.id, qty: 2 }])
    await refund(order, a.id, 1, quarantine.id)
    assert.equal((await lineOf(order, a.id)).returned, '0')
    assert.equal((await post(body(order, [[a.id, 1]]))).status, 200)
    const expectation = await db.returnExpectation.findFirstOrThrow({ where: { orderId: order.id }, include: { lines: true } })
    assert.deepEqual([expectation.status, new Prisma.Decimal(expectation.lines[0].qtyReceived).toString()], ['RECEIVED', '1'])
    const line = await lineOf(order, a.id)
    assert.deepEqual([line.returned, line.restockedByRefund], ['1', '0'])
    assert.equal(await qtyAt(a.id, goodsIn.id), 1)
    assert.equal(await qtyAt(a.id, quarantine.id), 0)
    assert.equal((await post(body(order, [[a.id, 1]]))).status, 200)
    assert.deepEqual(refusal(await post(body(order, [[a.id, 1]]))), [422, 'not_on_order'])
    await set('refund_returns_in_transit_enabled', null)
  })

  for (const transit of [null, 'true']) {
    await t.test(`return then refund, in-transit switch ${transit ? 'on' : 'off'}: one unit came back and is counted once`, async () => {
      await set('refund_returns_in_transit_enabled', transit)
      const a = await stocked(`adopt-${transit ?? 'off'}`)
      const order = await mkOrder([{ productId: a.id, qty: 2 }])
      assert.equal((await post(body(order, [[a.id, 1]]))).status, 200)
      await refund(order, a.id, 1, quarantine.id)
      // With the switch on the refund adopts the arrival; with it off it restocks the unit a second time. Either way ONE unit came back.
      assert.equal(await db.salesOrderRefundInboxAdoption.count({ where: { refund: { orderId: order.id } } }), transit ? 1 : 0)
      assert.equal(await qtyAt(a.id, quarantine.id), transit ? 0 : 1)
      const res = (await get(order.number)).body
      assert.deepEqual([res.lines[0].returned, res.lines[0].restockedByRefund, res.refunded], ['1', transit ? '0' : '1', true])
      if (transit) {
        // The second unit is a plain return.
        assert.equal((await post(body(order, [[a.id, 1]]))).status, 200)
        assert.deepEqual(refusal(await post(body(order, [[a.id, 1]]))), [422, 'not_on_order'])
      } else {
        // The shared parcel ledger takes the next parcel of this product for the refund's own restock.
        assert.deepEqual(refusal(await post(body(order, [[a.id, 1]]))), [422, 'already_in_stock'])
      }
      await set('refund_returns_in_transit_enabled', null)
    })
  }

  await t.test('a held refund refuses the whole booking with a readable reason', async () => {
    await set('refund_returns_in_transit_enabled', 'true')
    const a = await stocked('held')
    const b = await stocked('held-b')
    const order = await mkOrder([{ productId: a.id, qty: 1 }, { productId: b.id, qty: 1 }])
    await refund(order, a.id, 1, quarantine.id)
    await db.returnExpectation.updateMany({ where: { orderId: order.id }, data: { valuedAt: null } })
    const res = await post(body(order, [[b.id, 1], [a.id, 1]]))
    assert.deepEqual(refusal(res), [422, 'refused'])
    assert.match(res.body.error.message, new RegExp(`${a.sku} is held: .*not been valued`))
    assert.equal((await rowsOf(order.id)).length, 0)
    assert.equal(await qtyAt(b.id, goodsIn.id), 0)
    await set('refund_returns_in_transit_enabled', null)
  })

  await t.test('a refund that covers more than was scanned restocks itself: the scanned unit is still counted once', async () => {
    await set('refund_returns_in_transit_enabled', 'true')
    const a = await stocked('partial')
    const order = await mkOrder([{ productId: a.id, qty: 3 }])
    assert.equal((await post(body(order, [[a.id, 1]]))).status, 200)
    // Adoption is all or nothing: two units wanted, one scanned, so the refund's two go in transit and book nothing yet.
    await refund(order, a.id, 2, quarantine.id)
    assert.equal((await lineOf(order, a.id)).returned, '1')
    await set('refund_returns_in_transit_enabled', null)
    const b = await stocked('partial-off')
    const off = await mkOrder([{ productId: b.id, qty: 3 }])
    assert.equal((await post(body(off, [[b.id, 1]]))).status, 200)
    await refund(off, b.id, 2, quarantine.id)
    const line = await lineOf(off, b.id)
    assert.deepEqual([line.returned, line.restockedByRefund], ['2', '2'])
  })

  await t.test('the value of an uncovered unit is journalled against the configured reason account', async () => {
    const keys = ['plugin_xero_enabled', 'xero_sync_enabled', 'xero_inventory_account']
    const previous = await db.setting.findMany({ where: { key: { in: keys } } })
    for (const [key, value] of [['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_inventory_account', '630']]) await set(key, value)
    try {
      const a = await stocked('journal')
      const order = await mkOrder([{ productId: a.id, qty: 1 }])
      assert.equal((await post(body(order, [[a.id, 1]]))).status, 200)
      const [row] = await rowsOf(order.id)
      const log = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceType: 'WmsReturnsInbox', referenceId: row.id, type: 'INVENTORY_ADJUSTMENT' } })
      const lines = (log.payload as { lines: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines
      assert.deepEqual(lines.map((l) => [l.accountCode, Number(l.debit ?? 0), Number(l.credit ?? 0)]), [['630', 2, 0], ['425', 0, 2]])
      await db.accountingSyncLog.deleteMany({ where: { id: log.id } })
    } finally {
      for (const key of keys) await set(key, previous.find((r) => r.key === key)?.value ?? null)
    }
  })

  await t.test('the task for an extra unit is listed as a scanned return, not as a warehouse query; the reason setting is for admins', async () => {
    const { listScannedReturnTasks, listWmsOperatorTasks } = await import('@/app/actions/wms-operator-tasks')
    const { completeWmsOperatorTask } = await import('@/lib/domain/wms/operator-task-done')
    const { saveScannedReturnReason } = await import('@/app/actions/goods-in')
    const { runAsMobilePrincipal } = await import('@/lib/mobile/principal')
    const as = (role: string) => ({ user: { id: device.user.id, email: device.user.email, name: 'x', role, supplierId: null, totpEnabled: false, totpVerified: true } }) as never
    const a = await stocked('task')
    const order = await mkOrder([{ productId: a.id, qty: 1 }])
    assert.equal((await post(body(order, [[a.id, 2]], { confirmExtra: true }))).status, 200)
    const [task] = await tasksOf(order.id)
    await runAsMobilePrincipal(as('ADMIN'), async () => {
      assert.ok((await listScannedReturnTasks()).rows.some((row) => row.id === task.id))
      assert.ok(!(await listWmsOperatorTasks()).rows.some((row) => row.id === task.id))
    })
    assert.deepEqual(await completeWmsOperatorTask({ taskId: task.id, userId: device.user.id }), { ok: true, notice: 'Marked done.' })
    const log = await db.activityLog.findFirstOrThrow({ where: { entityId: order.id, action: 'wms_operator_task_done' } })
    assert.match(log.description, /scanned return/)

    await assert.rejects(runAsMobilePrincipal(as('MANAGER'), () => saveScannedReturnReason(gain.id)))
    await runAsMobilePrincipal(as('ADMIN'), async () => {
      const reducing = await db.adjustmentReason.create({ data: { name: `${run}-reduces`, direction: 'REDUCES', accountCode: '425' } })
      assert.equal((await saveScannedReturnReason(reducing.id)).ok, false)
      assert.equal((await saveScannedReturnReason(null)).ok, true)
      assert.equal((await call(meta.GET, device.token)).body.returns, false)
      assert.deepEqual(await saveScannedReturnReason(gain.id), { ok: true })
    })
  })
})
