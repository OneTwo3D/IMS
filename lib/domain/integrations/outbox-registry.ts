import { StockSyncReason } from '@/app/generated/prisma/enums'
import { z } from 'zod'

import {
  outboxReplayPolicyGrantsStaleReclaim,
  resolveOutboxReplaySafety,
  type OutboxReplaySafety,
} from '@/lib/domain/integrations/outbox-replay-policy'

const nonEmptyString = z.string().trim().min(1)

/** Where an outbox operation's effect lands; see {@link INTEGRATION_OUTBOX_REGISTRY}. */
export type OutboxDestination = 'woocommerce' | 'mintsoft' | 'xero' | 'internal'

export const WcStockSyncOutboxPayloadSchema = z.object({
  productId: nonEmptyString,
  reason: z.nativeEnum(StockSyncReason),
  force: z.boolean().optional().default(false),
  webhookQty: z.number().finite().nullable().optional().default(null),
})

// o3d-zvec.15: the durable "complete this storefront order" job, enqueued INSIDE the transaction that
// ships the order. Carries only the order id: the job re-reads the order and WooCommerce on EVERY attempt.
export const WcOrderCompletionOutboxPayloadSchema = z.object({
  orderId: nonEmptyString,
})

// o3d-6ldlj: the durable "push CANCELLED / ON_HOLD to this storefront order" jobs, enqueued INSIDE the
// transaction that flips the order. Carries only the order id: every attempt re-reads the IMS order and the
// WooCommerce order, so the payload can never describe a stale intent.
export const WcOrderStatusOutboxPayloadSchema = z.object({
  orderId: nonEmptyString,
})

// The durable "set this product's storefront status" job. Carries only the product id: every attempt re-reads IMS and the storefront, so the
// payload can never describe a stale intent.
export const WcProductStatusOutboxPayloadSchema = z.object({
  productId: nonEmptyString,
})

// The durable "tell the storefront this order has a customer invoice to download" job. Carries the order id and the id of the stored
// document it was queued for (part of the idempotency key); every attempt re-reads IMS for the document that is current NOW.
export const WcInvoiceDocumentOutboxPayloadSchema = z.object({
  orderId: nonEmptyString,
  documentId: nonEmptyString,
})

// The durable "ask the storefront to register this shipped order's tracking with TrackShip again" job. Carries the order id and which look
// it is (part of the idempotency key); every attempt re-reads IMS and the re-fire state, so the payload can never describe a stale intent.
export const WcTrackshipRefireOutboxPayloadSchema = z.object({
  orderId: nonEmptyString,
  attempt: z.number().int().min(1),
})

export const XeroAccountingOutboxPayloadSchema = z.object({
  accountingSyncLogId: nonEmptyString,
})

// o3d-67y: a refund reduces an allocated order's demand, so the refunded units'
// stock reservation must be released by re-running allocation AFTER the refund tx
// commits. That release is best-effort and can be bypassed by a post-commit throw
// or lost to a crash. This backstop row is enqueued INSIDE the refund tx (durable,
// atomic with the refund) and drained idempotently — re-running allocation on an
// already-released order is a harmless no-op. Payload carries only the identifiers
// the drain re-reads under the order lock.
export const SalesRefundReservationReleaseOutboxPayloadSchema = z.object({
  orderId: nonEmptyString,
  refundId: nonEmptyString,
})

// o3d-67y r10: a SEPARATE row (independent idempotency + lifecycle) carries the durable operator WARNING for an
// unmatched external refund quantity line that allocation cannot release. Kept distinct from the release row so
// delivering the WARNING never re-runs the non-idempotent allocation (Codex review r10).
export const SalesRefundUnmatchedWarningOutboxPayloadSchema = z.object({
  orderId: nonEmptyString,
  refundId: nonEmptyString,
  refundOrderRef: z.string().optional().default(''),
})

/**
 * Scaffolded for future outbox-based Mintsoft webhook processing. Current
 * Mintsoft webhook processing routes through the WMS booked-in job
 * directly without enqueueing to IntegrationOutbox.
 *
 * The future processor should read the full event row from
 * wms_inbound_receipt_events keyed by eventId, so this payload deliberately
 * carries no webhook body, ASN id, retry state, or processing metadata.
 */
export const MintsoftBookedInOutboxPayloadSchema = z.object({
  eventId: nonEmptyString,
})

// The durable "set or remove the discontinued mark of this product in the warehouse system" job. Only the product id: every attempt reads what
// IMS wants, the warehouse's product and its stock afresh (lib/connectors/mintsoft/sync/product-discontinue-jobs.ts).
export const MintsoftProductDiscontinueOutboxPayloadSchema = z.object({
  productId: nonEmptyString,
})

// audit-grob: landed-cost adjustment journals are enqueued into the outbox IN the
// recalc transaction (durable), then drained idempotently. Payload is the subset
// of LandedCostRecalcResult the journal builder consumes.
const LandedCostAdjustmentEntrySchema = z.object({
  primaryPoId: nonEmptyString,
  primaryPoRef: z.string(),
  freightPoId: z.string().nullable().optional().default(null),
  eventKey: z.string(),
  totalDelta: z.number().finite(),
})
/**
 * o3d-j625 r10 (Codex round 9, HIGH) — A REFUSAL THAT COULD NOT TAKE THE POSTING KEY, PERSISTED IN THE
 * CALLER'S OWN TRANSACTION SO THE CALLER MAY STILL COMMIT.
 *
 * An in-transaction refusal must never WAIT for the posting key's lock (that transaction may already hold
 * stock-level or sales-order locks, so waiting is where a deadlock comes from — see
 * lib/domain/accounting/posting-suppression.ts). Until r10 it therefore recorded NOTHING when the key was
 * busy, and the caller committed anyway: if the competing transaction then rolled back, an OWED posting
 * was absent from the exception inbox with only an activity-log WARNING behind it.
 *
 * So the refusal is written HERE instead — one INSERT, in the caller's transaction, into a table no
 * competing transaction is touching, so it commits atomically with the business writes and blocks on
 * nothing. `reconcileProvisionalPostingRefusals` replays it from the pool, where waiting for the key IS
 * allowed, and the replay asks exactly the questions the in-transaction call was not able to.
 *
 * The payload is the deferred CALL: the posting key, the record, when the refusal was DECIDED (never when
 * it is replayed — the staleness checks are all relative to that moment) and the merge shape.
 */
export const AccountingPostingRefusalProvisionalPayloadSchema = z.object({
  key: z.object({
    type: nonEmptyString,
    referenceType: nonEmptyString,
    referenceId: nonEmptyString,
    // `''` is the ordinary value: "the document IS the obligation" (lib/accounting/posting-key.ts).
    scope: z.string(),
  }),
  record: z.object({
    kind: z.string().nullable(),
    chartConnector: z.string().nullable(),
    activeConnector: z.string().nullable(),
    reason: nonEmptyString,
    committed: z.string(),
    remedy: z.string(),
    detail: z.unknown().optional(),
  }),
  /** ISO-8601. Required, not defaulted: a claim with no decision moment cannot be aged or compared. */
  decidedAt: z.string().min(1),
  mergeOnly: z.boolean(),
  /**
   * o3d-j625 r11 (Codex round 10, HIGH 1) — THE POSTINGS ALREADY QUEUED WHEN THE REFUSAL WAS SHUT OUT OF
   * ITS KEY: the accounting-sync-log row ids, and whether that list is the whole set.
   *
   * OPTIONAL AND NULLABLE, and the three states are three different facts, which is why neither a default
   * nor a required field would do. `undefined` = a claim written before this field existed. `null` = the
   * deferring call was shut out and could not make the observation. An object = the baseline. Only the
   * third licenses the replay to conclude that the transaction which held the key queued this posting; on
   * the other two nothing discharges the refusal and the debt is kept (o3d-j625 r12 — there is no clock
   * comparison left to fall back to, because a clock does not order two processes' events).
   */
  queuedWhenShutOut: z.object({
    ids: z.array(nonEmptyString),
    /** `false` = there were more live rows than a claim may carry, so `ids` is NOT the whole set. */
    complete: z.boolean(),
  }).nullable().optional(),
})

