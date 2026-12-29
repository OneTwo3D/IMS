/**
 * WHEN GOODS ARRIVED, for reports only.
 *
 * `PurchaseReceipt.receivedAt` is when IMS booked the receipt, and accounting reads it. A receipt copied from another system is booked later than
 * the goods arrived; `arrivedAt` holds that real instant (NULL for every receipt booked directly in IMS). Only reports read `arrivedAt`.
 */

export type ArrivalReceipt = {
  receivedAt: Date
  arrivedAt?: Date | null
  lines?: ReadonlyArray<{ qtyReceived: unknown; qtyReplacement?: unknown }>
}

export const ORDER_ARRIVAL_RECEIPT_SELECT = {
  receivedAt: true,
  arrivedAt: true,
  lines: { select: { qtyReceived: true, qtyReplacement: true } },
} as const

export function receiptArrivalDate(receipt: { receivedAt: Date; arrivedAt?: Date | null }): Date {
  return receipt.arrivedAt ?? receipt.receivedAt
}

/** A receipt of supplier replacements only is not a delivery of the order. */
function broughtOrderedUnits(receipt: ArrivalReceipt): boolean {
  if (!receipt.lines || receipt.lines.length === 0) return true
  return receipt.lines.some((line) => Number(line.qtyReceived) > Number(line.qtyReplacement ?? 0))
}

/**
 * The day an order's goods were in. An order IMS marked received keeps that date unless a receipt says the goods arrived at another time; an order
 * closed short (no received date) is dated by its last delivery. NULL: nothing to measure.
 */
export function orderArrivalDate(order: { status: string; receivedAt: Date | null; receipts?: ReadonlyArray<ArrivalReceipt> }): Date | null {
  const deliveries = (order.receipts ?? []).filter(broughtOrderedUnits)
  const latest = deliveries.reduce<Date | null>((max, receipt) => {
    const at = receiptArrivalDate(receipt)
    return !max || at.getTime() > max.getTime() ? at : max
  }, null)
  if (order.receivedAt) return deliveries.some((receipt) => receipt.arrivedAt) ? latest : order.receivedAt
  return order.status === 'CLOSED' ? latest : null
}
