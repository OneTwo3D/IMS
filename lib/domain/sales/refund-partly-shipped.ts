import { loadNettedRefundLines } from '@/lib/domain/sales/refund-demand-netting'
import { calculateCoverageByLine } from '@/lib/products/fulfillment-coverage'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'
import { lineFulfillmentRequirements } from '@/lib/products/fulfillment-requirement-snapshot'

type Reader = {
  shipmentLine: { findMany: (args: never) => Promise<Array<{ lineId: string; productId: string; qty: unknown }>> }
  salesOrderLine: { findMany: (args: never) => Promise<Array<{ id: string; productId: string | null; qty: unknown; fulfillmentRequirements: unknown; product: { type: string } | null }>> }
  salesOrderRefundLine: { findMany: (args: never) => Promise<Array<{ id: string; bookedUnshippedQty: unknown }>> }
}

/**
 * PARTLY SHIPPED, as the refund question means it: something has been dispatched AND some units are still to send (ordered,
 * less the units refunds cancelled, less the units dispatched). Services and lines with no product never ship. When the
 * rest cannot be counted (an unreadable recipe) the order counts as partly shipped: asking is the safe side.
 */
export async function isOrderPartlyShipped(client: unknown, orderId: string): Promise<boolean> {
  const reader = client as Reader
  const shipped = await reader.shipmentLine.findMany({
    where: { shipment: { orderId, status: 'SHIPPED' } },
    select: { lineId: true, productId: true, qty: true },
  } as never)
  if (shipped.length === 0) return false
  try {
    const lines = (await reader.salesOrderLine.findMany({
      where: { orderId },
      select: { id: true, productId: true, qty: true, fulfillmentRequirements: true, product: { select: { type: true } } },
    } as never)).filter((line) => line.productId && line.product?.type !== 'NON_INVENTORY')
    const graph = await loadFulfillmentProductGraph(client as never, lines.map((line) => line.productId as string))
    const coverage = calculateCoverageByLine(
      new Map(lines.map((line) => [line.id, lineFulfillmentRequirements({ id: line.id, productId: line.productId, fulfillmentRequirements: line.fulfillmentRequirements }, graph)
        .map((requirement) => ({ productId: requirement.productId, factor: requirement.factor.toNumber() }))])),
      shipped.map((row) => ({ lineId: row.lineId, productId: row.productId, qty: Number(row.qty) })),
    )
    const cancelled = new Map<string, number>()
    const netted = await loadNettedRefundLines(client, { refund: { orderId, deletedAt: null } })
    // A restock still IN TRANSIT has proven nothing back yet, so netting keeps its returned (shipped) units in the quantity.
    // Those cancelled nothing: only the units it was booked against as unshipped did (none recorded: ask, the safe side).
    const inTransit = netted.filter((row) => row.refund.returnInTransit && row.refund.returnWarehouseId && !row.refund.chargeback)
    const unshippedInTransit = new Map(inTransit.length === 0 ? [] : (await reader.salesOrderRefundLine.findMany({
      where: { id: { in: inTransit.map((row) => row.id) } },
      select: { id: true, bookedUnshippedQty: true },
    } as never)).map((row) => [row.id, Number(row.bookedUnshippedQty ?? 0)]))
    for (const row of netted) {
      if (!row.salesOrderLineId) continue
      const units = Math.min(Number(row.qty), unshippedInTransit.get(row.id) ?? Number.POSITIVE_INFINITY)
      cancelled.set(row.salesOrderLineId, (cancelled.get(row.salesOrderLineId) ?? 0) + units)
    }
    return lines.some((line) => Number(line.qty) - (cancelled.get(line.id) ?? 0) - (coverage.get(line.id) ?? 0) > 1e-6)
  } catch (error) {
    console.error(`[refund-partly-shipped] could not count what order ${orderId} still has to send`, error)
    return true
  }
}
