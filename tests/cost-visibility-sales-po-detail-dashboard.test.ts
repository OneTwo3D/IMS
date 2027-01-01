import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

// Follow-up to cost-visibility-warehouse-readonly.test.ts: sales-order COGS/margin, the full getPurchaseOrder read model (with a structural
// walk), getLinkedFreightPos, the dashboard PO values, and the page/receive wiring. Doubles only.

const SENTINEL = 7654.321
let role = 'WAREHOUSE'

function delegate(name: string, overrides: Record<string, (args?: unknown) => unknown> = {}) {
  return new Proxy({}, {
    get: (_t, method: string) => (args?: unknown) => {
      if (overrides[method]) return overrides[method]!(args)
      if (method === 'count') return 0
      if (method === 'findFirst' || method === 'findUnique') return null
      if (method === 'aggregate') return { _sum: {} }
      return []
    },
  })
}
const fixtures: Record<string, Record<string, (args?: unknown) => unknown>> = {}
const dbDouble: unknown = new Proxy({}, { get: (_t, name: string) => {
  if (name === '$transaction') return async (fn: (tx: unknown) => unknown) => fn(dbDouble)
  if (name === '$queryRaw') return async () => []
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
    getSession: async () => session(), requireApiAuth: async () => session(), requireAuth: async () => session(),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined, unstable_cache: (fn: unknown) => fn } })

const NO_COST_ROLES = ['WAREHOUSE', 'READONLY']
const COST_ROLES = ['ADMIN', 'MANAGER', 'FINANCE']

// ---- LOW-3: the permission matrix invariant ----

test('permission matrix: every role that can create/bill purchase orders, or is allowed to write cost lines, holds inventory.prices', async () => {
  const { ROLES, hasPermission } = await import('../lib/permissions.ts')
  for (const r of ROLES) {
    for (const p of ['purchasing.create', 'purchasing.invoice', 'purchasing.approve'] as const) {
      if (hasPermission(r, p)) assert.ok(hasPermission(r, 'inventory.prices'), `${r} holds ${p} but not inventory.prices: it would see prices it can write`)
    }
  }
  // Cost-line writes need manufacturing AND inventory.prices; the two cost-hidden roles hold neither write permission.
  for (const r of NO_COST_ROLES) for (const p of ['purchasing.create', 'purchasing.invoice', 'purchasing.approve'] as const) assert.equal(hasPermission(r, p), false, `${r} ${p}`)
})

// ---- HIGH-1: sales-order COGS and margin ----

function soRow() {
  return {
    id: 'so1', archived: false, isQuote: false, quoteValidUntil: null, quoteSentAt: null, externalOrderNumber: null, shoppingLinks: [], orderNumber: 'SO-1',
    status: 'PROCESSING', refundStatus: 'NONE', invoicingState: 'NONE', withdrawalHoldAt: null, withdrawalHoldGeneration: 0, currency: 'GBP', fxRateToBase: '1',
    customerName: 'C', customerEmail: null, subtotalForeign: '100', storeCreditForeign: '0', shippingService: null, shippingForeign: '0', taxRateName: null,
    taxRatePercent: null, taxForeign: '0', pricesIncludeVat: false, totalForeign: '100', totalBase: '100', shipFromWarehouseId: null, shipFromWarehouse: null,
    expectedDelivery: null, salesRep: null, trackingNumber: null, shippedAt: null, discountStr: null, discountAmount: '0', invoiceNumber: null, invoicedAt: null,
    accountingInvoiceId: null, paidAt: null, paymentRemovedForeign: null, notes: null, internalNotes: null, shippingAddress: null, paymentMethodTitle: null,
    externalCreatedAt: null, createdAt: new Date('2026-01-01'), _count: { lines: 1 }, lines: [{ cogsBase: String(SENTINEL) }], wmsOrderStatus: null, wmsOrderPush: null, shipments: [],
  }
}

