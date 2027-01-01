/**
 * The ONE next step of a purchase order, chosen from the actions the page already has, by status and permission.
 * It only decides which button is drawn as primary: every button keeps its own visibility rule, and the server re-checks
 * every action. Import-free, so the client component and a unit test can both use it.
 */
export type PoNextAction = 'approve' | 'confirmSend' | 'quoteReceived' | 'receive' | 'bill' | 'close'

export type PoNextActionInput = {
  status: string
  approvalState: 'NOT_REQUIRED' | 'AWAITING' | 'APPROVED'
  /** Holds purchasing.approve and did not create the order. */
  canApprove: boolean
  canCreate: boolean
  canReceive: boolean
  /** The Create Bill button is shown to this user (permission, accounting connector, something left to bill). */
  canBillNow: boolean
  /** Something is left to bill and an accounting connector is on, whoever is looking. */
  billOutstanding: boolean
  /** Units are still to be received. */
  hasRemaining: boolean
}

export function poNextAction(input: PoNextActionInput): PoNextAction | null {
  const { status } = input
  if (input.approvalState === 'AWAITING') {
    if (input.canApprove) return 'approve'
    // Before the order is sent, the next step is somebody else's approval: nothing is offered as primary.
    if (['DRAFT', 'RFQ_SENT', 'QUOTE_RECEIVED'].includes(status)) return null
  }
  switch (status) {
    case 'DRAFT':
    case 'QUOTE_RECEIVED':
      return input.canCreate ? 'confirmSend' : null
    case 'RFQ_SENT':
      return input.canCreate ? 'quoteReceived' : null
    case 'PO_SENT':
    case 'SHIPPED':
    case 'PARTIALLY_RECEIVED':
      if (input.hasRemaining && input.canReceive) return 'receive'
      return input.canBillNow ? 'bill' : null
    case 'RECEIVED':
    case 'INVOICED':
    case 'PARTIALLY_RETURNED':
    case 'CLOSED':
      if (input.canBillNow) return 'bill'
      return status !== 'CLOSED' && input.canCreate && !input.billOutstanding && !input.hasRemaining ? 'close' : null
    default:
      return null
  }
}

/**
 * The primary button: filled, at the right end of the row, and on a phone fixed to the bottom of the screen. Every other
 * action is outlined. One DOM button: the phone bar is the same button re-positioned with CSS.
 */
export function poActionButtonProps(next: PoNextAction | null, action: PoNextAction): { variant: 'default' | 'outline'; className?: string } {
  return next === action
    ? { variant: 'default', className: 'max-sm:fixed max-sm:inset-x-3 max-sm:bottom-3 max-sm:z-30 max-sm:h-11 max-sm:text-base max-sm:shadow-lg sm:order-last' }
    : { variant: 'outline' }
}
