import { classifyStockEnqueueFailure } from '@/lib/domain/integrations/stock-enqueue-failure'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { getMaintenanceModeResponse } from '@/lib/maintenance-mode'
import { isIntegrationPluginEnabled } from '@/lib/integration-plugins'
import { scheduleInboxDrain } from '@/lib/jobs/shopping/drain-inbox'
import { importWcOrder } from '@/lib/connectors/woocommerce/sync/order-import'
import { isWcOrderAnonymised } from '@/lib/connectors/woocommerce/sync/anonymisation'
import { syncWcOrderStatus } from '@/lib/connectors/woocommerce/sync/order-status'
import { externalFulfillmentRefusalAwaitsRefunds } from '@/lib/fulfillment/external-fulfillment'
import {
  refundOutcomeFailed,
  syncRefundsForOrder,
  syncWcRefund,
  type RefundSweepResult,
} from '@/lib/connectors/woocommerce/sync/refund-sync'
import { shouldSuppressWcOrderWebhookEcho } from '@/lib/connectors/woocommerce/sync/order-webhook-echo'
import { importWcProductForWebhook } from '@/lib/connectors/woocommerce/sync/product-webhook-import'
import {
  enqueueAndProcessImmediateWcStockSync,
  recordIncomingWcWebhook,
  shouldSuppressWcWebhookEcho,
} from '@/lib/connectors/woocommerce/sync/stock-sync-jobs'
import { rerunDeferredWcOrderDivergence } from '@/lib/connectors/woocommerce/sync/order-divergence'
import { queueRefundStockCorrections } from '@/lib/connectors/woocommerce/sync/refund-stock-correction'
import { verifyWcWebhook } from '@/lib/connectors/woocommerce/sync/webhook-verify'
import { readWcProductImportDecision } from '@/lib/connectors/woocommerce/sync/product-push-gate'
import { judgeWebhookOrigin, type WebhookOriginJudgement } from '@/lib/connectors/webhook-origin'
import { readWcDeliveryOrigin } from '@/lib/connectors/woocommerce/webhook-origin'
import {
  createShoppingWebhookEventRepository,
  persistWcWebhookEvent,
  type PersistWcWebhookEventResult,
  type ShoppingWebhookEventRepository,
} from '@/lib/connectors/woocommerce/webhook-inbox'
import type { WcFullOrder, WcFullProduct, WcRefund } from '@/lib/connectors/woocommerce/sync/types'
import type { WcAdmissionRefusalReason } from '@/lib/connectors/woocommerce/sync/order-admission'
import type { ShoppingWebhookResource } from '@/lib/shopping'
import { getSettingValue } from '@/lib/settings-store'

type JsonParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; response: NextResponse }

const MAX_WEBHOOK_EXTERNAL_EVENT_ID_LENGTH = 256

/** @internal Test-only dependency injection for webhook unit tests. */
export type WcWebhookDependencies = {
  getMaintenanceModeResponse: (kind: 'cron' | 'webhook') => Promise<NextResponse | null>
  verifyWebhook: (body: string, signature: string | null) => Promise<boolean>
  recordWebhookReceipt: (resource: ShoppingWebhookResource) => Promise<void>
  getWebhookProcessingGate: () => Promise<{
    enabled: boolean
    reason?: 'woocommerce_plugin_disabled' | 'wc_sync_disabled'
  }>
  persistWebhookEvent: typeof persistWcWebhookEvent
  webhookEventRepository: ShoppingWebhookEventRepository
  handleOrderWebhook: (payload: unknown, topic: string | null) => Promise<Response>
  handleProductWebhook: (payload: unknown, originAttestation: string, receivedAt?: Date) => Promise<Response>
  handleRefundWebhook: (payload: unknown) => Promise<Response>
}

function parseWebhookJson<T>(body: string): JsonParseResult<T> {
  try {
    return { ok: true, value: JSON.parse(body) as T }
  } catch (error) {
    console.warn('[woocommerce-webhook] JSON parse failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return {
      ok: false,
      response: NextResponse.json({ success: false, error: 'Malformed JSON body' }, { status: 400 }),
    }
  }
}

async function recordWebhookReceipt(resource: ShoppingWebhookResource) {
  const receivedAt = new Date().toISOString()
  const keys = ['wc_webhook_last_received_at']

  if (resource === 'orders') keys.push('wc_order_webhook_last_received_at')
  if (resource === 'products') keys.push('wc_product_webhook_last_received_at')

  await Promise.all(
    keys.map((key) =>
      db.setting.upsert({
        where: { key },
        create: { key, value: receivedAt },
        update: { value: receivedAt },
      }),
    ),
  )
}

function getWebhookHeaders(request: Request) {
  // WC versions and helper plugins have used different delivery-id headers.
  // Persist a bounded copy for operator lookup only; idempotency stays based on
  // the signed body hash because delivery ids can vary across redeliveries.
  const rawExternalEventId = request.headers.get('x-wc-webhook-delivery-id')
    ?? request.headers.get('x-wc-webhook-event-id')
    ?? request.headers.get('x-wc-webhook-id')
  return {
    signature: request.headers.get('x-wc-webhook-signature'),
    topic: request.headers.get('x-wc-webhook-topic'),
    externalEventId: rawExternalEventId
      ? rawExternalEventId.slice(0, MAX_WEBHOOK_EXTERNAL_EVENT_ID_LENGTH)
      : null,
  }
}

function isWebhookPing(signature: string | null, topic: string | null) {
  return !signature && !topic
}

function isSignedActionPing(topic: string | null) {
  return !!topic && topic.startsWith('action.')
}

/**
 * czuf4: connector-owned rule for whether an empty request body is acceptable for an
 * inbound WooCommerce webhook — used by the generic shopping webhook route so its
 * body-reader doesn't hardcode WooCommerce header/topic quirks. WooCommerce may send
 * unsigned empty-body pings and signed `action.*` hooks with no JSON payload; signed
 * real webhooks still verify downstream.
 */
export function isEmptyWcWebhookBodyAllowed(request: Request): boolean {
  const { signature, topic } = getWebhookHeaders(request)
  return isWebhookPing(signature, topic) || isSignedActionPing(topic)
}

/**
 * A COMPLETE order delivery is recorded here and ONLY here. It must never touch `last_wc_order_sync_at`.
 *
 * That key is the `?modified_after=` the poll sweep reads from, and the SWEEP OWNS IT: it commits
 * max(stored, read-start - 120 s) only after a walk that ended cleanly on an empty page (see
 * read-cursor.ts). A webhook that stamped it to NOW moved it past an older order whose own webhook
 * had been missed - delivery for order B advanced the cursor beyond order A's modification time, so
 * the next sweep never read A. A webhook knows about the one order it carries; the cursor is a claim
 * about every order before it. So the webhook keeps its own stamp, and nothing reads that stamp as a
 * sweep position.
 */
export const WC_ORDER_WEBHOOK_LAST_PROCESSED_SETTING = 'wc_order_webhook_last_processed_at'
export const WC_PRODUCT_WEBHOOK_LAST_PROCESSED_SETTING = 'wc_product_webhook_last_processed_at'

export async function recordWcWebhookProcessed(key: string) {
  const value = new Date().toISOString()
  await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
}

/** Exported so the database test drives the real write, not a re-spelling of it. */
export async function recordWcOrderWebhookProcessed() {
  await recordWcWebhookProcessed(WC_ORDER_WEBHOOK_LAST_PROCESSED_SETTING)
}

// o3d-mqz: throttle the "initial import pending" skip WARNING so a live store's order webhook volume
// can't spam the activity log — one line per hour is enough to make the gap visible.
export const INITIAL_IMPORT_SKIP_LOG_THROTTLE_MS = 60 * 60 * 1000
const INITIAL_IMPORT_SKIP_LOG_KEY = 'wc_initial_import_pending_skip_last_logged_at'

/**
 * Whether a fresh initial-import-pending skip WARNING is due, given when one was last logged (o3d-mqz).
 * True on no prior log, an unparseable timestamp (fail toward visibility), or once the throttle window
 * has elapsed. Pure so the throttle is unit-testable without the db/clock.
 */
export function shouldLogInitialImportPendingSkip(
  lastLoggedAtIso: string | null | undefined,
  nowMs: number,
): boolean {
  return shouldLogThrottledWebhookSkip(lastLoggedAtIso, nowMs)
}

/**
 * The same throttle, for any webhook skip that ACKs 200 and drops the delivery. Shared rather than
 * copied so a second silent-drop site cannot pick a different window by accident. Fails toward
 * VISIBILITY: no prior record or an unparseable one logs.
 */
