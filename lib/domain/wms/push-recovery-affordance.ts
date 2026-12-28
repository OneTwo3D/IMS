import { isWithdrawnCancelUnconfirmed, withdrawnCancelIntentOf } from './withdrawn-cancel-text'
import {
  wmsAmbiguousCreateMayBeReplayed,
  wmsAmbiguousCreateRefusal,
  wmsMissingOrderRepushRefusal,
  type WmsCreateReplayPolicySource,
} from './create-replay-policy'
import { wmsCreateIneligibleRefusal, wmsPaidBeforeCreateFloor, WMS_PRE_CUTOVER_NOTICE } from './create-eligibility'
import { wmsCreateObligationFloor, wmsProducerHold } from '@/lib/connectors/wms/producer-seam'
import { NO_REMOTE_WMS_CALL_COLUMNS, wmsCreateOutcomeIsAmbiguous, wmsPushOrderReference, WMS_CANCELLABLE_ORDER_WHERE, WMS_VERIFY_EXHAUSTED_ATTEMPTS } from './order-push-sweep'

/**
 * ONE READER FOR "MAY THIS PUSH BE RE-OPENED?", SHARED BY THE CONTROL AND THE ACTION (o3d-2k5r r5).
 *
 * THE DEFECT CLASS THIS BRANCH KEEPS HITTING is two readers of one question. An action enforces a
 * predicate; a surface renders a control from a state NAME, or from a hand-written condition that
 * happened to agree when it was written. They drift, and what the operator gets is a button that
 * always refuses — a remedy that cannot be performed, which is worse than no remedy at all because
 * it is indistinguishable from one that can.
 *
 * It had already happened twice on this branch. The exception inbox rendered Replay for every
 * blocked state except VALIDATION_FAILED, so an AMBIGUOUS_CREATE row on a connector with no
 * remote duplicate refusal — the one state whose
 * whole point is that IMS must NOT re-dispatch it — got a button the action refuses every single
 * time, under a label calling it an ordinary push failure. And `getWmsOrderPushStateForSalesOrder`
 * wrote `state === 'DEAD_LETTER' || (AMBIGUOUS_CREATE && replayable)` by hand, which omits the
 * externalOrderId refusal entirely: a dead letter carrying a warehouse id is refused by the action
 * and was offered the button by the chip.
 *
 * So the refusals live HERE, once, and both the action and every surface that offers the control
 * read them from this function. The rule is not "the decision is written down somewhere both can
 * see" — it is that the surface CANNOT render a control the action would refuse, because the same
 * call produces both answers.
 *
 * WHAT IS NOT HERE, AND WHY THAT IS NOT A LOOPHOLE. The action also asks the warehouse (is the
 * order already there?) and the plugin state (is this connector even active?). Those are LIVE
 * readings, they cost a remote call, and their answer can change between render and click — so
 * they cannot gate a control without either lying a moment later or putting a WMS round trip on
 * every page render. The split is deliberate and it is the honest one: everything decidable from
 * the link's own columns gates the control, and what is left is a refusal the operator earns by
 * pressing a button that COULD have worked. `decideWmsPushReplay` answering `replayable: true` is
 * "pressing this can do something", never "pressing this will succeed".
 */

/** Every refusal derivable from the link's own columns — the ones a control must never render over. */
export type WmsPushReplayRefusal =
  /** Nothing was ever sent: the payload could not be built. There is no remote call to repeat. */
  | 'payload-invalid'
  /** Not a blocked push at all — a live queue, a settled link, a hold. */
  | 'not-a-blocked-push'
  /** The link names a warehouse order. Re-queueing creates a SECOND one. */
  | 'already-linked'
  /** A create may be in flight and this connector's create does not refuse a duplicate. */
  | 'create-not-repeatable'
  /** The producer-side hold stands for the warehouse: every create is a shadow, so a re-queue is refused (and a control would only record another shadow). */
  | 'create-held'
  /** The order was paid before the destination's live-from instant: the bridge's order, which IMS can never create. */
  | 'pre-cutover'

export type WmsPushReplayDecision =
  | { replayable: true }
  | { replayable: false; reason: WmsPushReplayRefusal; guidance: string }

/** The columns every refusal above is derived from — named as a type so a caller cannot forget one. */
export type WmsPushReplayEvidence = {
  connector: string
  state: string
  /** The retry ladder; no refusal is derived from it (the ambiguity reading is dispatchedCallFloor). */
  attempts: number
  dispatchedCallFloor: number
  externalOrderId: string | null
  pushedAt: Date | null
}