test('getSalesOrders: COGS and margin withheld (null, costsHidden) for WAREHOUSE / READONLY; present for value roles', async () => {
  fixtures.salesOrder = { findMany: () => [soRow()], count: () => 1 }
  const { getSalesOrders } = await import('../app/actions/sales.ts')
  for (const r of NO_COST_ROLES) {
    role = r
    const row = (await getSalesOrders({})).rows[0]!
    assert.equal(row.costsHidden, true, r)
    assert.equal(row.cogsBase, null, r)
    assert.equal(row.profitMarginPercent, null, r)
    assert.equal(row.totalBase, 100, `${r}: revenue is not a cost figure`)
  }
  for (const r of COST_ROLES) {
    role = r
    const row = (await getSalesOrders({})).rows[0]!
    assert.equal(row.costsHidden, false, r)
    assert.equal(row.cogsBase, SENTINEL, r)
    assert.ok(row.profitMarginPercent != null, r)
  }
})

test('getSalesOrders: margin is on goods excluding VAT, and none while the order is partly shipped', async () => {
  const row = () => ({
    ...soRow(), totalBase: '130', taxBase: '20', shippingBase: '10', storeCreditAssessment: null, status: 'SHIPPED', shipments: [{ status: 'SHIPPED' }],
    lines: [{ cogsBase: '40', totalBase: '100', productId: 'p1', sku: 'SKU-1', externalLineItemId: null, wclcFeeKind: null, giftCard: false }],
  })
  let shippedQty = 2
  fixtures.salesOrder = { findMany: () => [row()], count: () => 1 }
  fixtures.shipmentLine = { findMany: () => [{ lineId: 'sl1', productId: 'p1', qty: String(shippedQty) }] }
  fixtures.salesOrderLine = { findMany: () => [{ id: 'sl1', productId: 'p1', qty: '2', fulfillmentRequirements: null, product: { type: 'SIMPLE' } }] }
  fixtures.product = { findMany: () => [{ id: 'p1', type: 'SIMPLE', sku: 'SKU-1', oversellAllowed: true, productComponents: [], components: [] }] }
  fixtures.salesOrderRefundLine = { findMany: () => [] }
  const { getSalesOrders } = await import('../app/actions/sales.ts')
  role = 'ADMIN'
  assert.equal((await getSalesOrders({})).rows[0]!.profitMarginPercent, 60)
  shippedQty = 1
  assert.equal((await getSalesOrders({})).rows[0]!.profitMarginPercent, null)
  for (const name of ['shipmentLine', 'salesOrderLine', 'product', 'salesOrderRefundLine']) delete fixtures[name]
})

test('getAllocatableWarehouseIds: the filter the allocator uses, with the shop rule for a shop order', async () => {
  const asked: unknown[] = []
  fixtures.warehouse = { findMany: (args) => { asked.push((args as { where: unknown }).where); return [{ id: 'w1' }] } }
  let links: Array<{ id: string }> = []
  fixtures.salesOrder = { findUnique: () => ({ shoppingLinks: links }) }
  const { getAllocatableWarehouseIds } = await import('../app/actions/allocation.ts')
  role = 'ADMIN'
  assert.deepEqual(await getAllocatableWarehouseIds(), ['w1'])
  links = [{ id: 'link' }]
  await getAllocatableWarehouseIds('so1')
  assert.deepEqual(asked, [{ active: true, availableForSale: true }, { active: true, availableForSale: true, syncToStore: true }])
})

function soDetailRow() {
  return {
    ...soRow(),
    customerId: null, updatedAt: new Date('2026-01-02'), discountTaxSplit: null, billingAddress: null, shippingAddress: null, iossNumber: null, deliveryTerm: null,
    wclcDutyComponent: null, wclcTaxComponent: null, wclcHandlingComponent: null,
    lines: [{
      id: 'sl1', productId: 'p1', sku: 'SKU-1', description: null, qty: '2', unitPriceForeign: '50', unitPriceBase: '50', discountStr: null, discountAmount: '0',
      taxForeign: '0', taxBase: '0', totalForeign: '100', totalBase: '100', cogsBase: String(SENTINEL), taxRateId: null, exchangeForRefundId: null, taxRate: null,
      wcCustomsUnitValue: null, product: { imageUrl: null, type: 'SIMPLE', oversellAllowed: true, parent: null },
    }],
    refunds: [], payments: [],
  }
}

