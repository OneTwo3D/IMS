'use server'

import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { requireInternalUser, requirePermission } from '@/lib/auth/server'
import { getIntegrationPluginState } from '@/lib/integration-plugins'
import { getWmsConnector } from '@/lib/connectors/wms/registry'
import { wmsCreateObligationFloor, wmsOrderCreateReArmShadow, wmsOrderCreateShadowEvidence } from '@/lib/connectors/wms/producer-seam'
import { WMS_PRE_CUTOVER_NOTICE, WMS_PRE_CUTOVER_PUSH_STATE, wmsPaidBeforeCreateFloor, wmsPushIsPreCutover } from '@/lib/domain/wms/create-eligibility'
import { getEnabledWmsConnectorId } from '@/lib/connectors/wms/active-connector'
import { resolveEnabledWmsConnector, wmsResolutionSkipReason } from '@/lib/connectors/wms/enabled-connector'
import { decideWmsPushReplay, wmsPushProducerFacts } from '@/lib/domain/wms/push-recovery-affordance'
import { bindAdoptedCreateWithLines, wmsCreateOutcomeIsAmbiguous, wmsPushOrderReference } from '@/lib/domain/wms/order-push-sweep'

/**
 * Read + recovery surface for the outbound WMS order push (Phase 8). Reads the
 * connector-agnostic WmsOrderPushLink; the replay action re-queues a
 * dead-lettered push for the next sweep. Connector-agnostic.
 */

export type WmsOrderPushStateView = {
  state: string
  externalOrderNumber: string | null
  attempts: number
  lastError: string | null
  pushedAt: string | null
  /**
   * Can an operator re-queue this push from here?
   *
   * o3d-2k5r r5 — DERIVED FROM `decideWmsPushReplay`, the same call `replayWmsOrderPush` refuses
   * on. It used to be a hand-written `state === 'DEAD_LETTER' || (AMBIGUOUS_CREATE && replayable)`,
   * which agreed with the action on the case it was written for and disagreed on another: a dead
   * letter carrying an externalOrderId is refused by the action every time and was offered the
   * button by this chip. A control and an action that answer the same question separately are the
   * defect, not the wording of either answer.
   */
  canRetry: boolean
  /**
   * Why not, when `canRetry` is false and the push is a blocked one — the manual reconciliation the
   * operator has instead. `null` for a link with nothing to say (a live queue, a settled push).
   */
  retryRefusal: string | null
}

export async function getWmsOrderPushStateForSalesOrder(salesOrderId: string): Promise<WmsOrderPushStateView | null> {
  await requireInternalUser()
  const link = await db.wmsOrderPushLink.findUnique({
    where: { orderId: salesOrderId },
    // Every column `decideWmsPushReplay` reads — the read is written against the evidence type so a
    // new refusal cannot be added to the rule and silently evaluated here against `undefined`.
    select: {
      state: true,
      connector: true,
      externalOrderId: true,
      externalOrderNumber: true,
      attempts: true,
      dispatchedCallFloor: true,
      lastError: true,
      pushedAt: true,
      order: { select: { id: true, orderNumber: true, externalOrderNumber: true, paidAt: true } },
    },
  })
  if (!link) {
    const activeConnectorId = await getEnabledWmsConnectorId()
    // THE BOUNDARY COMES FIRST, AND SHADOW EVIDENCE NEVER OUTRANKS IT. Once the destination is live there is a floor, and an order paid before it
    // belongs to the bridge and can never be created by IMS: that is what is true of it now, whatever IMS recorded about it while writes were held.
    // Reading the shadow first let a held-phase record (written when this order was shown as "held") mask the pre-cutover disposition after go-live.
    // So with a floor in force: an order paid before it is PRE_CUTOVER; and a shadow is not presented at all, because "writes are held on this
    // installation" is no longer true of a live destination (an order paid after the floor is simply offered to the sweep, which writes its link).
    const floor = activeConnectorId ? wmsCreateObligationFloor(activeConnectorId) : null
    if (floor) {
      const order = await db.salesOrder.findUnique({ where: { id: salesOrderId }, select: { paidAt: true, status: true } })
      if (!order?.paidAt || !['PROCESSING', 'ALLOCATED'].includes(order.status) || !wmsPaidBeforeCreateFloor(order.paidAt, floor)) return null
      return { state: WMS_PRE_CUTOVER_PUSH_STATE, externalOrderNumber: null, attempts: 0, lastError: null, pushedAt: null, canRetry: false, retryRefusal: WMS_PRE_CUTOVER_NOTICE }
    }
    // THE EVIDENCE STATE OF A SHADOW: no link exists because IMS kept the order's create as a shadow instead of pushing it. It is its own state, not a
    // push state (nothing was claimed, sent or failed), and it offers no retry: the sweep offers the order again by itself once the warehouse may be
    // written. Read only when the producer-side hold is enforced for the connector, and only while the destination is not live (no floor, above).
    const shadow = activeConnectorId ? await wmsOrderCreateShadowEvidence(activeConnectorId, salesOrderId) : null
    if (!shadow) return null
    return { state: 'SHADOWED', externalOrderNumber: null, attempts: 0, lastError: null, pushedAt: null, canRetry: false, retryRefusal: shadow.notice }
  }
  const decision = decideWmsPushReplay(link, wmsPushOrderReference(link.order), undefined, wmsPushProducerFacts(link.connector, link.order.paidAt))
  // A never-attempted queue entry the create query now excludes (paid before the live-from instant): not "Queued", which nothing would keep.
  if (wmsPushIsPreCutover(link, link.order, wmsCreateObligationFloor(link.connector))) {
    return { state: WMS_PRE_CUTOVER_PUSH_STATE, externalOrderNumber: null, attempts: 0, lastError: link.lastError, pushedAt: null, canRetry: false, retryRefusal: WMS_PRE_CUTOVER_NOTICE }
  }
  return {
    state: link.state,
    externalOrderNumber: link.externalOrderNumber,
    attempts: link.attempts,
    lastError: link.lastError,
    pushedAt: link.pushedAt?.toISOString() ?? null,
    canRetry: decision.replayable,
    // 'not-a-blocked-push' is not a refusal an operator needs to read: there is no control on the
    // chip for a live queue or a settled push in the first place.
    retryRefusal: decision.replayable || decision.reason === 'not-a-blocked-push' ? null : decision.guidance,
  }
}

