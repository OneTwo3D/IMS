import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { NextRequest, NextResponse } from 'next/server'

// Owner ruling: supplier purchase prices and manufacturing cost lines are hidden from WAREHOUSE and READONLY, on the SERVER. The gate is the
// existing inventory.prices permission (ADMIN, MANAGER, FINANCE). Doubles only: no database, no network.

const SENTINEL = 7654.321
let role = 'WAREHOUSE'
const selects: Record<string, unknown[]> = {}

function delegate(name: string, overrides: Record<string, (args?: unknown) => unknown> = {}) {
  return new Proxy({}, {
    get: (_t, method: string) => (args?: unknown) => {
      ;(selects[`${name}.${method}`] ??= []).push(args)
      if (overrides[method]) return overrides[method]!(args)
      if (method === 'count') return 0
      if (method === 'findFirst' || method === 'findUnique') return null
      return []
    },
  })
}
const fixtures: Record<string, Record<string, (args?: unknown) => unknown>> = {}
const dbDouble: unknown = new Proxy({}, { get: (_t, name: string) => {
  if (name === '$transaction') return async (fn: (tx: unknown) => unknown) => fn(dbDouble)
  return delegate(name, fixtures[name] ?? {})
} })

mock.module('@/lib/db', { namedExports: { db: dbDouble } })
const session = () => ({ user: { id: 'u1', role } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requireInternalUser: async () => session(),
    requirePermission: async (p: string) => {
      const { hasPermission } = await import('../lib/permissions.ts')
      if (!hasPermission(role, p as never)) throw new Error(`Forbidden: missing permission ${p}`)
      return session()
    },
    getSession: async () => session(),
    requireApiAuth: async () => session(),
    requireAuth: async () => session(),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined, unstable_cache: (fn: unknown) => fn } })

const NO_COST_ROLES = ['WAREHOUSE', 'READONLY']
const COST_ROLES = ['ADMIN', 'MANAGER', 'FINANCE']

test('the gate is inventory.prices: held by ADMIN, MANAGER, FINANCE, not by WAREHOUSE or READONLY', async () => {
  const { hasPermission } = await import('../lib/permissions.ts')
  for (const r of NO_COST_ROLES) assert.equal(hasPermission(r, 'inventory.prices'), false, r)
  for (const r of COST_ROLES) assert.equal(hasPermission(r, 'inventory.prices'), true, r)
  // Warehouse must still be able to receive goods.
  assert.equal(hasPermission('WAREHOUSE', 'purchasing'), true)
  assert.equal(hasPermission('WAREHOUSE', 'purchasing.receive'), true)
})

// ---- product page: supplier prices ----

function supplierProductRow() {
  return {
    supplierId: 's1', supplierSku: 'SUP-1', currency: 'EUR', lastUnitCost: String(SENTINEL), updatedAt: new Date('2026-01-01'),
    supplier: { id: 's1', name: 'Acme' },
  }
}

test('getProductSuppliers: no price, FX rate or base equivalent for WAREHOUSE / READONLY; names and SKUs kept; value roles unchanged', async () => {
  fixtures.supplierProduct = { findMany: () => [supplierProductRow()] }
  fixtures.currency = { findMany: () => [{ code: 'EUR', symbol: '€' }, { code: 'GBP', symbol: '£' }] }
  const { getProductSuppliers } = await import('../app/actions/products.ts')
  for (const r of NO_COST_ROLES) {
    role = r
    const rows = await getProductSuppliers('p1')
    assert.equal(rows.length, 1, r)
    assert.equal(rows[0]!.supplierName, 'Acme', r)
    assert.equal(rows[0]!.supplierSku, 'SUP-1', r)
    assert.equal(rows[0]!.lastUnitCost, null, r)
    assert.equal(rows[0]!.baseEquivalent, null, r)
    assert.equal(rows[0]!.fxRate, null, r)
    assert.ok(!JSON.stringify(rows).includes('7654'), r)
  }
  for (const r of COST_ROLES) {
    role = r
    const rows = await getProductSuppliers('p1')
    assert.equal(rows[0]!.lastUnitCost, SENTINEL.toFixed(2), r)
  }
})

// ---- purchase orders ----

