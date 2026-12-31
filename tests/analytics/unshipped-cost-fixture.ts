/**
 * In-memory order book behind the estimated-cost report tests: just enough of the database for the dashboard and the two profit reports
 * to read orders, what shipped, what was refunded, the product recipes and the cost layers.
 */
export type FakeLine = {
  id: string
  productId: string | null
  qty: number
  totalBase: number
  cogsBase: number | null
  shipped?: Array<{ productId: string; qty: number }>
  /** A line with no product is a fee line (no SKU, no shop line id) unless these say it is goods. */
  sku?: string
  externalLineItemId?: number | null
  wclcFeeKind?: string
  giftCard?: boolean
}
export type FakeOrder = {
  id: string
  lines: FakeLine[]
  createdAt: Date
  currency?: { fxRateToBase: number; totalForeign: number }
  outsideImsFulfilmentAt?: Date | null
  refunds?: Array<{ lineId: string; productId: string | null; qty: number; totalBase: number }>
  refundStatus?: 'NONE' | 'PARTIAL' | 'FULL'
}
export type FakeProduct = { type?: string; components?: Array<{ id: string; qty: number }> }
export type FakeLayer = { productId: string; remainingQty: number; unitCostBase: number; receivedAt?: number }

export const book: { orders: FakeOrder[]; products: Record<string, FakeProduct>; layers: FakeLayer[] } = { orders: [], products: {}, layers: [] }

type Where = { productId?: { in: string[] }; id?: { in: string[] }; remainingQty?: unknown }

function orderRow(order: FakeOrder) {
  return {
    id: order.id, orderNumber: order.id, externalOrderNumber: null, customerName: 'Acme', customerEmail: null, customerId: null, salesRep: null, status: 'PROCESSING',
    createdAt: order.createdAt, outsideImsFulfilmentAt: order.outsideImsFulfilmentAt ?? null, refundStatus: order.refundStatus ?? 'NONE',
    shipments: order.lines.some((l) => l.shipped?.length) ? [{ id: `${order.id}-s` }] : [],
    totalBase: order.lines.reduce((s, l) => s + l.totalBase, 0), subtotalBase: 0, shippingBase: 0, discountAmount: 0,
    fxRateToBase: order.currency?.fxRateToBase ?? 1, pricesIncludeVat: false, taxRatePercent: 0, shoppingLinks: [],
    lines: order.lines.map((l) => ({ id: l.id, productId: l.productId, sku: l.sku ?? l.productId ?? '', description: l.productId ?? l.sku ?? 'fee', externalLineItemId: l.externalLineItemId !== undefined ? l.externalLineItemId : l.productId ? 1 : null, wclcFeeKind: l.wclcFeeKind ?? null, giftCard: l.giftCard ?? null, qty: l.qty, totalBase: l.totalBase, discountAmount: 0, cogsBase: l.cogsBase, taxRate: null })),
    refunds: order.refunds?.length
      ? [{ totalsBasis: 'NET', totalBase: order.refunds.reduce((s, r) => s + r.totalBase, 0), lines: order.refunds.map((r) => ({ salesOrderLineId: r.lineId, productId: r.productId, qty: r.qty, totalBase: r.totalBase })) }]
      : [],
  }
}

const allLines = () => book.orders.flatMap((order) => order.lines.map((line) => ({ order, line })))

export const fakeDb = {
  salesOrder: {
    findMany: async (args: { where?: { createdAt?: { gte?: Date; lt?: Date; lte?: Date }; OR?: unknown; AND?: unknown; status?: { in?: string[] } } }) => {
      if (args.where?.status?.in) return []
      const window = args.where?.createdAt
      return book.orders
        .filter((o) => !window || ((!window.gte || o.createdAt >= window.gte) && (!window.lt || o.createdAt < window.lt) && (!window.lte || o.createdAt <= window.lte)))
        .map(orderRow)
    },
  },
  product: {
    findMany: async (args?: { where?: Where }) => {
      const ids = args?.where?.id?.in ?? Object.keys(book.products)
      return ids.filter((id) => book.products[id]).map((id) => ({
        id, sku: id, name: id, type: book.products[id]!.type ?? 'SIMPLE', lifecycleStatus: 'ACTIVE', stockLevels: [], fulfillmentGraphVersion: 0,
        salesPriceBase: null, salePriceBase: null, stockUnit: 'pcs', barcode: null, mpn: null, weight: null,
        productComponents: (book.products[id]!.components ?? []).map((c) => ({ componentId: c.id, qty: c.qty, component: { sku: c.id, type: book.products[c.id]?.type ?? 'SIMPLE', oversellAllowed: false } })),
      }))
    },
  },
  costLayer: {
    findMany: async (args?: { where?: Where; distinct?: string[] }) => {
      const ids = args?.where?.productId?.in
      let rows = book.layers.filter((l) => !ids || ids.includes(l.productId))
      if (args?.where?.remainingQty) rows = rows.filter((l) => l.remainingQty > 0)
      rows = [...rows].sort((a, b) => (b.receivedAt ?? 0) - (a.receivedAt ?? 0))
      if (args?.distinct) rows = rows.filter((row, i) => rows.findIndex((other) => other.productId === row.productId) === i)
      return rows
    },
  },
  shipmentLine: {
    findMany: async (args: { where: { shipment: { orderId: { in: string[] } } } }) => allLines()
      .filter(({ order }) => args.where.shipment.orderId.in.includes(order.id))
      .flatMap(({ line }) => (line.shipped ?? []).map((s) => ({ lineId: line.id, productId: s.productId, qty: s.qty }))),
  },
  salesOrderLine: {
    findMany: async (args: { where: { id: { in: string[] } } }) => allLines()
      .filter(({ line }) => args.where.id.in.includes(line.id))
      .map(({ line }) => ({ id: line.id, productId: line.productId, fulfillmentRequirements: null })),
  },
  salesOrderRefundLine: {
    findMany: async (args: { where: { refund: { orderId: { in: string[] } } } }) => book.orders
      .filter((o) => args.where.refund.orderId.in.includes(o.id))
      .flatMap((o) => (o.refunds ?? []).map((r, i) => ({
        id: `${o.id}-r${i}`, salesOrderLineId: r.lineId, productId: r.productId, qty: r.qty, refundId: `${o.id}-refund`, bookedUnshippedQty: r.qty,
        refund: { orderId: o.id, returnWarehouseId: null, chargeback: false, accountingRetryRequired: false, returnInTransit: false, externalRefundId: null, inboxAdoptions: [] },
      }))),
  },
  purchaseOrder: { findMany: async () => [] },
  salesOrderRefund: { findMany: async () => [] },
  stockMovement: { findMany: async () => [] },
  returnCaseReceipt: { findMany: async () => [] },
  shoppingSyncLog: { findMany: async () => [] },
  organisation: { findFirst: async () => null },
  // The kit's stock figure on the dashboard and in Product Profitability is worked out from its parts.
  warehouse: { findMany: async () => [] },
  stockLevel: { findMany: async () => [] },
}