export async function replayWmsOrderPush(salesOrderId: string): Promise<{ success: boolean; error?: string }> {
  await requirePermission('sync')
  // o3d-2k5r r3: read the EXACT evidence the decision rests on, because the write below has to
  // require it back. `state`, `attempts`, `externalOrderId` and `pushedAt` are the four columns
  // every refusal here is derived from, and they are the four the compare-and-set names.
  const link = await db.wmsOrderPushLink.findUnique({
    where: { orderId: salesOrderId },
    select: {
      id: true,
      connector: true,
      state: true,
      attempts: true,
      dispatchedCallFloor: true,
      externalOrderId: true,
      pushedAt: true,
      order: { select: { id: true, orderNumber: true, externalOrderNumber: true } },
    },
  })
  if (!link) return { success: false, error: 'No WMS push record for this order.' }
  const reference = wmsPushOrderReference(link.order)
  // o3d-2k5r r5 — EVERY REFUSAL DECIDABLE FROM THE LINK'S OWN COLUMNS, TAKEN FROM THE ONE RULE.
  //
  // Payload-invalid (o3d-92fu: nothing was sent, and the sweep re-queues it for free once the data
  // is fixed), not-a-blocked-push, already-linked (o3d-bjc.8: the link names a warehouse order, so
  // a re-queue is a SECOND one), and the connector's create-replay policy (o3d-2k5r r4). They were
  // four inline conditions here, and the surfaces that offer this button re-derived them by hand
  // and got them wrong. `decideWmsPushReplay` is now the only place they are written, and the
  // chip's `canRetry` and the exception inbox's Replay affordance are the SAME call — so a control
  // cannot render where this refuses.
  const decision = decideWmsPushReplay(link, reference)
  if (!decision.replayable) return { success: false, error: decision.guidance }

  // THE PRODUCER-SIDE HOLD. Re-arming a create is producing create work: with the hold enforced and the decision SHADOW, nothing is
  // asked of the warehouse, the link is not re-queued, a shadow record is kept, and the operator is told why. It is refused, never
  // queued for later, and it is not a failure of the push.
  const reArmShadow = await wmsOrderCreateReArmShadow(link.connector, salesOrderId)
  if (reArmShadow) return { success: false, error: reArmShadow.notice }

  // o3d-2k5r r3 — AUTHORITATIVE ABSENCE, on the same rule the sweep now applies.
  //
  // A dead letter with no external id is not "a create that demonstrably never happened". It is
  // MAX_ATTEMPTS creates that all THREW, and a throw is as consistent with a timeout on a request
  // the WMS went on to honour as with a rejection. `wmsCreateOutcomeIsAmbiguous` is the shared
  // predicate that says so, and every dead letter that reaches here satisfies it (attempts is at
  // MAX_ATTEMPTS by construction) — the call is written against the predicate rather than against
  // that arithmetic so the two cannot drift apart later.
  //
  // Re-queueing without an answer is what makes the warehouse pick the same order twice, so the
  // replay asks the WMS itself and refuses on anything short of a verifiable MISSING. This is
  // deliberately NOT an operator override: the person pressing the button is looking at the same
  // screen we are, and an operator assertion must not be promoted into system evidence (o3d-anu8).
  if (wmsCreateOutcomeIsAmbiguous(link)) {
    // o3d-2k5r r4 — THE FIRST OF TWO KEYS, and the one a probe cannot supply.
    //
    // `probeOrderPresence === 'MISSING'` says what the warehouse HOLDS when asked. It does not
    // exclude a create still on the wire, and no reading available to IMS does: a stopped process
    // resumes with no bound. What covers that case is the connector's own contract — a remote that
    // REFUSES a duplicate refuses the loser of any race, whoever it is. A connector without that
    // property is never re-dispatched from here, and the refusal names WMS-side actions a person
    // can actually perform rather than an IMS control that does not exist.
    // The connector's replay policy has already been applied by `decideWmsPushReplay` above — this
    // branch is only ever reached on a connector whose create refuses a duplicate.
    const pluginState = await getIntegrationPluginState()
    // ROUND 10, Codex HIGH 1 — the resolution, not `find`. ONLY the ambiguous arm is new: "that
    // connector is not the active one" would be a lie when the connector this push belongs to is
    // enabled and merely not alone, and the remedy it names (re-enable it) is not the remedy. The
    // no-connector case keeps the wording it already had. Either way nothing is dispatched.
    const resolution = resolveEnabledWmsConnector(pluginState)
    if (resolution.kind === 'ambiguous') {
      return { success: false, error: wmsResolutionSkipReason(resolution) }
    }
    const activeConnectorId = resolution.kind === 'one' ? resolution.id : null
    if (!activeConnectorId || activeConnectorId !== link.connector) {
      return {
        success: false,
        error: 'This push belongs to a WMS connector that is not the active one, so its warehouse cannot be asked '
          + 'whether the order already exists. Re-enable that connector, or resolve the order in the WMS by hand.',
      }
    }
    const connector = getWmsConnector(activeConnectorId)
    if (!connector.probeOrderPresence) {
      return {
        success: false,
        error: 'A create was already dispatched for this order and its outcome was never recorded, and the active WMS '
          + 'connector cannot check whether that order exists. Re-queueing could create a second warehouse order — '
          + 'check the WMS and resolve it by hand.',
      }
    }
    let presence: 'FOUND' | 'MISSING' | 'AMBIGUOUS'
    try {
      presence = await connector.probeOrderPresence(reference)
    } catch (error) {
      return {
        success: false,
        error: `The WMS could not be asked whether order ${reference} already exists (${
          error instanceof Error ? error.message : String(error)
        }), so this push was not re-queued. Try again once the WMS is reachable.`,
      }
    }
    if (presence === 'FOUND') {
      // The warehouse holds the order: if it is PROVABLY this one (it carries this order's own reference), the create landed and only its
      // recording was lost. Bind it (as an unverified id: the push sweep's verify pass proves it before anything acts on it) instead of
      // re-queueing a create. This is the control the parked row has always promised and never had.
      if (connector.reconcileAmbiguousCreate && typeof connector.verifyPushedOrder === 'function') {
        let reconciled: Awaited<ReturnType<NonNullable<typeof connector.reconcileAmbiguousCreate>>>
        try {
          reconciled = await connector.reconcileAmbiguousCreate({ orderNumber: reference, externalReference: link.order.id })
        } catch (error) {
          return {
            success: false,
            error: `The WMS could not be asked which order it holds for ${reference} (${error instanceof Error ? error.message : String(error)}), so nothing was linked. Try again once the WMS is reachable.`,
          }
        }
        if (reconciled.kind === 'ADOPT') {
          // The same bind the sweep makes: the link is bound (the reference proved the identity) and what the warehouse order holds is recorded from its own
          // lines (read only), in one transaction with the order re-read, so the amend pass corrects any difference from the order as IMS has it now.
          let heldItems: Awaited<ReturnType<NonNullable<typeof connector.fetchOrderItemRefs>>> | null = null
          try {
            heldItems = connector.fetchOwnOrderItemRefs ? await connector.fetchOwnOrderItemRefs(reconciled.externalOrderId) : connector.fetchOrderItemRefs ? await connector.fetchOrderItemRefs(reconciled.externalOrderId) : null
          } catch { heldItems = null }
          const linked = await bindAdoptedCreateWithLines(db, {
            linkId: link.id,
            connector: link.connector,
            where: { state: link.state, attempts: link.attempts, dispatchedCallFloor: link.dispatchedCallFloor, externalOrderId: null, pushedAt: link.pushedAt },
            externalOrderId: reconciled.externalOrderId,
            externalOrderNumber: reconciled.externalOrderNumber,
            items: heldItems,
            at: new Date(),
          })
          if (!linked.bound) {
            return {
              success: false,
              error: 'This push changed while you were looking at it. Reload the order and check its current push state before replaying.',
            }
          }
          await logActivity({
            entityType: 'SALES_ORDER',
            entityId: salesOrderId,
            action: 'wms_push_linked',
            tag: 'sync',
            level: 'INFO',
            description: `Linked the order to WMS order ${reconciled.externalOrderNumber}, which the WMS already held under this order's reference (pending verification)`,
          })
          revalidatePath(`/sales/${salesOrderId}`)
          return { success: true }
        }
        if (reconciled.kind === 'UNRESOLVED') {
          return {
            success: false,
            error: `The WMS holds something under reference ${reference} that cannot be proved to be this order: ${reconciled.reason}. Nothing was linked or re-queued — check it in the WMS and resolve it by hand.`,
          }
        }
      }
      return {
        success: false,
        error: `The WMS already holds an order under reference ${reference}. A create was dispatched before and its `
          + 'outcome was never recorded — re-queueing would create a second warehouse order. Link that order to this '
          + 'one, or cancel it in the WMS, before re-pushing.',
      }
    }
    if (presence === 'AMBIGUOUS') {
      return {
        success: false,
        error: `The WMS returned an ambiguous match for reference ${reference}, so it cannot confirm the order is `
          + 'absent. Resolve the ambiguity in the WMS before re-pushing.',
      }
    }
  }

  // Re-queue for the next sweep. The sweep's eligibility (ready + paid + bound)
  // still applies, so a no-longer-eligible order simply won't re-push.
  //
  // o3d-2k5r r3 — COMPARE-AND-SET ON THE EVIDENCE THAT WAS INSPECTED, not a bare update by id.
  //
  // This is the fourth writer that re-opens a create, and it was the only unguarded one. Between
  // the read above and this write, another replay can have re-queued the link and a sweep can have
  // settled it as SYNCED with a fresh external id and push stamp. A bare `update({ where: { id } })`
  // then reverted that settled link to PENDING_CREATE while KEEPING the new id — and
  // createCandidates selects on state alone, so the order was created in the warehouse a second
  // time. Requiring the four columns back means a stale replay matches nothing and is REPORTED as
  // stale rather than silently winning.
  const requeued = await db.wmsOrderPushLink.updateMany({
    where: {
      id: link.id,
      // The state that was INSPECTED, whichever of the two it was — a stale replay must match
      // nothing rather than convert a park it never looked at.
      state: link.state,
      attempts: link.attempts,
      dispatchedCallFloor: link.dispatchedCallFloor,
      externalOrderId: null,
      pushedAt: link.pushedAt,
    },
    // The replay re-creates the WMS order, so any dispatch dead-letter state
    // from the previous order must not carry over (6oyu.2).
    data: {
      state: 'PENDING_CREATE',
      attempts: 0,
      // The two keys have turned (see above): the floor is cleared exactly where attempts is.
      dispatchedCallFloor: 0,
      lastError: null,
      // o3d-2k5r r4: the dispatch stamp is what the claim rule reads as "a create left and we never
      // learned the outcome", so a re-queue that left it in place would be parked straight back by
      // the very next sweep. Clearing it is this action's positive statement that the evidence
      // above was obtained.
      lastAttemptAt: null,
      dispatchFailureCount: 0,
      dispatchLastError: null,
      dispatchDeadLetteredAt: null,
      // ...nor an unresolved-record quarantine (o3d-bjc.9): the unreadable
      // record belonged to the WMS order this replay is about to replace.
      dispatchUnresolvedCount: 0,
      dispatchUnresolvedError: null,
      dispatchUnresolvedAt: null,
      dispatchScopeMismatchCount: 0,
      dispatchScopeMismatchNextAt: null,
    },
  })
  if (requeued.count === 0) {
    return {
      success: false,
      error: 'This push changed while you were looking at it — it is no longer the dead letter that was inspected. '
        + 'Reload the order and check its current push state before replaying.',
    }
  }

  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: salesOrderId,
    action: 'wms_push_replay',
    tag: 'sync',
    level: 'INFO',
    description: 'Re-queued a dead-lettered WMS order push for retry',
  })
  revalidatePath(`/sales/${salesOrderId}`)
  return { success: true }
}
