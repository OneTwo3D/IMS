/* eslint-disable @typescript-eslint/no-explicit-any -- the captured document source is asserted key by key */
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A SUPPLIER'S QUOTE, against a real database: nothing of an earlier supplier's quote becomes the next supplier's, and the
 * pack count of a line stays in step with its quantity.
 *
 * No status change of the application leads back to RFQ_SENT, so the "moved after an earlier quote, then quoted again"
 * state is written directly here: these tests hold the quote action to its own rule should such a path ever exist.
 * GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

let session: any = null
mock.module('@/lib/auth', { namedExports: { auth: async () => session } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

const BUYER_DATE = '2027-02-01T00:00:00.000Z'

test('supplier quotes', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, mkDevice, mkProduct } = fx
  const portal = await import('../../app/actions/supplier-portal.ts')
  const rfqRoute = await import('../../app/api/rfq/[id]/route.ts')

  const device = await mkDevice({ requirePin: false })
  const product = await mkProduct('quoted')
  const mkSupplier = (suffix: string) => db.supplier.create({ data: { name: `${run} ${suffix}`, currency: 'GBP' } })
  const first = await mkSupplier('first')
  const second = await mkSupplier('second')
  const mkUnit = (conversionFactor: number) => db.purchaseUnit.create({
    data: { name: `${run} pack of ${conversionFactor}`, abbreviation: 'box', conversionFactor, stockUnitName: 'pcs' },
  })
  const box12 = await mkUnit(12)
  const box3 = await mkUnit(3)
  const poIds: string[] = []

  t.after(async () => {
    await db.activityLog.deleteMany({ where: { entityId: { in: poIds } } })
    await db.freightCostLine.deleteMany({ where: { poId: { in: poIds } } })
    await db.purchaseOrderLine.deleteMany({ where: { poId: { in: poIds } } })
    await db.purchaseOrder.deleteMany({ where: { id: { in: poIds } } })
    await db.purchaseUnit.deleteMany({ where: { id: { in: [box12.id, box3.id] } } })
    await db.supplier.deleteMany({ where: { id: { in: [first.id, second.id] } } })
    await db.product.deleteMany({ where: { id: product.id } })
    await fx.restore()
  })

  const as = (supplierId: string) => {
    session = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'SUPPLIER', supplierId, totpEnabled: false, totpVerified: true } }
  }
  const mkRfq = async (qty: number, unit?: { id: string; packs: number }) => {
    const po = await db.purchaseOrder.create({
      data: {
        reference: `${run}-${poIds.length}`, supplierId: first.id, currency: 'GBP', fxRateToBase: 1, status: 'RFQ_SENT', rfqSentAt: new Date(),
        expectedDelivery: new Date(BUYER_DATE), subtotalForeign: qty, subtotalBase: qty, totalForeign: qty, totalBase: qty,
        lines: { create: [{ productId: product.id, qty, purchaseUnitId: unit?.id, purchaseUnitQty: unit?.packs, unitCostForeign: 1, unitCostBase: 1, totalForeign: qty, totalBase: qty }] },
      },
      include: { lines: true },
    })
    poIds.push(po.id)
    return { id: po.id, lineId: po.lines[0].id }
  }
  const quote = async (po: { id: string; lineId: string }, supplierId: string, over: { qty: number; ref?: string; date?: string; note?: string }) => {
    as(supplierId)
    const result = await portal.submitSupplierQuote(po.id, {
      lines: [{ lineId: po.lineId, qty: over.qty, unitPrice: 2, note: over.note }],
      supplierRef: over.ref ?? '', expectedDelivery: over.date ?? '', shippingCost: 0,
      shippingMethod: over.note ? 'Courier of the first' : '', notes: over.note ?? '',
    })
    assert.deepEqual(result, { success: true })
  }
  const stored = (po: { id: string }) => db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id }, include: { lines: true } })
  /** The first supplier quotes, then the order is put to the second one to quote. */
  const moved = async () => {
    const po = await mkRfq(24)
    await quote(po, first.id, { qty: 30, ref: 'FIRST-REF', date: '2027-03-15', note: 'first only' })
    await db.purchaseOrder.update({ where: { id: po.id }, data: { supplierId: second.id, status: 'RFQ_SENT' } })
    return po
  }

  await t.test('blank fields of the next supplier do not inherit the earlier one', async () => {
    const po = await moved()
    await quote(po, second.id, { qty: 24 })
    const after = await stored(po)
    assert.equal(after.supplierQuoteSupplierId, second.id)
    assert.equal(after.supplierRef, null)
    assert.equal(after.expectedDelivery?.toISOString(), BUYER_DATE, 'the date the buyer asked for, not the earlier quote')
    assert.equal(after.supplierRequestedDelivery?.toISOString(), BUYER_DATE)
    assert.equal(after.supplierQuoteNotes, null)
    assert.equal(after.supplierQuoteShippingMethod, null)
    assert.equal(after.lines[0].supplierQuoteNote, null)
    as(second.id)
    assert.doesNotMatch(JSON.stringify(await portal.getSupplierRfqDetail(po.id)), /FIRST-REF|2027-03-15|first only|Courier of the first/)
  })

  await t.test('what the next supplier enters is kept', async () => {
    const po = await moved()
    await quote(po, second.id, { qty: 24, ref: 'SECOND-REF', date: '2027-04-01' })
    const after = await stored(po)
    assert.equal(after.supplierRef, 'SECOND-REF')
    assert.equal(after.expectedDelivery?.toISOString(), '2027-04-01T00:00:00.000Z')
  })

  await t.test('the requested quantity recorded is the one the next supplier was shown', async () => {
    const po = await moved()
    as(second.id)
    const shown = (await portal.getSupplierRfqDetail(po.id))!.lines[0].qty
    assert.equal(shown, 24)
    await quote(po, second.id, { qty: 20 })
    assert.equal(Number((await stored(po)).lines[0].supplierRequestedQty), shown)
  })

  await t.test('the pack count follows the quoted quantity, and the costs are the quoted price times the quantity', async () => {
    for (const [qty, packs] of [[36, 3], [30, 2.5]]) {
      const po = await mkRfq(24, { id: box12.id, packs: 2 })
      await quote(po, first.id, { qty })
      const line = (await stored(po)).lines[0]
      assert.equal(line.purchaseUnitId, box12.id)
      assert.equal(Number(line.purchaseUnitQty), packs)
      assert.equal(Number(line.unitCostForeign), 2)
      assert.equal(Number(line.totalForeign), qty * 2)
    }
  })

  await t.test('a quantity with no exact pack count is held without the pack conversion', async () => {
    const po = await mkRfq(99, { id: box3.id, packs: 33 })
    await quote(po, first.id, { qty: 100 })
    const line = (await stored(po)).lines[0]
    assert.equal(Number(line.qty), 100)
    assert.equal(line.purchaseUnitQty, null)
    assert.equal(line.purchaseUnitId, null)
  })

  await t.test('the quotation request document of a reassigned order counts the packs asked for', async () => {
    const po = await mkRfq(24, { id: box12.id, packs: 2 })
    await quote(po, first.id, { qty: 36 })
    await db.purchaseOrder.update({ where: { id: po.id }, data: { supplierId: second.id } })
    as(second.id)
    let source: any = null
    await rfqRoute.handleRfqGet({ id: po.id }, {
      authorize: async () => session,
      findDocumentTemplate: async () => null,
      renderPdf: async (found: any) => { source = found; return new Response() as never },
    })
    assert.equal(Number(source.lines[0].qty), 24)
    assert.equal(Number(source.lines[0].purchaseUnitQty), 2)
  })
})
