import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { Prisma } from '@/app/generated/prisma/client'
import type { SalesFulfillmentAnalyticsClient } from '@/lib/domain/sales/sales-fulfillment-analytics'

/**
 * WHICH figures unattributed refund money could belong to: every goods product of the order, not only those the refund's lines name, and under a
 * product filter only an order that holds a product in scope. Order O1 holds product A (100) and B (50); its refund names A alone for 40 and totals 60.
 * Order O2 holds product C alone and has a refund of 30 with no lines.
 */

const D = (value: string | number) => new Prisma.Decimal(value)
const NOW = new Date()
const AT = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate(), 12)
const DAY = AT.toISOString().slice(0, 10)
const product = (id: string) => ({ id, sku: id.toUpperCase(), name: id, type: 'SIMPLE', stockUnit: 'pcs', category: null, supplierProducts: [], lifecycleStatus: 'ACTIVE', stockLevels: [], salesPriceBase: null, salePriceBase: null, barcode: null, mpn: null, weight: null })
const line = (id: string, productId: string, total: number) => ({
  id, productId, sku: productId.toUpperCase(), description: productId, externalLineItemId: 1, wclcFeeKind: null, giftCard: null,
  qty: D(1), totalForeign: D(total), totalBase: D(total), taxForeign: D(0), taxBase: D(0), discountAmount: D(0), cogsBase: D(10), taxRate: { rate: D('0') },
  fulfillmentRequirements: null, product: product(productId),
})
type Refund = { id: string; orderId: string; totalsBasis: string; totalBase: Prisma.Decimal; totalForeign: Prisma.Decimal; refundedAt: Date; lines: Array<Record<string, unknown>> }
function order(id: string, lines: ReturnType<typeof line>[], refunds: Refund[]) {
  const total = lines.reduce((sum, l) => sum.add(l.totalBase), D(0))
  return {
    id, orderNumber: id, externalOrderNumber: null, status: 'COMPLETED', currency: 'GBP', customerId: null, customerName: id, customerEmail: null, salesRep: null,
    createdAt: AT, expectedDelivery: null, paidAt: AT, invoicedAt: AT, shoppingLinks: [], pricesIncludeVat: false, taxRatePercent: D(0),
    totalForeign: total, totalBase: total, subtotalForeign: total, subtotalBase: total, taxForeign: D(0), taxBase: D(0), shippingForeign: D(0), shippingBase: D(0),
    discountAmount: D(0), storeCreditForeign: D(0), storeCreditAssessment: null, fxRateToBase: D(1), lines, refunds,
  }
}
const refund = (id: string, orderId: string, total: number, lines: Array<Record<string, unknown>>): Refund => ({ id, orderId, totalsBasis: 'NET', totalBase: D(total), totalForeign: D(total), refundedAt: AT, lines })
const ORDERS = [
  order('O1', [line('LA', 'a', 100), line('LB', 'b', 50)], [refund('R1', 'O1', 60, [
    { id: 'r1', refundId: 'R1', qty: D(0), productId: 'a', lineKind: 'sale', salesOrderLineId: 'LA', totalBase: D(40), totalForeign: D(40), chargedTaxForeign: null, postedTaxRate: null },
  ])]),
  order('O2', [line('LC', 'c', 70)], [refund('R2', 'O2', 30, [])]),
]
const DISPATCHED = ORDERS.flatMap((o) => o.lines.map((l) => ({ o, l })))
const COGS_ROWS = DISPATCHED.map(({ o, l }) => ({
  id: `c-${l.id}`, qty: l.qty, totalCostBase: D(10), createdAt: AT,
  movement: {
    id: `mv-${l.id}`, type: 'SALE_DISPATCH', referenceType: 'SalesOrder', referenceId: o.id, productId: l.productId, createdAt: AT, product: product(l.productId),
    fromWarehouseId: 'w1', toWarehouseId: null, fromWarehouse: { id: 'w1', code: 'MAIN', name: 'Main' }, toWarehouse: null,
    shipmentLine: { lineId: l.id, line: { id: l.id, productId: l.productId, giftCard: null, qty: l.qty, totalBase: l.totalBase, product: product(l.productId) } },
  },
}))

/** The products the COGS report's product filter admits. */
let FILTERED = ['a', 'b', 'c']
let COGS: typeof COGS_ROWS = COGS_ROWS