export const LandedCostJournalOutboxPayloadSchema = z.object({
  // Required (not defaulted): the scheduler only ever enqueues a fully-formed
  // result with both arrays, so a missing array is a malformed payload that must
  // retry, not a silent no-op success (Codex review).
  inventoryTransitAdjustments: z.array(LandedCostAdjustmentEntrySchema),
  cogsAdjustments: z.array(LandedCostAdjustmentEntrySchema),
})

/**
 * WHAT MAKES A REPEAT EXECUTION OF THIS OPERATION SAFE (o3d-8td2). Both fields are REQUIRED, so
 * `tsc` refuses a new registered operation until somebody has answered — see
 * `lib/domain/integrations/outbox-replay-policy.ts` for what each answer asserts, and for why the
 * outbox's own compare-and-set cannot answer it. Every entry's answer must be justified in a
 * comment beside it, naming the guard, fence or dispatch evidence it is claiming.
 *
 * The two fields are one union, not two independent choices. An operation that admits its effects
 * are keyed by a SUB-OPERATION (`xero/accounting.post`, over `AccountingSyncType`) cannot be
 * declared anything but `unsafe-to-replay`, because a single verdict over several effects is an
 * average, and an average reads as an answer while asserting nothing about the member that matters.
 *
 * Nor can an operation whose run is an EFFECT SEQUENCE — one guarded effect followed by effects the
 * guard does not cover (o3d-8td2 round 3). `mintsoft/inbound.booked-in` declared itself
 * single-effect and was not, which is the escape this arm closes: an entry can no longer buy a
 * reclaimable verdict by describing only the part of its run that deserves one.
 */
type OutboxRegistryEntry<Name extends string = string> =
  & {
    name: Name
    schema: z.ZodTypeAny
    /**
     * WHERE THIS OPERATION'S EFFECT LANDS, and therefore which producer-side seam governs it. REQUIRED, so a new operation cannot
     * be added without saying (tsc refuses it).
     *
     *   'woocommerce' / 'mintsoft'   the job IS the outbound write to that vendor. `enqueueIntegrationOutbox` asks the
     *                                producer seam and, when the decision is SHADOW, writes a shadow record and NO row.
     *   'xero'                       the row is the delivery half of an AccountingSyncLog row. Its seam is
     *                                `createAccountingSyncLogRow`, one step earlier: a shadowed posting never gets an outbox
     *                                row, so there is nothing for this primitive to decide.
     *   'internal'                   the effect is local (a ledger row, a stock release, a warning). Its own effects reach a
     *                                vendor only through another seam, never through this one. Never shadowed.
     */
    destination: OutboxDestination
  }
  & (
    | { effects: { keyedBy: 'operation' }; replay: OutboxReplaySafety }
    | {
      effects: { keyedBy: 'sub-operation'; discriminator: string; weakestKnownEffect: string }
      replay: 'unsafe-to-replay'
    }
    | {
      effects: {
        keyedBy: 'effect-sequence'
        guardedEffect: string
        effectsOutsideTheGuard: readonly [string, ...string[]]
      }
      replay: 'unsafe-to-replay'
    }
  )

function defineOutboxRegistry<const T extends Record<string, Record<string, OutboxRegistryEntry>>>(registry: T): T {
  return registry
}

/** Sugar for the ordinary case, so the interesting one stands out at a glance. */
const ONE_EFFECT = { keyedBy: 'operation' } as const

