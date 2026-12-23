import { isOutboundWriteHeldText } from '@/lib/security/outbound-write-hold-constants'
import { isOutboundWriteHeldError } from '@/lib/security/outbound-write-grant'
import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { WMS_CANCELLABLE_ORDER_WHERE } from '@/lib/domain/wms/order-push-sweep'
import { logActivity } from '@/lib/activity-log'
import { getIntegrationPluginState } from '@/lib/integration-plugins'
import { resolveEnabledWmsConnector, wmsResolutionSkipReason } from '@/lib/connectors/wms/enabled-connector'
import { getWmsConnector, getWmsConnectorHooks } from '@/lib/connectors/wms/registry'
import { readProducerEnforcement } from '@/lib/security/producer-seam'
import { parseProducerCutoff } from '@/lib/security/producer-disposition'
import { DESPATCH_WRITEBACK_STEP_ENV } from '@/lib/security/producer-disposition-constants'
import type { ZonelessDespatchReading } from '@/lib/connectors/wms/connector-hooks'
import {
  decodeWmsDeltaCursor,
  encodeWmsDeltaCursor,
  nextWmsDeltaGeneration,
  parseWmsDeltaGeneration,
  wmsDeltaCursorKeys,
  wmsDeltaSettingKeys,
  type WmsDeltaCursorKeys,
} from '@/lib/domain/wms/delta-cursor-generation'
import {
  defaultWmsDeltaScopeLock,
  type WmsDeltaScopeLockTx,
} from '@/lib/domain/wms/delta-scope-lock'
import type { WmsConnector, WmsConnectorId, WmsOrderStatus, WmsOrderTracking } from '@/lib/connectors/wms/types'
import { isWmsUnresolvableRecordError } from '@/lib/connectors/wms/errors'
import { withDispatchSweepLockOrSkip } from '@/lib/domain/wms/dispatch-sweep-lock'
// o3d-rbyg r4: the identity rule lives in its own module so the operator remedy in
// `app/actions/sync-exceptions.ts` can apply THE SAME ONE without importing the sweep's world.
import { bindWmsStatusToCandidate } from '@/lib/domain/wms/status-binding'
export { bindWmsStatusToCandidate } from '@/lib/domain/wms/status-binding'
export type { WmsStatusBinding } from '@/lib/domain/wms/status-binding'
import { unresolvedDriftStateKey } from '@/lib/domain/wms/unresolved-drift'
import { runSystemicPass, type SystemicFailureStore } from '@/lib/domain/wms/systemic-failure'
import { createDbSystemicFailureStore } from '@/lib/domain/wms/systemic-failure-store'
import { isWmsTerminalNonDespatchStatus, WMS_TERMINAL_NON_DESPATCH_CATEGORY } from '@/lib/domain/wms/terminal-status'
import { applyExternalFulfillmentUpdate } from '@/lib/fulfillment/external-fulfillment'
import { notify } from '@/lib/notifications'
import { getSettingValue } from '@/lib/settings-store'
import type { ShipmentServiceClient } from '@/lib/domain/sales/shipment-service'
import { scrubWmsError } from './error-scrub'
import { isWmsDespatchDateEnabled, isWmsDespatchQuantityCheckEnabled } from '@/lib/domain/wms/despatch-flags'
import { recordRefusedAction, resolveRefusedActions, REFUSED_ACTION_ENTITY_SALES_ORDER, type RefusedActionInput } from '@/lib/domain/refused-actions'
import { recordWmsMutationEvent } from './mutation-audit'
import { proveMergeLineage, type MergeLineageProof } from './merge-lineage'
import { flagDoublePostageForMergedLink, retryDueDoublePostageChecks } from './double-postage'

/**
 * Connector-agnostic WMS dispatch sweep (q66in.1.1/1.5 + G2, hoisted to the generic
 * boundary in q66in.1.3). Reconciles a despatched WMS order into the storefront
 * fulfilment loop via applyExternalFulfillmentUpdate (→ IMS shipment SHIPPED + tracking
 * + storefront despatch email), with per-part partial shipments for split orders and
 * survivor repointing for merges.
 *
 * Everything connector-specific is behind the WmsConnector contract: the connector
 * normalises "dispatched" onto WmsOrderStatus/WmsOrderPart and supplies fetchOrderParts /
 * fetchOrderPartItems. So a second WMS inherits this by implementing the contract —
 * tests/wms-second-connector-seam.test.ts drives this sweep through a fictitious one to
 * keep that true. The per-order step (reconcileOneOrder) is exported so a webhook-primary
 * WMS can reconcile a single order on a shipment event rather than polling.
 */

const DISPATCH_SWEEP_DEFAULT_BATCH_SIZE = 50

/**
 * Inbound Order/List delta defaults (mirrors the woo-mintsoft Python plugin).
 * The delta hot-path fetches every order changed since a persisted watermark in
 * ONE bulk call and processes only those; a throttled full reconcile restores
 * the per-order poll so vanished/merged orders are still noticed.
 */
const DISPATCH_DELTA_DEFAULT_OVERLAP_SECONDS = 900
const DISPATCH_DELTA_DEFAULT_LOOKBACK_SECONDS = 24 * 60 * 60
const DISPATCH_DELTA_DEFAULT_RECONCILE_INTERVAL_SECONDS = 30 * 60
/**
 * THERE IS NO DEFAULT DELTA TIMEZONE HERE ANY MORE (PR #680 (WMS connector removal) round 4, Codex HIGH 1).
 *
 * `DISPATCH_DELTA_DEFAULT_TIMEZONE = 'Europe/London'` used to sit on this line. It is one
 * warehouse's fact — Mintsoft compares `SinceLastUpdated` against `LastUpdated` in the tenant
 * DATABASE's timezone, not UTC — and it was the fallback EVERY connector's delta landed on when its
 * own `<id>_api_timezone` row was absent, which on a fresh install is always. The cursor is a
 * wall-clock string, so a connector whose warehouse compares in UTC would have had its window
 * shifted a full hour and would have silently skipped whatever changed in the gap: the round-2
 * shared-watermark defect, arriving through a different column.
 *
 * The zone is now stated by the connector that owns it (`WmsConnector.deltaCursorTimeZone`, required
 * of anything that implements `fetchOrderDelta` — see `WmsRegistrableConnector`), and the production
 * wrapper reads it from there. The CORE below carries no default at all: with no zone it formats the
 * cursor in UTC, i.e. it performs no conversion, rather than performing somebody else's.
 */

/**
 * Format a UTC instant as a `YYYY-MM-DDTHH:MM:SS` wall-clock string in `timeZone`.
 * Intl handles the GMT/BST DST switch so the delta window is correct year-round.
 * A blank/`"UTC"`/invalid zone yields the UTC wall-clock (no conversion).
 */
export function formatCursorInTimeZone(instant: Date, timeZone?: string | null): string {
  const zone = timeZone && timeZone.trim() ? timeZone.trim() : 'UTC'
  const build = (tz: string): Intl.DateTimeFormatPart[] =>
    new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(instant)

  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = build(zone)
  } catch {
    // Unknown/invalid IANA zone → send the cursor in UTC (no conversion).
    parts = build('UTC')
  }
  const pick = (type: Intl.DateTimeFormatPart['type']): string =>
    parts.find((part) => part.type === type)?.value ?? ''
  // en-GB renders midnight as hour "24" in some runtimes — normalise to "00".
  const hour = pick('hour') === '24' ? '00' : pick('hour')
  return `${pick('year')}-${pick('month')}-${pick('day')}T${hour}:${pick('minute')}:${pick('second')}`
}

/** Lifecycle statuses where the IMS order has already left the dispatch-poll set. */
/**
 * Statuses past the point a dispatch sweep cares about. Exported (o3d-bjc.12)
 * because the operator's isolate action must apply the SAME eligibility the
 * sweep does — a link that shipped since the incident was recorded is no longer
 * a dispatch candidate and must not be quarantined as if it were.
 */
export const POST_DISPATCH_STATUSES = ['SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED'] as const

/**
 * Which orders' links are polled for despatch: an order that has not left the poll set, OR an IMS-CANCELLED order whose link carries a
 * cancel notice (the warehouse could not honour the cancel, so the goods may still ship). The second arm exists so that a despatch
 * after an IMS cancel is SEEN and raised for a person; `applyDispatch` never applies it to the cancelled order.
 */
/** What a person is told when the warehouse despatched an order IMS had cancelled. Fixed wording: no caught error text. */
/**
 * Does IMS intend this order NOT to ship, RIGHT NOW? Judged on the order's CURRENT state alone, in one read: cancelled, or fully refunded
 * and not yet despatched (WMS_CANCELLABLE_ORDER_WHERE, the cancel pass's own predicate). A cancel notice on the link is NOT consulted: it
 * is only a record that the warehouse refused a cancel, and it outlives a cancel that IMS has since reversed (only the push sweep clears
 * it), so honouring it would refuse a real shipment. A despatch for an order that is cancelled now is never applied: no shipment, no
 * stock movement, no storefront write.
 */
async function cancelIntendedForOrder(orderId: string): Promise<boolean> {
  return (await db.salesOrder.count({ where: { id: orderId, ...WMS_CANCELLABLE_ORDER_WHERE } })) > 0
}

export function cancelledOrderDespatchedReason(orderNumber: string | null | undefined): string {
  return `The warehouse despatched order ${orderNumber ?? 'unknown'} after IMS cancelled or fully refunded it, so IMS has not recorded the shipment. `
    + 'The goods and the order need a decision from a person with the warehouse.'
}

export const DISPATCH_POLLED_ORDER_WHERE = [
  { order: { status: { notIn: [...POST_DISPATCH_STATUSES] } } },
  { cancelNoticeAt: { not: null }, order: { status: 'CANCELLED' as const } },
]

/**
 * What makes a link a dispatch candidate — the ONE definition (o3d-0gzr).
 *
 * The operator-facing isolate path has to quarantine exactly the set the sweep
 * would have, so it must ask the same question. It used to ask a hand-copied
 * version of it: equal at the time, and free to drift apart afterwards, since
 * nothing failed if one side gained a state the other did not. Both sides now
 * call this, so a change to eligibility is a change to both by construction.
 */
/**
 * o3d-rbyg: this is HALF the eligibility. The withdrawal fence is the other half, and it cannot
 * live in this clause — see `screenWithdrawnOrders` in the core. A link parked by that fence sets
 * `dispatchDeadLetteredAt`, which IS excluded here, so the exclusion is durable once it has fired.
 */
export function dispatchCandidateWhere(connectorId: string) {
  return {
    connector: connectorId,
    // MERGED links are repointed-to-survivor orders that still need despatch
    // tracking; the push-sweep skips them (SYNCED-only) so they aren't re-pushed.
    state: { in: ['SYNCED' as const, 'MERGED' as const] },
    externalOrderNumber: { not: null },
    // 6oyu.2: dead-lettered links stop re-erroring every sweep; an operator
    // replays them from the exception inbox once the cause is fixed.
    dispatchDeadLetteredAt: null,
    // o3d-bjc.9: a QUARANTINED link is out of the sweep for the same reason a
    // dead-lettered one is — its record cannot be read, so re-polling it every
    // tick only pins the watermark. It comes back when an operator acts.
    dispatchUnresolvedAt: null,
    // Mixed-warehouse scope: the warehouse's part has been despatched and applied (null for every link while the feature is off), so there is nothing left to
    // observe: polling stops, instead of re-reading the warehouse for ever while the OTHER warehouse's part is still to ship.
    despatchSettledAt: null,
    OR: DISPATCH_POLLED_ORDER_WHERE,
  }
}

/**
 * 6oyu.2: consecutive per-order reconcile failures before the link is
 * dead-lettered out of the sweep. Five failures ≈ five sweep cycles — enough
 * for transient WMS/API wobbles to clear, short enough that a genuinely stuck
 * order (typically dispatched-but-no-IMS-stock) stops re-erroring forever and
 * surfaces in the exception inbox instead.
 */
export const DISPATCH_MAX_CONSECUTIVE_FAILURES = 5

/**
 * o3d-bjc.12: what the sweep knows about an ongoing drift, persisted so an
 * OPERATOR can act on it.
 *
 * The sweep will not mass-quarantine a cohort it cannot prove is record-local —
 * that decision belongs to a human — but a decision nobody can see is not a
 * decision offered. This is the evidence behind the offer: who is stuck, since
 * when, how long it has been going on, and what the failure actually said.
 */
export type WmsUnresolvedDriftState = {
  consecutive: number
  cohortKey: string | null
  stableFor: number
  /** When this cohort was FIRST seen (ISO). Null while there is no drift. */
  firstSeenAt?: string | null
  /** The links in the cohort, so the operator's "isolate these" acts on THIS set. */
  linkIds?: string[]
  /** How many links the pass decided an outcome for — the ratio's denominator. */
  touched?: number
  /** A sample of what the WMS actually said, so the offer shows the defect. */
  reason?: string | null
  /**
   * When the sweep last RE-CONFIRMED this drift (ISO). The operator-facing offer
   * expires on it: a clear that fails to persist would otherwise leave an
   * incident inviting someone to quarantine orders the sweep has since read
   * perfectly well.
   */
  lastSeenAt?: string | null
}

/** Pure dead-letter decision so the threshold semantics are unit-testable. */
export function shouldDeadLetterDispatch(failureCount: number, deadLetteredAt: Date | null): boolean {
  return failureCount >= DISPATCH_MAX_CONSECUTIVE_FAILURES && !deadLetteredAt
}

/**
 * o3d-bjc.9: how many CONSECUTIVE unresolved reads quarantine one link.
 *
 * An unresolved read is not a failure — the WMS answered — so it deliberately
 * does not touch dispatchFailureCount and cannot dead-letter the link. But
 * "never isolate it" is the other extreme, and that is where this sweep sat: an
 * order whose record is permanently unreadable never reaches the exception
 * inbox, keeps passClean false on every tick, and so pins the delta watermark
 * indefinitely. Once the window clamps, deltaWindowTruncated blocks the advance
 * and truncation recovery cannot fire either (recovery needs a fully clean,
 * fully covered pass, which this link fails every time) — the delta stays
 * degraded on the per-order fallback for as long as the record exists.
 */
export const DISPATCH_MAX_CONSECUTIVE_UNRESOLVED = 5

/**
 * How many CONSECUTIVE reads of a KNOWN STALL (a split order with a cancelled part) isolate one link. A stall is not an unreadable record: the WMS
 * answered and said exactly what is wrong, so it stays OUT of the unresolved cohort and the connector-drift verdict, never holds the delta watermark
 * (its refused-action record is the durable trace), and is bounded by its own per-link read count.
 */
export const DISPATCH_MAX_CONSECUTIVE_STALLED_READS = 5

/**
 * A SCOPE MISMATCH (`wms_scope_mismatch`: a mixed-warehouse order whose allocation or shipments no longer match the part sent to the warehouse) is a condition a
 * person fixes in IMS, so it is not an error and never dead-letters the link. It is not polled for ever either: after each mismatch read the link is not read again
 * until a delay that doubles each time (10 minutes, 20, 40, ... capped at 6 hours) has passed, and after DISPATCH_SCOPE_MISMATCH_MAX_READS reads (about 29 hours)
 * polling stops and the link is escalated ONCE to the sync exception inbox (a standing row a person resolves; the HIGH refused action stays open). Replaying the link
 * from the inbox, or any read that is no longer a mismatch, starts it afresh.
 */
export const DISPATCH_SCOPE_MISMATCH_BASE_DELAY_MS = 10 * 60 * 1000
export const DISPATCH_SCOPE_MISMATCH_MAX_DELAY_MS = 6 * 60 * 60 * 1000
export const DISPATCH_SCOPE_MISMATCH_MAX_READS = 10

/** How long to leave a link alone after its `count`th consecutive mismatch read (count >= 1). */
export function scopeMismatchBackoffMs(count: number): number {
  const exponent = Math.max(0, Math.min(Math.floor(count) - 1, 30))
  return Math.min(DISPATCH_SCOPE_MISMATCH_MAX_DELAY_MS, DISPATCH_SCOPE_MISMATCH_BASE_DELAY_MS * 2 ** exponent)
}

/** The two link writes the mismatch counter needs (the Prisma delegate satisfies it; a test passes a fake). */
export type ScopeMismatchLinkStore = {
  update(args: { where: { id: string }; data: { dispatchScopeMismatchCount: { increment: number } }; select: { dispatchScopeMismatchCount: true } }): Promise<{ dispatchScopeMismatchCount: number }>
  updateMany(args: { where: { id: string; dispatchScopeMismatchCount: number }; data: { dispatchScopeMismatchNextAt: Date } }): Promise<{ count: number }>
}

/**
 * Count one scope-mismatch read and set when the link is next read. Two writes (Prisma cannot compute the time from the incremented value), so the second is
 * CONDITIONAL on the count still being the one this call produced: a replay that resets the streak between them leaves the second write matching nothing, instead of
 * putting a back-off of up to 6 hours back on a link a person has just released. (A concurrent second read that moved the count on writes its own, later, time.)
 */
export async function recordScopeMismatchReadOn(store: ScopeMismatchLinkStore, linkId: string, now: () => number = Date.now): Promise<{ count: number }> {
  const { dispatchScopeMismatchCount: count } = await store.update({ where: { id: linkId }, data: { dispatchScopeMismatchCount: { increment: 1 } }, select: { dispatchScopeMismatchCount: true } })
  await store.updateMany({ where: { id: linkId, dispatchScopeMismatchCount: count }, data: { dispatchScopeMismatchNextAt: new Date(now() + scopeMismatchBackoffMs(count)) } })
  return { count }
}

/** Links NOT in a mismatch back-off: never mismatched, or the wait is over. Every poll selection carries it (flag off: the column is null for every link, so it selects exactly what it did). */
export function scopeMismatchDueWhere(now: Date = new Date()) {
  return { OR: [{ dispatchScopeMismatchNextAt: null }, { dispatchScopeMismatchNextAt: { lte: now } }] }
}


/**
 * ...and the other side of it: how many links must be unresolved AT ONCE before
 * the pass is read as connector-wide drift rather than N broken records.
 *
 * A vocabulary change, a schema change or a degraded endpoint makes every
 * record unreadable simultaneously. Quarantining them one at a time would
 * isolate the whole tenant, each with its own alert, and demand a manual
 * release after the dependency recovers — the mass-dead-letter outcome an
 * earlier strike-based attempt produced here, and the reason it was reverted.
 *
 * Both a floor AND a ratio, because either alone misfires: the ratio calls a
 * quiet tick with one failing order systemic; the floor calls three broken
 * records in a busy tenant systemic. Mirrors the Python sweep's
 * MINTSOFT_SYSTEMIC_FAILURE_MIN_ORDERS / _RATIO so the two halves of this epic
 * classify the same event the same way.
 */
export const DISPATCH_UNRESOLVED_SYSTEMIC_MIN_LINKS = 3
export const DISPATCH_UNRESOLVED_SYSTEMIC_RATIO = 0.5

/** How many healthy links to read as a control when the cohort looks systemic. */
export const DISPATCH_UNRESOLVED_CONTROL_PROBES = 3

/**
 * Is this pass's unresolved cohort connector-wide drift, or N broken records?
 * Pure so the threshold semantics are unit-testable without a sweep harness.
 */
export function isUnresolvedDriftSystemic(unresolvedLinks: number, linksTouched: number): boolean {
  if (unresolvedLinks < DISPATCH_UNRESOLVED_SYSTEMIC_MIN_LINKS) return false
  return unresolvedLinks / Math.max(1, linksTouched) >= DISPATCH_UNRESOLVED_SYSTEMIC_RATIO
}

/**
 * Round-5 #3: on the shared Mintsoft tenant every per-order lookup (Search /
 * detail / parts) requires a ClientId and throws without one — so an unscoped
 * Mintsoft dispatch sweep can only fail every candidate and dead-letter every
 * link. This gate lets the wrapper SKIP the whole run instead. A positive
 * integer `mintsoft_client_id` is required; other WMS connectors carry no such
 * scope and are always considered scoped.
 */
/**
 * PR #680 (WMS connector removal) round 2 (Codex HIGH 2). This used to be `isDispatchClientScoped(connectorId,
 * clientIdRaw)` right here, and its first line was `if (connectorId !== 'mintsoft') return true` —
 * a Mintsoft precondition wearing a generic signature, reading a Mintsoft setting key, in the
 * generic sweep. It is now `hooks.dispatchPrecondition` on the connector DEFINITION (see
 * lib/connectors/wms/connector-hooks.ts): a connector states its own precondition or has none, and
 * the sweep neither knows nor can accidentally apply one warehouse's gate to another's.
 */

/**
 * Job-outcome mapping (o3d-bjc finding 3a): a delta-fetch failure is a degraded
 * PRIMARY path — the sweep fell back to a bounded per-order reconcile, so it must
 * count as an error and mark the job PARTIAL rather than let a broken delta hide
 * behind a SUCCEEDED / zero-error job. Pure so it's unit-testable.
 */
/**
 * Per-sweep budget for the stable-ID split probe (o3d-bjc.5). Each probe is one
 * fetchOrderParts + one link query, run only for split groups the cheap indexes
 * missed, so in practice it fires rarely. The cap exists because a cold window
 * with many unlinked split groups would otherwise storm Order/Search
 * sequentially with no bound.
 */
export const SPLIT_PROBE_BUDGET_PER_SWEEP = 25

/**
 * Validate that a WMS part set is ONE coherent split group before anything is
 * trusted to it.
 *
 * Order numbers are not unique — not even within our own client — so a part set
 * fetched by number can silently be two different splits stapled together. Any
 * ambiguity here has to mean "do not use it", because the caller goes on to
 * enumerate links by these ids and then dispatch against them: a wrong group
 * would push one order's parts onto another's, which is far worse than the
 * aging-out this probe exists to prevent.
 *
 * Returns the part ids when the set is coherent, or null when it is not:
 *   - no parts at all;
 *   - a duplicate part NUMBER (two records claiming to be part 2);
 *   - a duplicate external id;
 *   - a count that disagrees with the delta row's own partCount;
 *   - a missing/blank external id on any part.
 */
export function coherentSplitPartIds(
  parts: import('@/lib/connectors/wms/types').WmsOrderPart[],
  expectedPartCount: number | null,
): string[] | null {
  if (!Array.isArray(parts) || parts.length === 0) return null

  const ids = new Set<string>()
  const numbers = new Set<number>()
  for (const part of parts) {
    const id = String(part?.externalId ?? '').trim()
    const num = Number(part?.partNumber)
    if (!id || !Number.isInteger(num) || num < 1) return null
    if (ids.has(id) || numbers.has(num)) return null
    ids.add(id)
    numbers.add(num)
  }

  // The delta row tells us how many parts the split has. A set that disagrees is
  // either incomplete or contaminated by another split sharing the number.
  if (expectedPartCount != null && expectedPartCount > 0 && ids.size !== expectedPartCount) {
    return null
  }

  return [...ids]
}

export function resolveDispatchJobOutcome(
  errors: number,
  deltaError: string | null,
  // Codex round 7: an order whose dispatch state could NOT be established, and a
  // delta window clamped so it can't cover its own backlog, are both degraded
  // states that must not hide behind a SUCCEEDED / zero-error job. They are
  // counted for the job outcome but deliberately never dead-letter a link.
  //
  // deltaCoverageIncomplete (o3d-bjc.5) belongs here for the same reason: when
  // the sweep cannot prove it enumerated every changed order — a full candidate
  // batch, or a shared-number/split group it could not resolve — it PINS the
  // watermark. That is the correct safe behaviour, but it was invisible: the
  // job still reported SUCCEEDED with zero errors while the delta made no
  // forward progress, so a pinned watermark could repeat every sweep
  // indefinitely with nothing to alert on.
  //
  // o3d-rbyg round 2: withdrawalScreenFailures joins them. A screen the sweep cannot read now
  // DEFERS every candidate in that list rather than shipping it, which is the safe answer — and a
  // safe answer repeated every tick is a warehouse that has quietly stopped reconciling. It must
  // be visible from the job, not only from a console line.
  degraded?: {
    unresolved?: number
    deltaWindowTruncated?: boolean
    deltaCoverageIncomplete?: boolean
    withdrawalScreenFailures?: number
  },
): { status: 'SUCCEEDED' | 'PARTIAL'; effectiveErrors: number } {
  const effectiveErrors =
    errors
    + (deltaError ? 1 : 0)
    + (degraded?.unresolved ?? 0)
    + (degraded?.deltaWindowTruncated ? 1 : 0)
    + (degraded?.deltaCoverageIncomplete ? 1 : 0)
    + (degraded?.withdrawalScreenFailures ?? 0)
  return { status: effectiveErrors > 0 ? 'PARTIAL' : 'SUCCEEDED', effectiveErrors }
}

/** Map WMS tracking entries to the shape applyExternalFulfillmentUpdate expects. */
export function toFulfillmentTracking(
  tracking: WmsOrderTracking[],
): Array<{ trackingNumber: string; shippingService?: string | null }> {
  return tracking
    .filter((entry): entry is WmsOrderTracking & { trackingNumber: string } => Boolean(entry.trackingNumber))
    .map((entry) => ({ trackingNumber: entry.trackingNumber, shippingService: entry.carrier }))
}

export type WmsDispatchCandidate = {
  linkId: string
  orderId: string
  /** The WMS order number to look the live status up by. */
  externalOrderNumber: string
  /**
   * The WMS's own STABLE order id for this link (wmsOrderPushLink.externalOrderId).
   * Order NUMBERS are not schema-unique (reused / edited / split across channels),
   * so the delta pass joins a changed delta row to a local link by this id — never
   * by number alone, which could apply one dispatched row to several local orders.
   * May be null on a legacy link whose id was never captured; such a link can't be
   * safely matched from the bulk delta and is left to the per-order reconcile.
   */
  externalOrderId?: string | null
}

export type WmsDispatchCounters = {
  totalChecked: number
  dispatched: number
  pending: number
  errors: number
  /** o3d-rbyg: links this pass refused to fulfil because a withdrawal stands against the order. */
  withheld: number
  /**
   * o3d-rbyg round 2: links this pass could not screen, so did not fulfil. Distinct from `withheld`
   * — nothing is known against these orders and nothing durable was written; they are simply not
   * dispatched on unread evidence, and the next sweep decides them.
   */
  deferred: number
  /** PRESENT ONLY WHEN NON-ZERO: errors that are writes the outbound-write hold refused (also counted in `errors`). */
  outboundHeld?: number
}

export type WmsDispatchLog = {
  orderId: string
  externalOrderNumber: string
  action: 'dispatched' | 'pending' | 'error' | 'withheld' | 'deferred'
  reason: string
}

export type WmsDispatchPartialShipmentInput = {
  part: number
  totalParts: number
  trackingNumber?: string | null
  items: Array<{ sku: string; qty: number }>
  /** When the WMS despatched this part, if it said: the business-event time the storefront writeback is judged by. */
  despatchedAt?: Date | null
}

/**
 * Re-checked INSIDE the transaction that ships the order, under the order lock: null while what the storefront verification proved
 * still holds, otherwise why not (the dispatch is then refused and the order stays pending to be verified again).
 */
export type PreCutoverFence = (tx: ShipmentServiceClient) => Promise<string | null>

