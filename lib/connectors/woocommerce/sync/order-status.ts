/**
 * Bidirectional order status sync between WooCommerce and IMS.
 */

import { parseWcGmtInstant } from './receipt-settlement-rate'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { INTERNAL_STATUS_TRANSITION_BYPASS } from '@/lib/sales/status-transition-bypass'
import { isPermanentStatusTransitionError, STATUS_GUARD_REFUSAL_PREFIX } from '@/lib/domain/sales/status-transition-errors'
import type { ExternalFulfillmentRefusal } from '@/lib/fulfillment/external-fulfillment'
import { wcFetch, wcPut } from '../api'
import { assertWcAttemptMayWrite } from '../attempt-fence'
import type { WcFullOrder } from './types'
import { isWcStatus, readWcOrderStatus } from './status-mapping'
import type { WcStatusPushTarget } from './completion-eligibility'
import { normaliseWcOrderStatus } from '../order-status-filter'
import { canTransitionSalesOrder, SALES_ORDER_TRANSITIONS } from '@/lib/domain/workflows/sales-order-state'
import type { SalesOrderStatus as WorkflowSalesOrderStatus } from '@/lib/domain/workflows/status-types'
import { noteHandLinkedSkip, surfaceHandLinkedWooStatusChange } from './hand-link'

type SalesOrderStatus = string

/** The slice of the Prisma client the hold proof reads, so a real-database test can hand it the real client. */
type SyncLogReader = { shoppingSyncLog: Pick<typeof db.shoppingSyncLog, 'findMany'> }

/**
 * Whether the NEWEST status IMS pushed for this order to this store order is an on-hold that landed.
 *
 * Only the newest counts. An older on-hold row proves nothing once a later push (the release, `processing`) has
 * been written after it: the store may have been put on hold again by WooCommerce itself, and IMS must not push
 * `processing` over a hold it did not make. Only landed (SYNCED) rows of this connector are read; rows with no
 * status in the payload (other pushes for the same order) are skipped.
 */