export const INTEGRATION_OUTBOX_REGISTRY = defineOutboxRegistry({
  woocommerce: {
    // UNSAFE (Codex round 2, HIGH 1 — this entry said `remote-write-idempotent` in round 1 and the
    // reasoning behind that was wrong in a way worth keeping written down).
    //
    // `pushStockToWc` sends `stock_quantity` as an ABSOLUTE integer (lib/connectors/woocommerce/sync/
    // stock-sync.ts), so a REPEAT is harmless — the same field is assigned the same value. That is
    // idempotence, and it is the only question round 1 asked. The question it did not ask is
    // ORDERING, and the reclaim is a machine for getting that wrong:
    //
    //   worker A resolves stock_quantity = 10 (resolvePushStockQuantity, ~line 1093) and pauses
    //   before `pushBatchWithFence` reaches the socket; stock falls to 0 and enqueues its own row —
    //   which, sharing this product's idempotency key, IS this row; ONE RECLAIM WINDOW later — TEN
    //   MINUTES, which is `INTEGRATION_OUTBOX_DRAIN_LEASES_MS.default`, because this drain's
    //   `claimIntegrationOutboxWork` call (lib/connectors/woocommerce/sync/stock-sync-jobs.ts) passes
    //   no `staleLockMs` and so takes that default (round 33 struck this number out as "no window this
    //   build has", and r34's duration audit found it IS one — the default lease; the ordering hazard
    //   does not depend on the number, but a number this build does have should be named with its
    //   source rather than deleted) — worker B
    //   reclaims it, computes 0, pushes 0 and completes it SUCCEEDED; A then resumes and pushes 10.
    //
    // A is fenced out of the ROW (its `completeClaimedJob` CAS fails and it throws), but WooCommerce
    // is left holding 10 against an IMS truth of 0, and `persistSuccessfulPushState` — which runs
    // inside `pushStockToWc`, knowing nothing of the outbox — has already written lastPushedQty=10
    // over B's 0. Nothing is queued to correct it: the row that would have carried the correction is
    // the one B just closed. The oversell stands until the daily forceAll reconcile.
    //
    // Neither existing guard touches this. The store-version precheck aborts a push whose
    // CREDENTIALS were rebound, which is a different question. The 1qsb clamp re-reads fresh stock
    // and takes min(snapshot, fresh) — but it runs at build time, before the preflight round-trips
    // and the batch POST, so it moves the start of the window rather than closing it. Nothing local
    // can close it: once both requests are in flight, arrival order at WooCommerce is not ours to
    // decide. The WooCommerce products batch endpoint offers no generation, version or conditional
    // write to reject a regression with, so `remote-write-idempotent` cannot honestly be claimed
    // until one exists on our side of the wire (a monotonic push generation the receiver checks).
    //
    // THE PARK IS NOT FREE, and round 2 priced it with two claims that were both FALSE (Codex round
    // 3, HIGH; o3d-22jw records the corrected analysis). `applyStockOutboxPayload` folds a new stock
    // change into an existing PROCESSING row rather than creating another, so a row parked here
    // keeps absorbing enqueues and none of them drain. Round 2 called that acceptable because the
    // daily reconcile shared the key and an operator could see the row anyway. Verified in round 3:
    //
    //   THE DAILY RECONCILE DOES NOT SHARE THE KEY. `runWooCommerceDailyReconcile`
    //   (lib/connectors/woocommerce/sync/reconcile.ts) calls `pushStockToWc({ forceAll: true })`
    //   DIRECTLY. It never enqueues, never claims, never completes an outbox row. So it re-pushes
    //   the correct quantity once a day and leaves the park untouched — which means the park
    //   survives every reconcile, and between two of them a change made immediately after the crash
    //   waits up to 24 hours — the reconcile is documented Daily (help-docs/settings.md, the
    //   `/api/cron/wc-reconcile` cron-table row, the repo's only statement of its cadence). For a
    //   stock quantity that is an oversell window, not a delay.
    //
    //   THE PARK WAS NOT VISIBLE WHERE ANYBODY LOOKS. The exception inbox listed `PERMANENT_FAILED`
    //   and nothing else, so a stalled PROCESSING row appeared on no operator surface at all; the
    //   admin list would show it only to someone who already suspected it and filtered for it.
    //
    // AND NOTHING IN THIS BRANCH PAYS FOR IT (o3d-8td2 r8 — the whole park surface was WITHDRAWN,
    // and o3d-7qdb carries it). Rounds 3 through 7 answered the two findings above with an operator
    // surface: a derived list of stalled parks in the exception inbox, first with a one-click
    // recovery, then with the recovery removed, then with guidance and structural guards around what
    // was left. Five Codex HIGHs came out of it in four rounds — the recovery replayed what this very
    // verdict forbids (r3), `PERMANENT_FAILED` turned out not to be inert so the recovery replayed it
    // by a slower route (r5), the listing's own copy directed operators onto that route (r6), and
    // then the GUARDS meant to keep the section safe were themselves found incomplete (r7). That last
    // one is the reason it is gone rather than fixed again: a guard built by enumerating what an
    // operator or a component might do has no closing condition.
    //
    // SO THE HONEST POSITION IS WORSE THAN ROUND 2 CLAIMED AND IS WRITTEN DOWN AS SUCH: a row parked
    // here is invisible on the exception inbox (the admin outbox API can still list PROCESSING rows
    // to somebody who already suspects one), the daily reconcile corrects the QUANTITY once a day
    // (the `/api/cron/wc-reconcile` cron-table row, as above) without touching the row, and every
    // stock change in between WAS folded into the park and waited (no longer: see the UPDATE note below).
    // What this branch does fix is the VERDICT — `unsafe-to-replay` here and on `xero/accounting.post`
    // — so no second worker is handed the row at all. o3d-22jw tracks the black hole; o3d-7qdb tracks
    // an operator remedy that does not rest on elapsed time.
    //
    // THE PARK IS STILL A PARK, and that is deliberate. An automatic drain would be another worker
    // executing the same absolute push, which is the exact reordering hazard this entry is
    // `unsafe-to-replay` for; a self-healing sweep here would reintroduce the defect while looking
    // like the fix. (The parked row is still never replayed; the later-change loss is closed by a new generation row, below.)
    // UPDATE: the black hole described above is closed WITHOUT replaying the parked row. `enqueueWcStockSyncJobs` no longer folds a
    // change into a PROCESSING row whose lock is past the drain lease: it queues a new row under a generation key (`...:g1`, `:g2`), the
    // parked row stays PROCESSING and visible in the admin, and a `stock_sync_parked_row` warning names it. An older generation's job is closed
    // as superseded rather than requeued or retried once a newer generation exists, and a worker that outlived the lease while a newer
    // generation exists queues a forced push when it finishes, so the newest absolute quantity is sent after any older one.
    'stock.push': {
      name: 'stockSync',
      destination: 'woocommerce',
      schema: WcStockSyncOutboxPayloadSchema,
      effects: ONE_EFFECT,
      replay: 'unsafe-to-replay',
    },
    // o3d-zvec.15. UNSAFE, and for the reason the stock push is: the effect is a customer-visible
    // WooCommerce status PUT (it fires the completed email), so a second worker re-running it after a
    // stale-lock reclaim is not something a local verdict can call safe. The status PUT is guarded
    // (a fresh GET + classifyWcCompletionEligibility on EVERY attempt, so a repeat finds `completed` and
    // sends nothing), but the tracking meta write, the shoppingSyncLog row and the activity log sit outside
    // that guard, hence an effect SEQUENCE. Consequence: no AUTOMATIC stale-lock reclaim — nothing proves
    // whether a dead worker's PUT landed, and 'remote-write-idempotent' needs an ordering guarantee the
    // remote enforces, which WooCommerce's unconditional PUT does not give. (Each attempt does re-read the
    // status first, which makes a repeat harmless in the common case, but a GET is not a fence, so the
    // verdict stays honest rather than being argued up.) A row whose worker died is NOT left parked for
    // ever, though: the cron drain moves a PROCESSING row whose lock is past the drain lease to
    // PERMANENT_FAILED (`parkStaleWcOrderCompletionClaims`, compare-and-set on the dead worker's lock) so it
    // shows on /sync/exceptions with an explanation, and Replay there is safe BECAUSE the retry re-reads
    // WooCommerce first. PERMANENT_FAILED is inert for this operation: its only enqueue is keyed per flip
    // and returns the existing row untouched, so nothing resets it behind the operator's back.
    //
    // THE INVARIANT THAT MAKES PARK + REPLAY SAFE: a claim older than the drain lease means the worker is
    // dead or aborted. A worker holds no DB lock while it talks to WooCommerce, so that is enforced on the
    // WORKER, not assumed: every attempt runs under a hard 2 minute deadline (attempt-fence.ts) folded into
    // every WooCommerce request it makes (tracking GET/PUT, status GET/PUT), and re-checks the deadline AND
    // that it still owns its row immediately before the status PUT. The lease is 10 minutes, deadline 2: a
    // request that was already on the wire when the deadline fired can land at most one deadline after the
    // attempt began, long before the park could run, so a Replay's attempt never overlaps a live one.
    'order.complete': {
      name: 'orderComplete',
      destination: 'woocommerce',
      schema: WcOrderCompletionOutboxPayloadSchema,
      effects: {
        keyedBy: 'effect-sequence',
        guardedEffect: 'the WooCommerce status PUT to completed, behind a fresh GET and classifyWcCompletionEligibility on every attempt',
        effectsOutsideTheGuard: [
          'tracking meta PUT (pushImsTrackingToWc), which replaces the meta absolutely',
          'shoppingSyncLog SYNCED row for the status push',
          'logActivity wc_status_pushed / wc_completion_skipped / wc_completion_retry',
        ],
      },
      replay: 'unsafe-to-replay',
    },
    // o3d-6ldlj. TWO NAMED operations, not one parameterised `order.status`: the registry rule above would force
    // a parameterised entry to be keyed by its sub-operation and average a cancel and a hold (different
    // customer-visible effects: the cancelled email goes to the ADMIN, the on-hold email to the CUSTOMER, both
    // UNVERIFIED for this store's plugins) into one verdict. Same shape and same verdict as `order.complete`.
    //
    // UNSAFE for the reason `order.complete` is: the effect is a customer- or admin-visible WooCommerce status
    // PUT, and nothing a local verdict can see proves whether a dead worker's PUT landed. The PUT is guarded (a
    // fresh IMS re-read, a fresh WooCommerce GET and classifyWcStatusPushEligibility on EVERY attempt, so a
    // repeat finds the target status and sends nothing) but the shoppingSyncLog row and the activity log sit
    // outside that guard, hence an effect SEQUENCE, hence no automatic stale-lock reclaim. A row whose worker
    // died is surfaced, not re-driven: the cron drain moves a PROCESSING row whose lock is past the drain lease
    // to PERMANENT_FAILED (`parkStaleWcOrderStatusClaims`, compare-and-set on the dead worker's lock) with a
    // message that says it is NOT known whether WooCommerce changed; Replay on Sync > Exceptions is safe BECAUSE
    // the retry re-reads IMS and WooCommerce first. PERMANENT_FAILED is inert: the only enqueue is keyed per
    // flip (order id + flip epoch) and returns the existing row untouched.
    //
    // THE SAME INVARIANT AS `order.complete` makes park + Replay safe: every attempt runs under the 2 minute
    // attempt deadline folded into every WooCommerce request, and re-checks the deadline, its own row AND that
    // IMS still wants the write immediately before the PUT (attempt-fence.ts); the lease is 10 minutes.
    'order.cancel': {
      name: 'orderCancel',
      destination: 'woocommerce',
      schema: WcOrderStatusOutboxPayloadSchema,
      effects: {
        keyedBy: 'effect-sequence',
        guardedEffect: 'the WooCommerce status PUT to cancelled, behind a fresh IMS re-read, a fresh GET and classifyWcStatusPushEligibility on every attempt',
        effectsOutsideTheGuard: [
          'shoppingSyncLog SYNCED row for the status push (read by the webhook echo check)',
          'logActivity wc_status_pushed / wc_status_push_left_alone / wc_cancel_retry / wc_cancel_dead_lettered',
        ],
      },
      replay: 'unsafe-to-replay',
    },
    // o3d-6ldlj. As `order.cancel`, for the on-hold PUT. The classifier leaves a WooCommerce order that is
    // cancelled / completed / refunded alone and sends nothing automatically onto a partial-shipped or EU
    // withdrawal status (those park immediately for an operator).
    'order.hold': {
      name: 'orderHold',
      destination: 'woocommerce',
      schema: WcOrderStatusOutboxPayloadSchema,
      effects: {
        keyedBy: 'effect-sequence',
        guardedEffect: 'the WooCommerce status PUT to on-hold, behind a fresh IMS re-read, a fresh GET and classifyWcStatusPushEligibility on every attempt',
        effectsOutsideTheGuard: [
          'shoppingSyncLog SYNCED row for the status push (read by the webhook echo check)',
          'logActivity wc_status_pushed / wc_status_push_left_alone / wc_hold_retry / wc_hold_dead_lettered',
        ],
      },
      replay: 'unsafe-to-replay',
    },
    // RELEASING A HOLD. As `order.hold`, for the opposite flip: IMS moved the order OUT of ON_HOLD (to PROCESSING, or on to
    // ALLOCATED / PICKING / PACKING), and a hold that had already landed in WooCommerce would otherwise leave the store order
    // on-hold for ever. A third NAMED operation (its own verdict, its own customer-visible effect: the processing e-mail), same
    // shape and same verdict as `order.hold`. The classifier lets the PUT go ONLY over an `on-hold` store order; a completed,
    // refunded or cancelled one is left alone, and any other status (pending, failed, partial-shipped, withdrawal, custom) needs
    // an operator. Replay is safe because every attempt re-reads IMS and WooCommerce first.
    'order.release-hold': {
      name: 'orderReleaseHold',
      destination: 'woocommerce',
      schema: WcOrderStatusOutboxPayloadSchema,
      effects: {
        keyedBy: 'effect-sequence',
        guardedEffect: 'the WooCommerce status PUT to processing, behind a fresh IMS re-read, a fresh GET and classifyWcStatusPushEligibility on every attempt',
        effectsOutsideTheGuard: [
          'shoppingSyncLog SYNCED row for the status push (read by the webhook echo check)',
          'logActivity wc_status_pushed / wc_status_push_left_alone / wc_release_hold_retry / wc_release_hold_dead_lettered',
        ],
      },
      replay: 'unsafe-to-replay',
    },
    // The My Account invoice flag. ONE guarded effect (a PUT of the order meta `_ims_invoice_pdf_available` = yes, an ABSOLUTE constant: two
    // runs, or two runs in the wrong order, leave the same value) followed by effects the guard does not cover (the publication marker row
    // and the activity log). The meta is a constant and nothing computed is delivered late, so a stale reclaim could not write a WRONG value;
    // it is declared `unsafe-to-replay` all the same, because the attempt re-reads IMS and then writes to a remote that offers no ordering
    // token, and a later clear of the flag (a rollback) would be reordered by exactly such a late write. A row whose worker died is surfaced
    // and not re-driven: the drain moves a PROCESSING row past the drain lease to PERMANENT_FAILED (`parkStaleWcInvoiceDocumentClaims`,
    // compare-and-set on the dead worker's lock), and Replay on Sync > Exceptions is safe because the retry re-reads IMS first and a flag
    // that already landed is a no-op. PERMANENT_FAILED is inert: the only enqueue is keyed per (order, document) and returns the existing
    // row untouched. Every attempt runs under the attempt deadline and re-checks its own row, the cut-off and that IMS still holds a
    // servable document immediately before the PUT (attempt-fence.ts).
    'order.invoice-document': {
      name: 'orderInvoiceDocument',
      destination: 'woocommerce',
      schema: WcInvoiceDocumentOutboxPayloadSchema,
      effects: {
        keyedBy: 'effect-sequence',
        guardedEffect: 'the WooCommerce order meta PUT of _ims_invoice_pdf_available=yes, behind a fresh IMS read of the servable current document and the publication marker on every attempt',
        effectsOutsideTheGuard: [
          'invoice_store_publications marker row (flag document id and time)',
          'logActivity invoice_document_published / invoice_document_publish_retry / invoice_document_publish_dead_lettered',
        ],
      },
      replay: 'unsafe-to-replay',
    },
    // A product's storefront status ({status} and nothing else) after it was archived in IMS or came back. UNSAFE for the same reason as the order
    // status pushes: the activity log sits outside the re-read guard. A row whose worker died is parked for an operator
    // (`parkStaleWcProductStatusClaims`); Replay is safe because the next attempt re-reads IMS and the storefront first.
    'product.status': {
      name: 'productStatus',
      destination: 'woocommerce',
      schema: WcProductStatusOutboxPayloadSchema,
      effects: {
        keyedBy: 'effect-sequence',
        guardedEffect: 'the storefront status PUT, behind a fresh IMS re-read and a fresh GET on every attempt',
        effectsOutsideTheGuard: [
          'products.shopHiddenByImsAt / shopStatusWrittenAt / shopWriteUnconfirmedAt',
          'logActivity wc_product_status_set / wc_product_status_left / wc_product_status_retry / wc_product_status_dead_lettered',
        ],
      },
      replay: 'unsafe-to-replay',
    },
    // The TrackShip re-fire (owner decision D10): a signed POST to the companion plugin's /order/{id}/trackship-refire route, which
    // fires TrackShip's own `send_order_to_trackship` action for an order whose TrackShip shipment is missing. UNSAFE for the reason the other
    // storefront writes are: the effect is a remote action nothing local can prove landed or not (it may lead TrackShip to send the customer a
    // shipment-status e-mail), so a stale-lock reclaim is never automatic. The route is idempotent (it fires only for a tracking number TrackShip
    // does not hold, and TrackShip upserts on order + tracking number), and the sweep re-asks on a per-order exponential back-off until the
    // route reports the order covered, so a repeat is harmless in the common case, but a repeat is not a fence, so the verdict stays honest.
    // A row whose worker died is surfaced, not re-driven: the drain moves a PROCESSING row past the drain lease to PERMANENT_FAILED
    // (`parkStaleWcTrackshipRefireClaims`, compare-and-set on the dead worker's lock), and Replay on Sync > Exceptions is safe because the next
    // attempt re-reads IMS and the storefront first. Every attempt runs under the attempt deadline and re-checks its own row, the cut-off and
    // that the sweep is still switched on and still wants the order immediately before the POST (attempt-fence.ts).
    'trackship.refire': {
      name: 'trackshipRefire',
      destination: 'woocommerce',
      schema: WcTrackshipRefireOutboxPayloadSchema,
      effects: {
        keyedBy: 'effect-sequence',
        guardedEffect: 'the signed POST to the companion plugin, which fires TrackShip only for a tracking number TrackShip holds no shipment for, behind a fresh read of the switch and the re-fire state on every attempt',
        effectsOutsideTheGuard: [
          'trackship_refire_states row (attempts, next look, last result)',
          'logActivity trackship_refired / trackship_refire_retry / trackship_refire_dead_lettered / trackship_refire_stuck',
        ],
      },
      replay: 'unsafe-to-replay',
    },
  },
  xero: {
    // UNSAFE (Codex round 2, HIGH 2 — round 1 declared `remote-write-fenced-by-consumer` here, and
    // that verdict was an AVERAGE over effects that do not agree).
    //
    // This one operation multiplexes every `AccountingSyncType`. The payload carries only
    // `accountingSyncLogId`; the type that decides what actually happens lives on the
    // `AccountingSyncLog` row, which the outbox row neither carries nor joins to. So the reclaim
    // predicate cannot discriminate, and one verdict has to stand for a sales invoice, a bill, a
    // payment, a PDF download, a WooCommerce note and a customer email at once.
    //
    // For the CREATE types the round-1 story is right as far as it goes: o3d-jit6's
    // `renewOutboxLockForRemoteWrite` re-takes this job's claim, CAS on the exact `lockedAt` it
    // holds, immediately before the socket, and for `manual-journal` the same statement mints a
    // durable dispatch record (the only `fenceBeforeRemoteWrite` call site passing a
    // `createDispatchWrite`).
    //
    // INVOICE_EMAIL is the counterexample that decides the entry. Its fence is
    // `lease.fenceBeforeRemoteWrite('invoice-email')` with NO dispatch write, and the effect behind
    // it is `sendAccountingInvoiceEmailInternal` -> `queueEmail` -> `db.emailOutbox.create`. Worker A
    // can insert the row and pause before completing its sync-log and outbox rows; ONE RECLAIM
    // WINDOW later — FIFTEEN MINUTES, which is
    // `INTEGRATION_OUTBOX_DRAIN_LEASES_MS.xeroAccountingEntry`, derived in item 1 below rather than
    // recalled here — worker B reclaims, passes its own fence honestly (A's lock is now stale), and
    // ATTEMPTS ANOTHER row.
    // THE RECLAIM ALONE DOES NOT MAKE THAT SECOND ROW EXIST (Codex round 33, HIGH; this
    // sentence used to end "Both are delivered" while item 1 below established the condition — a
    // stale claim sitting beside its own correction, which is the shape the cadence guard now checks
    // paragraph by paragraph). ROUND 33 ALSO RE-NUMBERED THIS WINDOW FROM FIFTEEN TO TWENTY AND THAT
    // WAS ITSELF WRONG (Codex round 34, HIGH 1): it took the number from
    // `ADMIN_OUTBOX_STALE_PROCESSING_LOCK_MS`, which is 1_200_000 ms and gates only an admin
    // DEAD-LETTERING a row by hand, whereas the window a reclaim waits is the `staleLockMs` the Xero
    // drain passes to `claimIntegrationOutboxWork`. B's insert
    // is REFUSED while A's copy is still undelivered, and ACCEPTED once a drain has settled A's copy
    // out of the index's predicate — so the duplicate, and with it the extra delivery, arrives only
    // when the replay CROSSES A DRAIN. Item 1 works that condition out from the cadences; what it
    // does NOT soften is the consequence when it is met. The processor's own comment at that call
    // site now agrees, in the same words: a reclaiming worker there
    // "does NOT by itself mail a further copy", because the enqueue answers `already_queued` and
    // writes nothing while A's copy is undelivered. That comment used to say the opposite ("a second worker
    // here means the customer receives the invoice twice"), which THIS branch made false, and Codex
    // round 35 found it still standing one call frame away from the change that falsified it.
    // POST_EFFECT.INVOICE_EMAIL adds that the email CANNOT be recalled once a copy does go, and it no
    // longer claims the attempt SENT one. A claim proof taken before the effect cannot couple that
    // effect to the completion; only evidence that outlives the worker can.
    //
    // THE TWO DATABASE FACTS THIS USED TO REST ON ARE BOTH GONE, AND THE VERDICT IS UNCHANGED
    // (o3d-alnk). Rounds 1-3 argued the above from two properties of the table, and o3d-alnk's fence
    // branch removed both. They are restated here as what is TRUE AFTER BOTH BRANCHES, because a
    // verdict standing on a false reason is a verdict nobody can re-check:
    //
    //   1. IT SAID `EmailOutbox` HAS "no idempotency key and no unique constraint of any kind".
    //      It now has `email_outbox_undelivered_reference_uq`, a PARTIAL unique index on
    //      (kind, referenceType, referenceId) WHERE status IN ('PENDING','PROCESSING','PARKED_SEND_CAP')
    //      (o3d-hpeg added the parked status, so a row held for an operator keeps its slot). That refuses
    //      a duplicate UNDELIVERED ROW — and a duplicate undelivered row is not the hazard.
    //      THE CADENCES IN THIS PARAGRAPH WERE THE WRONG WAY ROUND (Codex round 19, MEDIUM). Round 18
    //      corrected this same false premise in lib/domain/accounting/unrecorded-posted-document.ts
    //      and left THIS copy of it standing: one claim, two readers, one of them fixed. Both are now
    //      read out of the repo rather than recalled, and the cadence test walks both files.
    //      THE RECLAIM WINDOW IS THE `staleLockMs` THE XERO DRAIN PASSES, AND NOT THE DEAD-LETTER
    //      GATE (Codex round 34, HIGH 1 — round 21 named the gate here and round 33 propagated its
    //      number, and both were wrong about WHICH window this paragraph is about). What re-takes a
    //      PROCESSING `xero/accounting.post` row is `claimIntegrationOutboxWork`, and the only
    //      `staleLockMs` it is ever given for this operation is `CLAIM_STALE_MS` in
    //      lib/connectors/xero/sync-processor.ts, which is
    //      `INTEGRATION_OUTBOX_DRAIN_LEASES_MS.xeroAccountingEntry` — 900_000 ms, FIFTEEN MINUTES
    //      (`xeroAccountingEntry` in
    //      lib/domain/integrations/outbox-leases.ts). That is the window, and it is the one number
    //      this paragraph rests on.
    //      THE OTHER WINDOW, NAMED SO IT CANNOT BE MISTAKEN FOR THIS ONE A FOURTH TIME:
    //      `ADMIN_OUTBOX_STALE_PROCESSING_LOCK_MS` is `INTEGRATION_OUTBOX_MAX_LEASE_MS` (the largest
    //      lease any drain in this build may take) PLUS `ADMIN_OUTBOX_POST_LEASE_MARGIN_MS` (the
    //      five-minute clock-skew margin declared beside it in
    //      lib/domain/integrations/outbox-admin.ts), so `ADMIN_OUTBOX_STALE_PROCESSING_LOCK_MS` is
    //      1_200_000 ms, TWENTY MINUTES — and its one consumer is
    //      `permanentlyFailIntegrationOutboxAdminRow`, i.e. how old a lock must be before an admin may
    //      DEAD-LETTER the row under it. It gates a manual burial and it reclaims nothing, so it is
    //      longer than the reclaim window by construction and has no part in the duplication story
    //      below. Both windows are described in the same English — "a PROCESSING row goes stale after
    //      N minutes" — which is exactly how the wrong one got substituted for the right one twice.
    //      The email drain is documented HOURLY (help-docs/settings.md, the `/api/cron/email-outbox`
    //      row of the cron table — the repo's only statement of its cadence).
    //      FIFTEEN MINUTES (`INTEGRATION_OUTBOX_DRAIN_LEASES_MS.xeroAccountingEntry`, above) IS
    //      INSIDE THE HOUR (the `/api/cron/email-outbox` cron-table row, above), so when worker B
    //      replays, worker A's copy is usually STILL PENDING — inside the predicate — and the index
    //      REFUSES B's insert. Both durations are sourced again here on purpose (Codex round 35,
    //      HIGH 1): this is the sentence the whole ordering rests on, and it named two windows and
    //      attributed neither. The duplicate
    //      arrives when the timing CROSSES A DRAIN: a drain settles A's copy to SENT, a SENT row is
    //      outside the predicate, B's insert is then accepted, and the customer is emailed twice.
    //      So the index closes the window in which nothing had been delivered yet and leaves open the
    //      one in which something has — which is what decides the verdict. Only the RATE was wrong,
    //      and a rate is a thing to grep. NO CONSTRAINT IN THE CURRENT SCHEMA CLOSES THE REMAINDER — and that is a
    //      statement about THIS SCHEMA, not about constraints (Codex round 16, MEDIUM). Rounds 1-3
    //      wrote that no constraint COULD have closed it, reasoning that a send is not a database
    //      write so refusing a duplicate ROW cannot unsend a mail already on the wire. That is true of
    //      the index we have, whose predicate ends at delivery, and false as a general claim: a
    //      LIFETIME uniqueness key on (kind, referenceType, referenceId), or an upstream-effect
    //      idempotency key written at the enqueue, would refuse worker B's ENQUEUE — and an enqueue
    //      refused before it happens needs nothing unsent, so neither needs worker A's mail recalled.
    //      THAT ROUTE EXISTS AND IS NOT TAKEN HERE: the durable dispatch key this fence would need is
    //      the `createDispatchWrite` that `lease.fenceBeforeRemoteWrite('invoice-email')` does not
    //      pass — the gap o3d-8td2's audit recorded, now carried as o3d-scyw, which also sets out
    //      why a LIFETIME key is not free: the authenticated accounting-invoice action writes this
    //      same row shape deliberately. So the verdict is decided by the schema as it stands, not by
    //      an impossibility.
    //      Proven, not asserted, in tests/concurrency/outbox-stale-park.concurrent.test.ts: a SENT
    //      first copy, then a further PENDING insert the database accepts (inside a rolled-back
    //      transaction, so no mail can leave).
    //
    //   2. IT SAID THE QUEUE HAS "no holder identity — `processingStartedAt` is a timestamp, not a
    //      `lockedBy`" — and every terminal write an unfenced `update({ where: { id } })`. It now has
    //      a per-claim `lockedBy` token and terminal writes that compare-and-set on it. That closes
    //      the queue's OWN re-arming race, and it does not touch this one: the two workers that
    //      duplicate an invoice email here are one reclaim apart in the INTEGRATION outbox, and each
    //      enqueues a row of its own that the email drain then handles correctly and separately. A
    //      fence inside the downstream queue cannot see a duplicate that arrived as two legitimate
    //      enqueues.
    //
    // So `unsafe-to-replay` stands on the argument above rather than on either removed fact — and it
    // is over-determined in any case, because `effects.keyedBy` is 'sub-operation': INVOICE_EMAIL is
    // only the WEAKEST known effect of an entry that also multiplexes the CREATE types, and the
    // reclaim predicate cannot discriminate between them.
    'accounting.post': {
      name: 'postAccountingEvent',
      destination: 'xero',
      schema: XeroAccountingOutboxPayloadSchema,
      effects: {
        keyedBy: 'sub-operation',
        discriminator: 'AccountingSyncType (on the AccountingSyncLog the payload points at)',
        weakestKnownEffect: 'INVOICE_EMAIL',
      },
      replay: 'unsafe-to-replay',
    },
  },
  mintsoft: {
    // UNSAFE (Codex round 3, MEDIUM 1 — round 2 declared this `local-only-guarded` under
    // `ONE_EFFECT`, and the "one effect" half of that was simply not true of the processor).
    //
    // What round 2 said about the GUARDED part is right, and is kept because it is still the reason
    // the guarded part needs no more than this: `processBookedInEvent`
    // (lib/connectors/mintsoft/sync/booked-in-service.ts) reads the WMS with a GET only, takes
    // `SELECT ... FOR UPDATE` on `wms_inbound_receipt_events`, re-reads `processedAt` inside the
    // same transaction, and applies a DELTA over each line's `lastProcessedReceivedQty`. Another
    // worker BLOCKS on the row lock and then returns `duplicate` with nothing left to book in, and
    // because the delta is recomputed inside the lock a slow worker cannot apply one it computed
    // before it slept. For the RECEIPT, the guard sits between the resume and the effect.
    //
    // BUT THE RECEIPT IS NOT THE RUN. The transaction closes at line ~1085; after it commits,
    // `processBookedInEvent` goes on to do three more things, none of them under any guard:
    //
    //   1. `enqueueStockSync(processed.productIds, 'IMS_CHANGE')` (~1131) — the WooCommerce stock
    //      push for every product whose quantity just changed. Its own throw is swallowed and logged.
    //   2. `logActivity(... 'mintsoft_booked_in_processed')` (~1137).
    //   3. `recordWmsMutationEvent(... 'booked_in_receipt', 'SUCCEEDED')` (~1150) — the audit trail
    //      the ASN timeline is built from.
    //
    // A crash anywhere in that tail is UNRECOVERABLE, and it is the guard that makes it so:
    // `processedAt` is already committed, so the reclaim's second worker re-reads it, answers
    // `duplicate` at line ~1087 and completes the outbox row SUCCEEDED — having applied nothing.
    // Stock is booked in and WooCommerce is never told; the audit row for a mutation that really
    // happened never exists. That is not a duplicate the guard prevented, it is a silent partial
    // application the guard CAUSED, and `local-only-guarded` asserts the opposite of it.
    //
    // AND ONE EFFECT ESCAPES IN THE OTHER DIRECTION. The `received_warehouse_divergence` WARNING at
    // line ~674 is inside the transaction but is issued through `logActivity`, which writes on the
    // GLOBAL `db` client, not on `tx` (lib/activity-log.ts — `logActivityInTransaction` is the one
    // that takes a client, and it is not the one used here). So it commits on its own connection: a
    // rollback of the receipt work leaves the warning standing, and the retry writes another one.
    // The same operation therefore both loses effects and duplicates them.
    //
    // STILL NOT ENQUEUED TODAY — nothing enqueues or claims this operation, and the schema above
    // says why the entry is a reservation. That is precisely why the round-2 declaration was the
    // dangerous kind of wrong: a dormant entry is read as settled by whoever wires it up, and this
    // one said the assessment had already been done. Wiring it up now inherits a refusal instead.
    // To earn a reclaimable verdict, move the three tail effects inside the transaction (the stock
    // sync as an outbox row enqueued on `tx`, the audit and activity writes on `tx`) and switch the
    // divergence warning to `logActivityInTransaction`.
    'inbound.booked-in': {
      name: 'processBookedInEvent',
      destination: 'internal',
      schema: MintsoftBookedInOutboxPayloadSchema,
      effects: {
        keyedBy: 'effect-sequence',
        guardedEffect: 'the receipt application, under SELECT ... FOR UPDATE on wms_inbound_receipt_events + processedAt',
        effectsOutsideTheGuard: [
          'enqueueStockSync (post-commit): the WooCommerce stock push for every product booked in',
          'logActivity mintsoft_booked_in_processed (post-commit)',
          'recordWmsMutationEvent booked_in_receipt/SUCCEEDED (post-commit)',
          'logActivity received_warehouse_divergence (in-transaction, but on the global db client, so it commits independently)',
        ],
      },
      replay: 'unsafe-to-replay',
    },
    // A product archived in IMS (or back from it): the warehouse's discontinued mark and nothing else. UNSAFE for the reason the storefront
    // status is: the activity log sits outside the re-read guard. A row whose worker died is parked for an operator; Replay is safe because the
    // next attempt re-reads IMS, the warehouse product and its stock first.
    'product.discontinue': {
      name: 'productDiscontinue',
      destination: 'mintsoft',
      schema: MintsoftProductDiscontinueOutboxPayloadSchema,
      effects: {
        keyedBy: 'effect-sequence',
        guardedEffect: 'the warehouse product update of the discontinued flag, behind a fresh warehouse read, a stock read and an IMS re-read on every attempt',
        effectsOutsideTheGuard: [
          'wms_product_links.discontinuedByImsExternalId / discontinueUnconfirmedAt',
          'logActivity mintsoft_product_discontinue_set / _waiting_stock / _left / _retry / _dead_lettered',
        ],
      },
      replay: 'unsafe-to-replay',
    },
  },
  accounting: {
    // The drain re-runs `queueLandedCostAdjustmentJournals`, which writes NOTHING to Xero: it
    // enqueues `AccountingSyncLog` rows, and the Xero post is a separate operation with its own
    // entry above. Each enqueue runs behind `lockFollowUpScope` and then reads every prior attempt
    // for its `landedCostAdjustmentIdempotencyKey` in ANY status before creating, with a unique
    // index behind that (`isIdempotencyKeyIndexCollision`, lib/connectors/xero/queue.ts) catching
    // whatever the read misses; the key is derived from the adjustment (po / event / rounded delta)
    // and not from the wall clock, so a replay months later still collides with the original.
    //
    // ORDERING, re-checked in round 2: the effect is create-if-absent, never an absolute assignment,
    // so "which one lands last" has no meaning — the later create finds or collides with the first
    // whichever order they run in, and neither overwrites the other. MULTIPLEXING, re-checked: the
    // payload carries two arrays (inventory-transit and COGS adjustments), but they are two
    // populations of the SAME effect under the SAME guard and the same key derivation, not two kinds
    // of effect, so one verdict covers both without averaging.
    'landed-cost.adjustment-journal': {
      name: 'processLandedCostAdjustmentJournal',
      destination: 'internal',
      schema: LandedCostJournalOutboxPayloadSchema,
      effects: ONE_EFFECT,
      replay: 'local-only-guarded',
    },
    // o3d-j625 r10 (Codex round 9, HIGH). The drain re-runs `recordAccountingPostingRefusal` from the
    // POOL, which writes nothing anywhere but `accounting_posting_refusals` — no connector call, no
    // accounting sync row. THE NAMED GUARD, and it sits between the resume and the effect rather than at
    // the top of the job: every write that function makes happens while holding this posting key's
    // transaction-scoped advisory lock (`runUnderPostingKeyLock`), and under that lock it re-reads the
    // suppression and the resolution before writing. A worker that wakes after a reclaim therefore
    // queues for the same lock and re-asks the same questions; it cannot carry a stale decision past
    // them. The effect is also not an assignment: it is "reopen this posting's row if it is owed", which
    // two executions leave in the same state whichever order they land in.
    'posting-refusal.provisional': {
      name: 'reconcileProvisionalPostingRefusal',
      destination: 'internal',
      schema: AccountingPostingRefusalProvisionalPayloadSchema,
      effects: ONE_EFFECT,
      replay: 'local-only-guarded',
    },
  },
  sales: {
    // Local only, and the guard is NOT that allocation is idempotent — it is not (o3d-67y r12 says
    // so in as many words). The guard is that `markSuccess` is called from allocation's
    // `onReconciledInTx` hook (lib/domain/sales/refund-reservation-release-outbox.ts:609,
    // lib/domain/sales/allocation-service.ts:3787), so PROCESSING -> SUCCEEDED commits or rolls back
    // WITH the release itself; and because that mark fences on (lockedBy, lockedAt), a holder whose
    // row was reclaimed mid-allocation fails the mark and its whole allocation transaction rolls
    // back rather than double-releasing. The two workers also serialise on the sales-order lock
    // allocation takes.
    //
    // ORDERING, re-checked in round 2: this is the strongest shape in the registry and the one the
    // two HIGHs above both lack — the effect and the completion are ONE transaction, so a slow
    // worker cannot land an effect it no longer has the right to. There is no window between them
    // for a pause to fall into.
    'refund.reservation-release': {
      name: 'processRefundReservationRelease',
      destination: 'internal',
      schema: SalesRefundReservationReleaseOutboxPayloadSchema,
      effects: ONE_EFFECT,
      replay: 'local-only-guarded',
    },
    // Local only. The sole effect is one order-scoped WARNING, delivered by `writeRefundWarningOnce`
    // — a findExisting-then-log pair wrapped by `lockedRefundWarningWriter` in a per-refund
    // advisory-lock transaction, so at most one row exists per (action, refundId) however many
    // workers run it. This row deliberately never touches allocation (o3d-67y r10).
    //
    // ORDERING, re-checked in round 2: `markSuccess` here is OUTSIDE the write's transaction, unlike
    // the release above — so a slow worker CAN re-enter after a reclaim. It re-enters the advisory
    // lock and the findExisting, which is the guard, and writes nothing. The effect is write-once,
    // not an assignment, so a late arrival has no older value to impose.
    'refund.unmatched-warning': {
      name: 'processRefundUnmatchedWarning',
      destination: 'internal',
      schema: SalesRefundUnmatchedWarningOutboxPayloadSchema,
      effects: ONE_EFFECT,
      replay: 'local-only-guarded',
    },
  },
})

