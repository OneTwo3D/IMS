/**
 * WHAT HAPPENS NEXT ON A RETURN CASE, WHO DOES IT, AND WHETHER IT IS LATE, from stored facts only. The list, the case page
 * and the dashboard use these and nothing else. Import-free apart from the state texts, so a page can read it.
 *
 * A case is late when:
 *  - the refund due date is past (the day itself is not late), unless nothing is left to pay and only goods are awaited;
 *  - a requested refund has been unpaid for more than `unpaidDays`;
 *  - goods have been awaited for more than `goodsDays`, counted from the approval;
 *  - a request has had no answer for more than `unansweredDays`.
 * `lateReturnCaseWhere` (list.ts) says the same four things to the database.
 */
import type { ReturnCaseKind, ReturnCaseOutcome, ReturnCaseSource, ReturnCaseStage } from '@/app/generated/prisma/client'
import { RETURN_STATE_TEXTS } from '@/lib/domain/returns/state-text'

export type NextStepWho = 'support' | 'warehouse' | 'accounts'

export const NEXT_STEP_WHO: ReadonlyArray<NextStepWho> = ['support', 'warehouse', 'accounts']

/** The stages each team has to move. Every open stage belongs to exactly one. */
export const STAGES_OF_WHO: Readonly<Record<NextStepWho, readonly ReturnCaseStage[]>> = {
  support: ['TO_DECIDE'],
  warehouse: ['STOPPING', 'WAITING_GOODS'],
  accounts: ['REFUND_DUE'],
}

export const OPEN_STAGES: readonly ReturnCaseStage[] = ['TO_DECIDE', 'STOPPING', 'WAITING_GOODS', 'REFUND_DUE']

export const STAGE_LABELS: Readonly<Record<ReturnCaseStage, string>> = {
  TO_DECIDE: RETURN_STATE_TEXTS.received.staff,
  STOPPING: RETURN_STATE_TEXTS.stopping.staff,
  WAITING_GOODS: RETURN_STATE_TEXTS.send_back.staff,
  REFUND_DUE: RETURN_STATE_TEXTS.refund_preparing.staff,
  CLOSED: 'Closed',
}

export const OUTCOME_LABELS: Readonly<Record<ReturnCaseOutcome, string>> = {
  REFUNDED: RETURN_STATE_TEXTS.refunded.staff,
  REJECTED: RETURN_STATE_TEXTS.declined.staff,
  WITHDRAWN_BY_CUSTOMER: 'Withdrawn by customer',
  REPLACED: RETURN_STATE_TEXTS.replaced.staff,
  NOT_CHARGED: RETURN_STATE_TEXTS.not_charged.staff,
  NO_REFUND: 'Closed without refund',
}

export const KIND_LABELS: Readonly<Record<ReturnCaseKind, string>> = {
  RETURN: 'Return',
  WITHDRAWAL: 'Withdrawal',
  REFUND_ONLY: 'Refund only',
  UNKNOWN: 'Not known',
}

export const SOURCE_LABELS: Readonly<Record<ReturnCaseSource, string>> = {
  SUPPORT: 'Support',
  WEBSHOP: 'Webshop',
  SHOP_WITHDRAWAL: 'Withdrawal button',
  SHOP_CANCEL: 'Cancel in shop',
  SCANNER: 'Scanner',
  SHOP_REFUND: 'Refund in shop',
}

export function stageLabel(stage: ReturnCaseStage, outcome: ReturnCaseOutcome | null): string {
  return stage === 'CLOSED' && outcome ? `${STAGE_LABELS.CLOSED}: ${OUTCOME_LABELS[outcome]}` : STAGE_LABELS[stage]
}

export type CaseWorkFacts = {
  stage: ReturnCaseStage
  kind: ReturnCaseKind
  outcome: ReturnCaseOutcome | null
  receivedAt: Date
  decidedAt: Date | null
  refundDueAt: Date | null
  /** Since when the oldest requested, unpaid refund has been waiting. */
  unpaidRefundSince: Date | null
  /** A refund is linked to the case. */
  hasRefund: boolean
  /** Units approved to come back, and those of them that arrived. */
  expectedUnits: number
  arrivedUnits: number
  /** Goods turned up that nothing expected, and nobody has looked yet. */
  openQuestion: boolean
  /** A shop refund of the order waits for an answer on the case: paying now could pay twice. */
  shopQuestion?: boolean
  /** The order is cancelled: IMS cannot make a refund for it, so a case that owes money is settled by hand. */
  orderCancelled?: boolean
  /** No payment date, payment or store credit on the order: a cancelled order's case may then owe nobody anything. */
  nothingRecordedAsPaid?: boolean
  /** The order was never charged and cancelling it closes the case (stage.ts). Its stage, and so who acts, stays. */
  cancelCloses?: boolean
  /** A case the webshop refunds (shop-steps.ts): `withdrawn` once a person has withdrawn its refund, so the shop does not ask again. */
  shopRefund?: 'makes' | 'withdrawn'
}

