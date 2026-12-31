import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * THE PERIOD AND THE MONEY OF THE SALES, RETURNS AND FRONT PAGE REPORTS, against a real Postgres. Every expected figure is worked out from the
 * fixture in the comments, never by re-running the implementation. The orders live in 2009 and 2011 so that no other suite's rows are counted.
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/sales-report-period-and-money.test.ts would have been skipped.')
}

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: null, role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: null, role: 'ADMIN' } }),
    freshAuthFailureResult: () => null,
    requireInternalUser: async () => ({ user: { id: null, role: 'ADMIN' } }),
    requireAuth: async () => ({ user: { id: null, role: 'ADMIN' } }),
    requireRole: async () => ({ user: { id: null, role: 'ADMIN' } }),
    requireApiAuth: async () => ({ user: { id: null, role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const reports = await import('../../lib/domain/sales/sales-fulfillment-analytics')
  const salesStats = await import('../../app/actions/sales-stats')
  const dashboard = await import('../../app/actions/dashboard')
  const backfill = await import('../../lib/connectors/woocommerce/sync/refund-shop-date-backfill')
  return { db, reports, salesStats, dashboard, backfill }
}

const June = { dateFrom: '2011-06-01', dateTo: '2011-06-30', pageSize: 500 }
const at = (value: string) => new Date(value)
const near = (actual: unknown, expected: number, what: string) => assert.ok(Math.abs(Number(actual) - expected) < 0.01, `${what}: ${String(actual)} is not ${expected}`)

test('sales, returns and front page reports use the shop dates and state goods excluding VAT', { skip }, async () => {
  const { db, reports, salesStats, dashboard, backfill } = await load()
  const run = randomUUID().slice(0, 8)
  const productA = await db.product.create({ data: { sku: `RP-A-${run}`, name: `Report product A ${run}` } })
  const productB = await db.product.create({ data: { sku: `RP-B-${run}`, name: `Report product B ${run}` } })
  const orderIds: string[] = []

  type Line = { giftCard?: boolean; productId?: string | null; sku?: string | null; description: string; qty?: number; total: number; externalLineItemId?: number | null }
  const order = async (input: { shopAt: string | null; createdAt?: string; total: number; vat?: number; shipping?: number; currency?: string; rate?: number; customer: string; lines: Line[]; credit?: number; assessment?: 'ASSESSED' | 'REVIEW_REQUIRED' }) => {
    const rate = input.rate ?? 1
    const row = await db.salesOrder.create({
      data: {
        externalCreatedAt: input.shopAt ? at(input.shopAt) : null,
        ...(input.createdAt ? { createdAt: at(input.createdAt) } : {}),
        accountingInvoiceId: `inv-${randomUUID()}`,
        status: 'COMPLETED',
        customerName: `${input.customer} ${run}`,
        currency: input.currency ?? 'GBP',
        storeCreditForeign: (input.credit ?? 0) * rate,
        storeCreditAssessment: input.assessment,
        fxRateToBase: rate,
        subtotalForeign: (input.total - (input.vat ?? 0) - (input.shipping ?? 0)) * rate,
        shippingForeign: (input.shipping ?? 0) * rate,
        taxForeign: (input.vat ?? 0) * rate,
        totalForeign: input.total * rate,
        subtotalBase: input.total - (input.vat ?? 0) - (input.shipping ?? 0),
        shippingBase: input.shipping ?? 0,
        taxBase: input.vat ?? 0,
        totalBase: input.total,
        lines: {
          create: input.lines.map((line) => ({
            productId: line.productId ?? null,
            sku: line.sku ?? null,
            giftCard: line.giftCard ?? null,
            externalLineItemId: line.externalLineItemId ?? null,
            description: line.description,
            qty: line.qty ?? 1,
            unitPriceForeign: (line.total / (line.qty ?? 1)) * rate,
            unitPriceBase: line.total / (line.qty ?? 1),
            totalForeign: line.total * rate,
            totalBase: line.total,
          })),
        },
      },
      include: { lines: true },
    })
    orderIds.push(row.id)
    return row
  }
  const lineNamed = (row: Awaited<ReturnType<typeof order>>, description: string) => row.lines.find((line) => line.description === description)!

  type RefundLine = { lineId?: string; productId?: string | null; qty: number; total: number; lineKind?: string; rate?: number }
  const refund = async (orderId: string, basis: 'NET' | 'GROSS', total: number, lines: RefundLine[], shopAt: string | null = '2011-06-20T10:00:00Z', externalRefundId?: number) =>
    db.salesOrderRefund.create({
      data: {
        orderId,
        totalsBasis: basis,
        totalForeign: total,
        totalBase: total,
        externalRefundId,
        // Imported long after: `refundedAt` is the import time and must not decide the period.
        refundedAt: at('2030-01-01T00:00:00Z'),
        shopRefundedAt: shopAt ? at(shopAt) : null,
        lines: {
          create: lines.map((line) => ({
            salesOrderLineId: line.lineId ?? null,
            productId: line.productId ?? null,
            description: 'refunded',
            qty: line.qty,
            unitPriceBase: line.total,
            totalForeign: line.total,
            totalBase: line.total,
            lineKind: line.lineKind ?? 'sale',
            postedTaxRate: line.rate ?? null,
          })),
        },
      },
    })

  try {
    // An order from 2009 that IMS received in June 2011: it belongs to 2009.
    const old = await order({ shopAt: '2009-05-05T10:00:00Z', createdAt: '2011-06-15T10:00:00Z', total: 500, customer: 'Old', lines: [{ productId: productA.id, description: 'old', total: 500 }] })
    // O4: goods 100 + deleted product 20, less an order discount of 5 = 115 goods; duty 15; shipping 8; VAT 27.60; total 165.60.
    const o4 = await order({
      shopAt: '2011-06-10T10:00:00Z', createdAt: '2030-01-01T00:00:00Z', total: 165.6, vat: 27.6, shipping: 8, customer: 'Four',
      lines: [
        { productId: productA.id, sku: productA.sku, description: 'goods A', qty: 2, total: 100, externalLineItemId: 1 },
        { sku: 'wc-77', description: `Gone thing ${run}`, total: 20, externalLineItemId: 2 },
        { description: 'Import Duty', total: 15 },
      ],
    })
    // O2: 00:30 on 1 June in London (BST). Goods 100, VAT 20.
    const o2 = await order({ shopAt: '2011-05-31T23:30:00Z', createdAt: '2030-01-01T00:00:00Z', total: 120, vat: 20, customer: 'Two', lines: [{ productId: productA.id, description: 'goods two', total: 100 }] })
    // 00:30 on 1 July in London: not June.
    await order({ shopAt: '2011-06-30T23:30:00Z', total: 50, customer: 'July', lines: [{ productId: productA.id, description: 'july', total: 50 }] })
    // O5: a EUR order with no VAT.
    const o5 = await order({ shopAt: '2011-06-12T10:00:00Z', total: 100, currency: 'EUR', rate: 1.2, customer: 'Five', lines: [{ productId: productB.id, description: 'goods B', total: 100 }] })

    // R1: one of the two units of A, NET 40.
    await refund(o4.id, 'NET', 40, [{ lineId: lineNamed(o4, 'goods A').id, productId: productA.id, qty: 1, total: 40 }])
    // R2: shipping, GROSS 9.60 at 20 % = 8 excluding VAT.
    await refund(o4.id, 'GROSS', 9.6, [{ qty: 1, total: 9.6, lineKind: 'shipping', rate: 0.2 }])
    // R3: GROSS with no stored VAT rate and not the whole order: cannot be converted.
    await refund(o2.id, 'GROSS', 12, [{ lineId: lineNamed(o2, 'goods two').id, productId: productA.id, qty: 1, total: 12 }])
    // R4: NET 10 on the EUR order, with no shop date yet and a shop refund id for the backfill.
    const r4 = await refund(o5.id, 'NET', 10, [{ lineId: lineNamed(o5, 'goods B').id, productId: productB.id, qty: 1, total: 10 }], '2011-06-21T10:00:00Z')

    // ---- Sales Analytics: revenue 115 + 100 + 100 = 315; net 315 - 40 - 10 = 265 at most (the GROSS 12 is not subtracted).
    const sales = await reports.getSalesAnalyticsReport(June)
    near(sales.totals.revenue, 315, 'revenue')
    near(sales.totals.netRevenue, 265, 'net revenue')
    assert.equal(sales.totals.netRevenueBound, 'upper')
    near(sales.totals.shipping, 8, 'shipping')
    near(sales.totals.dutyAndFees, 15, 'duty and fees')
    near(sales.totals.tax, 47.6, 'VAT')
    near(sales.totals.orderTotal, 385.6, 'order totals: 165.60 + 120 + 100')
    near(Number(sales.totals.revenue) + Number(sales.totals.shipping) + Number(sales.totals.dutyAndFees) + Number(sales.totals.tax), 385.6, 'reconciliation')
    assert.ok(sales.notices.some((notice) => /^Net revenue is at most 265/.test(notice) && /because/.test(notice)), 'the bound is said in words with its reason')
    const labels = sales.rows.map((row) => row.label)
    assert.ok(labels.includes(`Deleted product: Gone thing ${run}`), labels.join(' | '))
    assert.ok(!labels.some((label) => /wc-77|Import Duty/.test(label)), labels.join(' | '))

    // ---- The old order is in its own month.
    const may2009 = await reports.getSalesAnalyticsReport({ dateFrom: '2009-05-01', dateTo: '2009-05-31' })
    near(may2009.totals.revenue, 500, 'the old order')

    // ---- Customer Mix.
    const customers = await reports.getCustomerAnalyticsReport(June)
    const four = customers.rows.find((row) => row.customerName === `Four ${run}`)!
    near(four.revenueBase, 115, 'customer revenue')
    near(four.netRevenueBase, 75, 'customer net revenue')
    near(customers.totals.dutyAndFees, 15, 'customer duty and fees')

    // ---- Returns. Dispatched: 2 of A on O4, 1 of A on O2, 1 of A on the old order. One of O4's and the old order's one come back
    // (returns-inbox parcels); nothing of O2's does. The old order has no refund at all.
    const warehouse = await db.warehouse.create({ data: { code: `RP${run}`, name: `Report ${run}` } })
    for (const [orderId, qty] of [[o4.id, 2], [o2.id, 1], [old.id, 1]] as const) {
      await db.$transaction(async (tx) => {
        const layer = await tx.costLayer.create({ data: { productId: productA.id, warehouseId: warehouse.id, receivedQty: qty, remainingQty: 0, unitCostBase: 2 } })
        await tx.stockMovement.create({ data: { type: 'SALE_DISPATCH', productId: productA.id, qty, fromWarehouseId: warehouse.id, referenceType: 'SalesOrder', referenceId: orderId, createdAt: at('2011-06-13T10:00:00Z'), cogsEntries: { create: { costLayerId: layer.id, qty, unitCostBase: 2, totalCostBase: qty * 2, createdAt: at('2011-06-13T10:00:00Z') } } } })
      })
    }
    const parcel = await db.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `ret-${run}`, orderId: o4.id, productId: productA.id, qty: 1 } })
    await db.stockMovement.create({ data: { type: 'RETURN_INBOUND', productId: productA.id, qty: 1, toWarehouseId: warehouse.id, referenceType: 'WmsReturnsInbox', referenceId: parcel.id, createdAt: at('2011-07-05T10:00:00Z') } })

    const alone = await db.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `ret2-${run}`, orderId: old.id, productId: productA.id, qty: 1 } })
    await db.stockMovement.create({ data: { type: 'RETURN_INBOUND', productId: productA.id, qty: 1, toWarehouseId: warehouse.id, referenceType: 'WmsReturnsInbox', referenceId: alone.id, createdAt: at('2011-07-06T10:00:00Z') } })

    const returns = await reports.getReturnsAnalyticsReport(June)
    near(returns.totals.refundedQty, 3, 'refunded units: goods lines only')
    near(returns.totals.returnedQty, 2, 'returned units')
    near(returns.totals.shippedQty, 4, 'shipped units')
    near(returns.totals.returnRatePct, 50, 'return rate')
    const oldRow = returns.rows.find((row) => row.customerName === `Old ${run}`)!
    assert.equal(Number(oldRow.returnedQty), 1, 'a return without a refund')
    assert.equal(Number(oldRow.refundedQty), 0)
    near(returns.totals.shippingAndFeesRefunded, 9.6, 'shipping refunded')
    // Net and VAT-inclusive refunds are not added into one total: each basis is stated on its own.
    assert.equal(returns.totals.refundedTotal, 'Mixed basis')
    near(returns.totals.refundedTotalNetBasis, 50, 'all refunds excluding VAT: 40 + 10')
    near(returns.totals.refundedTotalGrossBasis, 21.6, 'all refunds including VAT: 9.60 + 12')
    near(Number(returns.totals.refundValueNetBasis) + Number(returns.totals.refundValueGrossBasis) + Number(returns.totals.shippingAndFeesRefunded) + Number(returns.totals.unlinedRefunded), 71.6, 'reconciliation')
    const twoRow = returns.rows.find((row) => row.customerName === `Two ${run}`)!
    assert.equal(Number(twoRow.returnedQty), 0, 'a refund is not a return')
    const fourRow = returns.rows.find((row) => row.customerName === `Four ${run}`)!
    assert.equal(Number(fourRow.refundedQty), 1)
    assert.equal(Number(fourRow.returnedQty), 1, 'part return: one of the two shipped')

    // ---- A return without a refund in the period, and nothing shipped.
    const nothing = await reports.getReturnsAnalyticsReport({ dateFrom: '2009-05-01', dateTo: '2009-05-31' })
    assert.equal(nothing.totals.returnRatePct, '—')

    // ---- Sales Statistics.
    const stats = await salesStats.getProductSalesStats('2011-05-31', '2011-06-29')
    near(stats.summary.totalDutyAndFees, 15, 'sales statistics duty and fees')
    const deleted = stats.rows.find((row) => row.name === `Deleted product: Gone thing ${run}`)!
    assert.equal(deleted.sku, '')
    near(deleted.netRevenue, 19.17, 'the deleted product is a sale, net of its share of the order discount')

    // ---- Front page. Its days are the server's own, so the window is taken a day wider: 115 + 100 + 50 + 100 goods, less 40 and 10.
    const front = await dashboard.getDashboardData('custom', 'previous_year', '2011-05-31', '2011-07-01')
    near(front.kpi.netSalesCurrent, 315, 'front page net sales')
    near(front.kpi.dutyAndFeesCurrent, 15, 'front page duty and fees')
    near(front.kpi.shippingCurrent, 8, 'front page shipping')

    // ---- Store credit counts only where the import assessed it. Three orders of March 2011, each goods 100, 60 left to pay, 40 of credit:
    // assessed = 100 sold; held for review and never assessed = 60 each. 220 in all.
    const credit = { total: 60, credit: 40, customer: 'Credit' }
    const paid = await order({ ...credit, shopAt: '2011-03-10T10:00:00Z', assessment: 'ASSESSED', lines: [{ productId: productB.id, description: 'assessed', total: 100 }] })
    await order({ ...credit, shopAt: '2011-03-11T10:00:00Z', assessment: 'REVIEW_REQUIRED', lines: [{ productId: productB.id, description: 'held', total: 100 }] })
    await order({ ...credit, shopAt: '2011-03-12T10:00:00Z', lines: [{ productId: productB.id, description: 'never assessed', total: 100 }] })
    const March = { dateFrom: '2011-03-01', dateTo: '2011-03-31', pageSize: 500 }
    near((await reports.getSalesAnalyticsReport(March)).totals.revenue, 220, 'sales analytics, store credit')
    near((await reports.getCustomerAnalyticsReport(March)).totals.revenueBase, 220, 'customer mix, store credit')
    near((await salesStats.getProductSalesStats('2011-03-01', '2011-03-31')).summary.totalNetRevenue, 220, 'sales statistics, store credit')
    near((await dashboard.getDashboardData('custom', 'previous_year', '2011-03-01', '2011-03-31')).kpi.netSalesCurrent, 220, 'front page, store credit')
    // Gross Margin loads its orders by their cost entries.
    await db.$transaction(async (tx) => {
      const layer = await tx.costLayer.create({ data: { productId: productB.id, warehouseId: warehouse.id, receivedQty: 1, remainingQty: 0, unitCostBase: 2 } })
      await tx.stockMovement.create({ data: { type: 'SALE_DISPATCH', productId: productB.id, qty: 1, fromWarehouseId: warehouse.id, referenceType: 'SalesOrder', referenceId: paid.id, createdAt: at('2011-03-13T10:00:00Z'), cogsEntries: { create: { costLayerId: layer.id, qty: 1, unitCostBase: 2, totalCostBase: 2, createdAt: at('2011-03-13T10:00:00Z') } } } })
    })
    near((await reports.getMarginAnalyticsReport(March)).totals.revenueBase, 100, 'gross margin, store credit')

    // ---- A gift card sold is not a sale. April 2011: (a) goods 100 (20 % VAT, 20) and a card 25 = 145; (b) a card of 40 alone.
    // Sales: 100 goods, one order. Order totals 185 = 100 + 20 VAT + 65 of cards. The card on (a) is then refunded.
    const giftProduct = await db.product.create({ data: { sku: `RP-G-${run}`, name: `Report gift card ${run}`, type: 'NON_INVENTORY' } })
    const card = (total: number, externalLineItemId: number) => ({ productId: giftProduct.id, sku: giftProduct.sku, description: 'card', total, giftCard: true, externalLineItemId })
    const both = await order({ shopAt: '2011-04-10T10:00:00Z', total: 145, vat: 20, customer: 'Cards', lines: [{ productId: productA.id, sku: productA.sku, description: 'with a card', total: 100 }, card(25, 11)] })
    await order({ shopAt: '2011-04-11T10:00:00Z', total: 40, customer: 'Cards', lines: [card(40, 12)] })
    await refund(both.id, 'GROSS', 25, [{ lineId: lineNamed(both, 'card').id, productId: giftProduct.id, qty: 1, total: 25 }], '2011-04-20T10:00:00Z')
    const April = { dateFrom: '2011-04-01', dateTo: '2011-04-30', pageSize: 500 }
    const aprilSales = await reports.getSalesAnalyticsReport(April)
    near(aprilSales.totals.revenue, 100, 'gift cards: revenue')
    near(aprilSales.totals.netRevenue, 100, 'gift cards: net revenue')
    assert.equal(aprilSales.totals.netRevenueBound, 'exact')
    near(aprilSales.totals.giftCards, 65, 'gift cards sold')
    near(aprilSales.totals.orderTotal, 185, 'gift cards: order totals')
    assert.deepEqual(aprilSales.rows.map((row) => row.label), [`${productA.sku} ${productA.name}`])
    const aprilByCustomer = await reports.getSalesAnalyticsReport({ ...April, groupBy: 'customer' })
    assert.equal(aprilByCustomer.rows[0]!.orderCount, 1)
    const aprilCustomers = await reports.getCustomerAnalyticsReport(April)
    near(aprilCustomers.totals.revenueBase, 100, 'gift cards: customer mix revenue')
    near(aprilCustomers.totals.giftCards, 65, 'gift cards: customer mix, sold')
    assert.equal(aprilCustomers.rows.find((row) => row.customerName === `Cards ${run}`)!.orderCount, 1)
    const aprilReturns = await reports.getReturnsAnalyticsReport(April)
    assert.equal(Number(aprilReturns.totals.refundedQty), 0, 'gift cards: no returned goods')
    near(aprilReturns.totals.giftCardsRefunded, 25, 'gift cards refunded')
    near(aprilReturns.totals.refundedTotal, 25, 'gift cards: all refunds')
    assert.deepEqual((await reports.getReturnsByReasonReport(April)).rows, [])
    const aprilStats = await salesStats.getProductSalesStats('2011-04-01', '2011-04-30')
    near(aprilStats.summary.totalNetRevenue, 100, 'gift cards: statistics revenue')
    near(aprilStats.summary.totalGiftCards, 65, 'gift cards: statistics, sold')
    assert.equal(aprilStats.summary.totalOrders, 1)
    assert.equal(aprilStats.summary.totalQtySold, 1)
    assert.ok(!aprilStats.rows.some((row) => row.productId === giftProduct.id), 'the card is no product sold')
    assert.ok(!(await salesStats.getDetails('2011-04-01', '2011-04-30')).some((row) => row.productId === giftProduct.id), 'details list goods')
    const aprilFront = await dashboard.getDashboardData('custom', 'previous_year', '2011-04-01', '2011-04-30')
    near(aprilFront.kpi.netSalesCurrent, 100, 'gift cards: front page net sales')
    near(aprilFront.kpi.giftCardsCurrent, 65, 'gift cards: front page, sold')
    assert.equal(aprilFront.kpi.ordersCurrent, 1)
    assert.ok(!aprilFront.topProducts.some((row) => row.productId === giftProduct.id), 'no best seller')
    // Gross Margin: the dispatched order's revenue is its goods.
    await db.$transaction(async (tx) => {
      const layer = await tx.costLayer.create({ data: { productId: productA.id, warehouseId: warehouse.id, receivedQty: 1, remainingQty: 0, unitCostBase: 2 } })
      await tx.stockMovement.create({ data: { type: 'SALE_DISPATCH', productId: productA.id, qty: 1, fromWarehouseId: warehouse.id, referenceType: 'SalesOrder', referenceId: both.id, createdAt: at('2011-04-13T10:00:00Z'), cogsEntries: { create: { costLayerId: layer.id, qty: 1, unitCostBase: 2, totalCostBase: 2, createdAt: at('2011-04-13T10:00:00Z') } } } })
    })
    const aprilMargin = await reports.getMarginAnalyticsReport(April)
    near(aprilMargin.totals.revenueBase, 100, 'gift cards: gross margin revenue')
    near(aprilMargin.totals.refundsGrossBasis, 0, 'gift cards: no refund left unsubtracted')

    // ---- The backfill: dry run writes nothing; with apply it writes the shop's date and nothing else.
    await db.salesOrderRefund.update({ where: { id: r4.id }, data: { shopRefundedAt: null, externalRefundId: 990001 } })
    await db.shoppingOrderLink.create({ data: { orderId: o5.id, connector: 'woocommerce', externalOrderId: `${run}-55` } })
    const shop = async () => ({ data: { id: 990001, date_created_gmt: '2011-06-02T09:00:00' } })
    const dry = await backfill.backfillRefundShopDates({ apply: false, fetch: shop, refundIds: [r4.id] })
    assert.equal(dry.written, 0)
    assert.equal(dry.rows[0]!.shopRefundedAt?.toISOString(), '2011-06-02T09:00:00.000Z')
    assert.equal((await db.salesOrderRefund.findUniqueOrThrow({ where: { id: r4.id } })).shopRefundedAt, null)
    const applied = await backfill.backfillRefundShopDates({ apply: true, fetch: shop, refundIds: [r4.id] })
    assert.equal(applied.written, 1)
    const after = await db.salesOrderRefund.findUniqueOrThrow({ where: { id: r4.id } })
    assert.equal(after.shopRefundedAt?.toISOString(), '2011-06-02T09:00:00.000Z')
    assert.equal(after.refundedAt.toISOString(), '2030-01-01T00:00:00.000Z')
  } finally {
    // Cancelled rather than deleted (dispatch evidence is append-only), so that no later run counts them: cancelled orders are not sales.
    await db.salesOrder.updateMany({ where: { id: { in: orderIds } }, data: { status: 'CANCELLED' } })
    await db.salesOrderRefund.updateMany({ where: { orderId: { in: orderIds } }, data: { deletedAt: new Date() } })
    await db.$disconnect()
  }
})