/** The producer-hold facts for one link's connector, read from the environment (no database). Legacy installs: held false, no floor. */
export function wmsPushProducerFacts(connector: string, paidAt: Date | null | undefined): { held: boolean; heldNotice?: string; floor: Date | null; paidAt: Date | null } {
  const hold = wmsProducerHold(connector)
  return { held: hold.held, ...(hold.held ? { heldNotice: hold.notice } : {}), floor: wmsCreateObligationFloor(connector), paidAt: paidAt ?? null }
}

export const WMS_PUSH_REPLAY_STATES = ['DEAD_LETTER', 'AMBIGUOUS_CREATE'] as const

/**
 * May `replayWmsOrderPush` possibly re-queue this link, on the evidence the link itself carries?
 *
 * `reference` is only used to compose the connector-policy refusal, which names the string an
 * operator has to search the WMS for.
 */
export function decideWmsPushReplay(
  link: WmsPushReplayEvidence,
  reference: string,
  /** Policy source. Defaults to the shipped table; the second-connector seam test passes a
   *  registry containing a fictitious `client-side-dedupe-only` connector so this refusal is
   *  EXECUTED rather than merely compiled — see tests/wms-second-connector-seam.test.ts. */
  registry?: WmsCreateReplayPolicySource,
  /**
   * What the producer-side hold says about re-opening a create, from the environment. Optional: absent (or `held: false` with no floor) is the
   * legacy decision exactly. `replayWmsOrderPush` refuses on the same facts, so a control is never offered over a click that is always refused.
   */
  producer?: { held: boolean; heldNotice?: string; floor?: Date | null; paidAt?: Date | null },
): WmsPushReplayDecision {
  // o3d-92fu: a payload-invalid push has nothing to re-queue — no remote call was ever made, and
  // the sweep's revalidation pass re-queues it for free once the payload builds.
  if (link.state === 'VALIDATION_FAILED') {
    return {
      replayable: false,
      reason: 'payload-invalid',
      guidance: 'This order could not be turned into a WMS payload at all (see the error on the push chip) — '
        + 'nothing was sent, so there is nothing to replay. Deal with what the error names; the push sweep sends the order by itself once it can.',
    }
  }
  if (!(WMS_PUSH_REPLAY_STATES as readonly string[]).includes(link.state)) {
    return {
      replayable: false,
      reason: 'not-a-blocked-push',
      guidance: 'Only dead-lettered or outcome-unknown pushes can be re-queued.',
    }
  }
  // o3d-bjc.8: a dead letter that still carries an external id is not a failed create — it is an
  // order that EXISTS in the WMS and could not be verified as ours. Re-queueing it means creating a
  // SECOND warehouse order.
  if (link.externalOrderId) {
    return {
      replayable: false,
      reason: 'already-linked',
      guidance: `This order is already linked to WMS order ${link.externalOrderId}, which could not be verified. `
        + 'Re-queueing would create a second warehouse order. Check the WMS first: if that order is ours, '
        + 'the link is already correct; if it is not, clear the link before re-pushing.',
    }
  }
  // o3d-2k5r r4 — the first of the two keys, and the one no probe can supply. See create-replay-policy.
  if (wmsCreateOutcomeIsAmbiguous(link) && !wmsAmbiguousCreateMayBeReplayed(link.connector, registry)) {
    return {
      replayable: false,
      reason: 'create-not-repeatable',
      guidance: wmsAmbiguousCreateRefusal(link.connector, reference, registry),
    }
  }
  if (producer?.held) {
    return { replayable: false, reason: 'create-held', guidance: producer.heldNotice ?? 'Writes to the warehouse are held on this installation, so IMS cannot re-queue this create; it is kept as a shadow record.' }
  }
  if (producer?.floor && wmsPaidBeforeCreateFloor(producer.paidAt, producer.floor)) {
    return { replayable: false, reason: 'pre-cutover', guidance: WMS_PRE_CUTOVER_NOTICE }
  }
  return { replayable: true }
}

/**
 * What this blocked row IS, for the operator reading the table.
 *
 * Derived from the same evidence as the decision rather than from the state name, because the two
 * disagreed: an AMBIGUOUS_CREATE row was labelled "Push failed", which is precisely wrong — nothing
 * is known to have failed, and the danger is that it SUCCEEDED and IMS never heard.
 */