export function shouldLogThrottledWebhookSkip(
  lastLoggedAtIso: string | null | undefined,
  nowMs: number,
  throttleMs: number = INITIAL_IMPORT_SKIP_LOG_THROTTLE_MS,
): boolean {
  const lastMs = lastLoggedAtIso ? Date.parse(lastLoggedAtIso) : NaN
  return !Number.isFinite(lastMs) || nowMs - lastMs >= throttleMs
}

/**
 * Surface the initial-import-pending order-webhook discard (o3d-mqz). The guard below ACKs 200 and drops
 * every order webhook until wc_initial_import_completed is set, while wc_order_webhook_last_received_at
 * (ticked BEFORE the guard) keeps updating — so "webhooks arriving" reads healthy while NO order imports.
 * Emit a throttled WARNING so that silent gap is visible. Never throws — telemetry must not break the ACK.
 */
async function logInitialImportPendingSkip(): Promise<void> {
  try {
    const last = await db.setting.findUnique({ where: { key: INITIAL_IMPORT_SKIP_LOG_KEY } })
    if (!shouldLogInitialImportPendingSkip(last?.value, Date.now())) return
    await db.setting.upsert({
      where: { key: INITIAL_IMPORT_SKIP_LOG_KEY },
      create: { key: INITIAL_IMPORT_SKIP_LOG_KEY, value: new Date().toISOString() },
      update: { value: new Date().toISOString() },
    })
    await logActivity({
      entityType: 'SYNC',
      action: 'wc_order_webhook_skipped_initial_import_pending',
      tag: 'sync',
      level: 'WARNING',
      description: 'WooCommerce order webhooks are arriving but being SKIPPED — the initial order import '
        + 'has not been run (wc_initial_import_completed is not set), so no orders are importing. Run the '
        + 'initial import from the Sync page, or ignore if this store is not meant to import Woo orders.',
      resolveUser: false,
    })
  } catch (e) {
    console.error('o3d-mqz: failed to log initial-import-pending skip', e)
  }
}

// o3d-tj6v r3: throttle key for the "status not selected" order-webhook skip. Separate from the
// initial-import key so one silent drop cannot mask the other, sharing the same window.
// r5: one key PER REASON, for the same reason the initial-import key is separate — a store with a
// permanently excluded status would otherwise hold the window open and hide the first order whose
// WooCommerce status IMS has no mapping for, which is a different problem with a different fix.
const STATUS_NOT_ADMITTED_LOG_KEY = 'wc_order_webhook_status_not_admitted_last_logged_at'
const STATUS_NOT_MAPPED_LOG_KEY = 'wc_order_webhook_status_not_mapped_last_logged_at'
/**
 * Its OWN throttle window (r13). The two status keys throttle a decision the operator made on
 * purpose and will see a hundred times; a missing currency is a fault in what WooCommerce sent, and
 * sharing a window with the status skips would let an hour of routine excluded-status deliveries
 * swallow the one line that reports it.
 */
const CURRENCY_MISSING_LOG_KEY = 'wc_order_webhook_currency_missing_last_logged_at'

/**
 * Make the admission refusal visible. The delivery is ACKed, so without this the boundary would be
 * enforced exactly as silently as it was previously ignored — and an operator who unticked a status
 * months ago has no other way to find out why a particular order is missing. Throttled like the
 * initial-import skip, because an excluded status on a busy store is a high-volume event. Never
 * throws: telemetry must not turn an acknowledged skip into a retried failure.
 */
async function logWcOrderWebhookNotAdmitted(
  wcOrder: WcFullOrder,
  topic: string | null,
  reason: WcAdmissionRefusalReason,
  configured: string[],
): Promise<void> {
  // A guard block wrote its own ERROR activity row when it first recorded the order, and the order is
  // listed under Sync > Exceptions; this throttled admission notice would only repeat it.
  if (reason === 'tax_rate_unmapped' || reason === 'coupon_refused') return
  const notAdmitted = reason === 'status_not_admitted'
  const currencyMissing = reason === 'currency_missing'
  const key = currencyMissing
    ? CURRENCY_MISSING_LOG_KEY
    : (notAdmitted ? STATUS_NOT_ADMITTED_LOG_KEY : STATUS_NOT_MAPPED_LOG_KEY)
  try {
    const last = await db.setting.findUnique({ where: { key } })
    if (!shouldLogThrottledWebhookSkip(last?.value, Date.now())) return
    await db.setting.upsert({
      where: { key },
      create: { key, value: new Date().toISOString() },
      update: { value: new Date().toISOString() },
    })
    await logActivity({
      entityType: 'SYNC',
      action: currencyMissing
        ? 'wc_order_webhook_currency_missing'
        : (notAdmitted ? 'wc_order_webhook_status_not_admitted' : 'wc_order_webhook_status_not_mapped'),
      tag: 'sync',
      // WARNING, where the two status skips are INFO: those record a decision the operator made,
      // this one records that WooCommerce sent a payload IMS could not read a currency out of.
      level: currencyMissing ? 'WARNING' : 'INFO',
      description: currencyMissing
        ? `WooCommerce pushed order #${wcOrder.number} without a usable currency `
          + `(IMS read ${typeof wcOrder.currency === 'string' && wcOrder.currency.trim() !== '' ? `"${wcOrder.currency}"` : 'an empty value'}), `
          + 'so it was NOT imported. IMS will not assume one — the currency decides the FX rate, the '
          + 'ledger the invoice posts in and the bank account a payment settles into, and an order '
          + 'created on a guessed currency agrees with itself everywhere it is wrong. The order is '
          + 'queued for retry BY ORDER ID and the fifteen-minute sweep re-reads the LIVE order, so it '
          + 'imports itself as soon as the store states a currency. Further skips are logged at most hourly.'
        : notAdmitted
        ? `WooCommerce pushed order #${wcOrder.number} with status "${wcOrder.status}", which is not `
          + 'in the "Import order statuses" selection under Sync -> WooCommerce -> Order Sync '
          + `(currently ${configured.length > 0 ? configured.join(', ') : 'none selected'}), so it was not imported. `
          + 'It is queued for retry BY ORDER ID and imported by the next sweep after you tick that status — '
          + 'it does not depend on WooCommerce sending this order again. Further skips are logged at most hourly.'
        : `WooCommerce pushed order #${wcOrder.number} with status "${wcOrder.status}", which IMS has no reading `
          + 'of: there is no status mapping row for it and it is not one of WooCommerce\'s own statuses. It was '
          + 'NOT imported, because creating it would mean inventing a lifecycle status for it — the same answer '
          + 'the status sync gives for an order IMS already holds. Add a mapping under Sync -> WooCommerce -> '
          + 'Status Mappings; the order is queued for retry by order id. Further skips are logged at most hourly.',
      metadata: {
        externalOrderId: wcOrder.id,
        topic,
        status: wcOrder.status,
        reason,
        configured,
        // The raw field, so the record distinguishes "absent" from "blank" from "not a code".
        currency: wcOrder.currency ?? null,
      },
      resolveUser: false,
    })
  } catch (e) {
    console.error('o3d-tj6v r3: failed to log a not-admitted order webhook', e)
  }
}

/**
 * A shop refund of an order IMS does not hold gets a task (sync/prestart-refund.ts; does nothing while its switch is off). `failure` means the task could
 * not be written, and the delivery must be answered with an error so the shop sends it again.
 */
async function noticeUnheldRefunds(
  externalOrderId: number,
  input: { order?: WcFullOrder; refundIds?: number[]; refunds?: WcRefund[] },
): Promise<{ applies: boolean; failure?: string }> {
  try {
    const { noticeUnheldShopOrderRefunds } = await import('./sync/prestart-refund')
    return { applies: (await noticeUnheldShopOrderRefunds(externalOrderId, input)).applies }
  } catch (error) {
    console.error('[wc-prestart-refund] could not write the task for a shop refund', error)
    return { applies: false, failure: `prestart refund task: ${error instanceof Error ? error.message : String(error)}` }
  }
}