type OperationConstants<T extends Record<string, Record<string, OutboxRegistryEntry>>> = {
  [Connector in keyof T]: {
    [Operation in keyof T[Connector] as T[Connector][Operation]['name']]: Operation
  }
}

function buildOperationConstants<T extends Record<string, Record<string, OutboxRegistryEntry>>>(
  registry: T,
): OperationConstants<T> {
  const constants: Record<string, Record<string, string>> = {}
  for (const [connector, operations] of Object.entries(registry)) {
    constants[connector] = {}
    for (const [operation, entry] of Object.entries(operations)) {
      constants[connector][entry.name] = operation
    }
  }
  return constants as OperationConstants<T>
}

export const INTEGRATION_OUTBOX_OPERATIONS = buildOperationConstants(INTEGRATION_OUTBOX_REGISTRY)

export type RegisteredOutboxConnector = keyof typeof INTEGRATION_OUTBOX_REGISTRY

export type LandedCostJournalOutboxPayload = z.infer<typeof LandedCostJournalOutboxPayloadSchema>
export type AccountingPostingRefusalProvisionalPayload = z.infer<typeof AccountingPostingRefusalProvisionalPayloadSchema>
export type SalesRefundReservationReleaseOutboxPayload = z.infer<typeof SalesRefundReservationReleaseOutboxPayloadSchema>
export type WcStockSyncOutboxPayload = z.infer<typeof WcStockSyncOutboxPayloadSchema>
export type WcOrderCompletionOutboxPayload = z.infer<typeof WcOrderCompletionOutboxPayloadSchema>
export type WcOrderStatusOutboxPayload = z.infer<typeof WcOrderStatusOutboxPayloadSchema>
export type WcProductStatusOutboxPayload = z.infer<typeof WcProductStatusOutboxPayloadSchema>
export type WcInvoiceDocumentOutboxPayload = z.infer<typeof WcInvoiceDocumentOutboxPayloadSchema>
export type WcTrackshipRefireOutboxPayload = z.infer<typeof WcTrackshipRefireOutboxPayloadSchema>
export type XeroAccountingOutboxPayload = z.infer<typeof XeroAccountingOutboxPayloadSchema>
export type MintsoftBookedInOutboxPayload = z.infer<typeof MintsoftBookedInOutboxPayloadSchema>
export type MintsoftProductDiscontinueOutboxPayload = z.infer<typeof MintsoftProductDiscontinueOutboxPayloadSchema>

