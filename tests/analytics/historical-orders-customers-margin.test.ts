import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Prisma, ProductType, SalesOrderStatus } from '@/app/generated/prisma/client'
import {
  getCustomerAnalyticsReport,
  getMarginAnalyticsReport,
  type SalesFulfillmentAnalyticsClient,
} from '@/lib/domain/sales/sales-fulfillment-analytics'

/**
 * Customer Mix and Gross Margin: profit leaves out historical orders (completed before the opening
 * stock count, no cost recorded); invoiced revenue, net revenue, order counts, AR and credit keep them.
 * Inputs are worked by hand in the comment above each assertion.
 */

const D = (value: string | number) => new Prisma.Decimal(value)
const MARKED = new Date('2026-12-01T10:00:00.000Z')
const WINDOW = { dateFrom: '2026-06-01', dateTo: '2026-06-30' }
const NOW = () => new Date('2026-06-30T00:00:00.000Z')
const DAY = new Date('2026-06-10T00:00:00.000Z')

type Row = Record<string, unknown>

function baseClient(): SalesFulfillmentAnalyticsClient {
  const empty = { findMany: async () => [] }
  return {
    product: { findMany: async (args?: unknown) => (args as { where: { id: { in: string[] } } }).where.id.in.map((id) => ({ id, type: 'SIMPLE', productComponents: [] })) },
    salesOrder: empty, shoppingSyncLog: empty, salesOrderRefund: empty, salesOrderRefundLine: empty, cogsEntry: empty, stockMovement: empty, shipment: empty, activityLog: empty,
  }
}

function order(id: string, customerId: string, over: { outside?: boolean; shipped?: boolean } = {}) {
  return {
    id, status: SalesOrderStatus.SHIPPED, currency: 'GBP', customerId, customerName: customerId, customerEmail: null,
    createdAt: DAY, expectedDelivery: null, paidAt: DAY,
    totalForeign: D(120), totalBase: D(120), taxForeign: D(20), taxBase: D(20), shippingForeign: D(0), shippingBase: D(0), discountAmount: D(0),
    shoppingLinks: [],
    outsideImsFulfilmentAt: over.outside ? MARKED : null,
    shipments: over.shipped ? [{ id: `sh-${id}` }] : [],
    lines: [{
      id: `${id}-l`, productId: 'product-1', sku: 'SKU-1', description: 'Widget', qty: D(1), cogsBase: over.shipped ? D(40) : null,
      totalForeign: D(100), totalBase: D(100), taxForeign: D(0), taxBase: D(0), discountAmount: D(0),
      product: { id: 'product-1', sku: 'SKU-1', type: ProductType.SIMPLE, name: 'Widget', category: { name: 'Cat' } },
    }],
  }
}

/** Dispatched in the window and costed at 40, for the orders that went through IMS. */
function dispatchedAndCosted(ids: string[]) {
  return {
    stockMovement: { findMany: async () => ids.map((id) => ({ id: `mv-${id}`, qty: D(1), referenceId: id, productId: 'product-1', shipmentLine: { lineId: `${id}-l` } })) },
    cogsEntry: { findMany: async () => ids.map((id) => ({ totalCostBase: D(40), qty: D(1), movement: { id: `mv-${id}`, referenceId: id } })) },
  }
}

