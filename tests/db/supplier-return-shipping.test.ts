/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import PDFDocument from 'pdfkit'

/**
 * SUPPLIER RETURNS STILL TO BE SHIPPED, against a real database: a booking from the page or the scanner starts waiting and books
 * exactly the movements and postings it did; marking records only; the returns note carries no price. The two-people race is
 * tests/concurrency/supplier-return-shipping.concurrent.test.ts.
 * GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

let session: any = null
mock.module('@/lib/auth', { namedExports: { auth: async () => session } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

// Every string drawn into a PDF: the embedded font stores glyph numbers, so the bytes cannot be searched.
const drawn: string[] = []
const originalText = PDFDocument.prototype.text
PDFDocument.prototype.text = function (this: any, value: unknown, ...rest: unknown[]) {
  drawn.push(String(value))
  return (originalText as any).call(this, value, ...rest)
} as never

const SETTING_KEYS = [
  'goods_in_warehouse_id', 'plugin_xero_enabled', 'xero_sync_enabled', 'xero_sync_stock_receipt',
  'xero_inventory_account', 'xero_transit_account', 'xero_stock_adjustment_account',
]
const UNIT_COST = 137.31

test('supplier returns still to be shipped', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct, qtyAt } = fx
  const scannerReturns = await import('../../app/api/mobile/v1/supplier-returns/route.ts')
  const noteRoute = await import('../../app/api/supplier-returns/note/route.ts')
  const orders = await import('../../app/actions/purchase-orders.ts')
  const actions = await import('../../app/actions/supplier-returns.ts')

  const previousSettings = await db.setting.findMany({ where: { key: { in: SETTING_KEYS } } })
  const poIds: string[] = []
  const supplierIds: string[] = []
  const mkSupplier = async (suffix: string) => {
    const supplier = await db.supplier.create({ data: { name: `${run} ${suffix}`, currency: 'GBP', addressLine1: `1 ${suffix} Road`, city: 'Brno', contactName: 'Ana' } })
    supplierIds.push(supplier.id)
    return supplier
  }
  const supplier = await mkSupplier('alpha')
  const other = await mkSupplier('beta')

  t.after(async () => {
    const products = (await db.product.findMany({ where: { sku: { startsWith: run } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: products } }
    const byPo = { poId: { in: poIds } }
    const movements = (await db.stockMovement.findMany({ where: byProduct, select: { id: true } })).map((m) => m.id)
    const returnIds = (await db.purchaseReturn.findMany({ where: byPo, select: { id: true } })).map((r) => r.id)
    const entityIds = [...poIds, ...products, ...movements, ...returnIds]
    await db.activityLog.deleteMany({ where: { entityId: { in: entityIds } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: entityIds } } })
    await db.grirSubledgerMovement.deleteMany({ where: byPo })
    await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: { in: entityIds } } })
    await db.cogsEntry.deleteMany({ where: { costLayer: byProduct } })
    await db.costLayer.deleteMany({ where: byProduct })
    await db.stockMovement.deleteMany({ where: byProduct })
    await db.purchaseReturnLine.deleteMany({ where: { returnId: { in: returnIds } } })
    await db.purchaseReturn.deleteMany({ where: byPo })
    await db.purchaseReceiptLine.deleteMany({ where: { poLine: byPo } })
    await db.purchaseReceipt.deleteMany({ where: byPo })
    await db.purchaseOrderLine.deleteMany({ where: byPo })
    await db.purchaseOrder.deleteMany({ where: { id: { in: poIds } } })
    await db.supplierProduct.deleteMany({ where: { supplierId: { in: supplierIds } } })
    await db.supplier.deleteMany({ where: { id: { in: supplierIds } } })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { id: { in: products } } })
    await db.warehouse.deleteMany({ where: { code: { startsWith: run } } })
    await db.setting.deleteMany({ where: { key: { in: SETTING_KEYS } } })
    for (const row of previousSettings) await db.setting.create({ data: { key: row.key, value: row.value } })
    await fx.restore()
  })

  const device = await mkDevice({ requirePin: false })
  const as = (role: string) => {
    session = { user: { id: device.user.id, email: device.user.email, name: 'x', role, supplierId: null, totpEnabled: false, totpVerified: true } }
  }
  as('ADMIN')
  const gic = await mkWarehouse('gic')
  for (const [key, value] of [
    ['goods_in_warehouse_id', gic.id], ['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_sync_stock_receipt', 'submitted'],
    ['xero_inventory_account', '630'], ['xero_transit_account', '631'], ['xero_stock_adjustment_account', '632'],
  ]) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })

  let serial = 0
  async function mkOrder(supplierId: string = supplier.id) {
    serial += 1
    const product = await mkProduct(`p${serial}`)
    const po = await db.purchaseOrder.create({
      data: {
        reference: `${run}-PO${serial}`, supplierId, currency: 'GBP', fxRateToBase: 1, status: 'PO_SENT',
        subtotalForeign: UNIT_COST * 10, subtotalBase: UNIT_COST * 10, totalForeign: UNIT_COST * 10, totalBase: UNIT_COST * 10, destinationWarehouseId: gic.id,
        lines: { create: [{ productId: product.id, qty: 10, sortOrder: 0, unitCostForeign: UNIT_COST, unitCostBase: UNIT_COST, landedUnitCostBase: UNIT_COST, totalForeign: UNIT_COST * 10, totalBase: UNIT_COST * 10 }] },
      },
      include: { lines: true },
    })
    poIds.push(po.id)
    const received = await orders.receivePurchaseOrder(po.id, [{ poLineId: po.lines[0]!.id, qtyReceived: 10, warehouseId: gic.id }])
    assert.equal(received.success, true, received.error)
    return { id: po.id, reference: po.reference, lineId: po.lines[0]!.id, productId: product.id, sku: product.sku }
  }
  type Order = Awaited<ReturnType<typeof mkOrder>>
  const pageReturn = async (po: Order, qty: number, note?: string) => {
    const result = await orders.returnPurchaseOrder(po.id, [{ poLineId: po.lineId, qtyReturned: qty, warehouseId: gic.id }], 'faulty batch', note, randomUUID())
    assert.equal(result.success, true, result.error)
    return db.purchaseReturn.findFirstOrThrow({ where: { poId: po.id }, orderBy: { createdAt: 'desc' } })
  }
  const stored = (id: string) => db.purchaseReturn.findUniqueOrThrow({ where: { id } })
  const shippingOf = async (id: string) => {
    const row = await stored(id)
    return [row.state, row.shippedAt !== null, row.shippedById, row.carrier, row.trackingNumber]
  }
  /** Everything a return books: stock, movements and each ledger's rows. */
  const books = async (po: Order, returnId: string) => ({
    stock: await qtyAt(po.productId, gic.id),
    movements: (await db.stockMovement.findMany({ where: { productId: po.productId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }))
      .map((m) => [m.type, m.qty.toString(), m.fromWarehouseId, m.toWarehouseId, m.referenceType, m.unitCostBase?.toString() ?? null]),
    postings: (await db.accountingSyncLog.findMany({ where: { referenceId: returnId } })).map((r) => [r.type, (r.payload as any).lines.map((l: any) => [l.accountCode, l.debit ?? 0, l.credit ?? 0])]),
    grir: (await db.grirSubledgerMovement.findMany({ where: { poId: po.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })).map((r) => [r.sourceType, r.baseDelta.toString()]),
    creditNotes: await db.supplierCreditNote.count({ where: { poId: po.id } }),
    order: (await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status,
  })
  const listed = async () => {
    const list = await actions.getSupplierReturnList()
    const ids = (groups: typeof list.waiting) => groups.filter((g) => supplierIds.includes(g.supplierId)).map((g) => [g.supplierId, g.returns.map((r) => r.id)])
    return { list, waiting: ids(list.waiting), shipped: ids(list.shipped) }
  }
  const note = async (ids: string) => {
    drawn.length = 0
    return noteRoute.GET(new Request(`http://localhost/api/supplier-returns/note?ids=${ids}`))
  }

  const first = await mkOrder()
  const second = await mkOrder()
  const foreign = await mkOrder(other.id)
  let a = ''
  let b = ''
  let c = ''

  await t.test('a page return and a scanner return start waiting, and book what a return books', async () => {
    const row = await pageReturn(first, 2, 'crushed box')
    a = row.id
    assert.deepEqual(await shippingOf(a), ['AWAITING_SHIPMENT', false, null, null, null])
    assert.deepEqual(await books(first, a), {
      stock: 8,
      movements: [
        ['PURCHASE_RECEIPT', '10', null, gic.id, 'PurchaseOrder', String(UNIT_COST)],
        ['ADJUSTMENT', '2', gic.id, null, 'PurchaseReturn', String(UNIT_COST)],
      ],
      postings: [['INVENTORY_ADJUSTMENT', [['631', 274.62, 0], ['630', 0, 274.62]]]],
      grir: (await books(first, a)).grir,
      creditNotes: 0,
      order: 'PARTIALLY_RETURNED',
    })
    assert.deepEqual((await books(first, a)).grir.at(-1), ['SUPPLIER_RETURN', '-274.62'])

    const requestId = randomUUID()
    const res = await call(scannerReturns.POST, device.token, { body: { requestId, poLineId: second.lineId, warehouseId: gic.id, qty: 3, outcome: 'CREDIT', reasonId: 'srr_damaged' } })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    b = (await db.purchaseReturn.findUniqueOrThrow({ where: { idempotencyKey: requestId } })).id
    assert.deepEqual(await shippingOf(b), ['AWAITING_SHIPMENT', false, null, null, null])
    c = (await pageReturn(foreign, 1)).id
  })

  await t.test('the list groups per supplier; a return booked before this was recorded is never listed', async () => {
    const old = await db.purchaseReturn.create({ data: { poId: first.id, reference: `${run}-OLD`, lines: { create: [{ poLineId: first.lineId, qtyReturned: 1, warehouseId: gic.id }] } } })
    const { list, waiting, shipped } = await listed()
    assert.deepEqual(waiting, [[supplier.id, [a, b]], [other.id, [c]]])
    assert.deepEqual(shipped, [])
    const item = list.waiting.find((g) => g.supplierId === supplier.id)!.returns[0]!
    assert.deepEqual(
      [item.poId, item.poReference, item.reason, item.notes, item.lines.map((l) => [l.sku, l.name, l.qty, l.warehouse])],
      [first.id, first.reference, 'faulty batch', 'crushed box', [[first.sku, first.sku, 2, gic.name]]],
    )
    assert.equal(JSON.stringify(list).includes('137.31'), false, 'no cost reaches the page')
    // Nor can it be marked, or un-shipped into the waiting list.
    assert.equal((await actions.markSupplierReturnsShipped([old.id])).success, false)
    assert.equal((await actions.markSupplierReturnsNotShipped([old.id])).success, false)
    assert.equal((await stored(old.id)).state, null)
  })

  await t.test('a selection with another supplier, a shipped or unknown return is refused whole', async () => {
    const mixed = await actions.markSupplierReturnsShipped([a, c])
    assert.equal(mixed.success, false)
    assert.match(mixed.error!, /one supplier/)
    assert.match((await actions.markSupplierReturnsShipped([a, 'nope'])).error!, /no longer exists/)
    assert.match((await actions.markSupplierReturnsShipped([])).error!, /at least one/)
    assert.match((await actions.markSupplierReturnsShipped(Array.from({ length: 51 }, (_, i) => `i${i}`))).error!, /no more than 50/)
    assert.match((await actions.markSupplierReturnsShipped([a, 'x y'])).error!, /Invalid selection/)
    assert.match((await actions.markSupplierReturnsShipped([a], { carrier: 'x'.repeat(101) })).error!, /carrier is longer/)
    assert.match((await actions.markSupplierReturnsShipped([a], { trackingNumber: 'x'.repeat(101) })).error!, /tracking number is longer/)
    assert.equal((await stored(a)).state, 'AWAITING_SHIPMENT')
    assert.equal((await actions.markSupplierReturnsShipped([b])).success, true)
    const half = await actions.markSupplierReturnsShipped([a, b], { carrier: 'DPD' })
    assert.equal(half.success, false)
    assert.match(half.error!, /not waiting/)
    assert.deepEqual(await shippingOf(a), ['AWAITING_SHIPMENT', false, null, null, null])
    assert.deepEqual(await shippingOf(b), ['SHIPPED', true, device.user.id, null, null])
    assert.equal((await actions.markSupplierReturnsNotShipped([b])).success, true)
  })

  await t.test('mark, correct and undo record only: nothing is booked or posted', async () => {
    const before = [await books(first, a), await books(second, b)]
    const logged = () => db.activityLog.findMany({ where: { entityId: first.id, action: { startsWith: 'return_' } }, orderBy: { createdAt: 'asc' } })
    const earlier = (await logged()).length
    assert.equal((await actions.updateSupplierReturnTracking([a], { trackingNumber: 'T0' })).success, false, 'nothing to correct before it is shipped')

    assert.deepEqual(await actions.markSupplierReturnsShipped([a, b], { carrier: '  DPD ', trackingNumber: 'T1' }), { success: true })
    assert.deepEqual(await shippingOf(a), ['SHIPPED', true, device.user.id, 'DPD', 'T1'])
    assert.deepEqual(await shippingOf(b), ['SHIPPED', true, device.user.id, 'DPD', 'T1'])
    let now = await listed()
    assert.deepEqual(now.waiting, [[other.id, [c]]])
    assert.deepEqual(now.shipped.map(([id, ids]) => [id, [...(ids as string[])].sort()]), [[supplier.id, [a, b].sort()]])

    const shippedAt = (await stored(a)).shippedAt
    assert.deepEqual(await actions.updateSupplierReturnTracking([a], { carrier: 'UPS', trackingNumber: 'T2' }), { success: true })
    assert.deepEqual(await shippingOf(a), ['SHIPPED', true, device.user.id, 'UPS', 'T2'])
    assert.deepEqual((await stored(a)).shippedAt, shippedAt)
    const detail = await orders.getPurchaseOrder(first.id)
    const shown = detail!.returns.find((r) => r.id === a)!
    assert.deepEqual([shown.state, shown.shippedAt, shown.carrier, shown.trackingNumber], ['SHIPPED', shippedAt!.toISOString(), 'UPS', 'T2'])

    assert.deepEqual(await actions.markSupplierReturnsNotShipped([a]), { success: true })
    assert.deepEqual(await shippingOf(a), ['AWAITING_SHIPMENT', false, null, null, null])
    now = await listed()
    assert.deepEqual(now.waiting, [[supplier.id, [a]], [other.id, [c]]])
    assert.deepEqual([await books(first, a), await books(second, b)], before)

    const entries = (await logged()).slice(earlier)
    assert.deepEqual(entries.map((e) => [e.action, e.userId]), [
      ['return_shipped', device.user.id], ['return_tracking_changed', device.user.id], ['return_unshipped', device.user.id],
    ])
    assert.equal((entries[2]!.metadata as any).previousTrackingNumber, 'T2')

    // Shipped long ago drops off the list.
    await db.purchaseReturn.update({ where: { id: b }, data: { shippedAt: new Date(Date.now() - 91 * 86_400_000) } })
    assert.deepEqual((await listed()).shipped, [])
  })

  await t.test('only a role that may book a supplier return reads or changes the list', async () => {
    for (const role of ['FINANCE', 'READONLY', 'SUPPLIER']) {
      as(role)
      for (const attempt of [
        () => actions.getSupplierReturnList(),
        () => actions.markSupplierReturnsShipped([a]),
        () => actions.markSupplierReturnsNotShipped([b]),
        () => actions.updateSupplierReturnTracking([b], { trackingNumber: 'X' }),
      ]) await assert.rejects(attempt, /missing permission purchasing\.receive/, role)
      assert.equal((await note(a)).status, 403, role)
    }
    as('WAREHOUSE')
    assert.equal((await note(a)).status, 200)
    assert.equal((await actions.getSupplierReturnList()).waiting.length > 0, true)
    as('ADMIN')
    assert.equal((await stored(a)).state, 'AWAITING_SHIPMENT')
    assert.equal((await stored(b)).trackingNumber, 'T1')
  })

  await t.test('the returns note: one supplier, the references and SKUs, no price', async () => {
    await db.supplierProduct.create({ data: { supplierId: supplier.id, productId: first.productId, supplierSku: 'THEIR-77', lastUnitCost: UNIT_COST, currency: 'GBP' } })
    await db.purchaseReturn.update({ where: { id: b }, data: { carrier: 'DPD', trackingNumber: 'T1' } })
    const res = await note(`${a},${b}`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'application/pdf')
    assert.equal(new TextDecoder().decode((await res.arrayBuffer()).slice(0, 5)), '%PDF-')
    const text = drawn.join('\n')
    for (const expected of [
      supplier.name, '1 alpha Road', first.reference, second.reference, first.sku, second.sku, 'THEIR-77',
      'Reason: faulty batch', 'Reason: Damaged', 'Note: crushed box', 'Tracking: DPD T1',
    ]) assert.ok(text.includes(expected), `the note says ${expected}: ${text}`)
    for (const money of ['137.31', '137,31', '274.62', '411.93', '£', 'GBP']) assert.equal(text.includes(money), false, `no price: ${money}`)

    assert.equal((await note(`${a},${c}`)).status, 400, 'two suppliers')
    assert.equal((await note(`${a},nope`)).status, 404)
    assert.equal((await note('')).status, 400)
    assert.equal((await note('a%20b')).status, 400)
    assert.equal((await note(Array.from({ length: 51 }, (_, i) => `i${i}`).join(','))).status, 400)
  })

  await t.test('a return stays on one page with its heading when it fits on a page', async () => {
    const { renderReturnsNote } = await import('../../lib/purchasing/supplier-returns-note.ts')
    const pages = new Map<string, Set<unknown>>()
    const recording = PDFDocument.prototype.text
    PDFDocument.prototype.text = function (this: any, value: unknown, ...rest: unknown[]) {
      const key = /RTN-(\d+)|^L(\d+)-/.exec(String(value))
      if (key) { const n = key[1] ?? key[2]!; pages.set(n, (pages.get(n) ?? new Set()).add(this.page)) }
      return (recording as any).call(this, value, ...rest)
    }
    try {
      await renderReturnsNote({
        supplier: { id: 's', name: 'Supplier', contactName: null, address: '1 Road' },
        returns: [8, 9, 10, 11, 12, 13].map((count, n) => ({
          reference: `RTN-${n}`, poReference: `PO-${n}`, returnedAt: new Date(), outcome: null, reason: 'Damaged', notes: 'box crushed', carrier: null, trackingNumber: null,
          lines: Array.from({ length: count }, (_, i) => ({ sku: `L${n}-${i}`, supplierSku: '', description: 'Part', qty: 1 })),
        })),
      })
    } finally { PDFDocument.prototype.text = recording }
    assert.deepEqual([...pages].map(([n, on]) => [n, on.size]), ['0', '1', '2', '3', '4', '5'].map((n) => [n, 1]))
  })
})
