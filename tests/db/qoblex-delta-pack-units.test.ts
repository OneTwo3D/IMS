import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * QOBLEX PACK UNITS against a real database and the real actions: an order in packs is stored in pieces with its packs, its receipts (in packs in Qoblex) book
 * pieces, a unit IMS cannot match refuses the record, the order import records the pack, and pack sizes are listed in size order under distinct names.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
const user = { user: { id: 'pack-units-op', role: 'ADMIN' } }

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => user, requireInternalUser: async () => user, requireRole: async () => user, requireAuth: async () => user, requireAdmin: async () => user, requireFreshPermission: async () => user, freshAuthFailureResult: () => null, requireApiAuth: async () => user } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => undefined, logActivityStrict: async () => undefined } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

const CBG = '2 Cambridge Warehouse'

test('qoblex delta: purchase orders and receipts in pack units', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const { createImsPorts } = await import('../../lib/qoblex-delta/apply-ims.ts')
  const { applyRecords } = await import('../../lib/qoblex-delta/apply.ts')
  const { classifySnapshot } = await import('../../lib/qoblex-delta/classify.ts')
  const { mintSystemImportContext } = await import('../../lib/first-load/apply/system-import-capability.ts')
  const { resolveBaseCurrencyCode } = await import('../../lib/base-currency.ts')
  type Snapshot = import('../../lib/qoblex-delta/types.ts').DeltaSnapshot
  type PurchaseOrder = import('../../lib/qoblex-delta/types.ts').QxPurchaseOrder

  const run = `QPU-${process.pid}-${randomUUID().slice(0, 8)}`
  const currency = await resolveBaseCurrencyCode({ organisation: db.organisation })
  const cambridge = await db.warehouse.upsert({ where: { code: 'CBG' }, update: {}, create: { code: 'CBG', name: 'CBG', type: 'STANDARD', availableForSale: false } })
  const supplierName = `${run} supplier`
  const supplier = await db.supplier.create({ data: { name: supplierName, currency } })
  const system = mintSystemImportContext({ runId: run, operator: 'test' })
  const ports = createImsPorts({ system, runId: run, fetchSupplier: async () => { throw new Error('the supplier exists') } })

  const TWENTY = `${run} 20pcs`
  const TWELVE = `${run} 12pcs`
  const units = [{ name: TWENTY, quantity: 20, base_measurement: 'Each' }, { name: TWELVE, quantity: 12, base_measurement: 'Each' }]
  const mkUnit = (name: string, conversionFactor: number) => db.purchaseUnit.create({ data: { name, abbreviation: name, conversionFactor, stockUnitName: 'pcs' } })
  const twenty = await mkUnit(TWENTY, 20)
  const twelve = await mkUnit(TWELVE, 12)

  const productIds: string[] = []
  const sourceIds: string[] = []
  const mkProduct = async () => {
    const sku = `${run}-${productIds.length}`
    const product = await db.product.create({ data: { sku, name: sku, type: 'SIMPLE' } })
    productIds.push(product.id)
    return product
  }
  const nextId = () => randomInt(1, 2 ** 31)
  t.after(async () => {
    const orders = await db.purchaseOrder.findMany({ where: { supplierId: supplier.id }, select: { id: true } })
    const poIds = orders.map((o) => o.id)
    await db.qoblexDeltaApplied.deleteMany({ where: { OR: [{ sourceId: { in: sourceIds } }, { runId: run }] } })
    await db.stockMovement.deleteMany({ where: { productId: { in: productIds } } })
    await db.costLayer.deleteMany({ where: { productId: { in: productIds } } })
    await db.stockLevel.deleteMany({ where: { productId: { in: productIds } } })
    await db.purchaseReceiptLine.deleteMany({ where: { receipt: { poId: { in: poIds } } } })
    await db.purchaseReceipt.deleteMany({ where: { poId: { in: poIds } } })
    await db.purchaseOrderLine.deleteMany({ where: { poId: { in: poIds } } })
    await db.purchaseOrder.deleteMany({ where: { id: { in: poIds } } })
    await db.supplierProduct.deleteMany({ where: { supplierId: supplier.id } })
    await db.purchaseUnit.deleteMany({ where: { name: { startsWith: run, mode: 'insensitive' } } })
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.supplier.delete({ where: { id: supplier.id } }).catch(() => undefined)
  })

  type Line = { sku: string; quantity: number; price: number; unit?: string | null; discount?: number }
  const order = (lines: Line[], number = `${run}-PO${nextId()}`): PurchaseOrder => ({
    id: nextId(), number, created_at: '2026-12-20T09:00:00Z', last_updated_at: '2026-12-20T09:00:00Z', status: 'Open', receiving_status: 'Pending', type: 'RegularPO', currency, shipping_location_id: 1, supplier: { id: 5, name: supplierName },
    line_items: lines.map((l) => ({ id: nextId(), product_variant: { sku: l.sku }, quantity: l.quantity, price: l.price, discount: l.discount ?? 0, quantity_unit: l.unit ?? null })), custom_lines: [], good_receipts: [],
  }) as PurchaseOrder
  /** The classified records of one order and its receipts (quantities per line, in the order line's own unit), as a run would read them. */
  const records = (po: PurchaseOrder, receipts: Array<{ id: number; lines: Array<[number, number]> }> = [], list = units) => {
    sourceIds.push(String(po.id), ...receipts.map((r) => String(r.id)), ...(po.line_items ?? []).map((l) => String(l.id)))
    const snapshot: Snapshot = {
      cutoff: new Date('2026-12-19T00:00:00Z'), locations: [{ id: 1, name: CBG, type: 'Warehouse' }], adjustmentReasons: [], units: list, adjustments: [], transfers: [], purchaseOrders: [po], linkedGoodsPos: {}, users: {}, transfersNotLeftAtCutoff: new Set<string>(), adjustmentDraftsSeen: new Set<string>(),
      receipts: receipts.map((r) => ({
        poId: po.id, poNumber: po.number ?? null, summary: { id: r.id, number: String(r.id), status: 'Authorized', location_id: 1 },
        detail: { id: r.id, status: 'Authorized', authorized_at: '2026-12-20T10:00:00Z', line_items: r.lines.map(([index, quantity]) => { const l = po.line_items![index]; return { product_variant: l.product_variant, quantity, order_item: { id: l.id, quantity_unit: l.quantity_unit } } }) },
      })),
    }
    return classifySnapshot(snapshot).filter((r) => r.class.startsWith('apply-'))
  }
  const apply = (recs: ReturnType<typeof records>) => applyRecords(recs, ports, new Date('2026-12-19T00:00:00Z'))
  const stored = async (reference: string) => db.purchaseOrder.findUniqueOrThrow({ where: { reference }, include: { lines: { orderBy: { sortOrder: 'asc' } } } })
  const figures = async (reference: string) => (await stored(reference)).lines.map((l) => ({ qty: Number(l.qty), unit: Number(l.unitCostForeign), total: Number(l.totalForeign), discount: Number(l.discountAmount), unitId: l.purchaseUnitId, packs: l.purchaseUnitQty === null ? null : Number(l.purchaseUnitQty), received: Number(l.qtyReceived) }))
  /** An order IMS holds with its lines in pieces and its packs, as the first load made it and a person corrected it. */
  const handMade = (reference: string, productId: string) => db.purchaseOrder.create({
    data: {
      reference, supplierId: supplier.id, destinationWarehouseId: cambridge.id, status: 'PO_SENT', currency, fxRateToBase: 1, subtotalForeign: 121.3, subtotalBase: 121.3, totalForeign: 121.3, totalBase: 121.3,
      lines: { create: [{ productId, qty: 100, purchaseUnitId: twenty.id, purchaseUnitQty: 5, unitCostForeign: 1.213, unitCostBase: 1.213, totalForeign: 121.3, totalBase: 121.3, sortOrder: 0 }] },
    },
  })

  await t.test('a new order with a pack line and an Each line, then a re-run that changes nothing', async () => {
    const [a, b] = [await mkProduct(), await mkProduct()]
    const po = order([{ sku: a.sku, quantity: 5, price: 24.26, unit: TWENTY, discount: 10 }, { sku: b.sku, quantity: 3, price: 0.5, unit: 'Each' }])
    const first = await apply(records(po))
    assert.deepEqual(first.map((o) => o.status), ['applied'], JSON.stringify(first))
    assert.deepEqual(await figures(po.number!), [
      // 5 x 24.26 = 121.30, less 10%: 109.17, or 1.0917 a piece.
      { qty: 100, unit: 1.0917, total: 109.17, discount: 12.13, unitId: twenty.id, packs: 5, received: 0 },
      { qty: 3, unit: 0.5, total: 1.5, discount: 0, unitId: null, packs: null, received: 0 },
    ])
    const price = await db.supplierProduct.findUniqueOrThrow({ where: { supplierId_productId: { supplierId: supplier.id, productId: a.id } } })
    assert.equal(Number(price.lastUnitCost), 1.0917)
    const before = await figures(po.number!)
    assert.deepEqual((await apply(records(po))).map((o) => o.status), ['already-applied'])
    // Also a run that lost its row: the order it finds is the one Qoblex reads now, in pieces.
    await db.qoblexDeltaApplied.deleteMany({ where: { sourceKind: 'purchase-order', sourceId: String(po.id) } })
    const resumed = await apply(records(po))
    assert.deepEqual(resumed.map((o) => o.status), ['applied'], JSON.stringify(resumed))
    assert.deepEqual(await figures(po.number!), before)
  })

  await t.test('a price that does not end per piece keeps the line total of the packs', async () => {
    const a = await mkProduct()
    const po = order([{ sku: a.sku, quantity: 100, price: 1.55, unit: TWELVE }])
    assert.deepEqual((await apply(records(po))).map((o) => o.status), ['applied'])
    assert.deepEqual(await figures(po.number!), [{ qty: 1200, unit: 0.129167, total: 155, discount: 0, unitId: twelve.id, packs: 100, received: 0 }])
    await db.qoblexDeltaApplied.deleteMany({ where: { sourceKind: 'purchase-order', sourceId: String(po.id) } })
    assert.deepEqual((await apply(records(po))).map((o) => o.status), ['applied'])
  })

  await t.test('a whole receipt books pieces', async () => {
    const [a, b] = [await mkProduct(), await mkProduct()]
    const po = order([{ sku: a.sku, quantity: 5, price: 24.26, unit: TWENTY }, { sku: b.sku, quantity: 3, price: 0.5 }])
    const outcomes = await apply(records(po, [{ id: nextId(), lines: [[0, 5], [1, 3]] }]))
    assert.deepEqual(outcomes.map((o) => o.status), ['applied', 'applied'], JSON.stringify(outcomes))
    assert.deepEqual((await figures(po.number!)).map((l) => l.received), [100, 3])
    assert.equal((await stored(po.number!)).status, 'RECEIVED')
    assert.equal(Number((await db.stockLevel.findFirstOrThrow({ where: { productId: a.id } })).quantity), 100)
  })

  await t.test('two part receipts of a pack line, the second resumed after its row was lost', async () => {
    const a = await mkProduct()
    const po = order([{ sku: a.sku, quantity: 5, price: 24.26, unit: TWENTY }])
    const [r1, r2] = [{ id: nextId(), lines: [[0, 2]] as Array<[number, number]> }, { id: nextId(), lines: [[0, 3]] as Array<[number, number]> }]
    assert.deepEqual((await apply(records(po, [r1]))).map((o) => o.status), ['applied', 'applied'])
    assert.deepEqual((await figures(po.number!)).map((l) => l.received), [40])
    assert.deepEqual((await apply(records(po, [r1, r2]))).map((o) => o.status).sort(), ['already-applied', 'already-applied', 'applied'])
    assert.deepEqual((await figures(po.number!)).map((l) => l.received), [100])
    await db.qoblexDeltaApplied.deleteMany({ where: { sourceKind: 'goods-receipt', sourceId: String(r2.id) } })
    const resumed = await apply(records(po, [r2]))
    assert.match(resumed.find((o) => o.kind === 'goods-receipt')!.reason ?? '', /already booked/)
    assert.deepEqual((await figures(po.number!)).map((l) => l.received), [100])
  })

  await t.test('an order the first load made, its packs corrected by hand, takes a receipt in packs', async () => {
    const a = await mkProduct()
    const number = `${run}-OLD`
    await handMade(`QBX-${number}`, a.id)
    const po = { ...order([{ sku: a.sku, quantity: 5, price: 24.26, unit: TWENTY }], number), created_at: '2026-12-01T00:00:00Z' }
    const outcomes = await apply(records(po, [{ id: nextId(), lines: [[0, 2]] }]))
    assert.deepEqual(outcomes.map((o) => o.status), ['applied'], JSON.stringify(outcomes))
    assert.deepEqual((await figures(`QBX-${number}`)).map((l) => l.received), [40])
    await apply(records(po, [{ id: nextId(), lines: [[0, 3]] }]))
    assert.deepEqual((await figures(`QBX-${number}`)).map((l) => l.received), [100])
  })

  await t.test('an order recorded before units were read is reported as changed, not copied again, and takes its receipt', async () => {
    const a = await mkProduct()
    const number = `${run}-REC`
    await handMade(number, a.id)
    const po = order([{ sku: a.sku, quantity: 5, price: 24.26, unit: TWENTY }], number)
    await db.qoblexDeltaApplied.create({ data: { sourceKind: 'purchase-order', sourceId: String(po.id), lineKey: '', sourceRevision: 'before-units', imsRef: number, runId: run } })
    const outcomes = await apply(records(po, [{ id: nextId(), lines: [[0, 5]] }]))
    assert.deepEqual(outcomes.map((o) => [o.kind, o.status]), [['purchase-order', 'changed-after-apply'], ['goods-receipt', 'applied']], JSON.stringify(outcomes))
    assert.equal(await db.purchaseOrder.count({ where: { reference: { in: [number, `QBX-${number}`] } } }), 1)
    assert.deepEqual((await figures(number)).map((l) => [l.qty, l.received]), [[100, 100]])
  })

  await t.test('an order found without its packs, or with other packs, is not taken for the copied one', async () => {
    const a = await mkProduct()
    const number = `${run}-NOPACK`
    const made = await handMade(number, a.id)
    const po = order([{ sku: a.sku, quantity: 5, price: 24.26, unit: TWENTY }], number)
    for (const pack of [{ purchaseUnitId: null, purchaseUnitQty: null }, { purchaseUnitId: twelve.id, purchaseUnitQty: 5 }]) {
      await db.purchaseOrderLine.updateMany({ where: { poId: made.id }, data: pack })
      const [outcome] = await apply(records(po))
      assert.notEqual(outcome.status, 'applied')
      assert.match(outcome.reason ?? '', /purchase units differ/)
      assert.equal(await db.qoblexDeltaApplied.count({ where: { sourceKind: 'purchase-order', sourceId: String(po.id) } }), 0)
    }
    await db.purchaseOrderLine.updateMany({ where: { poId: made.id }, data: { purchaseUnitId: twenty.id, purchaseUnitQty: 5 } })
    assert.deepEqual((await apply(records(po))).map((o) => o.status), ['applied'])
  })

  await t.test('a receipt is booked although the purchase unit was retired after the order was made', async () => {
    const a = await mkProduct()
    const po = order([{ sku: a.sku, quantity: 5, price: 24.26, unit: TWENTY }])
    assert.deepEqual((await apply(records(po))).map((o) => o.status), ['applied'])
    await db.purchaseUnit.update({ where: { id: twenty.id }, data: { active: false } })
    try {
      const outcomes = await apply(records(po, [{ id: nextId(), lines: [[0, 5]] }]).filter((r) => r.kind === 'goods-receipt'))
      assert.deepEqual(outcomes.map((o) => o.status), ['applied'], JSON.stringify(outcomes))
      assert.deepEqual((await figures(po.number!)).map((l) => l.received), [100])
    } finally {
      await db.purchaseUnit.update({ where: { id: twenty.id }, data: { active: true } })
    }
  })

  await t.test('a pack resized in Qoblex after the order was made refuses the receipt', async () => {
    const resized = units.map((u) => (u.name === TWENTY ? { ...u, quantity: 25 } : u))
    const receive = async (po: PurchaseOrder, list: typeof units) => (await apply(records(po, [{ id: nextId(), lines: [[0, 2]] }], list).filter((r) => r.kind === 'goods-receipt')))[0]
    const a = await mkProduct()
    const po = order([{ sku: a.sku, quantity: 5, price: 24.26, unit: TWENTY }])
    assert.deepEqual((await apply(records(po))).map((o) => o.status), ['applied'])
    // An order line without packs is checked against the IMS purchase unit instead.
    const b = await mkProduct()
    const plain = order([{ sku: b.sku, quantity: 5, price: 24.26, unit: TWENTY }], `${run}-PLAIN`)
    const made = await handMade(plain.number!, b.id)
    await db.purchaseOrderLine.updateMany({ where: { poId: made.id }, data: { purchaseUnitId: null, purchaseUnitQty: null } })
    for (const [subject, message] of [[po, /counts 25 pieces in .* 100 pieces in 5 packs/], [plain, /holds 20 and it should hold 25/]] as const) {
      const refused = await receive(subject, resized)
      assert.equal(refused.status, 'skipped', JSON.stringify(refused))
      assert.match(refused.reason ?? '', message)
      assert.deepEqual((await figures(subject.number!)).map((l) => l.received), [0])
      assert.equal((await receive(subject, units)).status, 'applied')
      assert.deepEqual((await figures(subject.number!)).map((l) => l.received), [40])
    }
  })

  await t.test('a unit that cannot be matched refuses the order and the receipt, and nothing is booked', async () => {
    const a = await mkProduct()
    const po = order([{ sku: a.sku, quantity: 5, price: 24.26, unit: TWENTY }])
    const refused = async (list: typeof units, message: RegExp) => {
      const outcomes = await apply(records(po, [], list))
      assert.deepEqual(outcomes.map((o) => o.status), ['skipped'], JSON.stringify(outcomes))
      assert.match(outcomes[0].reason ?? '', message)
      assert.equal(await db.purchaseOrder.count({ where: { reference: po.number! } }), 0)
    }
    await refused([], /not in the Qoblex list/)
    await refused([...units, { name: TWENTY, quantity: 24, base_measurement: 'Each' }], /different sizes/)
    await refused([{ name: TWENTY, quantity: 20, base_measurement: 'Metre' }], /not counted in "Each"/)
    await refused([{ name: TWENTY, quantity: 24, base_measurement: 'Each' }], /holds 20 and it should hold 24/)
    await db.purchaseUnit.update({ where: { id: twenty.id }, data: { active: false } })
    await refused(units, /no active purchase unit named/)
    await db.purchaseUnit.update({ where: { id: twenty.id }, data: { active: true } })
    const twin = await mkUnit(TWENTY.toLowerCase(), 20)
    await refused(units, /2 active purchase units/)
    await db.purchaseUnit.delete({ where: { id: twin.id } })

    assert.deepEqual((await apply(records(po))).map((o) => o.status), ['applied'])
    const receiptRecords = records(po, [{ id: nextId(), lines: [[0, 5]] }], []).filter((r) => r.kind === 'goods-receipt')
    const outcome = (await apply(receiptRecords))[0]
    assert.equal(outcome.status, 'skipped', JSON.stringify(outcome))
    assert.match(outcome.reason ?? '', /not in the Qoblex list/)
    // A receipt line without its order line, on an order with a pack line.
    const unlinked = receiptRecords.map((r) => ({ ...r, lines: [{ sku: a.sku, quantity: 5, unitProblem: 'a receipt line names no line of the order' }] }))
    assert.match((await apply(unlinked))[0].reason ?? '', /names no line of the order/)
    assert.equal(await db.stockMovement.count({ where: { productId: a.id } }), 0)
  })

  await t.test('the order import records the pack and refuses one it cannot match', async () => {
    const { importPurchaseOrdersCsv } = await import('../../app/actions/import.ts')
    const a = await mkProduct()
    const send = async (reference: string, unit: string, factor: string) => {
      const form = new FormData()
      const csv = `orderKey,supplierName,currency,sku,qty,unitCostForeign,purchaseUnit,purchaseUnitFactor\n${reference},${supplierName},${currency},${a.sku},100,1.213,${unit},${factor}\n`
      form.set('file', new File([csv], 'po.csv', { type: 'text/csv' }))
      return importPurchaseOrdersCsv(form, system)
    }
    const bad = await send(`${run}-I1`, TWENTY, '24')
    assert.match(bad.errors.join(' '), /holds 20 and it should hold 24/)
    assert.equal(await db.purchaseOrder.count({ where: { reference: `${run}-I1` } }), 0)
    const good = await send(`${run}-I2`, TWENTY.toUpperCase(), '20')
    assert.deepEqual(good.errors, [])
    assert.deepEqual((await figures(`${run}-I2`)).map((l) => [l.qty, l.unit, l.total, l.unitId, l.packs]), [[100, 1.213, 121.3, twenty.id, 5]])
  })

  await t.test('pack sizes are listed in size order, and a name is used by one active unit only', async () => {
    const { createPurchaseUnit, updatePurchaseUnit, getPurchaseUnits } = await import('../../app/actions/settings.ts')
    const sized = `${run} size`
    for (const size of [100, 20, 1000, 3, 10]) assert.equal((await createPurchaseUnit({ name: `${sized} ${size}pcs`, abbreviation: `${size}pcs`, conversionFactor: size, stockUnitName: 'pcs' })).success, true)
    const listed = (await getPurchaseUnits()).filter((u) => u.name.startsWith(sized)).map((u) => u.conversionFactor)
    assert.deepEqual(listed, [3, 10, 20, 100, 1000])

    const duplicate = await createPurchaseUnit({ name: `  ${sized} 20PCS `, abbreviation: 'x', conversionFactor: 25, stockUnitName: 'pcs' })
    assert.equal(duplicate.success, false)
    assert.match(duplicate.error ?? '', /already named/)
    const all = () => db.purchaseUnit.findMany({ where: { name: { startsWith: sized } } })
    const three = (await all()).find((u) => u.name === `${sized} 3pcs`)!
    const ten = (await all()).find((u) => u.name === `${sized} 10pcs`)!
    assert.match((await updatePurchaseUnit(ten.id, { name: `${sized} 3PCS` })).error ?? '', /already named/)
    // Saving under its own name is allowed.
    assert.equal((await updatePurchaseUnit(ten.id, { name: ten.name, conversionFactor: 10 })).success, true)
    // A retired unit's name may be taken; it cannot then come back beside the new one.
    assert.equal((await updatePurchaseUnit(three.id, { active: false })).success, true)
    assert.equal((await createPurchaseUnit({ name: `${sized} 3pcs`, abbreviation: '3', conversionFactor: 3, stockUnitName: 'pcs' })).success, true)
    assert.match((await updatePurchaseUnit(three.id, { active: true })).error ?? '', /already named/)
  })
})