async function handleOrderWebhook(payload: unknown, topic: string | null) {
  const initialImportDone = await db.setting.findUnique({ where: { key: 'wc_initial_import_completed' } })
  if (initialImportDone?.value !== 'true') {
    // A WITHDRAWAL is still recorded, even though the order itself is not
    // imported yet (o3d-d82p). Initial import works from page snapshots, so an
    // order that moves to a withdrawal status after its page was fetched has
    // nothing else to catch it: dropping this event let it land as paid
    // PROCESSING with no marker, and initial-import completion then sets the
    // poll cursor past the change. The tombstone is what the initial-import
    // loop consults, so it must exist before that loop reaches the order.
    if (topic === 'order.created' || topic === 'order.updated') {
      const {
        recordWithdrawalSuppressionIfWithdrawn, applyWithdrawalToLinkedOrder,
      } = await import('./sync/withdrawal')
      try {
        // An order imported EARLIER in this same still-running job is already
        // linked, and the job never revisits it — a tombstone alone would just
        // sit there while a paid PROCESSING order stayed fulfillable. Apply the
        // withdrawal to it directly.
        // A WooCommerce-ANONYMISED delivery for an order an earlier part of this job already imported is mirrored here (under the first-import
        // lock), not dropped: the job never revisits that order, so nothing else would erase it. An order not imported yet is imported later
        // from a fresh read, which carries the marker.
        if (isWcOrderAnonymised(payload as WcFullOrder)) {
          const { mirrorWcAnonymisationIfHeld } = await import('./sync/anonymisation-mirror')
          await mirrorWcAnonymisationIfHeld(payload as WcFullOrder)
        }
        const applied = await applyWithdrawalToLinkedOrder(payload as WcFullOrder)
        if (!applied) await recordWithdrawalSuppressionIfWithdrawn(payload as WcFullOrder)
      } catch (e) {
        // Do NOT swallow this. Returning 200 marks the event processed, and a
        // transient database failure here recreates the exact lost-withdrawal
        // race this guard exists to close.
        console.error('o3d-d82p: failed to record a withdrawal during initial import', e)
        return NextResponse.json(
          { ok: false, error: 'Could not record the withdrawal; redeliver' },
          { status: 503 },
        )
      }
    }
    // Behaviour unchanged (still ACK 200 — WC's finite retries must not pile up); the skip is now visible.
    await logInitialImportPendingSkip()
    return NextResponse.json({ ok: true, skipped: 'initial_import_pending' })
  }

  if (topic === 'refund.created') {
    const wcRefund = payload as WcRefund
    const failures: string[] = []
    if (typeof wcRefund.parent_id === 'number') {
      try {
        const refundResult = await syncWcRefund(wcRefund.parent_id, wcRefund)
        // o3d-xnwu r4: a FAILURE is reported; an ending that applied nothing but is not a failure
        // (a quarantined park, a chargeback suppression) is not, exactly as before — this delivery
        // owes nothing more, and retrying it would hammer a condition only an operator can clear.
        if (refundOutcomeFailed(refundResult.outcome)) failures.push(`syncWcRefund: ${refundResult.error ?? 'unknown error'}`)
      } catch (e) {
        failures.push(`syncWcRefund: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    if (failures.length === 0) {
      await recordWcOrderWebhookProcessed()
      return NextResponse.json({ ok: true })
    }
    // An order IMS does not hold cannot take the refund. Once its task is written the delivery owes nothing more; it imported nothing, so the cursor stays.
    if (typeof wcRefund.parent_id === 'number') {
      const noticed = await noticeUnheldRefunds(wcRefund.parent_id, { refunds: [wcRefund] })
      if (noticed.applies) return NextResponse.json({ ok: true, skipped: 'order_not_held' })
      if (noticed.failure) failures.push(noticed.failure)
    }
    await logActivity({
      entityType: 'SYNC',
      action: 'wc_order_webhook_failed',
      tag: 'sync',
      level: 'WARNING',
      description: `WooCommerce refund webhook failed; cursor not advanced so polling can retry`,
      metadata: { externalRefundId: wcRefund.id, parentOrderId: wcRefund.parent_id, failures },
    })
    // Return HTTP 500 so WooCommerce retries delivery (it treats any 2xx as
    // delivered, regardless of body). Polling reconcile is suppressed while
    // webhooks are primary, so we rely on WC's retry to recover.
    return NextResponse.json({ ok: false, failures }, { status: 500 })
  }

  const wcOrder = payload as WcFullOrder

  // `wc_sync_order_statuses` IS consulted here (o3d-tj6v r3). Round 2 exempted the webhook and
  // stated the exemption in the UI; a control that is advertised and then not enforced is the very
  // thing this branch exists to remove, and with webhooks enabled this is how nearly every order
  // arrives — so "Import order statuses" governed almost nothing.
  //
  // It governs the webhook as an ADMISSION boundary, not as a filter on every event: an order IMS
  // ALREADY HAS is never gated (that is what stops IMS silently disagreeing with the store about an
  // order it holds), while an order IMS has never seen is created only if the status it currently
  // carries is admitted. An excluded order that later moves into an admitted status is imported by
  // THAT update, from its own full payload — it never needed an `order.created` behind it.
  //
  // NOTHING IS RESOLVED HERE AT ALL (r5). Round 3 read the order link here; round 4 replaced that
  // with a settings read here and passed the answer down. Both are the same mistake in different
  // sizes — a decision taken in this handler and acted on inside `importWcOrder`, with a withdrawal
  // fence and a live-store read in between. `importWcOrder` is gated BY DEFAULT and resolves the
  // selection itself, at the read that decides create-versus-update, so this handler carries no
  // admission answer that could be stale by the time it is used, and no ingress path can be built
  // that forgets to ask.
  //
  // Kept in step with app/(dashboard)/sync/sync-client.tsx and docs/installation.md.

  const failures: string[] = []
  // Failures a stable business rule caused. Re-delivering the identical payload re-hits the identical
  // rule, so these are acknowledged rather than retried into the dead-letter queue (o3d-bx9).
  const permanentFailures: string[] = []
  // o3d-e1yb [wdraw]: never create an order the customer has already withdrawn.
  // Checked for BOTH topics: a missed order.created means the first event IMS
  // ever sees for an order can be a withdrawal update.
  const { importWcOrderGuarded } = await import('./sync/withdrawal')
  // Every ingress path goes through the same wrapper, so no topic can omit the
  // suppression check or the post-import compensation (o3d-d82p).
  let suppressionHandled = false
  if (topic === 'order.created' || topic === 'order.updated') {
    // The withdrawal wrapper runs for an excluded order TOO, and deliberately: its tombstone is
    // the fence that stops a withdrawn order being pushed to the warehouse, and an order the
    // operator excluded from import still must not ship. Only the CREATE is withheld, and it is
    // withheld INSIDE `importWcOrder` — the check the wrapper cannot make and this handler must
    // not make early.
    const guarded = await importWcOrderGuarded(wcOrder, () => importWcOrder(wcOrder))
    if (guarded.outcome === 'skipped-withdrawal') {
      return NextResponse.json({ ok: true, skipped: 'unlinked-withdrawal' })
    }
    if (guarded.outcome === 'hand-linked') {
      // Handled outside import: acknowledged, nothing of status, refunds or receipts runs for it.
      return NextResponse.json({ ok: true, skipped: 'linked-by-hand' })
    }
    if (guarded.outcome === 'unresolved') {
      // 503, not 409: the shared inbox classifies only 408/429/5xx as
      // retryable, so anything else is DEAD-LETTERED on the first attempt —
      // which for an order whose only ordinary event this may be means it is
      // never imported at all.
      return NextResponse.json(
        { ok: false, error: 'Could not resolve a withdrawal suppression; redeliver' },
        { status: 503 },
      )
    }
    suppressionHandled = guarded.suppressionHandled
    if (guarded.compensationFailed) {
      // The order is imported and LIVE but its withdrawal transition did not
      // land. Acknowledging would leave the IMS lifecycle wrong until an
      // independent reconciliation, so fail the delivery and let WC redeliver.
      failures.push('withdrawal compensation failed for a raced import — the order is live and withdrawn')
    }
    // Unpaid with no lines: handled, no order. Acknowledged, and nothing of status or refunds runs for an order IMS does not hold.
    if (guarded.result.leftOut) {
      return NextResponse.json({ ok: true, skipped: 'unpaid_order_without_lines' })
    }
    if (guarded.result.skipped) {
      await logWcOrderWebhookNotAdmitted(wcOrder, topic, guarded.result.skipped, guarded.result.configured ?? [])
      // A refused order whose refunds IMS would otherwise never see. A task that could not be written fails the delivery, so the shop sends it again.
      const refundIds = (Array.isArray(wcOrder.refunds) ? wcOrder.refunds : []).map((refund) => refund.id)
      if (refundIds.length > 0) {
        const noticed = await noticeUnheldRefunds(wcOrder.id, { order: wcOrder, refundIds })
        if (noticed.failure) return NextResponse.json({ ok: false, failures: [noticed.failure] }, { status: 500 })
      }
      // ACK 200. WooCommerce's retries are finite and a redelivery re-hits the identical rule, so a
      // non-2xx here would burn them down to a dead letter for an order the operator EXCLUDED. The
      // cursor is deliberately NOT advanced: this delivery imported nothing, so it must not stand in
      // for the poll sweep's progress.
      //
      // NOT ADVANCING THE CURSOR IS NOT THE RECOVERY, and round 4 treated it as half of one. The
      // very next ADMITTED delivery advances the cursor past this order, and acknowledging THIS
      // delivery means WooCommerce never sends it again — so the only routes left are cursor-based
      // and both can miss. `importWcOrder` has already written the durable by-id row that
      // `drainWcOrderAdmissionRefusals` re-reads on the fifteen-minute sweep, plus the watermark
      // that rewinds the cursors on a widening. The queue is the guarantee; the rewind is the
      // cheap bulk case.
      //
      // AND `skipped` NOW MEANS THE ROW IS CONFIRMED THERE (o3d-batch-ret r14, Codex HIGH). The
      // recorder used to swallow its own write failures, so this branch could ACK 200 with nothing
      // written — WooCommerce would never send the order again and no drain could reach it. A
      // refusal whose row cannot be read back no longer sets `skipped` at all: it comes back as an
      // ordinary `success: false` and falls through to the 500 below, which is retryable.
      return NextResponse.json({
        ok: true,
        // A lookup, not a ternary chain: r13's third reason would otherwise have been ACKed under
        // the sentence "status_not_mapped", which is a different fault at a different layer.
        skipped: {
          status_not_admitted: 'status_not_selected_for_import',
          status_not_mapped: 'status_not_mapped',
          currency_missing: 'currency_not_stated_by_woocommerce',
          tax_rate_unmapped: 'blocked_recorded_for_operator',
          coupon_refused: 'blocked_recorded_for_operator',
        }[guarded.result.skipped],
      })
    }
    if (!guarded.result.success) {
      failures.push(`importWcOrder: ${guarded.result.error ?? 'unknown error'}`)
    }
  }

  if (topic === 'order.updated') {


    // An echo makes the STATUS untrustworthy — nothing else (o3d-uxv).
    //
    // This used to `return` here, discarding the whole webhook. That silently lost real
    // changes: a PARTIAL refund does not alter the WC order status, so the refund's
    // order.updated carries the same status the IMS itself pushed at ship time, matches
    // the echo rule (order-webhook-echo.ts:68) for a full TEN MINUTES, and was dropped —
    // no SalesOrderRefund, no credit note, no COGS reversal, and `ok: true` back to Woo
    // so it never retried. Proven end to end against a live store.
    //
    // Scope the suppression to what it actually protects. The echo hazard is that
    // syncWcOrderStatus would re-apply a status we just pushed and could drag the IMS
    // BACKWARDS (e.g. echoing 'completed' over a DELIVERED order). importWcOrder cannot:
    // for an existing order it only refreshes addresses/notes/paidAt and never touches
    // status (order-import.ts:324). syncRefundsForOrder is idempotent and keyed on the
    // WC refund id. Neither writes back to WooCommerce, so skipping the status sync
    // alone keeps the loop/clobber protection intact while letting genuine changes land.
    const suppressed = await shouldSuppressWcOrderWebhookEcho(wcOrder)
    if (suppressed.suppress) {
      await logActivity({
        entityType: 'SYNC',
        action: 'wc_order_webhook_status_echo_skipped',
        tag: 'sync',
        level: 'INFO',
        description: `Skipped the status sync for WC order #${wcOrder.number} (own echo); import and refunds still applied`,
        metadata: {
          externalOrderId: wcOrder.id,
          reason: suppressed.reason,
          topic,
          status: wcOrder.status,
        },
      })
    }

    // The import already ran through importWcOrderGuarded above, so the
    // suppression check and the post-import compensation cannot be skipped.
    //
    // suppressionHandled means a withdrawal transition was just applied to
    // this order. Do NOT then sync the STALE ordinary status over it: that
    // classifies as rejected-held and invites an operator to release a live
    // withdrawal. Refunds still process — they are keyed on the WC refund id
    // and are unaffected by the hold.
    // o3d-xnwu round 2 (Codex HIGH): A REFUSAL THE REFUNDS BELOW WOULD HAVE ANSWERED IS NOT A
    // VERDICT YET.
    //
    // The status sync runs FIRST, and on a `completed` order it runs the whole external-fulfilment
    // flow, whose coverage check nets ordered demand against the refunds IMS HAS. The refunds this
    // very delivery is carrying are swept a few lines further down. So an order shipped 8 of 10
    // with 2 refunded — a complete dispatch — is refused as a coverage shortfall and, because that
    // refusal is (correctly) permanent, ACKNOWLEDGED and buried, seconds before the refund that
    // makes it correct is applied. The state it was answered from was committed and stale, and
    // "computed from committed IMS state" was the whole argument for calling it permanent.
    //
    // The ordering is not swapped: applying refunds before the order is dispatched would change
    // what the refunds themselves do (restock and COGS reversal both key off the shipment). What
    // changes is that a refusal of this ONE kind is HELD rather than recorded, and re-asked after
    // the sweep — the second reading is the one that gets classified. Everything else is classified
    // exactly as before, and `coverage_shortfall` stays permanent once the refunds are in: making
    // it transient would restore the endless retries o3d-bx9 removed.
    let heldForRefunds: string | null = null
    if (!suppressed.suppress && !suppressionHandled) {
      const statusResult = await syncWcOrderStatus(wcOrder)
      if (!statusResult.success) {
        const detail = `syncWcOrderStatus: ${statusResult.error ?? 'unknown error'}`
        if (externalFulfillmentRefusalAwaitsRefunds(statusResult.refusal)) heldForRefunds = detail
        else if (statusResult.permanent) permanentFailures.push(detail)
        else failures.push(detail)
      }
    }
    let refundSweep: RefundSweepResult | null = null
    try {
      // An INCOMPLETE refund read is a failure of this delivery, not a detail of it. The refunds
      // that were read are already applied, but acknowledging the delivery would retire the only
      // prompt to come back for the rest — and the missing ones are demand the external-fulfilment
      // coverage check never nets, so a complete 3PL dispatch is refused until they land. A
      // retried delivery re-reads the order from page one, so this is self-clearing (o3d-ecbj r5).
      refundSweep = await syncRefundsForOrder(wcOrder.id)
      // A divergence comparison deferred for a refund IMS had not recorded is repeated now that the sweep has run (the refund path itself is untouched). Never throws.
      await rerunDeferredWcOrderDivergence(wcOrder)
      if (!refundSweep.complete) {
        failures.push(`syncRefundsForOrder: incomplete refund read — ${refundSweep.error ?? 'unknown error'}`)
      }
    } catch (e) {
      failures.push(`syncRefundsForOrder: ${e instanceof Error ? e.message : String(e)}`)
    }
    // WOOCOMMERCE RAISED ITS OWN STOCK FOR THESE REFUNDS before IMS heard of them. IMS is the stock master, so it owes the
    // store a correction (a forced push of its absolute level). The obligation lives on the refund row, written in the refund's
    // own transaction, so this queues it for EVERY committed refund of the order that still owes it (applied now OR applied by an
    // earlier delivery whose later steps failed), after the sweep so the level already reflects what the refund did. A failure
    // leaves it open: the stock reconcile retries it. Never a delivery failure: the refund is in IMS.
    try {
      await queueRefundStockCorrections({ externalOrderId: wcOrder.id })
    } catch (error) {
      await logActivity({
        entityType: 'SYNC',
        action: 'wc_refund_stock_correction',
        tag: 'sync',
        level: 'WARNING',
        description: `Could not look up the stock corrections owed for WC order #${wcOrder.number}; they stay open and are retried`,
        metadata: { externalOrderId: wcOrder.id, error: error instanceof Error ? error.message : String(error) },
      })
    }

    if (heldForRefunds) {
      // o3d-xnwu round 3 (Codex HIGH): A SWEEP THAT READ EVERYTHING IS NOT A SWEEP THAT APPLIED
      // EVERYTHING.
      //
      // Round 2 moved the classification onto the SECOND reading, which was the fix, and then
      // decided WHICH second reading to take from `complete` and `synced` alone. Both of the
      // sentences it built out of them are false of a sweep that read every page and then failed to
      // apply what it fetched: `complete && synced === 0` was read as "the store holds no refunds
      // for this order", and `complete && synced > 0` as "every refund the store holds is now in
      // IMS". `syncWcRefund` refuses an order it cannot resolve, a refund already recorded against a
      // different order, a refund parked for one, and anything its body throws — none of which
      // touches the read — so a settled-looking sweep could be carrying nothing but refusals.
      //
      // o3d-xnwu round 4 (Codex HIGH): AND A SWEEP THAT HANDLED EVERYTHING IS NOT A SWEEP THAT
      // APPLIED EVERYTHING EITHER. Round 3's counts came from a per-refund `success` boolean that
      // ALSO meant "handled without applying" — a same-order QUARANTINED park and a refund
      // suppressed by a prior chargeback both returned it. The arithmetic reconciled and the
      // classification was still wrong: this branch concluded every fetched refund was in IMS while
      // some of them were sitting in the exception inbox, and then answered the coverage shortfall
      // PERMANENTLY from demand IMS does not hold — acknowledging the delivery and advancing the
      // cursor over a dispatch that is genuinely short. The counts are now aggregated on
      // APPLICATION (`refundIsInIms`), so `unapplied` covers refusals and handled-but-unapplied
      // endings alike.
      //
      // THE ONLY STATE THAT SETTLES THE HELD REFUSAL is a read that finished AND a fetched set with
      // nothing left OUTSTANDING (see r5 below — round 4 wrote "in IMS in full" here, and that is
      // the half of it that was wrong). That is exactly the same defect shape this branch fixed one
      // layer down — a result that cannot express failure gets read as success — so the answer is
      // the same one: the counts travel, and the classification is made from them.
      //
      //   complete, nothing fetched      the store really does hold no refunds; nothing can change
      //                                  the first answer, so it stands with its own classification.
      //   complete, nothing OUTSTANDING  no further waiting changes what this order carries; the
      //                                  re-ask is the reading that gets classified.
      //   anything else                  the demand this order carries is still unknown. TRANSIENT,
      //                                  which is the direction round 2 already chose for a read
      //                                  that did not finish — a refund that was quarantined or
      //                                  refused leaves the same hole in the coverage check as an
      //                                  unread one.
      //
      // o3d-xnwu round 5 (Codex HIGH): "NOT IN IMS" IS NOT "STILL WORTH WAITING FOR", AND ROUND 4
      // SETTLED ON THE WRONG ONE OF THE TWO.
      //
      // Round 4 aggregated the sweep on APPLICATION, which was right, and then made this line ask
      // `unapplied === 0` — "is every refund the store holds in IMS?". For a QUARANTINED park that
      // is the correct thing to wait for: an operator resolves it and the refund lands. For a refund
      // the payment poller's chargeback SUPPRESSED, or one WooCommerce has attached to a DIFFERENT
      // order, there is nothing to wait for at all — no operator action inside IMS ever makes them
      // demand this order holds. Holding the delivery for those means HTTP 500 on every redelivery
      // and a cursor that never advances: the endless retry o3d-bx9 removed, reintroduced at the
      // other end by the fix for the opposite hole.
      //
      // So the question this line asks is now the SETTLEMENT question — `outstanding`, the refunds
      // that are not in IMS AND can still get there — while `unapplied` keeps meaning exactly what
      // it meant to the coverage arithmetic. Nothing is reclassified as applied: a terminally
      // unappliable refund is still counted `unapplied`, so the coverage check still sees its demand
      // as uncovered and still refuses a short dispatch. What changes is only that the delivery
      // stops WAITING for something that cannot arrive — and says so out loud on the way past.
      const settledTheOrder = refundSweep !== null && refundSweep.complete && refundSweep.outstanding === 0
      // Read, not in IMS, and unreachable. Derived rather than carried as a fourth counter, so it
      // cannot disagree with the two it is made of.
      const terminallyUnappliable = refundSweep === null ? 0 : refundSweep.unapplied - refundSweep.outstanding
      if (settledTheOrder && refundSweep !== null && terminallyUnappliable > 0) {
        // WHAT A TERMINALLY-UNAPPLIABLE REFUND COUNTS AS, said where an operator will see it. Not
        // applied (the coverage arithmetic never counted it), not a reason to retry (nothing would
        // change), and NOT silent: this is real refunded money on the storefront that IMS holds no
        // credit note for, and the delivery is about to be acknowledged over it. Pushed as a
        // PERMANENT failure so it rides the loud `wc_order_webhook_rejected` line and the response
        // body — the same channel every other acknowledged-not-retried outcome uses — alongside the
        // per-refund record `syncWcRefund` already wrote (`refund_sync_suppressed_by_chargeback`, at
        // ERROR when units were returned).
        permanentFailures.push(
          withLedgerCheck(`syncRefundsForOrder: ${terminallyUnappliable} of ${refundSweep.fetched} refunds read for this `
          + 'order can NEVER be applied in IMS (suppressed by a chargeback, or already recorded against a '
          + 'different order), so the delivery is settled without them and this order will keep reading '
          + 'as short by that amount. Reconcile them by hand.'),
        )
      }
      if (settledTheOrder && refundSweep !== null && refundSweep.fetched > 0) {
        // ASK AGAIN, now that nothing further can change what this order carries — every refund the
        // store holds is either in IMS or is one that will never get there. The re-ask is the same
        // call because it is idempotent by construction: allocation and shipment creation
        // are both skipped when they have already happened (the first attempt got as far as the
        // coverage check, so they had), and a completion that succeeded leaves the order in the
        // target status, which `syncWcOrderStatus` short-circuits on.
        //
        // A completion refused twice leaves two `wc_completion_fulfillment_refused` rows on the
        // order, and both are wanted: the first is what the dispatch looked like against the demand
        // IMS held, the second is what it still looks like with every refund the store has applied.
        // Only the second is classified.
        const settled = await syncWcOrderStatus(wcOrder)
        if (!settled.success) {
          const detail = `syncWcOrderStatus (re-asked after refund sweep): ${settled.error ?? 'unknown error'}`
          if (settled.permanent) permanentFailures.push(detail)
          else failures.push(detail)
        }
      } else if (settledTheOrder) {
        // The store holds no refunds for this order — `fetched === 0` on a read that finished, which
        // is the only evidence of that there is — so the first answer was already computed from the
        // settled state. It stands, with the classification it came with.
        permanentFailures.push(heldForRefunds)
      } else {
        // Either the sweep did not finish, or refunds it DID read are not in IMS AND CAN STILL GET
        // THERE — refused or quarantined. Both leave the demand this order carries unknown, and
        // neither is a verdict. Classify the held refusal as transient so the redelivery re-decides
        // it rather than burying it. (A refund that can never be applied does NOT reach here any
        // more — r5; it is settled above and recorded, because waiting for it is waiting for
        // nothing.)
        //
        // AND THE DELIVERY MUST NOT SUCCEED ON THIS PATH. An incomplete read already put its own
        // line in `failures`; an unapplied refund did not, and until this branch there was nothing
        // at all to stop `ok: true` and the cursor advancing over it. Pushing the held refusal is
        // what fails the delivery, so the refunds are re-swept and the shortfall re-decided. The
        // cursor therefore STAYS HELD until the refunds are actually in IMS — for a quarantined
        // park that means until an operator resolves it, which is the point: a held refusal is a
        // dispatch IMS cannot complete, and acknowledging it would bury a real shortfall behind a
        // sweep that only looked settled.
        //
        // It is deliberately scoped to a HELD refusal rather than to every sweep that failed to
        // apply something. r5: that scoping was NOT on its own enough. A refund that can never apply
        // — one already recorded against a different order, one a chargeback suppressed — reached
        // this branch whenever a refusal WAS held, and dead-lettered every delivery of the order.
        // What keeps that from happening is the settlement predicate above, not this scoping; both
        // are needed, and o3d-bx9's behaviour is what both are protecting.
        //
        // r6: and the predicate's TERMINAL set narrowed again, so this branch reaches one more case
        // than it did. A refund PARKED on the wrong order used to be classified terminal and settled
        // here; o3d-54p's "Wrong order" recovery moves that park, so it is outstanding, and the
        // delivery is held for it exactly as it is held for a quarantined park — which is what makes
        // the operator's act reach the refund instead of arriving after the shortfall was buried.
        if (refundSweep && refundSweep.complete && refundSweep.outstanding > 0) {
          failures.push(
            `syncRefundsForOrder: ${refundSweep.outstanding} of ${refundSweep.fetched} refunds read for this `
            + 'order are not in IMS, so the demand it carries is still unknown',
          )
        }
        failures.push(heldForRefunds)
      }
    }
  }

  if (failures.length === 0) {
    // A PERMANENT rejection is a resolved outcome, not a pending one: the work will never succeed, so
    // the delivery is acknowledged and the cursor advances. It is still logged loudly for visibility —
    // retrying it 24 times to a dead letter told operators nothing they could act on (o3d-bx9).
    if (permanentFailures.length > 0) {
      await logActivity({
        entityType: 'SYNC',
        action: 'wc_order_webhook_rejected',
        tag: 'sync',
        level: 'WARNING',
        description: `WooCommerce order webhook for #${wcOrder.number} was refused by a business rule; acknowledged rather than retried`,
        metadata: { externalOrderId: wcOrder.id, topic, status: wcOrder.status, permanentFailures },
      })
    }
    await recordWcOrderWebhookProcessed()
    return NextResponse.json({ ok: true, ...(permanentFailures.length > 0 ? { permanentFailures } : {}) })
  }

  await logActivity({
    entityType: 'SYNC',
    action: 'wc_order_webhook_failed',
    tag: 'sync',
    level: 'WARNING',
    description: `WooCommerce order webhook for #${wcOrder.number} had failures; cursor not advanced so polling can retry`,
    metadata: { externalOrderId: wcOrder.id, topic, status: wcOrder.status, failures, permanentFailures },
  })
  // Return HTTP 500 so the delivery is RETRIED — the inbox treats 5xx as retryable. Only genuinely
  // transient failures reach here; permanent business rejections were acknowledged above.
  return NextResponse.json({ ok: false, failures }, { status: 500 })
}