export async function imsHoldIsNewestStatusPush(client: SyncLogReader, input: { orderId: string; externalOrderId: string }): Promise<boolean> {
  const rows = await client.shoppingSyncLog.findMany({
    where: { connector: 'woocommerce', direction: 'TO_CONNECTOR', status: 'SYNCED', entityType: 'SalesOrder', entityId: input.orderId, externalId: input.externalOrderId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { payload: true },
    take: 25,
  })
  for (const row of rows) {
    const status = (row.payload as { status?: unknown } | null)?.status
    if (typeof status === 'string') return status === 'on-hold'
  }
  return false
}

// ---------------------------------------------------------------------------
// WC → IMS status sync
// ---------------------------------------------------------------------------

/** Statuses IMS owns once fulfilment has begun: WooCommerce's `processing` is not news about an order in them. */
const IMS_FULFILMENT_IN_PROGRESS: ReadonlySet<string> = new Set(['ALLOCATED', 'PICKING', 'PACKING'])

/**
 * Whether a WooCommerce-reported status may be applied to an order IMS holds in `from` (null = yes).
 *
 * The apply below runs through the full transition bypass, which skips the state machine. So the machine is
 * asked HERE, and a move it does not allow is refused: a SHIPPED / COMPLETED / DELIVERED order never goes
 * backwards because a stale retry, an unrelated plugin save or an admin edit carries `processing`.
 * IMS pushes `processing` only to release a hold it put there itself (the order.release-hold job), never as fulfilment
 * progress, so an order allocation moved to ALLOCATED / PICKING / PACKING still reads `processing` there: that status is
 * not a request to undo the fulfilment progress.
 */
export function wcStatusSyncRefusal(from: string, to: string, current?: { paidAt?: Date | null; demotionBlocker?: string | null }): string | null {
  if (from === to) return null
  if (!(from in SALES_ORDER_TRANSITIONS) || !(to in SALES_ORDER_TRANSITIONS)) return null // a status the machine does not know: not ours to judge
  // The ONE backwards move the sync may make: an order that reached ALLOCATED while unpaid (before allocation stopped advancing unpaid orders) is put back
  // to PENDING_PAYMENT when the store still reports it unpaid. Only with no payment recorded; its allocations are kept (the write is a status change alone).
  if (from === 'ALLOCATED' && to === 'PENDING_PAYMENT' && current && current.paidAt === null) {
    // Only an order nothing has happened to: no shipment (any status), no warehouse push, no withdrawal, not settled outside IMS (decided under the order lock, by lib/domain/sales/awaiting-payment.ts).
    return current.demotionBlocker ? `IMS does not move ${from} back to ${to}: ${current.demotionBlocker}` : null
  }
  if (!canTransitionSalesOrder(from as WorkflowSalesOrderStatus, to as WorkflowSalesOrderStatus)) {
    return `IMS does not allow ${from} -> ${to}`
  }
  if (IMS_FULFILMENT_IN_PROGRESS.has(from) && to === 'PROCESSING') {
    return `${from} is further along than WooCommerce's processing, which IMS does not move backwards`
  }
  return null
}

/**
 * `permanent: true` means a stable business rule refused the transition, so re-delivering the identical
 * webhook re-hits the identical rule. The caller acknowledges those instead of retrying (o3d-bx9).
 *
 * `refusal` is set only when a WC completion was refused by the external-fulfilment rules, and names
 * WHICH rule. A caller that syncs the order's refunds after this — the order webhook does — must ask
 * `externalFulfillmentRefusalAwaitsRefunds` before acting on `permanent`, because a coverage
 * shortfall decided before those refunds land is decided from stale state (o3d-xnwu r2).
 */
export async function syncWcOrderStatus(wcOrder: WcFullOrder): Promise<{
  success: boolean
  error?: string
  permanent?: boolean
  refusal?: ExternalFulfillmentRefusal
}> {
  try {
    const link = await db.shoppingOrderLink.findUnique({
      where: {
        connector_externalOrderId: {
          connector: 'woocommerce',
          externalOrderId: String(wcOrder.id),
        },
      },
      select: {
        handLinked: true,
        order: {
          select: {
            id: true, externalOrderNumber: true, status: true, paidAt: true,
            withdrawalHoldAt: true, withdrawalApprovedAt: true,
          },
        },
      },
    })
    const so = link?.order ?? null
    if (!so) return { success: false, error: `Order not found for WC #${wcOrder.id}` }
    // A HAND-LINKED ORDER IS HANDLED OUTSIDE IMPORT: a storefront status never moves it (nor starts a withdrawal transition or the fulfilment flow).
    if (link?.handLinked) {
      noteHandLinkedSkip('status', wcOrder.id)
      await surfaceHandLinkedWooStatusChange(wcOrder)
      return { success: true }
    }

    // EU right-of-withdrawal (o3d-e1yb). Runs BEFORE the status mapping: the
    // withdrawal statuses have no mapping and would simply be ignored, and —
    // more importantly — a REJECTION arrives as an ordinary status like
    // `processing`, which the mapping would happily apply and thereby let the
    // WMS release pass re-push an order the customer had asked to stop.
    const { handleWcWithdrawalStatus } = await import('./withdrawal')
    const withdrawal = await handleWcWithdrawalStatus(wcOrder, so)
    // Propagate the transition's OWN result. Returning a blanket success would
    // acknowledge the webhook for a hold or cancellation that never landed,
    // and no later delivery would retry it: an identical redelivery classifies
    // as already-held and does nothing.
    if (withdrawal.kind !== 'not-a-withdrawal') return withdrawal.result

    // Resolve IMS status through the ONE reading of a WooCommerce status (o3d-tj6v r4, r5).
    //
    // r4 made the LOOKUP normalised, so a row saved as `wc-completed` against a store reporting
    // `completed` is found. r5 makes the ANSWER shared: `readWcOrderStatus` falls back to the
    // built-in reading of WooCommerce's own statuses — the same rows the install seeds — so a
    // deleted mapping row no longer means "ignore this status" here while it means "default to
    // PROCESSING" in `importWcOrder`. That is finding 4: one normaliser AND one answer, consumed
    // by admission, creation and this sync.
    //
    // `imsStatus === null` still means "ignore": a custom storefront status IMS has no reading of
    // must not be forced onto an order through the full transition bypass. Creation now gives the
    // same answer by declining to create rather than inventing PROCESSING.
    const reading = await readWcOrderStatus(wcOrder.status)
    if (!reading.imsStatus) return { success: true } // no reading = ignore this status

    const targetStatus = reading.imsStatus
    // o3d-ymgc: a refused-completion row on Sync > Exceptions closes when the order has reached a settled status in IMS (the order's real
    // state changed), or when the store sends a NON-completed status that is STRICTLY NEWER than the refusing event. An older event
    // arriving late (a redelivered `processing`) settles nothing. Best effort; the inbox read settles any it misses.
    {
      const completion = await import('./completion-refusal')
      if (['SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED'].includes(so.status)) {
        await completion.resolveWcCompletionRefusal(so.id).catch(() => 0)
      } else if (!isWcStatus(wcOrder.status, 'completed')) {
        await completion.resolveWcCompletionRefusalIfNewer(so.id, completion.wcEventInstant(wcOrder)).catch(() => 0)
      }
    }
    if (targetStatus === so.status) return { success: true } // already in sync

    // Special case: WC completed → run completion flow
    if (isWcStatus(wcOrder.status, 'completed')) {
      // An order held unpaid that the store reports straight as completed (it never passed through `processing`, as a virtual-only order does not) is first
      // released on the store's paid time, by the same release `processing` gives it. Without a paid time it stays held and the completion is refused below.
      const paidByStore = so.status === 'PENDING_PAYMENT' ? storePaidInstant(wcOrder) : null
      if (paidByStore) await releaseOrderPaidInIms(so.id, { storePaidAt: paidByStore })
      const { processWcCompletion } = await import('./completion-flow')
      // CONSUME the outcome (o3d-xnwu). This used to be `await processWcCompletion(...)` followed
      // by an unconditional `{ success: true }`, so a completion that was REFUSED — the order's
      // shipment lines under-covering ordered-net-of-refunds demand, or no physical stock to
      // consume — was reported to the webhook as a clean success. The delivery was acknowledged,
      // the order-sync cursor advanced, and nothing retried or dead-lettered.
      const completion = await processWcCompletion(so.id, wcOrder)
      if (completion.kind === 'refused') {
        // The refusal CODE travels with the verdict (o3d-xnwu r2): the webhook sweeps this order's
        // refunds after this call returns, and one of these refusals is answerable only once that
        // sweep has run. Deciding here which refusals those are would put the knowledge in the
        // wrong module; the caller asks the module that owns the taxonomy.
        return {
          success: false,
          error: completion.error,
          permanent: completion.permanent,
          refusal: completion.refusal,
        }
      }
      return { success: true }
    }

    // Special case: WC refunded → handled by refund sync, not status sync
    if (isWcStatus(wcOrder.status, 'refunded')) return { success: true }

    // Forward-only: the bypass below skips the state machine, so ask it here (o3d-hqvrp.81).
    const refusal = wcStatusSyncRefusal(so.status, targetStatus, { paidAt: so.paidAt })
    if (refusal) {
      // A held import that the allocation already moved on (ALLOCATED / PICKING / PACKING) and whose payment WooCommerce now reports as `processing`:
      // the move is refused, but it IS the release the confirmation waits for (`confirmationOnReleasePendingAt`), so it is claimed here, once.
      if (targetStatus === 'PROCESSING' && IMS_FULFILMENT_IN_PROGRESS.has(so.status)) {
        const paid = wcOrder.date_paid_gmt ? parseWcGmtInstant(wcOrder.date_paid_gmt) : null
        const { releaseStorefrontConfirmationOnPaid } = await import('@/lib/storefront-customer-email')
        const released = await releaseStorefrontConfirmationOnPaid(so.id, paid && Number.isFinite(paid.getTime()) ? { releasedAt: paid } : undefined)
        // The release rolled back (the marker is still armed): fail the delivery so the webhook inbox retries it, instead of acknowledging a lost e-mail.
        if (released.reason === 'error') return { success: false, error: `Could not queue the release confirmation for order #${so.externalOrderNumber}; it will be retried` }
      }
      await logActivity({
        entityType: 'SALES_ORDER', entityId: so.id, action: 'status_sync_skipped_backwards', tag: 'sync', level: 'INFO',
        description: `Left order #${so.externalOrderNumber} at ${so.status}: WooCommerce reported ${wcOrder.status} (${targetStatus}), which would move it backwards (${refusal})`,
        resolveUser: false,
      })
      return { success: true }
    }

    // Standard status update
    const releasedAt = storePaidInstant(wcOrder)
    const { applySalesOrderStatusTransition } = await import('@/app/actions/sales')
    const result = await applySalesOrderStatusTransition(so.id, targetStatus as never, undefined, {
      pushStatusToWooCommerce: false,
      internalBypassToken: INTERNAL_STATUS_TRANSITION_BYPASS,
      // The refusal above read the status BEFORE this write, and the write skips the state machine: a dispatch that
      // committed in between would be overwritten. Asked again against the current status under the order lock.
      guardUnderLock: (current, now) => wcStatusSyncRefusal(current, targetStatus, now),
      // When the store moved the order to a paid status (WooCommerce stamps its paid time on that move): the confirmation of an order imported held is judged on it.
      ...(releasedAt ? { releasedAt } : {}),
    })

    if (!result.success && result.permanent && String(result.error ?? '').startsWith(STATUS_GUARD_REFUSAL_PREFIX)) {
      // The order moved on (allocation) between the read and the write: the same release as above.
      if (targetStatus === 'PROCESSING') {
        const { releaseStorefrontConfirmationOnPaid } = await import('@/lib/storefront-customer-email')
        const released = await releaseStorefrontConfirmationOnPaid(so.id, releasedAt ? { releasedAt } : undefined)
        if (released.reason === 'error') return { success: false, error: `Could not queue the release confirmation for order #${so.externalOrderNumber}; it will be retried` }
      }
      await logActivity({
        entityType: 'SALES_ORDER', entityId: so.id, action: 'status_sync_skipped_backwards', tag: 'sync', level: 'INFO',
        description: `Left order #${so.externalOrderNumber} as it is: it moved on while WooCommerce's ${wcOrder.status} (${targetStatus}) was being applied (${String(result.error).slice(STATUS_GUARD_REFUSAL_PREFIX.length)})`,
        resolveUser: false,
      })
      return { success: true }
    }

    // PAYMENT ARRIVED for an order that was held unpaid (imported PENDING_PAYMENT with its stock reserved, which allocation no longer advances to ALLOCATED): it is
    // released to PROCESSING above, and is allocated again here so it takes the normal post-allocation status (ALLOCATED) at once instead of at the next sweep. Best effort: the reallocation sweep is the backstop.
    if (result.success && targetStatus === 'PROCESSING' && so.status === 'PENDING_PAYMENT') {
      await advanceReleasedOrder(so.id, so.externalOrderNumber)
    }

    // An order the unpaid-reservation sweep released and the store now holds on-hold keeps stock in the store: reserve it again, as an order imported on-hold is.
    if (result.success && targetStatus === 'ON_HOLD') {
      await (await import('./unpaid-reservation-release')).reallocateReleasedOrderOnHold(so.id)
    }

    if (!result.success) {
      await logActivity({
        entityType: 'SALES_ORDER', entityId: so.id, action: 'status_sync_failed', tag: 'sync', level: 'WARNING',
        description: `Could not sync WC status ${wcOrder.status} → ${targetStatus} for order #${so.externalOrderNumber}: ${result.error}`,
        resolveUser: false,
      })
    }

    return result
  } catch (e) {
    return { success: false, error: String(e), permanent: isPermanentStatusTransitionError(e) }
  }
}

/** When the store says the order was paid (`date_paid_gmt`), or null when it gives no readable paid time. */
function storePaidInstant(wcOrder: WcFullOrder): Date | null {
  const paid = wcOrder.date_paid_gmt ? parseWcGmtInstant(wcOrder.date_paid_gmt) : null
  return paid && Number.isFinite(paid.getTime()) ? paid : null
}

/** Re-runs allocation on an order the store just released from PENDING_PAYMENT: it keeps its reservation and takes the ordinary post-allocation status. Never throws. */
export async function advanceReleasedOrder(orderId: string, orderNumber: string | null): Promise<void> {
  try {
    const [{ autoAllocateOrder }, { INTERNAL_ACTION_BYPASS }] = await Promise.all([import('@/app/actions/allocation'), import('@/lib/internal-action-bypass')])
    const allocation = await autoAllocateOrder(orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    if (!allocation.success && !allocation.waitingForRefund && allocation.error !== 'No stock available for allocation') {
      await logActivity({
        entityType: 'SALES_ORDER', entityId: orderId, action: 'status_sync_allocate_after_payment_failed', tag: 'sync', level: 'WARNING', resolveUser: false,
        description: `Order #${orderNumber ?? orderId} was released by the store but allocating it again failed (${allocation.error ?? 'unknown'}); the reallocation sweep will retry.`,
      })
    }
  } catch (error) {
    console.warn(`[order-status] could not allocate released order ${orderId}`, error)
  }
}

/**
 * PAYMENT RECORDED IN IMS (record payment / Mark paid) on an imported shop order that is still PENDING_PAYMENT: the same release the store's `processing` gives it.
 * It moves to PROCESSING (the claim of the held-order confirmation included, as for the sync) and is allocated again, taking the ordinary ALLOCATED status. Nothing else
 * would: the reallocation sweep skips PENDING_PAYMENT. The move runs under the order lock and is refused unless the order is still PENDING_PAYMENT and paid at that
 * instant. Does nothing for any other status, a manual order or a hand-linked one. Throws on a failed move; the allocation step never throws (see advanceReleasedOrder).
 *
 * `store.storePaidAt` is the store's own paid time, given when the store reports a still-held order straight as completed: it is the payment evidence (as `processing`
 * is for the sync, whether or not IMS could record the receipt yet) and the release time the confirmation is judged on.
 */
export async function releaseOrderPaidInIms(orderId: string, store?: { storePaidAt: Date }): Promise<'advanced' | 'not-applicable'> {
  const order = await db.salesOrder.findUnique({
    where: { id: orderId },
    select: { status: true, paidAt: true, externalOrderNumber: true, shoppingLinks: { where: { handLinked: false }, select: { id: true }, take: 1 } },
  })
  if (!order || order.status !== 'PENDING_PAYMENT' || (order.paidAt === null && !store) || order.shoppingLinks.length === 0) return 'not-applicable'
  const { applySalesOrderStatusTransition } = await import('@/app/actions/sales')
  const moved = await applySalesOrderStatusTransition(orderId, 'PROCESSING' as never, undefined, {
    pushStatusToWooCommerce: false,
    internalBypassToken: INTERNAL_STATUS_TRANSITION_BYPASS,
    guardUnderLock: (current, now) => (current === 'PENDING_PAYMENT' && (now.paidAt !== null || store) ? null : 'the order is no longer waiting for payment'),
    ...(store ? { releasedAt: store.storePaidAt } : {}),
  })
  if (!moved.success) {
    if (moved.permanent) return 'not-applicable' // it moved on (or was unpaid again) between the read and the lock: nothing to release
    throw new Error(moved.error ?? 'Could not release the paid order')
  }
  await advanceReleasedOrder(orderId, order.externalOrderNumber)
  return 'advanced'
}

// ---------------------------------------------------------------------------
// IMS → WC status push
// ---------------------------------------------------------------------------

// Only push these IMS statuses to WC
export const IMS_TO_WC: Partial<Record<SalesOrderStatus, string>> = {
  SHIPPED: 'completed',
  CANCELLED: 'cancelled',
  ON_HOLD: 'on-hold',
}

/**
 * What a status push actually did (o3d-zvec.15). It used to return void, so a failed read, a refused
 * write and a thrown error were all indistinguishable from success: the facade reported success and
 * no caller could retry. Callers that need durability (the order-completion job) map these onto a
 * retry / success / dead-letter decision.
 */
export type WcStatusPushOutcome =
  | { kind: 'pushed' }
  | { kind: 'already-at-target' }
  /** No WooCommerce equivalent for this IMS status, the order is missing, or it is not a WooCommerce order. */
  | { kind: 'not-applicable' }
  /**
   * WooCommerce holds the order in a status IMS must not push over. `class` says why: `finalised` (settled,
   * left alone), `not-ready` (a completion onto an order not in flight), `unknown` (a status IMS has no reading
   * of) and `needs-operator` (a cancel/hold onto a partial-shipped or EU-withdrawal order, which is never pushed
   * automatically: someone has to decide what it means in the storefront).
   */
  | { kind: 'ineligible'; wcStatus: string; class: 'finalised' | 'not-ready' | 'unknown' | 'needs-operator'; detail?: string }
  /**
   * The PUT returned without an HTTP error but the order it echoes is NOT in the requested status (or carries none):
   * a store plugin rewrote or rejected the transition while answering 200. The write is NOT confirmed, so it is
   * neither recorded as pushed nor counted as done; the caller retries and the next attempt re-reads the store.
   */
  | { kind: 'unconfirmed'; requested: string; observed: string | null; error: string }
  | { kind: 'read-failed'; error: string }
  | { kind: 'write-failed'; error: string }
  | { kind: 'error'; error: string }

/**
 * What a status push is asked for. An IMS status that has a WooCommerce equivalent (IMS_TO_WC), or the dedicated
 * `RELEASED_FROM_HOLD`: the ONLY way `processing` is ever pushed (the durable order.release-hold job), so no generic
 * caller handing over PROCESSING can write it.
 */
export type WcStatusPushRequest = SalesOrderStatus | 'RELEASED_FROM_HOLD'
export const WC_RELEASE_HOLD_REQUEST = 'RELEASED_FROM_HOLD' as const

export async function pushImsStatusToWc(orderId: string, newStatus: WcStatusPushRequest): Promise<WcStatusPushOutcome> {
  try {
    const externalStatus = newStatus === WC_RELEASE_HOLD_REQUEST ? 'processing' : IMS_TO_WC[newStatus]
    if (!externalStatus) return { kind: 'not-applicable' } // no WC equivalent

    const order = await db.salesOrder.findUnique({
      where: { id: orderId },
      select: {
        externalOrderNumber: true,
        trackingNumber: true,
        shippingService: true,
        shoppingLinks: {
          where: { connector: 'woocommerce' },
          select: { externalOrderId: true, externalOrderNumber: true, handLinked: true },
          take: 1,
        },
      },
    })
    const wcLink = order?.shoppingLinks[0]
    if (!order) return { kind: 'not-applicable' }
    if (!wcLink?.externalOrderId) return { kind: 'not-applicable' } // not a WC order
    // A hand-linked order is managed entirely in IMS: no completion write-back to the storefront order.
    if (wcLink.handLinked) {
      noteHandLinkedSkip('status-push', wcLink.externalOrderId)
      return { kind: 'not-applicable' }
    }
    const wcRef = wcLink.externalOrderNumber ?? order.externalOrderNumber

    // Idempotent: skip the PUT when WooCommerce is already at the target status.
    // Re-PUTting the same status risks re-firing storefront transition hooks (e.g. the
    // AST despatch email) when another integration already moved the order — split-order
    // completion via the companion plugin, or a WMS bridge pushing the status directly
    // during the cutover period.
    const currentWc = await wcFetch(`/orders/${wcLink.externalOrderId}`)
    const wcStatus = (currentWc.data as { status?: string } | null)?.status
    if (!currentWc.error && wcStatus === externalStatus) return { kind: 'already-at-target' }

    // Eligibility guard (o3d-zvec.4 check 1, o3d-zvec.15). A COMPLETION is a promotion: it fires
    // WooCommerce's completed-order machinery (customer email, downloads), so it is pushed only to an
    // order the storefront still holds in flight — decided by classifyWcCompletionEligibility from the
    // importer's own reading of the status, NOT by a literal `processing`, so a custom ready status
    // mapped to PROCESSING still completes. An unreadable status FAILS CLOSED and is reported as
    // `read-failed` (never as success) so the caller retries. Cancel/hold pushes are guarded by the
    // generalised rule (classifyWcStatusPushEligibility) just below (o3d-6ldlj).
    if (externalStatus === 'completed') {
      if (currentWc.error) {
        await logActivity({
          entityType: 'SALES_ORDER', entityId: orderId, action: 'wc_completion_skipped', tag: 'sync', level: 'WARNING',
          description: `Did not push ${externalStatus} to WC order #${wcRef}: could not read its current status (${currentWc.error})`,
          resolveUser: false,
        })
        return { kind: 'read-failed', error: String(currentWc.error) }
      }
      const { readWcCompletionEligibility } = await import('./completion-eligibility')
      const { eligibility, slug } = await readWcCompletionEligibility(wcStatus, externalStatus)
      if (eligibility === 'already-at-target') return { kind: 'already-at-target' }
      if (eligibility !== 'eligible') {
        const cls = eligibility === 'ineligible-finalised' ? 'finalised' : (eligibility === 'ineligible-not-ready' ? 'not-ready' : 'unknown')
        await logActivity({
          entityType: 'SALES_ORDER', entityId: orderId, action: 'wc_completion_skipped', tag: 'sync',
          level: cls === 'finalised' ? 'INFO' : 'WARNING',
          description: `Did not push ${externalStatus} to WC order #${wcRef}: it is "${slug}" (${cls === 'finalised' ? 'already finalised, so it was left as it is' : cls === 'not-ready' ? 'not ready to complete' : 'a status IMS has no reading of; add a status mapping for it'})`,
          resolveUser: false,
        })
        return { kind: 'ineligible', wcStatus: slug, class: cls }
      }
    }

    // CANCEL / HOLD (o3d-6ldlj). This used to have NO guard: a failed GET was ignored and the PUT went out BLIND,
    // and an IMS cancel PUT `cancelled` over a WooCommerce order that was completed or refunded (firing
    // WooCommerce's own cancel handling). Now the same two rules as a completion: an unreadable status FAILS
    // CLOSED (`read-failed`, so the caller retries) and the classifier decides from the importer's reading.
    // The activity rows for a refusal are written by the caller (the durable job), which knows which attempt
    // of how many this is; only the unreadable status is logged here, as the completion path does.
    const statusPushTarget: WcStatusPushTarget | null = externalStatus === 'cancelled'
      ? { wc: 'cancelled', ims: 'CANCELLED' }
      : (externalStatus === 'on-hold' ? { wc: 'on-hold', ims: 'ON_HOLD' } : (externalStatus === 'processing' ? { wc: 'processing', ims: 'PROCESSING' } : null))
    if (statusPushTarget) {
      if (currentWc.error) {
        await logActivity({
          entityType: 'SALES_ORDER', entityId: orderId, action: 'wc_status_push_skipped', tag: 'sync', level: 'WARNING',
          description: `Did not push ${externalStatus} to WC order #${wcRef}: could not read its current status (${currentWc.error}), so this attempt sent nothing and the push will be retried`,
          resolveUser: false,
        })
        return { kind: 'read-failed', error: String(currentWc.error) }
      }
      const { readWcStatusPushEligibility } = await import('./completion-eligibility')
      const { eligibility, slug, cause } = await readWcStatusPushEligibility(wcStatus, statusPushTarget)
      switch (eligibility) {
        case 'eligible':
          // A release moves an on-hold store order to processing, which means PAID to WooCommerce (customer email, and
          // in P1 possibly the warehouse). So it only goes over a hold IMS ITSELF put there: WooCommerce also holds an
          // unpaid order on its own (bank transfer, cheque), and IMS must never turn that into processing. The proof is
          // the sync-log row written when IMS's on-hold push landed.
          if (statusPushTarget.wc === 'processing') {
            const proof = await imsHoldIsNewestStatusPush(db, { orderId, externalOrderId: wcLink.externalOrderId })
            if (!proof) {
              return {
                kind: 'ineligible', wcStatus: wcStatus ?? 'on-hold', class: 'needs-operator',
                detail: 'it is on-hold but IMS has no record of putting it on hold (WooCommerce, or a payment method such as bank transfer, holds an unpaid order itself), and releasing it would tell WooCommerce the order is paid',
              }
            }
          }
          break
        case 'already-at-target':
          return { kind: 'already-at-target' }
        case 'ineligible-finalised':
          return { kind: 'ineligible', wcStatus: slug, class: 'finalised' }
        case 'ineligible-needs-operator':
          return { kind: 'ineligible', wcStatus: slug, class: 'needs-operator', ...(cause ? { detail: cause } : {}) }
        case 'ineligible-unknown':
          return { kind: 'ineligible', wcStatus: slug, class: 'unknown' }
        default: {
          const unhandled: never = eligibility
          throw new Error(`unhandled status-push eligibility ${String(unhandled)}`)
        }
      }
    }

    // The attempt fence (attempt-fence.ts): refuse the write if the completion attempt's deadline has passed or
    // this worker no longer owns its job. A no-op for every caller that is not a completion attempt. Thrown,
    // so the outer catch reports it as a retryable `error`.
    await assertWcAttemptMayWrite()

    const { data: pushedOrder, error } = await wcPut(`/orders/${wcLink.externalOrderId}`, { status: externalStatus })

    if (error) {
      await logActivity({
        entityType: 'SALES_ORDER', entityId: orderId, action: 'wc_push_failed', tag: 'sync', level: 'WARNING',
        description: `Failed to push status ${newStatus} → ${externalStatus} to WC order #${wcRef}: ${error}`,
        resolveUser: false,
      })
      return { kind: 'write-failed', error: String(error) }
    }

    // CONFIRM THE WRITE (o3d-6ldlj round 2): a 200 is not proof the status changed. A store plugin can rewrite or
    // reject a transition and still answer 200 with the order as it stands. Require the echoed status to BE the
    // requested slug; otherwise report `unconfirmed` and record nothing as pushed.
    const echoedStatus = (pushedOrder as { status?: unknown } | null)?.status
    const observedSlug = typeof echoedStatus === 'string' && echoedStatus.trim() !== '' ? normaliseWcOrderStatus(echoedStatus) : null
    if (observedSlug !== externalStatus) {
      const message = observedSlug === null
        ? `WooCommerce answered without a status instead of ${externalStatus}`
        : `WooCommerce answered with status ${observedSlug} instead of ${externalStatus}`
      await logActivity({
        entityType: 'SALES_ORDER', entityId: orderId, action: 'wc_status_push_unconfirmed', tag: 'sync', level: 'WARNING',
        description: `Pushed status ${newStatus} → ${externalStatus} to WC order #${wcRef} but it was not confirmed: ${message}. The next attempt re-reads the order first.`,
        resolveUser: false,
      })
      return { kind: 'unconfirmed', requested: externalStatus, observed: observedSlug, error: message }
    }

    // Record WHEN our write landed, straight from WooCommerce's own clock.
    //
    // This is what lets the echo check identify OUR write rather than guessing from the
    // status string. WC stamps date_modified_gmt on every change, so the echo of this
    // push carries exactly this timestamp, while any later change (a refund, an edit)
    // carries a greater one. Comparing status alone cannot tell those apart, which is
    // how refunds were being discarded (o3d-uxv).
    const pushedDateModifiedGmt = (pushedOrder as { date_modified_gmt?: string } | null)?.date_modified_gmt

    await db.shoppingSyncLog.create({
      data: {
        direction: 'TO_CONNECTOR',
        status: 'SYNCED',
        entityType: 'SalesOrder',
        entityId: orderId,
        externalId: wcLink.externalOrderId,
        payload: JSON.parse(JSON.stringify({ status: externalStatus, pushedDateModifiedGmt })),
        syncedAt: new Date(),
      },
    })

    await logActivity({
      entityType: 'SALES_ORDER', entityId: orderId, action: 'wc_status_pushed', tag: 'sync', level: 'INFO',
      description: `Pushed status ${externalStatus} to WC order #${wcRef}`,
      resolveUser: false,
    })
    return { kind: 'pushed' }
  } catch (error) {
    // Reported, not swallowed: a caller that retries needs to know. The facade turns this into
    // `success: false`; the callers that stay fire-and-forget log it.
    return { kind: 'error', error: error instanceof Error ? error.message : String(error) }
  }
}