function poRow() {
  return {
    id: 'po1', archived: false, reference: 'PO-1', type: 'GOODS', status: 'PO_SENT', supplierId: 's1', currency: 'EUR', fxRateToBase: '0.85',
    subtotalForeign: String(SENTINEL), subtotalBase: String(SENTINEL), taxRateName: 'VAT', taxRatePercent: '0.2', pricesIncludeVat: false,
    taxForeign: String(SENTINEL), taxBase: String(SENTINEL), totalForeign: String(SENTINEL), totalBase: String(SENTINEL),
    directFreightForeign: '12', directFreightBase: '10', discountStr: '5%', discountAmount: '3', landedCostMethod: 'BY_VALUE',
    destinationWarehouseId: 'w1', trackingNumber: null, shippingProvider: null, supplierRef: null, expectedDelivery: null, notes: null, internalNotes: null,
    skipPreferredSupplierUpdate: false, createdById: null, approvedById: null, approvedAt: null, approvedTotalBase: null, approvedSupplierId: null,
    approvedCurrency: null, createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01'),
    supplier: { id: 's1', name: 'Acme', prepaid: false }, destinationWarehouse: { id: 'w1', name: 'Main' },
    lines: [{ id: 'l1', qtyReceived: '0', qtyReturned: '0' }], _count: { invoices: 0, returns: 0 },
  }
}

test('getPurchaseOrders: every money figure is withheld for WAREHOUSE / READONLY (costsHidden), kept for value roles', async () => {
  fixtures.purchaseOrder = { findMany: () => [poRow()], count: () => 1 }
  const { getPurchaseOrders } = await import('../app/actions/purchase-orders.ts')
  for (const r of NO_COST_ROLES) {
    role = r
    const res = await getPurchaseOrders({})
    const row = res.rows[0]!
    assert.equal(row.costsHidden, true, r)
    assert.equal(row.reference, 'PO-1', r)
    for (const k of ['subtotalForeign', 'subtotalBase', 'taxForeign', 'taxBase', 'totalForeign', 'totalBase', 'directFreightForeign', 'directFreightBase', 'orderDiscountForeign'] as const) {
      assert.equal(row[k], 0, `${r} ${k}`)
    }
    assert.ok(!JSON.stringify(res).includes('7654'), r)
  }
  for (const r of COST_ROLES) {
    role = r
    const row = (await getPurchaseOrders({})).rows[0]!
    assert.equal(row.costsHidden, false, r)
    assert.equal(row.totalForeign, SENTINEL, r)
  }
})

test('getSupplierLastPrices and getGoodsPosForLinking: no price without inventory.prices; SKU mapping kept', async () => {
  fixtures.supplierProduct = { findMany: (args) => {
    const select = (args as { select: Record<string, boolean> }).select
    return [{ productId: 'p1', currency: 'EUR', supplierSku: 'SUP-1', ...(select.lastUnitCost ? { lastUnitCost: String(SENTINEL) } : {}) }]
  } }
  fixtures.purchaseOrder = { findMany: () => [{ id: 'po1', reference: 'PO-1', currency: 'EUR', totalForeign: String(SENTINEL), supplier: { name: 'Acme' } }] }
  const { getSupplierLastPrices, getGoodsPosForLinking } = await import('../app/actions/purchase-orders.ts')
  for (const r of NO_COST_ROLES) {
    role = r
    delete selects['supplierProduct.findMany']
    const prices = await getSupplierLastPrices('s1')
    assert.equal(prices.p1!.lastUnitCost, 0, r)
    assert.equal(prices.p1!.supplierSku, 'SUP-1', r)
    assert.equal((selects['supplierProduct.findMany']![0] as { select: Record<string, boolean> }).select.lastUnitCost, undefined, `${r}: price column not read`)
    assert.equal((await getGoodsPosForLinking())[0]!.totalForeign, 0, r)
  }
  for (const r of COST_ROLES) {
    role = r
    assert.equal((await getSupplierLastPrices('s1')).p1!.lastUnitCost, SENTINEL, r)
    assert.equal((await getGoodsPosForLinking())[0]!.totalForeign, SENTINEL, r)
  }
})