/**
 * o3d-wgl6: is this delivery from the store we are bound to RIGHT NOW?
 *
 * Read WITHOUT the advisory lock, on purpose. A rebind committing concurrently with this read
 * either lands first — we see the new store and refuse, the fail-safe direction — or lands
 * after, in which case the import that follows takes the lock itself, re-checks
 * `wc_settings_version` inside its write transaction, and abandons everything it is holding
 * (o3d-mlc7). Both orderings are already covered, so an exclusive-lock wait here would buy
 * nothing and would serialise the inbox drain behind every settings write.
 */
async function judgeWcDeliveryOrigin(originAttestation: string): Promise<WebhookOriginJudgement> {
  return judgeWebhookOrigin(originAttestation, await getSettingValue('wc_url'))
}

/**
 * Order and refund deliveries get the same store fence as products (o3d-wgl6): a delivery is
 * imported only when it proves it was sent by the store this installation is bound to.
 *
 * A WordPress staging clone copies the webhook definitions together with the delivery URL and
 * secret, so a second store keeps posting correctly-signed deliveries to this installation, and
 * WooCommerce order ids collide between a clone and its source. The signature proves only that
 * the sender holds the secret, not which store it is.
 *
 * Refused deliveries are ACKNOWLEDGED rather than retried (the stored body is frozen, so no
 * retry can change the verdict), and logged at ERROR so a store that should have been
 * disconnected announces itself. Unlike products, an order or refund is also HELD (503, so the
 * inbox retries and then dead-letters visibly, replayable) when the binding is unreadable or the
 * delivery proved only a location under the store, never passed and never dropped.
 */
