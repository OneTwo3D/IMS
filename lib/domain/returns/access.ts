/**
 * WHO MAY DO WHAT ON A RETURN CASE, and which actions a stage offers. No new permission: seeing is `sales`; opening,
 * approving, rejecting, withdrawing, never arrived, proof of sending, confirming a stop and settling the case's question are `sales.process`; requesting a
 * refund, recording its payment and withdrawing the request are `sales.refund`;
 * booking goods in is `purchasing.receive` or `stock_control.adjust`, and taking a booking back `stock_control.adjust`; the amounts are `sales.refund` once the case is approved and
 * `sales.process` before. A later step that builds an action adds it to the list of its stage here.
 */
import type { ReturnCaseStage } from '@/app/generated/prisma/client'
import { hasPermission, type Permission } from '@/lib/permissions'

export type ReturnCaseAction =
  | 'approve' | 'reject' | 'withdraw' | 'set_amounts' | 'staff_note'
  | 'book_in' | 'undo_booking' | 'never_arrived' | 'proof_of_sending' | 'answer_question'
  | 'confirm_stopped' | 'request_refund' | 'mark_paid' | 'withdraw_refund' | 'drop_rest'

/** Booking and taking back are offered in every stage: a late or a wrong booking is put right wherever the case is. */
const ALWAYS = ['book_in', 'undo_booking'] as const

/** A requested refund can be paid or withdrawn for as long as it waits, wherever the case is. */
const WAITING = ['mark_paid', 'withdraw_refund'] as const

export const RETURN_CASE_STAGE_ACTIONS: Readonly<Record<ReturnCaseStage, readonly ReturnCaseAction[]>> = {
  TO_DECIDE: ['approve', 'reject', 'withdraw', 'set_amounts', 'staff_note', 'proof_of_sending', 'answer_question', ...ALWAYS, 'confirm_stopped', ...WAITING],
  STOPPING: ['withdraw', 'set_amounts', 'staff_note', 'never_arrived', 'proof_of_sending', ...ALWAYS, 'confirm_stopped', 'request_refund', ...WAITING],
  WAITING_GOODS: ['withdraw', 'set_amounts', 'staff_note', 'never_arrived', 'proof_of_sending', ...ALWAYS, 'request_refund', ...WAITING],
  REFUND_DUE: ['withdraw', 'set_amounts', 'staff_note', 'never_arrived', 'proof_of_sending', ...ALWAYS, 'request_refund', ...WAITING, 'drop_rest'],
  CLOSED: ['staff_note', ...ALWAYS, ...WAITING],
}

/** Any one of these is enough for the action. Booking goods in is warehouse work: receiving or adjusting stock. */
export function returnCaseActionPermissions(action: ReturnCaseAction | 'open', facts: { approved: boolean }): readonly Permission[] {
  if (action === 'book_in') return ['purchasing.receive', 'stock_control.adjust']
  if (action === 'undo_booking') return ['stock_control.adjust']
  return [returnCaseActionPermission(action, facts)]
}

const MONEY: ReadonlySet<ReturnCaseAction | 'open'> = new Set<ReturnCaseAction | 'open'>(['request_refund', 'mark_paid', 'withdraw_refund', 'drop_rest'])

export function returnCaseActionPermission(action: Exclude<ReturnCaseAction, 'book_in' | 'undo_booking'> | 'open', facts: { approved: boolean }): Permission {
  return MONEY.has(action) || (action === 'set_amounts' && facts.approved) ? 'sales.refund' : 'sales.process'
}

export type CaseActionFacts = {
  stage: ReturnCaseStage
  decided: boolean
  rejected: boolean
  withdrawn: boolean
  replaced: boolean
  hasRefunds: boolean
  /** Goods booked in, scrapped or written off. */
  goodsMoved: boolean
  erased: boolean
  /** A line of the case can take goods: a return line, or any line of an undecided case of unknown kind. */
  canBook: boolean
  /** A booking stands that has not been taken back. */
  hasLiveBooking: boolean
  /** Units approved to come back and neither booked nor given up. */
  awaitingUnits: number
  /** The case may still have goods on the way: it is not a refund without goods. */
  expectsGoods: boolean
  openQuestion: boolean
  /** Units not to be sent that nobody has confirmed as stopped. */
  unstoppedUnits: number
  /** The case has units or amounts that no refund covers yet (some may still wait for goods or a stop). */
  refundable: boolean
  /** Nothing can be requested until units are confirmed as stopped. */
  stopBlocksRefund: boolean
  /** A requested refund is not paid yet. */
  unpaidRefunds: boolean
  /** A second request for the rest of a payment is still to be made. */
  restsOwed?: boolean
}

/** The actions to offer: of this stage, possible on these facts (the service's own rules), and allowed to the role. */
export function availableReturnCaseActions(role: string, facts: CaseActionFacts): ReturnCaseAction[] {
  const approved = facts.decided && !facts.rejected
  return RETURN_CASE_STAGE_ACTIONS[facts.stage].filter((action) => {
    if (action === 'withdraw' && (facts.rejected || facts.withdrawn || facts.replaced || facts.hasRefunds || facts.goodsMoved)) return false
    if (action === 'set_amounts' && facts.hasRefunds) return false
    if (action === 'staff_note' && facts.erased) return false
    if ((action === 'approve' || action === 'reject') && facts.decided) return false
    if (action === 'book_in' && !facts.canBook) return false
    if (action === 'undo_booking' && !facts.hasLiveBooking) return false
    if (action === 'never_arrived' && (!approved || facts.withdrawn || !(facts.awaitingUnits > 0))) return false
    if (action === 'proof_of_sending' && (facts.rejected || facts.withdrawn || !facts.expectsGoods)) return false
    if (action === 'answer_question' && !facts.openQuestion) return false
    if (action === 'confirm_stopped' && !(approved && !facts.withdrawn && facts.unstoppedUnits > 0)) return false
    if (action === 'request_refund' && !(approved && !facts.withdrawn && !facts.replaced && !facts.openQuestion && facts.refundable && !facts.stopBlocksRefund)) return false
    if ((action === 'mark_paid' || action === 'withdraw_refund') && !facts.unpaidRefunds) return false
    if (action === 'drop_rest' && !facts.restsOwed) return false
    return returnCaseActionPermissions(action, { approved }).some((permission) => hasPermission(role, permission))
  })
}