export type WmsDispatchSweepDeps = {
  listCandidates(limit: number): Promise<WmsDispatchCandidate[]>
  fetchOrderStatus(orderNumber: string): Promise<import('@/lib/connectors/wms/types').WmsOrderStatus | null>
  applyDispatch(
    orderId: string,
    tracking: Array<{ trackingNumber: string; shippingService?: string | null }>,
    /**
     * `storefrontAlreadyCompleted`: every despatched part was VERIFIED against a fresh read of the storefront order (it is
     * completed there, after the latest despatch), so IMS completes its own side only. THE CONTRACT: it writes NO ORDER-LEVEL
     * storefront data - no completion job, no tracking, no order note, no status. The one storefront effect that remains is IMS's
     * ordinary stock-level sync for the stock the shipment consumed (owner ruling: IMS is the stock master after cutover).
     */
    options?: {
      storefrontAlreadyCompleted?: boolean
      fence?: PreCutoverFence
      /**
       * o3d-hqvrp.114: when the warehouse despatched, as an EXACT instant (every despatch entry of the order was a precise time; never a
       * date-only or ambiguous one, never inherited from another part). The shipment, its stock movement and the order flip are booked at it.
       * Absent: booked when applied, as before. Dropped by the real dependency while `wms_despatch_date_enabled` is off.
       */
      despatchedAt?: Date
      /**
       * o3d-hqvrp.115: the units the warehouse despatched, per SKU, in the warehouse's own line terms. Absent when the connector could not
       * say (or the order is a merged survivor): nothing is compared. Dropped by the real dependency while `wms_despatch_quantity_check_enabled` is off.
       */
      despatchedQuantities?: Array<{ sku: string; qty: number }>
      /** The warehouse order (link `externalOrderId`) the candidate was read with: the despatch record is stamped with it and written only while the link still holds it. */
      despatchExternalOrderId?: string
    },
  ): Promise<{ success: boolean; error?: string; refusal?: string; quantityMismatches?: Array<{ sku: string; wmsQty: number; imsQty: number }>; despatchedQuantities?: Array<{ sku: string; qty: number }> }>
  /**
   * Fresh, READ-ONLY verification of a part despatched before the storefront went live. Asked only when the push for a part
   * was shadowed with the reason `obligation_before_cutoff`. It reads the order from the store it is CURRENTLY linked to
   * (never a stored delivery) and answers `verified` only when the order is `completed` there with a completion instant at or
   * after `latestDespatchAt` (the LATEST despatch among the order's despatched parts). Absent: nothing is verifiable.
   */
  verifyPreCutoverCompletion?(orderId: string, latestDespatchAt: Date | null): Promise<{ verified: boolean; detail: string; fence?: PreCutoverFence }>
  /** How this WMS's zone-less despatch datetimes are read in the pre-cutover verification only. Absent: they are UNKNOWN (strict). */
  zonelessDespatchReading?: ZonelessDespatchReading
  /** The storefront's live-from instant, or null when none is configured/readable. Used to tell whether an uncertain despatch time matters. */
  storefrontCutoff?(): Date | null
  /** The earliest the order's despatch can have been: when IMS sent it to the WMS or created it, whichever is later and known. Null when unknown. */
  despatchLowerBound?(orderId: string): Promise<Date | null>
  /** The clock used for the order-level cutoff decision; injected by tests. Defaults to the system clock. */
  clock?(): Date
  /**
   * o3d-hqvrp.114 / .115: hand the apply the warehouse's despatch instant and despatched units (`despatchedAt`, `despatchedQuantities`).
   * Set by the production dependencies, which then drop each one while its own switch is off. Absent: the apply is called exactly as it was
   * before either existed.
   */
  passDespatchFacts?: boolean
  // Whether the active connector supports per-part reconciliation (fetchOrderParts). When
  // false, a split order is surfaced as a clear "unsupported" pending rather than silently
  // stalling as "no parts visible".
  partsSupported: boolean
  /**
   * Does IMS intend this order not to ship (cancelled, fully refunded, or fully refunded)? A despatch is never applied to a cancelled order, and nothing is written for one (no split-part
   * storefront push, no shipment): reconcileOneOrder asks BEFORE the split and dispatched branches. Absent: not asked.
   */
  cancelIntendedForOrder?(orderId: string): Promise<boolean>
  // Split-order reconciliation: fetch every part, its line items, and push each despatched
  // part to the storefront as a partial shipment.
  fetchOrderParts(orderNumber: string): Promise<import('@/lib/connectors/wms/types').WmsOrderPart[]>
  fetchPartItems(externalPartId: string): Promise<Array<{ sku: string; qty: number }>>
  pushPartialShipment(
    orderId: string,
    input: WmsDispatchPartialShipmentInput,
  ): Promise<{ ok: boolean; error?: string; shadowed?: boolean; shadowReason?: string }>
  // Merge handling: repoint the push link to the surviving WMS order when this order was
  // merged into another (its own WMS order is destroyed).
  /**
   * Whether the candidate survivor really absorbed this order (its lines hold every recorded line id of it). Optional so existing test
   * doubles keep compiling; absent, no proof is asked (production always supplies it).
   */
  proveMergeLineage?(linkId: string, survivorExternalId: string): Promise<MergeLineageProof>
  /**
   * Re-point the link at the survivor, as a COMPARE-AND-SET on the link still being what the candidate was read as (a live SYNCED /
   * MERGED link on the same warehouse order id). Answers false when it had moved on (cancelled, released, already re-pointed): nothing is
   * written and the caller applies nothing this pass. (A double that returns nothing is taken as having re-pointed.)
   */
  repointLink(linkId: string, to: { externalOrderId: string; externalOrderNumber: string }, from?: { externalOrderId?: string | null }): Promise<boolean | void>
  // 6oyu.2: consecutive-failure tracking. recordDispatchError increments the link's
  // failure count (dead-lettering at DISPATCH_MAX_CONSECUTIVE_FAILURES — the link then
  // leaves listCandidates); clearDispatchFailures resets it on a success/pending outcome
  // so only CONSECUTIVE failures accumulate.
  //
  // With `deferDeadLetter` the error is still COUNTED but a link that reaches the bound is not parked: it answers `exhausted` and the
  // sweep decides at the end of the pass, through deadLetterDispatch, whether the failures were record-local (park it) or one
  // connector fault (park nothing). Only passed when the deps also carry the breaker and can park (deadLetterDispatch).
  recordDispatchError(candidate: WmsDispatchCandidate, reason: string, options?: { deferDeadLetter?: boolean }): Promise<{ deadLettered: boolean; exhausted?: { failureCount: number } }>
  /** Park a link whose failure count reached the bound (the deferred half of recordDispatchError). Compare-and-set; false when it had moved on. */
  deadLetterDispatch?(candidate: WmsDispatchCandidate, reason: string, failureCount: number): Promise<{ deadLettered: boolean }>
  /**
   * The systemic-failure circuit breaker (lib/domain/wms/systemic-failure.ts). Absent: a link is dead-lettered the moment it reaches
   * the bound, as it always was (test doubles).
   */
  systemicBreaker?: { store: SystemicFailureStore; connectorId: string }
  clearDispatchFailures(linkId: string): Promise<void>
  /**
   * The WMS shows a LIVE IMS order as cancelled / deleted / voided / rejected and not despatched. Record it as an exception for an operator
   * (idempotent: one open row per order). It must never change the order, its stock, refunds or invoice, and never the link. Best effort:
   * a failure is logged and the sweep goes on. `clearWmsTerminalNonDespatch` closes the exception when the order is later despatched.
   */
  recordWmsTerminalNonDespatch?(candidate: WmsDispatchCandidate, wmsStatus: string): Promise<void>
  clearWmsTerminalNonDespatch?(orderId: string): Promise<void>
  /**
   * Record the refused-or-stalled action an outcome carries (an idempotent upsert), and close it when the order later despatches or the cause is
   * gone. Best effort in the sweep: a failure holds the watermark (the refusal is not yet written, so the change must stay in the next window).
   */
  recordRefusedAction?(candidate: WmsDispatchCandidate, refusal: NonNullable<WmsDispatchOutcome['refusal']>): Promise<void>
  /**
   * `outcome.dispatched` is true only when the order was despatched this pass. The standing despatched-units mismatch closes ONLY then: any other
   * non-error outcome (a pending hold, a read without items) must not close it, because the next pass would reopen it as a new episode and restart its
   * two-hour alert.
   */
  resolveRefusedActions?(orderId: string, outcome?: { dispatched: boolean }): Promise<void>
  /**
   * Is a despatched-units mismatch standing for this order (and the check still switched on)? Used when a read carries no comparable item rows: an order
   * that is held stays held and is never applied on IMS's own quantities, and its row is never closed. Absent: nothing is held on that basis.
   */
  hasOpenQuantityHold?(orderId: string): Promise<boolean>
  /**
   * The despatched quantities the warehouse LAST reported for this order, stored on its standing quantity row. Used when a later read carries no items: the
   * comparison is re-run against them, so a hold whose IMS side was corrected releases itself on the next pass. Null: none stored (a row from before they were).
   */
  standingDespatchedQuantities?(orderId: string): Promise<Array<{ sku: string; qty: number }> | null>
  /**
   * The read stamp stored with those quantities (the WMS's LastUpdated of the order, or of each part and the part set for a split order). The stored units are
   * re-applied ONLY while the current read's stamp is identical: a warehouse-side change since (a part added or changed, the order edited) means they may be
   * stale, and the hold stays. Absent (test doubles): not checked. Null when the row carries none (written before stamps existed): never matches.
   */
  standingDespatchStamp?(orderId: string): Promise<DespatchReadStamp | null>
  /**
   * The despatched-units check, read-only (nothing logged, nothing changed), for a split order BEFORE any partial shipment is pushed to the storefront.
   * Null: not held. Absent (test doubles, or the check is off): nothing is previewed.
   */
  previewQuantityMismatch?(orderId: string, quantities: Array<{ sku: string; qty: number }>): Promise<{ error: string; mismatches: Array<{ sku: string; wmsQty: number; imsQty: number }> } | null>
  /**
   * o3d-bjc.9: unresolved-record streak, kept SEPARATE from the transport
   * failure counter above. `recordUnresolvedRead` increments and returns the new
   * consecutive count; the sweep decides in BULK at the end of the pass whether
   * that cohort is N broken records (quarantine each) or connector-wide drift
   * (quarantine none, one incident). `quarantineUnresolved` performs the
   * isolation; `clearUnresolvedReads` resets the streak on the first resolved
   * read, exactly as clearDispatchFailures does for errors.
   *
   * Optional so a connector or test that predates the quarantine keeps its
   * previous behaviour (streak never advances, nothing is ever quarantined).
   */
  /**
   * o3d-rbyg: which of these orders has a withdrawal standing against it?
   *
   * THE FIFTH FULFILMENT PATH. The withdrawal fence guards the four moments at which an order is
   * PUSHED — the batch screen, the pre-claim fence, the post-create recheck and the verify pass's
   * promotion. None of them ever looks at an order again once its link is SYNCED, and this sweep is
   * what carries a SYNCED link the rest of the way: `applyDispatch` writes the IMS shipment SHIPPED,
   * relieves the stock and sends the storefront's despatch email. So an order withdrawn AFTER it was
   * pushed — with its webhook missed, which is the whole premise of the fence — was fulfilled in
   * full by this pass with nothing having asked.
   *
   * A LOCAL read, deliberately: the IMS markers and the durable suppression tombstone, never the
   * storefront. This runs against every active link on every tick, so a per-order API call is out of
   * the question, and a batched storefront screen would make a WooCommerce outage able to interfere
   * with dispatch reconciliation for the whole shop. The tombstone exists precisely so the fence
   * survives without a live read.
   *
   * Optional so a connector or test that predates the fence keeps its previous behaviour.
   */
  screenWithdrawnOrders?(orderIds: string[]): Promise<ReadonlySet<string>>
  /**
   * Take a withdrawn link OUT of the sweep and put it in front of a human.
   *
   * Not merely skipped: a skip repeats every tick, fulfils nothing, alerts nobody and leaves the
   * order's stock reserved forever. Parking sets the link's dead-letter stamp — the same durable
   * exclusion `dispatchCandidateWhere` already honours — so the link stops being polled, appears in
   * the sync exception inbox, and an operator decides between cancelling it at the WMS, releasing
   * the hold, or replaying the link once the withdrawal is resolved.
   *
   * Reports whether the park actually committed: a park that did not reach disk must not let the
   * pass claim it decided this link.
   */
  parkWithdrawn?(candidate: WmsDispatchCandidate, reason: string): Promise<{ parked: boolean }>
  recordUnresolvedRead?(candidate: WmsDispatchCandidate, reason: string): Promise<{ count: number }>
  quarantineUnresolved?(
    candidate: WmsDispatchCandidate,
    reason: string,
    count: number,
    /** 'STALLED': a known stall (a cancelled split part), not an unreadable record: worded as such. */
    kind?: 'STALLED',
  ): Promise<{ quarantined: boolean }>
  clearUnresolvedReads?(linkId: string): Promise<void>
  /**
   * Scope-mismatch back-off (see DISPATCH_SCOPE_MISMATCH_MAX_READS). `recordScopeMismatchRead` counts one consecutive mismatch read and sets when the link is next
   * read (scopeMismatchBackoffMs); `escalateScopeMismatch` is called once the count reaches the cap and stops the polling and raises the standing exception exactly
   * once (compare-and-set: the second caller gets `escalated: false`); `clearScopeMismatch` ends the streak on any read that is no longer a mismatch.
   * Optional so a test double or connector that predates the cap keeps its previous behaviour (polled every pass).
   */
  recordScopeMismatchRead?(candidate: WmsDispatchCandidate, reason: string): Promise<{ count: number }>
  escalateScopeMismatch?(candidate: WmsDispatchCandidate, reason: string, count: number): Promise<{ escalated: boolean }>
  clearScopeMismatch?(linkId: string): Promise<void>
  /**
   * Drift state across passes: how many CONSECUTIVE passes were read as
   * connector-wide, and WHICH links they were.
   *
   * The identity matters as much as the count. "Everything we touched was
   * unreadable" is ambiguous when the only orders that changed are the broken
   * ones — 3 of 3 looks exactly like a tenant-wide fault, forever, and those
   * three records would never be isolated while the watermark stayed pinned.
   * Real drift sweeps in DIFFERENT orders as they change; a stable set of the
   * same links, pass after pass, is a set of broken records. `cohortKey` is
   * what lets the two be told apart.
   *
   * Persisted because production runs one sweep per tick. The writer reports
   * whether the value reached disk.
   */
  /**
   * Read a few ACTIVE links that are NOT in the unresolved cohort, to settle the
   * question the ratio cannot: is the connector broken, or are these records?
   *
   * It is the only decisive evidence available. "Everything we touched failed"
   * is ambiguous when the only orders that changed are the broken ones — and
   * both readings are dangerous (isolate a healthy tenant / never isolate a
   * broken record). Costs a couple of reads, and only in the ambiguous case.
   *
   * `representative` is the number that resolved AND exercised the SAME
   * invariant the cohort failed: a complete DISPATCHED record. Merely resolving
   * is not enough — the completeness guard only rejects records that read as
   * dispatched, so a connector-wide change that mangles every despatch would
   * leave pending orders reading perfectly while every dispatched one breaks.
   * Counting those as healthy evidence is precisely how the breaker would come
   * to mass-quarantine the tenant it exists to protect.
   */
  probeControlLinks?(excludeLinkIds: string[], limit: number): Promise<{
    probed: number
    resolved: number
    representative: number
  }>
  getUnresolvedDriftState?(): Promise<WmsUnresolvedDriftState>
  saveUnresolvedDriftState?(state: WmsUnresolvedDriftState): Promise<boolean>
  /**
   * Alert admins ONCE about connector-wide unresolved drift (deduplicated).
   * `consecutivePasses` escalates a drift that is not clearing — which is what
   * a long streak is FOR. It deliberately does not change the verdict: a
   * still-drifting connector is never converted into per-link quarantine.
   */
  reportUnresolvedDrift?(input: {
    linkCount: number
    touched: number
    reason: string
    consecutivePasses: number
  }): Promise<void>
  // Inbound Order/List delta (o3d-bjc). Optional so a WMS without a bulk delta
  // keeps per-order polling exactly as before. fetchDelta returns
  // every order changed since `sinceIso` (already in the tenant timezone) and
  // MUST throw on a truncated/failed delta so the sweep fails safe to a full
  // per-order reconcile. getDeltaState/saveDeltaState persist the watermark +
  // last-reconcile cursors (advanced only on a clean pass).
  fetchDelta?(sinceIso: string): Promise<import('@/lib/connectors/wms/types').WmsOrderStatus[]>
  //
  // q66in.7.2 r3 (Codex r2 finding 2): `scope` is an OPAQUE identity of the delta's configured
  // scope, read with the cursors at the start of the run and handed straight back to
  // `saveDeltaState`. It exists because the cursor RESET and the cursor WRITE happen in different
  // processes: `saveMintsoftOrderDispatchSettings` deletes both cursors when the scope moves, and a
  // sweep already running under the OLD scope then re-upserts them from its own run — restoring an
  // old-scope watermark over the reset, so the first query after the correction starts from a stale
  // point and outstanding new-scope orders predating it never enter the delta. The reset was
  // undone by a writer that had never heard of it. Handing the token back lets the implementation
  // refuse its own write when the scope has moved underneath it; a `getDeltaState` that returns no
  // token asks for no such check, which is what keeps a connector with no scope (or a test double)
  // working unchanged.
  //
  // o3d-hl8l r5 (Codex r4 finding 2): `generation` is carried the same way and is now the thing the
  // write is actually judged against. The token answers "is the scope different now?", which a
  // scope changed and changed back answers with NO while both resets really happened; the
  // generation is minted once per committed reset under the dispatch row lock, so a sweep that
  // spanned either of them is refused. It is round-tripped rather than re-read at save time for the
  // same reason the token is: the value being compared has to be the one the run's cursors came
  // from, and only the run knows that.
  getDeltaState?(): Promise<{ watermark: string | null; lastReconcile: string | null; scope?: string | null; generation?: number | null }>
  saveDeltaState?(state: { watermark?: string; lastReconcile?: string; scope?: string | null; generation?: number | null }): Promise<void>
  // Active links (same eligibility as listCandidates) whose STABLE
  // externalOrderId is in the given set. This is the primary delta candidate
  // lookup: order numbers can be renamed while the Mintsoft ID remains stable.
  // Optional for connector/test compatibility; without it the sweep falls back
  // to the bounded candidate batch and conservatively holds the watermark when
  // that batch may be incomplete.
  listActiveByExternalOrderIds?(externalOrderIds: string[]): Promise<WmsDispatchCandidate[]>
  // Secondary split-only lookup. A split shares one order number across several
  // part IDs, so the changed delta part ID may differ from the ID stored on the
  // link. The delta pass uses this only for numbers identified as split, then
  // forces an authoritative per-order fetch rather than trusting a number join.
  listActiveByOrderNumbers?(orderNumbers: string[]): Promise<WmsDispatchCandidate[]>
  // o3d-bjc reconcile rotation: the throttled per-order reconcile batch, ordered
  // least-recently-verified first (dispatchReconcileCheckedAt asc NULLS FIRST,
  // then pushedAt asc). Without it the sweep falls back to listCandidates, which
  // is pushedAt-only and re-polls the same oldest batch every tick — links beyond
  // `batchSize` never get their not-found/merge check (Codex round 2).
  listReconcileCandidates?(limit: number): Promise<WmsDispatchCandidate[]>
  // Stamp dispatchReconcileCheckedAt for every link verified this run (delta OR
  // reconcile), so a verified link rotates to the back and un-verified links
  // surface next tick. No-op when unset (keeps pre-rotation behaviour for tests /
  // connectors that don't wire it).
  markReconcileChecked?(linkIds: string[], checkedAt: Date): Promise<void>
  /**
   * How many links on this connector claim each order number — counted across ALL
   * of them, with NO eligibility filter (Codex round 7). The merge relaxation
   * repoints a link on number evidence alone, so "is this number unique?" must be
   * answered from the complete set: a shipped, cancelled or dead-lettered link
   * sharing the number is still a competing claimant to the survivor, and the
   * reconcile-candidate set excludes exactly those. When this dep is absent the
   * relaxation is refused outright rather than inferred from the candidate set.
   */
  countLinksByOrderNumber?(orderNumbers: string[]): Promise<Map<string, number>>
}

/** The shadow reason of a part despatched before the storefront's live-from instant (the earlier writer owned the store then). */
const PRE_CUTOVER_SHADOW_REASON: import('@/lib/security/producer-disposition-constants').ProducerReason = 'obligation_before_cutoff'

/** The latest despatch time among a part's tracking entries; undated or invalid entries are skipped. Null when none is usable. */
export function latestDespatchTime(tracking: ReadonlyArray<{ despatchedAt?: string | null }>): Date | null {
  let latest: Date | null = null
  for (const entry of tracking) {
    if (!entry.despatchedAt) continue
    const at = new Date(entry.despatchedAt)
    if (Number.isNaN(at.getTime())) continue
    if (latest === null || at.getTime() > latest.getTime()) latest = at
  }
  return latest
}

/** A date AND time with an explicit zone (`Z` or a numeric offset). Anything less is not an instant. */
const PRECISE_DESPATCH_INSTANT = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(?:([Zz])|([+-])(\d{2}):?(\d{2}))$/
/** A date AND time with NO zone at all. */
const ZONELESS_DESPATCH_DATETIME = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/

/** Zone-less values dated before this year are UNKNOWN: the UK's historical offsets (e.g. +2h in 1943) are not modelled. */
const ZONELESS_MIN_YEAR = 1996

const LONDON_PARTS = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
})

/** The Europe/London wall clock at an instant, as a UTC-style millisecond count (whole seconds). Independent of the host timezone. */
function londonWallMs(instantMs: number): number {
  const p: Record<string, number> = {}
  for (const part of LONDON_PARTS.formatToParts(new Date(instantMs))) if (part.type !== 'literal') p[part.type] = Number(part.value)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
}

/**
 * The UTC instant of a Europe/London wall-clock time (given as a UTC-style millisecond count), or null when that local time does
 * not exist (spring-forward gap) or occurs twice (autumn fall-back hour): both are UNKNOWN. UK offsets are only ever 0 or +1 h, so
 * the two candidates are checked against the zone's own clock.
 */
function londonLocalToInstant(wallMs: number): Date | null {
  const wholeSecond = Math.floor(wallMs / 1000) * 1000
  const matches = [0, 60 * 60_000].map((offset) => wallMs - offset).filter((instant) => londonWallMs(instant) === wholeSecond)
  return matches.length === 1 ? new Date(matches[0]) : null
}

/**
 * A despatch value as an UNAMBIGUOUS instant, or null. Only a date AND time with an explicit offset or `Z` counts. A date-only value
 * ("2026-05-20") reads as midnight UTC, which can sit hours before the real despatch, and a value with no zone ("2026-05-20T09:00:00")
 * is the warehouse's local time of unknown zone: neither says which side of the live-from instant the despatch fell on.
 *
 * `options.zoneless = 'europe-london'` (Mintsoft values only) reads a date AND time with no zone as UK local time (BST or GMT by
 * date). A local time that does not exist or occurs twice at a clock change is still null. Date-only values stay null.
 */
export function preciseDespatchInstant(value: string | null | undefined, options?: { zoneless?: ZonelessDespatchReading }): Date | null {
  if (!value) return null
  const trimmed = value.trim()
  const m = PRECISE_DESPATCH_INSTANT.exec(trimmed)
  const zoneless = m ? null : options?.zoneless === 'europe-london' ? ZONELESS_DESPATCH_DATETIME.exec(trimmed) : null
  const g = m ?? zoneless
  if (!g) return null
  const [, y, mo, d, h, mi, sec, frac] = g
  const wall = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec ?? 0), Number((frac ?? '').slice(0, 3).padEnd(3, '0')))
  const check = new Date(wall)
  // A calendar or clock value that does not exist (31 February, 25:00) rolls over silently: refuse it.
  if (check.getUTCFullYear() !== Number(y) || check.getUTCMonth() + 1 !== Number(mo) || check.getUTCDate() !== Number(d) || check.getUTCHours() !== Number(h) || check.getUTCMinutes() !== Number(mi)) return null
  if (m) {
    const sign = m[9]
    if (sign !== undefined) {
      if (Number(m[10]) > 14 || Number(m[11]) > 59) return null
      return new Date(wall - (sign === '-' ? -1 : 1) * (Number(m[10]) * 60 + Number(m[11])) * 60_000)
    }
    return new Date(wall)
  }
  // Historical UK offsets (double summer time, 1968-71 British Standard Time) are not modelled: an old value is unknown.
  if (Number(y) < ZONELESS_MIN_YEAR) return null
  return londonLocalToInstant(wall)
}

/**
 * The latest despatch time, but null unless EVERY entry is an unambiguous instant ({@link preciseDespatchInstant}) and there is at
 * least one. Used ONLY by the pre-cutover verification, where "completed at or after the latest despatch" is meaningless on a time
 * that is not known precisely, and a part must never be treated as pre-cutover on an imprecise date. Every other push keeps the
 * lenient {@link latestDespatchTime}, including its use of "now" for a part with no usable date.
 */
export function strictLatestDespatchTime(
  tracking: ReadonlyArray<{ despatchedAt?: string | null }>,
  options?: { zoneless?: ZonelessDespatchReading },
): Date | null {
  if (tracking.length === 0) return null
  let latest: Date | null = null
  for (const entry of tracking) {
    const at = preciseDespatchInstant(entry.despatchedAt, options)
    if (at === null) return null
    if (latest === null || at.getTime() > latest.getTime()) latest = at
  }
  return latest
}

/** True when a dispatched order or part has NO usable despatch time: no tracking entry at all, or an entry without one. */
export function hasUndatedDespatch(tracking: ReadonlyArray<{ despatchedAt?: string | null }>): boolean {
  return tracking.length === 0 || tracking.some((entry) => !entry.despatchedAt)
}

/**
 * o3d-hqvrp.114: THE INSTANT THE ORDER'S DESPATCH IS BOOKED AT, or undefined when there is no trustworthy one (the apply time is then used, as
 * before). Every despatched part must carry at least one tracking entry AND every entry of every part must be an exact instant
 * ({@link preciseDespatchInstant}); the latest is used. A part with no tracking, an undated entry, a date-only value or an ambiguous local time
 * (the autumn clock-change hour) makes the whole answer undefined: an undated part never inherits another part's date.
 */
export function bookableDespatchInstant(
  parts: ReadonlyArray<ReadonlyArray<{ despatchedAt?: string | null }>>,
  reading: ZonelessDespatchReading | undefined,
): Date | undefined {
  if (parts.length === 0 || parts.some((tracking) => tracking.length === 0)) return undefined
  return strictLatestDespatchTime(parts.flat(), { zoneless: reading }) ?? undefined
}

/** o3d-hqvrp.115: the warehouse's despatched units per SKU (summed), or undefined when none were given. */
function sumDespatchedQuantities(lists: ReadonlyArray<ReadonlyArray<{ sku: string; qty: number }>>): Array<{ sku: string; qty: number }> {
  const bySku = new Map<string, { sku: string; qty: number }>()
  for (const item of lists.flat()) {
    const key = item.sku.trim().toLowerCase()
    const current = bySku.get(key)
    bySku.set(key, { sku: current?.sku ?? item.sku, qty: (current?.qty ?? 0) + item.qty })
  }
  return [...bySku.values()].filter((row) => row.qty > 0)
}

/**
 * The step-M live-from cutoff (the WooCommerce despatch writeback goes live with it), but ONLY while WooCommerce producer enforcement is active (the same predicate the producer seam
 * uses): with enforcement off the legacy path applies exactly as before, so no cutoff is read. Null when off, absent or unreadable.
 */
export function storefrontCutoffWhileEnforced(env: Record<string, string | undefined> = process.env): Date | null {
  const enforcement = readProducerEnforcement(env)
  if (!enforcement.enforced || !enforcement.destinations.has('woocommerce')) return null
  // The despatch rows it guards (order status, tracking, partial shipments) are step M of the switchover, so the instant is the step's, not WooCommerce's own.
  const read = parseProducerCutoff(env[DESPATCH_WRITEBACK_STEP_ENV])
  return read.ok ? read.at : null
}

/**
 * The earliest an order's despatch can have been, from IMMUTABLE facts only: when IMS first claimed the create of the warehouse order
 * (stamped once, never rewritten; only trusted on a link that tracks its claim history) and when the IMS order was created, whichever
 * is later and known. Never the link's pushedAt: every amendment attempt moves that, which would push the bound past a cutover and
 * make a pre-cutover despatch look live. Null when nothing is known.
 */
export function despatchLowerBoundOf(
  link: { claimHistoryTracked?: boolean | null; firstClaimedAt?: Date | null; order?: { createdAt?: Date | null } | null } | null | undefined,
): Date | null {
  const known = [link?.claimHistoryTracked ? link.firstClaimedAt : null, link?.order?.createdAt]
    .filter((value): value is Date => value instanceof Date && Number.isFinite(value.getTime()))
  return known.length === 0 ? null : new Date(Math.max(...known.map((value) => value.getTime())))
}

/** The lower bound of an undated order's despatch, only when one is needed (a cutoff, a reading, and an undated entry). */
async function undatedLowerBound(
  deps: WmsDispatchSweepDeps,
  orderId: string,
  tracking: ReadonlyArray<{ despatchedAt?: string | null }>,
  cutoff: Date | null,
): Promise<Date | null> {
  if (cutoff === null || deps.zonelessDespatchReading === undefined || !hasUndatedDespatch(tracking) || !deps.despatchLowerBound) return null
  try { return await deps.despatchLowerBound(orderId) } catch { return null }
}

const DATE_ONLY_DESPATCH = /^(\d{4})-(\d{2})-(\d{2})$/

/**
 * Every instant a despatch value could mean under the zone reading, earliest to latest, or null when it cannot be read at all.
 * An exact instant (Z or offset, or an unambiguous UK local time) is a single point. A date-only value spans that whole UK day. A
 * UK local time that does not exist or occurs twice spans the two readings (an hour apart). Anything else is null.
 */
export function despatchInstantRange(value: string, reading: ZonelessDespatchReading): { from: Date; to: Date } | null {
  const trimmed = value.trim()
  const yearMatch = /^(\d{4})/.exec(trimmed)
  if (yearMatch && Number(yearMatch[1]) < ZONELESS_MIN_YEAR) return null
  const exact = preciseDespatchInstant(trimmed, { zoneless: reading })
  if (exact !== null) return { from: exact, to: exact }
  const dateOnly = DATE_ONLY_DESPATCH.exec(trimmed)
  if (dateOnly) {
    const [y, mo, d] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])]
    const day = new Date(Date.UTC(y, mo - 1, d))
    if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return null
    // UK clock changes happen at 01:00 UTC, so local midnight always exists exactly once.
    const start = londonLocalToInstant(day.getTime())
    const next = londonLocalToInstant(day.getTime() + 24 * 60 * 60_000)
    return start && next ? { from: start, to: new Date(next.getTime() - 1) } : null
  }
  const zoneless = ZONELESS_DESPATCH_DATETIME.exec(trimmed)
  if (!zoneless) return null
  const [, y, mo, d, h, mi, sec, frac] = zoneless
  const wall = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec ?? 0), Number((frac ?? '').slice(0, 3).padEnd(3, '0')))
  const check = new Date(wall)
  if (check.getUTCFullYear() !== Number(y) || check.getUTCMonth() + 1 !== Number(mo) || check.getUTCDate() !== Number(d) || check.getUTCHours() !== Number(h) || check.getUTCMinutes() !== Number(mi)) return null
  return { from: new Date(wall - 60 * 60_000), to: new Date(wall) }
}

