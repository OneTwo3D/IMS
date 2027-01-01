import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { Prisma } from '@/app/generated/prisma/client'
import type { SalesFulfillmentAnalyticsClient } from '@/lib/domain/sales/sales-fulfillment-analytics'

/**
 * The COGS report and the Gross Margin report take sales and refunds of sales from the same rules (lib/domain/sales/order-figures.ts), so over the
 * same orders they state the same revenue. Every order is dispatched in full in June. VAT is 20%.
 *
 *   O1  goods 100 and a gift card of 50                                                    revenue 100 (the card is not a sale)
 *   O2  goods 60 + 40, refunded in full as two VAT-inclusive lines with no VAT stored       revenue 100, refunds 100
 *   O3  goods 100, 50 of the 120 paid with store credit, refunded in full including VAT     revenue 100, refunds 100
 *   O4  goods 100 (4 units), one unit's worth (30 including VAT) refunded                   revenue 100, refunds  25
 *   O5  goods 100 with a 10 order-level discount                                            revenue  90
 *
 * Revenue 490, refunds of goods excluding VAT 225, net 265. The card's dispatch carries a cost of 3, which is in neither report.
 */

const D = (value: string | number) => new Prisma.Decimal(value)
const WAREHOUSE = { id: 'w1', code: 'MAIN', name: 'Main' }
const AT = new Date('2026-06-10T12:00:00.000Z')

type LineSpec = { id: string; productId: string; total: number; qty?: number; giftCard?: boolean }

function product(id: string) {
  return { id, sku: id.toUpperCase(), name: id, type: 'SIMPLE', stockUnit: 'pcs', category: null, supplierProducts: [] }
}

function order(id: string, total: number, tax: number, lines: LineSpec[], credit = 0) {
  return {
    id, status: 'COMPLETED', currency: 'GBP', customerId: null, customerName: id, customerEmail: null, createdAt: AT, expectedDelivery: null, paidAt: AT,
    totalForeign: D(total), totalBase: D(total), taxForeign: D(tax), taxBase: D(tax), shippingForeign: D(0), shippingBase: D(0), discountAmount: D(0),
    storeCreditForeign: D(credit), storeCreditAssessment: credit ? 'ASSESSED' : null, fxRateToBase: D(1), shoppingLinks: [],
    lines: lines.map((line) => ({
      id: line.id, productId: line.productId, sku: line.productId.toUpperCase(), description: line.productId, externalLineItemId: 1, wclcFeeKind: null,
      giftCard: line.giftCard ?? null, qty: D(line.qty ?? 1), totalForeign: D(line.total), totalBase: D(line.total),
      // The order's VAT, on its goods lines by value.
      taxForeign: D(0), taxBase: D(line.giftCard ? 0 : tax * line.total / lines.filter((l) => !l.giftCard).reduce((sum, l) => sum + l.total, 0)),
      discountAmount: D(0), fulfillmentRequirements: null, product: product(line.productId),
    })),
  }
}

const ORDERS = [
  order('O1', 170, 20, [{ id: 'L1', productId: 'p1', total: 100 }, { id: 'G1', productId: 'card', total: 50, giftCard: true }]),
  order('O2', 120, 20, [{ id: 'L2a', productId: 'p1', total: 60 }, { id: 'L2b', productId: 'p2', total: 40 }]),
  order('O3', 70, 20, [{ id: 'L3', productId: 'p1', total: 100 }], 50),
  order('O4', 120, 20, [{ id: 'L4', productId: 'p1', total: 100, qty: 4 }]),
  order('O5', 108, 18, [{ id: 'L5', productId: 'p1', total: 100 }]),
]
const LINES = ORDERS.flatMap((o) => o.lines.map((line) => ({ order: o, line })))

const COGS_ROWS = LINES.map(({ order: o, line }) => {
  const cost = D(line.giftCard ? 3 : 10)
  return {
    id: `c-${line.id}`, qty: line.qty, totalCostBase: cost, createdAt: AT,
    movement: {
      id: `mv-${line.id}`, type: 'SALE_DISPATCH', referenceType: 'SalesOrder', referenceId: o.id, productId: line.productId, createdAt: AT,
      product: product(line.productId), fromWarehouseId: WAREHOUSE.id, toWarehouseId: null, fromWarehouse: WAREHOUSE, toWarehouse: null,
      shipmentLine: { lineId: line.id, line: { id: line.id, productId: line.productId, giftCard: line.giftCard, qty: line.qty, totalBase: line.totalBase, product: product(line.productId) } },
    },
  }
})

