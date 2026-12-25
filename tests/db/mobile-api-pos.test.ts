/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * SCANNER API, PURCHASE ORDER ENDPOINTS, against a real database (app/api/mobile/v1/pos).
 *
 * A receipt books into the order's own destination; a repeated requestId answers the original success before any refusal
 * that depends on state, books once, and is a conflict when the content differs.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

const keys = (value: object) => Object.keys(value).sort()
const EXPECTED_KEYS = ['expectedDelivery', 'id', 'linesOpen', 'reference', 'status', 'supplier', 'trackingNumber']

test('scanner API: purchase orders', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct, qtyAt, setSwitch } = fx
  const route = async (path: string) => import(`../../app/api/mobile/v1/pos/${path}/route.ts`)
  const expected = await route('expected')
  const detail = await route('[id]')
  const receive = await route('[id]/receive')
  t.after(fx.restore)

  const goodsIn = await mkWarehouse('gic')
  const supplier = await db.supplier.create({ data: { name: `${run} supplier`, currency: 'GBP' } })
  const device = await mkDevice({ requirePin: false })
  let serial = 0

  const mkPo = async (qtys: number[], data: Record<string, unknown> = {}) => {
    serial += 1
    const products = await Promise.all(qtys.map((_q, i) => mkProduct(`po${serial}-${i}`)))
    const po = await db.purchaseOrder.create({
      data: {
        reference: `${run}-PO${serial}`, supplierId: supplier.id, status: 'PO_SENT', currency: 'GBP', fxRateToBase: 1,
        subtotalForeign: 0, subtotalBase: 0, totalForeign: 0, totalBase: 0, destinationWarehouseId: goodsIn.id, ...data,
        lines: {
          create: qtys.map((qty, i) => ({ productId: products[i].id, qty, unitCostForeign: 2, unitCostBase: 2, totalForeign: 2 * qty, totalBase: 2 * qty, sortOrder: i })),
        },
      },
      include: { lines: { orderBy: { sortOrder: 'asc' } } },
    })
    return { po, products }
  }
  const post = (poId: string, body: unknown) => call(receive.POST, device.token, { body, params: { id: poId } })
  const statusOf = async (poId: string) => (await db.purchaseOrder.findUniqueOrThrow({ where: { id: poId } })).status
  const receipts = (poId: string) => db.purchaseReceipt.count({ where: { poId } })

  await t.test('expected and detail have exactly the contracted keys, soonest first, undated last', async () => {
    const late = await mkPo([1], { expectedDelivery: new Date('2031-02-01') })
    const none = await mkPo([1])
    const soon = await mkPo([10], { expectedDelivery: new Date('2031-01-01'), status: 'SHIPPED', trackingNumber: 'TRK1' })
    await mkPo([1], { status: 'DRAFT' })
    const res = await call(expected.GET, device.token)
    assert.equal(res.status, 200)
    const mine = res.body.items.filter((p: any) => p.reference.startsWith(run))
    assert.deepEqual(mine.map((p: any) => p.id), [soon.po.id, late.po.id, none.po.id])
    assert.deepEqual(keys(mine[0]), EXPECTED_KEYS)
    assert.deepEqual([mine[0].trackingNumber, mine[0].linesOpen, mine[0].supplier], ['TRK1', 1, `${run} supplier`])

    const one = await call(detail.GET, device.token, { params: { id: soon.po.id } })
    assert.deepEqual(keys(one.body), [...EXPECTED_KEYS, 'destinationWarehouseId', 'lines'].sort())
    assert.deepEqual(keys(one.body.lines[0]), ['barcode', 'id', 'name', 'productId', 'qtyAwaitingReplacement', 'qtyOrdered', 'qtyOutstanding', 'sku'])
    assert.deepEqual([one.body.lines[0].qtyOrdered, one.body.lines[0].qtyOutstanding], ['10', '10'])
    const missing = await call(detail.GET, device.token, { params: { id: 'nope' } })
    assert.deepEqual([missing.status, missing.body.error.code], [404, 'not_found'])
    const receiveMissing = await post('nope', { requestId: randomUUID(), lines: [{ poLineId: 'x', qty: 1 }] })
    assert.deepEqual([receiveMissing.status, receiveMissing.body.error.code], [404, 'not_found'])
  })

  await t.test('7 of 10 received twice: success both times, 7 booked', async () => {
    const { po, products } = await mkPo([10])
    const body = { requestId: randomUUID(), lines: [{ poLineId: po.lines[0].id, qty: 7 }] }
    const first = await post(po.id, body)
    assert.deepEqual([first.status, first.body], [200, { requestId: body.requestId, warnings: [] }], JSON.stringify(first.body))
    const again = await post(po.id, body)
    assert.deepEqual([again.status, again.body], [200, { requestId: body.requestId, warnings: [] }])
    assert.equal(await qtyAt(products[0].id, goodsIn.id), 7)
    assert.equal(await statusOf(po.id), 'PARTIALLY_RECEIVED')
    assert.equal(await receipts(po.id), 1)
    const one = await call(detail.GET, device.token, { params: { id: po.id } })
    assert.equal(one.body.lines[0].qtyOutstanding, '3')

    // Same requestId, different content: a conflict that books nothing.
    for (const other of [[{ poLineId: po.lines[0].id, qty: 3 }], [{ poLineId: 'other-line', qty: 7 }]]) {
      const res = await post(po.id, { requestId: body.requestId, lines: other })
      assert.deepEqual([res.status, res.body.error.code], [409, 'conflict'])
    }
    const elsewhere = await mkPo([10])
    const res = await post(elsewhere.po.id, { requestId: body.requestId, lines: [{ poLineId: elsewhere.po.lines[0].id, qty: 7 }] })
    assert.deepEqual([res.status, res.body.error.code], [409, 'conflict'])
    assert.equal(await qtyAt(products[0].id, goodsIn.id), 7)
    assert.equal(await receipts(elsewhere.po.id), 0)
  })

  await t.test('two lines of one product received separately: a token replays its own line only', async () => {
    const product = await mkProduct('twin-lines')
    const line = (sortOrder: number) => ({ productId: product.id, qty: 2, unitCostForeign: 2, unitCostBase: 2, totalForeign: 4, totalBase: 4, sortOrder })
    const po = await db.purchaseOrder.create({
      data: {
        reference: `${run}-PO-TWIN`, supplierId: supplier.id, status: 'PO_SENT', currency: 'GBP', fxRateToBase: 1,
        subtotalForeign: 0, subtotalBase: 0, totalForeign: 0, totalBase: 0, destinationWarehouseId: goodsIn.id,
        lines: { create: [line(0), line(1)] },
      },
      include: { lines: { orderBy: { sortOrder: 'asc' } } },
    })
    const [a, b] = po.lines.map((l) => l.id)
    const tokenA = randomUUID()
    assert.equal((await post(po.id, { requestId: tokenA, lines: [{ poLineId: a, qty: 2 }] })).status, 200)
    assert.equal((await post(po.id, { requestId: randomUUID(), lines: [{ poLineId: b, qty: 2 }] })).status, 200)

    const wrong = await post(po.id, { requestId: tokenA, lines: [{ poLineId: b, qty: 2 }] })
    assert.deepEqual([wrong.status, wrong.body.error?.code], [409, 'conflict'], JSON.stringify(wrong.body))
    const right = await post(po.id, { requestId: tokenA, lines: [{ poLineId: a, qty: 2 }] })
    assert.deepEqual([right.status, right.body], [200, { requestId: tokenA, warnings: [] }])
    assert.equal(await qtyAt(product.id, goodsIn.id), 4)
    assert.equal(await receipts(po.id), 2)

    // A token whose receipt record cannot be identified is never guessed at.
    await db.purchaseReceipt.update({ where: { externalKey: `manual-receipt:${tokenA}` }, data: { externalKey: null } })
    const unlinked = await post(po.id, { requestId: tokenA, lines: [{ poLineId: a, qty: 2 }] })
    assert.deepEqual([unlinked.status, unlinked.body.error?.code], [409, 'conflict'])
    assert.equal(await receipts(po.id), 2)
  })

  await t.test('a receipt that completed the order, repeated: success, stock once, also with the switch off', async () => {
    const { po, products } = await mkPo([4, 2])
    const body = { requestId: randomUUID(), lines: po.lines.map((line) => ({ poLineId: line.id, qty: Number(line.qty) })) }
    assert.equal((await post(po.id, body)).status, 200)
    assert.equal(await statusOf(po.id), 'RECEIVED')
    const again = await post(po.id, body)
    assert.deepEqual([again.status, again.body.requestId], [200, body.requestId], JSON.stringify(again.body))
    await setSwitch(false)
    try {
      const off = await post(po.id, body)
      assert.deepEqual([off.status, off.body.requestId], [200, body.requestId])
      assert.equal((await post(po.id, { ...body, requestId: randomUUID() })).status, 404)
    } finally {
      await setSwitch(true)
    }
    assert.deepEqual([await qtyAt(products[0].id, goodsIn.id), await qtyAt(products[1].id, goodsIn.id)], [4, 2])
    assert.equal(await receipts(po.id), 1)
    const fresh = await post(po.id, { ...body, requestId: randomUUID() })
    assert.deepEqual([fresh.status, fresh.body.error.code], [422, 'refused'])
  })

  await t.test('two copies of one receipt at once both succeed and book once', async () => {
    const { po, products } = await mkPo([5])
    const body = { requestId: randomUUID(), lines: [{ poLineId: po.lines[0].id, qty: 5 }] }
    const both = await Promise.all([post(po.id, body), post(po.id, body)])
    assert.deepEqual(both.map((r) => r.status), [200, 200], JSON.stringify(both.map((r) => r.body)))
    assert.equal(await qtyAt(products[0].id, goodsIn.id), 5)
    assert.equal(await receipts(po.id), 1)
  })

  await t.test('an order going to a warehouse run by an external WMS is refused on detail and receive; a committed receipt still replays', async () => {
    const theirs = await mkWarehouse('3pl')
    const { po, products } = await mkPo([2], { destinationWarehouseId: theirs.id })
    const body = { requestId: randomUUID(), lines: [{ poLineId: po.lines[0].id, qty: 1 }] }
    assert.equal((await post(po.id, body)).status, 200)
    const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `${run}-conn` } })
    const binding = await db.externalWmsBinding.create({ data: { connectionId: connection.id, connector: 'mintsoft', warehouseId: theirs.id, externalWarehouseId: `${run}-ext` } })
    try {
      const one = await call(detail.GET, device.token, { params: { id: po.id } })
      assert.deepEqual([one.status, one.body.error?.code], [422, 'refused'], JSON.stringify(one.body))
      assert.match(one.body.error.message, /external warehouse system/)
      const fresh = await post(po.id, { ...body, requestId: randomUUID() })
      assert.deepEqual([fresh.status, fresh.body.error?.code], [422, 'refused'])
      assert.match(fresh.body.error.message, /external warehouse system/)
      const again = await post(po.id, body)
      assert.deepEqual([again.status, again.body.requestId], [200, body.requestId])
      assert.equal(await qtyAt(products[0].id, theirs.id), 1)
      assert.equal(await receipts(po.id), 1)
    } finally {
      await db.externalWmsBinding.delete({ where: { id: binding.id } })
      await db.wmsConnection.delete({ where: { id: connection.id } })
    }
  })

  await t.test('over-receipt and a live ASN are 422 with the IMS message and book nothing', async () => {
    const { po, products } = await mkPo([3])
    const over = await post(po.id, { requestId: randomUUID(), lines: [{ poLineId: po.lines[0].id, qty: 4 }] })
    assert.deepEqual([over.status, over.body.error.code], [422, 'refused'])
    assert.match(over.body.error.message, /^Cannot receive more than outstanding qty \(3\)/)

    await db.wmsAsnMap.create({
      data: {
        connector: 'mintsoft', externalAsnId: `${run}-ASN`, sourceType: 'PURCHASE_ORDER', sourceId: po.id, warehouseId: goodsIn.id, status: 'OPEN',
        lines: { create: [{ externalAsnLineId: `${run}-ASN-1`, sourceType: 'PURCHASE_ORDER_LINE', sourceLineId: po.lines[0].id, productId: products[0].id, sku: products[0].sku, expectedQty: 3 }] },
      },
    })
    const asn = await post(po.id, { requestId: randomUUID(), lines: [{ poLineId: po.lines[0].id, qty: 1 }] })
    assert.deepEqual([asn.status, asn.body.error.code], [422, 'refused'])
    assert.match(asn.body.error.message, /^Cannot receive by hand on /)
    assert.equal(await qtyAt(products[0].id, goodsIn.id), 0)
  })
})