/**
 * The business-event time a part's storefront push is judged by (the live-from cutoff decision), for a WMS whose zone-less
 * despatch datetimes have a known zone. Each value is read as the RANGE of instants it could mean; against the storefront cutoff
 * (`cutoff`, null when none is configured, in which case the producer seam shadows everything anyway):
 *  - the whole range is at or after the cutoff: live, judged by the range's earliest instant (the ordinary push);
 *  - the whole range is before the cutoff: pre-cutover, judged by the range's latest instant (the seam shadows it and the
 *    verification, which needs an exact instant, keeps it pending);
 *  - the range STRADDLES the cutoff, or the value cannot be read at all: `{ unknown: true }`. The caller holds the part pending,
 *    because an uncertain time must never lead to a storefront write.
 * Entries with no value at all keep the lenient behaviour (skipped; none usable gives null, i.e. "now"). Without a reading the
 * lenient host parse stays.
 */
export function dispositionDespatchTime(
  tracking: ReadonlyArray<{ despatchedAt?: string | null }>,
  reading: ZonelessDespatchReading | undefined,
  cutoff: Date | null = null,
  /** The earliest the despatch can have been (see {@link hasUndatedDespatch}); null when unknown. */
  lowerBound: Date | null = null,
): { unknown: false; at: Date | null } | { unknown: true } {
  // No reading, or no readable cutoff: nothing to judge against (the producer seam shadows or the legacy path applies).
  if (reading === undefined || cutoff === null) return { unknown: false, at: latestDespatchTime(tracking) }
  let latest: Date | null = null
  // An undated part is NOT judged by the reconcile time. Its despatch is no earlier than the lower bound: at or after the cutoff
  // that is live; otherwise the time is unknown and the part is held.
  if (hasUndatedDespatch(tracking)) {
    if (lowerBound === null || lowerBound.getTime() < cutoff.getTime()) return { unknown: true }
    latest = lowerBound
  }
  for (const entry of tracking) {
    if (!entry.despatchedAt) continue
    const range = despatchInstantRange(entry.despatchedAt, reading)
    if (range === null) return { unknown: true }
    let judged = range.from
    if (range.to.getTime() < cutoff.getTime()) judged = range.to
    else if (range.from.getTime() < cutoff.getTime()) return { unknown: true }
    if (latest === null || judged.getTime() > latest.getTime()) latest = judged
  }
  return { unknown: false, at: latest }
}

/**
 * The order-level completion decision for a WMS with a zone reading (Mintsoft), made ONCE from the despatch time's RANGE (never
 * from a clock that can move between this check and the enqueue of the storefront job). The producer seam judges an order-level
 * completion by the time IMS ships the order, not by the despatch time, so it cannot tell a pre-cutover despatch from a live one.
 *
 * With a readable storefront `cutoff` (none configured: nothing is held, the existing shadowed path applies):
 *  - any value unreadable, or whose range STRADDLES the cutoff (it could be after it): HOLD pending, no write;
 *  - every value wholly AFTER the cutoff: complete normally;
 *  - EVERY value wholly BEFORE the cutoff, none after (a pre-cutover despatch; the incumbent writer owns its storefront side): if `now` is before the
 *    cutoff, complete in IMS with `storefrontAlreadyCompleted`, which suppresses every order-level storefront write whatever the
 *    clock says when the job is enqueued; if `now` is at or after the cutoff, `verify` (the fresh read-only storefront look);
 *  - values on BOTH sides of the cutoff (mixed): IMS owns the completion, as for a mixed split order: complete normally.
 * Entries with no value keep the old behaviour.
 */
export function orderLevelDespatchDecision(
  tracking: ReadonlyArray<{ despatchedAt?: string | null }>,
  reading: ZonelessDespatchReading | undefined,
  cutoff: Date | null,
  now: Date,
  /** The earliest the despatch can have been when there is no usable despatch time; null when unknown. */
  lowerBound: Date | null = null,
): { action: 'complete'; storefrontAlreadyCompleted: boolean; fence?: PreCutoverFence } | { action: 'verify' } | { action: 'hold'; reason: string } {
  if (reading === undefined || cutoff === null) return { action: 'complete', storefrontAlreadyCompleted: false }
  let before = false
  let after = false
  // No usable despatch time is never "wholly after" by default: it is live only when the order cannot have been despatched before
  // the cutoff (IMS sent it to the WMS at or after it); otherwise the time is unknown and the order is held.
  if (hasUndatedDespatch(tracking) && (lowerBound === null || lowerBound.getTime() < cutoff.getTime())) {
    return { action: 'hold', reason: 'it has no despatch time and could have been despatched before the storefront went live' }
  }
  // An undated entry that cannot predate the cutoff (the lower bound is at or after it) is wholly after it.
  if (hasUndatedDespatch(tracking)) after = true
  for (const entry of tracking) {
    if (!entry.despatchedAt) continue
    const range = despatchInstantRange(entry.despatchedAt, reading)
    if (range === null) return { action: 'hold', reason: 'its despatch time cannot be read' }
    if (range.to.getTime() < cutoff.getTime()) before = true
    else if (range.from.getTime() < cutoff.getTime()) return { action: 'hold', reason: 'its despatch time could fall either side of the storefront go-live instant' }
    else after = true
  }
  // ANY despatch dated at or after the cutoff (all-after or mixed) is judged against the clock FIRST: while IMS's own clock is still
  // before the cutoff, such a time is not credible, and completing now would ship the order at a time the producer seam shadows
  // (it judges the completion by the ship time), so the storefront completion would be lost for good. Hold it; the next sweep retries.
  if (after && now.getTime() < cutoff.getTime()) {
    return { action: 'hold', reason: 'it has a despatch dated after the storefront go-live instant while this system\'s clock is still before it' }
  }
  if (!before) return { action: 'complete', storefrontAlreadyCompleted: false }
  // MIXED (some despatch wholly before the cutoff, some wholly after it; the clock is now past the cutoff): the order's latest
  // despatch is live, so IMS owns the completion, exactly as the split-part path treats a mixed order (any part pushed live: no
  // "already completed" flag, normal completion through the producer seam and the outbound-hold gates). Waiting for the storefront
  // to show it completed would refuse for ever when the earlier writer only handled its own pre-cutover part.
  if (after) return { action: 'complete', storefrontAlreadyCompleted: false }
  if (now.getTime() < cutoff.getTime()) return { action: 'complete', storefrontAlreadyCompleted: true }
  // Despatched wholly before the cutover and swept after it: the caller verifies by the fresh read-only storefront look (the same
  // verifier as a split part) and completes IMS-only if it passes, otherwise holds.
  return { action: 'verify' }
}

/**
 * Settles an order-level `verify` decision with the fresh read-only storefront verification (the split-part verifier, reused).
 * Verified: complete in IMS only (`storefrontAlreadyCompleted`, no storefront write). Anything else, including an unavailable
 * verifier or a thrown one: hold pending with the reason.
 */
async function settleOrderLevelVerify(
  deps: WmsDispatchSweepDeps,
  orderId: string,
  tracking: ReadonlyArray<{ despatchedAt?: string | null }>,
): Promise<{ action: 'complete'; storefrontAlreadyCompleted: true; fence?: PreCutoverFence } | { action: 'hold'; reason: string }> {
  const latest = strictLatestDespatchTime(tracking, { zoneless: deps.zonelessDespatchReading })
  let verdict: { verified: boolean; detail: string; fence?: PreCutoverFence }
  try {
    verdict = deps.verifyPreCutoverCompletion
      ? await deps.verifyPreCutoverCompletion(orderId, latest)
      : { verified: false, detail: 'this sweep has no way to read the storefront order' }
  } catch {
    verdict = { verified: false, detail: 'the storefront order could not be verified' }
  }
  if (verdict.verified) return { action: 'complete', storefrontAlreadyCompleted: true, ...(verdict.fence ? { fence: verdict.fence } : {}) }
  return { action: 'hold', reason: `it was despatched before the storefront went live and the storefront order could not be verified as completed: ${verdict.detail}` }
}

/**
 * Reconcile a SPLIT WMS order: push each despatched part to the storefront as a partial
 * shipment (idempotent per part), and only mark the IMS order SHIPPED once every part has
 * despatched — line-level at the storefront, atomic IMS-side. A partially-despatched order
 * stays pending.
 *
 * THIS is where completion is decided for a WMS-fulfilled order, and it is decided per WMS PART.
 * `applyDispatch` therefore declares `EXTERNAL` completion authority downstream, so the IMS-side
 * shortfall check (`findOrderShipmentShortfall`, o3d-0i5y) does not re-derive the same verdict from
 * IMS shipment rows that were back-filled after the fact — see `OrderCompletionAuthority`.
 */
async function reconcileSplitOrder(
  deps: WmsDispatchSweepDeps,
  candidate: WmsDispatchCandidate,
  orderNumber: string,
  expectedParts: number | null,
  // When false (a MERGED survivor), don't push per-part partial shipments — the survivor's
  // parts mix several original orders' items, so they don't map cleanly to this one IMS
  // order. Reconcile atomically: just complete when all parts ship.
  recordPartials: boolean,
  // True when the delta named this order as changed: every "not yet" below then
  // means "we could not establish the part state", which must hold the watermark.
  requireResolution: boolean,
  // Out-parameter: set from the single parts read below, so the caller learns whether ANY part is confirmed despatched on every return path.
  partsRead?: { anyDespatched: boolean },
): Promise<WmsDispatchOutcome> {
  const parts = await deps.fetchOrderParts(orderNumber)
  // A merged survivor's parts mix several original orders' items and no per-part attribution is read for it, so a despatched part cannot be shown to be
  // THIS order's: it never counts here (the exception then closes only when the whole survivor despatches).
  if (partsRead && recordPartials) partsRead.anyDespatched = parts.some((part) => part.dispatched)
  if (parts.length === 0) {
    return {
      action: 'pending',
      reason: 'Split order has no parts visible in the WMS yet',
      unresolved: requireResolution,
    }
  }
  // Trust the WMS's part count when present so we don't complete early off a partial set
  // of part rows (some may not be visible to the search yet).
  const totalParts = Math.max(expectedParts ?? 0, parts.length)
  const dispatchedParts = parts.filter((part) => part.dispatched)

  // Push every despatched part to the storefront. A despatched part with no recordable
  // line items can't become a partial shipment — don't let it count toward completion
  // (that would ship the IMS order with a part never recorded).
  let allRecorded = true
  // Parts whose storefront record was VERIFIED by a fresh read (pre-cutover) rather than written by this sweep.
  let verifiedPreCutoverParts = 0
  // The fresh read happens at most once per order per sweep: the first shadowed pre-cutover part asks, the rest reuse the answer.
  let preCutoverVerdict: { verified: boolean; detail: string; fence?: PreCutoverFence } | null = null
  // What a verifying completion must postdate: the LATEST despatch among ALL despatched parts, not the part being asked about.
  const latestPartDespatch = strictLatestDespatchTime(dispatchedParts.flatMap((entry) => entry.tracking), { zoneless: deps.zonelessDespatchReading })
  // The cutoff disposition of a part is judged by its despatch time. For a WMS with a known zone for zone-less values that time must
  // not straddle the cutover: any part whose time could fall either side is held pending BEFORE anything is pushed (never a storefront write).
  const partDespatch = new Map<object, Date | null>()
  // o3d-hqvrp.115: the despatched parts' own line items (already fetched for the storefront partial shipments; no extra read).
  const partItems: Array<Array<{ sku: string; qty: number }>> = []
  if (recordPartials) {
    for (const part of dispatchedParts) {
      const cutoff = deps.storefrontCutoff?.() ?? null
      const judged = dispositionDespatchTime(part.tracking, deps.zonelessDespatchReading, cutoff, await undatedLowerBound(deps, candidate.orderId, part.tracking, cutoff))
      if (judged.unknown) {
        return {
          action: 'pending',
          reason: `Part ${part.partNumber} has a despatch time that could fall either side of the storefront go-live instant (or cannot be read): holding it rather than risk a storefront write`,
          unresolved: requireResolution,
        }
      }
      partDespatch.set(part, judged.at)
    }
  }
  // Every despatched part's items are read BEFORE any part is pushed, so a despatch that will be held on a quantity mismatch is decided before a single
  // storefront write (a partial shipment e-mails the customer and cannot be taken back).
  const itemsByPart = new Map<object, Array<{ sku: string; qty: number }>>()
  if (recordPartials) {
    for (const part of dispatchedParts) itemsByPart.set(part, await deps.fetchPartItems(part.externalId))
    const everyPartRead = dispatchedParts.length > 0 && dispatchedParts.every((part) => (itemsByPart.get(part)?.length ?? 0) > 0)
    // Only a complete set (every part despatched, every part's items read) is the despatch that would be applied, so only then is it compared.
    if (deps.passDespatchFacts && everyPartRead && dispatchedParts.length >= totalParts && deps.previewQuantityMismatch) {
      const held = await deps.previewQuantityMismatch(candidate.orderId, sumDespatchedQuantities(dispatchedParts.map((part) => itemsByPart.get(part) ?? [])))
      if (held) return applyFailureOutcome({ error: held.error, refusal: 'despatch_quantity_mismatch', quantityMismatches: held.mismatches, despatchedQuantities: sumDespatchedQuantities(dispatchedParts.map((part) => itemsByPart.get(part) ?? [])) }, 'Dispatch held on a quantity mismatch', partsReadStamp(parts))
    }
  }
  // While a despatched-units hold stands for this order NO partial shipment goes to the storefront (it e-mails the customer and cannot be taken back, for goods IMS
  // has not accepted as despatched). The items are still collected, so a part set that now agrees with IMS releases the hold through the apply below.
  const quantityHoldStands = recordPartials && deps.passDespatchFacts === true && Boolean(await deps.hasOpenQuantityHold?.(candidate.orderId))
  if (recordPartials) {
    for (const part of dispatchedParts) {
      const items = itemsByPart.get(part) ?? []
      if (items.length === 0) {
        allRecorded = false
        continue
      }
      partItems.push(items)
      if (quantityHoldStands) continue
      // The cancel intent is re-read IMMEDIATELY BEFORE each storefront write, so a cancel or refund that committed since the check at the
      // top of this order is honoured for every part not yet pushed. What remains is the window between this read and the POST itself: an
      // inter-system limit that cannot be closed from inside IMS (see docs/mintsoft.md).
      if (deps.cancelIntendedForOrder && await deps.cancelIntendedForOrder(candidate.orderId)) {
        return { action: 'error', reason: cancelledOrderDespatchedReason(null) }
      }
      const push = await deps.pushPartialShipment(candidate.orderId, {
        part: part.partNumber,
        totalParts,
        trackingNumber: part.tracking.find((entry) => entry.trackingNumber)?.trackingNumber ?? null,
        items,
        despatchedAt: partDespatch.get(part) ?? null,
      })
      if (!push.ok) {
        // The producer-side hold kept this push as a shadow: NOT a failure (no failure is counted and the link is never
        // dead-lettered for it, however long the hold lasts) and NOT a push (the part was not recorded at the storefront, so
        // the order is not completed off it). It is a part we could not finish, so it is unresolved and holds the watermark.
        if (push.shadowed === true) {
          // A part despatched BEFORE the storefront went live stays shadowed for good (the earlier writer owned the store then),
          // so it is never pushed. It is VERIFIED instead, by a fresh read-only look at the order's current storefront state.
          // Any other shadow reason is unchanged: the order stays pending.
          if (push.shadowReason === PRE_CUTOVER_SHADOW_REASON) {
            if (preCutoverVerdict === null) {
              try {
                preCutoverVerdict = deps.verifyPreCutoverCompletion
                  ? await deps.verifyPreCutoverCompletion(candidate.orderId, latestPartDespatch)
                  : { verified: false, detail: 'this sweep has no way to read the storefront order' }
              } catch {
                preCutoverVerdict = { verified: false, detail: 'the storefront order could not be verified' }
              }
            }
            if (preCutoverVerdict.verified) { verifiedPreCutoverParts += 1; continue }
            return {
              action: 'pending',
              reason: `Part ${part.partNumber} was despatched before the storefront went live and the storefront order could not be verified as completed: ${preCutoverVerdict.detail}`,
              unresolved: requireResolution,
            }
          }
          return { action: 'pending', reason: push.error ?? `Partial-shipment push for part ${part.partNumber} was kept as a shadow`, unresolved: requireResolution }
        }
        return { action: 'error', reason: push.error ?? `Partial-shipment push failed for part ${part.partNumber}` }
      }
    }
  }

  if (!allRecorded || dispatchedParts.length < totalParts) {
    // A part set we could not fully account for is UNRESOLVED, not merely "not all
    // parts shipped yet": a despatched part's items were unreadable, fewer part rows
    // are visible than the WMS says exist, or a visible part's own dispatch state is
    // blank (an unmapped part status — Codex round 8: one dispatched part plus one
    // unknown-status part read as "genuinely part-way", advancing the watermark
    // without ever knowing the second part). Any of those means unknown.
    const anyPartStateUnknown = parts.some((entry) => !dispatchStateEstablished(entry))
    const incompleteEnumeration = !allRecorded || parts.length < totalParts || anyPartStateUnknown
    // A CANCELLED PART WILL NEVER DESPATCH (o3d-zvec.9 / zvec.10): the order is part-way for good, so it can never reach totalParts despatched. That is a
    // STALL, not "not yet": it is recorded as a refused action (permanent once every part is either despatched or cancelled). It is its OWN outcome: not
    // unresolved (so never part of the connector-drift cohort, which would mistake several of them for a connector fault), and the watermark may advance
    // past it because the record is the durable trace. It is bounded by a per-link read count (DISPATCH_MAX_CONSECUTIVE_STALLED_READS) that isolates it.
    const cancelledParts = parts.filter((entry) => !entry.dispatched && isWmsTerminalNonDespatchStatus({ status: entry.status, statusLabel: '' }))
    if (cancelledParts.length > 0) {
      // PERMANENT needs all three: every despatched part's shipment was RECORDED (an unreadable items read leaves allRecorded false), the part set is COMPLETE
      // and every part's state is known, and every remaining part is cancelled. Otherwise something can still change (a shipment still to record), so it is
      // RETRYABLE: never isolated, and (below) held unresolved like any part set we could not fully account for.
      const allAccountedFor = allRecorded && !incompleteEnumeration && dispatchedParts.length + cancelledParts.length >= totalParts
      return {
        action: 'pending',
        reason: `${dispatchedParts.length}/${totalParts} parts despatched; part ${cancelledParts.map((entry) => entry.partNumber).join(', ')} is cancelled in the WMS and will not despatch, so this order cannot complete`,
        // A known stall is its own outcome (see `refusal`): it does not join the connector-drift cohort. EXCEPT when the part set is not fully accounted for
        // (a despatched part with unreadable lines, a missing or unknown part): then the delta must not age out before the shipment is recorded, so the
        // WATERMARK is held for it (`holdWatermark`) while the link stays a fully polled candidate. It is deliberately NOT isolated: isolating would hide
        // the unrecorded despatch. Its refused-action record (RETRYABLE, MEDIUM) ages into an alert instead.
        unresolved: false,
        ...(requireResolution && incompleteEnumeration ? { holdWatermark: true } : {}),
        refusal: {
          action: 'WMS_SPLIT_ORDER_COMPLETE',
          gate: 'WMS_SPLIT_PART_CANCELLED',
          permanence: allAccountedFor ? 'PERMANENT' : 'RETRYABLE',
          severity: 'MEDIUM',
          intent: {
            warehouseOrderNumber: orderNumber,
            totalParts,
            despatchedParts: dispatchedParts.length,
            cancelledParts: cancelledParts.map((entry) => ({ part: entry.partNumber, status: scrubWmsError(entry.status, 'unknown') })),
          },
          detail: `${dispatchedParts.length} of ${totalParts} parts have despatched and a part is cancelled in the warehouse, so IMS will never see the last despatch. Complete the order by hand once the cancelled part has shipped from elsewhere.`,
        },
      }
    }
    return {
      action: 'pending',
      reason: !allRecorded
        ? 'A despatched part returned no line items — holding off completion'
        : `${dispatchedParts.length}/${totalParts} parts despatched`,
      unresolved: requireResolution && incompleteEnumeration,
    }
  }

  // Every part despatched + recorded — mark the IMS order SHIPPED. The IMS order has a
  // single shipment and applyExternalFulfillmentUpdate maps tracking[i]→shipment[i], so
  // aggregate all parts' tracking numbers into ONE entry (the storefront already has
  // per-part tracking via the partial shipments above).
  const allTracking = dispatchedParts.flatMap((part) => part.tracking)
  const trackingNumbers = allTracking.map((entry) => entry.trackingNumber).filter((n): n is string => !!n)
  const aggregated = trackingNumbers.length > 0
    ? [{ trackingNumber: trackingNumbers.join(', '), shippingService: allTracking.find((e) => e.carrier)?.carrier ?? null }]
    : []
  // Every despatched part was VERIFIED by the fresh read (none was pushed by this sweep): the storefront order is already
  // complete, so IMS completes its own side only. A mixed order (some part pushed live) keeps the normal completion.
  let mergedAlreadyCompleted = false
  let fence: PreCutoverFence | undefined = verifiedPreCutoverParts > 0 ? preCutoverVerdict?.fence : undefined
  if (!recordPartials) {
    // A merged survivor completes at ORDER level with no per-part judgement above, so judge every part's time here, once.
    const cutoff = deps.storefrontCutoff?.() ?? null
    // Judge EVERY dispatched part on its own, BEFORE the tracking is flattened: a part from an older constituent order with empty or
    // undated tracking would otherwise hide behind another part's date. The candidate's own lower bound says nothing about a
    // constituent order, so it is never used for a merged part: such a part simply holds the order.
    if (cutoff !== null && deps.zonelessDespatchReading !== undefined) {
      const undatedPart = dispatchedParts.find((entry) => hasUndatedDespatch(entry.tracking))
      if (undatedPart) {
        return { action: 'pending', reason: `Merged order held: part ${undatedPart.partNumber} has no despatch time`, unresolved: requireResolution }
      }
    }
    let decision = orderLevelDespatchDecision(allTracking, deps.zonelessDespatchReading, cutoff, (deps.clock ?? (() => new Date()))(), null)
    if (decision.action === 'verify') decision = await settleOrderLevelVerify(deps, candidate.orderId, allTracking)
    if (decision.action === 'hold') return { action: 'pending', reason: `Merged order held: ${decision.reason}`, unresolved: requireResolution }
    mergedAlreadyCompleted = decision.storefrontAlreadyCompleted
    if (decision.fence) fence = decision.fence
  }
  const storefrontAlreadyCompleted = mergedAlreadyCompleted || (recordPartials && dispatchedParts.length > 0 && verifiedPreCutoverParts === dispatchedParts.length)
  const despatchedAt = deps.passDespatchFacts ? bookableDespatchInstant(dispatchedParts.map((part) => part.tracking), deps.zonelessDespatchReading) : undefined
  // Compared only when every despatched part's items were read (the push loop above); a merged survivor's parts mix several orders, so it never is.
  let despatchedQuantities = deps.passDespatchFacts && recordPartials && partItems.length === dispatchedParts.length && partItems.length > 0 ? sumDespatchedQuantities(partItems) : undefined
  // No comparable items (a merged survivor, or the parts carried none) while a quantity hold stands: stays held, never applied on IMS's own quantities.
  if (deps.passDespatchFacts && (despatchedQuantities === undefined || despatchedQuantities.length === 0)) {
    const held = await resolveHeldQuantities(deps, candidate.orderId, partsReadStamp(parts))
    if (held?.keep) return quantityHoldKept()
    if (held) despatchedQuantities = held.quantities
  }
  const applyOptions = {
    ...(storefrontAlreadyCompleted ? { storefrontAlreadyCompleted: true, ...(fence ? { fence } : {}) } : {}),
    ...(despatchedAt ? { despatchedAt } : {}),
    ...(despatchedQuantities ? { despatchedQuantities } : {}),
    ...(candidate.externalOrderId ? { despatchExternalOrderId: candidate.externalOrderId } : {}),
  }
  const result = await deps.applyDispatch(candidate.orderId, aggregated, Object.keys(applyOptions).length > 0 ? applyOptions : undefined)
  if (!result.success) return applyFailureOutcome(result, 'Dispatch apply failed after all parts despatched', partsReadStamp(parts))
  return { action: 'dispatched', reason: `All ${totalParts} parts despatched` }
}

/**
 * A read with NO positive item rows (no OrderItems, an empty list, or every quantity 0) cannot verify anything. While a quantity hold stands, what to do:
 *   - the quantities the warehouse last reported are stored on the row: compare against THEM (a corrected IMS side then matches and applies on this pass);
 *   - none stored: keep holding.
 * Null: no hold stands, proceed as before.
 */
async function resolveHeldQuantities(deps: WmsDispatchSweepDeps, orderId: string, current: DespatchReadStamp): Promise<{ keep: true } | { keep: false; quantities: Array<{ sku: string; qty: number }> } | null> {
  if (!(await deps.hasOpenQuantityHold?.(orderId))) return null
  const stored = (await deps.standingDespatchedQuantities?.(orderId)) ?? null
  if (!stored || stored.length === 0) return { keep: true }
  // The stored units are the warehouse's as of an EARLIER read. Re-applied only while the warehouse's own change stamp is the one stored with them: otherwise the warehouse
  // may have changed the despatch since (a part added or changed, the order edited) and a person who "corrected" IMS to the stored numbers would apply a stale despatch.
  if (deps.standingDespatchStamp && !despatchStampsMatch(await deps.standingDespatchStamp(orderId), current)) return { keep: true }
  return { keep: false, quantities: stored }
}

/** The hold is kept, not released: no refusal object (that would overwrite the standing row's quantities) and no error (nothing is counted against the link). */
function quantityHoldKept(): WmsDispatchOutcome {
  return {
    action: 'pending',
    reason: 'The despatch is held on a despatched-units mismatch and this read carries no item rows to re-check it with, and no earlier quantities are stored, so it stays held. Ship the shipment by hand once IMS is right (then enter the tracking and despatch date yourself), or turn the despatched-units check off',
  }
}

/**
 * The outcome of a despatch IMS could not apply. A SCOPE MISMATCH (mixed-warehouse order: the part sent no longer matches IMS's allocation or shipments) is not a
 * connector or apply failure: it is a condition a person fixes in IMS, so it is NOT an error (not counted, never dead-lettered, never read by the systemic
 * breaker). The link stays a fully polled candidate, and a standing HIGH row
 * names it on Sync > Exceptions. Every other failure is an error, as before. The delta watermark is NOT held for it (see below): it must never block other orders.
 */
function applyFailureOutcome(result: { error?: string; refusal?: string; quantityMismatches?: Array<{ sku: string; wmsQty: number; imsQty: number }>; despatchedQuantities?: Array<{ sku: string; qty: number }> }, fallback: string, stamp?: DespatchReadStamp): WmsDispatchOutcome {
  // The daily inventory snapshot holds the floor lock: nothing was attempted. Not an error (nothing is counted against the link, never dead-lettered) and no refusal row
  // (it clears in minutes by itself); the delta watermark is held so the order is read again once the snapshot is done.
  if (result.refusal === 'snapshot_in_progress') {
    return { action: 'pending', reason: result.error ?? 'The daily inventory snapshot is running; the despatch is applied on the next pass', holdWatermark: true }
  }
  // o3d-hqvrp.115: the units the warehouse despatched differ from the units IMS books. Held, not applied, not an error: a person corrects the order in IMS
  // (or ships it by hand once it is right). Same shape as a scope mismatch: counted nowhere, never dead-lettered, the watermark is NOT held.
  if (result.refusal === 'despatch_quantity_mismatch') {
    return {
      action: 'pending',
      reason: result.error ?? 'The units the warehouse despatched differ from the units IMS books',
      refusal: {
        action: 'WMS_DESPATCH_QUANTITY',
        gate: 'WMS_QUANTITY_MISMATCH',
        permanence: 'RETRYABLE',
        severity: 'HIGH',
        intent: { mismatches: (result.quantityMismatches ?? []).slice(0, 50), ...(result.despatchedQuantities && result.despatchedQuantities.length > 0 ? { despatched: result.despatchedQuantities.slice(0, 200) } : {}), ...(stamp && (stamp.lastUpdated || (stamp.parts && stamp.parts.length > 0)) ? { stamp } : {}) },
        detail: 'The warehouse holds different line quantities than IMS books for this order, so nothing was shipped in IMS (applying it would leave stock on hand wrong). '
          + 'If the warehouse has MORE than IMS: ship the shipment by hand once it is right, then post a stock adjustment (a removal) for the extra units that left. '
          + 'If the warehouse has FEWER: reduce the shipment\'s line to what really left, then ship it by hand. '
          + 'Once IMS matches the quantities the warehouse last reported, the next pass applies the despatch by itself, but only while the warehouse has not changed the order since (its last-changed stamp is stored with the quantities). If it has changed, or the stamp is missing (a merged order, a row from before stamps existed, a part whose record carried none), the order stays held until a read that lists its items arrives: then release it by hand. Shipping by hand means entering the tracking and despatch date yourself.',
      },
    }
  }
  if (result.refusal === 'wms_scope_mismatch') {
    return {
      action: 'pending',
      reason: result.error ?? 'The despatch does not match the part sent to the warehouse',
      // NOT holdWatermark: a mismatch can last for ever (a person fixes it in IMS) and pinning the connector-wide delta watermark for one order would degrade the
      // sweep for the whole estate. The link stays a fully polled candidate (the reconcile pass re-reads it every tick) and its standing HIGH row is the trace.
      refusal: {
        action: 'WMS_DESPATCH_SCOPE',
        gate: 'WMS_SCOPE_MISMATCH',
        permanence: 'RETRYABLE',
        severity: 'HIGH',
        intent: {} as never,
        detail: 'The warehouse despatched this mixed-warehouse order, but the part IMS sent it no longer matches the order\'s allocation and shipments, so nothing was shipped in IMS.',
      },
    }
  }
  return { action: 'error', reason: result.error ?? fallback }
}

