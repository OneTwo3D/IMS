/* eslint-disable @typescript-eslint/no-explicit-any -- journal payloads are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock } from 'node:test'

/**
 * Fixtures for the tests of closing missing units of a purchase order line, against a real database through the real receipt, bill,
 * return, freight and credit note actions. NOT a test file. Importing it installs the module mocks, so import it before anything that
 * reaches the application. Every figure is read for the fixture's own orders only: all database test files share one database.
 */
let session: any = null
mock.module('@/lib/auth', { namedExports: { auth: async () => session } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })
mock.module('@/lib/connectors/xero/prepayments', {
  namedExports: {
    XERO_PREPAYMENTS_PAGE_SIZE: 100,
    XERO_PREPAYMENT_READ_TIMEOUT_MS: 20_000,
    readXeroSupplierPrepaymentsByReference: async () => ({ ok: true, tenantId: 't-short', prepayments: [] }),
  },
})

export const ACCOUNTS = { inventory: '630', transit: '631', adjustment: '632', cogs: '500', writeOff: '6900' }

const SETTINGS: Array<[string, string]> = [
  ['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_sync_stock_receipt', 'submitted'],
  ['xero_sync_inventory_adjustment', 'submitted'], ['xero_sync_purchase_invoice', 'submitted'], ['xero_sync_purchase_credit_note', 'submitted'],
  ['xero_sync_cogs_journal', 'submitted'],
  ['xero_inventory_account', ACCOUNTS.inventory], ['xero_transit_account', ACCOUNTS.transit], ['xero_stock_adjustment_account', ACCOUNTS.adjustment],
  ['xero_cogs_account', ACCOUNTS.cogs],
  ['xero_realised_fx_gain_loss_account', '4900'], ['xero_purchase_price_variance_account', '5050'],
  ['purchase_event_fx_rates_enabled', 'false'],
  ['po_short_write_off_reason_id', ''],
]

