/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * SCANNER API, INCOMPLETE PURCHASE ORDERS AND "COMING LATER", against a real database (app/api/mobile/v1/pos/incomplete and
 * pos/lines/:poLineId/short). A note books nothing; its quantity must be the short quantity of that moment; a repeat of the same
 * requestId is answered before any refusal that depends on state, and is a conflict when the content differs.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

const keys = (value: object) => Object.keys(value).sort()
const LINE_KEYS = [
  'barcode', 'comingLater', 'imageUrl', 'name', 'poId', 'poLineId', 'productId', 'qtyAwaitingReplacement', 'qtyOrdered', 'qtyReceived', 'qtyShort',
  'reference', 'since', 'sku', 'supplier',
]

test('scanner API: incomplete purchase orders', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct, qtyAt, setSwitch } = fx
  const route = async (path: string) => import(`../../app/api/mobile/v1/${path}/route.ts`)
  const incomplete = await route('pos/incomplete')
  const short = await route('pos/lines/[poLineId]/short')
  const receive = await route('pos/[id]/receive')
  const meta = await route('meta')
  const actions = await import('../../app/actions/purchase-orders.ts')
  const { runAsMobilePrincipal } = await import('@/lib/mobile/principal')

  const poIds: string[] = []
  const supplier = await db.supplier.create({ data: { name: `${run} supplier`, currency: 'GBP' } })
  const bindingIds: string[] = []
  const connectionIds: string[] = []
  const asnIds: string[] = []
  t.after(async () => {
    const products = (await db.product.findMany({ where: { sku: { startsWith: run } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: products } }
    await db.wmsAsnMap.deleteMany({ where: { id: { in: asnIds } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: poIds } } })
    await db.costLayerSourceLine.deleteMany({ where: { costLayer: byProduct } })
    await db.cogsEntry.deleteMany({ where: { costLayer: byProduct } })
    await db.costLayer.deleteMany({ where: byProduct })
    await db.stockMovement.deleteMany({ where: byProduct })
    await db.purchaseReturnLine.deleteMany({ where: { poLine: { poId: { in: poIds } } } })
    await db.purchaseReturn.deleteMany({ where: { poId: { in: poIds } } })
    await db.purchaseReceiptLine.deleteMany({ where: { poLine: { poId: { in: poIds } } } })
    await db.purchaseReceipt.deleteMany({ where: { poId: { in: poIds } } })
    await db.purchaseOrderLine.deleteMany({ where: { poId: { in: poIds } } })
    await db.purchaseOrder.deleteMany({ where: { id: { in: poIds } } })
    await db.supplier.deleteMany({ where: { id: supplier.id } })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { id: { in: products } } })
    await db.externalWmsBinding.deleteMany({ where: { id: { in: bindingIds } } })
    await db.wmsConnection.deleteMany({ where: { id: { in: connectionIds } } })
    await db.warehouse.deleteMany({ where: { code: { startsWith: run } } })
    await fx.restore()
  })

  const device = await mkDevice({ requirePin: false, suffix: 'Short' })
  const warehouseRole = await mkDevice({ role: 'WAREHOUSE', requirePin: true })
  const finance = await mkDevice({ role: 'FINANCE', requirePin: false })
  const admin = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } } as never
  const asIms = <T,>(fn: () => Promise<T>) => runAsMobilePrincipal(admin, fn)

  const gic = await mkWarehouse('gic')
  const mil = await mkWarehouse('mil')
  const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `${run} wms`, baseUrl: 'https://wms.example.invalid' } }) // wms-connector-boundary-ok: a test fixture row, not a core flow branch
  connectionIds.push(connection.id)
  const binding = await db.externalWmsBinding.create({
    data: { connectionId: connection.id, connector: 'mintsoft', warehouseId: mil.id, externalWarehouseId: `${run}-mil`, active: true }, // wms-connector-boundary-ok: a test fixture row, not a core flow branch
  })
  bindingIds.push(binding.id)

  let serial = 0
  /** A sent order of new products, one line per quantity. */
  const mkPo = async (qtys: number[], options: { to?: { id: string } } = {}) => {
    serial += 1
    const products = await Promise.all(qtys.map((_, i) => mkProduct(`p${serial}-${i}`, undefined, { barcode: `${run}-p${serial}-${i}` })))
    const po = await db.purchaseOrder.create({
      data: {
        reference: `${run}-PO${String(serial).padStart(2, '0')}`,
        supplierId: supplier.id,
        currency: 'GBP',
        fxRateToBase: 1,
        status: 'PO_SENT',
        subtotalForeign: 0, subtotalBase: 0, totalForeign: 0, totalBase: 0,
        destinationWarehouseId: (options.to ?? gic).id,
        lines: {
          create: qtys.map((qty, i) => ({
            productId: products[i].id, qty, sortOrder: i,
            unitCostForeign: 2, unitCostBase: 2, totalForeign: 2 * qty, totalBase: 2 * qty,
          })),
        },
      },
      include: { lines: { orderBy: { sortOrder: 'asc' } } },
    })
    poIds.push(po.id)
    return { id: po.id, reference: po.reference, products, lineIds: po.lines.map((l) => l.id) }
  }
  type Po = Awaited<ReturnType<typeof mkPo>>
  const arrive = async (po: Po, qtys: number[], requestId: string = randomUUID()) => {
    const lines = qtys.flatMap((qty, i) => (qty > 0 ? [{ poLineId: po.lineIds[i], qty }] : []))
    const res = await call(receive.POST, device.token, { body: { requestId, lines }, params: { id: po.id } })
    assert.equal(res.status, 200, JSON.stringify(res.body))
  }
  /** Part received, as a receipt leaves it. */
  const mkShort = async (qtys: number[], got: number[], options: { to?: { id: string } } = {}) => {
    const po = await mkPo(qtys, options)
    await arrive(po, got)
    return po
  }
  const list = async (token = device.token) => {
    const res = await call(incomplete.GET, token)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    return (res.body.items as any[]).filter((item) => poIds.includes(item.poId))
  }
  const itemOf = async (poLineId: string) => (await list()).find((item) => item.poLineId === poLineId)
  const post = (poLineId: string, body: unknown, token = device.token) => call(short.POST, token, { body, params: { poLineId } })
  const note = (qty: number, text?: string, extra: Record<string, unknown> = {}) =>
    ({ requestId: randomUUID(), qty, resolution: 'COMING_LATER', ...(text === undefined ? {} : { note: text }), ...extra })
  const error = (res: { status: number; body: any }) => [res.status, res.body.error?.code]
  const notes = (poLineId: string) => db.purchaseOrderLineShortNote.findMany({ where: { poLineId }, orderBy: { createdAt: 'asc' } })
  const pageLine = async (po: Po, i = 0) => (await asIms(() => actions.getPurchaseOrder(po.id)))!.lines.find((l) => l.id === po.lineIds[i])!

  await t.test('meta.shortResolutions follows the right to receive orders', async () => {
    assert.deepEqual((await call(meta.GET, device.token)).body.shortResolutions, ['COMING_LATER'])
    assert.deepEqual((await call(meta.GET, warehouseRole.token)).body.shortResolutions, ['COMING_LATER'])
    assert.deepEqual((await call(meta.GET, finance.token)).body.shortResolutions, [])
  })

  await t.test('the list: exactly the contracted keys, no cost, short lines only, oldest last receipt first, billed or not', async () => {
    const younger = await mkShort([5], [1])
    const older = await mkShort([10, 3, 2], [6, 3, 0])
    await db.purchaseReceipt.updateMany({ where: { poId: older.id }, data: { receivedAt: new Date('2026-01-01T10:00:00Z') } })
    await db.purchaseReceipt.updateMany({ where: { poId: younger.id }, data: { receivedAt: new Date('2026-02-01T10:00:00Z') } })
    // What billing does: it stamps the order and leaves the status.
    await db.purchaseOrder.update({ where: { id: older.id }, data: { invoicedAt: new Date() } })
    await db.purchaseOrderLine.update({ where: { id: older.lineIds[0] }, data: { description: 'Red one' } })

    const items = await list()
    assert.deepEqual(items.map((i) => i.poLineId), [older.lineIds[0], older.lineIds[2], younger.lineIds[0]])
    assert.deepEqual(keys(items[0]), LINE_KEYS)
    assert.deepEqual(items[0], {
      poId: older.id, poLineId: older.lineIds[0], reference: older.reference, supplier: supplier.name,
      productId: older.products[0].id, sku: older.products[0].sku, name: 'Red one', barcode: `${run}-p${serial}-0`, imageUrl: null,
      qtyOrdered: '10', qtyReceived: '6', qtyShort: '4', qtyAwaitingReplacement: '0', since: '2026-01-01T10:00:00.000Z', comingLater: null,
    })
    assert.deepEqual([items[1].qtyReceived, items[1].qtyShort], ['0', '2'])
    assert.equal((await list(warehouseRole.token)).length, 3)
    assert.equal((await list(finance.token)).length, 3, 'reading needs only purchasing')
    await db.purchaseOrder.updateMany({ where: { id: { in: [older.id, younger.id] } }, data: { status: 'CLOSED' } })
  })

  await t.test('not listed: nothing received, INVOICED, closed, cancelled, returned, 3PL-run, inactive; a note there is refused', async () => {
    const fresh = await mkPo([4])
    assert.equal(await itemOf(fresh.lineIds[0]), undefined)
    assert.deepEqual(error(await post(fresh.lineIds[0], note(4))), [422, 'refused'])

    for (const status of ['INVOICED', 'CLOSED', 'CANCELLED', 'RETURNED', 'PARTIALLY_RETURNED'] as const) {
      const po = await mkShort([4], [1])
      await db.purchaseOrder.update({ where: { id: po.id }, data: { status } })
      assert.equal(await itemOf(po.lineIds[0]), undefined, status)
      // CLOSED and CANCELLED expect nothing more, so the figure shown has changed; the others are refused for their status.
      const expected = status === 'CLOSED' || status === 'CANCELLED' ? [409, 'changed'] : [422, 'refused']
      assert.deepEqual(error(await post(po.lineIds[0], note(3))), expected, status)
      assert.equal((await notes(po.lineIds[0])).length, 0)
    }

    const later3pl = await mkWarehouse('later3pl')
    const bound = await mkShort([4], [1], { to: later3pl })
    await db.purchaseOrder.update({ where: { id: bound.id }, data: { destinationWarehouseId: mil.id } })
    assert.equal(await itemOf(bound.lineIds[0]), undefined)
    const refused = await post(bound.lineIds[0], note(3))
    assert.deepEqual(error(refused), [422, 'refused'])
    assert.match(refused.body.error.message, /external warehouse system/)

    const closing = await mkWarehouse('closing')
    const inactive = await mkShort([4], [1], { to: closing })
    await db.warehouse.update({ where: { id: closing.id }, data: { active: false } })
    assert.equal(await itemOf(inactive.lineIds[0]), undefined)
    assert.deepEqual(error(await post(inactive.lineIds[0], note(3))), [422, 'refused'])
    assert.equal((await notes(bound.lineIds[0])).length + (await notes(inactive.lineIds[0])).length, 0)
    assert.deepEqual(error(await post('nope', note(1))), [404, 'not_found'])
  })

  await t.test('returned units are not expected again; units a warehouse connector brought in are not short', async () => {
    const returned = await mkShort([10], [6])
    const back = await asIms(() => actions.returnPurchaseOrder(returned.id, [{ poLineId: returned.lineIds[0], qtyReturned: 2, warehouseId: gic.id }], 'faulty'))
    assert.equal(back.success, true, JSON.stringify(back))
    const item = await itemOf(returned.lineIds[0])
    assert.deepEqual([item.qtyReceived, item.qtyShort], ['6', '4'])

    const credited = await mkShort([10], [2])
    const asn = await db.wmsAsnMap.create({
      data: {
        connector: 'mintsoft', // wms-connector-boundary-ok: a test fixture row, not a core flow branch
        externalAsnId: `${run}-asn-${randomUUID()}`, sourceType: 'PURCHASE_ORDER', sourceId: credited.id, warehouseId: gic.id, status: 'OPEN',
        lines: { create: [{ externalAsnLineId: `${run}-asn-1`, sourceType: 'PURCHASE_ORDER_LINE', sourceLineId: credited.lineIds[0], productId: credited.products[0].id, sku: 'x', expectedQty: '10', qtyAccountedViaSnapshot: '5' }] },
      },
    })
    asnIds.push(asn.id)
    const credit = await itemOf(credited.lineIds[0])
    assert.deepEqual([credit.qtyOrdered, credit.qtyReceived, credit.qtyShort], ['10', '2', '3'])
    assert.deepEqual(error(await post(credited.lineIds[0], note(8))), [409, 'changed'])
    assert.equal((await post(credited.lineIds[0], note(3))).status, 200)
  })

  await t.test('a note is shown in the list and on the order page, books nothing, and a repeat writes nothing', async () => {
    const po = await mkShort([10], [6])
    const movements = () => db.stockMovement.count({ where: { productId: po.products[0].id } })
    const before = [await movements(), await qtyAt(po.products[0].id, gic.id)]
    const body = note(4, '  Back order, week 2  ')
    // No PIN, although this scanner asks for one for receipts.
    const res = await post(po.lineIds[0], body, warehouseRole.token)
    assert.deepEqual([res.status, res.body], [200, { requestId: body.requestId }])
    assert.deepEqual([await movements(), await qtyAt(po.products[0].id, gic.id)], before)
    assert.equal((await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status, 'PARTIALLY_RECEIVED')
    const [row] = await notes(po.lineIds[0])
    assert.deepEqual([row.note, row.qty.toString(), row.createdById], ['Back order, week 2', '4', warehouseRole.user.id])
    assert.deepEqual((await itemOf(po.lineIds[0])).comingLater, { qty: '4', note: 'Back order, week 2', at: row.createdAt.toISOString() })
    assert.deepEqual((await pageLine(po)).comingLater, { qty: '4', note: 'Back order, week 2', at: row.createdAt.toISOString(), by: 'Scanner' })

    assert.equal((await post(po.lineIds[0], body, warehouseRole.token)).status, 200)
    assert.equal((await post(po.lineIds[0], { ...body, note: 'Back order, week 2' })).status, 200)
    assert.equal((await notes(po.lineIds[0])).length, 1)
    assert.equal(await db.activityLog.count({ where: { entityId: po.id, action: 'marked_coming_later' } }), 1)

    // Other content under the same requestId.
    const other = await mkShort([10], [6])
    for (const [line, changed] of [
      [po.lineIds[0], { qty: 3 }],
      [po.lineIds[0], { note: 'something else' }],
      [po.lineIds[0], { note: undefined }],
      [po.lineIds[0], { resolution: 'WRITTEN_OFF', qtyMissing: 4 }],
      [other.lineIds[0], {}],
    ] as const) {
      assert.deepEqual(error(await post(line, { ...body, ...changed })), [409, 'conflict'], JSON.stringify(changed))
    }
    assert.equal((await notes(other.lineIds[0])).length, 0)

    // A newer note replaces the one shown; the history is kept. An empty note is none.
    const newer = note(4, '')
    assert.equal((await post(po.lineIds[0], newer)).status, 200)
    assert.equal((await post(po.lineIds[0], { ...newer, note: null })).status, 200)
    assert.deepEqual((await notes(po.lineIds[0])).map((n) => n.note), ['Back order, week 2', null])
    assert.equal((await itemOf(po.lineIds[0])).comingLater.note, null)
    assert.equal((await pageLine(po)).comingLater!.note, null)
    // The replaced one is still acknowledged.
    assert.equal((await post(po.lineIds[0], body)).status, 200)

    // More arrives: a new figure, so the old one is refused; the repeat still answers.
    await arrive(po, [1])
    assert.deepEqual(error(await post(po.lineIds[0], note(4))), [409, 'changed'])
    assert.equal((await post(po.lineIds[0], body)).status, 200)
    assert.equal((await itemOf(po.lineIds[0])).qtyShort, '3')

    // The rest arrives: the line and its note are gone.
    await arrive(po, [3])
    assert.equal(await itemOf(po.lineIds[0]), undefined)
    assert.equal((await pageLine(po)).comingLater, null)
    assert.deepEqual(error(await post(po.lineIds[0], note(3))), [409, 'changed'])
    assert.equal((await post(po.lineIds[0], body)).status, 200)
    assert.equal((await notes(po.lineIds[0])).length, 2)
  })

  await t.test('a note is over once its quantity has arrived, also when the line is raised; a part receipt leaves it with its quantity', async () => {
    const po = await mkShort([10], [4])
    assert.equal((await post(po.lineIds[0], note(6, 'six to come'))).status, 200)
    await arrive(po, [2])
    let item = await itemOf(po.lineIds[0])
    assert.deepEqual([item.qtyShort, item.comingLater.qty, item.comingLater.note], ['4', '6', 'six to come'])
    assert.equal((await pageLine(po)).comingLater!.qty, '6')
    await arrive(po, [4])
    await db.purchaseOrderLine.update({ where: { id: po.lineIds[0] }, data: { qty: 13 } })
    await db.purchaseOrder.update({ where: { id: po.id }, data: { status: 'PARTIALLY_RECEIVED' } })
    item = await itemOf(po.lineIds[0])
    assert.deepEqual([item.qtyShort, item.comingLater], ['3', null], 'the new 3 do not carry the old note')
    assert.equal((await pageLine(po)).comingLater, null)
    // A new note on them is shown.
    assert.equal((await post(po.lineIds[0], note(3))).status, 200)
    assert.equal((await itemOf(po.lineIds[0])).comingLater.qty, '3')
  })

  await t.test('units a warehouse connector booked in count as arrived for a note', async () => {
    const po = await mkShort([10], [4])
    assert.equal((await post(po.lineIds[0], note(6))).status, 200)
    const asn = await db.wmsAsnMap.create({
      data: {
        connector: 'mintsoft', externalAsnId: `${run}-asn-${randomUUID()}`, sourceType: 'PURCHASE_ORDER', sourceId: po.id, warehouseId: gic.id, status: 'BOOKED_IN', closedAt: new Date(), // wms-connector-boundary-ok: a test fixture row, not a core flow branch
        lines: { create: [{ externalAsnLineId: `${run}-asnl-${randomUUID()}`, sourceType: 'PURCHASE_ORDER_LINE', sourceLineId: po.lineIds[0], productId: po.products[0].id, sku: po.products[0].sku, expectedQty: 6, qtyAccountedViaSnapshot: 6 }] },
      },
    })
    asnIds.push(asn.id)
    await db.purchaseOrderLine.update({ where: { id: po.lineIds[0] }, data: { qty: 12 } })
    const item = await itemOf(po.lineIds[0])
    assert.deepEqual([item.qtyShort, item.comingLater], ['2', null])
    assert.equal((await pageLine(po)).comingLater, null)
  })

  await t.test('figures, texts and resolutions that are refused write nothing', async () => {
    const po = await mkShort([5], [3.5])
    const line = po.lineIds[0]
    assert.equal((await itemOf(line)).qtyShort, '1.5')
    assert.deepEqual(error(await post(line, note(1))), [409, 'changed'])
    assert.deepEqual(error(await post(line, note(2))), [409, 'changed'])
    for (const body of [
      note(1.50001), note(0), note(1.5, 'x'.repeat(501)), note(1.5, 'a\u0000b'), note(1.5, 'a\ud800b'),
      note(1.5, undefined, { qty: '1.5' }), note(1.5, undefined, { resolution: 'LATER' }), note(1.5, undefined, { requestId: 'x' }),
    ]) {
      assert.deepEqual(error(await post(line, body)), [400, 'invalid'], JSON.stringify(body))
    }
    // Closing needs a PIN sign-in; this scanner asks for none, so it acts as Warehouse (tests/db/mobile-api-close-short).
    for (const resolution of ['SUPPLIER_REFUND', 'WRITTEN_OFF']) {
      assert.deepEqual(error(await post(line, note(1.5, undefined, { resolution, qtyMissing: 1.5 }))), [403, 'forbidden'])
    }
    assert.equal((await notes(line)).length, 0)
    const long = note(1.5, '<b>x</b>'.padEnd(500, '.'))
    assert.equal((await post(line, long)).status, 200)
    assert.equal((await itemOf(line)).comingLater.note, long.note, 'kept as plain text')
  })

  await t.test('a role that may not receive gets 403; one requestId belongs to one write', async () => {
    const po = await mkShort([5], [1])
    assert.deepEqual(error(await post(po.lineIds[0], note(4), finance.token)), [403, 'forbidden'])
    const receipt = randomUUID()
    await arrive(po, [1], receipt)
    assert.deepEqual(error(await post(po.lineIds[0], note(3, undefined, { requestId: receipt }))), [409, 'conflict'])
    const used = note(3)
    assert.equal((await post(po.lineIds[0], used)).status, 200)
    const res = await call(receive.POST, device.token, { body: { requestId: used.requestId, lines: [{ poLineId: po.lineIds[0], qty: 1 }] }, params: { id: po.id } })
    assert.deepEqual(error(res), [409, 'conflict'])
    assert.equal((await notes(po.lineIds[0])).length, 1)
  })

  await t.test('API off: only a committed note is acknowledged', async () => {
    const po = await mkShort([5], [1])
    const body = note(4, 'soon')
    assert.equal((await post(po.lineIds[0], body)).status, 200)
    await setSwitch(false)
    try {
      assert.deepEqual((await post(po.lineIds[0], body)).body, { requestId: body.requestId })
      assert.deepEqual(error(await post(po.lineIds[0], { ...body, note: 'other' })), [409, 'conflict'])
      assert.equal((await post(po.lineIds[0], note(4))).status, 404)
      assert.equal((await call(incomplete.GET, device.token)).status, 404)
    } finally {
      await setSwitch(true)
    }
    assert.equal((await notes(po.lineIds[0])).length, 1)
  })

  await t.test('a deleted author is "a former user"; the notes go with their line', async () => {
    const po = await mkShort([5, 2], [1, 0])
    const leaver = await mkDevice({ role: 'WAREHOUSE', requirePin: false })
    assert.equal((await post(po.lineIds[1], note(2), leaver.token)).status, 200)
    await db.mobileDevice.deleteMany({ where: { userId: leaver.user.id } })
    await db.user.delete({ where: { id: leaver.user.id } })
    assert.equal((await pageLine(po, 1)).comingLater!.by, 'a former user')
    await db.purchaseOrderLine.delete({ where: { id: po.lineIds[1] } })
    assert.equal(await db.purchaseOrderLineShortNote.count({ where: { poLineId: po.lineIds[1] } }), 0)
  })
})