test('withholdPoDetailCosts: lines, bills, credit notes, freight, landed cost all stripped; quantities, SKUs and receiving state kept', async () => {
  const { withholdPoDetailCosts } = await import('../lib/domain/purchasing/po-cost-visibility.ts')
  const { getPurchaseOrders } = await import('../app/actions/purchase-orders.ts')
  role = 'ADMIN'
  fixtures.purchaseOrder = { findMany: () => [poRow()], count: () => 1 }
  const header = (await getPurchaseOrders({})).rows[0]!
  const line = {
    id: 'l1', productId: 'p1', sku: 'SKU-1', productName: 'Widget', imageUrl: null, barcode: null, description: null, notes: null, qty: 10,
    unitCostForeign: SENTINEL, unitCostBase: SENTINEL, discountStr: '5%', discountAmount: SENTINEL, totalForeign: SENTINEL, totalBase: SENTINEL,
    qtyReceived: 4, qtyBilled: 0, purchaseUnitId: null, purchaseUnitName: null, purchaseUnitStockName: null, purchaseUnitQty: null, qtyReturned: 0,
    grossUnitCostBase: SENTINEL, qtyArrived: 4, qtyNotArrived: 6, qtyToReceive: 6, qtyRemaining: 4, qtyReopened: 0, qtyReplaced: 0, qtyKept: 4, qtyOrdinaryReceived: 4, qtyCreditableReturned: 0, qtyAwaitingReplacement: 0, qtyToAnnounce: 6, sortOrder: 0, expectedDelivery: null, effectiveDelivery: null,
    taxRateId: null, taxRatePercent: null, taxRateName: null,
  }
  const detail = {
    ...header, lines: [line], receipts: [], returns: [],
    invoices: [{ id: 'i1', totalForeign: SENTINEL }], supplierCreditNotes: [{ id: 'c1', amountForeign: SENTINEL }],
    freightCostLinesFingerprint: 'abc', freightCostLines: [{ id: 'f1', amountForeign: SENTINEL }],
    linkedFreightPos: [{ linkId: 'k', method: 'BY_VALUE', freightPo: { id: 'f', reference: 'F', supplierName: 'X', totalForeign: SENTINEL, totalBase: SENTINEL, costLines: [{ description: 'd', amountBase: SENTINEL, distributionMethod: 'BY_VALUE' }] } }],
    totalLandedCostBase: SENTINEL, landedCostFloors: [{ lineId: 'l1', sku: 'SKU-1', unflooredGrossUnitCostBase: SENTINEL, unabsorbedBase: SENTINEL, message: 'm' }],
    linkedPrimaryPos: [{ id: 'p', reference: 'P', supplierName: 'X', totalBase: SENTINEL }],
  } as unknown as Parameters<typeof withholdPoDetailCosts>[0]
  const out = withholdPoDetailCosts(detail)
  assert.ok(!JSON.stringify(out).includes('7654'))
  assert.equal(out.costsHidden, true)
  assert.equal(out.lines[0]!.qty, 10)
  assert.equal(out.lines[0]!.qtyReceived, 4)
  assert.equal(out.lines[0]!.qtyToReceive, 6)
  assert.equal(out.lines[0]!.sku, 'SKU-1')
  assert.equal(out.reference, 'PO-1')
})

// ---- PO PDF ----

test('PO PDF route: showCosts follows inventory.prices; the unpriced layout has no cost columns, rows or totals', async () => {
  const { handlePurchaseOrderPdfGet } = await import('../app/api/purchase-order/[id]/route.ts')
  const { hasPermission } = await import('../lib/permissions.ts')
  const seen: Array<boolean | undefined> = []
  for (const r of [...NO_COST_ROLES, ...COST_ROLES]) {
    await handlePurchaseOrderPdfGet({ id: 'po1' }, {
      authorize: async () => ({ user: { id: 'u', role: r } }) as never,
      hasPermission,
      buildPdf: async (_id, opts) => { seen.push(opts?.showCosts); return { buffer: Buffer.from('pdf'), reference: 'PO-1' } },
    })
  }
  assert.deepEqual(seen, [false, false, true, true, true])

  const { poDocumentColumns, poDocumentRows } = await import('../lib/domain/purchasing/po-document.ts')
  const line = { sku: 'SKU-1', name: 'Widget', barcode: null, mpn: null, supplierSku: null, qty: 3, purchaseUnitQty: null, purchaseUnitAbbreviation: null, stockUnitName: null, unitCost: SENTINEL, discountAmount: 0, total: SENTINEL * 3 }
  const flags = { showSupplierSku: false, showPurchaseUnits: false, showLineEta: false }
  const cols = poDocumentColumns('£', { ...flags, showCosts: false })
  assert.ok(!cols.some((c) => /cost|total/i.test(c.label)))
  const rows = poDocumentRows([line], { showSupplierSku: false, showCosts: false })
  assert.equal(rows[0]!.length, cols.length)
  assert.ok(!rows[0]!.join('|').includes('7654'))
  const pricedCols = poDocumentColumns('£', flags)
  assert.ok(pricedCols.some((c) => /Unit cost/.test(c.label)) && pricedCols.some((c) => /Total/.test(c.label)))
  assert.ok(poDocumentRows([line], { showSupplierSku: false })[0]!.join('|').includes('7654.32'))
})