function getOutboxRegistryEntry(connector: string, operation: string): OutboxRegistryEntry | null {
  const connectorRegistry = INTEGRATION_OUTBOX_REGISTRY[connector as RegisteredOutboxConnector]
  if (!connectorRegistry) return null
  return (connectorRegistry as Record<string, OutboxRegistryEntry>)[operation] ?? null
}

function getOutboxPayloadSchema(connector: string, operation: string): z.ZodTypeAny | null {
  return getOutboxRegistryEntry(connector, operation)?.schema ?? null
}

/**
 * The GOVERNING replay-safety of a registered operation; `null` for one this build does not know.
 *
 * Resolved rather than read: an entry whose effects are keyed by a sub-operation folds to
 * `unsafe-to-replay` however its `replay` field reads, so the multiplexing rule holds at runtime and
 * not only under `tsc` (o3d-8td2 round 2).
 */
export function integrationOutboxReplayPolicy(connector: string, operation: string): OutboxReplaySafety | null {
  const entry = getOutboxRegistryEntry(connector, operation)
  return entry ? resolveOutboxReplaySafety(entry) : null
}

/** The operations of one connector whose declared policy permits a stale-lock reclaim. */
function reclaimableOperationsOf(connector: string): string[] {
  const connectorRegistry = INTEGRATION_OUTBOX_REGISTRY[connector as RegisteredOutboxConnector]
  if (!connectorRegistry) return []
  return Object.entries(connectorRegistry as Record<string, OutboxRegistryEntry>)
    .filter(([, entry]) => outboxReplayPolicyGrantsStaleReclaim(resolveOutboxReplaySafety(entry)))
    .map(([operation]) => operation)
}

