/* eslint-disable @typescript-eslint/no-explicit-any -- journal payloads are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * SUPPLIER REPLACEMENTS against a real database, through the real return, receipt, bill, freight and close actions. The rule under test is
 * one: the replacement comes back into stock at exactly the value that left. So every case checks the value in against the value out, on
 * the stock, the cost layers, the goods-in-transit sub-ledger and GR/IR. Races are tests/concurrency/supplier-replacement.concurrent.test.ts.
 * GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

let session: any = null
mock.module('@/lib/auth', { namedExports: { auth: async () => session } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })
// Nothing here may reach Xero: it holds no prepayment and no contact. The reads are counted.
let prepaymentReads = 0
mock.module('@/lib/connectors/xero/prepayments', {
  namedExports: {
    XERO_PREPAYMENTS_PAGE_SIZE: 100,
    XERO_PREPAYMENT_READ_TIMEOUT_MS: 20_000,
    readXeroSupplierPrepaymentsByReference: async () => { prepaymentReads += 1; return { ok: true, tenantId: 't-repl', prepayments: [] } },
  },
})

const SETTINGS: Array<[string, string]> = [
  ['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_sync_stock_receipt', 'submitted'],
  ['xero_sync_inventory_adjustment', 'submitted'], ['xero_sync_purchase_invoice', 'submitted'], ['xero_sync_purchase_credit_note', 'submitted'],
  ['xero_sync_cogs_journal', 'submitted'],
  ['xero_inventory_account', '630'], ['xero_transit_account', '631'], ['xero_stock_adjustment_account', '632'],
  ['xero_realised_fx_gain_loss_account', '4900'], ['xero_purchase_price_variance_account', '5050'],
  ['purchase_event_fx_rates_enabled', 'false'],
]
const GRIR_BALANCE = ['RECEIPT', 'BILL', 'BILL_UPDATE', 'SUPPLIER_RETURN', 'SUPPLIER_CREDIT_NOTE', 'OPENING_BALANCE']

test('supplier replacements', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, mkWarehouse, mkProduct, mkDevice, qtyAt } = fx
  const orders = await import('../../app/actions/purchase-orders.ts')
  const fxSettings = await import('@/lib/domain/purchasing/purchase-event-fx-settings')
  const { returnCreditScope } = await import('@/lib/domain/accounting/grir-subledger-movement')
  const { loadSupplierReturnList, supplierReturnWording } = await import('@/lib/domain/purchasing/supplier-return-list')
  const { loadReturnsNote, renderReturnsNote } = await import('@/lib/purchasing/supplier-returns-note')
  const { recalculateLandedCosts, queueLandedCostAdjustmentJournals } = await import('@/lib/domain/purchasing/landed-cost-service')

  const previousSettings = await db.setting.findMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
  const poIds: string[] = []
  const supplierIds: string[] = []
  const currencies: string[] = []

  t.after(async () => {
    const products = (await db.product.findMany({ where: { sku: { startsWith: run } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: products } }
    const allPos = (await db.purchaseOrder.findMany({ where: { supplierId: { in: supplierIds } }, select: { id: true } })).map((p) => p.id)
    const byPo = { poId: { in: allPos } }
    const movements = (await db.stockMovement.findMany({ where: byProduct, select: { id: true } })).map((m) => m.id)
    const returnIds = (await db.purchaseReturn.findMany({ where: byPo, select: { id: true } })).map((r) => r.id)
    const invoiceIds = (await db.purchaseInvoice.findMany({ where: byPo, select: { id: true } })).map((r) => r.id)
    const creditIds = (await db.supplierCreditNote.findMany({ where: byPo, select: { id: true } })).map((r) => r.id)
    const entityIds = [...allPos, ...products, ...movements, ...returnIds, ...invoiceIds, ...creditIds]
    await db.activityLog.deleteMany({ where: { entityId: { in: entityIds } } })
    const logs = await db.accountingSyncLog.findMany({ where: { referenceId: { in: entityIds } }, select: { id: true } })
    for (const log of logs) await db.integrationOutbox.deleteMany({ where: { idempotencyKey: { contains: log.id } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: entityIds } } })
    await db.grirSubledgerMovement.deleteMany({ where: byPo })
    await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: { in: entityIds } } })
    await db.purchaseFxVarianceShadow.deleteMany({ where: byPo })
    await db.cogsEntry.deleteMany({ where: { costLayer: byProduct } })
    await db.costLayerRevaluation.deleteMany({ where: { costLayer: byProduct } })
    await db.costLayer.deleteMany({ where: byProduct })
    await db.stockMovement.deleteMany({ where: byProduct })
    await db.purchaseReturnReplacementValue.deleteMany({ where: { poLine: byPo } })
    await db.purchaseReturnLine.deleteMany({ where: { returnId: { in: returnIds } } })
    await db.purchaseReturn.deleteMany({ where: byPo })
    await db.supplierCreditNote.deleteMany({ where: byPo })
    await db.purchaseInvoiceLine.deleteMany({ where: { invoice: byPo } })
    await db.purchaseInvoice.deleteMany({ where: byPo })
    await db.purchaseReceiptLine.deleteMany({ where: { poLine: byPo } })
    await db.purchaseReceipt.deleteMany({ where: byPo })
    await db.landedCostLink.deleteMany({ where: { OR: [{ primaryPoId: { in: allPos } }, { freightPoId: { in: allPos } }] } })
    await db.freightCostLine.deleteMany({ where: byPo })
    await db.purchaseOrderFxLock.deleteMany({ where: byPo })
    await db.purchaseOrderLine.deleteMany({ where: byPo })
    await db.purchaseOrder.deleteMany({ where: { id: { in: allPos } } })
    await db.supplierProduct.deleteMany({ where: { supplierId: { in: supplierIds } } })
    await db.supplier.deleteMany({ where: { id: { in: supplierIds } } })
    await db.taxRate.deleteMany({ where: { name: { startsWith: run } } })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { id: { in: products } } })
    await db.warehouse.deleteMany({ where: { code: { startsWith: run } } })
    await db.fxRate.deleteMany({ where: { toCurrency: { in: currencies } } })
    await db.currency.deleteMany({ where: { code: { in: currencies } } })
    await db.setting.deleteMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
    for (const row of previousSettings) await db.setting.create({ data: { key: row.key, value: row.value } })
    await fx.restore()
  })

  const device = await mkDevice({ requirePin: false })
  session = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } }
  const gic = await mkWarehouse('gic')
  for (const [key, value] of SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })

  let serial = 0
  // A bill needs a rate with a ledger code; with a country, and deleted afterwards, so no other file sees a global active rate.
  const taxRate = await db.taxRate.create({ data: { name: `${run} zero`, rate: 0, usedFor: 'PURCHASE', accountingTaxType: 'NONE', countryCode: 'GB' } })
  async function mkOrder(options: { qty?: number; unit?: number; currency?: string; rate?: number; vatRate?: { id: string; rate: number } } = {}) {
    serial += 1
    const qty = options.qty ?? 10
    const unit = options.unit ?? 100
    const rate = options.rate ?? 1
    const unitBase = Number((unit / rate).toFixed(6))
    const vat = options.vatRate?.rate ?? 0
    const supplier = await db.supplier.create({ data: { name: `${run} s${serial}`, currency: options.currency ?? 'GBP', taxRateId: options.vatRate?.id ?? taxRate.id } })
    supplierIds.push(supplier.id)
    const product = await mkProduct(`p${serial}`)
    const total = Number((unit * qty).toFixed(4))
    const totalBase = Number((unitBase * qty).toFixed(4))
    const po = await db.purchaseOrder.create({
      data: {
        reference: `${run}-PO${serial}`, supplierId: supplier.id, currency: options.currency ?? 'GBP', fxRateToBase: rate, status: 'PO_SENT',
        subtotalForeign: total, subtotalBase: totalBase, totalForeign: total * (1 + vat), totalBase: totalBase * (1 + vat), destinationWarehouseId: gic.id,
        ...(options.vatRate ? { taxRatePercent: vat, taxForeign: total * vat, taxBase: totalBase * vat } : {}),
        lines: { create: [{ productId: product.id, qty, sortOrder: 0, unitCostForeign: unit, unitCostBase: unitBase, totalForeign: total, totalBase, ...(options.vatRate ? { taxRateId: options.vatRate.id, taxForeign: total * vat } : {}) }] },
      },
      include: { lines: true },
    })
    poIds.push(po.id)
    return { id: po.id, lineId: po.lines[0]!.id, productId: product.id, sku: product.sku, supplierId: supplier.id, unit, qty }
  }
  type Order = Awaited<ReturnType<typeof mkOrder>>

  const receive = async (po: Order, qty: number, token?: string) => {
    const result = await orders.receivePurchaseOrder(po.id, [{ poLineId: po.lineId, qtyReceived: qty, warehouseId: gic.id }], undefined,
      token ? { idempotencyToken: token, bindTokenToPayload: true } : undefined)
    assert.equal(result.success, true, result.error)
    return result
  }
  const giveBack = async (po: Order, qty: number, outcome: 'CREDIT' | 'REPLACEMENT' = 'REPLACEMENT', key = randomUUID()) => {
    const result = await orders.returnPurchaseOrder(po.id, [{ poLineId: po.lineId, qtyReturned: qty, warehouseId: gic.id }], 'faulty', undefined, key, outcome)
    assert.equal(result.success, true, result.error)
  }
  const bill = async (po: Order, qty: number, unit = po.unit) => {
    const result = await orders.createInvoice(po.id, {
      invoiceDate: new Date().toISOString().slice(0, 10), invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
      lines: [{ kind: 'product', poLineId: po.lineId, qtyBilled: qty, unitCostForeign: unit }],
    })
    assert.equal(result.success, true, result.error)
  }
  /** A freight order for the goods order, billed: the landed cost is recalculated by the creation itself. */
  const freight = async (po: Order, amount: number) => {
    const created = await orders.createFreightPo({ supplierId: po.supplierId, currency: 'GBP', primaryPoIds: [po.id], taxRateValue: 0, costLines: [{ description: 'freight', amountForeign: amount, vatable: false, distributionMethod: 'BY_VALUE' }] })
    assert.equal(created.success, true, created.error)
    await db.purchaseOrder.update({ where: { id: created.po!.id }, data: { status: 'PO_SENT' } })
    const line = await db.freightCostLine.findFirstOrThrow({ where: { poId: created.po!.id } })
    const billed = await orders.createInvoice(created.po!.id, { invoiceDate: new Date().toISOString().slice(0, 10), invoiceNumber: `F-${randomUUID().slice(0, 8)}`, lines: [{ kind: 'cost', costLineId: line.id, description: 'freight', amountForeign: amount }] })
    assert.equal(billed.success, true, billed.error)
    return created.po!.id
  }

  const round = (value: number) => Math.round(value * 1e6) / 1e6 + 0
  const sit = async () => round(Number((await db.transitSubledgerMovement.aggregate({ _sum: { baseDelta: true } }))._sum.baseDelta ?? 0))
  const grir = async (po: Order) => round(Number((await db.grirSubledgerMovement.aggregate({ where: { poId: po.id, sourceType: { in: GRIR_BALANCE } }, _sum: { baseDelta: true } }))._sum.baseDelta ?? 0))
  const layers = async (po: Order) => (await db.costLayer.findMany({ where: { productId: po.productId }, orderBy: { createdSeq: 'asc' } }))
    .map((l) => ({ qty: Number(l.receivedQty), left: Number(l.remainingQty), unit: Number(l.unitCostBase), repl: l.replacementValueId !== null }))
  const inventory = async (po: Order) => round((await layers(po)).reduce((sum, l) => sum + l.left * l.unit, 0))
  const line = async (po: Order) => {
    const row = await db.purchaseOrderLine.findUniqueOrThrow({ where: { id: po.lineId } })
    return [Number(row.qtyReceived), Number(row.qtyReturned), Number(row.qtyReopened), Number(row.qtyReplaced)]
  }
  const status = async (po: Order) => (await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status
  const rows = async (po: Order) => db.purchaseReturnReplacementValue.findMany({ where: { poLineId: po.lineId }, orderBy: [{ createdAt: 'asc' }, { seq: 'asc' }] })
  const credits = async (po: Order) => db.supplierCreditNote.findMany({ where: { poId: po.id } })
  const receiptDebits = async (po: Order) => (await db.accountingSyncLog.findMany({ where: { type: 'STOCK_RECEIPT', referenceId: po.id }, orderBy: { createdAt: 'asc' } }))
    .map((j) => (j.payload as any).lines[0].debit as number)

  // ── Cases 1 to 3: unbilled, part billed, fully billed ──────────────────────────────────────────────────────────
  for (const [name, billBefore] of [['unbilled', 0], ['part billed', 6], ['fully billed', 10]] as const) {
    await t.test(`replacement, ${name}: the value that left comes back and both sub-ledgers end at zero`, async () => {
      const po = await mkOrder()
      const start = await sit()
      await receive(po, 10)
      if (billBefore) await bill(po, billBefore)
      await giveBack(po, 2)
      assert.equal(await status(po), 'PARTIALLY_RECEIVED')
      assert.deepEqual(await line(po), [10, 2, 2, 0])
      assert.equal(await qtyAt(po.productId, gic.id), 8)
      assert.equal(await inventory(po), 800)
      assert.equal((await credits(po)).length, 0, 'no draft credit for a replacement')
      assert.equal(await db.activityLog.count({ where: { entityId: po.id, action: { in: ['return_overbilled_bill', 'return_credit_suppressed'] } } }), 0)
      await receive(po, 2)
      assert.equal(await status(po), 'RECEIVED')
      assert.deepEqual(await line(po), [12, 2, 2, 2])
      assert.equal(await qtyAt(po.productId, gic.id), 10)
      assert.equal(await inventory(po), 1000)
      assert.deepEqual(await receiptDebits(po), [1000, 200])
      if (billBefore < 10) await bill(po, 10 - billBefore)
      assert.equal(round((await sit()) - start), 0, 'goods in transit')
      assert.equal(await grir(po), 0, 'GR/IR')
      assert.equal((await credits(po)).length, 0)
    })
  }

  await t.test('3 units worth 10.00 come back one at a time as 3.33, 3.34 and 3.33', async () => {
    const po = await mkOrder({ qty: 3, unit: 3.333333 })
    const start = await sit()
    await receive(po, 3)
    await giveBack(po, 3)
    assert.equal(await status(po), 'PARTIALLY_RECEIVED', 'awaited replacements win over "all returned"')
    await receive(po, 1)
    await receive(po, 1)
    await receive(po, 1)
    assert.deepEqual(await receiptDebits(po), [10, 3.33, 3.34, 3.33])
    assert.equal(await status(po), 'RECEIVED')
    assert.equal(round((await sit()) - start), -10)
    assert.equal(await grir(po), 9.999999)
    const all = await db.grirSubledgerMovement.findMany({ where: { poId: po.id, idempotencyKey: { endsWith: ':replacement' } } })
    assert.equal(round(all.reduce((sum, r) => sum + Number(r.baseDelta), 0)), 9.999999, 'the last unit takes the remainder')
    assert.equal(Number((await db.purchaseOrderLine.findUniqueOrThrow({ where: { id: po.lineId } })).qtyReplaced), 3)
  })

  await t.test('two layers at different costs and two returns: one movement and layer per row, received in any parts', async () => {
    const po = await mkOrder()
    const start = await sit()
    await receive(po, 5)
    // The second delivery is valued at 130: the line and the order's subtotal, or the difference reads as a header discount.
    await db.purchaseOrderLine.update({ where: { id: po.lineId }, data: { unitCostForeign: 130, unitCostBase: 130, totalForeign: 1300, totalBase: 1300 } })
    await db.purchaseOrder.update({ where: { id: po.id }, data: { subtotalForeign: 1300, subtotalBase: 1300, totalForeign: 1300, totalBase: 1300 } })
    await receive(po, 5)
    await giveBack(po, 7) // 5 at 100 and 2 at 130
    await giveBack(po, 2) // 2 at 130
    assert.equal((await rows(po)).length, 3)
    const out = 5 * 100 + 4 * 130
    assert.equal(await inventory(po), 130)
    const token = randomUUID()
    await receive(po, 4, token)
    const sitAfterFirst = await sit()
    await receive(po, 4, token)
    assert.equal(await sit(), sitAfterFirst, 'a repeat books nothing')
    assert.equal((await orders.receivePurchaseOrder(po.id, [{ poLineId: po.lineId, qtyReceived: 3, warehouseId: gic.id }], undefined, { idempotencyToken: token, bindTokenToPayload: true })).success, false)
    await receive(po, 2, randomUUID()) // one of the first return at 100, one at 130
    const split = await db.stockMovement.findMany({ where: { productId: po.productId, type: 'PURCHASE_RECEIPT', note: { startsWith: 'Replacement' } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
    assert.deepEqual(split.map((m) => [Number(m.qty), Number(m.unitCostBase)]).sort(), [[1, 100], [1, 130], [4, 100]].sort())
    const twoParts = randomUUID()
    await receive(po, 3, twoParts) // 1 more at 130 from the first return, 2 at 130 from the second: two rows, two movements
    assert.equal((await db.stockMovement.count({ where: { idempotencyKey: { startsWith: `purchase-receipt:${twoParts}:` } } })), 2)
    await receive(po, 3, twoParts)
    assert.equal((await db.stockMovement.count({ where: { idempotencyKey: { startsWith: `purchase-receipt:${twoParts}:` } } })), 2)
    assert.deepEqual(await line(po), [19, 9, 9, 9])
    assert.equal(await inventory(po), 130 + out)
    assert.equal(round((await sit()) - start), -(130 + out))
    // The return takes GR/IR back at the PO unit cost (130 by then) and the replacement restores exactly that: the two receipts remain.
    assert.equal(await grir(po), 1150)
  })

  await t.test('10 ordered, 8 received, 2 returned: the 2 ordered units arrive first, then replacements, in one journal', async () => {
    const po = await mkOrder()
    await receive(po, 8)
    await giveBack(po, 2)
    const token = randomUUID()
    await receive(po, 3, token)
    const movements = await db.stockMovement.findMany({ where: { idempotencyKey: { startsWith: `purchase-receipt:${token}:` } }, orderBy: { idempotencyKey: 'asc' } })
    assert.deepEqual(movements.map((m) => [m.idempotencyKey!.split(':').slice(2).join(':'), Number(m.qty), m.note!.split(' ')[0]]), [['0', 2, 'Received'], ['0:r1', 1, 'Replacement']])
    assert.deepEqual(await line(po), [11, 2, 2, 1])
    assert.deepEqual(await receiptDebits(po), [800, 300])
    assert.equal(await status(po), 'PARTIALLY_RECEIVED')
    await receive(po, 1)
    assert.equal(await status(po), 'RECEIVED')
    assert.equal(await inventory(po), 1000)
    assert.equal(await grir(po), 1000)
  })

  await t.test('a replacement returned again, once for credit and once for another replacement', async () => {
    const po = await mkOrder()
    await receive(po, 10)
    await bill(po, 10)
    await giveBack(po, 2)
    await receive(po, 2)
    // FIFO among the line's layers: the 8 originals go first, so take 9 and leave one replacement unit.
    await giveBack(po, 9, 'CREDIT')
    const credited = await credits(po)
    assert.equal(credited.length, 1)
    assert.equal(Number(credited[0]!.amountForeign), 900, 'the draft covers the 9 units to be credited')
    await giveBack(po, 1, 'REPLACEMENT')
    assert.equal((await credits(po)).length, 1, 'a second replacement raises nothing')
    await receive(po, 1)
    assert.deepEqual(await line(po), [13, 12, 3, 3])
    assert.equal(await inventory(po), 100)
  })

  await t.test('a credit return while 2 are awaited: the draft covers only its own units and the order stays open', async () => {
    const po = await mkOrder()
    await receive(po, 10)
    await bill(po, 10)
    await giveBack(po, 2)
    await giveBack(po, 3, 'CREDIT')
    const drafts = await credits(po)
    assert.deepEqual(drafts.map((c) => Number(c.amountForeign)), [300])
    assert.equal(await status(po), 'PARTIALLY_RECEIVED')
  })

  await t.test('closing and cancelling are refused while units are awaited, and allowed again afterwards', async () => {
    const po = await mkOrder()
    await receive(po, 10)
    await giveBack(po, 2)
    for (const attempt of [() => orders.advancePoStatus(po.id, 'CLOSED'), () => orders.cancelPurchaseOrder(po.id)]) {
      const refused = await attempt()
      assert.equal(refused.success, false)
      assert.match((refused as { error?: string }).error!, /2 units of .* are awaiting replacement from the supplier\. Receive them, or choose Supplier will credit instead\./)
    }
    assert.equal(await status(po), 'PARTIALLY_RECEIVED')
    await receive(po, 2)
    const closed = await orders.advancePoStatus(po.id, 'CLOSED')
    assert.equal(closed.success, true, closed.error)
  })

  for (const freightStatus of ['CLOSED', 'INVOICED', 'RECEIVED'] as const) {
    await t.test(`a linked freight order already ${freightStatus} does not stop the reopened order completing`, async () => {
      const po = await mkOrder()
      const freightId = await freight(po, 30)
      await receive(po, 10)
      await db.purchaseOrder.update({ where: { id: freightId }, data: { status: freightStatus } })
      const before = await db.purchaseOrder.findUniqueOrThrow({ where: { id: freightId }, select: { receivedAt: true, status: true } })
      const goodsReceivedAt = (await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).receivedAt
      await giveBack(po, 2)
      await receive(po, 2)
      assert.equal(await status(po), 'RECEIVED')
      assert.deepEqual(await db.purchaseOrder.findUniqueOrThrow({ where: { id: freightId }, select: { receivedAt: true, status: true } }), before)
      assert.deepEqual((await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).receivedAt, goodsReceivedAt)
    })
  }

  await t.test('freight billed between the return and the replacement: the replacement keeps the value that left', async () => {
    const po = await mkOrder({ unit: 10 })
    const start = await sit()
    await receive(po, 10)
    await bill(po, 10)
    await giveBack(po, 2)
    await freight(po, 30)
    await receive(po, 2)
    assert.deepEqual((await layers(po)).map((l) => [l.qty, l.unit, l.repl]), [[10, 13, false], [2, 10, true]])
    assert.equal(await inventory(po), 8 * 13 + 2 * 10)
    assert.equal(round((await sit()) - start), 0)
    // Freight arriving after the replacement leaves its layer alone and still moves the original layer.
    const second = await db.landedCostLink.findFirstOrThrow({ where: { primaryPoId: po.id } })
    await db.freightCostLine.updateMany({ where: { poId: second.freightPoId }, data: { amountBase: 60 } })
    const recalculated = await db.$transaction((tx) => recalculateLandedCosts(tx, second.freightPoId, undefined, { triggeredById: null, reason: 'linked_freight_recalculation', scheduleAdjustmentJournals: true }))
    await queueLandedCostAdjustmentJournals(recalculated)
    assert.deepEqual((await layers(po)).map((l) => [l.unit, l.repl]), [[16, false], [10, true]])
    // The landed floor leaves the replacement layer out too: with a credit of 2,000 on 10 ordered units the floor is 190 a unit, on the 10
    // ordinary units only.
    await db.freightCostLine.updateMany({ where: { poId: second.freightPoId }, data: { amountBase: -2000 } })
    const { computeLandedFloorUnabsorbedTx } = await import('@/lib/domain/purchasing/landed-floor-cogs')
    const unabsorbed = await db.$transaction((tx) => computeLandedFloorUnabsorbedTx(tx, po.id, { connector: 'xero' }))
    assert.equal(Number(unabsorbed), 1900)
  })

  await t.test('freight before the return: what left at 13 comes back at 13', async () => {
    const po = await mkOrder({ unit: 10 })
    const start = await sit()
    await freight(po, 30)
    await receive(po, 10)
    await bill(po, 10)
    await giveBack(po, 2)
    await receive(po, 2)
    assert.deepEqual((await layers(po)).map((l) => [l.unit, l.repl]), [[13, false], [13, true]])
    assert.equal(round((await sit()) - start), 0)
    assert.equal(await grir(po), 0)
  })

  for (const on of [false, true]) {
    await t.test(`foreign order, per-event rates ${on ? 'on' : 'off'}: the replacement needs no rate of today and the balances end at zero`, async () => {
      const code = `Q${on ? 'R' : 'S'}${String.fromCharCode(65 + Math.floor(Math.random() * 26))}`
      await db.currency.create({ data: { code, name: code, symbol: code } })
      currencies.push(code)
      // EUR 100 = GBP 85 when received, GBP 87 when billed.
      const rateAtReceipt = 100 / 85
      await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: code, rate: rateAtReceipt.toFixed(8), fetchedAt: new Date(Date.now() - 86_400_000), source: 'aelia' } })
      fxSettings.setPurchaseEventFxStepsCompleteForTests(true)
      await db.setting.update({ where: { key: 'purchase_event_fx_rates_enabled' }, data: { value: on ? 'true' : 'false' } })
      try {
        const po = await mkOrder({ unit: 100, currency: code, rate: Number(rateAtReceipt.toFixed(8)) })
        const start = await sit()
        await receive(po, 10)
        await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: code, rate: (100 / 87).toFixed(8), fetchedAt: new Date(Date.now() - 60_000), source: 'aelia' } })
        await bill(po, 10)
        const settled = round((await sit()) - start)
        await giveBack(po, 2)
        const valueOut = (await rows(po)).reduce((sum, r) => sum + Number(r.postedBase), 0)
        // No rate at all from here on: a replacement-only receipt must not ask for one.
        await db.fxRate.deleteMany({ where: { toCurrency: code } })
        const readsBefore = prepaymentReads
        await receive(po, 2)
        assert.equal(prepaymentReads, readsBefore, 'a replacement-only receipt prepares no exchange rate')
        const receipt = await db.purchaseReceipt.findFirstOrThrow({ where: { poId: po.id }, orderBy: { createdAt: 'desc' } })
        assert.equal(receipt.fxRateToBase, null)
        assert.equal((await receiptDebits(po)).at(-1), valueOut)
        assert.equal(await inventory(po), round(10 * Number((await layers(po))[0]!.unit)))
        assert.equal(round((await sit()) - start), settled, 'goods in transit ends where it was before the return')
        assert.ok(Math.abs(round((await sit()) - start)) <= 0.01, `goods in transit ${round((await sit()) - start)}`)
        assert.ok(Math.abs(await grir(po)) <= 0.000002, `GR/IR ${await grir(po)}`)
      } finally {
        await db.setting.update({ where: { key: 'purchase_event_fx_rates_enabled' }, data: { value: 'false' } })
      }
    })
  }

  await t.test('a receipt line records how much of it was replacement, and the order keeps the date the ordered units were in', async () => {
    const po = await mkOrder()
    await receive(po, 4)
    await giveBack(po, 1)
    await receive(po, 6) // the last ordered units: the replacement is still awaited
    const ordered = await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })
    assert.equal(ordered.status, 'PARTIALLY_RECEIVED')
    assert.ok(ordered.receivedAt, 'the ordered units are all in')
    await receive(po, 1)
    const done = await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })
    assert.equal(done.status, 'RECEIVED')
    assert.equal(done.receivedAt!.getTime(), ordered.receivedAt!.getTime())
    const receiptLines = await db.purchaseReceiptLine.findMany({ where: { poLineId: po.lineId }, orderBy: { receipt: { receivedAt: 'asc' } } })
    assert.deepEqual(receiptLines.map((l) => [Number(l.qtyReceived), Number(l.qtyReplacement)]), [[4, 0], [6, 0], [1, 1]])
  })

  await t.test('an order whose every unit went back for replacement is not shown as returned in full', async () => {
    const po = await mkOrder({ qty: 3 })
    await receive(po, 3)
    await giveBack(po, 3)
    const shown = async () => {
      const detail = await orders.getPurchaseOrder(po.id)
      return [detail!.isFullyReturned, detail!.isPartiallyReturned]
    }
    assert.deepEqual(await shown(), [false, true])
    const credited = await mkOrder({ qty: 3 })
    await receive(credited, 3)
    await giveBack(credited, 3, 'CREDIT')
    assert.equal((await orders.getPurchaseOrder(credited.id))!.isFullyReturned, true)
  })

  await t.test('closing short with a replacement in: the original layer takes the freight, the replacement keeps its value', async () => {
    const supplier = await db.supplier.create({ data: { name: `${run} short`, currency: 'GBP', taxRateId: taxRate.id } })
    supplierIds.push(supplier.id)
    const productA = await mkProduct('closeA')
    const productB = await mkProduct('closeB')
    const created = await db.purchaseOrder.create({
      data: {
        reference: `${run}-SHORT`, supplierId: supplier.id, currency: 'GBP', fxRateToBase: 1, status: 'PO_SENT',
        subtotalForeign: 100, subtotalBase: 100, totalForeign: 110, totalBase: 110, directFreightForeign: 10, directFreightBase: 10, destinationWarehouseId: gic.id,
        lines: { create: [productA, productB].map((p, i) => ({ productId: p.id, qty: 5, sortOrder: i, unitCostForeign: 10, unitCostBase: 10, totalForeign: 50, totalBase: 50 })) },
        freightCostLines: { create: [{ description: 'freight', amountForeign: 10, amountBase: 10, vatable: false, distributionMethod: 'BY_VALUE' }] },
      },
      include: { lines: { orderBy: { sortOrder: 'asc' } } },
    })
    poIds.push(created.id)
    const po = { id: created.id, lineId: created.lines[0]!.id, productId: productA.id, sku: productA.sku, supplierId: supplier.id, unit: 10, qty: 5 }
    const start = await sit()
    await receive(po, 5) // at 11: half the freight
    await giveBack(po, 2)
    await receive(po, 2)
    const closed = await orders.advancePoStatus(po.id, 'CLOSED')
    assert.equal(closed.success, true, closed.error)
    assert.deepEqual((await layers(po)).map((l) => [l.qty, l.unit, l.repl]), [[5, 12, false], [2, 11, true]])
    // 50 of goods and the 10 of freight, none of either billed yet.
    assert.equal(round((await sit()) - start), -60)
  })

  await t.test('a page return is recognised again; the same key asking for something else is refused', async () => {
    const po = await mkOrder()
    await receive(po, 10)
    const key = randomUUID()
    await giveBack(po, 2, 'REPLACEMENT', key)
    await giveBack(po, 2, 'REPLACEMENT', key)
    assert.equal(await db.purchaseReturn.count({ where: { poId: po.id } }), 1)
    const other = await orders.returnPurchaseOrder(po.id, [{ poLineId: po.lineId, qtyReturned: 2, warehouseId: gic.id }], 'faulty', undefined, key, 'CREDIT')
    assert.equal(other.success, false)
    assert.deepEqual(await line(po), [10, 2, 2, 0])
  })

  // ── "Supplier will credit instead" ─────────────────────────────────────────────────────────────────────────────
  const lastReplacementReturn = (po: Order) => db.purchaseReturn.findFirstOrThrow({ where: { poId: po.id, outcome: 'REPLACEMENT' }, orderBy: { createdAt: 'desc' } })
  // The number the dialog shows: everything of the return that has not arrived (a repeat of a success sends the same one).
  const convert = async (po: Order, returnId?: string, requestId = randomUUID(), units?: number) => {
    const id = returnId ?? (await lastReplacementReturn(po)).id
    const values = await db.purchaseReturnReplacementValue.findMany({ where: { returnLine: { returnId: id } } })
    const shown = units ?? (values.reduce((sum, v) => sum + Number(v.qty) - Number(v.qtyReplaced), 0) || 1)
    return orders.convertReplacementToCredit(po.id, id, requestId, shown)
  }
  const converted = async (po: Order, returnId?: string) => {
    const result = await convert(po, returnId)
    assert.equal(result.success, true, result.error)
  }
  const post = async (creditId: string) => {
    const result = await orders.postSupplierCreditNote(creditId)
    assert.equal(result.success, true, result.error)
  }
  const cancelled = async (po: Order) => (await rows(po)).reduce((sum, r) => sum + Number(r.qtyCancelled), 0)

  for (const [name, billBefore] of [['unbilled', 0], ['part billed', 6], ['part billed beyond what is kept', 9], ['fully billed', 10]] as const) {
    await t.test(`credit instead before any replacement arrives, ${name}: the credit posted, both sub-ledgers end at zero`, async () => {
      const po = await mkOrder()
      const start = await sit()
      await receive(po, 10)
      if (billBefore) await bill(po, billBefore)
      await giveBack(po, 2)
      await converted(po)
      assert.deepEqual(await line(po), [10, 2, 0, 0])
      assert.equal(await cancelled(po), 2)
      assert.equal(await status(po), 'PARTIALLY_RETURNED')
      assert.equal(await qtyAt(po.productId, gic.id), 8, 'no stock moves')
      assert.equal(await inventory(po), 800)
      const drafts = await credits(po)
      const owed = Math.max(0, billBefore - 8) * 100
      assert.deepEqual(drafts.map((c) => [c.status, Number(c.amountForeign), c.isReturnGenerated]), owed ? [['DRAFT', owed, true]] : [])
      if (owed) {
        assert.equal(drafts[0]!.reference, (await lastReplacementReturn(po)).reference, 'under the return\'s own reference')
        const refused = await orders.discardSupplierCreditNote(po.id, drafts[0]!.id)
        assert.equal(refused.success, false)
        assert.match(refused.error!, /drafted by a supplier return/)
        assert.equal((await credits(po)).length, 1)
        await post(drafts[0]!.id)
      }
      // The supplier may bill only what is kept.
      const tooMuch = await orders.createInvoice(po.id, {
        invoiceDate: new Date().toISOString().slice(0, 10), invoiceNumber: `OVER-${randomUUID().slice(0, 8)}`,
        lines: [{ kind: 'product', poLineId: po.lineId, qtyBilled: 8 - Math.min(billBefore, 8) + 1, unitCostForeign: po.unit }],
      })
      assert.equal(tooMuch.success, false)
      if (billBefore < 8) await bill(po, 8 - billBefore)
      assert.equal(round((await sit()) - start), 0, 'goods in transit')
      assert.equal(await grir(po), 0, 'GR/IR')
      const closed = await orders.advancePoStatus(po.id, 'CLOSED')
      assert.equal(closed.success, true, closed.error)
    })
  }

  await t.test('3 awaited, 1 arrived, 2 credited instead: the arrived one stays a replacement and the order can then be cancelled', async () => {
    const po = await mkOrder()
    const start = await sit()
    await receive(po, 10)
    await bill(po, 10)
    await giveBack(po, 3)
    await receive(po, 1)
    await converted(po)
    assert.deepEqual(await line(po), [11, 3, 1, 1])
    assert.equal(await cancelled(po), 2)
    assert.equal(await status(po), 'PARTIALLY_RETURNED')
    const drafts = await credits(po)
    assert.deepEqual(drafts.map((c) => Number(c.amountForeign)), [200])
    const scope = await returnCreditScope(db, { poId: po.id, creditReference: drafts[0]!.reference, billLineIds: [po.lineId] })
    assert.deepEqual([...scope].map(([id, qty]) => [id, Number(qty)]), [[po.lineId, 2]], 'the credit may clear the converted units only')
    const listed = (await loadSupplierReturnList()).waiting.flatMap((g) => g.returns).find((r) => r.poId === po.id)
    assert.equal(listed!.outcome, 'CREDIT', 'the supplier returns list asks for a credit now')
    assert.equal(listed!.asked, 'Credit requested for 2; 1 already replaced')
    assert.deepEqual(listed!.lines.map((l) => [l.qty, l.asked]), [[3, null]])
    const note = await loadReturnsNote([listed!.id])
    assert.ok(note.ok)
    assert.equal(note.data.returns[0]!.asked, 'Credit requested for 2; 1 already replaced', 'and so does the returns note')
    assert.ok((await renderReturnsNote(note.data)).length > 1000)
    const shown = (await orders.getPurchaseOrder(po.id))!.returns[0]!
    assert.deepEqual([shown.awaitingReplacement, shown.creditedInstead], [0, 2])
    await post(drafts[0]!.id)
    assert.equal(round((await sit()) - start), 0, 'goods in transit')
    assert.equal(await grir(po), 0, 'GR/IR')
    // Nothing more is expected.
    assert.equal((await orders.receivePurchaseOrder(po.id, [{ poLineId: po.lineId, qtyReceived: 1, warehouseId: gic.id }])).success, false)
    const gone = await orders.cancelPurchaseOrder(po.id)
    assert.equal(gone.success, true, gone.error)
    assert.equal(await status(po), 'CLOSED')
  })

  await t.test('credit instead while ordered units are still due: the order stays open for them', async () => {
    const po = await mkOrder()
    await receive(po, 4)
    await giveBack(po, 1)
    await converted(po)
    assert.equal(await status(po), 'PARTIALLY_RECEIVED')
    assert.equal((await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).receivedAt, null)
    await receive(po, 6)
    assert.equal(await status(po), 'RECEIVED')
    assert.deepEqual(await line(po), [10, 1, 0, 0])
  })

  await t.test('every unit of the order credited instead: the order is Returned', async () => {
    const po = await mkOrder({ qty: 3 })
    await receive(po, 3)
    await giveBack(po, 3)
    await converted(po)
    assert.equal(await status(po), 'RETURNED')
  })

  await t.test('one of two replacement returns credited instead: the other stays awaited and only the credited units are cleared', async () => {
    const po = await mkOrder()
    const start = await sit()
    await receive(po, 10)
    await bill(po, 10)
    await giveBack(po, 2)
    const first = await lastReplacementReturn(po)
    await giveBack(po, 3)
    await converted(po, first.id)
    assert.deepEqual(await line(po), [10, 5, 3, 0])
    assert.equal(await status(po), 'PARTIALLY_RECEIVED')
    const drafts = await credits(po)
    assert.deepEqual(drafts.map((c) => Number(c.amountForeign)), [200])
    await post(drafts[0]!.id)
    assert.equal(await grir(po), -300, 'the three still awaited')
    await receive(po, 3)
    assert.equal(await grir(po), 0)
    assert.equal(round((await sit()) - start), 0)
    assert.equal(await status(po), 'RECEIVED')
  })

  await t.test('a repeated request changes nothing, and a return that cannot be converted is refused', async () => {
    const po = await mkOrder()
    await receive(po, 10)
    await bill(po, 10)
    await giveBack(po, 2)
    const requestId = randomUUID()
    const returnId = (await lastReplacementReturn(po)).id
    assert.equal((await convert(po, returnId, requestId)).success, true)
    const after = async () => JSON.stringify([await line(po), await status(po), await cancelled(po), (await credits(po)).map((c) => c.id),
      await db.activityLog.count({ where: { entityId: po.id, action: 'replacement_converted_to_credit' } })])
    const once = await after()
    assert.equal((await convert(po, returnId, requestId)).success, true)
    assert.equal((await convert(po, returnId)).success, true)
    assert.equal(await after(), once)

    const arrived = await mkOrder()
    await receive(arrived, 10)
    await giveBack(arrived, 2)
    await receive(arrived, 2)
    assert.match((await convert(arrived)).error!, /already arrived/)
    assert.match((await convert(po, (await lastReplacementReturn(arrived)).id)).error!, /Return not found/)
    const forCredit = await mkOrder()
    await receive(forCredit, 10)
    await giveBack(forCredit, 2, 'CREDIT')
    const creditReturn = await db.purchaseReturn.findFirstOrThrow({ where: { poId: forCredit.id } })
    assert.match((await convert(forCredit, creditReturn.id)).error!, /did not ask for a replacement/)
    assert.deepEqual(await line(forCredit), [10, 2, 0, 0])
  })

  await t.test('it needs the permission a supplier return needs', async () => {
    const po = await mkOrder()
    await receive(po, 10)
    await giveBack(po, 2)
    const admin = session
    session = { user: { ...admin.user, role: 'FINANCE' } }
    try {
      const refused = await convert(po)
      assert.equal(refused.success, false)
    } finally {
      session = admin
    }
    assert.deepEqual(await line(po), [10, 2, 2, 0])
    assert.equal(await cancelled(po), 0)
  })

  await t.test('the number confirmed must be the number still awaited', async () => {
    const po = await mkOrder()
    await receive(po, 10)
    await bill(po, 10)
    await giveBack(po, 3)
    const returnId = (await lastReplacementReturn(po)).id
    await receive(po, 1)
    const before = JSON.stringify([await line(po), await status(po), await cancelled(po), (await credits(po)).length])
    const stale = await convert(po, returnId, randomUUID(), 3)
    assert.equal(stale.success, false)
    assert.match(stale.error!, /^2 units of this return are awaited as a replacement now, not 3\. Nothing was changed/)
    assert.equal(JSON.stringify([await line(po), await status(po), await cancelled(po), (await credits(po)).length]), before)
    assert.equal((await convert(po, returnId, randomUUID(), 2)).success, true)
    assert.equal((await convert(po, returnId, randomUUID(), 2)).success, true, 'a repeat of the success')
    const other = await convert(po, returnId, randomUUID(), 3)
    assert.match(other.error!, /^0 units of this return are awaited as a replacement now, not 3\./)
  })

  await t.test('other credits on the bill: the person is told the draft is smaller, or that there is none', async () => {
    for (const [manual, drafted, told] of [[900, [100], /for less than is owed/], [1000, [], /No draft supplier credit note was created, because other credit notes/], [100, [200], null]] as const) {
      const po = await mkOrder()
      await receive(po, 10)
      await bill(po, 10)
      const recorded = await orders.recordSupplierFreightCreditNote({ poId: po.id, amountForeign: manual })
      assert.equal(recorded.success, true, recorded.error)
      await giveBack(po, 2)
      const result = await convert(po)
      assert.equal(result.success, true, result.error)
      if (told) assert.match(result.notice!, told)
      else assert.equal(result.notice, undefined)
      assert.deepEqual((await credits(po)).filter((c) => c.isReturnGenerated).map((c) => Number(c.amountForeign)), drafted)
    }
  })

  await t.test('a return for credit over two bills: the same notice', async () => {
    const po = await mkOrder()
    await receive(po, 10)
    await bill(po, 5)
    await bill(po, 5)
    const result = await orders.returnPurchaseOrder(po.id, [{ poLineId: po.lineId, qtyReturned: 2, warehouseId: gic.id }], 'faulty', undefined, randomUUID(), 'CREDIT')
    assert.equal(result.success, true, result.error)
    assert.match(result.notice!, /over more than one bill/)
  })

  await t.test('a return of two lines, partly replaced and then credited: each line says which', () => {
    const value = (qtyCancelled: number, qtyReplaced: number) => ({ replacementValues: [{ qtyCancelled, qtyReplaced }] })
    assert.deepEqual(supplierReturnWording({ outcome: 'REPLACEMENT', lines: [value(0, 1), value(2, 0)] }),
      { asked: 'Credit requested for 2; 1 already replaced', lines: ['1 already replaced', 'credit for 2'] })
    assert.deepEqual(supplierReturnWording({ outcome: 'REPLACEMENT', lines: [value(0, 1)] }), { asked: 'Replacement requested', lines: [null] })
    assert.deepEqual(supplierReturnWording({ outcome: 'REPLACEMENT', lines: [value(2, 0)] }), { asked: 'Credit requested', lines: [null] })
  })

  await t.test('billed over two bills: no draft, and the person and the order\'s log are told to raise the credit', async () => {
    const po = await mkOrder()
    await receive(po, 10)
    await bill(po, 5)
    await bill(po, 5)
    await giveBack(po, 2)
    const result = await convert(po)
    assert.equal(result.success, true, result.error)
    assert.match(result.notice!, /over more than one bill/)
    assert.equal((await credits(po)).length, 0)
    assert.equal(await db.activityLog.count({ where: { entityId: po.id, action: 'return_overbilled_bill', level: 'WARNING' } }), 1)
  })

  await t.test('an order with VAT: the draft is gross, and posting it clears the net', async () => {
    const vat = await db.taxRate.create({ data: { name: `${run} vat`, rate: 0.2, usedFor: 'PURCHASE', accountingTaxType: 'INPUT2', countryCode: 'GB' } })
    const po = await mkOrder({ vatRate: { id: vat.id, rate: 0.2 } })
    const start = await sit()
    await receive(po, 10)
    await bill(po, 10)
    await giveBack(po, 2)
    await converted(po)
    const drafts = await credits(po)
    assert.deepEqual(drafts.map((c) => Number(c.amountForeign)), [240])
    await post(drafts[0]!.id)
    assert.equal(round((await sit()) - start), 0)
    assert.equal(await grir(po), 0)
  })

  for (const on of [false, true]) {
    await t.test(`foreign order, per-event rates ${on ? 'on' : 'off'}: credited instead at the bill's rate, both balances end at zero`, async () => {
      const code = `C${on ? 'R' : 'S'}${String.fromCharCode(65 + Math.floor(Math.random() * 26))}`
      await db.currency.create({ data: { code, name: code, symbol: code } })
      currencies.push(code)
      const rateAtReceipt = 100 / 85
      await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: code, rate: rateAtReceipt.toFixed(8), fetchedAt: new Date(Date.now() - 86_400_000), source: 'aelia' } })
      fxSettings.setPurchaseEventFxStepsCompleteForTests(true)
      await db.setting.update({ where: { key: 'purchase_event_fx_rates_enabled' }, data: { value: on ? 'true' : 'false' } })
      try {
        const po = await mkOrder({ unit: 100, currency: code, rate: Number(rateAtReceipt.toFixed(8)) })
        const start = await sit()
        await receive(po, 10)
        await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: code, rate: (100 / 87).toFixed(8), fetchedAt: new Date(Date.now() - 60_000), source: 'aelia' } })
        await bill(po, 10)
        await giveBack(po, 3)
        await receive(po, 1)
        await converted(po)
        const drafts = await credits(po)
        assert.deepEqual(drafts.map((c) => Number(c.amountForeign)), [200])
        await post(drafts[0]!.id)
        assert.ok(Math.abs(round((await sit()) - start)) <= 0.01, `goods in transit ${round((await sit()) - start)}`)
        assert.ok(Math.abs(await grir(po)) <= 0.000002, `GR/IR ${await grir(po)}`)
      } finally {
        await db.setting.update({ where: { key: 'purchase_event_fx_rates_enabled' }, data: { value: 'false' } })
      }
    })
  }

  // ── Purchasing reports ───────────────────────────────────────────────────────────────────────────────────────
  const analytics = await import('@/lib/domain/purchasing/purchasing-analytics')
  const { getReceivedGoods } = await import('../../app/actions/purchase-stats.ts')
  const { loadReplacementWaitOrderIds } = await import('@/lib/domain/purchasing/replacement-wait-orders')
  /** What Spend and Purchase Price Variance show of one order (each order here has a supplier of its own). */
  const reported = async (po: Order) => {
    const spend = await analytics.getSpendReport({}, { paginate: false })
    const ppv = await analytics.getPurchasePriceVarianceReport({}, { paginate: false })
    const reference = (await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).reference
    return {
      spend: spend.rows.filter((row) => row.supplierId === po.supplierId).map((row) => [row.poCount, Number(row.spendBase)]),
      ppv: ppv.rows.filter((row) => row.poReference === reference).map((row) => [Number(row.qty), Number(row.actualLandedUnitCostBase), Number(row.varianceTotalBase), row.receivedAt]),
    }
  }
  /** The Received Goods rows of one order, oldest receipt first: [quantity, of it replacement, amount]. */
  const receivedGoods = async (po: Order) => (await getReceivedGoods())
    .filter((row) => row.poId === po.id)
    .reverse()
    .map((row) => [row.qtyReceived, row.qtyReplacement, row.totalBase])

  for (const [name, currency, rate, unitBase] of [['in base currency', 'GBP', 1, 100], ['in a foreign currency', 'ZRP', 1.25, 80]] as const) {
    await t.test(`reports, ${name}: waiting for a replacement changes no Spend or price variance figure, and the replacement is no extra value`, async () => {
      if (currency !== 'GBP') {
        currencies.push(currency)
        await db.currency.create({ data: { code: currency, name: currency, symbol: currency } })
        await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: currency, rate, fetchedAt: new Date(Date.now() - 86_400_000), source: 'aelia' } })
      }
      const po = await mkOrder({ currency, rate })
      await receive(po, 10)
      await bill(po, 10)
      const before = await reported(po)
      assert.deepEqual(before.spend, [[1, 10 * unitBase]])
      assert.equal(before.ppv.length, 1)
      assert.deepEqual(before.ppv[0]!.slice(0, 2), [10, unitBase])

      await giveBack(po, 2)
      assert.equal(await status(po), 'PARTIALLY_RECEIVED')
      assert.ok((await loadReplacementWaitOrderIds(db)).includes(po.id))
      assert.deepEqual(await reported(po), before, 'while the replacement is awaited')
      await receive(po, 2)
      assert.equal(await status(po), 'RECEIVED')
      assert.deepEqual(await reported(po), before, 'after it arrived')
      assert.deepEqual(await receivedGoods(po), [[10, 0, 10 * unitBase], [2, 2, 0]])
    })
  }

  await t.test('reports: a part-received order stays out of Spend until its ordered units are all in, replacements awaited or not', async () => {
    const po = await mkOrder()
    await receive(po, 8)
    const none = { spend: [], ppv: [] }
    assert.deepEqual(await reported(po), none, 'part received')
    await giveBack(po, 2)
    assert.deepEqual(await reported(po), none, 'part received, with a replacement awaited')
    assert.ok(!(await loadReplacementWaitOrderIds(db)).includes(po.id))
    // One receipt of both: the 2 ordered units still due, then 1 of the 2 replacements.
    await receive(po, 3)
    assert.equal(await status(po), 'PARTIALLY_RECEIVED')
    assert.deepEqual((await reported(po)).spend, [[1, 1000]], 'every ordered unit is in; only a replacement is awaited')
    assert.equal((await reported(po)).ppv.length, 1)
    assert.deepEqual(await receivedGoods(po), [[8, 0, 800], [3, 1, 200]])
  })

  await t.test('quantities finer than the line keeps are refused for a replacement', async () => {
    const po = await mkOrder()
    await receive(po, 10)
    const refused = await orders.returnPurchaseOrder(po.id, [{ poLineId: po.lineId, qtyReturned: 1.00001, warehouseId: gic.id }], 'faulty', undefined, randomUUID(), 'REPLACEMENT')
    assert.equal(refused.success, false)
    assert.match(refused.error!, /4 decimal places/)
    assert.deepEqual(await line(po), [10, 0, 0, 0])
  })
})
