/**
 * Fulfilment summary for a sales order, DERIVED from the shipments it already has.
 *
 * The lifecycle status stays ALLOCATED while parcels are picked, packed and even partly dispatched
 * (the shipment, not the order, carries those states), so the status badge alone hid what is waiting
 * on whom. This reads the shipment statuses only; it adds no stored state.
 */

export type FulfilmentTone = 'ready' | 'picking' | 'packed' | 'partial' | 'dispatched'

export type FulfilmentSummary = { label: string; tone: FulfilmentTone }

/** Order statuses in which the order status itself under-reports what the shipments are doing. */
const SUMMARISED_ORDER_STATUSES: ReadonlySet<string> = new Set(['ALLOCATED', 'PICKING', 'PACKING'])

export function summariseFulfilment(
  orderStatus: string,
  shipmentStatuses: readonly string[],
  /**
   * Units still owed on the order (ordered - refunded - shipped, from `findOrderShipmentShortfall`),
   * or null when not computed. It matters only once every parcel has left: a shipped parcel is not a
   * fully dispatched order when ordered units were never put on a shipment.
   */
  outstandingQty: number | null = null,
): FulfilmentSummary | null {
  if (!SUMMARISED_ORDER_STATUSES.has(orderStatus)) return null
  const total = shipmentStatuses.length
  if (total === 0) return null
  const count = (status: string) => shipmentStatuses.filter((s) => s === status).length
  const shipped = count('SHIPPED')
  const packed = count('PACKED')
  const picking = count('PICKING')

  if (shipped === total) {
    if (outstandingQty === null) return { label: `All ${total} parcels dispatched`, tone: 'dispatched' }
    if (outstandingQty > 0) return { label: `Partially shipped — ${outstandingQty} still to ship`, tone: 'partial' }
    return { label: `Dispatched ${shipped}/${total} parcels`, tone: 'dispatched' }
  }
  if (shipped > 0) return { label: `Partially shipped ${shipped}/${total}`, tone: 'partial' }
  if (packed === total) return { label: 'Packed — ready to ship', tone: 'packed' }
  if (picking > 0) return { label: `Picking (${picking} of ${total} parcels)`, tone: 'picking' }
  if (packed > 0) return { label: `Packed ${packed} of ${total} parcels`, tone: 'packed' }
  return { label: total === 1 ? 'Ready to pick' : `Ready to pick (${total} parcels)`, tone: 'ready' }
}

/**
 * The units an order still owes, for operator texts. A kit line has one shortfall entry per component, in component
 * units, so it is named once and without a number (a component count is not a number of kits).
 */
export function describeOwedUnits(shortfall: ReadonlyArray<{ lineId: string; label: string; outstandingQty: number }>): string {
  const byLine = new Map<string, { label: string; quantities: number[] }>()
  for (const entry of shortfall) {
    const line = byLine.get(entry.lineId) ?? { label: entry.label, quantities: [] }
    line.quantities.push(entry.outstandingQty)
    byLine.set(entry.lineId, line)
  }
  return [...byLine.values()]
    .map((line) => `${line.label} (${line.quantities.length === 1 ? `${line.quantities[0]} outstanding` : 'kit parts outstanding'})`)
    .join(', ')
}

export function owedUnitsRefusal(shortfall: Parameters<typeof describeOwedUnits>[0]): string {
  return `This order still owes units that have not shipped: ${describeOwedUnits(shortfall)}. `
    + 'Ship them (Create Shipments), or refund them if they will not be sent. Then mark the order as shipped.'
}

/** Order statuses in which parcels are being worked: a partly shipped order waits in one of these. */
const IN_FULFILMENT = SUMMARISED_ORDER_STATUSES

/** Whether the order page offers Refund. */
export function canRefundOrder(input: {
  status: string
  refundStatus: string
  partlyShipped: boolean
  exchangeOffered: boolean
}): boolean {
  if (input.refundStatus === 'PARTIAL' || input.exchangeOffered) return true
  if (input.refundStatus === 'FULL') return false
  if (['SHIPPED', 'COMPLETED', 'DELIVERED'].includes(input.status)) return true
  return input.partlyShipped && IN_FULFILMENT.has(input.status)
}

/**
 * Whether the order page offers "Mark as shipped": every parcel has left, nothing is still owed, and the order has not
 * moved on by itself (the units that were never sent were refunded after the last despatch).
 */
export function canMarkShipped(input: {
  status: string
  shipmentStatuses: readonly string[]
  outstandingQty: number | null
}): boolean {
  return IN_FULFILMENT.has(input.status)
    && input.shipmentStatuses.length > 0
    && input.shipmentStatuses.every((status) => status === 'SHIPPED')
    && input.outstandingQty === 0
}

export const FULFILMENT_TONE_CLASS: Record<FulfilmentTone, string> = {
  ready: 'bg-yellow-100 text-yellow-800 border-yellow-200 dark:bg-yellow-900 dark:text-yellow-200',
  picking: 'bg-blue-100 text-blue-800 border-blue-200 dark:bg-blue-900 dark:text-blue-200',
  packed: 'bg-indigo-100 text-indigo-800 border-indigo-200 dark:bg-indigo-900 dark:text-indigo-200',
  partial: 'bg-purple-100 text-purple-800 border-purple-200 dark:bg-purple-900 dark:text-purple-200',
  dispatched: 'bg-green-100 text-green-800 border-green-200 dark:bg-green-900 dark:text-green-200',
}