export function describeBlockedWmsPush(link: WmsPushReplayEvidence & WmsPushNoticeEvidence): string {
  if (link.holdNoticeAt && (link.state === 'SYNCED' || link.state === 'MERGED')) return 'Hold not honoured by the warehouse'
  if (link.cancelNoticeAt && (link.state === 'SYNCED' || link.state === 'MERGED')) return 'Cancel not honoured by the warehouse'
  if (link.amendNoticeAt && link.state === 'SYNCED') return 'Change not sent to the warehouse (order number mismatch)'
  if (link.amendNoticeAt && link.state === 'MERGED') return 'Change not sent to the warehouse (merged order)'
  if (link.state === 'VALIDATION_FAILED') return 'Payload invalid'
  if ((link.state === 'PENDING_VERIFY' || link.state === 'DEAD_LETTER') && isWithdrawnCancelUnconfirmed(link.lastError)) return 'Withdrawn order: cancel not confirmed'
  if (link.state === 'PENDING_VERIFY') return 'Warehouse order not proved to be ours'
  if (link.externalOrderId) return 'Linked, unverified'
  if (link.state === 'AMBIGUOUS_CREATE') return 'Create outcome unknown'
  return 'Push failed'
}

/**
 * o3d-2k5r r5 — the SAME question, asked by the MISSING_IN_WMS re-push.
 *
 * `repushMissingWmsOrder` resets a SYNCED/MERGED link to PENDING_CREATE so the sweep creates the
 * order again. It had been reviewed as "already correct" because it probes the warehouse first —
 * but a probe is one key, and this is the writer with the sharpest need for the second one. What it
 * re-opens is not a create that failed; it is a create that SUCCEEDED, whose order the warehouse
 * has since stopped reporting. "Stopped reporting" and "was never there" are not the same fact, and
 * on a connector whose create does not refuse a duplicate the difference is a second physical
 * fulfilment.
 *
 * So it takes both keys, from this one rule, and it is the same rule the sweep and the dead-letter
 * replay take. A connector that cannot supply the second key gets no button and no write.
 */
export type WmsMissingRepushDecision =
  | { repushable: true }
  | { repushable: false; reason: 'create-not-repeatable' | 'not-create-eligible'; guidance: string }

/**
 * o3d-2k5r r6 — AND THE THIRD REFUSAL, which is not about duplicates at all.
 *
 * Re-opening a create is only a remedy if the create pass will then SELECT the order. The action
 * checked three of `createCandidates`' six fences by hand — status, `paidAt`, `refundStatus` — and
 * omitted the ship-from warehouse binding and both withdrawal fences. An order whose binding had
 * been disabled since the finding was raised therefore probed clean, had its link reset, had the
 * discrepancy RESOLVED, and was reported a success — while the sweep never picked it up again and
 * no other finding could see it (MISSING_IN_WMS scans settled links; NOT_PUSHED scans actively
 * bound warehouses). It vanished.
 *
 * `createEligible` is not another hand-written predicate: it is the verdict of
 * `wmsCreateEligibleOrderWhere` — the where-clause `createCandidates` itself selects on — evaluated
 * by the database. The inbox evaluates it for the rows it renders so the control cannot appear for
 * an ineligible order, and the action re-evaluates it under the sales order's row lock inside the
 * reset transaction so a binding disabled between render and click refuses instead of stranding.
 */
export function decideWmsMissingRepush(input: {
  connector: string
  reference: string
  /** The shared create predicate's own answer for this order. */
  createEligible: boolean
  /** Policy source; defaults to the shipped table. See decideWmsPushReplay. */
  registry?: WmsCreateReplayPolicySource
}): WmsMissingRepushDecision {
  if (!wmsAmbiguousCreateMayBeReplayed(input.connector, input.registry)) {
    return {
      repushable: false,
      reason: 'create-not-repeatable',
      guidance: wmsMissingOrderRepushRefusal(input.connector, input.reference),
    }
  }
  if (!input.createEligible) {
    return {
      repushable: false,
      reason: 'not-create-eligible',
      guidance: wmsCreateIneligibleRefusal(input.reference),
    }
  }
  return { repushable: true }
}

/**
 * THE ROW THE EXCEPTION INBOX RENDERS, built here rather than in the action (o3d-2k5r r5).
 *
 * Not tidiness. The affordance is only worth anything if the row the CLIENT receives carries it,
 * and a mapping written inline in a `'use server'` module that reads ten other models is a mapping
 * no test can reach — which is how the client came to be deciding this for itself in the first
 * place. Built here, "the row says what the action would do" is one assertion.
 */
