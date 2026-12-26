/** A refusal of a return case operation. `code` is what a caller branches on. */
export type ReturnCaseErrorCode =
  | 'switched_off'
  | 'order_not_found'
  | 'quote_order'
  | 'case_not_found'
  | 'invalid_input'
  | 'not_available' | 'route_needed'
  | 'shipped_unreadable'
  | 'idempotency_conflict'
  | 'external_request_conflict'
  | 'already_decided'
  | 'nothing_approved'
  | 'not_withdrawable'
  | 'amounts_closed'
  // stopping the shipment, refunding and paying from a case
  | 'not_stoppable'
  | 'refund_refused'
  | 'payment_refused'
  | 'refund_not_found'
  // booking goods in (goods-in.ts)
  | 'case_rejected'
  | 'case_withdrawn'
  | 'case_undecided'
  | 'line_is_cancel'
  | 'wrong_product'
  | 'more_than_dispatched'
  | 'warehouse_unavailable'
  | 'cost_unknown'
  | 'cost_known'
  | 'not_awaited'
  | 'units_used'
  | 'already_reversed'
  | 'goods_booked'
  | 'over_approved'
  | 'journal_uncertain'
  | 'zero_cost_unconfirmed'

export class ReturnCaseError extends Error {
  readonly code: ReturnCaseErrorCode

  constructor(code: ReturnCaseErrorCode, message: string) {
    super(message)
    this.name = 'ReturnCaseError'
    this.code = code
  }
}