export type NextStep = { who: NextStepWho | null; text: string }

export const CANCEL_UNPAID_ORDER_STEP = 'This order was not paid. Cancel the order; the case then closes by itself.'

export const CANCELLED_ORDER_STEP = 'The order is cancelled: pay the customer back by hand and check the accounting system'

export const UNRECORDED_PAYMENT_STEP = 'No payment is recorded on this order: check before paying anything back'

export function returnCaseNextStep(facts: CaseWorkFacts): NextStep {
  if (facts.cancelCloses && (facts.stage === 'STOPPING' || facts.stage === 'REFUND_DUE')) {
    return { who: facts.stage === 'STOPPING' ? 'warehouse' : 'accounts', text: CANCEL_UNPAID_ORDER_STEP }
  }
  switch (facts.stage) {
    case 'TO_DECIDE':
      if (facts.openQuestion) return { who: 'support', text: 'Check the goods that arrived' }
      return { who: 'support', text: facts.kind === 'UNKNOWN' ? 'Find out what this is and decide' : 'Approve or reject' }
    case 'STOPPING':
      return { who: 'warehouse', text: 'Stop these items before they ship' }
    case 'WAITING_GOODS':
      return {
        who: 'warehouse',
        text: facts.arrivedUnits > 0 ? `${facts.arrivedUnits} of ${facts.expectedUnits} arrived, wait for the rest` : 'Wait for the goods to arrive',
      }
    case 'REFUND_DUE':
      if (facts.shopQuestion) return { who: 'accounts', text: 'Answer the question about the WooCommerce refund' }
      if (facts.unpaidRefundSince) return { who: 'accounts', text: 'Pay the requested refund' }
      if (!facts.orderCancelled && facts.shopRefund === 'makes') return { who: 'accounts', text: 'The webshop makes this refund' }
      if (!facts.orderCancelled && facts.shopRefund === 'withdrawn') return { who: 'accounts', text: "The webshop's refund was withdrawn: check what it already did, then refund the customer" }
      if (!facts.orderCancelled) return { who: 'accounts', text: 'Refund the customer' }
      return { who: 'accounts', text: facts.nothingRecordedAsPaid ? UNRECORDED_PAYMENT_STEP : CANCELLED_ORDER_STEP }
    case 'CLOSED':
      return { who: null, text: 'Nothing to do' }
  }
}

export function nextStepLine(step: NextStep): string {
  return step.who ? `${step.text} (${step.who})` : step.text
}

export type LateLimits = { unansweredDays: number; unpaidDays: number; goodsDays: number }

export const DEFAULT_LATE_LIMITS: LateLimits = { unansweredDays: 3, unpaidDays: 3, goodsDays: 30 }

const DAY_MS = 24 * 60 * 60 * 1000

/** The instants a stored time must be BEFORE for each rule. `todayStart` is the start of today in the company's time zone. */
export function lateCutoffs(limits: LateLimits, now: Date, todayStart: Date) {
  return {
    refundDueBefore: todayStart,
    unpaidBefore: new Date(now.getTime() - limits.unpaidDays * DAY_MS),
    goodsBefore: new Date(now.getTime() - limits.goodsDays * DAY_MS),
    unansweredBefore: new Date(now.getTime() - limits.unansweredDays * DAY_MS),
  }
}

export type LateCutoffs = ReturnType<typeof lateCutoffs>

/** Why the case is late, in words; empty when it is not. */
export function returnCaseLateReasons(facts: CaseWorkFacts, cutoffs: LateCutoffs, limits: LateLimits): string[] {
  if (facts.stage === 'CLOSED') return []
  const reasons: string[] = []
  const onlyGoodsAwaited = facts.stage === 'WAITING_GOODS' && facts.hasRefund
  if (facts.refundDueAt && facts.refundDueAt < cutoffs.refundDueBefore && !onlyGoodsAwaited) reasons.push('the refund due date has passed')
  if (facts.unpaidRefundSince && facts.unpaidRefundSince < cutoffs.unpaidBefore) reasons.push(`a requested refund has been unpaid for more than ${limits.unpaidDays} days`)
  if (facts.stage === 'WAITING_GOODS' && facts.decidedAt && facts.decidedAt < cutoffs.goodsBefore) reasons.push(`waiting for goods for more than ${limits.goodsDays} days`)
  if (facts.stage === 'TO_DECIDE' && facts.receivedAt < cutoffs.unansweredBefore) reasons.push(`no answer for more than ${limits.unansweredDays} days`)
  return reasons
}
