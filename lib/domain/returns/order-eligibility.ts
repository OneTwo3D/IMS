/**
 * WHICH ORDERS CAN HAVE A RETURN CASE: the one rule of the order search, the "new case" form, the button on the order page
 * and the service that opens a case. Import-free.
 *
 * Only a quote cannot: nothing has been sold. Every real order can, whatever its status. An unpaid order gets a case when
 * the shop withdraws or cancels it, a cancelled one may still owe money, and a draft is an order (its ended cases survive
 * an edit).
 */
export const RETURN_CASE_ORDERS = { isQuote: false } as const

export const QUOTE_REFUSAL = 'this is a quote, not an order: nothing has been sold, so there is nothing to return or refund'

export function canHaveReturnCase(order: { isQuote: boolean }): boolean {
  return order.isQuote === RETURN_CASE_ORDERS.isQuote
}
