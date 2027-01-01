import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/** Sales Statistics and Product Profitability: goods on a line with no product are sales under "Deleted product". */

mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) } })

type Line = Record<string, unknown> & { id: string; productId: string | null; totalBase: number; taxBase: number | null }

const line = (id: string, productId: string | null, totalBase: number, taxBase: number | null, over: Record<string, unknown> = {}): Line => ({
  id, productId, sku: productId ? `SKU-${productId}` : 'SHOP-ABC', description: productId ? 'Widget' : 'Old part', externalLineItemId: 1,
  wclcFeeKind: null, giftCard: null, qty: 1, totalBase, taxBase, discountAmount: 0, cogsBase: 0, taxRate: null, ...over,
})

function order(totalBase: number, taxBase: number, lines: Line[], refunds: unknown[] = []) {
  return {
    id: 'o1', totalBase, taxBase, shippingBase: 0, discountAmount: 0, fxRateToBase: 1, pricesIncludeVat: false, taxRatePercent: 0.2,
    storeCreditForeign: 0, storeCreditAssessment: null, customerName: 'Acme', salesRep: null, shoppingLinks: [], refundStatus: null,
    outsideImsFulfilmentAt: null, shipments: [{ id: 's1' }], createdAt: new Date(), externalCreatedAt: null,
    status: 'COMPLETED', orderNumber: 'SO-1', externalOrderNumber: null, invoiceNumber: 'INV-1', accountingInvoiceId: null, invoicedAt: new Date(),
    paidAt: null, paymentRemovedForeign: null, paymentRemovals: [], payments: [], currency: 'GBP', totalForeign: totalBase,
    lines, refunds,
  }
}

let ORDERS: ReturnType<typeof order>[] = []
const product = (id: string) => ({ id, sku: `SKU-${id}`, name: 'Widget', type: 'SIMPLE', stockUnit: 'pcs', barcode: null, mpn: null, weight: null, salesPriceBase: null, salePriceBase: null, lifecycleStatus: 'ACTIVE', stockLevels: [] })

mock.module('@/lib/db', {
  namedExports: {
    db: {
      salesOrder: { findMany: async () => ORDERS },
      product: { findMany: async () => [product('p1'), product('p2')] },
      organisation: { findFirst: async () => null },
      costLayer: { findMany: async () => [] },
    },
  },
})

const stats = async () => (await import('@/app/actions/sales-stats')).getProductSalesStats()
const profitability = async () => (await import('@/app/actions/product-profitability')).getProductProfitability()

const DELETED = 'deleted:Old part'
const fee = line('fee', null, 15, 0, { sku: null, description: 'EU Import Duty', externalLineItemId: null })

test('goods on an unlinked line with a real SKU have a "Deleted product" row, and rows and totals are the order\'s goods', async () => {
  ORDERS = [order(195, 30, [line('a', 'p1', 100, 20), line('b', null, 50, 10), fee])]
  const { rows, summary } = await stats()
  assert.deepEqual(rows.map((r) => [r.productId, r.sku, r.name, r.netRevenue, r.qtySold]), [['p1', 'SKU-p1', 'Widget', 100, 1], [DELETED, '', 'Deleted product: Old part', 50, 1]])
  assert.equal(summary.totalNetRevenue, 150)
  assert.equal(summary.totalDutyAndFees, 15)

  const report = await profitability()
  const unlinked = report.rows.find((r) => r.productId === DELETED)
  assert.equal(unlinked?.name, 'Deleted product: Old part')
  assert.equal(unlinked?.currentFy.revenue, 50)
  assert.equal(report.summary.currentFy.revenue, 150)
})

test('the invoice lines: an unlinked goods line reads "Deleted product"; a duty line and an unlinked gift card line keep their names', async () => {
  ORDERS = [order(220, 30, [line('b', null, 50, 10), fee, line('card', null, 25, 0, { giftCard: true, description: 'Gift card' })])]
  const rows = await (await import('@/app/actions/sales-stats')).getInvoiceStats()
  assert.deepEqual(rows.map((r) => [r.sku, r.productName]), [['', 'Deleted product: Old part'], ['', 'EU Import Duty'], ['SHOP-ABC', 'Gift card']])
})
