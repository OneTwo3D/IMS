import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { Prisma } from '@/app/generated/prisma/client'
import type { SalesFulfillmentAnalyticsClient } from '@/lib/domain/sales/sales-fulfillment-analytics'

/**
 * A refund whose total differs from its lines, or that has no lines: the money no line carries must not be dropped by a report that attributes
 * refunds to products. One order of goods, 100 plus 20% VAT, dispatched in full, refunded in full INCLUDING VAT (100 excluding VAT).
 *
 *   one line of 100, no VAT stored on it   the line carries 100 x 100 / 120 = 83.33; 16.67 is on no line
 *   no lines at all                        100 is on no line
 *
 * Either way the product's rows plus the unattributed part make up the whole 100, and no figure it could belong to is called exact.
 */

const D = (value: string | number) => new Prisma.Decimal(value)
const NOW = new Date()
const AT = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate(), 12)
const DAY = AT.toISOString().slice(0, 10)
const PRODUCT = { id: 'p1', sku: 'SKU-1', name: 'Widget', type: 'SIMPLE', stockUnit: 'pcs', category: null, supplierProducts: [], lifecycleStatus: 'ACTIVE', stockLevels: [], salesPriceBase: null, salePriceBase: null, barcode: null, mpn: null, weight: null }
const LINE = {
  id: 'L1', productId: 'p1', sku: 'SKU-1', description: 'Widget', externalLineItemId: 1, wclcFeeKind: null, giftCard: null,
  qty: D(1), totalForeign: D(100), totalBase: D(100), taxForeign: D(20), taxBase: D(20), discountAmount: D(0), cogsBase: D(40), taxRate: { rate: D('0.2') },
  fulfillmentRequirements: null, product: PRODUCT,
}
type Refund = { id: string; orderId: string; totalsBasis: string; totalBase: Prisma.Decimal; totalForeign: Prisma.Decimal; refundedAt: Date; lines: Array<Record<string, unknown>> }
const ORDER = {
  id: 'O1', orderNumber: 'O1', externalOrderNumber: null, status: 'COMPLETED', currency: 'GBP', customerId: null, customerName: 'Acme', customerEmail: null, salesRep: null,
  createdAt: AT, expectedDelivery: null, paidAt: AT, invoicedAt: AT, shoppingLinks: [], pricesIncludeVat: false, taxRatePercent: D('0.2'),
  totalForeign: D(120), totalBase: D(120), subtotalForeign: D(100), subtotalBase: D(100), taxForeign: D(20), taxBase: D(20), shippingForeign: D(0), shippingBase: D(0),
  discountAmount: D(0), storeCreditForeign: D(0), storeCreditAssessment: null, fxRateToBase: D(1), lines: [LINE], refunds: [] as Refund[],
}
const REFUND_LINE = { id: 'r1', refundId: 'R1', qty: D(1), productId: 'p1', lineKind: 'sale', salesOrderLineId: 'L1', totalBase: D(100), totalForeign: D(100), chargedTaxForeign: null, postedTaxRate: null }

function useRefund(lines: Array<Record<string, unknown>>) {
  ORDER.refunds = [{ id: 'R1', orderId: 'O1', totalsBasis: 'GROSS', totalBase: D(120), totalForeign: D(120), refundedAt: AT, lines }]
}

const COGS_ROW = {
  id: 'c1', qty: D(1), totalCostBase: D(40), createdAt: AT,
  movement: {
    id: 'mv1', type: 'SALE_DISPATCH', referenceType: 'SalesOrder', referenceId: 'O1', productId: 'p1', createdAt: AT, product: PRODUCT,
    fromWarehouseId: 'w1', toWarehouseId: null, fromWarehouse: { id: 'w1', code: 'MAIN', name: 'Main' }, toWarehouse: null,
    shipmentLine: { lineId: 'L1', line: { id: 'L1', productId: 'p1', giftCard: null, qty: D(1), totalBase: D(100), product: PRODUCT } },
  },
}