async function refuseNonBoundStoreDelivery(
  kind: 'order' | 'refund',
  payload: unknown,
  originAttestation: string,
): Promise<Response | null> {
  const origin = await judgeWcDeliveryOrigin(originAttestation)
  const body = (payload ?? {}) as { id?: unknown; order_id?: unknown; parent_id?: unknown }
  const externalId = kind === 'order' ? body.id : (body.order_id ?? body.parent_id)
  const ref = kind === 'order' ? `order ${String(externalId)}` : `refund (for order ${String(externalId)})`

  // HELD, not passed and not dropped. An order or refund changes money on whichever IMS order has
  // the matching external id, so unlike a product it must not run on weaker evidence than "this
  // exact store sent it":
  //   - `binding-unreadable`: our own `wc_url` is missing or malformed, so there is nothing to
  //     compare against. 503 makes the inbox retry (and dead-letter visibly under Sync >
  //     Exceptions, where it can be replayed) once the operator repairs the URL.
  //   - an `under` statement (a permalink or a self-link below the root): on a root-installed
  //     binding it proves only "somewhere on this host", so a multisite subsite or a clone on
  //     the same host would pass. Only an exact store identity is accepted.
  //   - `unproven` or `foreign-store` evidence is judged only AFTER the binding is known to be readable: with
  //     `wc_url` missing the comparison cannot be made, and a delivery refused (acknowledged) then would be lost
  //     for good although it may be perfectly valid once the URL is repaired.
  //   - header-only evidence (`store-header:`): X-WC-Webhook-Source sits outside the HMAC, so a signed body
  //     replayed with a forged header would otherwise look like it came from the bound store.
  const held = origin.verdict === 'binding-unreadable'
    || origin.boundStore === null
    || (origin.verdict === 'same-store' && origin.scope !== 'exact')
    || (origin.verdict === 'foreign-store' && origin.scope === 'header')
  if (held) {
    try {
      await logActivity({
        entityType: 'SYNC',
        action: `wc_${kind}_webhook_held`,
        tag: 'sync',
        level: 'ERROR',
        description: origin.verdict === 'binding-unreadable'
          ? `WooCommerce ${ref} webhook is held: the store URL this installation is bound to is missing or unreadable, `
            + 'so the sender cannot be checked. Nothing was imported. It is retried and, if the URL is not repaired, '
            + 'appears under Sync > Exceptions where it can be replayed.'
          : origin.scope === 'header'
            ? `WooCommerce ${ref} webhook is held: the only thing naming its store is the X-WC-Webhook-Source header, `
              + 'which is not covered by the signature, so it does not prove who sent it. Nothing was imported. It is '
              + 'retried and then appears under Sync > Exceptions.'
            : `WooCommerce ${ref} webhook is held: it only showed it came from somewhere under ${origin.deliveryStore} `
              + `(${origin.attestation}), not from exactly ${origin.boundStore}. Nothing was imported. It is retried and `
              + 'then appears under Sync > Exceptions where it can be replayed.',
        metadata: {
          externalId: externalId ?? null,
          verdict: origin.verdict,
          originAttestation: origin.attestation,
          deliveryStore: origin.deliveryStore,
          boundStore: origin.boundStore,
          originScope: origin.scope,
        },
      })
    } catch (e) {
      console.error(`failed to log a held ${kind} webhook`, e)
    }
    return NextResponse.json({ ok: false, held: true, error: 'Delivery held: sending store could not be proven exactly' }, { status: 503 })
  }
  if (origin.verdict !== 'foreign-store' && origin.verdict !== 'unproven') return null
  try {
    await logActivity({
      entityType: 'SYNC',
      action: `wc_${kind}_webhook_foreign_store`,
      tag: 'sync',
      level: 'ERROR',
      description: origin.verdict === 'foreign-store'
        ? `WooCommerce ${ref} webhook was sent by ${origin.deliveryStore}, which is not the store this `
          + `installation is bound to (${origin.boundStore}). Nothing was imported; the delivery is acknowledged `
          + 'rather than retried against a store it does not describe.'
        : `WooCommerce ${ref} webhook did not say which store sent it (${origin.attestation}), so it cannot be `
          + 'shown to describe the store this installation is bound to. Nothing was imported.',
      metadata: {
        externalId: externalId ?? null,
        verdict: origin.verdict,
        originAttestation: origin.attestation,
        deliveryStore: origin.deliveryStore,
        boundStore: origin.boundStore,
        originScope: origin.scope,
      },
    })
  } catch (e) {
    console.error(`failed to log a refused ${kind} webhook from a store that is not the bound one`, e)
  }
  return NextResponse.json({ ok: true, foreignStore: true, verdict: origin.verdict })
}