test('PO PDF renderer: the unpriced copy draws no totals block (source wiring)', async () => {
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('../lib/purchase-order-pdf.ts', import.meta.url), 'utf8')
  assert.ok(src.includes('showCosts ? poTotalsRows(po.totals, money) : []'))
})

// ---- PO CSV export ----

test('PO CSV export: price and discount columns blank and not read for WAREHOUSE / READONLY; value roles keep them', async () => {
  fixtures.purchaseOrder = { findMany: () => [{
    reference: 'PO-1', currency: 'EUR', fxRateToBase: '0.85', taxRateName: null, taxRatePercent: null, supplierRef: null, expectedDelivery: null, notes: null,
    discountAmount: String(SENTINEL), createdAt: new Date('2026-01-01'), supplier: { name: 'Acme' }, destinationWarehouse: { code: 'WH' },
    lines: [{ qty: '2', unitCostForeign: String(SENTINEL), discountAmount: '1', discountStr: '5%', expectedDelivery: null, taxRate: null, product: { sku: 'SKU-1' } }],
  }] }
  const { GET } = await import('../app/api/export/purchase-orders/route.ts')
  for (const r of NO_COST_ROLES) {
    role = r
    const res = await GET(new NextRequest('http://localhost/api/export/purchase-orders'))
    const text = await res.text()
    assert.ok(!text.includes('7654'), r)
    assert.ok(text.includes('SKU-1'), r)
    const lastArgs = selects['purchaseOrder.findMany']!.at(-1) as { include: { lines: { select: Record<string, unknown> } } }
    assert.equal('unitCostForeign' in lastArgs.include.lines.select, false, `${r}: price column not read`)
  }
  for (const r of COST_ROLES) {
    role = r
    const text = await (await GET(new NextRequest('http://localhost/api/export/purchase-orders'))).text()
    assert.ok(text.includes('7654.321000') && text.includes('7654.3210'), r)
  }
})

// ---- manufacturing ----

function moFixture() {
  return {
    id: 'mo1', reference: 'MO-1', orderType: 'ASSEMBLY', status: 'DRAFT', qtyPlanned: '2', qtyProduced: '0', scheduledAt: null, startedAt: null,
    completedAt: null, createdAt: new Date('2026-01-01'), notes: null, currency: 'GBP', fxRateToBase: '1', componentSnapshot: null, usedDisassemblyFallback: false,
    outputProduct: { id: 'p1', sku: 'OUT', name: 'Output', barcode: null, mpn: null, imageUrl: null, parent: null, productComponents: [] },
    warehouse: { id: 'w1', name: 'Main', code: 'WH' }, manufacturer: null,
  }
}

test('getManufacturingOrder: cost lines not read and not returned for WAREHOUSE / READONLY; value roles unchanged', async () => {
  fixtures.productionOrder = { findUnique: (args) => {
    const select = (args as { select: Record<string, unknown> }).select
    return { ...moFixture(), ...(select.manufacturingCostLines ? { manufacturingCostLines: [{ id: 'c1', description: 'Labour', amountForeign: String(SENTINEL), amountBase: String(SENTINEL), accountCode: '500', sortOrder: 0 }] } : {}) }
  } }
  const { getManufacturingOrder } = await import('../app/actions/manufacturing.ts')
  for (const r of NO_COST_ROLES) {
    role = r
    const mo = await getManufacturingOrder('mo1')
    assert.equal(mo!.costsHidden, true, r)
    assert.deepEqual(mo!.manufacturingCostLines, [], r)
    assert.ok(!JSON.stringify(mo).includes('7654'), r)
    const sel = (selects['productionOrder.findUnique']!.at(-1) as { select: Record<string, unknown> }).select
    assert.equal('manufacturingCostLines' in sel, false, `${r}: cost lines not selected`)
  }
  for (const r of COST_ROLES) {
    role = r
    const mo = await getManufacturingOrder('mo1')
    assert.equal(mo!.costsHidden, false, r)
    assert.equal(mo!.manufacturingCostLines[0]!.amountForeign, SENTINEL, r)
  }
})