const client = {
  cogsEntry: { findMany: async () => COGS },
  salesOrder: { findMany: async (args?: { where?: { status?: { in?: string[] } } }) => (args?.where?.status?.in?.includes('DRAFT') ? [] : ORDERS) },
  salesOrderRefund: { findMany: async (args?: { where?: unknown }) => (JSON.stringify(args?.where ?? {}).includes('"none"') ? ORDERS.flatMap((o) => o.refunds.filter((r) => r.lines.length === 0).map((r) => ({ ...r, order: o }))) : []) },
  salesOrderRefundLine: {
    findMany: async () => ORDERS.flatMap((o) => o.refunds.flatMap((r) => r.lines.map((l) => ({
      ...l, salesOrderLine: { id: 'LA', orderId: 'O1', productId: 'a', sku: 'A', externalLineItemId: 1, wclcFeeKind: null }, refund: { ...r, order: o },
    })))),
  },
  shipmentLine: { findMany: async () => DISPATCHED.map(({ l }) => ({ lineId: l.id, productId: l.productId, qty: l.qty, line: { productId: l.productId } })) },
  stockMovement: { findMany: async () => COGS_ROWS.map((row) => ({ id: row.movement.id, qty: row.qty, referenceId: row.movement.referenceId, productId: row.movement.productId, shipmentLine: { lineId: row.movement.shipmentLine.lineId } })) },
  product: { findMany: async (args?: { where?: Record<string, unknown> }) => (args?.where ? FILTERED : ['a', 'b', 'c']).map((id) => ({ ...product(id), productComponents: [] })) },
  organisation: { findFirst: async () => ({ financialYearStartMonth: 1, financialYearStartDay: 1 }) },
  costLayer: { findMany: async () => [] },
  purchaseOrder: { findMany: async () => [] },
  shipment: { findMany: async () => [] },
  activityLog: { findMany: async () => [] },
  shoppingSyncLog: { findMany: async () => [] },
}

mock.module('@/lib/db', { namedExports: { db: client } })
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP' } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) } })
mock.module('@/app/actions/settings', { namedExports: { getSetting: async () => '04-06' } })
mock.module('@/lib/display-timezone', { namedExports: { getDisplayTimeZone: async () => 'UTC' } })

test('Sales Statistics: B is not exact although the refund line names A', async () => {
  const { getProductSalesStats } = await import('@/app/actions/sales-stats')
  const { rows } = await getProductSalesStats()
  assert.notEqual(rows.find((r) => r.productId === 'b')!.netRevenueBound, 'exact')
})

test('Product Profitability: B is not exact although the refund line names A', async () => {
  const { getProductProfitability } = await import('@/app/actions/product-profitability')
  const { rows } = await getProductProfitability()
  assert.ok(rows.find((r) => r.sku === 'B')!.currentFy.bound.lower < 0)
})

test('Best Sellers: B is not exact although the refund line names A', async () => {
  const { getDashboardData } = await import('@/app/actions/dashboard')
  const data = await getDashboardData('today', 'previous_period')
  assert.notEqual(data.topProducts.find((p) => p.productId === 'b')!.netRevenueBound, 'exact')
})

test('Gross Margin: B is not exact although the refund line names A', async () => {
  const { getMarginAnalyticsReport } = await import('@/lib/domain/sales/sales-fulfillment-analytics')
  const report = await getMarginAnalyticsReport({ dateFrom: DAY, dateTo: DAY }, {
    client: client as unknown as SalesFulfillmentAnalyticsClient, baseCurrency: async () => 'GBP', now: () => new Date(),
  })
  assert.notEqual(report.rows.find((r) => r.productId === 'b')!.revenueBaseBound, 'exact')
})

test('COGS: B is not exact although the refund line names A', async () => {
  FILTERED = ['a', 'b', 'c']
  COGS = COGS_ROWS
  const { getCogsReport } = await import('@/lib/domain/inventory/inventory-costing-reports')
  const report = await getCogsReport({ dateFrom: DAY, dateTo: DAY }, { glComparison: false })
  assert.notEqual(report.rows.find((r) => r.productId === 'b')!.revenueBaseBound, 'exact')
  assert.equal(report.totals.refundsUnattributedNetBasis.exactString(), '50')
})

test('COGS filtered to A leaves out the remainder of an order that holds no product in scope', async () => {
  FILTERED = ['a']
  COGS = COGS_ROWS.filter((row) => row.movement.productId === 'a')
  const { getCogsReport } = await import('@/lib/domain/inventory/inventory-costing-reports')
  const report = await getCogsReport({ dateFrom: DAY, dateTo: DAY, product: 'a' }, { glComparison: false })
  // O1 holds A, so its 20 is counted; O2's 30 is on an order with only C.
  assert.equal(report.totals.refundsUnattributedNetBasis.exactString(), '20')
  assert.ok(report.notices.some((notice) => notice.startsWith('Refunded money on no refund line: 20 excluding VAT')), report.notices.join(' | '))
})

test('COGS filtered to a product of neither order states nothing', async () => {
  FILTERED = ['z']
  COGS = []
  const { getCogsReport } = await import('@/lib/domain/inventory/inventory-costing-reports')
  const report = await getCogsReport({ dateFrom: DAY, dateTo: DAY, product: 'z' }, { glComparison: false })
  assert.equal(report.totals.refundsUnattributedNetBasis.exactString(), '0')
  assert.equal(report.totals.revenueBaseBound, 'exact')
  assert.ok(!report.notices.some((notice) => notice.startsWith('Refunded money')))
})