/** A live link the warehouse could not hold / cancel for: see WMS_PUSH_NOTICE_WHERE in the exception inbox. */
export type WmsPushNoticeEvidence = { holdNoticeAt?: Date | null; cancelNoticeAt?: Date | null; amendNoticeAt?: Date | null; lastError?: string | null }

export type BlockedWmsPushRowInput = WmsPushReplayEvidence & WmsPushNoticeEvidence & {
  orderId: string
  /** The order's paid time, for the producer floor. Absent reads as "paid before it" only when a floor is in force. */
  orderPaidAt?: Date | null
  lastError: string | null
  lastAttemptAt: Date | null
  order: { id: string; orderNumber: string | null; externalOrderNumber: string | null; paidAt?: Date | null }
}

/**
 * What a person does about a live link that carries a hold / cancel notice. There is nothing to replay (the link is healthy and
 * stays polled for despatch), so the refusal slot carries the instruction instead of the "only dead letters" boilerplate.
 */
function noticeGuidance(link: WmsPushReplayEvidence & WmsPushNoticeEvidence): string | null {
  if ((link.state === 'PENDING_VERIFY' || link.state === 'DEAD_LETTER') && isWithdrawnCancelUnconfirmed(link.lastError)) {
    if (withdrawnCancelIntentOf(link.lastError) === 'hold') {
      return `Warehouse order ${link.externalOrderId ?? '(id unknown)'} IS this order's own. IMS asked the warehouse to HOLD it because the customer's withdrawal is not yet established, but could not confirm the hold. `
        + 'The order may still be live: check it in the warehouse system and hold it there if it must not ship. Do not cancel it unless the withdrawal is confirmed, and do not create it again.'
    }
    return `Warehouse order ${link.externalOrderId ?? '(id unknown)'} IS this order's own, and the customer withdrew the order in IMS, but IMS could not confirm the cancel in the warehouse. `
      + 'The order may still be live. Cancel it in the warehouse system (or confirm it is already cancelled). Do not create it again.'
  }
  if (link.state === 'PENDING_VERIFY') {
    return `The warehouse holds order ${link.externalOrderId ?? '(id unknown)'} for this order, but IMS could not prove it is this order's own, so it will not amend, cancel or mark it despatched. `
      + 'Open the order in the warehouse and confirm it is this one. Do not create it again: that would duplicate a real warehouse order.'
  }
  if (link.state !== 'SYNCED' && link.state !== 'MERGED') return null
  if (link.holdNoticeAt) return 'IMS could not hold this order in the warehouse. The link is still live, so a despatch is still recorded. Ask the warehouse to pause it, or leave it to ship.'
  if (link.cancelNoticeAt) return 'IMS could not cancel this order in the warehouse. The link is still live; a despatch that follows is raised here for you, never applied to the cancelled order. Raise a cancellation query in the warehouse.'
  if (link.amendNoticeAt && link.state === 'SYNCED') return 'IMS did not send this order\'s latest change to the warehouse because the warehouse order number no longer matches IMS. Check whether the warehouse order was merged or renamed and apply the change there by hand, then acknowledge it here. IMS keeps the change due and will send it itself once the number matches again.'
  if (link.amendNoticeAt) return 'IMS did not send this order\'s latest change to the warehouse because the warehouse merged it into another order and amending it would alter the other order\'s lines. Apply the change in the warehouse by hand, then acknowledge it here.'
  return null
}

export function buildBlockedWmsPushRow(link: BlockedWmsPushRowInput) {
  const decision = decideWmsPushReplay(link, wmsPushOrderReference(link.order), undefined, wmsPushProducerFacts(link.connector, link.orderPaidAt ?? link.order.paidAt))
  return {
    orderId: link.orderId,
    orderNumber: link.order.orderNumber,
    connector: link.connector,
    state: link.state,
    attempts: link.attempts,
    lastError: link.lastError,
    lastAttemptAt: link.lastAttemptAt?.toISOString() ?? null,
    replayable: decision.replayable,
    replayRefusal: decision.replayable ? null : noticeGuidance(link) ?? decision.guidance,
    why: describeBlockedWmsPush(link),
    /** A live-link amendment notice: the row offers Acknowledge (which clears it) instead of Replay. */
    acknowledgeable: Boolean(link.amendNoticeAt) && (link.state === 'SYNCED' || link.state === 'MERGED'),
  }
}

