import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * QOBLEX DELTA SYNC, RESUMING A TRANSFER, PURCHASE ORDER OR FREIGHT ORDER, against a real database and the real actions: the IMS record is there under its
 * reference and the exactly-once row is not. It is carried on only when it is what the Qoblex document reads now. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

const MIL1 = '1 MIL1'
const CBG = '2 Cambridge Warehouse'

test('qoblex delta: resuming a transfer or purchase order', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const { createImsPorts, readOrderCosts } = await import('../../lib/qoblex-delta/apply-ims.ts')
  const { applyRecords } = await import('../../lib/qoblex-delta/apply.ts')
  const { createTransfer } = await import('../../app/actions/transfers.ts')
  const { mintSystemImportContext } = await import('../../lib/first-load/apply/system-import-capability.ts')
  const { resolveBaseCurrencyCode } = await import('../../lib/base-currency.ts')
  type DeltaRecord = import('../../lib/qoblex-delta/types.ts').DeltaRecord

  const run = `QDC-${process.pid}-${randomUUID().slice(0, 8)}`
  const currency = await resolveBaseCurrencyCode({ organisation: db.organisation })
  const warehouse = (code: string) => db.warehouse.upsert({ where: { code }, update: {}, create: { code, name: code, type: 'STANDARD', availableForSale: false } })
  const cbg = await warehouse('CBG')
  const mil1 = await warehouse('MIL1')
  const supplierName = `${run} supplier`
  const supplier = await db.supplier.create({ data: { name: supplierName, currency } })
  const system = mintSystemImportContext({ runId: run, operator: 'test' })
  const ports = createImsPorts({ system, runId: run, fetchSupplier: async () => { throw new Error('the supplier exists') } })

  const productIds: string[] = []
  const sourceIds: string[] = []
  const mkProduct = async () => {
    const sku = `${run}-${productIds.length}`
    const product = await db.product.create({ data: { sku, name: sku, type: 'SIMPLE' } })
    productIds.push(product.id)
    return product
  }
  t.after(async () => {
    const orders = await db.purchaseOrder.findMany({ where: { supplierId: supplier.id }, select: { id: true } })
    const poIds = orders.map((o) => o.id)
    const transferIds = (await db.stockTransferLine.findMany({ where: { productId: { in: productIds } }, select: { transferId: true } })).map((l) => l.transferId)
    await db.qoblexDeltaApplied.deleteMany({ where: { sourceId: { in: sourceIds } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: [...poIds, ...transferIds] } } })
    await db.stockMovement.deleteMany({ where: { productId: { in: productIds } } })
    await db.costLayer.deleteMany({ where: { productId: { in: productIds } } })
    await db.stockLevel.deleteMany({ where: { productId: { in: productIds } } })
    await db.stockTransferLine.deleteMany({ where: { transferId: { in: transferIds } } })
    await db.stockTransfer.deleteMany({ where: { id: { in: transferIds } } })
    await db.landedCostLink.deleteMany({ where: { freightPoId: { in: poIds } } })
    await db.freightCostLine.deleteMany({ where: { poId: { in: poIds } } })
    await db.purchaseOrderLine.deleteMany({ where: { poId: { in: poIds } } })
    await db.purchaseOrder.deleteMany({ where: { id: { in: poIds } } })
    await db.supplierProduct.deleteMany({ where: { supplierId: supplier.id } })
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.supplier.delete({ where: { id: supplier.id } }).catch(() => undefined)
  })

  const record = (kind: 'transfer' | 'purchase-order' | 'freight-po', over: Partial<DeltaRecord>): DeltaRecord => {
    const sourceId = String(randomInt(1, 2 ** 47))
    sourceIds.push(sourceId)
    const cls = kind === 'transfer' ? 'apply-transfer' : kind === 'freight-po' ? 'apply-freight-po' : 'apply-new-po'
    return { class: cls, kind, sourceId, number: `${run}-${sourceId}`, revision: '2026-12-22T10:00:00Z', fingerprint: 'f1', reason: 'test', evidence: {}, lines: [], ...over }
  }
  const apply = async (rec: DeltaRecord) => (await applyRecords([rec], ports, new Date('2026-12-01T00:00:00Z')))[0]
  const appliedRows = (rec: DeltaRecord) => db.qoblexDeltaApplied.count({ where: { sourceKind: rec.kind, sourceId: rec.sourceId } })
  const forget = (rec: DeltaRecord) => db.qoblexDeltaApplied.deleteMany({ where: { sourceId: rec.sourceId } })
  const refused = async (rec: DeltaRecord, message: RegExp) => {
    const outcome = await apply(rec)
    assert.equal(outcome.status, 'failed', JSON.stringify(outcome))
    assert.match(outcome.reason ?? '', message)
    assert.equal(await appliedRows(rec), 0)
  }

  await t.test('a draft transfer is dispatched only when it matches the Qoblex transfer', async () => {
    const [a, b] = [await mkProduct(), await mkProduct()]
    for (const p of [a, b]) {
      await db.stockLevel.create({ data: { productId: p.id, warehouseId: cbg.id, quantity: 10, reservedQty: 0 } })
      await db.costLayer.create({ data: { productId: p.id, warehouseId: cbg.id, receivedQty: 10, remainingQty: 10, unitCostBase: 5, receivedAt: new Date(Date.now() - 86_400_000) } })
    }
    const lines = [{ sku: a.sku, quantity: 1.23456 }, { sku: b.sku, quantity: 2 }]
    const rec = record('transfer', { fromLocation: CBG, toLocation: MIL1, lines })
    // What an interrupted run leaves: the transfer created, not dispatched.
    const created = await createTransfer(cbg.id, mil1.id, [{ productId: a.id, sku: a.sku, productName: a.sku, qty: 1.23456 }, { productId: b.id, sku: b.sku, productName: b.sku, qty: 2 }], undefined, `QBX-${rec.number}`, undefined, system)
    assert.ok(created.success, created.message)
    const status = async () => (await db.stockTransfer.findUniqueOrThrow({ where: { reference: `QBX-${rec.number}` } })).status

    await refused({ ...rec, fromLocation: MIL1, toLocation: CBG }, /source warehouse differs.*reconcile/)
    await refused({ ...rec, lines: [{ sku: a.sku, quantity: 3 }, lines[1]] }, /products or quantities differ/)
    await refused({ ...rec, lines: [lines[0]] }, /products or quantities differ/)
    await refused({ ...rec, lines: [...lines, { sku: `${run}-unknown`, quantity: 1 }] }, /SKU not in IMS.*reconcile/)
    await refused({ ...rec, toLocation: 'Nowhere' }, /no IMS warehouse is mapped.*reconcile/)
    assert.equal(await status(), 'DRAFT')
    assert.equal(await db.stockMovement.count({ where: { productId: { in: [a.id, b.id] } } }), 0)

    const resumed = await apply({ ...rec, lines: [...lines].reverse() })
    assert.equal(resumed.status, 'applied', resumed.reason ?? '')
    assert.equal(await status(), 'RECEIVED')
    // And a completed one is compared the same way before it is recorded.
    await forget(rec)
    await refused({ ...rec, lines: [lines[1]] }, /products or quantities differ/)
    assert.equal((await apply(rec)).status, 'applied')
  })

  await t.test('a purchase order is sent or recorded only when it matches the Qoblex order, also after it has moved on', async () => {
    const [a, b] = [await mkProduct(), await mkProduct()]
    const lines = [{ sku: a.sku, quantity: 3, cost: 1.33337, discountPct: 12.5 }, { sku: b.sku, quantity: 7, cost: 0.142857 }]
    const rec = record('purchase-order', { supplier: { id: 1, name: supplierName.toUpperCase() }, currency, location: CBG, lines, evidence: { pricesIncludeVat: true } })
    const first = await apply(rec)
    assert.equal(first.status, 'applied', first.reason ?? '')
    const po = await db.purchaseOrder.findUniqueOrThrow({ where: { reference: rec.number as string } })
    const setStatus = (status: 'DRAFT' | 'RECEIVED' | 'CLOSED' | 'CANCELLED') => db.purchaseOrder.update({ where: { id: po.id }, data: { status } })
    await forget(rec)
    await setStatus('DRAFT')

    await refused({ ...rec, supplier: { id: 2, name: 'Someone else' } }, /supplier differs.*reconcile/)
    await refused({ ...rec, currency: currency === 'EUR' ? 'USD' : 'EUR' }, /currency differs/)
    await refused({ ...rec, evidence: { pricesIncludeVat: false } }, /include tax differs/)
    await refused({ ...rec, location: MIL1 }, /destination warehouse differs/)
    await refused({ ...rec, location: `${run} nowhere` }, /reconcile/)
    await refused({ ...rec, lines: [lines[0]] }, /line\(s\)/)
    await refused({ ...rec, lines: [{ ...lines[0], quantity: 4 }, lines[1]] }, /products or quantities differ/)
    await refused({ ...rec, lines: [{ ...lines[0], cost: 1.4 }, lines[1]] }, /prices differ/)
    await refused({ ...rec, lines: [{ ...lines[0], discountPct: 0 }, lines[1]] }, /prices differ/)
    await refused({ ...rec, lines: [lines[0], { ...lines[1], sku: `${run}-unknown` }] }, /SKU not in IMS.*reconcile/)
    assert.equal((await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status, 'DRAFT')

    const sent = await apply(rec)
    assert.equal(sent.status, 'applied', sent.reason ?? '')
    assert.equal((await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status, 'PO_SENT')

    for (const status of ['RECEIVED', 'CLOSED'] as const) {
      await forget(rec)
      await setStatus(status)
      const outcome = await apply({ ...rec, lines: [...lines].reverse() })
      assert.equal(outcome.status, 'applied', outcome.reason ?? '')
      assert.match(outcome.reason ?? '', new RegExp(`already ${status}`))
      assert.equal((await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status, status)
    }
    await forget(rec)
    await setStatus('CANCELLED')
    await refused(rec, /CANCELLED/)
  })

  await t.test('a new purchase order carries its shipping and discount as one additional cost, and they are part of what a resume compares', async () => {
    const a = await mkProduct()
    const lines = [{ sku: a.sku, quantity: 4, cost: 5 }]
    const rec = record('purchase-order', { supplier: { id: 1, name: supplierName }, currency, location: CBG, lines, costLine: { amount: 3.5, description: 'Shipping 5.00 less discount 1.50', shipping: true }, evidence: { qoblexTotal: 23.5, qoblexTaxTotal: 0 } })
    const first = await apply(rec)
    assert.equal(first.status, 'applied', first.reason ?? '')
    assert.doesNotMatch(first.reason ?? '', /CHECK/)
    const po = await db.purchaseOrder.findUniqueOrThrow({ where: { reference: rec.number as string }, include: { freightCostLines: true } })
    assert.deepEqual([Number(po.directFreightForeign), Number(po.totalForeign)], [3.5, 23.5])
    assert.deepEqual(po.freightCostLines.map((c) => [c.description, Number(c.amountForeign), c.vatable, c.distributionMethod, c.kind]), [['Shipping 5.00 less discount 1.50', 3.5, false, 'BY_VALUE', 'SHIPPING']])
    assert.deepEqual([...(await readOrderCosts([rec.number as string, `QBX-${rec.number}`]))], [[rec.number, { directFreightForeign: 3.5 }]])

    await forget(rec)
    await refused({ ...rec, costLine: undefined }, /shipping and discount costs differ/)
    await refused({ ...rec, costLine: { ...rec.costLine!, amount: 4 } }, /shipping and discount costs differ/)
    // A total IMS does not reach is said in the outcome, also for an order that is only being recorded.
    const resumed = await apply({ ...rec, evidence: { qoblexTotal: 30, qoblexTaxTotal: 0 } })
    assert.equal(resumed.status, 'applied', resumed.reason ?? '')
    assert.match(resumed.reason ?? '', /CHECK: the IMS order totals 23\.50 and Qoblex 30\.00/)
  })

  await t.test('an order the first load made under QBX-<number> is not copied again, and takes a freight order that names it by its Qoblex number', async () => {
    const a = await mkProduct()
    const goods = record('purchase-order', { supplier: { id: 1, name: supplierName }, currency, location: CBG, lines: [{ sku: a.sku, quantity: 2, cost: 5 }] })
    assert.equal((await apply(goods)).status, 'applied')
    const loaded = await db.purchaseOrder.update({ where: { reference: goods.number as string }, data: { reference: `QBX-${goods.number}` } })
    await forget(goods)
    const again = await apply(goods)
    assert.equal(again.status, 'skipped', JSON.stringify(again))
    assert.match(again.reason ?? '', /already in IMS from the first load/)
    assert.equal(await db.purchaseOrder.count({ where: { reference: goods.number as string } }), 0)
    const freight = record('freight-po', { supplier: { id: 1, name: supplierName }, currency, freight: { mode: 'revalue', modeReason: 'test', goodsPos: [{ id: '1', number: goods.number, state: 'after-cutoff' }], costLines: [{ description: 'Carriage', amount: 4 }] } })
    const outcome = await apply(freight)
    assert.equal(outcome.status, 'applied', outcome.reason ?? '')
    assert.equal(await db.landedCostLink.count({ where: { primaryPoId: loaded.id } }), 1)
  })

  await t.test('a freight order already created is recorded after its goods order was closed, and not after it was cancelled', async () => {
    const a = await mkProduct()
    const goods = record('purchase-order', { supplier: { id: 1, name: supplierName }, currency, location: CBG, lines: [{ sku: a.sku, quantity: 2, cost: 5 }] })
    assert.equal((await apply(goods)).status, 'applied')
    const freight = record('freight-po', { supplier: { id: 1, name: supplierName }, currency, freight: { mode: 'revalue', modeReason: 'test', goodsPos: [{ id: '1', number: goods.number, state: 'after-cutoff' }], costLines: [{ description: 'Carriage', amount: 4 }] } })
    const first = await apply(freight)
    assert.equal(first.status, 'applied', first.reason ?? '')
    const setGoods = (status: 'CLOSED' | 'CANCELLED') => db.purchaseOrder.update({ where: { reference: goods.number as string }, data: { status } })

    await forget(freight)
    await setGoods('CANCELLED')
    const cancelled = await apply(freight)
    assert.equal(cancelled.status, 'skipped', JSON.stringify(cancelled))
    await setGoods('CLOSED')
    const closed = await apply(freight)
    assert.equal(closed.status, 'applied', closed.reason ?? '')
    // A closed goods order still takes no NEW freight order.
    const another = { ...freight, sourceId: String(randomInt(1, 2 ** 47)), number: `${run}-F2` }
    sourceIds.push(another.sourceId)
    const outcome = await apply(another)
    assert.equal(outcome.status, 'skipped', JSON.stringify(outcome))
    await forget(freight)
    await db.purchaseOrder.update({ where: { reference: freight.number as string }, data: { status: 'CANCELLED' } })
    await refused(freight, /cancelled.*reconcile/)
  })
})