export const round = (value: number) => Math.round(value * 1e6) / 1e6 + 0
export const near = (actual: number, expected: number, message?: string, tolerance = 0.0005) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? 'value'}: ${actual} is not ${expected}`)

export async function shortClosingFixtures() {
  const { mobileFixtures } = await import('./mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, mkWarehouse, mkProduct, mkDevice } = fx
  const orders = await import('../../app/actions/purchase-orders.ts')
  const service = await import('@/lib/domain/purchasing/po-line-short-closing')
  const fxSettings = await import('@/lib/domain/purchasing/purchase-event-fx-settings')
  const { tryReadLandedCostChartBeforeTx } = await import('@/lib/domain/purchasing/landed-cost-service')
  const { GRIR_BALANCE_SOURCE_TYPES } = await import('@/lib/domain/accounting/grir-subledger-movement')

  const previousSettings = await db.setting.findMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
  const supplierIds: string[] = []
  const currencies: string[] = []
  const reasonIds: string[] = []
  const taxRateIds: string[] = []

  const device = await mkDevice({ requirePin: false })
  session = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } }
  const gic = await mkWarehouse('gic')
  for (const [key, value] of SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  const setSetting = async (key: string, value: string) => {
    await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  }

  const mkReason = async (data: { accountCode?: string | null; active?: boolean; direction?: 'REDUCES' | 'ADDS' | 'BOTH' } = {}) => {
    const reason = await db.adjustmentReason.create({
      data: { name: `${run} not delivered ${reasonIds.length}`, accountCode: data.accountCode === undefined ? ACCOUNTS.writeOff : data.accountCode, active: data.active ?? true, direction: data.direction ?? 'REDUCES' },
    })
    reasonIds.push(reason.id)
    return reason
  }
  const reason = await mkReason()
  await setSetting('po_short_write_off_reason_id', reason.id)

  const mkTaxRate = async (rate: number) => {
    const row = await db.taxRate.create({ data: { name: `${run} rate ${taxRateIds.length}`, rate, usedFor: 'PURCHASE', accountingTaxType: rate ? 'INPUT2' : 'NONE', countryCode: 'GB' } })
    taxRateIds.push(row.id)
    return { id: row.id, rate }
  }
  const zeroRate = await mkTaxRate(0)

  /** A currency of the run's own, with `rate` foreign units per base in the table. */
  const mkCurrency = async (rate: number) => {
    // Claimed, not guessed: the insert takes a code only if no row has it (the test database is shared). Real ISO codes are left alone.
    let code = ''
    const start = Math.floor(Math.random() * 676)
    for (let i = 0; i < 676 && !code; i++) {
      const n = (start + i) % 676
      const candidate = `Z${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + (n % 26))}`
      if (['ZAR', 'ZMW', 'ZWG', 'ZWL'].includes(candidate)) continue
      const { count } = await db.currency.createMany({ data: [{ code: candidate, name: candidate, symbol: candidate }], skipDuplicates: true })
      if (count === 1) code = candidate
    }
    if (!code) throw new Error('No free test currency code')
    currencies.push(code)
    await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: code, rate: rate.toFixed(8), fetchedAt: new Date(Date.now() - 86_400_000), source: 'aelia' } })
    return code
  }

  let serial = 0
  type LineSpec = { qty: number; unit: number }
  async function mkOrder(options: { qty?: number; unit?: number; currency?: string; rate?: number; vat?: number; prepaid?: boolean; lines?: LineSpec[] } = {}) {
    serial += 1
    const specs = options.lines ?? [{ qty: options.qty ?? 10, unit: options.unit ?? 10 }]
    const rate = options.rate ?? 1
    const taxRate = options.vat ? await mkTaxRate(options.vat) : zeroRate
    const supplier = await db.supplier.create({ data: { name: `${run} s${serial}`, currency: options.currency ?? 'GBP', taxRateId: taxRate.id, prepaid: options.prepaid ?? true } })
    supplierIds.push(supplier.id)
    const buildLine = async (spec: LineSpec, index: number) => {
      const product = await mkProduct(`p${serial}-${index}`)
      return {
        product,
        data: {
          productId: product.id, qty: spec.qty, sortOrder: index, unitCostForeign: spec.unit, unitCostBase: Number((spec.unit / rate).toFixed(6)),
          totalForeign: Number((spec.unit * spec.qty).toFixed(4)), totalBase: Number(((spec.unit / rate) * spec.qty).toFixed(4)),
          ...(options.vat ? { taxRateId: taxRate.id, taxForeign: Number((spec.unit * spec.qty * options.vat).toFixed(4)) } : {}),
        },
      }
    }
    const lines: Array<Awaited<ReturnType<typeof buildLine>>> = []
    for (const [index, spec] of specs.entries()) lines.push(await buildLine(spec, index))
    const total = lines.reduce((sum, l) => sum + l.data.totalForeign, 0)
    const totalBase = lines.reduce((sum, l) => sum + l.data.totalBase, 0)
    const vat = options.vat ?? 0
    const po = await db.purchaseOrder.create({
      data: {
        reference: `${run}-PO${serial}`, supplierId: supplier.id, currency: options.currency ?? 'GBP', fxRateToBase: rate, status: 'PO_SENT',
        subtotalForeign: total, subtotalBase: totalBase, totalForeign: total * (1 + vat), totalBase: totalBase * (1 + vat), destinationWarehouseId: gic.id,
        ...(vat ? { taxRatePercent: vat, taxForeign: total * vat, taxBase: totalBase * vat } : {}),
        lines: { create: lines.map((l) => l.data) },
      },
      include: { lines: { orderBy: { sortOrder: 'asc' } } },
    })
    return {
      id: po.id, reference: po.reference, supplierId: supplier.id, lineId: po.lines[0]!.id, productId: lines[0]!.product.id, sku: lines[0]!.product.sku,
      unit: specs[0]!.unit,
      lines: po.lines.map((line, index) => ({ lineId: line.id, productId: lines[index]!.product.id, sku: lines[index]!.product.sku, unit: specs[index]!.unit })),
    }
  }
  type Order = Awaited<ReturnType<typeof mkOrder>>

  const tryReceive = (po: Order, qty: number, lineId = po.lineId) =>
    orders.receivePurchaseOrder(po.id, [{ poLineId: lineId, qtyReceived: qty, warehouseId: gic.id }])
  const receive = async (po: Order, qty: number, lineId = po.lineId) => {
    const result = await tryReceive(po, qty, lineId)
    assert.equal(result.success, true, result.error)
  }
  const tryBill = (po: Order, qty: number, unit = po.unit, date = new Date().toISOString().slice(0, 10), lineId = po.lineId) =>
    orders.createInvoice(po.id, {
      invoiceDate: date, invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
      lines: [{ kind: 'product', poLineId: lineId, qtyBilled: qty, unitCostForeign: unit }],
    })
  /** Bills and answers the new bill's id. */
  const bill = async (po: Order, qty: number, unit = po.unit, date?: string, lineId = po.lineId) => {
    const before = new Set((await db.purchaseInvoice.findMany({ where: { poId: po.id }, select: { id: true } })).map((b) => b.id))
    const result = await tryBill(po, qty, unit, date, lineId)
    assert.equal(result.success, true, result.error)
    return (await db.purchaseInvoice.findMany({ where: { poId: po.id }, select: { id: true } })).find((b) => !before.has(b.id))!.id
  }
  const giveBack = async (po: Order, qty: number, outcome: 'CREDIT' | 'REPLACEMENT' = 'CREDIT') => {
    const result = await orders.returnPurchaseOrder(po.id, [{ poLineId: po.lineId, qtyReturned: qty, warehouseId: gic.id }], 'faulty', undefined, randomUUID(), outcome)
    assert.equal(result.success, true, result.error)
  }
  /** A freight order for the goods order; billed unless `billIt` is false. The landed cost is recalculated by its creation. */
  const freight = async (po: Order, amount: number, billIt = true) => {
    const created = await orders.createFreightPo({ supplierId: po.supplierId, currency: 'GBP', primaryPoIds: [po.id], taxRateValue: 0, costLines: [{ description: 'freight', amountForeign: amount, vatable: false, distributionMethod: 'BY_VALUE' }] })
    assert.equal(created.success, true, created.error)
    await db.purchaseOrder.update({ where: { id: created.po!.id }, data: { status: 'PO_SENT' } })
    if (billIt) {
      const line = await db.freightCostLine.findFirstOrThrow({ where: { poId: created.po!.id } })
      const billed = await orders.createInvoice(created.po!.id, { invoiceDate: new Date().toISOString().slice(0, 10), invoiceNumber: `F-${randomUUID().slice(0, 8)}`, lines: [{ kind: 'cost', costLineId: line.id, description: 'freight', amountForeign: amount }] })
      assert.equal(billed.success, true, billed.error)
    }
    return created.po!.id
  }

  type CloseOptions = { qty: number; resolution?: 'SUPPLIER_REFUND' | 'WRITTEN_OFF'; requestId?: string; lineId?: string; note?: string }
  const closeInput = async (po: Order, options: CloseOptions) => ({
    requestId: options.requestId ?? randomUUID(), poLineId: options.lineId ?? po.lineId, qty: options.qty,
    resolution: options.resolution ?? 'WRITTEN_OFF' as const, note: options.note, source: 'PAGE' as const, userId: device.user.id,
    chart: await tryReadLandedCostChartBeforeTx(),
  })
  const close = async (po: Order, options: CloseOptions) => service.closePoLineShort(await closeInput(po, options))
  const undo = async (closingId: string, requestId = randomUUID(), note?: string) =>
    service.undoPoLineShortClosing({ requestId, closingId, note, userId: device.user.id, chart: await tryReadLandedCostChartBeforeTx() })
  const post = async (creditNoteId: string) => {
    const result = await orders.postSupplierCreditNote(creditNoteId)
    assert.equal(result.success, true, result.error)
  }
  /** The draft a hand-entered or return credit leaves on the order. */
  const drafts = (po: Order) => db.supplierCreditNote.findMany({ where: { poId: po.id, status: 'DRAFT' }, orderBy: { createdAt: 'asc' } })

  const refs = async (po: Order) => {
    const [credits, returns, closings] = await Promise.all([
      db.supplierCreditNote.findMany({ where: { poId: po.id }, select: { id: true } }),
      db.purchaseReturn.findMany({ where: { poId: po.id }, select: { id: true } }),
      db.purchaseOrderLineShortClosing.findMany({ where: { poLine: { poId: po.id } }, select: { id: true } }),
    ])
    return { credits: credits.map((c) => c.id), returns: returns.map((r) => r.id), closings: closings.map((c) => c.id) }
  }
  /** Stock in Transit on the sub-ledger for this order and everything raised on it. */
  const sit = async (po: Order) => {
    const { credits, returns } = await refs(po)
    const sum = await db.transitSubledgerMovement.aggregate({ where: { sourceRef: { in: [po.id, ...credits, ...returns] } }, _sum: { baseDelta: true } })
    return round(Number(sum._sum.baseDelta ?? 0))
  }
  const grirRows = (po: Order) => db.grirSubledgerMovement.findMany({ where: { poId: po.id }, orderBy: [{ createdAt: 'asc' }, { idempotencyKey: 'asc' }] })
  const grir = async (po: Order) => {
    const sum = await db.grirSubledgerMovement.aggregate({ where: { poId: po.id, sourceType: { in: [...GRIR_BALANCE_SOURCE_TYPES] } }, _sum: { baseDelta: true } })
    return round(Number(sum._sum.baseDelta ?? 0))
  }
  const variance = async (po: Order) => {
    const sum = await db.grirSubledgerMovement.aggregate({ where: { poId: po.id, sourceType: 'BILL_PRICE_VARIANCE' }, _sum: { baseDelta: true } })
    return round(Number(sum._sum.baseDelta ?? 0))
  }
  const cogs = async (po: Order) => {
    const sum = await db.cogsSubledgerMovement.aggregate({ where: { sourceType: 'PURCHASE_SHORT_WRITE_OFF', sourceRef: po.id }, _sum: { baseDelta: true } })
    return round(Number(sum._sum.baseDelta ?? 0))
  }
  /** The write-off and undo journals of the order: [account debited, account credited, amount]. */
  const journals = async (po: Order) => {
    const { closings } = await refs(po)
    const rows = await db.accountingSyncLog.findMany({ where: { referenceType: { in: ['PurchaseOrderShortWriteOff', 'PurchaseOrderShortWriteOffUndo'] }, referenceId: { in: closings } }, orderBy: { createdAt: 'asc' } })
    return rows.map((row) => {
      const lines = (row.payload as any).lines
      return { id: row.id, referenceType: row.referenceType, debit: lines[0].accountCode as string, credit: lines[1].accountCode as string, amount: lines[0].debit as number, narration: (row.payload as any).narration as string }
    })
  }
  const layerValue = async (po: Order) => {
    const rows = await db.costLayer.findMany({ where: { productId: { in: po.lines.map((l) => l.productId) } } })
    return round(rows.reduce((sum, l) => sum + Number(l.remainingQty) * Number(l.unitCostBase), 0))
  }
  const lineFacts = async (po: Order, lineId = po.lineId) => {
    const row = await db.purchaseOrderLine.findUniqueOrThrow({ where: { id: lineId } })
    return { received: Number(row.qtyReceived), returned: Number(row.qtyReturned), closed: Number(row.qtyClosedShort), closedBilled: Number(row.qtyClosedBilled) }
  }
  /** Act as a signed-in user of this role until the next call. */
  const actAs = (role: string) => { session = { user: { ...session.user, role } } }
  const status = async (po: Order) => (await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status

  /** Removes everything the run made and puts the settings back. */
  const cleanup = async () => {
    const products = (await db.product.findMany({ where: { sku: { startsWith: run } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: products } }
    const allPos = (await db.purchaseOrder.findMany({ where: { supplierId: { in: supplierIds } }, select: { id: true } })).map((p) => p.id)
    const byPo = { poId: { in: allPos } }
    const ids = async (rows: Promise<Array<{ id: string }>>) => (await rows).map((r) => r.id)
    const entityIds = [
      ...allPos, ...products,
      ...await ids(db.stockMovement.findMany({ where: byProduct, select: { id: true } })),
      ...await ids(db.purchaseReturn.findMany({ where: byPo, select: { id: true } })),
      ...await ids(db.purchaseInvoice.findMany({ where: byPo, select: { id: true } })),
      ...await ids(db.supplierCreditNote.findMany({ where: byPo, select: { id: true } })),
      ...await ids(db.purchaseOrderLineShortClosing.findMany({ where: { poLine: byPo }, select: { id: true } })),
    ]
    await db.activityLog.deleteMany({ where: { entityId: { in: entityIds } } })
    const logs = await db.accountingSyncLog.findMany({ where: { referenceId: { in: entityIds } }, select: { id: true } })
    for (const log of logs) await db.integrationOutbox.deleteMany({ where: { idempotencyKey: { contains: log.id } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: entityIds } } })
    await db.accountingDocumentDeletion.deleteMany({ where: { documentId: { in: entityIds } } })
    await db.grirSubledgerMovement.deleteMany({ where: byPo })
    await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: { in: entityIds } } })
    await db.cogsSubledgerMovement.deleteMany({ where: { sourceRef: { in: entityIds } } })
    await db.purchaseFxVarianceShadow.deleteMany({ where: byPo })
    await db.cogsEntry.deleteMany({ where: { costLayer: byProduct } })
    await db.costLayerRevaluation.deleteMany({ where: { costLayer: byProduct } })
    await db.costLayer.deleteMany({ where: byProduct })
    await db.stockMovement.deleteMany({ where: byProduct })
    await db.purchaseOrderLineShortClosingBill.deleteMany({ where: { closing: { poLine: byPo } } })
    await db.purchaseOrderLineShortClosing.deleteMany({ where: { poLine: byPo } })
    await db.purchaseReturnReplacementValue.deleteMany({ where: { poLine: byPo } })
    await db.purchaseReturnLine.deleteMany({ where: { return: byPo } })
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
    await db.taxRate.deleteMany({ where: { id: { in: taxRateIds } } })
    await db.adjustmentReason.deleteMany({ where: { id: { in: reasonIds } } })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { id: { in: products } } })
    await db.warehouse.deleteMany({ where: { code: { startsWith: run } } })
    await db.fxRate.deleteMany({ where: { toCurrency: { in: currencies } } })
    await db.currency.deleteMany({ where: { code: { in: currencies } } })
    await db.setting.deleteMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
    for (const row of previousSettings) await db.setting.create({ data: { key: row.key, value: row.value } })
    await fx.restore()
  }

  return {
    db, run, orders, service, fxSettings, userId: device.user.id, warehouseId: gic.id, reason, mkReason, setSetting, mkCurrency, mkOrder,
    tryReceive, receive, tryBill, bill, giveBack, freight, closeInput, close, undo, post, drafts, sit, grir, grirRows, variance, cogs, journals,
    layerValue, lineFacts, status, actAs, cleanup, mobile: fx,
  }
}
export type ShortClosingFixtures = Awaited<ReturnType<typeof shortClosingFixtures>>
export type ShortOrder = Awaited<ReturnType<ShortClosingFixtures['mkOrder']>>