/** The same, for an order-reconciliation drift finding. Only MISSING_IN_WMS ever had a control. */
export type OrderReconcileDriftRowInput = {
  orderId: string
  category: string
  connector: string
  detail: string | null
  externalOrderNumber: string | null
  lastSeenAt: Date
  order: { id: string; orderNumber: string | null; externalOrderNumber: string | null }
  /**
   * o3d-2k5r r6 — the shared create predicate's verdict for THIS order, from the database.
   *
   * Required rather than optional, and with no default: a defaulted `true` would render the
   * control for every caller that had not been updated, which is the failure this parameter
   * exists to remove.
   */
  createEligible: boolean
}

export function buildOrderReconcileDriftRow(row: OrderReconcileDriftRowInput) {
  const decision = row.category === 'MISSING_IN_WMS'
    ? decideWmsMissingRepush({
      connector: row.connector,
      reference: wmsPushOrderReference(row.order),
      createEligible: row.createEligible,
    })
    : null
  return {
    orderId: row.orderId,
    orderNumber: row.order.orderNumber,
    externalOrderNumber: row.externalOrderNumber,
    category: row.category,
    detail: row.detail,
    foundAt: row.lastSeenAt.toISOString(),
    connector: row.connector,
    repushable: decision?.repushable === true,
    repushRefusal: decision && !decision.repushable ? decision.guidance : null,
  }
}

/** The exception inbox's selection of warehouse push links (blocked states, live links with a hold / cancel / amendment notice). */
export const BLOCKED_WMS_PUSH_STATES = ['DEAD_LETTER', 'VALIDATION_FAILED', 'AMBIGUOUS_CREATE'] as const

/**
 * Links that are LIVE but carry an operator notice: IMS asked the warehouse to hold / cancel the order and it could not (already past
 * NEW, not found, a merged survivor). They stay SYNCED/MERGED so a despatch is still recorded, which is exactly why they are not in
 * BLOCKED_WMS_PUSH_STATES and need their own clause here. A hold notice matters only while the order is still ON_HOLD; a cancel notice
 * (the cancel pass's own order predicate, shared) until the dispatch sweep has parked or quarantined the link (those have their own sections). (Exported so a database test can run the real selection.)
 */
export const WMS_PUSH_NOTICE_WHERE = {
  state: { in: ['SYNCED', 'MERGED'] as Array<'SYNCED' | 'MERGED'> },
  dispatchDeadLetteredAt: null,
  dispatchUnresolvedAt: null,
  OR: [
    { holdNoticeAt: { not: null }, order: { status: 'ON_HOLD' as const } },
    { cancelNoticeAt: { not: null }, order: WMS_CANCELLABLE_ORDER_WHERE },
    // A change IMS could not send to a merged warehouse order: stays until an operator acknowledges it.
    { amendNoticeAt: { not: null } },
  ],
}
/**
 * A link bound to a warehouse order IMS cannot prove is its own, that the verify pass has stopped working on. Two ways in: the
 * systemic-failure breaker held the quarantine back after the retry budget ran out, or the connector reported an UNVERIFIED id but
 * offers no way to verify it (the sweep writes such a link already at the budget). Either way nothing amends, cancels or despatches the
 * order until a person has looked, so it is listed. A link still inside its budget is the verify pass's own business and is NOT listed
 * (it would flood the inbox on every transient read failure).
 */
export const WMS_PUSH_UNVERIFIED_PARKED_WHERE = {
  state: 'PENDING_VERIFY' as const,
  externalOrderId: { not: null },
  attempts: { gte: WMS_VERIFY_EXHAUSTED_ATTEMPTS },
}
/**
 * A parked payload with nothing left for anyone to do: nothing of its order ever reached the warehouse, and the order is one the push will not
 * send as it stands (cancelled, fully refunded, or already shipped, delivered or completed by another route). It is listed again if that changes.
 */
const WMS_PUSH_MOOT_PARKED_WHERE = {
  state: 'VALIDATION_FAILED' as const,
  ...NO_REMOTE_WMS_CALL_COLUMNS,
  order: { OR: [{ status: { in: ['CANCELLED', 'SHIPPED', 'DELIVERED', 'COMPLETED'] as Array<'CANCELLED' | 'SHIPPED' | 'DELIVERED' | 'COMPLETED'> } }, { refundStatus: 'FULL' as const }] },
}
export const WMS_PUSH_INBOX_WHERE = { OR: [{ state: { in: [...BLOCKED_WMS_PUSH_STATES] }, NOT: WMS_PUSH_MOOT_PARKED_WHERE }, WMS_PUSH_NOTICE_WHERE, WMS_PUSH_UNVERIFIED_PARKED_WHERE] }
