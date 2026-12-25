/**
 * A REFUND CAN WAIT FOR ITS PAYMENT. A refund that was asked to wait (SalesOrderRefund.paymentState = WAITING) has its stock side posted at once
 * (DR Inventory / CR Allocated Inventory) but its money is not yet paid back, so nothing that says it was may leave IMS: not the credit note, not
 * DR Unearned Revenue / CR Sales, not the credit note document. `refundPaymentHold` is the ONE question every way out asks.
 *
 * Waiting is NOT `accountingRetryRequired`: it is a normal state and blocks no further refund, no delete rule of another refund and no closing of
 * Allocated Inventory. A NULL paymentState is a refund on the old route and is treated as paid, everywhere.
 */

export const REFUND_PAYMENT_WAITING = 'WAITING'
export const REFUND_PAYMENT_SETTLED = 'SETTLED'

export type RefundPaymentHold = { reason: 'awaiting-payment'; message: string }

export const REFUND_AWAITING_PAYMENT_MESSAGE = 'This refund is waiting for its payment: its credit note and revenue entries are made when the money has been paid back.'

export function isRefundAwaitingPayment(refund: { paymentState?: string | null }): boolean {
  return refund.paymentState === REFUND_PAYMENT_WAITING
}

/** Whether the refund was asked to wait (now or before): such a refund carries its held entries for good. */
export function wasRefundHeldForPayment(refund: { paymentState?: string | null; heldEntries?: unknown }): boolean {
  return refund.paymentState != null && refund.heldEntries != null
}

/** Why nothing about this refund's money may be posted or shown as paid yet, or null. */
export async function refundPaymentHold(
  client: { salesOrderRefund: { findUnique(args: { where: { id: string }; select: { paymentState: true } }): PromiseLike<{ paymentState?: string | null } | null> } },
  refundId: string,
): Promise<RefundPaymentHold | null> {
  const refund = await client.salesOrderRefund.findUnique({ where: { id: refundId }, select: { paymentState: true } })
  return refund && isRefundAwaitingPayment(refund) ? { reason: 'awaiting-payment', message: REFUND_AWAITING_PAYMENT_MESSAGE } : null
}

/**
 * The same question as a filter for queries over many refunds. Spelled as an OR because `NOT: { paymentState: 'WAITING' }` would, in SQL, also
 * drop every row whose state is NULL, which is every old refund.
 */
export const REFUND_NOT_AWAITING_PAYMENT_WHERE: { OR: Array<{ paymentState: string | null }> } = {
  OR: [{ paymentState: null }, { paymentState: REFUND_PAYMENT_SETTLED }],
}