/**
 * THE EXTRA PREDICATE A STALE-LOCK RECLAIM HAS TO SATISFY, or `null` when no row may be reclaimed
 * at all under this claim's scope.
 *
 * Answered about the ROW rather than about the claim: a claim scoped to a connector alone, or to
 * nothing, still gets a stale-reclaim arm — restricted to the operations whose declaration permits
 * it, which is what the arm was always implicitly asserting about every row it matched.
 *
 * FAILS CLOSED on anything this build cannot identify. An operation missing from this registry is
 * one whose effects this binary knows nothing about, and "we have never heard of it" is not a reason
 * to believe a repeat execution is harmless. It costs nothing today — every drain claims its own
 * registered operation.
 *
 * AND WHERE IT DOES BITE, THERE IS NO EXIT TO NAME (o3d-8td2 r7 MEDIUM, corrected r8). Until round 7
 * this comment ended by calling `permanentlyFailIntegrationOutboxAdminRow` "the operator exit for a
 * row parked with a stale PROCESSING lock". It is not an exit. That function writes the
 * `integration_outbox` row and nothing else, so for Xero the owning `AccountingSyncLog` is untouched
 * and stays selectable by `ensureXeroOutboxForPendingSyncLogs` — the first statement of every sweep
 * — which re-queues the row through `scheduleXeroAccountingOutbox` on that same sweep; a WooCommerce
 * row is reset to PENDING by the next ordinary stock change for the product. Dead-lettering a park
 * is a slower replay, not a stop. A maintainer sent here looking for a remedy must be told there is
 * none rather than pointed at a mutation: the remedy is a read of the remote system and a correction
 * made THERE, and a safe automated one is open as o3d-7qdb.
 */