test('customer mix: a historical order stays in revenue and order count but is left out of gross profit, with no withheld profit', async () => {
  // Acme: order-1 shipped through IMS (cost 40) + order-2 historical (outside IMS, nothing shipped, no cost).
  // Each is 120 gross / 100 ex-VAT. Revenue (goods excluding VAT) 200 and 2 orders; profit is over order-1 alone: 100 - 40 = 60.
  // Before the exclusion order-2 had no cost evidence, so the whole customer's profit was withheld.
  const orders = [order('order-1', 'Acme', { shipped: true }), order('order-2', 'Acme', { outside: true })]
  const client: SalesFulfillmentAnalyticsClient = { ...baseClient(), salesOrder: { findMany: async () => orders }, ...dispatchedAndCosted(['order-1']) }
  const report = await getCustomerAnalyticsReport(WINDOW, { client, now: NOW })
  const row = report.rows[0]!
  assert.equal(row.orderCount, 2)
  assert.equal(row.revenueBase, '200')
  assert.equal(row.netRevenueBase, '200')
  assert.equal(row.netRevenueExVatBase, '100')
  assert.equal(row.grossProfitBase, '60')
  assert.equal(row.costCaptured, true)
  assert.equal(row.profitExcludedOrderCount, 1)
  assert.equal(report.totals.grossProfitBase, '60')
  assert.equal(report.totals.profitExcludedOrders, '1')
  assert.ok(report.notices.some((n) => /exclude 1 historical order completed before the opening stock count/.test(n)))
})

test('customer mix: an order created before the cutoff but shipped through IMS after it stays IN gross profit', async () => {
  const orders = [order('late', 'Acme', { outside: true, shipped: true })]
  const client: SalesFulfillmentAnalyticsClient = { ...baseClient(), salesOrder: { findMany: async () => orders }, ...dispatchedAndCosted(['late']) }
  const report = await getCustomerAnalyticsReport(WINDOW, { client, now: NOW })
  const row = report.rows[0]!
  assert.equal(row.profitExcludedOrderCount, 0)
  assert.equal(row.grossProfitBase, '60')
  assert.equal(row.netRevenueExVatBase, '100')
  assert.equal(report.totals.profitExcludedOrders, '0')
})

test('customer mix: a customer with only historical orders keeps its revenue and has no profit figure; its credit stays in revenue', async () => {
  const orders = [order('old', 'Oldie', { outside: true })]
  const client: SalesFulfillmentAnalyticsClient = {
    ...baseClient(),
    salesOrder: { findMany: async () => orders },
    salesOrderRefund: { findMany: async () => [{ orderId: 'old', totalBase: D(120), totalForeign: D(120), totalsBasis: 'GROSS' }] },
  }
  const report = await getCustomerAnalyticsReport(WINDOW, { client, now: NOW })
  const row = report.rows[0]!
  assert.equal(row.revenueBase, '100')
  assert.equal(row.netRevenueBase, '0', 'the credit still nets off revenue')
  // The GROSS credit is the whole order, so it is converted from the order's own figures.
  assert.equal(row.refundsNetBasis, '100')
  assert.equal(row.grossProfitBase, null, 'no cost basis: withheld, not a zero')
  assert.equal(row.costCaptured, false)
  assert.equal(row.costEvidence, 'excluded', 'neither a gap in the evidence nor complete beside a withheld profit')
  assert.equal(report.totals.costCapturedRows, '0')
})

// ---- Gross margin: credit raised against a historical order has no revenue bucket to land in ----

const productRef = { sku: 'SKU-1', name: 'Widget', category: { name: 'Cat' } }
const OPS = new Set(['in', 'notIn', 'not', 'gte', 'lte', 'lt', 'some', 'none'])
function matches(record: Row | undefined | null, where: Row | undefined): boolean {
  if (!where) return true
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'AND') return (cond as Row[]).every((c) => matches(record, c))
    if (key === 'OR') return (cond as Row[]).some((c) => matches(record, c))
    if (key === 'NOT') return !matches(record, cond as Row)
    const value = record?.[key]
    if (cond === null || typeof cond !== 'object' || cond instanceof Date) return value === cond
    const c = cond as Row
    const keys = Object.keys(c)
    if (keys.length > 0 && !keys.every((k) => OPS.has(k))) return matches(value as Row, c)
    const cmp = (x: unknown) => (x instanceof Date ? x.getTime() : x) as number
    return keys.every((op) => {
      const arg = c[op]
      switch (op) {
        case 'in': return (arg as unknown[]).includes(value)
        case 'notIn': return !(arg as unknown[]).includes(value)
        case 'not': return arg === null ? value != null : value !== arg
        case 'gte': return value != null && cmp(value) >= cmp(arg)
        case 'lte': return value != null && cmp(value) <= cmp(arg)
        case 'lt': return value != null && cmp(value) < cmp(arg)
        case 'some': return ((value as Row[]) ?? []).some((child) => matches(child, arg as Row))
        case 'none': return !((value as Row[]) ?? []).some((child) => matches(child, arg as Row))
        default: throw new Error(`unsupported operator ${op}`)
      }
    })
  })
}