test('getSalesOrder: order and line COGS/margin are null for WAREHOUSE / READONLY and real for value roles (behavioural, through the action)', async () => {
  fixtures.salesOrder = { findUnique: (args) => ((args as { select?: { lines?: unknown } }).select?.lines ? soDetailRow() : null) }
  const { getSalesOrder } = await import('../app/actions/sales.ts')
  for (const r of NO_COST_ROLES) {
    role = r
    const so = await getSalesOrder('so1')
    assert.ok(so, r)
    assert.equal(so!.costsHidden, true, r)
    assert.equal(so!.cogsBase, null, r)
    assert.equal(so!.profitMarginPercent, null, r)
    assert.equal(so!.lines[0]!.cogsBase, null, r)
    assert.equal(so!.lines[0]!.totalBase, 100, `${r}: revenue is not a cost figure`)
  }
  for (const r of COST_ROLES) {
    role = r
    const so = await getSalesOrder('so1')
    assert.equal(so!.costsHidden, false, r)
    assert.equal(so!.lines[0]!.cogsBase, SENTINEL, r)
  }
})

test('getSalesOrder: the detail UI keys its cost display on costsHidden', async () => {
  const fs = await import('node:fs')
  const ui = fs.readFileSync(new URL('../app/(dashboard)/sales/[id]/so-detail-client.tsx', import.meta.url), 'utf8')
  assert.ok(ui.includes('!so.costsHidden'))
  const list = fs.readFileSync(new URL('../app/(dashboard)/sales/so-list-client.tsx', import.meta.url), 'utf8')
  assert.ok(list.includes('costsHidden && isCostCol'))
})

// ---- MED-3: getPurchaseOrder, full fixture + structural walk ----

function fullPoFixture() {
  const money = String(SENTINEL)
  const productRef = { sku: 'SKU-1', name: 'Widget', imageUrl: null, parent: null, barcode: null, weight: null }
  return {
    id: 'po1', archived: false, reference: 'PO-1', type: 'GOODS', status: 'PO_SENT', supplierId: 's1', currency: 'EUR', fxRateToBase: '0.85',
    subtotalForeign: money, subtotalBase: money, taxRateName: 'VAT', taxRatePercent: '0.2', pricesIncludeVat: false, taxForeign: money, taxBase: money,
    totalForeign: money, totalBase: money, directFreightForeign: money, directFreightBase: money, discountStr: '5%', discountAmount: money, landedCostMethod: 'BY_VALUE',
    destinationWarehouseId: 'w1', trackingNumber: null, shippingProvider: null, supplierRef: null, expectedDelivery: null, notes: null, internalNotes: null,
    skipPreferredSupplierUpdate: false, createdById: null, approvedById: null, approvedAt: null, approvedTotalBase: null, approvedSupplierId: null, approvedCurrency: null,
    createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01'),
    supplier: { id: 's1', name: 'Acme', prepaid: false }, destinationWarehouse: { id: 'w1', name: 'Main' },
    lines: [{
      id: 'l1', productId: 'p1', description: null, notes: null, qty: '10', unitCostForeign: money, unitCostBase: money, discountStr: '5%', discountAmount: money,
      totalForeign: money, totalBase: money, purchaseUnitId: null, purchaseUnitQty: null, purchaseUnit: null, qtyReceived: '4', qtyReturned: '0', qtyReopened: '0', qtyReplaced: '0', qtyClosedShort: '0', qtyClosedBilled: '0', sortOrder: 0,
      expectedDelivery: null, taxRateId: null, taxRate: null, landedUnitCostBase: money, product: productRef,
    }],
    _count: { invoices: 1, returns: 0 },
    receipts: [{ id: 'r1', reference: 'R-1', receivedAt: new Date('2026-01-02'), notes: null, lines: [{ id: 'rl1', poLineId: 'l1', qtyReceived: '4', warehouseId: 'w1', poLine: { productId: 'p1', product: productRef } }] }],
    returns: [],
    invoices: [{
      id: 'i1', invoiceNumber: 'INV-1', invoiceDate: new Date('2026-01-03'), dueDate: null, subtotalForeign: money, subtotalBase: money, taxForeign: money, taxBase: money,
      totalForeign: money, totalBase: money, notes: null, supplierInvoiceUrl: null, accountingInvoiceId: null, paidAt: null, paymentAccountId: null, paymentAccountName: null,
      paymentReference: null, createdAt: new Date('2026-01-03'),
      lines: [{ id: 'il1', poLineId: 'l1', costLineId: null, description: null, qtyBilled: '4', unitCostForeign: money, totalForeign: money, totalBase: money, taxRateValue: '0.2', taxReverseCharge: false, poLine: { productId: 'p1', product: productRef, taxRate: null }, costLine: null }],
    }],
    supplierCreditNotes: [{ id: 'c1', creditNoteNumber: 'CN-1', reference: null, amountForeign: money, currency: 'EUR', reason: null, status: 'DRAFT', isReturnGenerated: false, shortClosingBills: [], accountingCreditNoteId: null, recordedAt: new Date('2026-01-04'), postedAt: null }],
    freightCostLines: [{ id: 'f1', description: 'Freight', amountForeign: money, amountBase: money, vatable: false, distributionMethod: 'BY_VALUE', kind: null }],
  }
}

