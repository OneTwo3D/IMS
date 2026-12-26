/**
 * WHO MAY DO WHAT ON A RETURN CASE, and which actions a stage offers. No new permission: seeing is `sales`; opening,
 * approving, rejecting, withdrawing, never arrived, proof of sending and settling the case's question are `sales.process`;
 * booking goods in is `purchasing.receive` or `stock_control.adjust`, and taking a booking back `stock_control.adjust`; the amounts are `sales.refund` once the case is approved and
 * `sales.process` before. A later step that builds an action adds it to the list of its stage here.
 */
import type { ReturnCaseStage } from '@/app/generated/prisma/client'
import { hasPermission, type Permission } from '@/lib/permissions'

export type ReturnCaseAction =
  | 'approve' | 'reject' | 'withdraw' | 'set_amounts' | 'staff_note'
  | 'book_in' | 'undo_booking' | 'never_arrived' | 'proof_of_sending' | 'answer_question'

/** Booking and taking back are offered in every stage: a late or a wrong booking is put right wherever the case is. */
const ALWAYS = ['book_in', 'undo_booking'] as const

export const RETURN_CASE_STAGE_ACTIONS: Readonly<Record<ReturnCaseStage, readonly ReturnCaseAction[]>> = {
  TO_DECIDE: ['approve', 'reject', 'withdraw', 'set_amounts', 'staff_note', 'proof_of_sending', 'answer_question', ...ALWAYS],
  STOPPING: ['withdraw', 'set_amounts', 'staff_note', 'never_arrived', 'proof_of_sending', ...ALWAYS],
  WAITING_GOODS: ['withdraw', 'set_amounts', 'staff_note', 'never_arrived', 'proof_of_sending', ...ALWAYS],
  REFUND_DUE: ['withdraw', 'set_amounts', 'staff_note', 'never_arrived', 'proof_of_sending', ...ALWAYS],
  CLOSED: ['staff_note', ...ALWAYS],
}

/** Any one of these is enough for the action. Booking goods in is warehouse work: receiving or adjusting stock. */
export function returnCaseActionPermissions(action: ReturnCaseAction | 'open', facts: { approved: boolean }): readonly Permission[] {
  if (action === 'book_in') return ['purchasing.receive', 'stock_control.adjust']
  if (action === 'undo_booking') return ['stock_control.adjust']
  return [returnCaseActionPermission(action, facts)]
}

export function returnCaseActionPermission(action: Exclude<ReturnCaseAction, 'book_in' | 'undo_booking'> | 'open', facts: { approved: boolean }): Permission {
  return action === 'set_amounts' && facts.approved ? 'sales.refund' : 'sales.process'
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
    return returnCaseActionPermissions(action, { approved }).some((permission) => hasPermission(role, permission))
  })
}