test('margin: credit raised in the window against a historical order is out of the margin report; credit on a costed order stays', async () => {
  const marginOrder = (id: string, outside: boolean, shipped: boolean) => ({
    ...order(id, 'Acme', { outside, shipped }), accountingInvoiceId: 'xero-1', invoiceNumber: null, archived: false,
    shipments: shipped ? [{ status: 'SHIPPED' }] : [],
  })
  const orders = [marginOrder('costed', false, true), marginOrder('hist', true, false)]
  const refundLine = (id: string, total: string) => ({
    productId: 'product-1', totalBase: D(total), salesOrderLine: { productId: 'product-1' },
    refund: { totalsBasis: 'NET', totalBase: D(total), refundedAt: DAY, shopRefundedAt: null, deletedAt: null, order: orders.find((o) => o.id === id) },
  })
  const client: SalesFulfillmentAnalyticsClient = {
    ...baseClient(),
    salesOrder: { findMany: async (args?: unknown) => orders.filter((o) => matches(o, (args as { where?: Row }).where)) },
    salesOrderRefundLine: { findMany: async (args?: unknown) => [refundLine('costed', '10'), refundLine('hist', '25')].filter((l) => matches(l, (args as { where?: Row }).where)) },
    cogsEntry: {
      findMany: async () => [{
        id: 'cogs-costed', totalCostBase: D(40), qty: D(1), createdAt: DAY,
        movement: { id: 'mv-costed', referenceType: 'SalesOrder', referenceId: 'costed', productId: 'product-1', createdAt: DAY, product: productRef, shipmentLine: { line: { productId: 'product-1', product: productRef } } },
      }],
    },
    stockMovement: { findMany: async () => [{ qty: D(1), referenceId: 'costed', productId: 'product-1', shipmentLine: { lineId: 'costed-l' } }] },
  }
  const report = await getMarginAnalyticsReport(WINDOW, { client, now: NOW })
  // Revenue 100 less the 10 credit on the costed order = 90, cost 40, profit 50. The 25 raised against the historical
  // order is not loaded: it would otherwise sit in the off-report bucket and make the figures a bound.
  assert.equal(report.totals.revenueBase, '90')
  assert.equal(report.totals.grossProfitBase, '50')
  assert.equal(report.totals.refundsNetBasis, '10')
  assert.equal(report.totals.refundsOutsideReportNetBasis, '0')
  assert.equal(report.totals.refundsUnattributedNetBasis, '0')
  assert.equal(report.totals.revenueBaseBound, 'exact')
})

test('customer mix: an owed despatch is not historical; it stays in profit and the customer is withheld as incomplete, not published at zero cost', async () => {
  const orders = [order('owed', 'Owes', { outside: true })]
  const client: SalesFulfillmentAnalyticsClient = {
    ...baseClient(),
    salesOrder: { findMany: async () => orders },
    shoppingSyncLog: { findMany: async () => [{ entityId: 'owed' }] },
  }
  const report = await getCustomerAnalyticsReport(WINDOW, { client, now: NOW })
  const row = report.rows[0]!
  assert.equal(row.profitExcludedOrderCount, 0)
  assert.equal(row.costEvidence, 'incomplete')
  assert.equal(row.grossProfitBase, null)
  assert.equal(report.totals.profitExcludedOrders, '0')
})
