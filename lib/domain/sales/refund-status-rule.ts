/**
 * The part of the refund rules that depends on the order's status alone, shared by the refund service and the order page
 * (which cannot import the database side).
 */

export const CANCELLED_REFUND_REFUSAL = 'Cannot refund a cancelled order'

/**
 * An operator-typed refund needs a booked sale. A DRAFT never has one. A PENDING_PAYMENT order is refused only while it carries no recorded payment, receipt (`paidAt`) or invoice:
 * `addPayment` never moves an order's status, so a confirmed order can hold real money while still PENDING_PAYMENT, and that money must stay refundable (cancelling it would be terminal and unrefundable).
 */
export function manualRefundStatusRefusal(
  status: string,
  booked: { hasPayment: boolean; hasInvoice?: boolean; paidAt?: Date | null } = { hasPayment: false },
): string | null {
  if (status === 'DRAFT') return 'A draft order has not been booked, so it cannot be refunded. Delete the draft instead.'
  if (status === 'PENDING_PAYMENT' && !booked.hasPayment && !booked.hasInvoice && !booked.paidAt) {
    return 'This order is still waiting for payment and has no recorded payment or receipt, so there is nothing to refund. Delete the order if it was created in error; if a payment has been received, record it first.'
  }
  return null
}

/** Whether the server would accept an operator refund of an order in this status (with no payment facts to hand). */
export function statusAcceptsManualRefund(status: string): boolean {
  return status !== 'CANCELLED' && manualRefundStatusRefusal(status) === null
}
