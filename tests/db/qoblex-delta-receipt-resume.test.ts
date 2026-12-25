import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * QOBLEX DELTA SYNC, RESUMING A COMMITTED GOODS RECEIPT, against a real database: the receipt is booked, the exactly-once row is then lost (the run stopped in
 * between), and the next run records it without booking it again, through the real receivePurchaseOrder. A booking that is not the Qoblex receipt as it now reads
 * is refused. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

const MIL1 = '1 MIL1'
const CBG = '2 Cambridge Warehouse'

test('qoblex delta: resuming a committed receipt', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const { createImsPorts } = await import('../../lib/qoblex-delta/apply-ims.ts')
  const { applyRecords } = await import('../../lib/qoblex-delta/apply.ts')
  const { mintSystemImportContext } = await import('../../lib/first-load/apply/system-import-capability.ts')
  const { resolveBaseCurrencyCode } = await import('../../lib/base-currency.ts')
  type DeltaRecord = import('../../lib/qoblex-delta/types.ts').DeltaRecord

  const run = `QDR-${process.pid}-${randomUUID().slice(0, 8)}`
  const currency = await resolveBaseCurrencyCode({ organisation: db.organisation })
  const warehouse = (code: string) => db.warehouse.upsert({ where: { code }, update: {}, create: { code, name: code, type: 'STANDARD', availableForSale: false } })
  const cbg = await warehouse('CBG')
  await warehouse('MIL1')
  const supplier = await db.supplier.create({ data: { name: `${run} supplier`, currency } })
  const system = mintSystemImportContext({ runId: run, operator: 'test' })
  const ports = createImsPorts({ system, runId: run, fetchSupplier: async () => { throw new Error('no supplier is read for a receipt') } })

  let serial = 0
  const mkPo = async (qtys: number[]) => {
    serial += 1
    const products = await Promise.all(qtys.map((_q, i) => db.product.create({ data: { sku: `${run}-${serial}-${i}`, name: `${run}-${serial}-${i}`, type: 'SIMPLE' } })))
    const po = await db.purchaseOrder.create({
      data: {
        reference: `${run}-PO${serial}`, supplierId: supplier.id, status: 'PO_SENT', currency, fxRateToBase: 1,
        subtotalForeign: 0, subtotalBase: 0, totalForeign: 0, totalBase: 0, destinationWarehouseId: cbg.id,
        lines: { create: qtys.map((qty, i) => ({ productId: products[i].id, qty, unitCostForeign: 2, unitCostBase: 2, totalForeign: 2 * qty, totalBase: 2 * qty, sortOrder: i })) },
      },
    })
    return { po, products }
  }

  const receipt = (poNumber: string, lines: Array<[string, number]>, over: Partial<DeltaRecord> = {}): DeltaRecord => {
    const sourceId = String(randomInt(1, 2 ** 47))
    return {
      class: 'apply-receipt', kind: 'goods-receipt', sourceId, number: `GRN-${sourceId}`, revision: '2026-12-20T10:00:00Z', reason: 'test',
      evidence: { authorizedAt: '2026-12-20T10:00:00Z' }, location: CBG, poNumber, lines: lines.map(([sku, quantity]) => ({ sku, quantity })), ...over,
    }
  }
  const apply = async (rec: DeltaRecord) => (await applyRecords([rec], ports, new Date('2026-12-19T00:00:00Z')))[0]
  const appliedRows = (rec: DeltaRecord) => db.qoblexDeltaApplied.count({ where: { sourceKind: 'goods-receipt', sourceId: rec.sourceId } })
  /** Books the receipt, then removes the exactly-once row: the state a run leaves when it stops between the two writes. */
  const bookThenLoseTheRow = async (rec: DeltaRecord) => {
    const first = await apply(rec)
    assert.equal(first.status, 'applied', first.reason ?? '')
    await db.qoblexDeltaApplied.deleteMany({ where: { sourceKind: 'goods-receipt', sourceId: rec.sourceId } })
  }
  const state = async (poId: string) => ({
    status: (await db.purchaseOrder.findUniqueOrThrow({ where: { id: poId } })).status,
    receipts: await db.purchaseReceipt.count({ where: { poId } }),
    movements: await db.stockMovement.count({ where: { referenceType: 'PurchaseOrder', referenceId: poId } }),
    received: (await db.purchaseOrderLine.findMany({ where: { poId }, orderBy: { sortOrder: 'asc' } })).map((l) => Number(l.qtyReceived)),
  })
  const resumes = async (rec: DeltaRecord, poId: string) => {
    const before = await state(poId)
    const outcome = await apply(rec)
    assert.equal(outcome.status, 'applied', outcome.reason ?? '')
    assert.match(outcome.reason ?? '', /already booked/)
    assert.equal(await appliedRows(rec), 1)
    assert.deepEqual(await state(poId), before)
    assert.equal((await apply(rec)).status, 'already-applied')
  }

  await t.test('a receipt that completed the order is recorded, not booked again, with its lines listed in another order', async () => {
    const { po, products: [a, b] } = await mkPo([4, 2])
    const rec = receipt(po.reference, [[a.sku, 4], [b.sku, 2]])
    await bookThenLoseTheRow(rec)
    assert.equal((await state(po.id)).status, 'RECEIVED')
    await resumes({ ...rec, lines: [...rec.lines].reverse() }, po.id)
  })

  await t.test('a partial receipt is recorded, not booked again, also when its receipt record carries no token', async () => {
    const { po, products: [a] } = await mkPo([10])
    const rec = receipt(po.reference, [[a.sku, 7]])
    await bookThenLoseTheRow(rec)
    // Receipts booked before the token was also stored on the receipt record have it on their movements only.
    await db.purchaseReceipt.updateMany({ where: { poId: po.id }, data: { externalKey: null } })
    assert.equal((await state(po.id)).status, 'PARTIALLY_RECEIVED')
    await resumes(rec, po.id)
    assert.deepEqual((await state(po.id)).received, [7])
  })

  await t.test('a booking that differs from the Qoblex receipt as it reads now is refused, and nothing is booked or recorded', async () => {
    const { po, products: [a, b] } = await mkPo([10, 10])
    const rec = receipt(po.reference, [[a.sku, 3], [b.sku, 2]])
    await bookThenLoseTheRow(rec)
    const elsewhere = await mkPo([10, 10])
    const before = await state(po.id)
    const changed: Array<[DeltaRecord, RegExp]> = [
      [{ ...rec, lines: [{ sku: a.sku, quantity: 4 }, { sku: b.sku, quantity: 2 }] }, /lines, quantities or warehouse differ/],
      [{ ...rec, lines: [{ sku: a.sku, quantity: 2 }, { sku: b.sku, quantity: 3 }] }, /lines, quantities or warehouse differ/],
      [{ ...rec, lines: [{ sku: a.sku, quantity: 3 }] }, /lines, quantities or warehouse differ/],
      [{ ...rec, location: MIL1 }, /lines, quantities or warehouse differ/],
      [{ ...rec, poNumber: elsewhere.po.reference, lines: elsewhere.products.map((p, i) => ({ sku: p.sku, quantity: rec.lines[i].quantity })) }, /another purchase order/],
    ]
    for (const [record, message] of changed) {
      const outcome = await apply(record)
      assert.equal(outcome.status, 'failed', JSON.stringify(outcome))
      assert.match(outcome.reason ?? '', message)
    }
    assert.equal(await appliedRows(rec), 0)
    assert.deepEqual(await state(po.id), before)
    assert.equal((await state(elsewhere.po.id)).receipts, 0)
    // The unchanged document still resumes.
    await resumes(rec, po.id)
  })

  await t.test('a booked receipt whose order or SKU no longer matches anything fails for reconciliation; an unbooked one is skipped', async () => {
    const { po, products: [a] } = await mkPo([5])
    const rec = receipt(po.reference, [[a.sku, 2]])
    await bookThenLoseTheRow(rec)
    const other = await mkPo([5])
    const changed: DeltaRecord[] = [
      { ...rec, poNumber: `${run}-NO-SUCH-PO` },
      { ...rec, lines: [{ sku: `${run}-unknown`, quantity: 2 }] },
      { ...rec, lines: [{ sku: other.products[0].sku, quantity: 2 }] },
    ]
    for (const record of changed) {
      const outcome = await apply(record)
      assert.equal(outcome.status, 'failed', JSON.stringify(outcome))
      assert.match(outcome.reason ?? '', /already booked.*reconcile/)
      const unbooked = await apply({ ...record, sourceId: String(randomInt(1, 2 ** 47)) })
      assert.equal(unbooked.status, 'skipped', JSON.stringify(unbooked))
    }
    assert.equal((await state(po.id)).receipts, 1)
    assert.equal(await appliedRows(rec), 0)
  })

  await t.test('another receipt of a completed order is still refused', async () => {
    const { po, products: [a] } = await mkPo([1])
    assert.equal((await apply(receipt(po.reference, [[a.sku, 1]]))).status, 'applied')
    const other = receipt(po.reference, [[a.sku, 1]])
    const outcome = await apply(other)
    assert.equal(outcome.status, 'skipped', JSON.stringify(outcome))
    assert.equal(await appliedRows(other), 0)
    assert.equal((await state(po.id)).receipts, 1)
  })

  await t.test('a receipt is booked on the order the first load made, which IMS holds under QBX-<number>; both references existing is refused', async () => {
    const { po, products: [a] } = await mkPo([5])
    await db.purchaseOrder.update({ where: { id: po.id }, data: { reference: `QBX-${po.reference}` } })
    const rec = receipt(po.reference, [[a.sku, 2]])
    const outcome = await apply(rec)
    assert.equal(outcome.status, 'applied', outcome.reason ?? '')
    assert.match(outcome.imsRef ?? '', new RegExp(`^QBX-${po.reference}/`))
    assert.deepEqual((await state(po.id)).received, [2])
    // The sync's own receipts do not stop its next one.
    assert.equal((await apply(receipt(po.reference, [[a.sku, 1]]))).status, 'applied')
    assert.deepEqual((await state(po.id)).received, [3])

    const twin = await mkPo([5])
    await db.purchaseOrder.update({ where: { id: twin.po.id }, data: { reference: po.reference } })
    const both = await apply(receipt(po.reference, [[a.sku, 1]]))
    assert.equal(both.status, 'skipped', JSON.stringify(both))
    assert.match(both.reason ?? '', /twice/)
    assert.deepEqual((await state(po.id)).received, [3])
  })

  await t.test('a receipt is not booked on an order that was received by hand in IMS: it may be the same goods', async () => {
    const { receivePurchaseOrder } = await import('@/app/actions/purchase-orders')
    for (const token of [undefined, `hand-${randomUUID()}`]) {
      const { po, products: [a] } = await mkPo([10])
      const line = await db.purchaseOrderLine.findFirstOrThrow({ where: { poId: po.id } })
      const byHand = await receivePurchaseOrder(po.id, [{ poLineId: line.id, qtyReceived: 4, warehouseId: cbg.id }], 'by hand', token ? { idempotencyToken: token } : {}, system)
      assert.equal(byHand.success, true, byHand.error ?? '')
      const rec = receipt(po.reference, [[a.sku, 4]])
      const outcome = await apply(rec)
      assert.equal(outcome.status, 'skipped', JSON.stringify(outcome))
      assert.match(outcome.reason ?? '', /received by hand/)
      assert.deepEqual((await state(po.id)).received, [4])
      assert.equal(await appliedRows(rec), 0)
    }
  })

  /** A purchase order of one product on two lines, copied by the sync itself, and receipts that name the Qoblex order line. */
  const copyTwinOrder = async () => {
    serial += 1
    const sku = `${run}-twin${serial}`
    const product = await db.product.create({ data: { sku, name: sku, type: 'SIMPLE' } })
    const [first, second] = [randomInt(1, 2 ** 31), randomInt(1, 2 ** 31)]
    const sourceId = String(randomInt(1, 2 ** 47))
    const order: DeltaRecord = {
      class: 'apply-new-po', kind: 'purchase-order', sourceId, number: `${run}-TWIN${serial}`, revision: '2026-12-20T09:00:00Z', fingerprint: 'f1', reason: 'test', evidence: {},
      supplier: { id: 1, name: supplier.name }, currency, location: CBG,
      lines: [{ sku, quantity: 10, cost: 2, poLineId: first }, { sku, quantity: 6, cost: 3, poLineId: second }],
    }
    const outcome = await apply(order)
    assert.equal(outcome.status, 'applied', outcome.reason ?? '')
    const po = await db.purchaseOrder.findUniqueOrThrow({ where: { reference: order.number as string } })
    const on = (entries: Array<[number | null, number]>) => receipt(po.reference, [], { lines: entries.map(([poLineId, quantity]) => ({ sku, quantity, poLineId })) })
    return { order, po, product, first, second, on }
  }
  const unit = async (productId: string) => (await db.costLayer.findMany({ where: { productId }, orderBy: { createdSeq: 'asc' } })).map((l) => [Number(l.receivedQty), Number(l.unitCostBase)])

  await t.test('two lines of one SKU are received on the line each receipt names, partly, resumed and repeated without booking twice', async () => {
    const { po, product, first, second, on } = await copyTwinOrder()
    const partial = on([[second, 2]])
    assert.equal((await apply(partial)).status, 'applied')
    assert.deepEqual((await state(po.id)).received, [0, 2])
    assert.equal((await apply(partial)).status, 'already-applied')
    assert.deepEqual((await state(po.id)).received, [0, 2])

    const both = on([[first, 4], [second, 1]])
    await bookThenLoseTheRow(both)
    assert.deepEqual((await state(po.id)).received, [4, 3])
    // The same quantities on each other's lines are not what was booked.
    const swapped = await apply({ ...both, lines: [{ ...both.lines[0], poLineId: second }, { ...both.lines[1], poLineId: first }] })
    assert.equal(swapped.status, 'failed', JSON.stringify(swapped))
    assert.match(swapped.reason ?? '', /lines, quantities or warehouse differ/)
    await resumes({ ...both, lines: [...both.lines].reverse() }, po.id)
    assert.equal((await state(po.id)).status, 'PARTIALLY_RECEIVED')

    // The rest, each at its own line's cost; the line id chosen decides, not the quantity still outstanding.
    assert.equal((await apply(on([[first, 6], [second, 3]]))).status, 'applied')
    assert.deepEqual((await state(po.id)).received, [10, 6])
    assert.equal((await state(po.id)).status, 'RECEIVED')
    assert.deepEqual((await unit(product.id)).map(([, cost]) => cost).sort(), [2, 2, 3, 3, 3])
  })

  await t.test('two lines of one SKU are refused when the receipt line cannot be told: no line id, an unknown one, or an order with no kept ids', async () => {
    const { order, po, first, on } = await copyTwinOrder()
    for (const record of [on([[null, 1]]), on([[first + 2 ** 32, 1]])]) {
      const outcome = await apply(record)
      assert.equal(outcome.status, 'skipped', JSON.stringify(outcome))
      assert.match(outcome.reason ?? '', /more than one line/)
    }
    // What IMS holds for an order it did not get from the sync.
    await db.qoblexDeltaApplied.deleteMany({ where: { sourceKind: 'po-line', sourceId: { in: order.lines.map((l) => String(l.poLineId)) } } })
    await db.qoblexDeltaApplied.deleteMany({ where: { sourceKind: 'purchase-order', sourceId: order.sourceId } })
    assert.equal((await apply(order)).status, 'applied')
    assert.equal(await db.qoblexDeltaApplied.count({ where: { sourceKind: 'po-line', sourceId: String(first) } }), 0)
    assert.equal((await apply(on([[first, 1]]))).status, 'skipped')
    assert.equal((await state(po.id)).receipts, 0)
  })

  await t.test('the line ids are kept in the transaction that creates the order, so a run that stops after it keeps them', async () => {
    const { order, po, first, on } = await copyTwinOrder()
    await db.qoblexDeltaApplied.deleteMany({ where: { sourceKind: 'purchase-order', sourceId: order.sourceId } })
    await db.purchaseOrder.update({ where: { id: po.id }, data: { status: 'DRAFT' } })
    assert.equal((await apply(order)).status, 'applied')
    assert.equal((await apply(on([[first, 1]]))).status, 'applied')
    assert.deepEqual((await state(po.id)).received, [1, 0])
  })
})