async function handleProductWebhook(payload: unknown, originAttestation: string, receivedAt?: Date) {
  const productPayload = payload as Partial<WcFullProduct> & { stock_quantity?: number | null }

  // o3d-wgl6: settled BEFORE anything else, because a delivery that does not describe this
  // store must not reach the import, the shape warning, or the forced stock correction.
  //
  // `stock_quantity` in a foreign body is the OTHER store's figure, and the correction pushes
  // it with force:true — which bypasses the echo dedupe and reopens completed stock rows. That
  // is the same cross-store write the import fence exists to prevent, arriving by a second
  // door, so the refusal has to cover both.
  const origin = await judgeWcDeliveryOrigin(originAttestation)
  // o3d-h5b79: header-only evidence (`store-header:`) is HELD, as for orders and refunds. X-WC-Webhook-Source sits
  // outside the HMAC, so a signed body replayed with a forged header must not pass as the bound store, and a header
  // naming another store is not proof of foreignness either. 503 so the inbox retries and then dead-letters visibly.
  if (origin.scope === 'header' && (origin.verdict === 'same-store' || origin.verdict === 'foreign-store')) {
    await logActivity({
      entityType: 'SYNC',
      action: 'wc_product_webhook_held',
      tag: 'sync',
      level: 'ERROR',
      description: `WooCommerce product webhook for ${productPayload.sku} is held: the only thing naming its store is `
        + 'the X-WC-Webhook-Source header, which is not covered by the signature, so it does not prove who sent it. '
        + 'Nothing was imported and no stock was corrected. It is retried and then appears under Sync > Exceptions.',
      metadata: {
        externalId: productPayload.id,
        sku: productPayload.sku,
        verdict: origin.verdict,
        originAttestation: origin.attestation,
        deliveryStore: origin.deliveryStore,
        boundStore: origin.boundStore,
        originScope: origin.scope,
      },
    })
    return NextResponse.json({ ok: false, held: true, error: 'Delivery held: sending store could not be proven exactly' }, { status: 503 })
  }
  if (origin.verdict === 'foreign-store' || origin.verdict === 'unproven') {
    // ACKNOWLEDGED, not retried. The payload was captured at receipt and is frozen: no retry
    // can make a store-A body describe store B, so all ~24 attempts would reach this identical
    // refusal and dead-letter. Nothing is lost — a product that exists in the store we are
    // bound to now is re-imported by the reconcile sweep against the current credentials.
    //
    // ERROR, because this is also how a WRONG rebind announces itself: a burst that does not
    // stop means a store the operator believes they have left is still sending webhooks.
    await logActivity({
      entityType: 'SYNC',
      action: 'wc_product_webhook_foreign_store',
      tag: 'sync',
      level: 'ERROR',
      description: origin.verdict === 'foreign-store'
        ? `WooCommerce product webhook for ${productPayload.sku} was sent by ${origin.deliveryStore}, which is not the `
          + `store this installation is bound to (${origin.boundStore}). Nothing was imported and no stock was `
          + 'corrected; the delivery is acknowledged rather than retried against a store it does not describe. '
          + 'The reconcile sync re-imports this product from the current store.'
        : `WooCommerce product webhook for ${productPayload.sku} did not say which store sent it `
          + `(${origin.attestation}), so it cannot be shown to describe the store this installation is bound to. `
          + 'Nothing was imported and no stock was corrected. The reconcile sync re-imports this product from '
          + 'the current store.',
      metadata: {
        externalId: productPayload.id,
        sku: productPayload.sku,
        verdict: origin.verdict,
        originAttestation: origin.attestation,
        deliveryStore: origin.deliveryStore,
        boundStore: origin.boundStore,
        originScope: origin.scope,
      },
    })
    return NextResponse.json({ ok: true, foreignStore: true, verdict: origin.verdict })
  }
  // 'binding-unreadable' falls through DELIBERATELY: the delivery named a store, and it is our
  // own `wc_url` that is missing or malformed. Refusing here would acknowledge — permanently
  // discard — deliveries that are perfectly valid, over a misconfiguration an operator fixes in
  // minutes. The import fails "not configured" instead, which retries and self-heals.
  const canSyncProduct =
    typeof productPayload.id === 'number'
    && typeof productPayload.sku === 'string'
    && typeof productPayload.type === 'string'
    && typeof productPayload.name === 'string'
    && typeof productPayload.status === 'string'

  // Set when the product import fails, so the delivery is RETRIED rather than acknowledged (o3d-i0y).
  // Every syncWcProductToIms failure is treated as transient/retryable: its find-then-create writes make
  // even a P2002 potentially a concurrent-create race that a retry resolves, so classifying failures as
  // permanent risks discarding a legitimate update. Genuine deterministic conflicts simply retry to the
  // inbox's dead-letter limit (visible, no data loss) — far better than the old 200-ack that stranded the
  // product forever. Proper permanent/transient classification belongs with the product-write atomicity
  // fix (o3d-uh2).
  let productSyncError: string | null = null

  // o3d-hqvrp.107: the Sync-page product settings decide whether WooCommerce may write IMS products, exactly as the
  // hourly poll reads them (reconcile.ts): product sync not explicitly disabled (an unset key imports, as before) AND direction from_wc / both (unset reads as from_wc).
  // With `to_wc` (IMS is master), sync off, or an unrecognised direction the delivery is acknowledged and NOT imported,
  // else a shop-manager edit would overwrite IMS and the next push would send it back. A read failure propagates (500,
  // retried): an unreadable setting must not read as consent. The stock correction below is a separate setting and unchanged.
  let productImportAllowed = true
  if (canSyncProduct) {
    const decision = await readWcProductImportDecision()
    // An UNSET enabled key keeps the behaviour before .107 (the webhook imported): only an explicit 'false' skips.
    const syncDisabled = decision.enabled === 'false'
    if (syncDisabled || !decision.directionImports) {
      productImportAllowed = false
      await logActivity({
        entityType: 'SYNC',
        action: 'wc_product_webhook_import_skipped',
        tag: 'sync',
        level: 'INFO',
        description: `WooCommerce product webhook for ${productPayload.sku} was not imported: `
          + (syncDisabled
            ? 'product sync is disabled (wc_sync_product_enabled).'
            : `the product direction is ${decision.direction ?? 'unset'}, which does not import from WooCommerce (wc_sync_product_direction).`),
        metadata: { externalId: productPayload.id, sku: productPayload.sku, productSyncEnabled: decision.enabled, direction: decision.direction },
      })
    }
  }

  if (canSyncProduct && productImportAllowed) {
    // The body only says WHICH product changed: it can carry a shopper's currency and a different variation name, so the
    // product is read over REST and imported as the pull imports it (product-webhook-import.ts). The origin check above has
    // already settled which store the id belongs to; the read pins its own credentials and settings version.
    const result = await importWcProductForWebhook(productPayload as WcFullProduct, receivedAt)
    if (result.gone) {
      await logActivity({
        entityType: 'SYNC',
        action: 'wc_product_webhook_import_skipped',
        tag: 'sync',
        level: 'INFO',
        description: `WooCommerce product webhook for ${productPayload.sku} was not imported: WooCommerce no longer has the product.`,
        metadata: { externalId: productPayload.id, sku: productPayload.sku },
        resolveUser: false,
      })
    }
    if (result.archived) {
      await logActivity({
        entityType: 'SYNC',
        action: 'wc_product_webhook_import_skipped',
        tag: 'sync',
        level: 'INFO',
        description: `WooCommerce product webhook for ${productPayload.sku} was not imported: it is Archived in IMS and not published in the shop.`,
        metadata: { externalId: productPayload.id, sku: productPayload.sku },
        resolveUser: false,
      })
    }
    if (result.success) {
      // The product SWEEP owns `last_wc_product_sync_at`; a delivery stamps its own key (see above).
      await recordWcWebhookProcessed(WC_PRODUCT_WEBHOOK_LAST_PROCESSED_SETTING)
    } else if (result.permanent) {
      // A deterministic conflict, of one of two kinds:
      //   - MAPPING (o3d-gtk, o3d-fsi): the GTIN, the WC id, or the SKU itself already belongs to
      //     a different IMS product.
      //   - STRUCTURE (o3d-y89x): applying this payload would have destroyed IMS-owned structure,
      //     so WooCommerce objects went unimported. That one also leaves a row on
      //     /sync/exceptions with the specific SKUs.
      // Either way, re-delivering this payload reaches the identical conclusion, so the delivery
      // is ACKNOWLEDGED rather than retried ~24 times into the dead-letter queue — and logged at
      // ERROR, because nothing will import this product until an operator acts. The description
      // names both remedies rather than only the duplicate one, which would send an operator
      // hunting a duplicate SKU that does not exist; `error` carries the specific conflict.
      await logActivity({
        entityType: 'SYNC',
        action: 'wc_product_webhook_rejected',
        tag: 'sync',
        level: 'ERROR',
        description: `WooCommerce product webhook for ${productPayload.sku} hit a permanent mapping or structure conflict; `
          + 'acknowledged rather than retried — resolve the duplicate SKU / barcode / WooCommerce id in IMS, '
          + 'or the product-structure conflict listed on /sync/exceptions',
        metadata: {
          externalId: productPayload.id,
          sku: productPayload.sku,
          error: result.error ?? 'Unknown product sync error',
          permanent: true,
        },
      })
    } else {
      // TRANSIENT: a retry can still succeed, so this branch — and only this branch — sets
      // productSyncError and turns the delivery into a retryable HTTP 500 (o3d-i0y). Keeping the
      // two apart here is the whole point of o3d-gtk: without it, the 500 would also retry the
      // permanent conflicts above, ~24 times, into the dead-letter queue.
      //
      // This branch originally classified P2002 as permanent, then REVERTED it because a P2002 on
      // `sku` can be a concurrent-create race that a retry resolves — acking it permanent would
      // discard a legitimate update. It deferred the split to o3d-gtk, "tied to o3d-uh2", pending
      // atomic writes. Both have since landed, and o3d-gtk's classification keeps `sku` TRANSIENT
      // for exactly that reason, marking only barcode / externalProductId permanent. So the
      // precondition this branch was waiting on is satisfied, and the two compose as designed.
      productSyncError = result.error ?? 'Unknown product sync error'
      await logActivity({
        entityType: 'SYNC',
        action: 'wc_product_webhook',
        tag: 'sync',
        level: 'WARNING',
        description: `WooCommerce product webhook import failed for ${productPayload.sku}`,
        metadata: {
          externalId: productPayload.id,
          sku: productPayload.sku,
          error: productSyncError,
        },
      })
    }
  } else if (!canSyncProduct && typeof productPayload.id === 'number') {
    await logActivity({
      entityType: 'SYNC',
      action: 'wc_product_webhook',
      tag: 'sync',
      level: 'WARNING',
      description: `WooCommerce product webhook payload skipped for WC product ${productPayload.id}`,
      metadata: {
        externalId: productPayload.id,
        skuType: typeof productPayload.sku,
        typeType: typeof productPayload.type,
        nameType: typeof productPayload.name,
        statusType: typeof productPayload.status,
        payloadKeys: Object.keys(productPayload).sort(),
      },
    })
  }

  // Return the retryable 500 BEFORE the best-effort stock correction, so an inbox retry of a failed
  // product import re-attempts the product WITHOUT replaying the forced stock write below (force:true
  // bypasses the stock dedupe and reopens completed/permanently-failed stock rows). The stock correction
  // runs only on a product success or a stock-only webhook. Mirrors handleOrderWebhook (o3d-i0y).
  if (productSyncError) {
    return NextResponse.json({ ok: false, error: productSyncError }, { status: 500 })
  }

  if (typeof productPayload.id === 'number' && Object.prototype.hasOwnProperty.call(productPayload, 'stock_quantity')) {
    const product = await db.product.findFirst({
      where: { externalProductId: BigInt(productPayload.id) },
      select: { id: true, sku: true },
    })
    if (product) {
      const qty = typeof productPayload.stock_quantity === 'number'
        ? Math.floor(productPayload.stock_quantity)
        : null
      await recordIncomingWcWebhook(product.id, qty)
      const suppressed = await shouldSuppressWcWebhookEcho(product.id, qty)
      if (!suppressed) {
        try {
          await enqueueAndProcessImmediateWcStockSync(
            [product.id],
            'WC_WEBHOOK',
            { force: true, webhookQty: qty },
          )
        } catch (error) {
          await logActivity({
            entityType: 'SYNC',
            action: 'wc_stock_webhook',
            tag: 'sync',
            level: 'WARNING',
            description: `WooCommerce stock webhook correction failed for ${product.sku}`,
            metadata: {
              productId: product.id,
              externalId: productPayload.id,
              error: error instanceof Error ? error.message : String(error),
            },
          })
          // The store keeps the quantity it just sent until a correction runs: answer failed so the sender (and the webhook inbox, which retries 5xx and is counted by the cron) tries again.
          // A write the outbound-write hold refused is a decision of this installation, not a failure.
          if (classifyStockEnqueueFailure(error) === 'failed') {
            return NextResponse.json({ ok: false, error: `Stock correction for ${product.sku} failed` }, { status: 500 })
          }
        }
      }
    }
  }

  return NextResponse.json({ ok: true })
}