// Numeric fields that are quantities, rates, counts or ordering, not money. Anything else numeric must be 0 for a cost-hidden caller.
const NON_MONEY_NUMERIC = new Set([
  'qty', 'qtyReceived', 'qtyBilled', 'qtyReturned', 'qtyToReceive', 'qtyArrived', 'qtyNotArrived', 'qtyRemaining', 'qtyReturned', 'qtyReopened', 'qtyReplaced', 'qtyKept', 'qtyOrdinaryReceived', 'qtyCreditableReturned', 'qtyAwaitingReplacement', 'qtyToAnnounce', 'purchaseUnitQty', 'sortOrder', 'lineCount', 'invoiceCount',
  'fxRateToBase', 'taxRatePercent', 'invoice_count',
])

function walkNumbers(value: unknown, path: string, out: string[]): void {
  if (typeof value === 'number') {
    const key = path.split('.').pop()!.replace(/\[\d+\]$/, '')
    if (!NON_MONEY_NUMERIC.has(key) && value !== 0) out.push(`${path}=${value}`)
  } else if (typeof value === 'string') {
    if (value.includes('7654')) out.push(`${path}="${value}"`)
  } else if (Array.isArray(value)) value.forEach((v, i) => walkNumbers(v, `${path}[${i}]`, out))
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) walkNumbers(v, path ? `${path}.${k}` : k, out)
}

test('getPurchaseOrder: through the action, with a full fixture, no money survives for WAREHOUSE / READONLY (structural walk); value roles keep it', async () => {
  fixtures.purchaseOrder = { findUnique: () => fullPoFixture() }
  fixtures.landedCostLink = { findMany: () => [] }
  const { getPurchaseOrder } = await import('../app/actions/purchase-orders.ts')
  for (const r of NO_COST_ROLES) {
    role = r
    const po = await getPurchaseOrder('po1')
    assert.ok(po, r)
    const leaks: string[] = []
    walkNumbers(po, '', leaks)
    assert.deepEqual(leaks, [], `${r} leaks: ${leaks.join(', ')}`)
    assert.equal(po!.costsHidden, true, r)
    // Receiving still works: quantities, SKUs and lines are intact.
    assert.equal(po!.lines[0]!.qty, 10, r)
    assert.equal(po!.lines[0]!.qtyReceived, 4, r)
    assert.equal(po!.lines[0]!.qtyToReceive, 6, r)
    assert.equal(po!.lines[0]!.sku, 'SKU-1', r)
    assert.equal(po!.receipts[0]!.lines[0]!.qtyReceived, 4, r)
    assert.deepEqual(po!.invoices, [], r)
    assert.deepEqual(po!.supplierCreditNotes, [], r)
    assert.deepEqual(po!.freightCostLines, [], r)
  }
  for (const r of COST_ROLES) {
    role = r
    const po = await getPurchaseOrder('po1')
    assert.equal(po!.costsHidden, false, r)
    assert.equal(po!.lines[0]!.unitCostForeign, SENTINEL, r)
    assert.equal(po!.invoices.length, 1, r)
    assert.equal(po!.freightCostLines.length, 1, r)
  }
})