function refundLines(orderId: string, header: number, lines: Array<{ lineId: string; total: number; rate?: number }>) {
  const o = ORDERS.find((candidate) => candidate.id === orderId)!
  return lines.map((spec) => {
    const line = o.lines.find((candidate) => candidate.id === spec.lineId)!
    return {
      id: `r-${spec.lineId}`, refundId: `R-${orderId}`, qty: D(0), productId: line.productId, lineKind: 'sale', salesOrderLineId: line.id,
      totalBase: D(spec.total), totalForeign: D(spec.total), chargedTaxForeign: null, postedTaxRate: spec.rate === undefined ? null : D(spec.rate),
      salesOrderLine: { id: line.id, orderId, productId: line.productId, sku: line.sku, externalLineItemId: 1, wclcFeeKind: null },
      refund: { orderId, totalsBasis: 'GROSS', totalBase: D(header), totalForeign: D(header), order: o },
    }
  })
}

const REFUND_LINES = [
  ...refundLines('O2', 120, [{ lineId: 'L2a', total: 72 }, { lineId: 'L2b', total: 48 }]),
  ...refundLines('O3', 120, [{ lineId: 'L3', total: 120 }]),
  ...refundLines('O4', 30, [{ lineId: 'L4', total: 30, rate: 0.2 }]),
]

const client = {
  cogsEntry: { findMany: async () => COGS_ROWS },
  salesOrder: { findMany: async () => ORDERS },
  salesOrderRefund: { findMany: async () => [] },
  salesOrderRefundLine: { findMany: async () => REFUND_LINES },
  shipmentLine: { findMany: async () => LINES.map(({ line }) => ({ lineId: line.id, productId: line.productId, qty: line.qty, line: { productId: line.productId } })) },
  stockMovement: { findMany: async () => COGS_ROWS.map((row) => ({ id: row.movement.id, qty: row.qty, referenceId: row.movement.referenceId, productId: row.movement.productId, shipmentLine: { lineId: row.movement.shipmentLine.lineId } })) },
  product: { findMany: async (args?: { where?: { id?: { in: string[] } } }) => (args?.where?.id?.in ?? []).map((id) => ({ id, type: 'SIMPLE', productComponents: [] })) },
  shipment: { findMany: async () => [] },
  activityLog: { findMany: async () => [] },
  shoppingSyncLog: { findMany: async () => [] },
}

mock.module('@/lib/db', { namedExports: { db: client } })
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP' } })

const WINDOW = { dateFrom: '2026-06-01', dateTo: '2026-06-30' }

async function bothReports() {
  const { getCogsReport } = await import('@/lib/domain/inventory/inventory-costing-reports')
  const { getMarginAnalyticsReport } = await import('@/lib/domain/sales/sales-fulfillment-analytics')
  const cogs = await getCogsReport({ ...WINDOW }, { glComparison: false })
  const margin = await getMarginAnalyticsReport({ ...WINDOW }, {
    client: client as unknown as SalesFulfillmentAnalyticsClient,
    baseCurrency: async () => 'GBP',
    now: () => new Date('2026-07-01T00:00:00.000Z'),
  })
  return { cogs, margin }
}

test('COGS and Gross Margin state the same revenue and cost: gift card, VAT-inclusive, store credit and partial refunds', async () => {
  const { cogs, margin } = await bothReports()
  assert.equal(cogs.totals.revenueBase.exactString(), '265')
  assert.equal(Number(margin.totals.revenueBase), 265)
  assert.equal(cogs.totals.cogsBase.exactString(), '60')
  assert.equal(Number(margin.totals.cogsBase), 60)
  // Every refund was converted from stored figures, so neither report has to say "at most".
  assert.equal(cogs.totals.revenueBaseBound, 'exact')
  assert.equal(margin.totals.revenueBaseBound, 'exact')
  assert.equal(cogs.totals.refundsNetBasis.exactString(), '225')
  assert.equal(cogs.totals.refundsGrossBasis.exactString(), '0')
  assert.equal(Number(margin.totals.refundsNetBasis), 225)
})

test('the two reports agree product by product, and neither has a row for the gift card', async () => {
  const { cogs, margin } = await bothReports()
  const cogsByProduct = Object.fromEntries(cogs.rows.map((row) => [row.productId, Number(row.revenueBase?.exactString())]))
  const marginByProduct = Object.fromEntries(margin.rows.map((row) => [row.productId, Number(row.revenueBase)]))
  assert.deepEqual(cogsByProduct, { p1: 265, p2: 0 })
  assert.deepEqual(marginByProduct, { p1: 265, p2: 0 })
  assert.ok(cogs.notices.some((notice) => /Cost of 3 booked against dispatches of gift card lines/.test(notice)))
})