export function integrationOutboxStaleReclaimScope(
  connector: string | undefined,
  operation: string | undefined,
): Record<string, unknown> | null {
  if (operation) {
    if (!connector) return null
    const policy = integrationOutboxReplayPolicy(connector, operation)
    return policy !== null && outboxReplayPolicyGrantsStaleReclaim(policy) ? {} : null
  }
  if (connector) {
    const operations = reclaimableOperationsOf(connector)
    return operations.length > 0 ? { operation: { in: operations } } : null
  }
  const perConnector = Object.keys(INTEGRATION_OUTBOX_REGISTRY)
    .map((name) => ({ connector: name, operation: { in: reclaimableOperationsOf(name) } }))
    .filter((scope) => scope.operation.in.length > 0)
  return perConnector.length > 0 ? { OR: perConnector } : null
}

/**
 * The connectors whose queued work the WRITER-SIDE CUT-OFF governs: the three destinations the producer-side hold knows. A job of such a
 * connector is a vendor write, EXCEPT the operations the registry declares `internal` (a local effect: a ledger row, a stock release),
 * which no cut-off applies to. An operation of such a connector that the registry does not know is governed (fail closed), exactly as
 * `outboxDestinationOf` governs it.
 */
export const OUTBOX_CUTOFF_CONNECTORS = ['woocommerce', 'mintsoft', 'xero'] as const
export type OutboxCutoffConnector = (typeof OUTBOX_CUTOFF_CONNECTORS)[number]