const client = {
  cogsEntry: { findMany: async () => [COGS_ROW] },
  salesOrder: { findMany: async (args?: { where?: { status?: { in?: string[] } } }) => (args?.where?.status?.in?.includes('DRAFT') ? [] : [ORDER]) },
  salesOrderRefund: { findMany: async (args?: { where?: unknown }) => (JSON.stringify(args?.where ?? {}).includes('"none"') ? ORDER.refunds.filter((r) => r.lines.length === 0).map((r) => ({ ...r, order: ORDER })) : []) },
  salesOrderRefundLine: {
    findMany: async () => ORDER.refunds.flatMap((refund) => refund.lines.map((line) => ({
      ...line, salesOrderLine: { id: 'L1', orderId: 'O1', productId: 'p1', sku: 'SKU-1', externalLineItemId: 1, wclcFeeKind: null }, refund: { ...refund, order: ORDER },
    }))),
  },
  shipmentLine: { findMany: async () => [{ lineId: 'L1', productId: 'p1', qty: D(1), line: { productId: 'p1' } }] },
  stockMovement: { findMany: async () => [{ id: 'mv1', qty: D(1), referenceId: 'O1', productId: 'p1', shipmentLine: { lineId: 'L1' } }] },
  product: { findMany: async () => [{ ...PRODUCT, productComponents: [] }] },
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

const round2 = (value: number) => Math.round(value * 100) / 100

const CASES = [
  { name: 'one line short of the refund total', lines: [REFUND_LINE] as Array<Record<string, unknown>>, onRow: 83.33, rest: 16.67 },
  { name: 'no lines at all', lines: [] as Array<Record<string, unknown>>, onRow: 0, rest: 100 },
]

for (const { name, lines, onRow, rest } of CASES) {
  test(`Sales Statistics states the money on no line (${name})`, async () => {
    useRefund(lines)
    const { getProductSalesStats } = await import('@/app/actions/sales-stats')
    const { rows, summary } = await getProductSalesStats()
    const row = rows.find((r) => r.productId === 'p1')!
    assert.equal(round2(row.refunds), onRow)
    assert.equal(summary.unattributedRefunds, rest)
    assert.equal(round2(row.refunds + summary.unattributedRefunds), 100)
    assert.notEqual(row.netRevenueBound, 'exact')
    assert.notEqual(summary.netRevenueBound, 'exact')
    assert.notEqual(summary.avgMarginPctBound, 'exact')
  })

  test(`Product Profitability states the money on no line (${name})`, async () => {
    useRefund(lines)
    const { getProductProfitability } = await import('@/app/actions/product-profitability')
    const { rows, summary } = await getProductProfitability()
    const row = rows.find((r) => r.sku === 'SKU-1')!
    assert.equal(round2(summary.currentFyUnattributedRefunds.net), rest)
    assert.equal(round2(100 - row.currentFy.revenue + summary.currentFyUnattributedRefunds.net), 100)
    assert.ok(row.currentFy.bound.lower < 0, 'the row may be overstated by the money on no line')
  })

  test(`Best Sellers states the money on no line (${name})`, async () => {
    useRefund(lines)
    const { getDashboardData } = await import('@/app/actions/dashboard')
    const data = await getDashboardData('today', 'previous_period')
    const row = data.topProducts.find((p) => p.productId === 'p1')!
    assert.equal(data.topProductsUnattributed.net, rest)
    assert.equal(round2(row.refundsNetBasis + data.topProductsUnattributed.net), 100)
    assert.equal(row.refundsUnattributed, rest)
    assert.notEqual(row.netRevenueBound, 'exact')
  })

  test(`Gross Margin states the money on no line (${name})`, async () => {
    useRefund(lines)
    const { getMarginAnalyticsReport } = await import('@/lib/domain/sales/sales-fulfillment-analytics')
    const report = await getMarginAnalyticsReport({ dateFrom: DAY, dateTo: DAY }, {
      client: client as unknown as SalesFulfillmentAnalyticsClient, baseCurrency: async () => 'GBP', now: () => new Date(),
    })
    const row = report.rows.find((r) => r.productId === 'p1')!
    assert.equal(Number(row.refundsNetBasis), onRow)
    assert.equal(Number(report.totals.refundsUnattributedNetBasis), rest)
    assert.equal(round2(Number(row.refundsNetBasis) + Number(report.totals.refundsUnattributedNetBasis)), 100)
    assert.notEqual(row.revenueBaseBound, 'exact')
    assert.notEqual(report.totals.revenueBaseBound, 'exact')
    assert.ok(report.notices.some((notice) => notice.startsWith(`Refunded money on no refund line: ${rest} excluding VAT`)), report.notices.join(' | '))
  })

  test(`COGS states the money on no line (${name})`, async () => {
    useRefund(lines)
    const { getCogsReport } = await import('@/lib/domain/inventory/inventory-costing-reports')
    const report = await getCogsReport({ dateFrom: DAY, dateTo: DAY }, { glComparison: false })
    const row = report.rows.find((r) => r.productId === 'p1')!
    assert.equal(round2(Number(row.refundsNetBasis!.exactString())), onRow)
    assert.equal(round2(Number(report.totals.refundsUnattributedNetBasis.exactString())), rest)
    assert.equal(round2(Number(report.totals.refundsNetBasis.exactString())), 100)
    assert.notEqual(row.revenueBaseBound, 'exact')
    assert.notEqual(report.totals.revenueBaseBound, 'exact')
    assert.ok(report.notices.some((notice) => notice.startsWith('Refunded money on no refund line:')), report.notices.join(' | '))
  })
}