/**
 * Whether a connector actually TOLD us this order/part's dispatch state, as opposed
 * to handing back a blank it normalised to "not dispatched". A blank status with no
 * despatch evidence is unknown, not negative — the lenient per-order path yields
 * exactly that when an OrderStatusId is missing or unmapped (the bulk delta path
 * throws instead). Treating it as a clean "pending" is how an order silently ages
 * out of the delta window (Codex round 8).
 *
 * A NON-BLANK status counts as established, deliberately. Codex round 9 asked for an
 * allowlist of understood statuses instead, so that an unrecognised label stayed
 * UNKNOWN — but that trades this bug for a worse one: any legitimate Mintsoft status
 * missing from our list would make every ordinary pending order "unresolved", which
 * pins the watermark and wedges the delta permanently. A non-blank name here can
 * only have come from Mintsoft's own /api/Order/Statuses map, which is strictly
 * validated (o3d-bjc.2.2), so it IS a status Mintsoft recognises — garbage cannot
 * reach this point. What remains is a *connector semantics* risk: a real status that
 * means "gone" but is absent from MINTSOFT_DISPATCHED_STATUSES would read as pending
 * on every path, delta or not. That is tracked separately (o3d-bjc.7) and needs the
 * live status vocabulary to settle, not a guessed allowlist here.
 */
function dispatchStateEstablished(state: {
  status: string
  dispatched: boolean
  tracking: WmsOrderTracking[]
}): boolean {
  if (state.dispatched) return true
  if (state.status.trim() !== '') return true
  return state.tracking.some((entry) => Boolean(entry.despatchedAt))
}

/**
 * The result of reconciling one order. `unresolved` marks a `pending` that means
 * "we could NOT determine this order's state", as opposed to "we determined it is
 * not despatched yet". Only the latter is safe to advance the delta watermark
 * over — an unresolved order must stay in the next delta window (o3d-bjc.2.1).
 */
/**
 * What the WMS said about an order when its despatched units were stored on a held despatch. `lastUpdated` is the order's own stamp (a non-split order);
 * `parts` is each part as `id@lastUpdated` plus the part count, sorted (a split order). Both are compared for equality, never ordered or parsed.
 */
export type DespatchReadStamp = { lastUpdated?: string | null; parts?: string[] | null }

/** The stamp of a non-split read. */
export function orderReadStamp(status: { lastUpdated?: string | null }): DespatchReadStamp {
  return { lastUpdated: status.lastUpdated ?? null, parts: null }
}

/** The stamp of a split read: every part's id and own stamp. A part with no stamp makes the whole stamp unusable (null parts), so it can never match. */
export function partsReadStamp(parts: ReadonlyArray<{ externalId: string; lastUpdated?: string | null }>): DespatchReadStamp {
  if (parts.some((part) => !part.lastUpdated)) return { lastUpdated: null, parts: null }
  return { lastUpdated: null, parts: parts.map((part) => `${part.externalId}@${part.lastUpdated}`).sort() }
}

/**
 * Do two LastUpdated strings name the same moment? The delta read (Order/List) and the per-order read (Order/{id}) may write the same instant with a different
 * number of fractional-second digits ('...22.7476691' and '...22.748'), so the strings are compared as instants: the same date and time to the second, a
 * fraction that agrees at the COARSER of the two precisions (truncated or rounded), and the same zone treatment (both zoneless, or both with an offset, which is
 * converted to UTC). Unparseable, or a zoneless against a zoned value, never matches (the hold stays, which is the safe direction).
 */