/** The registered operations of a cut-off connector whose effect is local (no cut-off applies to them). */
export function outboxInternalOperationsOf(connector: OutboxCutoffConnector): string[] {
  const connectorRegistry = INTEGRATION_OUTBOX_REGISTRY[connector as RegisteredOutboxConnector]
  if (!connectorRegistry) return []
  return Object.entries(connectorRegistry as Record<string, OutboxRegistryEntry>)
    .filter(([, entry]) => entry.destination === 'internal')
    .map(([operation]) => operation)
}

export function isRegisteredOutboxOperation(connector: string, operation: string): boolean {
  return getOutboxPayloadSchema(connector, operation) !== null
}

/**
 * Parses registered operation payloads through their Zod schemas.
 *
 * Unknown operations are returned unchanged so existing rows and future
 * connector jobs can still be claimed or replayed before they are registered.
 * That passthrough path uses the caller-provided generic type assertion only;
 * callers that need type safety for unknown operations must validate them
 * independently or check isRegisteredOutboxOperation first.
 */
export function parseIntegrationOutboxPayload<T = unknown>(input: {
  connector: string
  operation: string
  payloadJson: unknown
  rowId?: string
}): T {
  const schema = getOutboxPayloadSchema(input.connector, input.operation)
  if (!schema) return input.payloadJson as T
  const parsed = schema.safeParse(input.payloadJson)
  if (parsed.success) return parsed.data as T

  const label = input.rowId
    ? `Integration outbox payload for ${input.rowId}`
    : `Integration outbox payload for ${input.connector}/${input.operation}`
  const details = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'payload'}: ${issue.message}`).join('; ')
  throw new Error(`${label} is invalid: ${details}`)
}

/**
 * The destinations whose outbox operations are decided by `enqueueIntegrationOutbox` itself. Xero is not here: its seam is the
 * sync-log row that precedes the outbox row. Mintsoft has no outbox operation that writes to it today; it is listed so that the
 * first one registered is governed from its first line.
 */
export const PRODUCER_SEAMED_OUTBOX_DESTINATIONS = ['woocommerce', 'mintsoft'] as const
export type ProducerSeamedOutboxDestination = (typeof PRODUCER_SEAMED_OUTBOX_DESTINATIONS)[number]

/**
 * The connectors every one of whose registered operations is NOT decided by the enqueue primitive. A call with one of these as a
 * literal `connector` is typed as always producing a row. Anything else (a woocommerce or mintsoft connector, or a connector that is
 * not a literal) is typed as possibly shadowed, so the compiler makes the caller handle it.
 */
export type OutboxConnectorWithoutShadow = 'xero' | 'accounting' | 'sales'

/**
 * Where the effect of `connector/operation` lands. An operation this build does not know, on a connector that is a vendor, is
 * governed as that vendor: an unregistered job must never be a way round the seam.
 */
export function outboxDestinationOf(connector: string, operation: string): OutboxDestination {
  const entry = getOutboxRegistryEntry(connector, operation)
  if (entry) return entry.destination
  return connector === 'woocommerce' || connector === 'mintsoft' || connector === 'xero' ? connector : 'internal'
}