test('getLinkedFreightPos: freight amounts and cost lines withheld without inventory.prices', async () => {
  fixtures.landedCostLink = { findMany: () => [{
    id: 'k1', method: 'BY_VALUE',
    freightPO: { id: 'f1', reference: 'F-1', status: 'RECEIVED', currency: 'GBP', fxRateToBase: '1', totalForeign: String(SENTINEL), totalBase: String(SENTINEL), supplier: { name: 'Hauler' },
      freightCostLines: [{ id: 'c1', description: 'Freight', amountForeign: String(SENTINEL), amountBase: String(SENTINEL), distributionMethod: 'BY_VALUE', vatable: false }] },
  }] }
  const { getLinkedFreightPos } = await import('../app/actions/purchase-orders.ts')
  for (const r of NO_COST_ROLES) {
    role = r
    const links = await getLinkedFreightPos('po1')
    assert.equal(links[0]!.freightPo.reference, 'F-1', r)
    assert.equal(links[0]!.freightPo.totalBase, 0, r)
    assert.equal(links[0]!.freightPo.totalForeign, 0, r)
    assert.deepEqual(links[0]!.freightPo.costLines, [], r)
  }
  for (const r of COST_ROLES) {
    role = r
    const links = await getLinkedFreightPos('po1')
    assert.equal(links[0]!.freightPo.totalBase, SENTINEL, r)
    assert.equal(links[0]!.freightPo.costLines.length, 1, r)
  }
})

// ---- dashboard ----

test('getDashboardData: openPOValue and incoming-PO totals are 0 for WAREHOUSE / READONLY, real for value roles', async () => {
  fixtures.salesOrder = { findMany: () => [], count: () => 0 }
  fixtures.product = { findMany: () => [] }
  fixtures.purchaseOrder = { findMany: (args) => (
    (args as { take?: number }).take === 5
      ? [{ id: 'po1', reference: 'PO-1', status: 'PO_SENT', totalBase: String(SENTINEL), expectedDelivery: null, createdAt: new Date('2026-01-01'), supplier: { name: 'Acme' }, lines: [{ id: 'l1' }] }]
      : [{ subtotalBase: String(SENTINEL), lines: [{ qty: '1', qtyReceived: '0', unitCostBase: String(SENTINEL) }] }]
  ) }
  const { getDashboardData } = await import('../app/actions/dashboard.ts')
  for (const r of NO_COST_ROLES) {
    role = r
    const d = await getDashboardData()
    assert.equal(d.kpi.openPOValue, 0, r)
    assert.equal(d.incomingPOs[0]!.totalBase, 0, r)
    assert.equal(d.incomingPOs[0]!.reference, 'PO-1', r)
  }
  for (const r of COST_ROLES) {
    role = r
    const d = await getDashboardData()
    assert.ok(d.kpi.openPOValue > 0, r)
    assert.equal(d.incomingPOs[0]!.totalBase, SENTINEL, r)
  }
})

// ---- MED-4 / MED-1 / MED-2 / LOW-4 wiring ----

test('PO detail page: the WMS ASN read (needs sync) is only called for roles holding sync; the prepayment total is withheld server-side; buttons follow create/invoice', async () => {
  const fs = await import('node:fs')
  const page = fs.readFileSync(new URL('../app/(dashboard)/purchase-orders/[id]/page.tsx', import.meta.url), 'utf8')
  assert.ok(page.includes("session && hasPermission(session.user.role, 'sync') ? getWmsPurchaseOrderAsnState(id) : Promise.resolve(unsupportedWmsAsnState(null))"))
  assert.ok(page.includes("prepaymentTotal: ''"))
  assert.ok(page.includes("canCreate={!!session && hasPermission(session.user.role, 'purchasing.create')}"))
  assert.ok(page.includes("canInvoice={!!session && hasPermission(session.user.role, 'purchasing.invoice')}"))
  const { hasPermission } = await import('../lib/permissions.ts')
  // Why the guard is needed: neither role holds sync, and the action itself requires it.
  for (const r of NO_COST_ROLES) assert.equal(hasPermission(r, 'sync'), false, r)
  const asn = fs.readFileSync(new URL('../app/actions/wms-asn.ts', import.meta.url), 'utf8')
  assert.ok(/getWmsPurchaseOrderAsnState[\s\S]{0,300}requirePermission\('sync'\)/.test(asn))
  const { unsupportedWmsAsnState } = await import('../lib/connectors/wms/asn-types.ts')
  const dflt = unsupportedWmsAsnState(null)
  assert.equal(dflt.canManage, false)
  assert.equal(dflt.pluginEnabled, false)
  assert.deepEqual(dflt.existingAsns, [])
  const ui = fs.readFileSync(new URL('../app/(dashboard)/purchase-orders/[id]/po-detail-client.tsx', import.meta.url), 'utf8')
  assert.ok(ui.includes('canCreate && canEdit && !editing'))
  assert.ok(ui.includes('canInvoice && accountingAvailable && canBill'))
})