async function handleRefundWebhook(payload: unknown) {
  const refundPayload = payload as WcRefund & { order_id?: number; parent_id?: number }
  const externalOrderId = refundPayload.order_id ?? refundPayload.parent_id
  if (!externalOrderId) return NextResponse.json({ error: 'Missing order_id' }, { status: 400 })

  const result = await syncWcRefund(externalOrderId, refundPayload)
  if (result && refundOutcomeFailed(result.outcome)) {
    const noticed = await noticeUnheldRefunds(externalOrderId, { refunds: [refundPayload] })
    // Today this delivery is acknowledged whatever happened; only a task that could not be written asks the shop to send it again.
    if (noticed.failure) return NextResponse.json({ ok: false, failures: [noticed.failure] }, { status: 500 })
  }
  return NextResponse.json({ ok: true })
}

async function getWebhookProcessingGate() {
  if (!(await isIntegrationPluginEnabled('woocommerce'))) {
    return { enabled: false as const, reason: 'woocommerce_plugin_disabled' as const }
  }
  const enabled = await db.setting.findUnique({ where: { key: 'wc_sync_enabled' } })
  if (enabled?.value !== 'true') {
    return { enabled: false as const, reason: 'wc_sync_disabled' as const }
  }
  return { enabled: true as const }
}

