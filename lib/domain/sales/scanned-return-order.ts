import { readLiveCaseReceipts } from '@/lib/domain/returns/case-receipts'
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'
import { parseClearedLines } from '@/lib/domain/inventory/return-parcel-ledger'
import { lineFulfillmentRequirementQuantities } from '@/lib/products/fulfillment-requirement-snapshot'

/** The order behind an RMA, and per shipped product what went out and what is already booked back. No customer data is read. */

/** `RMA184914`, `rma 184914`, `rma-184914`, `184914` and `#184914` name the same shop order. */
export function shopOrderNumberFromRma(rma: string): string {
  return rma.trim().replace(/^rma[\s\-_#:.]*/i, '').replace(/^#/, '').trim()
}

export const SCANNED_ORDER_SELECT = {
  id: true,
  orderNumber: true,
  externalOrderNumber: true,
  status: true,
  refundStatus: true,
  createdAt: true,
} as const

export type ScannedOrder = Prisma.SalesOrderGetPayload<{ select: typeof SCANNED_ORDER_SELECT }>

/** The shop order number: the storefront's when there is one, else the IMS's own. */
export function shopOrderNumber(order: { id: string; orderNumber: string | null; externalOrderNumber: string | null }): string {
  return order.externalOrderNumber || order.orderNumber || order.id
}

/** Every order (at most two: enough to know it is ambiguous) whose shop order number is this. */
export async function findOrdersByShopNumber(client: Pick<Prisma.TransactionClient, 'salesOrder'>, number: string): Promise<ScannedOrder[]> {
  if (!number) return []
  const same = { equals: number, mode: 'insensitive' as const }
  return client.salesOrder.findMany({
    where: {
      OR: [
        { externalOrderNumber: same },
        { AND: [{ OR: [{ externalOrderNumber: null }, { externalOrderNumber: '' }] }, { orderNumber: same }] },
      ],
    },
    select: SCANNED_ORDER_SELECT,
    orderBy: { id: 'asc' },
    take: 2,
  })
}

export type ReturnQuantities = {
  /** Units that left, per stocked product (a kit's components). */
  shipped: Decimal
  /** Units already booked back into stock by returns-inbox restocks and refunds, each physical unit once. */
  returned: Decimal
  /** Units a refund booked back itself (all of them are in `returned`). */
  restockedByRefund: Decimal
  /** Units returns-inbox restocks booked back (not refunds), per warehouse they were booked into. */
  arrivedByWarehouse: ReadonlyMap<string, Decimal>
}

const SHIPPED_STATUSES = ['SHIPPED', 'COMPLETED', 'DELIVERED']

async function loadShipped(client: Prisma.TransactionClient, orderId: string, status: string): Promise<Map<string, Decimal>> {
  const shipped = new Map<string, Decimal>()
  const add = (productId: string, qty: DecimalInput) => shipped.set(productId, (shipped.get(productId) ?? toDecimal(0)).add(toDecimal(qty)))
  const shipmentLines = await client.shipmentLine.findMany({
    where: { shipment: { orderId, status: 'SHIPPED' } },
    select: { productId: true, qty: true },
  })
  for (const line of shipmentLines) add(line.productId, line.qty)
  // An order shipped with no shipment record (older imports): its own lines, kits resolved to what they ship as.
  if (shipmentLines.length === 0 && SHIPPED_STATUSES.includes(status)) {
    const lines = await client.salesOrderLine.findMany({
      where: { orderId, productId: { not: null } },
      select: { id: true, productId: true, qty: true, fulfillmentRequirements: true },
    })
    const graph = await loadFulfillmentProductGraph(client, lines.flatMap((line) => (line.productId ? [line.productId] : [])))
    for (const line of lines) {
      for (const [productId, qty] of lineFulfillmentRequirementQuantities(line, line.qty, graph)) add(productId, qty)
    }
  }
  if (shipped.size === 0) return shipped
  // A service or fee product holds no stock, so it can neither ship nor come back.
  const untracked = await client.product.findMany({ where: { id: { in: [...shipped.keys()] }, type: 'NON_INVENTORY' }, select: { id: true } })
  for (const product of untracked) shipped.delete(product.id)
  for (const [productId, qty] of shipped) if (!qty.gt(0)) shipped.delete(productId)
  return shipped
}

/**
 * Per product of the order. `returned` counts physical units that are booked back, each once, however the documents overlap:
 *   - an arrival received against a refund's return expectation is that returns-inbox row's stock movement;
 *   - a refund that adopted an inbox row books no movement of its own;
 *   - a refund that restocked itself AFTER the arrival was booked, without adopting it (the in-transit switch off, or an arrival covering only part
 *     of the refund), booked the same units a second time: that many are not counted again. (The IMS's stock does hold them twice.)
 */
export async function loadReturnQuantities(
  client: Prisma.TransactionClient,
  order: { id: string; status: string },
  /** Goods booked in on a return case are back too. Left out only by the case booking itself, which counts them unit by unit. */
  options: { includeCaseReceipts?: boolean } = {},
): Promise<Map<string, ReturnQuantities>> {
  const shipped = await loadShipped(client, order.id, order.status)
  const zero = toDecimal(0)
  const none = (): Map<string, Decimal> => new Map()
  const result = new Map<string, ReturnQuantities>([...shipped].map(([productId, qty]) => [productId, { shipped: qty, returned: zero, restockedByRefund: zero, arrivedByWarehouse: none() }]))
  for (const receipt of options.includeCaseReceipts === false ? [] : await readLiveCaseReceipts(client, order.id)) {
    const entry = result.get(receipt.productId) ?? { shipped: zero, returned: zero, restockedByRefund: zero, arrivedByWarehouse: none() }
    result.set(receipt.productId, { ...entry, returned: entry.returned.add(receipt.qty) })
  }
  const rows = await client.wmsReturnsInbox.findMany({ where: { orderId: order.id }, select: { id: true, clearedLines: true } })
  const refunds = await client.salesOrderRefund.findMany({ where: { orderId: order.id, deletedAt: null }, select: { id: true, createdAt: true } })
  if (rows.length === 0 && refunds.length === 0) return result
  const movements = await client.stockMovement.findMany({
    where: {
      type: 'RETURN_INBOUND',
      OR: [
        { referenceType: 'WmsReturnsInbox', referenceId: { in: rows.map((row) => row.id) } },
        { referenceType: 'SalesOrderRefund', referenceId: { in: refunds.map((refund) => refund.id) } },
      ],
    },
    select: { productId: true, qty: true, referenceType: true, referenceId: true, createdAt: true, toWarehouseId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
  // Units of an arrival that cleared a return document belong to that document's refund, so no other refund can have booked them again.
  const cleared = new Map(rows.map((row) => [row.id, (parseClearedLines(row.clearedLines) ?? []).reduce((sum, pin) => sum.add(toDecimal(pin.qty)), zero)]))
  const arrivals: Array<{ productId: string; at: Date; free: Decimal }> = []
  const byRefund = new Map<string, Array<{ productId: string; qty: Decimal }>>()
  for (const movement of movements) {
    const qty = toDecimal(movement.qty)
    const entry = result.get(movement.productId) ?? { shipped: zero, returned: zero, restockedByRefund: zero, arrivedByWarehouse: none() }
    const fromRefund = movement.referenceType === 'SalesOrderRefund'
    const arrivedByWarehouse = new Map(entry.arrivedByWarehouse)
    if (!fromRefund && movement.toWarehouseId) arrivedByWarehouse.set(movement.toWarehouseId, (arrivedByWarehouse.get(movement.toWarehouseId) ?? zero).add(qty))
    result.set(movement.productId, {
      arrivedByWarehouse,
      shipped: entry.shipped,
      returned: entry.returned.add(qty),
      restockedByRefund: fromRefund ? entry.restockedByRefund.add(qty) : entry.restockedByRefund,
    })
    const referenceId = movement.referenceId ?? ''
    if (fromRefund) {
      byRefund.set(referenceId, [...(byRefund.get(referenceId) ?? []), { productId: movement.productId, qty }])
    } else {
      const pinned = cleared.get(referenceId) ?? zero
      const used = pinned.lt(qty) ? pinned : qty
      cleared.set(referenceId, pinned.sub(used))
      arrivals.push({ productId: movement.productId, at: movement.createdAt, free: qty.sub(used) })
    }
  }
  for (const refund of [...refunds].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    for (const booked of byRefund.get(refund.id) ?? []) {
      let left = booked.qty
      for (const arrival of arrivals) {
        if (arrival.productId !== booked.productId || arrival.at.getTime() >= refund.createdAt.getTime() || !left.gt(0) || !arrival.free.gt(0)) continue
        const twice = arrival.free.lt(left) ? arrival.free : left
        arrival.free = arrival.free.sub(twice)
        left = left.sub(twice)
        const entry = result.get(booked.productId)!
        result.set(booked.productId, { ...entry, returned: entry.returned.sub(twice) })
      }
    }
  }
  return result
}

/** What may still come back: shipped less booked back, never below zero. */
export function stillOut(quantities: ReturnQuantities | undefined): Decimal {
  if (!quantities) return toDecimal(0)
  const left = quantities.shipped.sub(quantities.returned)
  return left.gt(0) ? left : toDecimal(0)
}