export function sameWmsInstant(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  const parse = (value: string) => {
    const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(value.trim())
    if (!m) return null
    const zone = m[4] ? m[4].toUpperCase() : null
    const base = `${m[1]}T${m[2]}`
    const seconds = zone === null ? Date.parse(`${base}Z`) : Date.parse(`${base}${zone === 'Z' ? 'Z' : zone.includes(':') ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`}`)
    return Number.isNaN(seconds) ? null : { seconds: seconds / 1000, zoned: zone !== null, fraction: m[3] ?? '' }
  }
  const x = parse(a)
  const y = parse(b)
  if (!x || !y || x.zoned !== y.zoned || x.seconds !== y.seconds) return false
  const n = Math.min(x.fraction.length, y.fraction.length)
  // One side has no fraction at all: it is the coarser reading of the same second.
  if (n === 0) return true
  const [short, long] = x.fraction.length <= y.fraction.length ? [x.fraction, y.fraction] : [y.fraction, x.fraction]
  if (long.slice(0, n) === short) return true
  // The shorter value may have been rounded rather than truncated.
  if (Number(long[n] ?? '0') >= 5) {
    const bumped = String(Number(long.slice(0, n)) + 1).padStart(n, '0')
    return bumped.length === n && bumped === short
  }
  return false
}

/** Identical (as instants, see sameWmsInstant), and non-empty on both sides. */
export function despatchStampsMatch(stored: DespatchReadStamp | null | undefined, current: DespatchReadStamp): boolean {
  if (!stored) return false
  if (stored.parts && stored.parts.length > 0) {
    const split = (entry: string): [string, string] => { const at = entry.indexOf('@'); return at < 0 ? [entry, ''] : [entry.slice(0, at), entry.slice(at + 1)] }
    return Boolean(current.parts) && current.parts!.length === stored.parts.length && current.parts!.every((part, index) => {
      const [idA, stampA] = split(part)
      const [idB, stampB] = split(stored.parts![index])
      return idA === idB && sameWmsInstant(stampA, stampB)
    })
  }
  return sameWmsInstant(stored.lastUpdated, current.lastUpdated)
}

export type WmsDispatchOutcome = {
  action: 'dispatched' | 'pending' | 'error'
  reason: string
  unresolved?: boolean
  /**
   * The WMS reads this order as TERMINAL and not despatched (cancelled, deleted, voided, rejected) while IMS still treats it as live. It stays
   * `pending` (nothing is applied and the link is left exactly as it is); the sweep reports it for an operator through
   * `recordWmsTerminalNonDespatch`. The value is the status as the WMS shows it.
   */
  wmsTerminal?: string
  /** A part of a split order is confirmed despatched: any "cancelled in the WMS" exception raised earlier is false and is closed. */
  partDespatched?: boolean
  /**
   * The order can NEVER complete from what the WMS shows (a split part was cancelled and will not despatch). Recorded as a refused or stalled action
   * (lib/domain/refused-actions.ts) so the condition has a name, an age and an alert instead of reading as "N/M parts despatched" for ever.
   */
  /** Hold the delta watermark for this order without calling it unresolved (no drift cohort, no quarantine): its despatch is still to be recorded. */
  holdWatermark?: boolean
  refusal?: Pick<RefusedActionInput, 'action' | 'gate' | 'permanence' | 'severity' | 'intent' | 'detail'>
}

/**
 * Reconcile ONE WMS order's dispatch — the per-order step shared by the poll sweep and a
 * webhook-driven reconcile. Returns the outcome; the caller records counters/logs.
 */
export async function reconcileOneOrder(
  deps: WmsDispatchSweepDeps,
  candidate: WmsDispatchCandidate,
  // When a delta row for this order is preloaded (Order/List hot-path), use it
  // instead of a per-order status fetch. `null`/omitted → fetch as before (the
  // caller passes null to force a fetch for an ambiguous split — see the core).
  preloaded?: WmsOrderStatus | null,
  // A number-only lookup is a candidate-enumeration hint, not a join.
  // Require its authoritative primary row to echo the link's stable ID before
  // applying anything, so a reused/colliding number cannot dispatch this link.
  expectedExternalOrderId?: string,
  // Set by the DELTA pass: the delta asserted this order changed, so any outcome
  // short of "state established" must hold the watermark rather than read as a
  // clean pending (o3d-bjc.2.1, Codex round 7). The throttled reconcile pass
  // leaves it false — it re-polls every tick, so nothing can age out there.
  requireResolution = false,
  // Whether this link's order number is claimed by EXACTLY ONE link on the
  // connector. A merge is only ever proven by number (the survivor names the
  // numbers it absorbed), so repointing on a number several links claim could
  // repoint — and dispatch — the wrong order. `undefined` = the connector cannot
  // count claimants, which preserves the pre-guard behaviour for connectors that
  // never report merges.
  mergeNumberUnique?: boolean,
): Promise<WmsDispatchOutcome> {
  const status = preloaded ?? (await deps.fetchOrderStatus(candidate.externalOrderNumber))
  if (!status) {
    // A lookup that resolves to NOTHING is not "we checked and it is pending" —
    // the delta named this link's order and we could not read it, so the pass must
    // not advance the watermark past that change (o3d-bjc.2.1).
    return {
      action: 'pending',
      reason: 'Order not found in the WMS',
      unresolved: requireResolution || Boolean(expectedExternalOrderId),
    }
  }
  // o3d-rbyg r4: the binding rule lives in `bindWmsStatusToCandidate`, called rather than copied,
  // because the operator's "record the despatch" remedy has to apply exactly this one. UNRESOLVED
  // rather than pending-and-clean: the lookup handed back a record we cannot bind to this link, so
  // its real state is unknown and the watermark must hold.
  const binding = bindWmsStatusToCandidate(
    status,
    { externalOrderNumber: candidate.externalOrderNumber, externalOrderId: expectedExternalOrderId ?? null },
    mergeNumberUnique,
  )
  if (!binding.bound) {
    return { action: 'pending', reason: binding.reason, unresolved: true }
  }

  // Merge: the WMS merged this order into a survivor (combined "a+b" number); our original
  // WMS order is gone. Repoint the link to the survivor, then process under its number.
  if (status.isMerged && status.externalOrderNumber !== candidate.externalOrderNumber) {
    // THE COMBINED NUMBER ONLY NAMES ITS PARTS: it is a candidate filter, not proof that this survivor absorbed OUR order ("A+B+C" lists B
    // too). The link is re-pointed, and the survivor's despatch applied to this order, only when the survivor's lines contain every
    // recorded line id of this order. Otherwise the link is left as it is, unresolved, for a person.
    if (deps.proveMergeLineage) {
      const proof = await deps.proveMergeLineage(candidate.linkId, status.externalOrderId)
      if (!proof.proven) {
        return { action: 'pending', reason: `A merge into WMS order ${status.externalOrderNumber} could not be proven (${proof.reason}); check it in the WMS`, unresolved: true }
      }
    }
    const moved = await deps.repointLink(candidate.linkId, {
      externalOrderId: status.externalOrderId,
      externalOrderNumber: status.externalOrderNumber,
    }, { externalOrderId: candidate.externalOrderId ?? null })
    if (moved === false) {
      // The link changed between the read and the write (a cancel marked it CANCELLED, it was released or re-pointed): it is NOT flipped
      // back, nothing is applied from the survivor this pass, and the next sweep judges the link as it now is.
      return { action: 'pending', reason: 'The link changed while the merge was being followed (it was cancelled, released or re-pointed); nothing was applied this pass', unresolved: true }
    }
    // The link now holds the survivor: the despatch applied below is the survivor's, and its record is stamped with (and only written for) that warehouse order.
    candidate = { ...candidate, externalOrderId: status.externalOrderId }
  }
  const effectiveOrderNumber = status.externalOrderNumber || candidate.externalOrderNumber

  // AN ORDER IMS HAS CANCELLED IS NEVER FULFILLED FROM HERE, and nothing is written for it. This sits ahead of the split branch on
  // purpose: a split order pushes each despatched part to the storefront (a WooCommerce write) before anything else can refuse it.
  // Only READS happen below this line for a cancelled order. A despatch (any part of a split) is an error for a person, which is the
  // ordinary dispatch failure path; an order not yet despatched stays pending.
  if (deps.cancelIntendedForOrder && (!status.isSplit || deps.partsSupported) && await deps.cancelIntendedForOrder(candidate.orderId)) {
    const despatched = status.isSplit
      ? status.dispatched || (await deps.fetchOrderParts(effectiveOrderNumber)).some((part) => part.dispatched)
      : status.dispatched
    if (despatched) return { action: 'error', reason: cancelledOrderDespatchedReason(null) }
    return {
      action: 'pending',
      reason: `Cancelled in IMS; not dispatched (status ${status.status || 'Unknown'})`,
      unresolved: requireResolution && !dispatchStateEstablished(status),
    }
  }

  // A SPLIT order the WMS shows as cancelled / deleted / voided / rejected at ORDER level, with no part despatched, is reported like an ordinary one
  // (the split branch below returns before the ordinary check). A part already despatched keeps the existing per-part handling. A connector that cannot
  // read parts has its top-level status computed for the whole order, so that is read as it stands.
  // An EMPTY part list is read as the order-level status stands (a cancelled order may list no parts). Any part despatched is remembered so the
  // exception raised earlier is closed (below), even while the per-part reconciliation is still pending.
  let partDespatched = Boolean(status.isSplit && status.dispatched)
  if (status.isSplit && !status.dispatched && isWmsTerminalNonDespatchStatus(status)) {
    const parts = deps.partsSupported ? await deps.fetchOrderParts(effectiveOrderNumber) : null
    if (parts !== null && parts.some((part) => part.dispatched)) partDespatched = true
    if (parts === null || !parts.some((part) => part.dispatched)) {
      return {
        action: 'pending',
        reason: `Not dispatched: the WMS shows this split order as ${status.statusLabel || status.status}, which is final, and no part has been despatched — reported for an operator, nothing changed in IMS`,
        unresolved: requireResolution && !dispatchStateEstablished(status),
        wmsTerminal: status.statusLabel || status.status,
      }
    }
  }

  // A split order's primary row can read dispatched while only some parts have shipped (or
  // the reverse), so handle split BEFORE the dispatched gate and reconcile per part.
  if (status.isSplit) {
    if (!deps.partsSupported) {
      // We know it split and we cannot read its parts — the dispatch state is
      // unknown, so a delta-triggered pass must not advance past it.
      return {
        action: 'pending',
        reason: 'Split order — this WMS connector has no per-part reconciliation yet',
        unresolved: requireResolution,
      }
    }
    // A merged survivor's parts mix several original orders → reconcile atomically.
    const partsRead = { anyDespatched: false }
    const split = await reconcileSplitOrder(deps, candidate, effectiveOrderNumber, status.partCount, !status.isMerged, requireResolution, partsRead)
    // An outcome built on an error, or a held apply (e.g. a quantity mismatch), never closes the exception; a stalled cancelled part (some parts despatched) does.
    const failedPath = split.action === 'error' || (split.refusal !== undefined && split.refusal.gate !== 'WMS_SPLIT_PART_CANCELLED')
    return partDespatched || (partsRead.anyDespatched && !failedPath) ? { ...split, partDespatched: true } : split
  }

  if (!status.dispatched) {
    // A BLANK status is "we don't know", not "not shipped" (Codex round 8): the
    // forced per-order lookup on a merge/split supplement uses the lenient path, so
    // an unmapped OrderStatusId arrives here as status '' + dispatched false.
    if (isWmsTerminalNonDespatchStatus(status)) {
      return {
        action: 'pending',
        reason: `Not dispatched: the WMS shows this order as ${status.statusLabel || status.status}, which is final — reported for an operator, nothing changed in IMS`,
        unresolved: requireResolution && !dispatchStateEstablished(status),
        wmsTerminal: status.statusLabel || status.status,
      }
    }
    return {
      action: 'pending',
      reason: `Not dispatched (status ${status.status || 'Unknown'})`,
      unresolved: requireResolution && !dispatchStateEstablished(status),
    }
  }

  // An ordinary (non-split) order completes at ORDER level: judge its despatch time against the storefront cutoff first.
  const orderCutoff = deps.storefrontCutoff?.() ?? null
  let decision = orderLevelDespatchDecision(status.tracking, deps.zonelessDespatchReading, orderCutoff, (deps.clock ?? (() => new Date()))(), await undatedLowerBound(deps, candidate.orderId, status.tracking, orderCutoff))
  if (decision.action === 'verify') decision = await settleOrderLevelVerify(deps, candidate.orderId, status.tracking)
  if (decision.action === 'hold') return { action: 'pending', reason: `Order held: ${decision.reason}`, unresolved: requireResolution }
  const despatchedAt = deps.passDespatchFacts ? bookableDespatchInstant([status.tracking], deps.zonelessDespatchReading) : undefined
  // A merged survivor's lines mix several storefront orders, so its items are never compared with this one order's shipments.
  let despatchedQuantities = deps.passDespatchFacts && status.items && !status.isMerged ? sumDespatchedQuantities([status.items]) : undefined
  // A read WITHOUT comparable item rows (the per-order read does not carry them; an empty list and all-zero quantities count as none) cannot verify anything.
  // An order whose despatch is held on a quantity mismatch is then checked against the quantities last reported (so a corrected order releases itself), or
  // stays held: it is never applied on IMS's own quantities, and its standing row is not closed.
  if (deps.passDespatchFacts && (despatchedQuantities === undefined || despatchedQuantities.length === 0)) {
    const held = await resolveHeldQuantities(deps, candidate.orderId, orderReadStamp(status))
    if (held?.keep) return quantityHoldKept()
    if (held) despatchedQuantities = held.quantities
  }
  const applyOptions = {
    ...(decision.storefrontAlreadyCompleted ? { storefrontAlreadyCompleted: true, ...(decision.fence ? { fence: decision.fence } : {}) } : {}),
    ...(despatchedAt ? { despatchedAt } : {}),
    ...(despatchedQuantities ? { despatchedQuantities } : {}),
    ...(candidate.externalOrderId ? { despatchExternalOrderId: candidate.externalOrderId } : {}),
  }
  const result = await deps.applyDispatch(candidate.orderId, toFulfillmentTracking(status.tracking), Object.keys(applyOptions).length > 0 ? applyOptions : undefined)
  if (!result.success) return applyFailureOutcome(result, 'Dispatch apply failed', orderReadStamp(status))
  return { action: 'dispatched', reason: status.status || 'DESPATCHED' }
}

/**
 * Testable core — operates purely on the injected deps so the reconciliation can be
 * unit-tested with in-memory fakes (no DB / no HTTP).
 */
export type WmsDispatchSweepCoreOptions = {
  batchSize?: number
  /** Injected clock for deterministic cursor tests; defaults to now. */
  now?: Date
  /** Feature flag — when false, always per-order poll (behaves as pre-delta). */
  deltaEnabled?: boolean
  /** Tenant timezone the delta cursor is converted into before formatting. */
  deltaTimeZone?: string
  deltaOverlapSeconds?: number
  deltaLookbackSeconds?: number
  reconcileIntervalSeconds?: number
}

export async function runWmsDispatchSweepCore(
  deps: WmsDispatchSweepDeps,
  options?: WmsDispatchSweepCoreOptions,
): Promise<{
  counters: WmsDispatchCounters
  logs: WmsDispatchLog[]
  deltaError: string | null
  /** Orders served straight from the bulk delta (no per-order fetch). */
  deltaPreloadServed: number
  /** Delta rows the connector had to re-read authoritatively before applying. */
  deltaAuthoritativeRereads: number
  /** Rows the delta returned this run. */
  deltaRowCount: number
  /** Orders whose real dispatch state could not be established this pass. */
  unresolved: number
  /** o3d-bjc.9: links isolated this pass because their record stayed unreadable. */
  unresolvedQuarantined: number
  /** o3d-bjc.9: the unresolved cohort was read as connector drift — nothing isolated. */
  unresolvedSystemic: boolean
  /** Links that reached the failure bound in a pass the systemic-failure breaker read as a connector fault, so were NOT dead-lettered. */
  systemicSuppressed: number
  /** The delta window was clamped and could not cover its held-back backlog. */
  deltaWindowTruncated: boolean
  /** True when the sweep pinned the watermark because it could not prove full coverage. */
  deltaCoverageIncomplete: boolean
  /** o3d-rbyg round 2: candidate lists whose withdrawal screen could not be read (their links were deferred). */
  withdrawalScreenFailures: number
}> {
  // At least 1: a batchSize of 0 would poll nothing yet still look like "covered
  // the whole eligible set", which the truncation recovery below relies on.
  const batchSize = Math.max(1, options?.batchSize ?? DISPATCH_SWEEP_DEFAULT_BATCH_SIZE)
  const now = options?.now ?? new Date()
  const counters: WmsDispatchCounters = { totalChecked: 0, dispatched: 0, pending: 0, errors: 0, withheld: 0, deferred: 0 }
  const logs: WmsDispatchLog[] = []
  // o3d-rbyg: orders this pass must not fulfil because a withdrawal stands against them. Filled by
  // screenWithdrawn() below, once per candidate list, before anything is reconciled.
  const withdrawnOrderIds = new Set<string>()
  // o3d-rbyg round 2: orders whose screen FAILED. Not "clean" and not "withdrawn" — unknown, and an
  // unknown must not be fulfilled irreversibly. Deferred by processOne, retried next tick.
  const unscreenedOrderIds = new Set<string>()
  let screenFailures = 0

  // --- Inbound Order/List delta (o3d-bjc) ---------------------------------
  // Only engages when the connector supplies a bulk delta AND the flag is on.
  // deltaById keys changed orders by their STABLE externalOrderId (order numbers
  // aren't unique); deltaByNumber is a secondary index used only to preserve
  // split coverage and detect a shared number that must not be preloaded.
  // deltaFetched/ranReconcile gate the clean-pass cursor advance; passClean
  // holds it back on any error.
  const deltaActive = Boolean(deps.fetchDelta) && (options?.deltaEnabled ?? true)
  let deltaById: Map<string, WmsOrderStatus> | null = null
  let deltaByNumber: Map<string, WmsOrderStatus[]> | null = null
  // Component numbers folded into a merge survivor this delta (o3d-bjc.2.1) —
  // links still holding one of these can only be found by NUMBER, never by the
  // stable-ID join, so they must also drive the number supplement below.
  const mergedComponentNumbers = new Set<string>()
  let reconcileDue = true
  let deltaFetched = false
  // How many orders the delta HOT PATH actually served (a preloaded row, no per-order
  // fetch). Reported rather than assumed: o3d-9vv shipped a page Limit the API
  // rejected, so every delta 400'd and the sweep fell back to the per-order poll on
  // every tick - correct sync, zero errors, nothing to see. A fail-safe fallback hides
  // the very failure it protects against, so the fast path must say it engaged.
  let deltaPreloadServed = 0
  // Delta rows the connector had to re-read per order before they were safe to apply.
  let deltaAuthoritativeRereads = 0
  // How many rows the delta returned at all — a delta that returns rows yet serves
  // none fetch-free is the shape of a silently dead fast path.
  let deltaRowCount = 0
  let ranReconcile = false
  let passClean = true
  // True when the query window had to be clamped to the lookback floor, so it
  // could not cover everything a held-back watermark owes (see below).
  let deltaWindowTruncated = false
  // Orders the pass could not establish a dispatch state for. Reported so the job
  // goes PARTIAL instead of looking like a clean success.
  let unresolvedCount = 0
  // o3d-bjc.9: the unresolved cohort, decided in BULK after the loop. Collected
  // rather than acted on inline because a record-local defect and connector-wide
  // drift look identical one record at a time — and the two want opposite
  // remedies (isolate this one / isolate nothing).
  const unresolvedLinks: Array<{ candidate: WmsDispatchCandidate; reason: string; count: number }> = []
  // How many links this pass actually decided an outcome for — the denominator
  // for the drift ratio. counters.totalChecked is not it: it also counts links
  // the delta served without any outcome decision.
  let linksDecided = 0
  // The systemic-failure breaker's evidence for this pass (see the verdict below). `dispatchAttempts` is the denominator: links the
  // pass actually asked the warehouse about and got an outcome for. A write the outbound-write hold refused is neither an attempt nor
  // a failure: nothing was asked.
  let dispatchAttempts = 0
  let dispatchFailures = 0
  let dispatchLastError: string | null = null
  const exhaustedDispatch: Array<{ candidate: WmsDispatchCandidate; reason: string; failureCount: number }> = []
  let systemicSuppressed = 0
  let unresolvedQuarantined = 0
  let unresolvedSystemic = false
  const quarantinedNumbers = new Set<string>()
  // True when the reconcile pass drained the WHOLE eligible set this tick (a short
  // batch). Every active link was then authoritatively per-order verified, which is
  // the only sound basis for reseeding a watermark whose window had been truncated.
  let reconcileCoveredAllActive = false
  // The identity of the delta SCOPE this run read its cursors under, handed back at save time so an
  // in-flight old-scope pass cannot re-write cursors a scope change has since discarded
  // (q66in.7.2 r3). Null when the deps expose no scope — no check is then asked for.
  let deltaScopeToken: string | null = null
  // The RESET GENERATION the cursors were read at, handed back at save time (o3d-hl8l r5). Null when
  // the deps expose none — a connector with no delta scope, which asks for no check at all.
  let deltaGeneration: number | null = null
  // Set when the delta fetch fails: the sweep still fails safe to the per-order
  // reconcile, but the failure is surfaced (job PARTIAL + errors) so a broken
  // primary path can't hide behind a SUCCEEDED job.
  let deltaError: string | null = null

  if (deltaActive) {
    const state: { watermark: string | null; lastReconcile: string | null; scope?: string | null; generation?: number | null } =
      deps.getDeltaState
        ? await deps.getDeltaState()
        : { watermark: null, lastReconcile: null }
    // Carried for the whole run and handed back at save time — see `getDeltaState` on the deps.
    deltaScopeToken = state.scope ?? null
    deltaGeneration = state.generation ?? null
    const overlapMs = (options?.deltaOverlapSeconds ?? DISPATCH_DELTA_DEFAULT_OVERLAP_SECONDS) * 1000
    const lookbackMs = (options?.deltaLookbackSeconds ?? DISPATCH_DELTA_DEFAULT_LOOKBACK_SECONDS) * 1000
    const intervalMs = (options?.reconcileIntervalSeconds ?? DISPATCH_DELTA_DEFAULT_RECONCILE_INTERVAL_SECONDS) * 1000

    const watermarkMs = state.watermark ? Date.parse(state.watermark) : NaN
    const baseMs = Number.isFinite(watermarkMs) ? watermarkMs : now.getTime() - lookbackMs
    // Bound the window so a watermark held back by a prior dirty pass can't let
    // the query window grow without limit.
    const wantedSinceMs = baseMs - overlapMs
    const floorMs = now.getTime() - lookbackMs
    const sinceMs = Math.max(wantedSinceMs, floorMs)
    // ...but a CLAMPED window no longer covers everything the held-back watermark
    // owes us: rows that changed between the watermark and the floor are simply
    // not in the response. Advancing on such a pass is how a row held back by a
    // failure (e.g. an unresolvable status) silently ages out after the lookback
    // elapses — the delta comes back empty, looks clean, and the gap is skipped
    // forever. Only a REAL watermark can be truncated; a cold start legitimately
    // begins at the floor.
    deltaWindowTruncated = Number.isFinite(watermarkMs) && wantedSinceMs < floorMs
    if (deltaWindowTruncated) {
      console.warn(
        '[wms-dispatch-sweep] delta watermark is older than the lookback window — ' +
          'the window is clamped and cannot cover the gap; holding the watermark until the backlog clears',
      )
    }
    // No `??` fallback: a missing zone means "no conversion" (formatCursorInTimeZone renders UTC),
    // never another connector's zone. See the note where the default constant used to live.
    const sinceIso = formatCursorInTimeZone(new Date(sinceMs), options?.deltaTimeZone)

    try {
      const rows = await deps.fetchDelta!(sinceIso)
      deltaById = new Map<string, WmsOrderStatus>()
      deltaByNumber = new Map<string, WmsOrderStatus[]>()
      const indexByNumber = (number: string, row: WmsOrderStatus) => {
        const bucket = deltaByNumber!.get(number)
        if (!bucket) deltaByNumber!.set(number, [row])
        else if (!bucket.includes(row)) bucket.push(row)
      }
      for (const row of rows) {
        if (row.externalOrderId) deltaById.set(row.externalOrderId, row)
        if (row.externalOrderNumber) indexByNumber(row.externalOrderNumber, row)
        // o3d-bjc.2.1: a merge survivor's row is keyed by the COMBINED number
        // ("WC-1001+WC-1002") and carries the survivor's stable id, while our
        // links still hold an ORIGINAL component number and the ABSORBED order's
        // id until repointLink runs — so neither index would find them. Index the
        // survivor under every component number too, or the component link is
        // never reconciled and the watermark ages the merge out of the window.
        for (const component of row.mergedOrderNumbers) {
          if (!component || component === row.externalOrderNumber) continue
          indexByNumber(component, row)
          mergedComponentNumbers.add(component)
        }
      }
      deltaFetched = true
      deltaRowCount = rows.length
      const lastReconcileMs = state.lastReconcile ? Date.parse(state.lastReconcile) : NaN
      reconcileDue = !Number.isFinite(lastReconcileMs) || now.getTime() - lastReconcileMs >= intervalMs
    } catch (error) {
      // Fail SAFE: a fetch error must never masquerade as an empty delta that
      // would silently skip every order. Full per-order poll this run — AND
      // surface the failure so the job reports it (finding 3a).
      deltaError = scrubWmsError(error, 'delta fetch error')
      console.error('[wms-dispatch-sweep] Order/List delta fetch failed — full per-order poll this run:', deltaError)
      deltaById = null
      deltaByNumber = null
      mergedComponentNumbers.clear()
      reconcileDue = true
    }
  }

  // Reconcile one candidate + do its failure-tracking bookkeeping. The
  // bookkeeping runs OUTSIDE the reconcile try/catch so a bookkeeping error can
  // never count as another reconcile failure (Codex: recordDispatchError
  // throwing inside the catch would have recursed into itself) nor abort the
  // rest of the pass.
  //
  // Returns whether this pass DECIDED the link. A deferral (see below) returns false, so the caller
  // does not mark it processed: the reconcile pass screens its own list moments later, and a link
  // the delta could not screen must be allowed a second, working screen in the same tick rather than
  // waiting a whole interval on the first bad query.
  const processOne = async (
    candidate: WmsDispatchCandidate,
    preload: WmsOrderStatus | null | undefined,
    expectedExternalOrderId?: string,
    requireResolution = false,
    mergeNumberUnique?: boolean,
  ): Promise<boolean> => {
    counters.totalChecked += 1

    // o3d-rbyg round 2, Codex finding 2: this candidate was never screened, so DEFER it.
    //
    // Round 1 let an unscreened candidate through and merely held the watermark. That is the trade
    // the PUSH screen makes, and it is right there: an unreadable storefront says nothing about the
    // order, and refusing would idle the warehouse on somebody else's outage — while the act it
    // guards (a create) is reversible by the hold and cancel passes.
    //
    // NEITHER HALF OF THAT HOLDS HERE. The screen is a read of our OWN database, so its failure is
    // not an independent outage the fence should absorb — it is the sweep being partly blind (an
    // unmigrated suppression table, a statement timeout on the join) while the rest of the pass
    // works perfectly and ships. And what it guards is not reversible: applyDispatch marks the
    // shipment SHIPPED, consumes FIFO stock and sends the customer a despatch email that cannot be
    // unsent. Deferral costs one sweep interval on an order the WMS has already despatched; the
    // failure it prevents cannot be undone at any price.
    //
    // A defer is NOT a park: nothing durable is written, the link stays a candidate, and the very
    // next tick with a working screen dispatches it. The pass is dirty either way, so the watermark
    // is held and the job reports PARTIAL rather than a silent success.
    if (unscreenedOrderIds.has(candidate.orderId)) {
      counters.deferred += 1
      logs.push({
        orderId: candidate.orderId,
        externalOrderNumber: candidate.externalOrderNumber,
        action: 'deferred',
        reason: 'The withdrawal screen could not be read, so this pass could not prove no withdrawal stands '
          + 'against this order. Dispatch was NOT applied — no shipment, no stock relief and no despatch '
          + 'email — and the link is retried on the next sweep. Nothing durable was written.',
      })
      // Deliberately NOT counted in linksDecided: the pass decided nothing about this link, and
      // that counter is the denominator the unresolved-drift ratio is judged against.
      passClean = false
      return false
    }

    // o3d-rbyg: the fifth fulfilment path, fenced BEFORE the status is even looked at.
    //
    // Ahead of reconcileOneOrder rather than beside applyDispatch, because a split order dispatches
    // through a different function (reconcileSplitOrder → pushPartialShipment) and a fence that
    // guarded only the whole-order call would leave every split order unfenced. Nothing downstream
    // of here may run for a withdrawn order: not the dispatch, not the partial shipments, not the
    // merge repoint.
    if (withdrawnOrderIds.has(candidate.orderId)) {
      const reason = 'A withdrawal request stands against this order, so its WMS dispatch was NOT applied '
        + '— no shipment, no stock relief and no despatch email. Cancel it at the WMS while the withdrawal '
        + 'stands; if the warehouse has ALREADY despatched it, record the despatch from the sync exception '
        + 'inbox (IMS confirms it with the WMS first). Once the withdrawal itself is resolved, replay this link.'
      let parked = false
      try {
        parked = (await deps.parkWithdrawn?.(candidate, reason))?.parked ?? false
      } catch (parkError) {
        console.error('[wms-dispatch-sweep] withdrawal park failed:', parkError)
      }
      // A park that did not commit leaves the link a candidate again next tick, so this pass has
      // NOT decided it — hold the watermark rather than let the change age out of the window.
      if (!parked) passClean = false
      counters.withheld += 1
      linksDecided += 1
      logs.push({
        orderId: candidate.orderId,
        externalOrderNumber: candidate.externalOrderNumber,
        action: 'withheld',
        reason: parked ? reason : `${reason} (the link could not be parked — it will be refused again next sweep)`,
      })
      return true
    }

    let outcome: WmsDispatchOutcome
    let thrownHold = false
    try {
      outcome = await reconcileOneOrder(deps, candidate, preload, expectedExternalOrderId, requireResolution, mergeNumberUnique)
    } catch (error) {
      // A record the WMS gave us that we cannot ACT on (o3d-6j8: dispatched but
      // missing the fulfilment fields) is UNRESOLVED, not a per-link error. It is
      // connector-level drift, not damage to this order — counting it as an error
      // would strike the link and, under systemic drift, dead-letter every active
      // link in turn: excluded from the candidate queries, one admin notification
      // each, and manual replay needed even after the WMS recovers. Unresolved holds
      // the watermark and marks the job PARTIAL while links stay eligible.
      outcome = isWmsUnresolvableRecordError(error)
        ? { action: 'pending', reason: scrubWmsError(error, 'WMS record unusable'), unresolved: true }
        : { action: 'error', reason: scrubWmsError(error, 'WMS dispatch sweep error') }
      // The class is read BEFORE the text is scrubbed: scrubbing redacts and truncates, which would break the hold's own reference.
      thrownHold = isOutboundWriteHeldError(error) && error.nothingSent
    }
    // Any error — or a pending we could not actually RESOLVE — holds the watermark
    // back so a changed row can't age out of the next window before it's applied.
    // `unresolved` deliberately does NOT count as a dead-lettering error: an
    // ambiguous order would otherwise dead-letter itself after five sweeps for a
    // condition the operator has to fix in the WMS, not in IMS. It IS counted for
    // the job outcome (below) so it can never hide behind a SUCCEEDED job.
    if (outcome.action === 'error' || outcome.holdWatermark) passClean = false
    if (outcome.unresolved) unresolvedCount += 1
    counters[outcome.action === 'dispatched' ? 'dispatched' : outcome.action === 'error' ? 'errors' : 'pending'] += 1
    linksDecided += 1

    // 6oyu.2: only CONSECUTIVE errors dead-letter — any RESOLVED non-error outcome
    // resets. An unresolved outcome resets nothing: it is not evidence the link is
    // healthy, and clearing the streak on it would let a link alternate between a
    // real error and an unresolved read and never reach the exception inbox.
    let reason = outcome.reason
    try {
      if (outcome.wmsTerminal !== undefined) await deps.recordWmsTerminalNonDespatch?.(candidate, outcome.wmsTerminal)
      else if (outcome.action === 'dispatched' || outcome.partDespatched) await deps.clearWmsTerminalNonDespatch?.(candidate.orderId)
    } catch (terminalError) {
      console.error('[wms-dispatch-sweep] could not record a WMS-terminal order for an operator:', terminalError)
      // The operator-facing row did not commit, so this pass has not finished deciding the order: hold the watermark
      // (as for a withdrawal park that did not commit) so the change cannot age out before the row is written.
      passClean = false
    }
    // A refused or stalled action is recorded; once the order despatches (or the cause is gone) its record is closed. If the record cannot be written the
    // watermark is held (the change must stay in the next window), as for the terminal row above.
    try {
      if (outcome.refusal) await deps.recordRefusedAction?.(candidate, outcome.refusal)
      else if (outcome.action !== 'error' && !outcome.unresolved) await deps.resolveRefusedActions?.(candidate.orderId, { dispatched: outcome.action === 'dispatched' })
    } catch (refusalError) {
      console.error('[wms-dispatch-sweep] could not record a refused action:', refusalError)
      passClean = false
    }
    try {
      if (outcome.action === 'error') {
        const heldWrite = thrownHold || isOutboundWriteHeldText(outcome.reason)
        if (heldWrite) counters.outboundHeld = (counters.outboundHeld ?? 0) + 1
        else {
          dispatchAttempts += 1
          dispatchFailures += 1
          dispatchLastError = outcome.reason
        }
        const deferDeadLetter = Boolean(deps.systemicBreaker && deps.deadLetterDispatch)
        const { deadLettered, exhausted } = await deps.recordDispatchError(candidate, outcome.reason, deferDeadLetter ? { deferDeadLetter: true } : undefined)
        if (deadLettered) reason = `${outcome.reason} — dead-lettered after ${DISPATCH_MAX_CONSECUTIVE_FAILURES} consecutive failures`
        else if (exhausted) {
          exhaustedDispatch.push({ candidate, reason: outcome.reason, failureCount: exhausted.failureCount })
          reason = `${outcome.reason} — ${DISPATCH_MAX_CONSECUTIVE_FAILURES} consecutive failures; parking decided at the end of the pass`
        }
      } else if (!outcome.unresolved) {
        dispatchAttempts += 1
        await deps.clearDispatchFailures(candidate.linkId)
      }
      // o3d-bjc.9: the unresolved streak is its own, and it advances HERE while
      // the isolate-or-not decision waits for the end of the pass — that is the
      // only point where a record-local defect and connector-wide drift are
      // distinguishable. A resolved read (dispatched or a genuine pending)
      // clears it; an ERROR leaves it alone, because an error says nothing
      // about whether the record is readable.
      if (outcome.unresolved) {
        // NOT counted here. The streak is committed in the bulk decision, AFTER
        // the cohort is classified: a systemic pass is explicitly not evidence
        // that any individual record is broken, so spending its quarantine
        // budget would isolate the stragglers the moment a connector outage
        // partially recovers — records that would have recovered by themselves.
        unresolvedLinks.push({ candidate, reason: outcome.reason, count: 0 })
      } else if (outcome.refusal?.gate === 'WMS_SCOPE_MISMATCH') {
        // A mixed-warehouse order that does not match the part sent: counted, backed off, and escalated ONCE at the cap (see DISPATCH_SCOPE_MISMATCH_MAX_READS).
        // Nothing is counted against the link as an error and the watermark is not held; an earlier unresolved streak is cleared unless the link was just set aside.
        const { count } = (await deps.recordScopeMismatchRead?.(candidate, outcome.reason)) ?? { count: 0 }
        // At the cap the link is (or has just been, by a concurrent sweep that won the compare-and-set) set aside: the unresolved-streak reset below would clear that
        // timestamp and drop it from Sync > Exceptions, so it is never run at the cap, whoever escalated.
        const atCap = count >= DISPATCH_SCOPE_MISMATCH_MAX_READS
        if (atCap) {
          const setAside = Boolean((await deps.escalateScopeMismatch?.(candidate, outcome.reason, count))?.escalated)
          if (setAside) {
            reason = `${outcome.reason} — not matched after ${count} reads; polling stopped and a person has been asked to resolve it (Sync > Exceptions)`
            console.warn(`[wms-dispatch-sweep] scope mismatch on order ${candidate.externalOrderNumber} set aside after ${count} reads`)
          }
        }
        if (!atCap) await deps.clearUnresolvedReads?.(candidate.linkId)
      } else if (outcome.refusal && outcome.refusal.permanence !== 'PERMANENT') {
        // A cancelled part with other parts STILL TO DESPATCH: those parts can still ship, so the link stays an ordinary, fully-polled candidate (nothing
        // is counted, nothing is isolated, an earlier streak is cleared). Isolating it would stop their despatches being recorded.
        await deps.clearUnresolvedReads?.(candidate.linkId)
      } else if (outcome.refusal) {
        // A PERMANENT stall: every part is despatched (and was recorded this pass) or cancelled, so nothing is left to observe. Counted per link, outside the
        // drift cohort, and isolated after N consecutive reads so it stops being polled; the watermark is not held.
        const { count } = (await deps.recordUnresolvedRead?.(candidate, outcome.reason)) ?? { count: 0 }
        if (count >= DISPATCH_MAX_CONSECUTIVE_STALLED_READS) {
          const isolated = await deps.quarantineUnresolved?.(candidate, outcome.reason, count, 'STALLED')
          if (isolated?.quarantined) console.warn(`[wms-dispatch-sweep] stalled order ${candidate.externalOrderNumber} set aside after ${count} consecutive reads`)
        }
      } else if (outcome.action !== 'error') {
        await deps.clearUnresolvedReads?.(candidate.linkId)
      }
      // Any read that is no longer a scope mismatch (and is not an error or an unresolved record, which say nothing about it) ends the mismatch streak.
      if (outcome.action !== 'error' && !outcome.unresolved && outcome.refusal?.gate !== 'WMS_SCOPE_MISMATCH') await deps.clearScopeMismatch?.(candidate.linkId)
    } catch (bookkeepingError) {
      // Best-effort: the streak just doesn't move this run. An unresolved read
      // whose streak could not be recorded must still hold the cursor, so it is
      // registered with a count of 0 (below the cap ⇒ never quarantined here).
      console.error('[wms-dispatch-sweep] failure-tracking bookkeeping failed:', bookkeepingError)
      if (outcome.unresolved && !unresolvedLinks.some((entry) => entry.candidate.linkId === candidate.linkId)) {
        unresolvedLinks.push({ candidate, reason: outcome.reason, count: 0 })
      }
    }

    logs.push({
      orderId: candidate.orderId,
      externalOrderNumber: candidate.externalOrderNumber,
      action: outcome.action,
      reason,
    })
    return true
  }

  // "Is this order number claimed by exactly one link?" — `undefined` when we never
  // counted it, which reconcileOneOrder reads as "no opinion" (pre-guard behaviour)
  // rather than as "not unique". A counted-but-absent number yields 0 (see
  // countLinksByOrderNumber), so undefined unambiguously means "not counted".
  const claimantUniqueness = (
    counts: Map<string, number> | null,
    orderNumber: string,
  ): boolean | undefined => {
    const count = counts?.get(orderNumber)
    return count === undefined ? undefined : count === 1
  }

  /**
   * o3d-rbyg: screen a candidate list against the durable withdrawal evidence, once, in bulk.
   *
   * A FAILURE HERE IS NOT SILENT AND IS NOT WAVED THROUGH (round 2, Codex finding 2). This is a
   * read of our own database, so its failure is the sweep going partly blind rather than an outage
   * somewhere else — and what the screen guards is irreversible. Every order in a list that could
   * not be screened is DEFERRED by processOne: no dispatch, nothing durable written, the pass marked
   * dirty so the watermark is held, and the whole list retried next tick.
   *
   * The failure is remembered PER ORDER rather than for the pass, so the second pass's own screen
   * can clear it: the delta list and the reconcile list are screened separately, and one bad query
   * against a 200-id chunk must not idle a candidate the other pass screened cleanly moments later.
   */
  const screenWithdrawn = async (list: WmsDispatchCandidate[]) => {
    if (!deps.screenWithdrawnOrders || list.length === 0) return
    const orderIds = [...new Set(list.map((entry) => entry.orderId))]
    try {
      const fenced = await deps.screenWithdrawnOrders(orderIds)
      for (const orderId of fenced) withdrawnOrderIds.add(orderId)
      // Screened cleanly: retract any earlier pass's failure for these same orders.
      for (const orderId of orderIds) unscreenedOrderIds.delete(orderId)
    } catch (screenError) {
      passClean = false
      screenFailures += 1
      for (const orderId of orderIds) unscreenedOrderIds.add(orderId)
      console.error(
        `[wms-dispatch-sweep] withdrawal screen failed for ${orderIds.length} candidate(s) — their dispatch `
        + 'is DEFERRED (nothing shipped, nothing parked) and the watermark is held, because this pass '
        + 'cannot prove no withdrawal stands against them:',
        screenError,
      )
    }
  }

  const processedLinkIds = new Set<string>()
  // Whether the delta pass examined EVERY active link the delta touched. Only
  // then is advancing the watermark safe — otherwise a changed order beyond the
  // reconcile batch would be skipped yet aged out of the next window.
  let deltaCoverageComplete = true
  // o3d-bjc.9: WHY coverage was incomplete, attributed to the order number that
  // caused it. A quarantined record must stop pinning the watermark, and the
  // pass-clean flag is only half of that — an unreadable split row also spoils
  // COVERAGE, which is a separate gate. Anything we cannot attribute to a
  // specific order is recorded as UNATTRIBUTABLE and can never be forgiven.
  const UNATTRIBUTABLE = '\u0000unattributable'
  const coverageSpoilers = new Set<string>()
  const holdCoverage = (attribution: string | null | undefined) => {
    deltaCoverageComplete = false
    coverageSpoilers.add(attribution || UNATTRIBUTABLE)
  }

  // --- Delta pass: reconcile every active link whose order changed since the
  // watermark. Coverage MUST span the whole delta, not just the reconcile batch.
  // Enumerate by STABLE externalOrderId so a Mintsoft order-number rename cannot
  // hide a linked order. A split-only number lookup supplements it because the
  // changed part ID may be a sibling of the part ID stored on the local link.
  if (deltaById && deltaByNumber && deltaById.size > 0) {
    const changedIds = [...deltaById.keys()]
    let deltaCandidates: WmsDispatchCandidate[]
    if (deps.listActiveByExternalOrderIds) {
      deltaCandidates = await deps.listActiveByExternalOrderIds(changedIds)
    } else {
      const batch = await deps.listCandidates(batchSize)
      // A full batch means there may be active links we never saw — hold the
      // watermark so an out-of-batch changed order isn't aged out.
      deltaCoverageComplete = batch.length < batchSize
      if (!deltaCoverageComplete) coverageSpoilers.add(UNATTRIBUTABLE)
      deltaCandidates = batch
    }

    // Numbers the stable-ID join cannot be trusted to cover on its own:
    //  - shared/split numbers: the changed sibling part's id may not be the one
    //    stored on the link;
    //  - merged components (o3d-bjc.2.1): the link still holds the ABSORBED
    //    order's id, which the survivor's row no longer carries at all.
    // Links reached via the stable-ID split probe (o3d-bjc.5). Tracked so the
    // processing loop below can tell them apart from a bare number match.
    // linkId -> the CURRENT order number the probe found the group under. A
    // probe-discovered link has no idRow, so without this the reconcile would
    // look the status up by the link's STALE number — which is precisely what
    // the rename broke, so the probe would find the order and the lookup would
    // then fail anyway.
    const probeDiscovered = new Map<string, string>()
    const supplementNumbers = new Set<string>(
      [...deltaByNumber.entries()]
        .filter(([, rows]) => rows.length > 1 || rows.some((row) => row.isSplit || (row.partCount ?? 1) > 1))
        .map(([number]) => number),
    )
    for (const number of mergedComponentNumbers) supplementNumbers.add(number)
    if (supplementNumbers.size > 0) {
      if (deps.listActiveByOrderNumbers) {
        const supplementCandidates = await deps.listActiveByOrderNumbers([...supplementNumbers])
        const seen = new Set(deltaCandidates.map((candidate) => candidate.linkId))
        for (const candidate of supplementCandidates) {
          if (!seen.has(candidate.linkId)) {
            deltaCandidates.push(candidate)
            seen.add(candidate.linkId)
          }
        }
        // A RENAMED split is still invisible here (o3d-bjc.5). The supplement
        // looks up links by the delta row's CURRENT number, but the link stores
        // the number the split had when we created it — so if Mintsoft renamed
        // it and only a SIBLING part changed, neither the stable-ID join (wrong
        // part id) nor this number lookup (wrong number) finds the link, and the
        // order ages out when the watermark advances.
        //
        // Resolve the group's CURRENT part ids from the WMS and enumerate by
        // those. Coverage is then claimed on STABLE-ID evidence, never on a
        // number match — which is the constraint that sank the first attempt at
        // this fix: order numbers are not unique even within our own client, so
        // "some link has this number" proves nothing about THIS group.
        if (deps.partsSupported && deps.fetchOrderParts && deps.listActiveByExternalOrderIds) {
          // A group needs probing only when NOTHING already enumerated a link
          // for it. Note this is a check for "do I need to spend a probe",
          // not a claim that coverage is proven — the design's rule that
          // coverage may only be CLAIMED on stable-ID evidence still holds
          // below, where an incoherent or unprobed group sets
          // deltaCoverageComplete = false.
          //
          // Both forms count, because a split link legitimately stores a
          // DIFFERENT part's id than the one that changed: the link's own
          // number, and any of the group's delta-row ids.
          const enumeratedNumbers = new Set(
            deltaCandidates.map((candidate) => candidate.externalOrderNumber).filter(Boolean),
          )
          const coveredIds = new Set(
            deltaCandidates.map((candidate) => candidate.externalOrderId).filter(Boolean) as string[],
          )
          let probes = 0
          for (const [number, rows] of deltaByNumber.entries()) {
            const splitRow = rows.find((row) => row.isSplit || (row.partCount ?? 1) > 1)
            if (!splitRow) continue
            // Already covered by a stable id we hold: nothing to probe.
            if (enumeratedNumbers.has(number)) continue
            if (rows.some((row) => coveredIds.has(row.externalOrderId))) continue
            if (probes >= SPLIT_PROBE_BUDGET_PER_SWEEP) {
              // Budgeted, and the shortfall is REPORTED rather than silent: the
              // job goes PARTIAL and the watermark holds, so the remaining
              // groups are retried instead of aged out.
              holdCoverage(null)
              console.warn(
                `[wms-dispatch-sweep] split probe budget (${SPLIT_PROBE_BUDGET_PER_SWEEP}) ` +
                  'exhausted; holding the watermark so unprobed split groups are not aged out',
              )
              break
            }
            probes += 1
            let parts: import('@/lib/connectors/wms/types').WmsOrderPart[]
            try {
              parts = await deps.fetchOrderParts(number)
            } catch (error) {
              // Stop on the FIRST failure rather than hammering a degraded
              // dependency for every remaining group.
              holdCoverage(number)
              console.warn(
                `[wms-dispatch-sweep] split probe for ${number} failed (${String(error)}); ` +
                  'stopping further probes this sweep and holding the watermark',
              )
              break
            }
            const partIds = coherentSplitPartIds(parts, splitRow.partCount ?? null)
            if (!partIds) {
              // Ambiguous or contaminated group. Do NOT enumerate against it —
              // hold the watermark and let a later sweep (or an operator) see a
              // coherent group.
              holdCoverage(number)
              console.warn(
                `[wms-dispatch-sweep] split group for ${number} is not coherent ` +
                  '(duplicate parts, or a count that disagrees with the delta row); ' +
                  'refusing to enumerate links against it',
              )
              continue
            }
            const byPartId = await deps.listActiveByExternalOrderIds(partIds)
            for (const candidate of byPartId) {
              // Eligible on STABLE-ID evidence: this link's stored id is one of
              // the ids the WMS itself lists for this coherent split group. The
              // processing loop's own eligibility test is number/id-keyed
              // against the DELTA, which is exactly what a rename defeats — so
              // record the discovery here rather than let it fall through.
              probeDiscovered.set(candidate.linkId, number)
              if (!seen.has(candidate.linkId)) {
                deltaCandidates.push(candidate)
                seen.add(candidate.linkId)
              }
            }
          }
        }
      } else {
        // Stable IDs alone cannot prove split/merge coverage. Keep the watermark
        // until a later run can enumerate that shared-number group — attributed
        // to the numbers we could not enumerate, so an isolated record can later
        // release its own hold (o3d-bjc.9) while a genuine gap keeps it.
        for (const number of supplementNumbers) holdCoverage(number)
      }
    }

    // Order numbers are NOT unique across links (there is no unique constraint on
    // externalOrderNumber). The merge relaxation below repoints a link on
    // number-based evidence alone, so it must never fire when several links share
    // the number — one merged lookup would otherwise repoint and dispatch ALL of
    // them off a survivor that absorbed only one.
    //
    // The count MUST come from the complete link set, not from deltaCandidates:
    // those are filtered to non-dead-lettered, pre-dispatch links, and a shipped or
    // dead-lettered link sharing the number is still a competing claimant to the
    // survivor (Codex round 7). With no way to count, the relaxation is refused.
    let linksPerNumber: Map<string, number> | null = null
    if (mergedComponentNumbers.size > 0 && deps.countLinksByOrderNumber) {
      linksPerNumber = await deps.countLinksByOrderNumber([...mergedComponentNumbers])
    }

    await screenWithdrawn(deltaCandidates)

    for (const candidate of deltaCandidates) {
      // Stable-id join is authoritative. A candidate without one is eligible
      // only through the split-only number lookup and is always force-fetched.
      const idRow = candidate.externalOrderId ? deltaById.get(candidate.externalOrderId) : undefined
      const candidateRows = deltaByNumber.get(candidate.externalOrderNumber)
      const splitByNumber = candidateRows?.some((row) => row.isSplit || (row.partCount ?? 1) > 1)
        || (candidateRows?.length ?? 0) > 1
      // o3d-bjc.2.1: this link's number was folded into a merge survivor in this
      // delta. Its stored id is the absorbed order's, so the stable-ID join can
      // never match — reconcile it by number so the link is repointed.
      const mergedByNumber = candidateRows?.some(
        (row) => row.isMerged && row.mergedOrderNumbers.includes(candidate.externalOrderNumber),
      ) ?? false
      // probeDiscovered: the split probe matched this link's stored id against
      // the WMS's own coherent part set for the changed group. A RENAMED split
      // has neither a matching delta id (the sibling changed) nor a matching
      // number (the link holds the old one), so without this it is skipped here
      // and ages out — which is the whole bug.
      const probedNumber = probeDiscovered.get(candidate.linkId)
      const probed = probedNumber !== undefined
      if (!idRow && !splitByNumber && !mergedByNumber && !probed) continue
      if (!idRow && !candidate.externalOrderId) continue

      // Ambiguous merge: the survivor names this number, but nothing ties it to a
      // specific absorbed stable id. Only proceed when the number provably belongs
      // to exactly ONE link on this connector. Otherwise fail closed — hold the
      // watermark and surface it rather than guess which order was absorbed.
      if (!idRow && mergedByNumber) {
        const claimants = linksPerNumber?.get(candidate.externalOrderNumber) ?? null
        if (claimants === null || claimants > 1) {
          holdCoverage(candidate.externalOrderNumber)
          counters.totalChecked += 1
          counters.pending += 1
          unresolvedCount += 1
          logs.push({
            orderId: candidate.orderId,
            externalOrderNumber: candidate.externalOrderNumber,
            action: 'pending',
            reason: claimants === null
              ? `Merge into a survivor naming ${candidate.externalOrderNumber}, but this connector cannot prove the `
                + 'number is unique — refusing to repoint on number evidence alone'
              : `Ambiguous merge: ${claimants} links share order number ${candidate.externalOrderNumber} `
                + '— refusing to repoint on number evidence alone',
          })
          // Route it through the SAME bookkeeping as any other unresolved read
          // (o3d-bjc.9). Left outside it, this branch pinned the watermark on
          // every pass while never accruing a streak, never reaching the
          // exception inbox and never being replayable — an invisible permanent
          // hold, which is precisely the shape the quarantine exists to end.
          unresolvedLinks.push({
            candidate,
            reason: claimants === null
              ? `Cannot prove order number ${candidate.externalOrderNumber} is unique — merge not repointed`
              : `Ambiguous merge: ${claimants} links share order number ${candidate.externalOrderNumber}`,
            count: 0,
          })
          linksDecided += 1
          processedLinkIds.add(candidate.linkId)
          continue
        }
      }

      const idRows = idRow ? deltaByNumber.get(idRow.externalOrderNumber) : undefined
      const idIsSplit = idRow
        ? idRow.isSplit || (idRow.partCount ?? 1) > 1 || (idRows?.length ?? 0) > 1
        : false
      // A renamed, non-split order is safe to preload by stable ID even though
      // the local number is stale. Splits must be re-read authoritatively so all
      // sibling parts are enumerated; use the delta's current number on an ID
      // match so a renamed split is fetched under its new reference.
      const effectiveCandidate = idRow && idIsSplit && idRow.externalOrderNumber
        ? { ...candidate, externalOrderNumber: idRow.externalOrderNumber }
        // o3d-bjc.5: a probe-discovered link has no idRow, so it would otherwise
        // keep its STALE number here — and the production adapter exact-matches
        // OrderNumber, so a genuine rename would return no status, go
        // unresolved, and pin the watermark. Use the number the probe actually
        // found the group under.
        : probedNumber
          ? { ...candidate, externalOrderNumber: probedNumber }
          : candidate
      const preload = idRow && !idIsSplit ? idRow : null
      // Only a row the connector took STRAIGHT off the bulk feed counts as fetch-free.
      // A row it had to re-read authoritatively (o3d-6j8) cost a per-order request, and
      // counting it here would mask exactly the slow path this metric exists to expose.
      if (preload && !preload.authoritativeReread) deltaPreloadServed += 1
      if (preload?.authoritativeReread) deltaAuthoritativeRereads += 1
      const decidedByDelta = await processOne(
        effectiveCandidate,
        preload,
        idRow ? undefined : candidate.externalOrderId ?? undefined,
        // Delta-triggered: this order is KNOWN to have changed, so an outcome that
        // fails to establish its state must hold the watermark.
        true,
        claimantUniqueness(linksPerNumber, candidate.externalOrderNumber),
      )
      if (decidedByDelta) processedLinkIds.add(candidate.linkId)
    }
  }

  // --- Throttled reconcile pass: per-order poll a batch of active links to catch
  // not-found strikes + merge detection (orders absent from the delta). This is
  // also the SOLE pass when the delta is inactive/failed (deltaById is null).
  //
  // Rotation (o3d-bjc Codex round 2): the batch is ordered least-recently-verified
  // first (dispatchReconcileCheckedAt NULLS FIRST, then pushedAt) so links beyond
  // the first `batchSize` are not starved — a persistent backlog rotates through
  // the whole active set instead of re-polling the same oldest orders forever.
  if (reconcileDue) {
    ranReconcile = true
    // Ask for ONE more than we intend to process and use the extra row purely as a
    // has-more sentinel (Codex round 8): `length < batchSize` can never be true when
    // the eligible count happens to EQUAL batchSize, so a stale watermark could
    // never recover for a set of exactly 50 (or exactly 1 at batchSize 1).
    const fetched = deps.listReconcileCandidates
      ? await deps.listReconcileCandidates(batchSize + 1)
      : await deps.listCandidates(batchSize + 1)
    const candidates = fetched.slice(0, batchSize)
    // No sentinel row ⇒ this batch WAS the whole eligible set, so every active link
    // is verified this tick — the basis for recovering a truncated watermark.
    reconcileCoveredAllActive = fetched.length <= batchSize
    // Codex round 7: the reconcile pass repoints a merge on order-NUMBER evidence
    // with no id check, so a reused-number link the delta pass had refused as an
    // ambiguous merge could simply be accepted here once the delta row aged out.
    // Resolve claimant uniqueness for this batch (one grouped query) and let
    // reconcileOneOrder refuse the repoint on a shared number. Deliberately NOT by
    // passing expectedExternalOrderId: that guard runs before the split branch, and
    // a link storing a non-primary part's id would then be rejected outright.
    const reconcileClaimants = deps.countLinksByOrderNumber
      ? await deps.countLinksByOrderNumber(candidates.map((entry) => entry.externalOrderNumber))
      : null
    await screenWithdrawn(candidates)

    for (const candidate of candidates) {
      if (processedLinkIds.has(candidate.linkId)) continue // already handled from the delta
      const decided = await processOne(
        candidate,
        undefined,
        undefined,
        // When this pass is the recovery mechanism for a truncated window, its
        // verdicts are what CERTIFY the un-queryable gap — so they must be held to
        // the same standard as the delta pass (Codex round 8: otherwise a null or
        // blank lookup read as clean pending and reseeded the watermark anyway).
        deltaWindowTruncated,
        claimantUniqueness(reconcileClaimants, candidate.externalOrderNumber),
      )
      if (decided) processedLinkIds.add(candidate.linkId)
    }
  }

  // Stamp the reconcile-recency cursor for EVERY link we verified this run (delta
  // preload or per-order reconcile). A verified link rotates to the back; links
  // never verified (NULL) always sort first, so the reconcile pass drains the
  // whole active set over successive ticks even when the delta keeps re-covering
  // the oldest orders. Best-effort — a stamp failure just delays rotation.
  if (processedLinkIds.size > 0 && deps.markReconcileChecked) {
    try {
      await deps.markReconcileChecked([...processedLinkIds], now)
    } catch (stampError) {
      console.error('[wms-dispatch-sweep] reconcile-recency stamp failed:', stampError)
    }
  }

  // --- THE SYSTEMIC VERDICT: park the exhausted links, or park nothing (lib/domain/wms/systemic-failure.ts) ---
  //
  // A link that reached DISPATCH_MAX_CONSECUTIVE_FAILURES was not parked where it failed: that decision is made here, once, because
  // this is the only point where one stuck order and a broken connector look different. Most of what the pass tried failing at once
  // is a connector fault: ONE incident, NOTHING parked, every link stays a candidate and recovers by itself. Otherwise (or once the
  // suppression bound is spent) each is parked as before. Either way the pass FAILED, so the job's own error count stands.
  if (deps.systemicBreaker) {
    const verdict = await runSystemicPass(deps.systemicBreaker.store, {
      sweep: 'dispatch',
      connector: deps.systemicBreaker.connectorId,
      outcomes: { attempted: dispatchAttempts, failed: dispatchFailures, exhausted: exhaustedDispatch.length },
      now,
      reason: dispatchLastError,
      onDegraded: (message) => console.error(`[wms-dispatch-sweep] systemic-failure breaker: ${message}`),
    })
    if (verdict.suppress) {
      systemicSuppressed = exhaustedDispatch.length
      passClean = false
      console.warn(
        `[wms-dispatch-sweep] ${dispatchFailures}/${dispatchAttempts} links failed this pass — treated as a connector fault, ` +
          `${exhaustedDispatch.length} exhausted link(s) NOT dead-lettered`,
      )
    } else if (deps.deadLetterDispatch) {
      for (const entry of exhaustedDispatch) {
        try {
          const parked = await deps.deadLetterDispatch(entry.candidate, entry.reason, entry.failureCount)
          // false: the compare-and-set found the link already moved on (a success reset its count, or it was parked by another run).
          if (!parked.deadLettered) console.warn(`[wms-dispatch-sweep] link ${entry.candidate.linkId} was not dead-lettered: it had moved on`)
        } catch (deadLetterError) {
          // The count stays at the bound, so the next failure of this link reaches this decision again.
          console.error('[wms-dispatch-sweep] dead-letter failed:', deadLetterError)
          counters.errors += 1
        }
      }
    }
  }

  // --- Unresolved cohort: isolate the record, or name the drift (o3d-bjc.9) ---
  //
  // Decided ONCE, here, because this is the only point in the pass where the two
  // are distinguishable. Parking is isolation, and isolation only means anything
  // when the thing isolated is the exception:
  //   • a lone unreadable record in a healthy tenant  ⇒ quarantine it, so it
  //     stops pinning the watermark for everyone else;
  //   • most of what the pass touched unreadable at once ⇒ connector-wide drift:
  //     ONE incident, NOTHING quarantined, every link still eligible to recover
  //     automatically when the dependency does.
  if (unresolvedLinks.length > 0) {
    const cohortKey = unresolvedLinks.map((entry) => entry.candidate.linkId).sort().join(',')
    const prior = (await deps.getUnresolvedDriftState?.()) ?? { consecutive: 0, cohortKey: null, stableFor: 0 }
    // Reporting only: how long the SAME set has been stuck. It deliberately
    // does not affect the verdict — see the no-control branch below.
    const cohortUnchanged = prior.cohortKey === cohortKey
    const stableFor = cohortUnchanged ? prior.stableFor + 1 : 1

    // Two questions, and both have to be asked:
    //   1. Is most of what this pass touched unreadable?  (floor + ratio)
    //   2. Is it the SAME set of records every time?      (cohort identity)
    // A real connector fault sweeps in different orders as they change. The
    // same links, pass after pass, are broken records that merely happen to be
    // the only ones changing — and reading that as drift forever is how three
    // bad rows pin a tenant's watermark with no exception ever raised.
    const looksSystemic = isUnresolvedDriftSystemic(unresolvedLinks.length, linksDecided)
    if (!looksSystemic) {
      unresolvedSystemic = false
    } else {
      // Ask a healthy control before believing it. A cohort can look systemic
      // simply because the only orders that changed were the broken ones, and
      // repeated identity cannot settle it either — a genuine fault holds the
      // watermark, so it re-serves the SAME rows and looks frozen too.
      let control: { probed: number; resolved: number; representative: number } | null = null
      try {
        control = (await deps.probeControlLinks?.(
          unresolvedLinks.map((entry) => entry.candidate.linkId),
          DISPATCH_UNRESOLVED_CONTROL_PROBES,
        )) ?? null
      } catch (probeError) {
        // No evidence is not counter-evidence: fall through to the conservative
        // branch below rather than treating a failed probe as a healthy read.
        console.warn('[wms-dispatch-sweep] control probe failed:', probeError)
        control = null
      }
      if (control && control.representative > 0) {
        // Decisive: another order on this connector produced a COMPLETE
        // dispatched record in the same pass, so the connector can still do the
        // thing the cohort failed at. These records are the problem.
        unresolvedSystemic = false
      } else {
        // No REPRESENTATIVE control: either nothing else is active, the
        // connector cannot probe, or the controls we could read were all in a
        // lifecycle state that never exercises the failing invariant (pending
        // orders read fine while every despatch is mangled). Cohort STABILITY
        // proves nothing either — a deterministic
        // schema break produces the same cohort every pass, all the more so
        // because holding the watermark re-serves the same rows. Isolating on
        // that would quarantine the entire tenant for a fault that a single
        // connector fix would otherwise have cleared automatically, and every
        // order would then need a manual replay.
        //
        // So: stay systemic, keep every link eligible, and escalate. The cost
        // is a held watermark and a degraded (per-order) delta — recoverable
        // the moment the connector is fixed. `stableFor` is carried purely so
        // the incident can say how long this has been going on.
        unresolvedSystemic = true
      }
    }

    const committed = (await deps.saveUnresolvedDriftState?.({
      consecutive: unresolvedSystemic ? prior.consecutive + 1 : 0,
      cohortKey,
      stableFor,
      // o3d-bjc.12: the evidence an operator needs to decide. firstSeenAt
      // survives while the cohort does — "unreadable since 09:12" is the whole
      // difference between a blip and something that needs a human.
      firstSeenAt: unresolvedSystemic
        ? (cohortUnchanged ? prior.firstSeenAt ?? now.toISOString() : now.toISOString())
        : null,
      linkIds: unresolvedSystemic ? unresolvedLinks.map((entry) => entry.candidate.linkId) : [],
      lastSeenAt: unresolvedSystemic ? now.toISOString() : null,
      touched: unresolvedSystemic ? linksDecided : 0,
      reason: unresolvedSystemic ? unresolvedLinks[0]?.reason ?? null : null,
    })) ?? true
    if (!committed) {
      // An observability write failing must NEVER reclassify drift into broken
      // records — that would quarantine a whole tenant off a transient upsert
      // error. The pass still holds the watermark and still reports.
      console.error(
        '[wms-dispatch-sweep] could not persist the unresolved-drift state — the verdict stands, ' +
          'but escalation counting and cohort-stability detection are degraded until it writes',
      )
    }

    if (unresolvedSystemic) {
      // Drift holds the cursor: nothing was isolated, so the rows are still owed.
      passClean = false
      const sample = unresolvedLinks[0]?.reason ?? 'unresolved WMS record'
      try {
        await deps.reportUnresolvedDrift?.({
          linkCount: unresolvedLinks.length,
          touched: linksDecided,
          reason: sample,
          consecutivePasses: prior.consecutive + 1,
        })
      } catch (driftError) {
        console.error('[wms-dispatch-sweep] unresolved-drift report failed:', driftError)
      }
      console.warn(
        `[wms-dispatch-sweep] ${unresolvedLinks.length}/${linksDecided} links unresolved this pass — ` +
          `treating as connector drift, quarantining none (${prior.consecutive + 1} consecutive pass(es)): ${sample}`,
      )
    } else {
      for (const entry of unresolvedLinks) {
        // Committed HERE, so a systemic pass never spends a record's budget.
        let count = 0
        try {
          count = ((await deps.recordUnresolvedRead?.(entry.candidate, entry.reason)) ?? { count: 0 }).count
        } catch (streakError) {
          console.error('[wms-dispatch-sweep] unresolved-streak bookkeeping failed:', streakError)
        }
        let quarantined = false
        if (count >= DISPATCH_MAX_CONSECUTIVE_UNRESOLVED) {
          try {
            const result = await deps.quarantineUnresolved?.(entry.candidate, entry.reason, count)
            quarantined = Boolean(result?.quarantined)
          } catch (quarantineError) {
            console.error('[wms-dispatch-sweep] quarantine failed:', quarantineError)
          }
        }
        if (quarantined) {
          unresolvedQuarantined += 1
          quarantinedNumbers.add(entry.candidate.externalOrderNumber)
          // Isolated: it no longer speaks for the pass. Holding the cursor for a
          // link that has just left the candidate set would pin the watermark
          // for a record nothing will look at again until an operator acts.
        } else {
          // Still in play, so the row it could not read is still owed.
          passClean = false
        }
      }
    }
  } else if (deps.saveUnresolvedDriftState) {
    // A pass with nothing unresolved ends any drift: the next occurrence starts
    // its own count, and its own cohort.
    const prior = (await deps.getUnresolvedDriftState?.()) ?? { consecutive: 0, cohortKey: null, stableFor: 0 }
    if (prior.consecutive > 0 || prior.cohortKey !== null) {
      // Cleared, which also RETRACTS the operator-facing incident: the offer to
      // isolate must not outlive the condition it was offered for.
      await deps.saveUnresolvedDriftState({
        consecutive: 0, cohortKey: null, stableFor: 0,
        firstSeenAt: null, linkIds: [], touched: 0, reason: null, lastSeenAt: null,
      })
    }
  }

  // Coverage is the OTHER half of "stops pinning the watermark" (o3d-bjc.9). An
  // unreadable record spoils coverage as well as the clean-pass flag — an
  // incoherent split group, say — so isolating the link while the coverage gate
  // still holds would leave the watermark exactly where it was. Forgive the
  // coverage miss only when EVERY reason for it is a record we just quarantined:
  // one unattributable miss (a spent probe budget, a truncated batch) keeps the
  // hold, because that is a gap in what we LOOKED at, not a record we isolated.
  if (!deltaCoverageComplete && quarantinedNumbers.size > 0 && coverageSpoilers.size > 0) {
    const allForgiven = [...coverageSpoilers].every((number) => quarantinedNumbers.has(number))
    if (allForgiven) {
      deltaCoverageComplete = true
      console.warn(
        `[wms-dispatch-sweep] delta coverage was incomplete solely because of ${quarantinedNumbers.size} ` +
          'quarantined record(s) — releasing the watermark now they are isolated',
      )
    }
  }

  // Advance the delta cursors only after a fully clean, fully covered pass, so a
  // Mintsoft/WC blip (or a batch-truncated delta pass) can't age a changed row
  // out of the next window before it's applied.
  //  - watermark: advance iff we fetched a delta this run (store UTC ISO);
  //  - lastReconcile: stamp iff the per-order reconcile pass ran, so a skipped
  //    reconcile re-runs next tick instead of waiting a full interval.
  // NOTE the asymmetry (Codex round 9): `lastReconcile` is stamped whenever the
  // reconcile pass RAN, independent of passClean. It only tracks the reconcile
  // cadence, and gating it on a clean pass meant one permanently-unresolvable link
  // forced a full recovery reconcile — and its log rows — on every scheduler tick
  // instead of honouring the interval. The clean + fully-covered guard applies to
  // the WATERMARK, which is the thing that can lose data.
  if (deltaActive && deps.saveDeltaState) {
    const toSave: { watermark?: string; lastReconcile?: string; scope?: string | null } = {}
    // Watermark advances only when the delta pass covered EVERY changed link
    // (deltaCoverageComplete) — else a changed order beyond the batch would be
    // aged out. lastReconcile just tracks the per-order reconcile cadence.
    //
    // Truncation recovery (Codex round 7): a clamped window can't cover the gap it
    // owes, so it normally blocks the advance — but blocking forever is its own
    // wedge, because the same stale watermark is re-read every run. The escape is
    // the reconcile pass: when it drained the WHOLE eligible set this tick, every
    // active link was just authoritatively per-order verified, so the gap IS
    // covered (by a different mechanism) and the watermark can be reseeded.
    const truncationRecovered = deltaWindowTruncated && reconcileCoveredAllActive
    if (passClean && deltaFetched && deltaCoverageComplete && (!deltaWindowTruncated || truncationRecovered)) {
      toSave.watermark = now.toISOString()
    }
    if (ranReconcile) toSave.lastReconcile = now.toISOString()
    if (toSave.watermark !== undefined || toSave.lastReconcile !== undefined) {
      // The scope this run READ its cursors under. The implementation writes only if it still
      // holds — an in-flight old-scope pass must not resurrect the cursors a scope change discarded.
      // OMITTED, not nulled, when the deps expose no scope: absent is what "no check asked for"
      // means on an optional field, and it keeps the saved payload byte-identical for a connector
      // that has no scope at all.
      await deps.saveDeltaState({
        ...toSave,
        ...(deltaScopeToken !== null ? { scope: deltaScopeToken } : {}),
        // OMITTED the same way, and for the same reason: a payload that carries no generation is a
        // caller that never read one, which the repository refuses rather than guesses at.
        ...(deltaGeneration !== null ? { generation: deltaGeneration } : {}),
      })
    }
  }

  return {
    counters,
    logs,
    deltaError,
    deltaPreloadServed,
    deltaAuthoritativeRereads,
    deltaRowCount,
    unresolved: unresolvedCount,
    unresolvedQuarantined,
    unresolvedSystemic,
    systemicSuppressed,
    // Surfaced so the wrapper can mark the job PARTIAL: a clamped window means the
    // delta is running degraded and cannot cover its own backlog.
    deltaWindowTruncated,
    // Likewise for coverage: the sweep pinned the watermark because it could not
    // prove it saw every changed order. Safe, but it must not look like success.
    deltaCoverageIncomplete: !deltaCoverageComplete,
    // o3d-rbyg round 2: how many candidate lists could not be screened for withdrawals. Their
    // orders were deferred rather than dispatched, which is safe — and, exactly like the two flags
    // above, must not read as a clean sweep. A screen that fails every tick stops fulfilment
    // silently otherwise.
    withdrawalScreenFailures: screenFailures,
  }
}

export type WmsDispatchSweepResult = {
  jobId: string | null
  status: 'SKIPPED' | 'SUCCEEDED' | 'PARTIAL' | 'FAILED'
  totalChecked: number
  dispatched: number
  pending: number
  errors: number
  skippedReason?: string
  /** PRESENT ONLY WHEN NON-ZERO: errors that are writes the outbound-write hold refused (also counted in `errors`). */
  outboundHeld?: number
  /** PRESENT ONLY WHEN NON-ZERO: links that ran out of retries in a pass read as a connector fault, and so were NOT dead-lettered (the pass also counts them in `errors`). */
  systemicSuppressed?: number
}

/**
 * q66in.7.2 r3 (Codex r2 finding 2) — WRITE THE INBOUND-DELTA CURSORS ONLY IF THE SCOPE IS STILL
 * THE ONE THE RUN READ THEM UNDER.
 *
 * `saveMintsoftOrderDispatchSettings` DELETES both cursors, inside its own transaction, when the
 * inbound-delta scope (ClientId / ChannelId / WarehouseId) moves — they describe orders the new
 * scope cannot see. Round 2 made that decision trustworthy by reading the before-image under a row
 * lock, so the audit can no longer claim a transition that never happened. It did not stop the
 * cursors coming BACK: a sweep that started before the scope change commits is still holding an
 * old-scope watermark, and its unconditional upsert put it straight back. The reset was undone by a
 * writer that had never heard of it, the first query under the new scope resumed from a point
 * belonging to the old one, and outstanding new-scope orders predating that point never entered the
 * delta at all. Nothing about it was visible afterwards — the key is simply present again,
 * indistinguishable from a sweep that ran normally.
 *
 * The guard is a compare-and-swap against the scope the run started under, taken under the SAME row
 * lock the save takes. Reading the scope without the lock would not close the window: Postgres runs
 * READ COMMITTED, so an unlocked SELECT inside this transaction is exactly as stale as one outside
 * it, and the delete could still commit between the read and the upserts. Locking the five dispatch
 * setting rows serialises this against the save outright — whichever transaction takes the lock
 * first runs to completion, and the other sees the result.
 *
 * LOCK ORDER is identical on both sides (the five dispatch keys, then the two cursor keys), so the
 * pair cannot cycle.
 *
 * A refused write is NOT an error. The pass did its work; its cursors are simply no longer
 * meaningful. The next run reads the cleared cursors and restarts from the lookback window, which
 * is exactly what the reset asked for. The refusal is returned (and logged) because a silently
 * dropped advance is otherwise indistinguishable from a pass that never ran.
 *
 * `scope == null` means the caller asked for no check — a connector with no scope, or a test double
 * that supplies no token — and the cursors are written unconditionally, as before.
 */
export type WmsDeltaCursorTx = WmsDeltaScopeLockTx & {
  setting: {
    upsert(args: {
      where: { key: string }
      create: { key: string; value: string }
      update: { value: string }
    }): Promise<unknown>
    findMany(args: {
      where: { key: { in: string[] } }
      select: { key: true; value: true }
    }): Promise<Array<{ key: string; value: string | null }>>
  }
}

/** What the RESET needs on top of the write side: it removes the cursor rows outright. */
export type WmsDeltaResetTx = WmsDeltaCursorTx & {
  setting: { deleteMany(args: { where: { key: { in: string[] } } }): Promise<unknown> }
}

/**
 * The read side needs `findMany` and the write side needs `upsert`; kept as separate structural
 * types so neither's doubles have to grow a delegate that path never calls.
 */
export type WmsDeltaCursorReadTx = WmsDeltaScopeLockTx & {
  setting: {
    findMany(args: {
      where: { key: { in: string[] } }
      select: { key: true; value: true }
    }): Promise<Array<{ key: string; value: string | null }>>
  }
}

/**
 * The two cursor rows, in the order both sides touch them — DERIVED FROM THE CONNECTOR ID.
 *
 * PR #680 (WMS connector removal) round 2 (Codex HIGH 2). These were two fixed strings naming ONE warehouse,
 * and every connector that implements `fetchOrderDelta` was wired to them. A second connector
 * therefore started life holding the first one's watermark, which does not fail — it makes the new
 * connector's first sweep skip its entire backlog and report a clean pass.
 */
export function wmsDeltaCursorRowKeys(keys: WmsDeltaCursorKeys): readonly string[] {
  return [keys.since, keys.reconcile]
}

/**
 * The cursor rows PLUS the generation row, read as one set.
 *
 * The generation is read in the same `findMany` as the cursors, not in a follow-up query, for the
 * same reason r4 moved the scope read inside the lock: evidence assembled across two statements can
 * describe two different moments, and a fence that judges from it is deciding about a state that
 * never existed. One statement, inside the transaction that already holds the dispatch rows
 * `FOR UPDATE`, cannot straddle a reset.
 */
export function wmsDeltaStateRowKeys(keys: WmsDeltaCursorKeys): readonly string[] {
  return [...wmsDeltaCursorRowKeys(keys), keys.generation]
}

/**
 * q66in.7.2 r4 (Codex r3 finding 2) — READ THE CURSORS AND THE SCOPE THEY BELONG TO ATOMICALLY.
 *
 * Round 3's compare-and-swap is only as good as the pairing it compares. The token it checks against
 * is supposed to be "the scope these cursors were read under", and the production wiring did not
 * produce that: it issued a `findMany` for the two cursor rows and THEN a separate, unlocked
 * `getMintsoftSettings()` for the scope. A scope change committing between those two reads hands the
 * run an OLD-scope watermark paired with a NEW-scope token — and the CAS at save time then compares
 * new against new, passes, and writes the old-scope watermark straight back over the reset. The
 * guard was defeated by the very interleaving it was built for, because the evidence it decides from
 * was assembled across the window rather than inside it.
 *
 * Both rows are read in ONE transaction holding the SAME five-row dispatch lock the save takes, so
 * the pair is provably consistent: whichever transaction takes the lock first runs to completion,
 * and the other sees the result. A run that reads before the change gets (old cursors, old token)
 * and is refused at save time; one that reads after gets (cleared cursors, new token) and correctly
 * restarts from the lookback window.
 *
 * LOCK ORDER is the same on every path that touches these rows — the five dispatch keys, then the
 * two cursor keys — so the read, the save and the settings write cannot cycle.
 */
export async function readWmsDeltaCursors(
  tx: WmsDeltaCursorReadTx,
  keys: WmsDeltaCursorKeys,
  lockScope: (tx: WmsDeltaCursorReadTx) => Promise<string>,
): Promise<{ watermark: string | null; lastReconcile: string | null; scope: string; generation: number | null }> {
  const scope = await lockScope(tx)
  const rows = await tx.setting.findMany({
    where: { key: { in: [...wmsDeltaStateRowKeys(keys)] } },
    select: { key: true, value: true },
  })
  const map = new Map(rows.map((row) => [row.key, row.value]))
  const generation = parseWmsDeltaGeneration(map.get(keys.generation) ?? null)

  // o3d-hl8l r6 (Codex r5 finding 3). THE CAS AT SAVE TIME ONLY BINDS WRITERS THAT RUN IT. A
  // mixed-version deployment — a rolling restart, or a rollback — puts an instance from before the
  // fence in front of this same row, and that instance writes a bare timestamp through code paths
  // that never look at the generation at all. So the attribution is read out of the VALUE here:
  // a cursor that cannot be placed in the current reset chain is treated as ABSENT, which restarts
  // the delta from the lookback window instead of resuming from a claim nobody can vouch for.
  const decoded = {
    watermark: decodeWmsDeltaCursor(map.get(keys.since) ?? null, generation),
    lastReconcile: decodeWmsDeltaCursor(map.get(keys.reconcile) ?? null, generation),
  }
  for (const [name, result] of Object.entries(decoded)) {
    // 'absent' is the ordinary cold start and says nothing worth a line in the log.
    if (result.refusal && result.refusal !== 'absent') {
      console.warn(
        `[wms-dispatch-sweep] the inbound delta ${name} cursor cannot be attributed to reset generation `
          + `${generation === null ? 'unreadable' : generation} (${result.refusal}) — ignoring it and `
          + 'restarting from the lookback window rather than resuming from a claim this installation cannot place',
      )
    }
  }

  return {
    watermark: decoded.watermark.value,
    lastReconcile: decoded.lastReconcile.value,
    scope,
    generation,
  }
}

/**
 * o3d-hl8l r5 (Codex r4 finding 2) — THE RESET, AS ONE OPERATION BOTH SIDES SHARE.
 *
 * Clearing the cursors and minting the next generation is a single indivisible fact: cursors gone,
 * and every sweep that read the old ones now unable to write. Splitting them across the settings
 * action (which cleared) and this module (which fenced) is how the two drifted into answering
 * different questions in the first place, so the reset lives here, beside the fence it arms, and
 * `saveMintsoftOrderDispatchSettings` calls it.
 *
 * The caller MUST already hold the connector's delta scope lock — Mintsoft's five dispatch setting
 * rows `FOR UPDATE`, or `defaultWmsDeltaScopeLock` for a connector that declares none. That lock is what
 * makes the read-then-increment below a serialized chain rather than a race between two resets. It is not
 * re-taken here, because taking it twice in one transaction would say the ordering is this
 * function's to establish when it is the caller's.
 */
export async function resetWmsDeltaCursors(
  tx: WmsDeltaResetTx,
  keys: WmsDeltaCursorKeys,
): Promise<{ generation: number }> {
  const rows = await tx.setting.findMany({
    where: { key: { in: [keys.generation] } },
    select: { key: true, value: true },
  })
  const current = parseWmsDeltaGeneration(rows[0]?.value ?? null)
  const generation = nextWmsDeltaGeneration(current)

  await tx.setting.deleteMany({ where: { key: { in: [...wmsDeltaCursorRowKeys(keys)] } } })
  await tx.setting.upsert({
    where: { key: keys.generation },
    create: { key: keys.generation, value: String(generation) },
    update: { value: String(generation) },
  })
  return { generation }
}

export type WmsDeltaCursorWriteResult =
  | { written: true }
  | { written: false; reason: 'cursors_reset' | 'generation_unknown' }

/**
 * o3d-hl8l r5 (Codex r4 finding 2) — REFUSE, RATHER THAN MERGE, AND DECIDE FROM THE GENERATION.
 *
 * REFUSAL RATHER THAN MERGE, deliberately. A watermark is not a set of facts that can be combined:
 * it is one claim — "every changed order up to this instant has been applied" — and a run whose
 * cursors were reset underneath it never established that claim for the new scope. There is nothing
 * to merge with the cleared state, and taking the later of the two values would pick precisely the
 * wrong one, because the RESET is the newer decision and the sweep's watermark is the older one
 * wearing a fresher timestamp. So the advance is dropped whole and the next pass starts from the
 * lookback window, which is what the reset asked for.
 *
 * WHY THE GENERATION AND NOT THE SCOPE TOKEN — see `MINTSOFT_DELTA_GENERATION_KEY`. The token is a
 * function of the current scope, so a scope changed and changed back compares equal and the stale
 * write goes through; the generation is minted once per committed reset under the dispatch row lock,
 * so it never returns to a value a running sweep can be carrying. The comparison is an equality on
 * numbers from one serialized writer chain — a lock ordering, not a clock reading, and no host
 * participates.
 *
 * AN UNATTRIBUTABLE WRITE APPLIES NO CHANGE AT ALL. A caller that supplies a scope but NO generation
 * read its cursors without ever seeing the generation row, so nothing about its write can be placed
 * in the chain. It is refused rather than waved through on the weaker token — guessing here is
 * exactly the ABA hole this replaces. A caller that supplies NEITHER asks for no check; that is an
 * absent question, not an unanswerable one, and the two are kept distinguishable in the payload
 * precisely so they can be treated differently.
 *
 * o3d-hl8l r6 (Codex r5 finding 3) — AND EVERY WRITE IS STAMPED, INCLUDING THE UNCHECKED ONE. The
 * CAS above binds writers that execute it, which a mixed-version instance does not; the durable half
 * of the fence is the generation written INTO the cursor value, which the reader checks (see
 * `decodeMintsoftDeltaCursor`). So the generation is now read under the lock on EVERY path — for the
 * comparison when one was asked for, and for the stamp always. The unchecked path therefore takes
 * the lock too: a stamp read outside it could name a generation the reset had already moved past,
 * which would write a cursor that is a lie rather than a refusal.
 */
export async function saveWmsDeltaCursors(
  tx: WmsDeltaCursorTx,
  keys: WmsDeltaCursorKeys,
  state: { watermark?: string; lastReconcile?: string; scope?: string | null; generation?: number | null },
  lockScope: (tx: WmsDeltaCursorTx) => Promise<string>,
): Promise<WmsDeltaCursorWriteResult> {
  if (state.scope != null && state.generation == null) {
    console.warn(
      '[wms-dispatch-sweep] the inbound delta cursor write carries no reset generation, so it '
        + 'cannot be shown to be current — discarding the cursor advance',
    )
    return { written: false, reason: 'generation_unknown' }
  }

  // The lock is taken for its ORDERING, not for the scope it returns: holding the dispatch rows is
  // what makes the generation read below and the reset that would move it mutually exclusive.
  await lockScope(tx)
  const rows = await tx.setting.findMany({
    where: { key: { in: [keys.generation] } },
    select: { key: true, value: true },
  })
  const current = parseWmsDeltaGeneration(rows[0]?.value ?? null)

  if (state.generation != null) {
    if (current === null || current !== state.generation) {
      console.warn(
        '[wms-dispatch-sweep] the inbound delta cursors were reset during this pass (generation '
          + `${state.generation} → ${current === null ? 'unreadable' : current}) — discarding the `
          + 'cursor advance rather than restoring the cursors the reset cleared',
      )
      return { written: false, reason: 'cursors_reset' }
    }
  } else if (current === null) {
    // No comparison was asked for, but a cursor still has to be STAMPED with a generation the
    // reader can order, and there is no such number here. Writing it unstamped would leave a value
    // the reader must then refuse — a cursor that never advances — so refuse at the write instead,
    // where the reason is visible.
    console.warn(
      '[wms-dispatch-sweep] the reset generation row is unreadable, so a cursor written now could '
        + 'not be attributed by any later reader — discarding the cursor advance',
    )
    return { written: false, reason: 'generation_unknown' }
  }

  const stamp = current ?? 0
  if (state.watermark !== undefined) {
    const value = encodeWmsDeltaCursor(stamp, state.watermark)
    await tx.setting.upsert({
      where: { key: keys.since },
      create: { key: keys.since, value },
      update: { value },
    })
  }
  if (state.lastReconcile !== undefined) {
    const value = encodeWmsDeltaCursor(stamp, state.lastReconcile)
    await tx.setting.upsert({
      where: { key: keys.reconcile },
      create: { key: keys.reconcile, value },
      update: { value },
    })
  }
  return { written: true }
}

/** Prisma + active-connector wiring of the deps. */
export function createPrismaDispatchDeps(connectorId: WmsConnectorId, connector: WmsConnector): WmsDispatchSweepDeps {
  // Per-connector so one WMS drifting cannot suppress (or unsuppress) another's
  // quarantine bound.
  const unresolvedStreakKey = unresolvedDriftStateKey(connectorId)
  // ...and so is the inbound-delta state: this connector's three cursor rows, and either the scope
  // lock its own definition declares or the default lock over those same rows. There is no path by
  // which one connector's delta state can be reached with another connector's id.
  const deltaKeys = wmsDeltaCursorKeys(connectorId)
  const deltaScopeLock = getWmsConnectorHooks(connectorId).deltaScopeLock
    ?? defaultWmsDeltaScopeLock(wmsDeltaStateRowKeys(deltaKeys))
  const deadLetterDispatch: NonNullable<WmsDispatchSweepDeps['deadLetterDispatch']> = async (candidate, reason, failureCount) => {
    // Compare-and-set so a concurrent run (or replay) can't double dead-letter,
    // AND (Codex) so an overlapping sweep's successful reconcile — which resets
    // the count between our increment/read and this write — vetoes the
    // dead-letter: the count must STILL be at the threshold when we commit.
    const updated = await db.wmsOrderPushLink.updateMany({
      where: {
        id: candidate.linkId,
        dispatchDeadLetteredAt: null,
        dispatchFailureCount: { gte: DISPATCH_MAX_CONSECUTIVE_FAILURES },
      },
      data: { dispatchDeadLetteredAt: new Date() },
    })
    if (updated.count === 0) return { deadLettered: false }

    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: candidate.orderId,
      tag: 'sync',
      action: 'wms_dispatch_dead_lettered',
      description: `Dispatch reconciliation dead-lettered after ${DISPATCH_MAX_CONSECUTIVE_FAILURES} consecutive failures (WMS order ${candidate.externalOrderNumber}): ${reason}`,
      metadata: {
        orderId: candidate.orderId,
        externalOrderNumber: candidate.externalOrderNumber,
        connector: connectorId,
        failureCount,
        lastError: reason,
      },
      level: 'WARNING',
      resolveUser: false,
    })

    // Bell the admins individually — a broadcast (userId null) would expose
    // order details to READONLY/SUPPLIER users.
    const admins = await db.user.findMany({
      where: { role: 'ADMIN', active: true },
      select: { id: true },
    })
    await Promise.all(admins.map((admin) => notify({
      userId: admin.id,
      type: 'error',
      title: 'WMS dispatch stuck',
      message: `Order ${candidate.externalOrderNumber} despatched in the WMS but cannot reconcile into IMS (${DISPATCH_MAX_CONSECUTIVE_FAILURES} consecutive failures). It needs attention in the sync exception inbox.`,
      actionUrl: '/sync/exceptions',
    })))

    return { deadLettered: true }
  }
  return {
    zonelessDespatchReading: getWmsConnectorHooks(connectorId).zonelessDespatchReading?.(),
    passDespatchFacts: true,
    systemicBreaker: { store: createDbSystemicFailureStore(connectorId), connectorId },
    storefrontCutoff: () => storefrontCutoffWhileEnforced(),
    async despatchLowerBound(orderId) {
      // NOT pushedAt: every amendment attempt, even a rejected one, moves it. firstClaimedAt is stamped once, when the create is first
      // claimed (before any request can leave), and never rewritten.
      const link = await db.wmsOrderPushLink.findUnique({
        where: { orderId },
        select: { claimHistoryTracked: true, firstClaimedAt: true, order: { select: { createdAt: true } } },
      })
      return despatchLowerBoundOf(link)
    },
    async listCandidates(limit) {
      const rows = await db.wmsOrderPushLink.findMany({
        where: { ...dispatchCandidateWhere(connectorId), AND: [scopeMismatchDueWhere()] },
        select: { id: true, orderId: true, externalOrderNumber: true, externalOrderId: true },
        take: limit,
        orderBy: { pushedAt: 'asc' },
      })
      return rows.flatMap((row) =>
        row.externalOrderNumber
          ? [{ linkId: row.id, orderId: row.orderId, externalOrderNumber: row.externalOrderNumber, externalOrderId: row.externalOrderId }]
          : [],
      )
    },
    // Same eligibility as listCandidates but scoped to STABLE Mintsoft ids and
    // UNBOUNDED — a mutable order-number rename must not hide a changed link.
    // Chunked so a large delta stays within a sane IN() size.
    async listActiveByExternalOrderIds(externalOrderIds) {
      const unique = [...new Set(externalOrderIds.filter((id): id is string => Boolean(id)))]
      if (unique.length === 0) return []
      const CHUNK = 200
      const out: WmsDispatchCandidate[] = []
      for (let i = 0; i < unique.length; i += CHUNK) {
        const rows = await db.wmsOrderPushLink.findMany({
          where: {
            connector: connectorId,
            state: { in: ['SYNCED', 'MERGED'] },
            externalOrderId: { in: unique.slice(i, i + CHUNK) },
            externalOrderNumber: { not: null },
            dispatchDeadLetteredAt: null,
            // o3d-bjc.9: a QUARANTINED link is out of the sweep for the same reason a
            // dead-lettered one is — its record cannot be read, so re-polling it every
            // tick only pins the watermark. It comes back when an operator acts.
            dispatchUnresolvedAt: null,
            despatchSettledAt: null,
            OR: DISPATCH_POLLED_ORDER_WHERE,
            AND: [scopeMismatchDueWhere()],
          },
          select: { id: true, orderId: true, externalOrderNumber: true, externalOrderId: true },
        })
        for (const row of rows) {
          if (row.externalOrderNumber) {
            out.push({ linkId: row.id, orderId: row.orderId, externalOrderNumber: row.externalOrderNumber, externalOrderId: row.externalOrderId })
          }
        }
      }
      return out
    },
    // Split supplement: a changed sibling part can have a different stable ID
    // from the one stored on the link, while all parts share an order number.
    async listActiveByOrderNumbers(orderNumbers) {
      const unique = [...new Set(orderNumbers.filter((n): n is string => Boolean(n)))]
      if (unique.length === 0) return []
      const CHUNK = 200
      const out: WmsDispatchCandidate[] = []
      for (let i = 0; i < unique.length; i += CHUNK) {
        const rows = await db.wmsOrderPushLink.findMany({
          where: {
            connector: connectorId,
            state: { in: ['SYNCED', 'MERGED'] },
            externalOrderNumber: { in: unique.slice(i, i + CHUNK) },
            dispatchDeadLetteredAt: null,
            // o3d-bjc.9: a QUARANTINED link is out of the sweep for the same reason a
            // dead-lettered one is — its record cannot be read, so re-polling it every
            // tick only pins the watermark. It comes back when an operator acts.
            dispatchUnresolvedAt: null,
            despatchSettledAt: null,
            OR: DISPATCH_POLLED_ORDER_WHERE,
            AND: [scopeMismatchDueWhere()],
          },
          select: { id: true, orderId: true, externalOrderNumber: true, externalOrderId: true },
        })
        for (const row of rows) {
          if (row.externalOrderNumber) {
            out.push({ linkId: row.id, orderId: row.orderId, externalOrderNumber: row.externalOrderNumber, externalOrderId: row.externalOrderId })
          }
        }
      }
      return out
    },
    // Complete claimant count for the merge ambiguity guard: EVERY link on this
    // connector that stores the number, with NO state / dead-letter / order-status
    // filter. A shipped or dead-lettered link sharing a reused number is still a
    // candidate for "which order did this survivor absorb?", so the filtered
    // candidate queries above would under-count and let an ambiguous merge through.
    async countLinksByOrderNumber(orderNumbers) {
      const counts = new Map<string, number>()
      const unique = [...new Set(orderNumbers.filter((n): n is string => Boolean(n)))]
      if (unique.length === 0) return counts
      const CHUNK = 200
      for (let i = 0; i < unique.length; i += CHUNK) {
        const chunk = unique.slice(i, i + CHUNK)
        const rows = await db.wmsOrderPushLink.groupBy({
          by: ['externalOrderNumber'],
          where: { connector: connectorId, externalOrderNumber: { in: chunk } },
          _count: { _all: true },
        })
        for (const row of rows) {
          if (row.externalOrderNumber) counts.set(row.externalOrderNumber, row._count._all)
        }
        // A number with no rows at all still needs an explicit 0 rather than a
        // missing key, which the caller would otherwise read as "cannot count".
        for (const number of chunk) if (!counts.has(number)) counts.set(number, 0)
      }
      return counts
    },
    // o3d-bjc reconcile rotation: same eligibility as listCandidates, but ordered
    // least-recently-verified first (dispatchReconcileCheckedAt asc NULLS FIRST,
    // then pushedAt asc) so the capped reconcile pass rotates through the whole
    // active set instead of re-polling the oldest `batchSize` every tick.
    async listReconcileCandidates(limit) {
      const rows = await db.wmsOrderPushLink.findMany({
        where: {
          connector: connectorId,
          state: { in: ['SYNCED', 'MERGED'] },
          externalOrderNumber: { not: null },
          dispatchDeadLetteredAt: null,
          // o3d-bjc.9: a QUARANTINED link is out of the sweep for the same reason a
          // dead-lettered one is — its record cannot be read, so re-polling it every
          // tick only pins the watermark. It comes back when an operator acts.
          dispatchUnresolvedAt: null,
          // The warehouse's part is settled (mixed-warehouse scope): nothing left to observe, so it is not re-read from the warehouse.
          despatchSettledAt: null,
          AND: [scopeMismatchDueWhere()],
          order: { status: { notIn: [...POST_DISPATCH_STATUSES] } },
        },
        select: { id: true, orderId: true, externalOrderNumber: true, externalOrderId: true },
        take: limit,
        orderBy: [{ dispatchReconcileCheckedAt: { sort: 'asc', nulls: 'first' } }, { pushedAt: 'asc' }],
      })
      return rows.flatMap((row) =>
        row.externalOrderNumber
          ? [{ linkId: row.id, orderId: row.orderId, externalOrderNumber: row.externalOrderNumber, externalOrderId: row.externalOrderId }]
          : [],
      )
    },
    async markReconcileChecked(linkIds, checkedAt) {
      if (linkIds.length === 0) return
      await db.wmsOrderPushLink.updateMany({
        where: { id: { in: linkIds } },
        data: { dispatchReconcileCheckedAt: checkedAt },
      })
    },
    fetchOrderStatus(orderNumber) {
      return connector.fetchOrderStatus ? connector.fetchOrderStatus(orderNumber) : Promise.resolve(null)
    },
    // Inbound Order/List delta (o3d-bjc). Only wired when the connector supports
    // a bulk delta; the watermark + last-reconcile cursors live in Setting keys.
    ...(connector.fetchOrderDelta
      ? {
          fetchDelta: (sinceIso: string) => connector.fetchOrderDelta!(sinceIso),
          async getDeltaState() {
            // The cursors AND the scope they belong to, read in one transaction under the SAME lock
            // the save takes (q66in.7.2 r4). Two separate unlocked reads could pair an old-scope
            // watermark with a new-scope token, which is exactly what makes the CAS at save time
            // wave the stale advance through — see readWmsDeltaCursors.
            //
            // PR #680 (WMS connector removal) round 2 (Codex HIGH 2): BOTH the rows and the lock are THIS
            // CONNECTOR'S. They used to be one warehouse's, for every connector that implemented a
            // bulk delta, so switching connectors handed the new one a watermark it never earned
            // and its backlog was skipped in silence.
            return db.$transaction((tx) => readWmsDeltaCursors(tx, deltaKeys, deltaScopeLock))
          },
          async saveDeltaState(state: { watermark?: string; lastReconcile?: string; scope?: string | null; generation?: number | null }) {
            await db.$transaction((tx) => saveWmsDeltaCursors(tx, deltaKeys, state, deltaScopeLock))
          },
        }
      : {}),
    async verifyPreCutoverCompletion(orderId, latestDespatchAt) {
      const { verifyPreCutoverCompletionByFreshRead } = await import('@/lib/connectors/woocommerce/sync/pre-cutover-order-read')
      return verifyPreCutoverCompletionByFreshRead(orderId, latestDespatchAt)
    },
    async applyDispatch(orderId, tracking, options) {
      // q66in.4.6 audit timeline: capture the order status pre-image so the
      // dispatch event carries a real before/after, not just the target state.
      const orderBefore = await db.salesOrder.findUnique({ where: { id: orderId }, select: { status: true, orderNumber: true } }).catch(() => null)
      // NEVER applied to an order IMS has cancelled. Its stock was released and its money settled on the footing that nothing would ship;
      // applying a despatch would re-allocate and ship it on its own. The warehouse despatched it anyway (the cancel arrived too late),
      // which is a stock-and-refund decision for a person: refuse, and the ordinary dispatch failure path puts it in the inbox.
      if (await cancelIntendedForOrder(orderId)) {
        return {
          success: false,
          error: cancelledOrderDespatchedReason(orderBefore?.orderNumber ?? orderId),
          refusal: 'shipment_status_transition_failed',
          permanent: false,
        }
      }
      // Both are OFF by default (system switches): with a switch off the despatch is applied exactly as before it existed.
      const [datedByWarehouse, quantityChecked] = await Promise.all([
        options?.despatchedAt ? isWmsDespatchDateEnabled() : Promise.resolve(false),
        options?.despatchedQuantities ? isWmsDespatchQuantityCheckEnabled() : Promise.resolve(false),
      ])
      const result = await applyExternalFulfillmentUpdate({
        source: connectorId,
        lookup: { orderId },
        targetShipmentStatus: 'SHIPPED',
        tracking,
        ...(options?.storefrontAlreadyCompleted === true ? { storefrontAlreadyCompleted: true, ...(options.fence ? { shipFence: options.fence } : {}) } : {}),
        ...(datedByWarehouse && options?.despatchedAt ? { despatchedAt: options.despatchedAt } : {}),
        ...(quantityChecked && options?.despatchedQuantities ? { despatchedQuantities: options.despatchedQuantities } : {}),
        ...(options?.despatchedQuantities ? { reportedQuantities: options.despatchedQuantities } : {}),
        ...(options?.despatchExternalOrderId ? { despatchExternalOrderId: options.despatchExternalOrderId } : {}),
      })
      if (result.success && !('noop' in result && result.noop)) {
        await recordWmsMutationEvent({
          connector: connectorId, direction: 'INBOUND', action: 'dispatch_applied', outcome: 'SUCCEEDED',
          entityType: 'SALES_ORDER', entityId: orderId,
          summary: `WMS despatch applied to order ${orderBefore?.orderNumber ?? orderId} — shipment marked SHIPPED`,
          before: { orderStatus: orderBefore?.status ?? null },
          after: { shipmentStatus: 'SHIPPED', tracking: tracking.map((entry) => ({ trackingNumber: entry.trackingNumber, shippingService: entry.shippingService ?? null })) },
          triggeredBy: 'dispatch-sweep',
        })
      }
      return result
    },
    partsSupported: Boolean(connector.fetchOrderParts),
    async cancelIntendedForOrder(orderId) {
      return cancelIntendedForOrder(orderId)
    },
    fetchOrderParts(orderNumber) {
      return connector.fetchOrderParts ? connector.fetchOrderParts(orderNumber) : Promise.resolve([])
    },
    fetchPartItems(externalPartId) {
      return connector.fetchOrderPartItems ? connector.fetchOrderPartItems(externalPartId) : Promise.resolve([])
    },
    async pushPartialShipment(orderId, input) {
      const { pushPartialShipmentToShopping } = await import('@/lib/shopping')
      const result = await pushPartialShipmentToShopping(orderId, {
        part: input.part,
        totalParts: input.totalParts,
        trackingNumber: input.trackingNumber,
        items: input.items,
        despatchedAt: input.despatchedAt ?? null,
      })
      return {
        ok: result.success,
        error: result.error,
        ...(result.shadowed === true ? { shadowed: true } : {}),
        ...(result.shadowed === true && result.shadowReason ? { shadowReason: result.shadowReason } : {}),
      }
    },
    async proveMergeLineage(linkId, survivorExternalId) {
      // Only a TRUSTWORTHY record counts: the ids are ignored while marked untrustworthy or under a live amendment lease.
      const mark = await db.wmsOrderPushLink.findUnique({ where: { id: linkId }, select: { lineSnapshotUnsafeAt: true, amendLeaseExpiresAt: true } })
      const trusted = mark !== null && mark.lineSnapshotUnsafeAt === null && !(mark.amendLeaseExpiresAt && mark.amendLeaseExpiresAt > new Date())
      const rows = trusted ? await db.wmsOrderPushItem.findMany({ where: { linkId } }) : []
      return proveMergeLineage(connector, survivorExternalId, rows.map((row) => ({ externalItemId: row.externalItemId, sku: row.sku, quantity: row.quantity })))
    },
    async repointLink(linkId, to, from) {
      // Park as MERGED so the push-sweep's SYNCED-filtered passes skip it (no dual-sync
      // amending the survivor with this order's lines); the dispatch sweep still polls it.
      // The failure streak belonged to the OLD WMS order — the survivor starts clean.
      // COMPARE-AND-SET: only a link that is still live (SYNCED / MERGED, the states the candidate list reads) and, when the candidate
      // carried it, still on the same warehouse order id. A cancel that marked it CANCELLED in between is not flipped back.
      const moved = await db.wmsOrderPushLink.updateMany({
        where: {
          id: linkId,
          state: { in: ['SYNCED', 'MERGED'] },
          ...(from?.externalOrderId ? { externalOrderId: from.externalOrderId } : {}),
          // NOT while the push sweep holds the link's amendment lease: its merged-line removal (the deletes, the close and the note) runs under
          // that lease and must see the link it started with. Skipped this pass; the merge is followed again on a later one.
          OR: [{ amendLeaseExpiresAt: null }, { amendLeaseExpiresAt: { lt: new Date() } }],
        },
        data: {
          externalOrderId: to.externalOrderId,
          externalOrderNumber: to.externalOrderNumber,
          state: 'MERGED',
          // A new merge: its double-postage check is due again (see double-postage.ts).
          doublePostageCheckedAt: null,
          dispatchFailureCount: 0,
          dispatchLastError: null,
          dispatchDeadLetteredAt: null,
          // ...and so does the unresolved streak (o3d-bjc.9): the record that
          // could not be read was the OLD order's. The survivor gets a clean slate.
          dispatchUnresolvedCount: 0,
          dispatchUnresolvedError: null,
          dispatchUnresolvedAt: null,
          dispatchScopeMismatchCount: 0,
          dispatchScopeMismatchNextAt: null,
          // The survivor is a DIFFERENT WMS order — reconcile recency resets too.
          reconcileCheckedAt: null,
          // A hold / cancel notice was a statement about the OLD order (a 404 there is exactly what a merge looks like). Cleared, so the
          // hold and cancel passes judge the survivor afresh and raise the MERGED notice for it.
          holdNoticeAt: null,
          cancelNoticeAt: null,
          holdNoticeCommentAt: null,
          cancelNoticeCommentAt: null,
        },
      })
      // o3d-zvec.14: more than one order of the merge charged postage -> flag it for an IMS operator (best effort, never throws).
      if (moved.count > 0) await flagDoublePostageForMergedLink(linkId)
      return moved.count > 0
    },
    /**
     * o3d-rbyg: the durable withdrawal evidence for a batch of orders, read LOCALLY — the IMS
     * markers, or a standing WooCommerce suppression tombstone.
     *
     * Delegated to the withdrawal module rather than re-queried here (round 2): the exception inbox
     * has to explain the very refusal this screen produces, and two copies of the query are how the
     * fence and its explanation drift apart. Dynamically imported so the connector-agnostic sweep
     * does not statically depend on a storefront connector.
     */
    async screenWithdrawnOrders(orderIds) {
      const { screenLocalWithdrawalEvidence } = await import('@/lib/connectors/woocommerce/sync/withdrawal')
      return screenLocalWithdrawalEvidence(orderIds)
    },
    async parkWithdrawn(candidate, reason) {
      // Compare-and-set on the stamp being absent, exactly as the dead-letter and quarantine paths
      // do: an overlapping sweep must not park the same link twice and raise two alerts.
      const updated = await db.wmsOrderPushLink.updateMany({
        where: { id: candidate.linkId, dispatchDeadLetteredAt: null },
        data: { dispatchDeadLetteredAt: new Date(), dispatchLastError: reason },
      })
      // Already parked by a concurrent run: the link IS out of the sweep, which is what the caller
      // needs to know. Reporting false would make it hold the watermark for a link it can never see
      // again — the same trap quarantineUnresolved documents.
      if (updated.count === 0) {
        const existing = await db.wmsOrderPushLink.findUnique({
          where: { id: candidate.linkId },
          select: { dispatchDeadLetteredAt: true },
        })
        return { parked: Boolean(existing?.dispatchDeadLetteredAt) }
      }

      // COMMITTED above. Everything below is audit and alerting; a failure here must not report the
      // park as having failed.
      try {
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: candidate.orderId,
          tag: 'sync',
          action: 'wms_dispatch_withheld_withdrawn',
          description: `Dispatch reconciliation refused for WMS order ${candidate.externalOrderNumber}: ${reason}`,
          metadata: {
            orderId: candidate.orderId,
            externalOrderNumber: candidate.externalOrderNumber,
            connector: connectorId,
            withdrawalFence: true,
          },
          level: 'WARNING',
          resolveUser: false,
        })
        // Individually, never a broadcast: a null userId would expose order details to
        // READONLY/SUPPLIER users (same reasoning as the dead-letter and quarantine alerts).
        const admins = await db.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } })
        await Promise.all(admins.map((admin) => notify({
          userId: admin.id,
          type: 'error',
          title: 'Dispatch withheld — withdrawal standing',
          message: `Order ${candidate.externalOrderNumber} is withdrawn (or has a withdrawal standing against it) `
            + 'but the WMS reports it active. IMS did NOT mark it shipped or email the customer. '
            + 'Cancel it at the WMS — or, if the goods have already gone, record the despatch from the '
            + 'exception inbox so the stock and the sub-ledger match reality.',
          actionUrl: '/sync/exceptions',
        })))
      } catch (alertError) {
        console.error('[wms-dispatch-sweep] withdrawal park alerting failed:', alertError)
      }
      return { parked: true }
    },
    async recordDispatchError(candidate, reason, options) {
      // A held write (outbound-write hold) is not a reconcile failure: nothing is wrong with the order,
      // this installation has not been granted the storefront. Record the reason, spend no failure, and
      // never dead-letter for it - however long the hold lasts.
      if (isOutboundWriteHeldText(reason)) {
        await db.wmsOrderPushLink.update({
          where: { id: candidate.linkId },
          data: { dispatchLastError: reason },
        })
        return { deadLettered: false }
      }
      const link = await db.wmsOrderPushLink.update({
        where: { id: candidate.linkId },
        data: {
          dispatchFailureCount: { increment: 1 },
          dispatchLastError: reason,
        },
        select: { dispatchFailureCount: true, dispatchDeadLetteredAt: true },
      })

      if (!shouldDeadLetterDispatch(link.dispatchFailureCount, link.dispatchDeadLetteredAt)) {
        return { deadLettered: false }
      }
      // The park waits for the end of the pass (the systemic-failure verdict). The count is already at the bound, so it stays eligible.
      if (options?.deferDeadLetter) return { deadLettered: false, exhausted: { failureCount: link.dispatchFailureCount } }
      return deadLetterDispatch(candidate, reason, link.dispatchFailureCount)
    },
    deadLetterDispatch,
    // --- o3d-bjc.9: unresolved-record streak + quarantine -------------------
    async recordUnresolvedRead(candidate, reason) {
      const link = await db.wmsOrderPushLink.update({
        where: { id: candidate.linkId },
        data: { dispatchUnresolvedCount: { increment: 1 }, dispatchUnresolvedError: reason },
        select: { dispatchUnresolvedCount: true },
      })
      return { count: link.dispatchUnresolvedCount }
    },
    async recordWmsTerminalNonDespatch(candidate, wmsStatus) {
      const order = await db.salesOrder.findUnique({ where: { id: candidate.orderId }, select: { status: true, refundStatus: true, orderNumber: true } })
      // Only an order IMS still means to fulfil: a cancelled / on-hold / fully-refunded one is check C's (its WMS order OUGHT to be cancelled).
      if (!order || ['CANCELLED', 'ON_HOLD', 'SHIPPED', 'COMPLETED', 'DELIVERED'].includes(order.status) || order.refundStatus === 'FULL') return
      const shown = scrubWmsError(wmsStatus, 'unknown')
      const detail = `The warehouse shows this order as "${shown}" and not despatched, but IMS still has it as ${order.status} with its stock reserved, so it will never be fulfilled. `
        + 'IMS has made no cancellation, stock release, refund or credit note, and will not push this order to the warehouse a second time. Check with the warehouse, then cancel or refund the order in IMS, or have it reinstated.'
      const where = { orderId: candidate.orderId, category: WMS_TERMINAL_NON_DESPATCH_CATEGORY, status: 'OPEN' }
      const updated = await db.wmsOrderDiscrepancy.updateMany({ where, data: { detail, externalOrderNumber: candidate.externalOrderNumber, lastSeenAt: new Date() } })
      if (updated.count > 0) return
      try {
        await db.wmsOrderDiscrepancy.create({ data: { connector: connectorId, orderId: candidate.orderId, category: WMS_TERMINAL_NON_DESPATCH_CATEGORY, detail, externalOrderNumber: candidate.externalOrderNumber } })
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return
        throw error
      }
      // First sight only: a known open row must not bell the admins every sweep.
      const admins = await db.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } })
      await Promise.all(admins.map((admin) => notify({
        userId: admin.id,
        type: 'error',
        title: 'Order cancelled in the warehouse',
        message: `Order ${order.orderNumber ?? candidate.orderId} is ${shown} in the WMS but still live in IMS. Review it in the sync exception inbox.`,
        actionUrl: '/sync/exceptions',
      })))
    },
    async recordRefusedAction(candidate, refusal) {
      const order = await db.salesOrder.findUnique({ where: { id: candidate.orderId }, select: { orderNumber: true } })
      const intent = { ...(refusal.intent as Record<string, unknown> | null), orderNumber: order?.orderNumber ?? null } as Prisma.InputJsonValue
      await recordRefusedAction(db, { ...refusal, intent, entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: candidate.orderId })
    },
    async resolveRefusedActions(orderId, outcome) {
      await resolveRefusedActions(db, { entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: orderId, action: 'WMS_SPLIT_ORDER_COMPLETE' }, 'ACTION_SUCCEEDED')
      // o3d-hqvrp.115: a held quantity mismatch closes ONLY once the order despatches (quantities now agree, or the shipments were shipped by hand). Any other
      // outcome leaves it open: closing it on a neutral pass would reopen it as a new episode on the next one and restart its two-hour alert.
      if (outcome?.dispatched === true) {
        await resolveRefusedActions(db, { entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: orderId, action: 'WMS_DESPATCH_QUANTITY' }, 'ACTION_SUCCEEDED')
        // ...and so does a mixed-warehouse scope mismatch: the order matches the part sent again and the despatch has been applied.
        await resolveRefusedActions(db, { entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: orderId, action: 'WMS_DESPATCH_SCOPE' }, 'ACTION_SUCCEEDED')
      }
    },
    async hasOpenQuantityHold(orderId) {
      if (!(await isWmsDespatchQuantityCheckEnabled())) return false
      const open = await db.refusedAction.findFirst({
        where: { entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: orderId, action: 'WMS_DESPATCH_QUANTITY', resolvedAt: null },
        select: { id: true },
      })
      return open !== null
    },
    async standingDespatchedQuantities(orderId) {
      const row = await db.refusedAction.findFirst({
        where: { entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: orderId, action: 'WMS_DESPATCH_QUANTITY', resolvedAt: null },
        select: { intent: true },
      })
      const stored = (row?.intent as { despatched?: unknown } | null)?.despatched
      if (!Array.isArray(stored)) return null
      const rows = stored.flatMap((entry) => {
        const e = entry as { sku?: unknown; qty?: unknown }
        return typeof e.sku === 'string' && typeof e.qty === 'number' && e.qty > 0 ? [{ sku: e.sku, qty: e.qty }] : []
      })
      return rows.length > 0 ? rows : null
    },
    async standingDespatchStamp(orderId) {
      const row = await db.refusedAction.findFirst({
        where: { entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: orderId, action: 'WMS_DESPATCH_QUANTITY', resolvedAt: null },
        select: { intent: true },
      })
      const stamp = (row?.intent as { stamp?: { lastUpdated?: unknown; parts?: unknown } } | null)?.stamp
      if (!stamp || typeof stamp !== 'object') return null
      return {
        lastUpdated: typeof stamp.lastUpdated === 'string' ? stamp.lastUpdated : null,
        parts: Array.isArray(stamp.parts) && stamp.parts.every((part) => typeof part === 'string') ? (stamp.parts as string[]) : null,
      }
    },
    async previewQuantityMismatch(orderId, quantities) {
      if (!(await isWmsDespatchQuantityCheckEnabled())) return null
      const { previewDespatchQuantityMismatch } = await import('@/lib/fulfillment/external-fulfillment')
      return previewDespatchQuantityMismatch(connectorId, orderId, quantities)
    },
    async clearWmsTerminalNonDespatch(orderId) {
      await db.wmsOrderDiscrepancy.updateMany({
        where: { orderId, category: WMS_TERMINAL_NON_DESPATCH_CATEGORY, status: 'OPEN' },
        data: { status: 'RESOLVED', resolvedAt: new Date() },
      })
    },
    async clearUnresolvedReads(linkId) {
      // Only touch rows that actually carry streak state, so the happy path
      // stays write-free (same shape as clearDispatchFailures).
      await db.wmsOrderPushLink.updateMany({
        where: {
          id: linkId,
          OR: [
            { dispatchUnresolvedCount: { gt: 0 } },
            { dispatchUnresolvedError: { not: null } },
            { dispatchUnresolvedAt: { not: null } },
          ],
        },
        data: { dispatchUnresolvedCount: 0, dispatchUnresolvedError: null, dispatchUnresolvedAt: null },
      })
    },
    async recordScopeMismatchRead(candidate) {
      return recordScopeMismatchReadOn(db.wmsOrderPushLink, candidate.linkId)
    },
    async escalateScopeMismatch(candidate, reason, count) {
      // Compare-and-set: only the caller that finds the link still polled and at the cap sets it aside, so the standing exception and the alert are raised exactly once.
      const shown = `The warehouse despatched this mixed-warehouse order but IMS's allocation and shipments still do not match the part it sent (${count} reads over about ${Math.round(Array.from({ length: count - 1 }, (_, i) => scopeMismatchBackoffMs(i + 1)).reduce((a, b) => a + b, 0) / 3_600_000)} hours). Polling has stopped. ${reason}`
      const updated = await db.wmsOrderPushLink.updateMany({
        where: { id: candidate.linkId, dispatchUnresolvedAt: null, dispatchScopeMismatchCount: { gte: DISPATCH_SCOPE_MISMATCH_MAX_READS } },
        data: { dispatchUnresolvedAt: new Date(), dispatchUnresolvedError: shown, dispatchUnresolvedCount: count },
      })
      if (updated.count === 0) return { escalated: false }
      // COMMITTED: the link is out of the candidate set and in the exception inbox. Alerting is best effort and never propagates (as for a quarantine).
      try {
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: candidate.orderId,
          tag: 'sync',
          action: 'wms_dispatch_scope_mismatch_escalated',
          description: `Dispatch polling stopped after ${count} reads of a mixed-warehouse scope mismatch (WMS order ${candidate.externalOrderNumber}): ${reason}`,
          metadata: { orderId: candidate.orderId, externalOrderNumber: candidate.externalOrderNumber, connector: connectorId, scopeMismatchReads: count, lastReason: reason },
          level: 'WARNING',
          resolveUser: false,
        })
        const admins = await db.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } })
        await Promise.all(admins.map((admin) => notify({
          userId: admin.id,
          type: 'error',
          title: 'Mixed-warehouse despatch needs a person',
          message: `Order ${candidate.externalOrderNumber}: the warehouse despatched it but IMS's allocation and shipments still do not match the part sent. Fix the order, then replay it from the sync exception inbox.`,
          actionUrl: '/sync/exceptions',
        })))
      } catch (alertError) {
        console.error('[wms-dispatch-sweep] scope-mismatch escalation alert failed:', alertError)
      }
      return { escalated: true }
    },
    async clearScopeMismatch(linkId) {
      // Only touch rows that carry a streak, so the happy path stays write-free.
      await db.wmsOrderPushLink.updateMany({
        where: { id: linkId, OR: [{ dispatchScopeMismatchCount: { gt: 0 } }, { dispatchScopeMismatchNextAt: { not: null } }] },
        data: { dispatchScopeMismatchCount: 0, dispatchScopeMismatchNextAt: null },
      })
    },
    async quarantineUnresolved(candidate, reason, count, kind) {
      // Compare-and-set, like the dead-letter path: an overlapping sweep whose
      // read RESOLVED clears the streak between our count and this write, and
      // that success must veto the quarantine — the count has to still be at the
      // cap when we commit.
      const updated = await db.wmsOrderPushLink.updateMany({
        where: {
          id: candidate.linkId,
          dispatchUnresolvedAt: null,
          dispatchUnresolvedCount: { gte: DISPATCH_MAX_CONSECUTIVE_UNRESOLVED },
        },
        data: { dispatchUnresolvedAt: new Date(), dispatchUnresolvedError: reason },
      })
      // COMMITTED. Everything below is audit and alerting: if it throws, the row
      // is already out of the candidate set, and reporting {quarantined:false}
      // would make the caller hold the watermark for a link it can never see
      // again — a silently parked order. Failures are logged, never propagated.
      if (updated.count === 0) return { quarantined: false }

      try {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: candidate.orderId,
        tag: 'sync',
        action: 'wms_dispatch_unresolved_quarantined',
        description: kind === 'STALLED' ? `Dispatch reconciliation set aside after ${count} consecutive reads of a stalled order (WMS order ${candidate.externalOrderNumber}): ${reason}` : `Dispatch reconciliation quarantined after ${count} consecutive unresolved reads `
          + `(WMS order ${candidate.externalOrderNumber}): ${reason}`,
        metadata: {
          orderId: candidate.orderId,
          externalOrderNumber: candidate.externalOrderNumber,
          connector: connectorId,
          unresolvedCount: count,
          lastReason: reason,
        },
        level: 'WARNING',
        resolveUser: false,
      })

      // Individually, not a broadcast: a null userId would expose order details
      // to READONLY/SUPPLIER users (same reasoning as the dead-letter alert).
      const admins = await db.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } })
      await Promise.all(admins.map((admin) => notify({
        userId: admin.id,
        type: 'error',
        title: kind === 'STALLED' ? 'WMS order cannot complete' : 'WMS record unreadable',
        message: kind === 'STALLED'
          ? `Order ${candidate.externalOrderNumber} cannot complete in IMS: a part is cancelled in the WMS and will not despatch. IMS has stopped polling it; see Refused or stalled actions in the sync exception inbox.`
          : `Order ${candidate.externalOrderNumber} cannot be read from the WMS (${count} consecutive `
          + 'unresolved reads). It has been quarantined so it stops holding the inbound sync back, and '
          + 'needs attention in the sync exception inbox.',
        actionUrl: '/sync/exceptions',
      })))
      } catch (auditError) {
        console.error(
          `[wms-dispatch-sweep] quarantined ${candidate.externalOrderNumber} but could not record/announce it:`,
          auditError,
        )
      }

      return { quarantined: true }
    },
    async probeControlLinks(excludeLinkIds, limit) {
      // Deliberately the SAME eligibility as the sweep's own candidates: a
      // control drawn from links the sweep would never touch proves nothing
      // about the reads it actually makes.
      const rows = await db.wmsOrderPushLink.findMany({
        where: {
          connector: connectorId,
          state: { in: ['SYNCED', 'MERGED'] },
          externalOrderNumber: { not: null },
          dispatchDeadLetteredAt: null,
          dispatchUnresolvedAt: null,
          despatchSettledAt: null,
          id: { notIn: excludeLinkIds },
          order: { status: { notIn: [...POST_DISPATCH_STATUSES] } },
        },
        select: { externalOrderNumber: true },
        take: Math.max(0, limit),
        orderBy: [{ dispatchReconcileCheckedAt: { sort: 'desc', nulls: 'last' } }, { pushedAt: 'desc' }],
      })
      let probed = 0
      let resolved = 0
      let representative = 0
      for (const row of rows) {
        if (!row.externalOrderNumber) continue
        probed += 1
        try {
          // A READ is all we need: whether the connector can answer at all.
          // Nothing is applied from it, so a control can never write.
          const status = await (connector.fetchOrderStatus
            ? connector.fetchOrderStatus(row.externalOrderNumber)
            : Promise.resolve(null))
          if (!status) continue
          resolved += 1
          // Only a complete DISPATCHED record exercises the invariant the cohort
          // failed. A pending order resolving proves the endpoint is up, not
          // that despatch records are still readable — and a connector that
          // returns a DISPATCHED row has already passed its own completeness
          // guard (an incomplete despatch raises WmsUnresolvableRecordError
          // rather than returning).
          if (!status.dispatched) continue
          // ...and the SAME PATHS, not just the status endpoint. Unresolved
          // outcomes also come from split enumeration and part-item reads, so a
          // connector-wide fetchOrderParts degradation would leave one ordinary
          // non-split order answering perfectly while every split order breaks.
          // Treating that as healthy evidence is how the breaker would come to
          // quarantine the very cohort it exists to protect.
          if (connector.fetchOrderParts) {
            const parts = await connector.fetchOrderParts(row.externalOrderNumber)
            if (connector.fetchOrderPartItems) {
              const probePart = parts.find((entry) => entry.externalId)
              if (probePart?.externalId) await connector.fetchOrderPartItems(probePart.externalId)
            }
          }
          representative += 1
        } catch {
          // Counted as probed-but-unresolved: that is the evidence we wanted.
        }
      }
      return { probed, resolved, representative }
    },
    async getUnresolvedDriftState() {
      const row = await db.setting.findUnique({ where: { key: unresolvedStreakKey }, select: { value: true } })
      const empty = { consecutive: 0, cohortKey: null as string | null, stableFor: 0 }
      if (!row?.value) return empty
      try {
        const parsed = JSON.parse(row.value) as Partial<WmsUnresolvedDriftState>
        return {
          consecutive: Number.isFinite(parsed.consecutive) ? Math.max(0, Number(parsed.consecutive)) : 0,
          cohortKey: typeof parsed.cohortKey === 'string' ? parsed.cohortKey : null,
          stableFor: Number.isFinite(parsed.stableFor) ? Math.max(0, Number(parsed.stableFor)) : 0,
          // o3d-bjc.12: the operator-facing evidence rides in the same row.
          firstSeenAt: typeof parsed.firstSeenAt === 'string' ? parsed.firstSeenAt : null,
          linkIds: Array.isArray(parsed.linkIds)
            ? parsed.linkIds.filter((id): id is string => typeof id === 'string')
            : [],
          touched: Number.isFinite(parsed.touched) ? Math.max(0, Number(parsed.touched)) : 0,
          reason: typeof parsed.reason === 'string' ? parsed.reason : null,
          lastSeenAt: typeof parsed.lastSeenAt === 'string' ? parsed.lastSeenAt : null,
        }
      } catch {
        // Unreadable state is NO state: start over rather than infer a cohort
        // that was never observed.
        return empty
      }
    },
    async saveUnresolvedDriftState(state) {
      // Reports whether it REACHED DISK. The verdict never depends on this — an
      // observability write must not reclassify drift — but escalation counting
      // and cohort-stability detection do.
      try {
        const next = JSON.stringify(state)
        await db.setting.upsert({
          where: { key: unresolvedStreakKey },
          create: { key: unresolvedStreakKey, value: next },
          update: { value: next },
        })
        return true
      } catch (error) {
        console.error('[wms-dispatch-sweep] could not persist the unresolved-drift state:', error)
        return false
      }
    },
    async reportUnresolvedDrift({ linkCount, touched, reason, consecutivePasses }) {
      // ONE incident for the whole cohort, deduplicated per connector per day:
      // the point of the circuit breaker is that drift does not produce N alerts.
      const today = new Date().toISOString().slice(0, 10)
      const dedupeKey = `wms_dispatch_unresolved_drift:${connectorId}:${today}`
      const claimed = await db.setting.createMany({
        data: [{ key: dedupeKey, value: String(linkCount) }],
        skipDuplicates: true,
      })
      if (claimed.count === 0) return

      // The claim is provisional until the alert is actually OUT. Releasing it
      // on failure is what makes the next pass retry: otherwise one transient
      // error silences the primary admin alert for the rest of the UTC day,
      // while inbound sync stays held back the whole time.
      try {
      await logActivity({
        entityType: 'SYSTEM',
        tag: 'sync',
        action: 'wms_dispatch_unresolved_drift',
        description: `${linkCount} of ${touched} WMS links were unresolvable in one dispatch pass `
          + `(${consecutivePasses} consecutive pass(es)) — treated as connector-wide drift, so none were `
          + `quarantined: ${reason}`,
        metadata: { connector: connectorId, linkCount, touched, reason, consecutivePasses },
        level: 'ERROR',
        resolveUser: false,
      })

      const admins = await db.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } })
      await Promise.all(admins.map((admin) => notify({
        userId: admin.id,
        type: 'error',
        title: 'WMS records unreadable across the board',
        message: `${linkCount} of ${touched} orders could not be read from the WMS in one pass`
          + `${consecutivePasses > 1 ? `, for ${consecutivePasses} passes running` : ''}. This looks like a `
          + 'connector-wide change rather than broken orders, so nothing has been quarantined — they will '
          + 'recover automatically once it is fixed. Inbound dispatch sync is held back until it is.',
        actionUrl: '/sync',
      })))
      } catch (publishError) {
        await db.setting.deleteMany({ where: { key: dedupeKey } }).catch(() => {})
        throw publishError
      }
    },
    async clearDispatchFailures(linkId) {
      // Only touch rows with failure state — keeps the happy path write-free.
      // A success also clears dispatchDeadLetteredAt (Codex): an overlapping
      // sweep can dead-letter while THIS run successfully reconciles, and a
      // reconciled order must not linger as a false exception.
      await db.wmsOrderPushLink.updateMany({
        where: {
          id: linkId,
          OR: [
            { dispatchFailureCount: { gt: 0 } },
            { dispatchLastError: { not: null } },
            { dispatchDeadLetteredAt: { not: null } },
          ],
        },
        data: { dispatchFailureCount: 0, dispatchLastError: null, dispatchDeadLetteredAt: null },
      })
    },
  }
}

