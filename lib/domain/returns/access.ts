/**
 * WHO MAY DO WHAT ON A RETURN CASE, and which actions a stage offers. No new permission: seeing is `sales`; opening,
 * approving, rejecting and withdrawing are `sales.process`; the amounts are `sales.refund` once the case is approved and
 * `sales.process` before. A later step that builds an action adds it to the list of its stage here.
 */
import type { ReturnCaseStage } from '@/app/generated/prisma/client'
import { hasPermission, type Permission } from '@/lib/permissions'

export type ReturnCaseAction = 'approve' | 'reject' | 'withdraw' | 'set_amounts' | 'staff_note'

export const RETURN_CASE_STAGE_ACTIONS: Readonly<Record<ReturnCaseStage, readonly ReturnCaseAction[]>> = {
  TO_DECIDE: ['approve', 'reject', 'withdraw', 'set_amounts', 'staff_note'],
  STOPPING: ['withdraw', 'set_amounts', 'staff_note'],
  WAITING_GOODS: ['withdraw', 'set_amounts', 'staff_note'],
  REFUND_DUE: ['withdraw', 'set_amounts', 'staff_note'],
  CLOSED: ['staff_note'],
}

export function returnCaseActionPermission(action: ReturnCaseAction | 'open', facts: { approved: boolean }): Permission {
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
}

/** The actions to offer: of this stage, possible on these facts (the service's own rules), and allowed to the role. */
export function availableReturnCaseActions(role: string, facts: CaseActionFacts): ReturnCaseAction[] {
  const approved = facts.decided && !facts.rejected
  return RETURN_CASE_STAGE_ACTIONS[facts.stage].filter((action) => {
    if (action === 'withdraw' && (facts.rejected || facts.withdrawn || facts.replaced || facts.hasRefunds || facts.goodsMoved)) return false
    if (action === 'set_amounts' && facts.hasRefunds) return false
    if (action === 'staff_note' && facts.erased) return false
    return hasPermission(role, returnCaseActionPermission(action, { approved }))
  })
}
