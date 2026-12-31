import { componentsStillToShip, estimateOrderCost, type OrderCostEstimate, type UnshippedCostLine } from '@/lib/analytics/unshipped-cost'
import { loadCurrentUnitCosts } from '@/lib/domain/inventory/reorder-forecast-money-loader'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { isFeeLine } from '@/lib/domain/sales/order-figures'
import { loadRefundedUnitsByOrderLine } from '@/lib/domain/sales/refund-demand-netting'
import type { FeeLineCandidate } from '@/lib/domain/wms/mirrored-fee-line'
import { lineFulfillmentRequirements } from '@/lib/products/fulfillment-requirement-snapshot'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'

const IN_BATCH = 5000

export type EstimateOrder = {
  id: string
  refundStatus?: string | null
  /** `cogsBase` is a cost already booked; a line with no product is told apart (fee or goods) as `isFeeLine` reads it, so select those columns. */
  lines: ReadonlyArray<FeeLineCandidate & { id?: string; productId: string | null; qty: unknown; cogsBase?: unknown }>
}

type Line = { id: string; orderId: string; productId: string; qty: unknown }

type Client = {
  shipmentLine?: { findMany: (args: unknown) => Promise<Array<{ lineId: string; productId: string; qty: unknown }>> }
  salesOrderLine?: { findMany: (args: unknown) => Promise<Array<{ id: string; fulfillmentRequirements: unknown }>> }
}

function chunks<T>(values: T[]): T[][] {
  return Array.from({ length: Math.ceil(values.length / IN_BATCH) }, (_, i) => values.slice(i * IN_BATCH, (i + 1) * IN_BATCH))
}

/**
 * The estimated cost of what the given orders still have to ship (see lib/analytics/unshipped-cost.ts). Orders with nothing left
 * to send are absent from the result. An order owing goods on a line with no product and no booked cost is `unknown`. Pass only
 * orders whose figures are shown, historical ones excluded, gift card lines removed. Read-only, and read in batches: one read of
 * what shipped, then, for unshipped and unlinked lines only, refunds, recipes and cost layers. No query per order or product. A
 * client that cannot read shipments (a report fixture) means no estimates.
 */
export async function loadUnshippedCostEstimates(orders: ReadonlyArray<EstimateOrder>, client?: unknown): Promise<Map<string, OrderCostEstimate>> {
  const estimates = new Map<string, OrderCostEstimate>()
  // Imported lazily: see loadOwedDespatchOrderIds.
  const reader = (client ?? (await import('@/lib/db')).db) as Client
  if (!reader.shipmentLine || !reader.salesOrderLine) return estimates
  // A fully refunded order has no demand left (as allocation has it).
  const open = orders.filter((order) => order.refundStatus !== 'FULL')
  const lines: Line[] = open.flatMap((order) => order.lines.flatMap((line) => (line.id && line.productId
    ? [{ id: line.id, orderId: order.id, productId: line.productId, qty: line.qty }]
    : [])))
  // Goods with no linked product (a shop product since deleted): nothing says what they cost. Duty and fee lines are not goods.
  const unlinked = open.flatMap((order) => order.lines.flatMap((line) => (line.id && !line.productId && line.cogsBase == null && !isFeeLine(line)
    ? [{ id: line.id, orderId: order.id, productId: null, qty: line.qty }]
    : [])))
  if (lines.length === 0 && unlinked.length === 0) return estimates

  const shipped = new Map<string, Map<string, Decimal>>()
  for (const orderIds of chunks([...new Set(lines.map((line) => line.orderId))])) {
    for (const row of await reader.shipmentLine.findMany({
      where: { shipment: { status: 'SHIPPED', orderId: { in: orderIds } } },
      select: { lineId: true, productId: true, qty: true },
    })) {
      const byProduct = shipped.get(row.lineId) ?? new Map<string, Decimal>()
      byProduct.set(row.productId, (byProduct.get(row.productId) ?? toDecimal(0)).add(toDecimal(row.qty as never)))
      shipped.set(row.lineId, byProduct)
    }
  }
  // Dispatched in full as its own product: nothing to work out.
  const unshipped = lines.filter((line) => !shipped.get(line.id)?.get(line.productId)?.gte(toDecimal(line.qty as never)))
  if (unshipped.length === 0 && unlinked.length === 0) return estimates

  const refunded = await loadRefundedUnitsByOrderLine(reader, [...unshipped, ...unlinked])
  for (const line of unlinked) {
    if (toDecimal(line.qty as never).gt(refunded.get(line.id) ?? 0)) estimates.set(line.orderId, { kind: 'unknown' })
  }
  // Nothing owed on any of them: no recipes or costs to read.
  if (unshipped.every((line) => toDecimal(line.qty as never).lte(refunded.get(line.id) ?? 0))) return estimates

  const snapshots = new Map<string, unknown>()
  for (const ids of chunks(unshipped.map((line) => line.id))) {
    for (const row of await reader.salesOrderLine.findMany({ where: { id: { in: ids } }, select: { id: true, fulfillmentRequirements: true } })) {
      snapshots.set(row.id, row.fulfillmentRequirements)
    }
  }
  const graph = await loadFulfillmentProductGraph(reader as never, unshipped.map((line) => line.productId))
  const byOrder = new Map<string, UnshippedCostLine[]>()
  for (const line of unshipped) {
    // Holds no stock: no cost, as after despatch.
    if (graph.get(line.productId)?.type === 'NON_INVENTORY') continue
    let requirements: UnshippedCostLine['requirements'] = null
    try {
      requirements = lineFulfillmentRequirements({ id: line.id, productId: line.productId, fulfillmentRequirements: snapshots.get(line.id) }, graph)
    } catch (error) {
      console.error(`[unshipped-cost] could not read what order line ${line.id} needs`, error)
    }
    const entry = byOrder.get(line.orderId) ?? []
    entry.push({ id: line.id, qty: line.qty as never, refundedUnits: refunded.get(line.id) ?? 0, requirements, shipped: shipped.get(line.id) ?? new Map() })
    byOrder.set(line.orderId, entry)
  }

  const productIds = [...new Set([...byOrder.values()].flat().flatMap((line) => [...componentsStillToShip(line).keys()]))]
  const unitCosts = await loadCurrentUnitCosts(productIds, reader)
  for (const [orderId, orderLines] of byOrder) {
    const estimate = estimateOrderCost(orderLines, unitCosts)
    // Already unknown for an unlinked line: an estimate of the other lines does not change that.
    if (estimate && !estimates.has(orderId)) estimates.set(orderId, estimate)
  }
  return estimates
}
