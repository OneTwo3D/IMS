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

export class ReturnCaseError extends Error {
  readonly code: ReturnCaseErrorCode

  constructor(code: ReturnCaseErrorCode, message: string) {
    super(message)
    this.name = 'ReturnCaseError'
    this.code = code
  }
}