test('getManufacturingCostLines: refused for WAREHOUSE, no read; ADMIN reads', async () => {
  fixtures.manufacturingCostLine = { findMany: () => [{ id: 'c1', description: 'Labour', amountForeign: String(SENTINEL), amountBase: String(SENTINEL), accountCode: null, sortOrder: 0 }] }
  const { getManufacturingCostLines } = await import('../app/actions/manufacturing.ts')
  role = 'WAREHOUSE'
  delete selects['manufacturingCostLine.findMany']
  await assert.rejects(() => getManufacturingCostLines('mo1'), /inventory\.prices/)
  assert.equal(selects['manufacturingCostLine.findMany'], undefined)
  role = 'ADMIN'
  assert.equal((await getManufacturingCostLines('mo1'))[0]!.amountForeign, SENTINEL)
})

test('MO PDF route: no cost-lines section and no cost read for WAREHOUSE; priced for MANAGER', async () => {
  fixtures.productionOrder = { findUnique: (args) => {
    const select = (args as { select: Record<string, unknown> }).select
    return {
      reference: 'MO-1', orderType: 'ASSEMBLY', qtyPlanned: '2', scheduledAt: null, notes: null, createdAt: new Date('2026-01-01'), currency: 'GBP',
      outputProduct: { sku: 'OUT', name: 'Output', barcode: null, mpn: null, productComponents: [] },
      warehouse: { name: 'Main', code: 'WH' }, manufacturer: null,
      ...(select.manufacturingCostLines ? { manufacturingCostLines: [{ description: 'Labour', amountForeign: String(SENTINEL), accountCode: '500', sortOrder: 0 }] } : {}),
    }
  } }
  const drawn: string[][][] = []
  mock.module('@/lib/pdf', { namedExports: {
    getBranding: async () => ({}), createPdfDocument: () => ({ doc: { font() { return this }, fontSize() { return this }, fillColor() { return this }, text() { return this }, y: 0 } }),
    drawHeader: async () => undefined, drawTable: (_d: unknown, _c: unknown, rows: string[][]) => { drawn.push(rows) }, drawFooter: () => undefined,
    pdfToBuffer: async () => Buffer.from('pdf'),
  } })
  const { GET } = await import('../app/api/manufacturing-order/[id]/route.ts')
  const call = () => GET(new NextRequest('http://localhost/api/manufacturing-order/mo1'), { params: Promise.resolve({ id: 'mo1' }) })
  role = 'WAREHOUSE'
  drawn.length = 0
  const res = await call()
  assert.equal(res instanceof NextResponse ? res.status : 0, 200)
  assert.ok(!JSON.stringify(drawn).includes('7654'))
  const sel = (selects['productionOrder.findUnique']!.at(-1) as { select: Record<string, unknown> }).select
  assert.equal('manufacturingCostLines' in sel, false)
  role = 'MANAGER'
  drawn.length = 0
  await call()
  assert.ok(JSON.stringify(drawn).includes('7654.32'))
})

test('getPurchaseOrder returns the withheld detail unless inventory.prices is held (source wiring; the read model is covered above)', async () => {
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('../app/actions/purchase-orders.ts', import.meta.url), 'utf8')
  assert.ok(src.includes("const canSeeCosts = hasPermission(session.user.role, 'inventory.prices')"))
  assert.ok(src.includes('return canSeeCosts ? detail : withholdPoDetailCosts(detail)'))
  // The unfiltered freight read is private: only the gated export may serve it to a caller.
  assert.ok(!/export async function loadLinkedFreightPos/.test(src))
})