/**
 * Production entry — resolves the active WMS connector and wraps the core in a WmsSyncJob
 * record (consistent with the other WMS sync jobs).
 *
 * Known limitations (Phase 11 / q66in.4): candidates aren't row-locked (overlapping runs
 * could both process an order, but applyExternalFulfillmentUpdate is idempotent). A
 * despatched order that can't reconcile (no IMS stock) dead-letters after
 * DISPATCH_MAX_CONSECUTIVE_FAILURES consecutive errors (6oyu.2): the link leaves the
 * candidate set, admins are notified, and the order surfaces in /sync/exceptions for
 * replay once the stock position is fixed.
 */
export async function runWmsDispatchSweep(
  triggeredBy: string,
  options?: { batchSize?: number; deps?: WmsDispatchSweepDeps },
): Promise<WmsDispatchSweepResult> {
  const empty = { jobId: null as string | null, totalChecked: 0, dispatched: 0, pending: 0, errors: 0 }

  const state = await getIntegrationPluginState()
  const resolution = resolveEnabledWmsConnector(state)
  if (resolution.kind !== 'one') {
    return { ...empty, status: 'SKIPPED', skippedReason: wmsResolutionSkipReason(resolution) }
  }
  const connectorId = resolution.id
  const connector = getWmsConnector(connectorId)
  if (!connector.fetchOrderStatus) {
    return { ...empty, status: 'SKIPPED', skippedReason: 'Active WMS connector has no order-status support' }
  }

  const deps = options?.deps ?? createPrismaDispatchDeps(connectorId, connector)

  // Resolve the inbound Order/List delta config from THIS CONNECTOR'S OWN settings (o3d-bjc). The
  // flag defaults ON; `<connector>_inbound_delta_enabled === 'false'` turns it off (behaves exactly
  // as pre-delta). The cursor is sent in the connector's tenant timezone.
  //
  // PR #680 (WMS connector removal) round 2 (Codex HIGH 2): both keys used to be Mintsoft's, so a second
  // connector inherited Mintsoft's enable flag and Mintsoft's timezone. The timezone is the quieter
  // of the two — the delta cursor is formatted as a wall-clock string in it, so a wrong zone shifts
  // the window by hours and the orders in the gap are never re-read.
  //
  // round 4 (Codex HIGH 1): namespacing the ROW was only half of it. The row is absent on a fresh
  // install, and the DEFAULT behind it was still Mintsoft's `Europe/London`. The default now comes
  // from the connector itself — `connector.deltaCursorTimeZone`, which `WmsRegistrableConnector`
  // requires of anything implementing `fetchOrderDelta` — so there is no cross-connector fallback
  // left to inherit.
  const deltaSettings = wmsDeltaSettingKeys(connectorId)
  const [deltaEnabledSetting, deltaTimeZoneSetting] = await Promise.all([
    getSettingValue(deltaSettings.enabled),
    getSettingValue(deltaSettings.timeZone),
  ])

  // A precondition the connector states for itself, if it has one. Mintsoft's is its ClientId
  // scope; see lib/connectors/wms/registry.ts. A connector with none runs unconditionally, rather
  // than being measured against a gate written for somebody else's warehouse.
  const precondition = await getWmsConnectorHooks(connectorId).dispatchPrecondition?.()
  if (precondition && !precondition.ok) {
    return { ...empty, status: 'SKIPPED', skippedReason: precondition.reason }
  }

  const coreOptions: WmsDispatchSweepCoreOptions = {
    batchSize: options?.batchSize,
    deltaEnabled: deltaEnabledSetting !== 'false',
    deltaTimeZone: deltaTimeZoneSetting || connector.deltaCursorTimeZone,
  }

  // o3d-bjc.9: one sweep per connector at a time. Each run counts a link's
  // unresolved read once, so overlapping runs would spend the five-pass
  // quarantine budget on ONE transient incident — the cap is meant to mean
  // "five passes apart", not "five callers at once". Skip rather than queue:
  // the holder is doing this work right now.
  const locked = await withDispatchSweepLockOrSkip(connectorId, () =>
    runWmsDispatchSweepLocked(connectorId, connector, deps, coreOptions, triggeredBy))
  if ('lockSkipped' in locked) {
    return { ...empty, status: 'SKIPPED', skippedReason: 'Another dispatch sweep for this connector is already running' }
  }
  return locked
}