export async function processWcWebhookPayload(
  input: {
    resource: ShoppingWebhookResource
    topic: string | null
    payload: unknown
    /**
     * What the delivery said about the store that sent it, recorded at RECEIPT (o3d-wgl6).
     * REQUIRED, with no default: a caller that cannot say where a delivery came from has to
     * say THAT, using one of the `unproven:*` markers, rather than leave it blank and have the
     * blank read as consent.
     */
    originAttestation: string
    /** When the delivery was received (the inbox row). Lets one product read stand for deliveries that arrived before it. */
    receivedAt?: Date
  },
  dependencies: Pick<WcWebhookDependencies, 'handleOrderWebhook' | 'handleProductWebhook' | 'handleRefundWebhook'> = defaultDependencies,
) {
  switch (input.resource) {
    case 'orders': {
      const refused = await refuseNonBoundStoreDelivery('order', input.payload, input.originAttestation)
      if (refused) return refused
      return dependencies.handleOrderWebhook(input.payload, input.topic)
    }
    case 'products':
      return dependencies.handleProductWebhook(input.payload, input.originAttestation, input.receivedAt)
    case 'refunds': {
      const refused = await refuseNonBoundStoreDelivery('refund', input.payload, input.originAttestation)
      if (refused) return refused
      return dependencies.handleRefundWebhook(input.payload)
    }
  }
}

const defaultDependencies: WcWebhookDependencies = {
  getMaintenanceModeResponse,
  verifyWebhook: verifyWcWebhook,
  recordWebhookReceipt,
  getWebhookProcessingGate,
  persistWebhookEvent: persistWcWebhookEvent,
  webhookEventRepository: createShoppingWebhookEventRepository({ connector: 'woocommerce' }),
  handleOrderWebhook,
  handleProductWebhook,
  handleRefundWebhook,
}

export async function handleWcWebhook(
  resource: ShoppingWebhookResource,
  request: Request,
  rawBody: string,
  dependencies: WcWebhookDependencies = defaultDependencies,
) {
  const maintenance = await dependencies.getMaintenanceModeResponse('webhook')
  if (maintenance) return maintenance

  const body = rawBody
  const { signature, topic, externalEventId } = getWebhookHeaders(request)

  if (isWebhookPing(signature, topic)) {
    return NextResponse.json({ ok: true, ping: true })
  }

  if (!(await dependencies.verifyWebhook(body, signature))) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  // Signed pings count toward last-received telemetry, unsigned pings do not.
  await dependencies.recordWebhookReceipt(resource)

  if (isSignedActionPing(topic)) {
    return NextResponse.json({ ok: true, ping: true })
  }

  const gate = await dependencies.getWebhookProcessingGate()

  // o3d-56b: PERSIST the event even when the processing gate is disabled (plugin off / wc_sync_enabled=false).
  // Previously a disabled gate returned 202 WITHOUT persisting: WooCommerce marks the delivery complete and
  // never retries, so an order placed while sync was paused for maintenance was lost with no trace on either
  // end. The event is stored as a normal PENDING row (idempotent by payload hash), so the shopping-webhook-inbox
  // cron drains it automatically once sync is re-enabled — no orders are lost across a maintenance toggle. The
  // immediate near-realtime drain is only kicked when the gate is enabled; while disabled the row simply waits.
  const parsed = parseWebhookJson<unknown>(body)
  if (!parsed.ok) return parsed.response

  // o3d-wgl6: what the STORE said about itself, taken from the delivery in hand. Recorded at
  // receipt because the request is the only place it exists — the parsed payload alone reaches
  // the inbox, and by the time a retry runs, the headers are long gone and every setting has
  // moved on. No database read: the answer is entirely the store's own statement, which is what
  // makes it survive a rebind that happens afterwards.
  const originAttestation = readWcDeliveryOrigin(
    request,
    parsed.value,
    resource === 'products' ? 'header-unsigned-containment' : 'header-unsigned',
  )

  const result: PersistWcWebhookEventResult = await dependencies.persistWebhookEvent(
    dependencies.webhookEventRepository,
    {
      resource,
      topic,
      externalEventId,
      rawBody: body,
      payload: parsed.value,
      originAttestation,
    },
  )

  if (gate.enabled && result.status === 'created') {
    // Near-realtime: kick a debounced, single-flight inbox drain for newly-received events instead of waiting
    // for the 5-min cron. Non-blocking — the cron remains the durability backstop.
    scheduleInboxDrain('woocommerce')
  }

  return NextResponse.json({
    accepted: true,
    // Persisted and awaiting processing. When the gate is disabled it is deferred until sync is re-enabled
    // (the inbox cron picks up the PENDING backlog), rather than processed near-realtime.
    queued: result.status === 'created',
    duplicate: result.status === 'duplicate',
    deferred: !gate.enabled,
    ...(gate.enabled ? {} : { reason: gate.reason }),
    eventId: result.event.id,
  }, { status: 202 })
}
