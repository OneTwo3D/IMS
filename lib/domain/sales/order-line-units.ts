/** The Shipped and Returned columns of the order page's line table. Import-free: client components use it. */

/**
 * Units of one line that have shipped: what its shipments cover. An order marked shipped with no shipment recorded at all
 * (an imported one) shows the ordered quantity.
 */
export function shippedUnitsOfLine(input: { coveredByShipments: number; anyShippedShipment: boolean; orderStatus: string; ordered: number }): number {
  if (input.anyShippedShipment) return Number(Math.min(input.ordered, input.coveredByShipments).toFixed(4))
  return ['SHIPPED', 'COMPLETED', 'DELIVERED'].includes(input.orderStatus) ? input.ordered : 0
}

/**
 * Units refunded against one order line. A refund line that names no order line counts for the line of its product only when
 * the order has just one such line: otherwise which line it was is not recorded.
 */
export function returnedUnitsOfLine(
  line: { id: string; productId: string | null },
  orderLines: ReadonlyArray<{ id: string; productId: string | null }>,
  refunds: ReadonlyArray<{ lines: ReadonlyArray<{ salesOrderLineId: string | null; productId: string | null; qty: number }> }>,
): number {
  const onlyLineOfProduct = line.productId !== null && orderLines.filter((other) => other.productId === line.productId).length === 1
  return refunds.reduce((sum, refund) => sum + refund.lines.reduce((units, refunded) => {
    const ofThisLine = refunded.salesOrderLineId
      ? refunded.salesOrderLineId === line.id
      : onlyLineOfProduct && refunded.productId === line.productId
    return ofThisLine ? units + refunded.qty : units
  }, 0), 0)
}