async function runWmsDispatchSweepLocked(
  connectorId: WmsConnectorId,
  connector: WmsConnector,
  deps: WmsDispatchSweepDeps,
  coreOptions: WmsDispatchSweepCoreOptions,
  triggeredBy: string,
): Promise<WmsDispatchSweepResult> {
  const empty = { jobId: null as string | null, totalChecked: 0, dispatched: 0, pending: 0, errors: 0 }
  void connector
  const startedAt = new Date()
  const job = await db.wmsSyncJob.create({
    data: { connector: connectorId, type: 'DISPATCH_SYNC', status: 'RUNNING', startedAt, triggeredBy },
    select: { id: true },
  })

  // Hoisted so a failure during persistence still reports the work the core did.
  let counters: WmsDispatchCounters = { totalChecked: 0, dispatched: 0, pending: 0, errors: 0, withheld: 0, deferred: 0 }

  try {
    const core = await runWmsDispatchSweepCore(deps, coreOptions)
    counters = core.counters
    // A merge whose double-postage check failed after the repoint is evaluated again here (bounded, never throws, IMS rows only).
    const doublePostageRetry = await retryDueDoublePostageChecks(connectorId)
    if (doublePostageRetry.failed > 0) console.error(`[wms-dispatch-sweep] ${doublePostageRetry.failed} double-postage check(s) failed again and stay due for the next pass`)
    const {
      logs, deltaError, unresolved, deltaWindowTruncated, deltaCoverageIncomplete,
      deltaPreloadServed, deltaAuthoritativeRereads, deltaRowCount,
      unresolvedQuarantined, unresolvedSystemic, withdrawalScreenFailures, systemicSuppressed,
    } = core

    if (logs.length > 0) {
      // Map the dispatch outcomes onto the shared WmsSyncLogAction enum; the detail lives
      // in `reason`.
      const actionForLog: Record<WmsDispatchLog['action'], 'corrected' | 'noop' | 'error'> = {
        dispatched: 'corrected',
        pending: 'noop',
        error: 'error',
        // o3d-rbyg: a refused fulfilment is an EXCEPTION, not a quiet no-op. It is logged as an
        // error row so the job's own log shows it; the link's dead-letter stamp is what puts it in
        // the exception inbox, and `resolveDispatchJobOutcome` reads counters, not these rows, so
        // this does not silently fail the job.
        withheld: 'error',
        // o3d-rbyg round 2: a DEFERRED link is not an error against the order — nothing is wrong
        // with it and nothing was written. It is a noop row so the job's log still shows the pass
        // saw it and chose not to act; the screen failure itself is the error row raised below.
        deferred: 'noop',
      }
      await db.wmsSyncLog.createMany({
        data: logs.map((log) => ({
          jobId: job.id,
          sku: null,
          productId: null,
          action: actionForLog[log.action],
          reason: log.reason,
          payload: { orderId: log.orderId, externalOrderNumber: log.externalOrderNumber } as Prisma.InputJsonValue,
        })),
      })
    }

    // Finding 3a: a delta-fetch failure degrades the PRIMARY inbound path — the
    // sweep fell back to a per-order reconcile of a bounded (rotating) batch, so
    // newer dispatched orders may lag until the backlog rotates through. Surface
    // it: mark the job PARTIAL, count it as an error, and log a distinct row so a
    // persistent delta outage can't hide behind a SUCCEEDED/zero-error job.
    if (deltaError) {
      await db.wmsSyncLog.create({
        data: {
          jobId: job.id,
          sku: null,
          productId: null,
          action: 'error',
          reason: `Inbound Order/List delta fetch failed — fell back to the per-order reconcile this run: ${deltaError}`,
          payload: { deltaFailure: true, connector: connectorId } as Prisma.InputJsonValue,
        },
      })
    }

    // o3d-rbyg round 2: the same treatment for a screen that could not be read. The deferral is
    // deliberate and safe, but a shop whose withdrawal screen has been failing for a day would
    // otherwise see only SUCCEEDED jobs and a warehouse that had stopped despatching.
    if (withdrawalScreenFailures > 0) {
      await db.wmsSyncLog.create({
        data: {
          jobId: job.id,
          sku: null,
          productId: null,
          action: 'error',
          reason: `The withdrawal screen failed on ${withdrawalScreenFailures} candidate list(s) — `
            + `${counters.deferred} link(s) were DEFERRED rather than dispatched, because this pass could not `
            + 'prove no withdrawal stands against them. Nothing was shipped and nothing was parked; they are '
            + 'retried next sweep.',
          payload: { withdrawalScreenFailure: true, connector: connectorId, deferred: counters.deferred } as Prisma.InputJsonValue,
        },
      })
    }

    // A clamped delta window is a degraded primary path in its own right (the
    // watermark can no longer cover its backlog); log it distinctly so an operator
    // sees WHY the job is PARTIAL, not just that it is.
    if (deltaWindowTruncated) {
      await db.wmsSyncLog.create({
        data: {
          jobId: job.id,
          sku: null,
          productId: null,
          action: 'error',
          reason:
            'Inbound Order/List delta watermark is older than the lookback window — the query window is clamped '
            + 'and cannot cover the gap; the watermark is held until a reconcile pass verifies every active link',
          payload: { deltaWindowTruncated: true, connector: connectorId } as Prisma.InputJsonValue,
        },
      })
    }

    // Say out loud when the fast path is DEAD (o3d-9vv). A fail-safe fallback made a
    // completely dead optimisation indistinguishable from a healthy run, so the
    // condition worth surfacing is "the delta returned rows yet served none of them
    // fetch-free" — that is the exact production symptom.
    //
    // Logged only when it holds, NOT once per run: an unconditional row would add
    // ~263k rows/year at a 2-minute cadence to a table with no retention sweep, and a
    // healthy signal nobody reads is not observability (Codex).
    if (deltaRowCount > 0 && deltaPreloadServed === 0) {
      await db.wmsSyncLog.create({
        data: {
          jobId: job.id,
          sku: null,
          productId: null,
          action: 'error',
          reason: `Inbound Order/List delta returned ${deltaRowCount} rows but served NONE without a `
            + `per-order fetch (${deltaAuthoritativeRereads} needed an authoritative re-read) — the delta `
            + 'optimisation is not engaging; check the page Limit, the status map, and row completeness',
          payload: {
            deltaEngaged: false,
            deltaRowCount,
            deltaPreloadServed,
            deltaAuthoritativeRereads,
            connector: connectorId,
          } as Prisma.InputJsonValue,
        },
      })
    }

    // o3d-bjc.9: both halves of the unresolved decision are recorded, because
    // "nothing was quarantined" means opposite things depending on which fired —
    // no cohort at all, or a cohort large enough to be read as drift.
    if (unresolvedQuarantined > 0 || unresolvedSystemic) {
      await db.wmsSyncLog.create({
        data: {
          jobId: job.id,
          sku: null,
          productId: null,
          action: 'error',
          reason: unresolvedSystemic
            ? `${unresolved} link(s) unresolved at once — read as connector-wide drift, so NONE were `
              + 'quarantined and every link stays eligible to recover automatically'
            : `${unresolvedQuarantined} link(s) quarantined after ${DISPATCH_MAX_CONSECUTIVE_UNRESOLVED} `
              + 'consecutive unresolved reads — they no longer hold the delta watermark and need '
              + 'attention in the sync exception inbox',
          payload: {
            unresolved,
            unresolvedQuarantined,
            unresolvedSystemic,
            connector: connectorId,
          } as Prisma.InputJsonValue,
        },
      })
    }

    // The systemic-failure verdict, in the job's own log so it is queryable: "nothing was parked" must not look like a pass that had
    // nothing to park.
    if (systemicSuppressed > 0) {
      await db.wmsSyncLog.create({
        data: {
          jobId: job.id,
          sku: null,
          productId: null,
          action: 'error',
          reason: `${systemicSuppressed} link(s) ran out of retries in a pass where most links failed at once — read as a connector-wide `
            + 'fault, so NONE were dead-lettered and every link stays eligible to recover automatically',
          payload: { systemicFailure: true, systemicSuppressed, connector: connectorId } as Prisma.InputJsonValue,
        },
      })
    }

    const { status, effectiveErrors } = resolveDispatchJobOutcome(counters.errors, deltaError, {
      unresolved,
      deltaWindowTruncated,
      deltaCoverageIncomplete,
      withdrawalScreenFailures,
    })
    await db.wmsSyncJob.update({
      where: { id: job.id },
      data: {
        status,
        finishedAt: new Date(),
        totalChecked: counters.totalChecked,
        matched: counters.dispatched,
        mismatched: counters.pending,
        corrected: counters.dispatched,
        errors: effectiveErrors,
      },
    })

    if (counters.dispatched > 0 || effectiveErrors > 0 || counters.withheld > 0 || counters.deferred > 0) {
      await logActivity({
        entityType: 'SYSTEM',
        tag: 'sync',
        action: deltaError ? 'wms_dispatch_sync_degraded' : 'wms_dispatch_sync',
        // o3d-rbyg round 2: a pass that deferred links is degraded in the same way a delta failure
        // is — fulfilment did not happen, and the reason was ours.
        level: deltaError || counters.deferred > 0 ? 'WARNING' : undefined,
        description: deltaError
          ? `WMS dispatch sync (${connectorId}) DEGRADED — inbound delta failed, ran per-order reconcile fallback: ${counters.totalChecked} checked, ${counters.dispatched} dispatched, ${counters.errors} order errors. Delta error: ${deltaError}`
          : `WMS dispatch sync (${connectorId}): ${counters.totalChecked} checked, ${counters.dispatched} dispatched, ${counters.errors} errors`
            + (counters.withheld > 0 ? `, ${counters.withheld} withheld (withdrawal standing)` : '')
            + (counters.deferred > 0 ? `, ${counters.deferred} deferred (withdrawal screen unreadable)` : '')
            + '.',
        metadata: { jobId: job.id, connector: connectorId, deltaError: deltaError ?? undefined, ...counters },
        resolveUser: false,
      })
    }

    return { jobId: job.id, status, totalChecked: counters.totalChecked, dispatched: counters.dispatched, pending: counters.pending, errors: effectiveErrors, ...(counters.outboundHeld ? { outboundHeld: counters.outboundHeld } : {}), ...(systemicSuppressed > 0 ? { systemicSuppressed } : {}) }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'WMS dispatch sync failed'
    await db.wmsSyncJob.update({ where: { id: job.id }, data: { status: 'FAILED', finishedAt: new Date() } })
    await logActivity({
      entityType: 'SYSTEM',
      tag: 'sync',
      action: 'wms_dispatch_sync_failed',
      level: 'ERROR',
      description: `WMS dispatch sync (${connectorId}) failed after ${counters.dispatched} dispatched / ${counters.totalChecked} checked: ${message}`,
      metadata: { jobId: job.id, connector: connectorId, ...counters },
      resolveUser: false,
    })
    return { jobId: job.id, status: 'FAILED', totalChecked: counters.totalChecked, dispatched: counters.dispatched, pending: counters.pending, errors: counters.errors + 1, skippedReason: message }
  }
}
