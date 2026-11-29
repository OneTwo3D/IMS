/**
 * NO-REFUND CLOSE OF A PARTLY SHIPPED ORDER WHOSE INVOICE IS GONE.
 *
 * An unpaid order whose revenue was deferred from its invoice (`INVOICE` basis) and whose invoice was then deleted in IMS or
 * voided in Xero has no document left to credit. If part of it already shipped, IMS refuses to cancel it (a dispatched
 * shipment is an irreversible fact) and a refund would credit an invoice that no longer exists, so before this action the
 * unshipped remainder kept its reservation and its Allocated Inventory debit for good. The owner's ruling: close it with NO
 * refund, status COMPLETED, releasing the reservation.
 *
 * This module is the ONE definition of who may be closed that way, as a pure function over facts the caller read under the order
 * lock (the action) or without it (the page, to decide whether to show the button). Nothing here reads the database.
 */

/** Statuses a partly shipped order can be closed from. A held order is released first; a finished one is not partly shipped. */
export const NO_REFUND_CLOSE_FROM_STATUSES: ReadonlySet<string> = new Set(['PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING'])

export type NoRefundCloseFacts = {
  status: string
  archived: boolean
  refundStatus: string
  /** `isInvoiceGoneDeferral` of the order's deferral columns. */
  invoiceGone: boolean
  /** The order's warehouse push link, if any (state and whether the warehouse holds an order for it). */
  wmsLink: { state: string; externalOrderId: string | null } | null
  /** Every shipment of the order. */
  shipments: ReadonlyArray<{ status: string; shipmentJournalDate: Date | string | null }>
}

export type NoRefundCloseAssessment = { eligible: true } | { eligible: false; reason: string }

/** Marker on the activity row the close writes: a repeated close of an already-closed order is recognised by it. */
export const NO_REFUND_CLOSE_ACTION = 'closed_without_refund_invoice_gone'

export function assessNoRefundClose(facts: NoRefundCloseFacts): NoRefundCloseAssessment {
  if (facts.archived) return { eligible: false, reason: 'This order is archived; unarchive it before closing it.' }
  if (!NO_REFUND_CLOSE_FROM_STATUSES.has(facts.status)) {
    return {
      eligible: false,
      reason: facts.status === 'ON_HOLD'
        ? 'This order is on hold. Release the hold first, then close it.'
        : `This order is ${facts.status}; only a partly shipped order that is still being fulfilled can be closed without a refund.`,
    }
  }
  if (!facts.invoiceGone) {
    return {
      eligible: false,
      reason: 'Closing without a refund is only for an order whose accounting invoice has been voided or deleted. This order\'s invoice still stands (or was never deferred from), so credit it with a refund instead.',
    }
  }
  if (facts.refundStatus === 'FULL') return { eligible: false, reason: 'This order has already been refunded in full.' }
  const dispatched = facts.shipments.filter((shipment) => shipment.status === 'SHIPPED')
  if (dispatched.length === 0) return { eligible: false, reason: 'Nothing on this order has shipped yet, so it can be cancelled instead (no refund needed once the invoice is gone).' }
  if (dispatched.some((shipment) => shipment.shipmentJournalDate == null)) {
    return { eligible: false, reason: 'A shipment of this order has been dispatched but its accounting has not been journaled yet. Close the order after the daily accounting run has journaled that shipment.' }
  }
  if (facts.shipments.some((shipment) => shipment.status === 'PICKING' || shipment.status === 'PACKED')) {
    return { eligible: false, reason: 'A shipment of this order is being picked or packed. Dispatch it, or reopen it for repack and discard it, then close the order.' }
  }
  if (facts.wmsLink && WMS_LINK_STATES_WITHOUT_LIVE_ORDER.has(facts.wmsLink.state) === false) {
    return {
      eligible: false,
      reason: 'The warehouse still holds an order for this one, and the part that has not been despatched would stay live there. Cancel the remainder at the warehouse first (or let the warehouse finish it), then close the order here.',
    }
  }
  return { eligible: true }
}

/** Push-link states that leave NO live warehouse order behind: cancelled there, never created (payload invalid), or dead-lettered with no warehouse id. */
const WMS_LINK_STATES_WITHOUT_LIVE_ORDER: ReadonlySet<string> = new Set(['CANCELLED', 'VALIDATION_FAILED', 'DEAD_LETTER'])