test('receivePurchaseOrder: the floored-landed-credit warning carries no figures for a caller without inventory.prices (source wiring)', async () => {
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('../app/actions/purchase-orders.ts', import.meta.url), 'utf8')
  assert.ok(src.includes("hasPermission(receiveSession.user.role, 'inventory.prices')"))
  assert.ok(src.includes('? floorMessage'))
  const sentence = /: a negative landed cost on this receipt was larger than the goods cost, so some lines were costed at zero\. Ask a purchasing user to review the order\./
  assert.ok(sentence.test(src))
  assert.ok(!/costed at zero[^`]*\$\{/.test(src.slice(src.indexOf('Ask a purchasing user') - 200, src.indexOf('Ask a purchasing user') + 50)))
})

// ---- follow-ups: attachments, linked landed-cost refs, dashboard gate, products export ----

test('PO supporting attachments: receiving paperwork is open to every purchasing viewer, priced categories (and OTHER, and anything unknown) need inventory.prices', async () => {
  const d = await import('../lib/domain/order-attachments/index.ts')
  const receiving = ['PACKING_LIST', 'DELIVERY_NOTE', 'CERTIFICATE']
  for (const r of NO_COST_ROLES) {
    assert.equal(d.canViewOrderAttachments(r, 'purchase'), true, `${r} may open the card`)
    assert.deepEqual([...d.visibleOrderAttachmentCategories(r, 'purchase') ?? []].sort(), [...receiving].sort(), `${r} sees receiving categories only`)
    for (const c of ['QUOTE', 'PROFORMA', 'OTHER', 'SOMETHING_NEW', undefined, null]) assert.equal(d.canAccessOrderAttachmentCategory(r, 'purchase', c), false, `${r} ${String(c)} hidden`)
    for (const c of receiving) assert.equal(d.canAccessOrderAttachmentCategory(r, 'purchase', c), true, `${r} ${c}`)
    // Sales attachments (delivery notes) are not priced supplier documents: unchanged, every category (always OTHER) is visible.
    assert.equal(d.canViewOrderAttachments(r, 'sales'), true, `${r} sales view`)
    assert.equal(d.canAccessOrderAttachmentCategory(r, 'sales', 'OTHER'), true)
    assert.equal(d.visibleOrderAttachmentCategories(r, 'sales'), null)
  }
  assert.equal(d.canEditOrderAttachments('WAREHOUSE', 'purchase'), true, 'Warehouse uploads receiving paperwork')
  assert.equal(d.canEditOrderAttachments('READONLY', 'purchase'), false)
  for (const r of COST_ROLES) {
    assert.equal(d.canViewOrderAttachments(r, 'purchase'), true, `${r} view`)
    assert.equal(d.visibleOrderAttachmentCategories(r, 'purchase'), null, `${r} sees everything`)
    for (const c of ['QUOTE', 'PROFORMA', 'OTHER', ...receiving]) assert.equal(d.canAccessOrderAttachmentCategory(r, 'purchase', c), true, `${r} ${c}`)
  }
  assert.deepEqual([...d.uploadableOrderAttachmentCategories('WAREHOUSE', 'purchase')].sort(), [...receiving].sort())
  assert.equal(d.uploadableOrderAttachmentCategories('ADMIN', 'purchase').length, 6)
  const fs = await import('node:fs')
  const page = fs.readFileSync(new URL('../app/(dashboard)/purchase-orders/[id]/page.tsx', import.meta.url), 'utf8')
  assert.ok(page.includes("{canViewAttachments && ("), 'the card is not rendered at all without the view permission')
  assert.ok(page.includes('visibleOrderAttachmentCategories'), 'the page lists only the categories the role may see')
})

test('PO detail: the Linked Landed Cost POs panel shows references without amounts when costs are hidden', async () => {
  const fs = await import('node:fs')
  const ui = fs.readFileSync(new URL('../app/(dashboard)/purchase-orders/[id]/po-detail-client.tsx', import.meta.url), 'utf8')
  assert.ok(!ui.includes('{showCosts && po.linkedFreightPos.length > 0 && ('), 'the panel is no longer hidden entirely')
  assert.ok(ui.includes('{po.linkedFreightPos.length > 0 && ('))
  assert.ok(ui.includes('{showCosts && <span className="ml-auto text-xs text-muted-foreground font-normal">'))
  assert.ok(ui.includes('{showCosts && <span className="font-mono font-medium">{baseMoney(fl.freightPo.totalBase)}</span>}'))
  assert.ok(ui.includes('{showCosts && fl.freightPo.costLines.map('))
})

test('dashboard cost figures use the same permission as every other cost surface (inventory.prices)', async () => {
  const { canViewDashboardCostFigures } = await import('../lib/security/dashboard-cost-redaction.ts')
  const { ROLES, hasPermission } = await import('../lib/permissions.ts')
  for (const r of ROLES) assert.equal(canViewDashboardCostFigures(r), hasPermission(r, 'inventory.prices'), r)
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('../lib/security/dashboard-cost-redaction.ts', import.meta.url), 'utf8')
  assert.ok(!src.includes('sales-analytics-access'), 'no second permission source')
})

test('GET /api/export/products: the cost-layer read is skipped without inventory.prices, and inventoryValue is blank', async () => {
  const includes: Array<Record<string, unknown>> = []
  fixtures.product = {
    findMany: (args) => {
      const a = args as { include: Record<string, unknown>; where?: { id?: { gt: string } } }
      includes.push(a.include)
      if (a.where?.id?.gt) return []
      return [{
        id: 'p1', sku: 'A', name: 'A', description: null, type: 'SIMPLE', parentId: null, barcode: null, mpn: null, countryOfOrigin: null, preferredSupplierLocked: false,
        weight: null, widthCm: null, heightCm: null, depthCm: null, salesPriceBase: null, salePriceBase: null, salesPriceTaxInclusive: false, stockUnit: 'pcs',
        oversellAllowed: true, imageUrl: null, active: true, lifecycleStatus: 'ACTIVE', category: null, parent: null, preferredSupplier: null,
        stockLevels: [{ quantity: '3' }], productComponents: [],
        ...(a.include.costLayers ? { costLayers: [{ remainingQty: '2', unitCostBase: String(SENTINEL) }] } : {}),
      }]
    },
  }
  fixtures.customFieldDefinition = { findMany: () => [] }
  const { GET } = await import('../app/api/export/products/route.ts')
  for (const r of NO_COST_ROLES) {
    role = r
    includes.length = 0
    const text = await (await GET(new Request('http://localhost/api/export/products'))).text()
    assert.ok(includes.length > 0, r)
    for (const inc of includes) assert.equal('costLayers' in inc, false, `${r}: cost layers not read`)
    assert.ok(!text.includes('7654'), `${r}: no cost figure in the file`)
  }
  for (const r of COST_ROLES) {
    role = r
    includes.length = 0
    const text = await (await GET(new Request('http://localhost/api/export/products'))).text()
    assert.ok(includes.some((inc) => 'costLayers' in inc), r)
    assert.ok(text.includes('15308.64'), `${r}: inventory value present`)
  }
})

test('ASN controls on the PO page are Sync-role only (documented): the read needs sync while creating needs purchasing.receive', async () => {
  const fs = await import('node:fs')
  const asn = fs.readFileSync(new URL('../app/actions/wms-asn.ts', import.meta.url), 'utf8')
  assert.ok(asn.includes('Sync-role only'), 'the sync-only read is a recorded decision, not an oversight')
})

test('getWmsPurchaseOrderAsnState refuses a caller without `sync` (behavioural: the permission check runs, not just a comment saying so)', async () => {
  const asn = await import('../app/actions/wms-asn.ts')
  for (const r of NO_COST_ROLES) {
    role = r
    await assert.rejects(() => asn.getWmsPurchaseOrderAsnState('po-1'), /Forbidden: missing permission sync/, r)
  }
})
