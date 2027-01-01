/**
 * Every PostgreSQL advisory lock key in one place — because pairs of them
 * were the SAME number by accident, and nothing said so (o3d-4ajo).
 *
 * `pg_advisory_xact_lock(k)` and `pg_try_advisory_lock(k)` contend on the value
 * of `k` alone; nothing namespaces them by module. So two features that pick the
 * same constant serialize against each other, and the symptom is never an error
 * — it is a job that waits, or a `try` lock that reports "someone else holds it"
 * and SKIPS its run. What was wired, in unrelated commits:
 *
 *   4_112_208_031  refund creation              +  the Xero daily batch
 *
 * The values are deliberately UNCHANGED. Splitting them would be a silent
 * behaviour change in the dangerous direction: the pair writes overlapping
 * accounting state, so today's accidental serialization is doing real work (see
 * each domain below). What changes is that the sharing is now DELIBERATE —
 * named, documented and asserted. A future reader cannot mistake it for a
 * collision, and a future collision cannot be introduced silently.
 *
 * Rules, enforced by tests/db/advisory-lock-keys:
 *   • every DOMAIN below has a distinct value;
 *   • no module declares a lock key of its own — it imports one from here;
 *   • sharing a domain is legitimate, and is expressed by importing the SAME
 *     constant, never by writing the same literal twice.
 *
 * Two-int locks — pg_advisory_xact_lock(namespace, id) — occupy a DIFFERENT
 * space from single-bigint locks and cannot collide with these values.
 */

import { SESSION_LOCK_SPACE_PROBE_NAMESPACE as SESSION_LOCK_SPACE_PROBE_NAMESPACE_FROM_URL_SCHEMA } from './database-url-schema.mjs'

/**
 * ACCOUNTING WRITE domain.
 *
 * Held by refund creation (`pg_advisory_xact_lock`, to commit) and by the Xero
 * daily accounting batch (`pg_try_advisory_lock`, whole run). They share it on
 * purpose: the batch selects orders that still need revenue deferral and stamps
 * them later in the same run, so a refund committing between that selection and
 * the stamp would leave the batch deferring revenue for an order that has just
 * been refunded. Sharing the domain means the batch cannot start mid-refund, and
 * a refund cannot commit mid-batch.
 *
 * The cost is real and accepted: while the daily batch runs, refund creation
 * waits, and a refund in flight makes the batch skip that tick. Per-order
 * revalidation inside the batch transaction is what would let these split.
 */
export const ACCOUNTING_WRITE_LOCK_KEY = 4_112_208_031

/**
 * PAYMENT WRITE domain.
 *
 * Held by the two Xero jobs that write `paidAt` — the 15-minute payment poll and
 * the daily backlog reconcile (o3d-2s8) — and nothing else.
 */
export const PAYMENT_WRITE_LOCK_KEY = 4_112_208_032

/** The WooCommerce sync sweep's single-runner lock. */
export const WC_SYNC_ADVISORY_LOCK_KEY = 918_273_645

/** The scanner notification pass's single-runner lock (lib/mobile/push/pass.ts). */
export const MOBILE_PUSH_PASS_LOCK_KEY = 918_273_646

/** The reallocation sweep cursor's single-runner lock. */
export const SWEEP_CURSOR_LOCK_KEY = 918_273_912

/**
 * ONE lock for the whole ProductComponent graph (o3d-t0zq).
 *
 * Deliberately coarse, and the coarseness IS the correctness argument. A component cycle is a
 * property of the graph, not of any one product, so a per-product or even per-edge lock cannot
 * serialize the writers that form one: two writers adding B->C and D->A hold DISJOINT lock
 * sets, never block each other, and together close A->B->C->D->A while each one's own cycle
 * check passed. Only a lock covering every component write makes the check-then-write
 * atomic with respect to the graph it is checking.
 *
 * Affordable precisely because component edits are rare and low-throughput — a kit or BOM
 * definition changes when a human edits it or a CSV import carries a components column, not on
 * any hot path. Held for one row's transaction, not a whole import.
 *
 * SCOPE, precisely. Taken FIRST (before any per-SKU lock) by every writer that can ADD an edge to the
 * ProductComponent or BomItem graph or make existing edges visible to a walk: saveProductComponents, the
 * CSV rename transaction and component pass, the product editor (a type change reconciles the BOM recipe),
 * and the manufacturing actions that sync a recipe. A census test (tests/products/bom-graph-writer-lock-census.test.ts)
 * fails when a caller of the recipe sync lacks it. The delete-only writers (the CSV rename's clearComponents
 * runs inside the lock-holding rename transaction; the admin reset) cannot create a cycle.
 */
export const COMPONENT_GRAPH_WRITE_LOCK_KEY = 918_274_101

/**
 * ACCOUNTING CONNECTOR SELECTION domain (o3d-osl8 round 5, finding 2).
 *
 * Serializes "which accounting connector is active" against every reader that
 * DECIDES something from it and then writes. Today that is exactly two writers:
 * the plugin-state save (saveIntegrationPluginState / saveOnboardingPluginState)
 * and the orphan cancel (cancelOrphanedAccountingSyncRows).
 *
 * WHY IT IS NOT ENOUGH ON ITS OWN, and why the cancel also re-checks the
 * selection inside its transaction: the lock only binds writers that take it. A
 * settings write that reaches the plugin rows by some other path would not, and
 * the failure mode there is not a slow query — it is a cancel that marks the
 * NEWLY active connector's PENDING queue CANCELLED, which no later read can
 * restore. Lock to serialize; re-read and abort to be safe if serialization
 * fails.
 *
 * Deliberately its OWN domain rather than sharing ACCOUNTING_WRITE_LOCK_KEY: a
 * connector switch has no overlap with refund posting or the daily batch, and
 * folding it in would make an admin toggling a plugin wait behind (or block) an
 * accounting batch for no correctness gain.
 */
export const ACCOUNTING_CONNECTOR_SELECTION_LOCK_KEY = 918_274_233

/**
 * The SCHEDULED RECONCILIATION PACK's single-runner lock.
 *
 * Held (session-scoped, TRY form, on a pinned connection) by the `reconciliation-pack` scheduled job for as long as its
 * child process runs, so a second scheduled start is told it is not alone and does not start a second run (which would
 * read the database and, when vendor reads are on, spend a vendor request budget a second time before the pack's own
 * run lock could refuse it at publication). It excludes nobody but another scheduled start: an operator's own
 * `npm run reconcile:pack` is held apart from a scheduled run by the pack's file run lock, not by this key. Its own
 * domain, shared with nothing.
 */
export const RECONCILIATION_PACK_SCHEDULE_LOCK_KEY = 918_274_301

/**
 * THE EXCHANGE-RATE TABLE'S STABILITY LOCK (owner ruling 2026-10-26, one rate).
 *
 * EVERY WRITER of `fx_rates` (and of the base currency the rates are measured against) takes it EXCLUSIVELY with `pg_advisory_xact_lock` inside its write transaction
 * (`withFxTableWriteLock`, lib/currencies/fx-table-lock.ts). A CSV importer HOLDS IT SHARED (`pg_advisory_lock_shared`, pinned connection) from its first rate check to its last write, so the
 * rates it checked cannot change mid-file and the file is never half imported. A writer therefore waits for a running import to finish; imports do not exclude each other. Its own domain.
 */
export const FX_TABLE_LOCK_KEY = 918_274_401

/**
 * The SCHEDULED RECONCILIATION PACK's SETTINGS FENCE (transaction-scoped, `pg_advisory_xact_lock`).
 *
 * Taken first inside the save transaction of every writer of the job's rows (its enable switch, its schedule, its phase and its
 * vendor-reads option: saveCronJobSettings when the job is among the changes, saveReconciliationPackScheduleOptions, and the
 * factory reset), and by the runner in the short transaction in which it re-reads those rows immediately before starting the
 * child. A save therefore waits only for that short read, the runner waits only for one save, and no save ever waits for a running
 * child (the run holds the session lock above, which no writer takes). Distinct from the session lock; shares nothing.
 */
export const RECONCILIATION_PACK_SCHEDULE_SETTINGS_LOCK_KEY = 918_274_302

/**
 * THERE IS NO CRONTAB LOCK IN THIS REGISTRY, AND THAT IS THE POINT (Codex r22 HIGH).
 *
 * A round of review put one here — `CRONTAB_RECONCILE_LOCK_KEY = 918_274_234`, a session advisory
 * lock serializing the reconciliation of the OS crontab. It was the wrong mechanism for the
 * resource, twice over: the lock died with its PostgreSQL connection while the spawned `crontab -`
 * was still writing, and `scripts/install.sh` — the other writer of the same file — has no database
 * connection to take it with. The exclusion now lives where the resource does, as an `flock` on a
 * file beside the app, taken identically by the Node reconciliation and by the installer's shell.
 * See lib/crontab-reconcile-lock.ts.
 *
 * 918_274_234 is deliberately NOT reused for anything else: an operator looking at an old
 * `pg_locks` capture, or an old build still running, must not find that number meaning something
 * new.
 */

/**
 * THE WOOCOMMERCE TAX-RATE WRITER'S SINGLE-RUNNER LOCK (lib/connectors/woocommerce/tax-rate-writer.ts).
 *
 * Held (session-scoped, waiting, on a pinned connection) for the whole of an apply: it reads the store, rebuilds the plan, checks the digest and sends the changes one at a time. A second
 * apply started meanwhile waits, then rebuilds its plan from the store as the first left it (usually nothing to do) instead of sending the same changes twice. A transaction cannot hold
 * it: the sends are network calls and each change commits its own record and mapping row.
 *
 * It is ALSO the lock that keeps every other writer of shopping_tax_rate_mappings out of an apply: the apply holds it EXCLUSIVE, and every such writer takes it SHARED for the life of its own
 * transaction (`pg_advisory_xact_lock_shared`, lib/tax/storefront-mapping-write.ts `lockStorefrontMappingWrites`). So the ownership the apply checks just before a send cannot change
 * before the send, and a writer waits for a running apply (and an apply waits for writers in flight, then is BUSY after its wait). Shared writers do not exclude one another.
 */
export const WOO_TAX_RATE_WRITE_LOCK_KEY = 918_274_501

/**
 * The scheduled invariant check's WARNING-NOTIFICATION BASELINE fence (transaction-scoped, `pg_advisory_xact_lock`).
 *
 * Held for the one short transaction in which a run reads the stored baseline of named-warning counts, decides what is
 * news, writes the new baseline and inserts the admin notifications. Two overlapping runs (a slow run plus the next tick,
 * or a manual trigger) therefore take that step one after the other, and the older one finds the newer one's baseline and
 * stands down. Its own domain, shared with nothing.
 */
export const INVARIANT_WARNING_BASELINE_LOCK_KEY = 918_274_601

/**
 * INVENTORY SNAPSHOT FLOOR domain (a warehouse despatch backdated against the daily inventory snapshot).
 *
 * A backdated despatch is bounded by the latest `inventory_snapshot_runs` row, so a stored snapshot is never made stale by a late movement. The snapshot writer
 * reads the current state first and writes its run row afterwards, so without a lock a despatch committed in between is missing from the snapshot, dated inside
 * its day, and never replayed. The writer therefore holds this lock EXCLUSIVE from before its state read to the commit of its run row, and a backdated despatch
 * holds it SHARED from before it reads the floor to the commit of its movement: a despatch is wholly before the snapshot's read (the snapshot waits for it)
 * or wholly after the run row (the despatch reads the new floor). Despatches share it with each other and never wait on one another.
 */
export const INVENTORY_SNAPSHOT_FLOOR_LOCK_KEY = 918_274_701

/**
 * The first-load WMS archive write (scripts/first-load-<wms>-archive.ts --execute): one run at a time per target database. A session lock
 * (`pg_try_advisory_lock`) on the command's own connection (built by the session-lock factory, lib/db/first-load-archive-target.ts), taken before the import proof is read and held until the run ends; a second run refuses.
 */
export const FIRST_LOAD_WMS_ARCHIVE_LOCK_KEY = 918_274_801

/**
 * THE CART COMPARISON's single-runner lock: held (session, TRY form, pinned connection) by the hourly job and by `npm run cart:compare` for the
 * whole run, so two runs do not ask the providers (one of them billed) about the same orders. Its own domain.
 */
export const CART_COMPARISON_LOCK_KEY = 918_274_901

/**
 * THE PRODUCT IMPORT's single-runner lock: held (session, TRY form, pinned connection) by `npm run product-master:import` for the whole run, so two runs do not write the same products at
 * once. Its own domain.
 */
export const PRODUCT_IMPORT_LOCK_KEY = 918_275_001

/**
 * MACHINE TRANSLATION's single-runner lock: held (session, TRY form, pinned connection) by the `product-translate` job for the whole run, so two runs do not pay for the same draft. Its
 * own domain.
 */
export const PRODUCT_TRANSLATE_LOCK_KEY = 918_275_101

/**
 * Every single-bigint domain above, for the uniqueness test. A new lock MUST be
 * declared here — the test fails on any module that writes its own key literal.
 */
export const SINGLE_KEY_ADVISORY_LOCKS = {
  ACCOUNTING_WRITE_LOCK_KEY,
  PAYMENT_WRITE_LOCK_KEY,
  WC_SYNC_ADVISORY_LOCK_KEY,
  SWEEP_CURSOR_LOCK_KEY,
  COMPONENT_GRAPH_WRITE_LOCK_KEY,
  ACCOUNTING_CONNECTOR_SELECTION_LOCK_KEY,
  RECONCILIATION_PACK_SCHEDULE_LOCK_KEY,
  RECONCILIATION_PACK_SCHEDULE_SETTINGS_LOCK_KEY,
  FX_TABLE_LOCK_KEY,
  WOO_TAX_RATE_WRITE_LOCK_KEY,
  INVARIANT_WARNING_BASELINE_LOCK_KEY,
  INVENTORY_SNAPSHOT_FLOOR_LOCK_KEY,
  FIRST_LOAD_WMS_ARCHIVE_LOCK_KEY,
  CART_COMPARISON_LOCK_KEY,
  PRODUCT_IMPORT_LOCK_KEY,
  PRODUCT_TRANSLATE_LOCK_KEY,
} as const

/**
 * Caller-facing aliases. The name describes WHO takes it, the domain describes
 * WHAT is protected; keeping both makes each call site read naturally while the
 * sharing stays visible here rather than hidden in two identical literals.
 */
export const REFUND_ACCOUNTING_LOCK_KEY = ACCOUNTING_WRITE_LOCK_KEY
export const XERO_DAILY_BATCH_LOCK_KEY = ACCOUNTING_WRITE_LOCK_KEY

/**
 * TWO-INT namespaces — pg_advisory_xact_lock(namespace, id).
 *
 * A different keyspace from the single-bigint keys above, so these cannot
 * collide with those. They can collide with EACH OTHER, though, and the failure
 * would look identical: two features silently serializing on an id that means
 * different things to each. Registered and asserted for the same reason.
 */

/** One machine draft of one product copy at a time (the job and "draft again"); the id is a hash of product and language. */
export const PRODUCT_TRANSLATE_COPY_LOCK_NAMESPACE = 0x74_72_63_70 // 'trcp'

/** Per-SKU WooCommerce product write serialization. */
export const WC_PRODUCT_WRITE_LOCK_NAMESPACE = 918_273_646

/** Per-connector WMS dispatch sweep (o3d-bjc.9): one sweep at a time. */
export const DISPATCH_SWEEP_LOCK_NAMESPACE = 0x77_6d_73_64 // 'wmsd'

/** Per-connector WMS order-push sweep: one sweep at a time (creates, holds, releases and cancels are serialised). */
export const ORDER_PUSH_SWEEP_LOCK_NAMESPACE = 0x77_6d_73_70 // 'wmsp'

/** Per-connector merge-candidate detection pass (compute, raise, resolve): one pass at a time, so one run cannot resolve the task another just raised. */
export const MERGE_CANDIDATE_LOCK_NAMESPACE = 0x77_6d_73_6d // 'wmsm'

/** Per-refund dedup of the reservation-release warning. */
export const REFUND_RELEASE_WARNING_LOCK_NAMESPACE = 411_220_867

/**
 * Per-PurchaseOrder serialization of the legacy PO-keyed back-reference resolve-then-apply
 * (o3d-9kek).
 *
 * A PURCHASE_INVOICE sync row enqueued before o3d-9oq names the ORDER, not the bill, so
 * writing its external id back means first DEDUCING which bill it belongs to — and the
 * deduction is only valid for as long as the population it read stays put. Two repair sweeps,
 * or a sweep racing a connector's own writer, would each resolve the one unlinked bill and
 * each write to it; the second write replaces a valid external id with the other row's.
 *
 * Keyed on the PurchaseOrder because that is the scope the deduction reads: every bill on the
 * order and every live sync row for it. The lock is held to commit of the transaction that
 * does both, so nothing can move between them.
 *
 * COOPERATIVE, and deliberately narrow: the authoritative bill-keyed writer does NOT take it,
 * because it knows its bill and must be free to overwrite a legacy guess. What protects
 * against that writer is the compare-and-swap in the apply itself (`updateMany` predicated on
 * the bill still having no id), not this lock.
 */
export const BACK_REFERENCE_PO_ATTRIBUTION_LOCK_NAMESPACE = 411_220_868

/**
 * Per-invoice-NUMBER serialization of the Xero sales-invoice post slot (o3d-k26m.5 round 5).
 *
 * `POST /Invoices` is update-or-create on the invoice number, so two IMS workers posting under the
 * same number produce ONE document and the second silently replaces the first. Round 4 excluded
 * them by writing a timestamp and comparing stamps; round 5 replaced that with this lock, because a
 * comparison of two HOST clocks decides the wrong way under skew — see `takeInvoiceNumberPostSlot`.
 *
 * Keyed on `hashtext(<the number's ledger identity>)`, which is the scope the exclusion is about:
 * two workers contend if and only if they are about to write the same document. A `hashtext`
 * collision between two different numbers collapses to one id, which over-serializes two unrelated
 * invoices for the length of one look-then-stamp — harmless, and in the safe direction.
 *
 * Held for the transaction that reads the in-flight rows and writes this row's stamp, and NOT
 * across the post itself: an advisory lock cannot span an HTTP request that may take minutes, and
 * holding one across a remote call is how a crashed worker wedges a queue. What survives the
 * transaction is the stamp, and its lease is what fences the number while the post is in flight.
 */
export const XERO_INVOICE_NUMBER_SLOT_LOCK_NAMESPACE = 411_220_869


/**
 * Per-(connector, type, reference) serialization of money-moving accounting rows (o3d-0m56).
 *
 * Taken by every writer that can create or revive a money-moving AccountingSyncLog row — the two
 * connector queues, the shared in-transaction queue, both processors' follow-up enqueue, and the
 * manual retry action. Without it the retry's read-then-reset is not atomic against an enqueue
 * for the same document, and the two can post under different tokens (see followup-scope-lock.ts
 * for the full argument, including why row locks cannot substitute).
 *
 * Deliberately NOT shared with ACCOUNTING_WRITE_LOCK_KEY: that one is global and held for whole
 * batch runs, and folding a per-document lock into it would serialize every payment enqueue in
 * the system behind the daily batch.
 */
// 871, not 869: o3d-0m56 and o3d-k26m.5 each allocated the next free namespace from the same
// starting point on separate branches, and both landed on 869 — a collision the uniqueness test
// caught on the merge. THIS is the side that moved, because XERO_INVOICE_NUMBER_SLOT is already on
// development and a shipped namespace must not change under running workers; this one has never
// run outside a test. Nothing persists a namespace, so renumbering here costs nothing.
export const ACCOUNTING_FOLLOWUP_SCOPE_LOCK_NAMESPACE = 411_220_871

/**
 * Per-(connector, type, reference) serialization of the money POST itself (o3d-0m56 round 4).
 *
 * A SEPARATE domain from the scope lock above, and the separation is the point. That one is
 * transaction-scoped and held by short database writes; this one is SESSION-scoped and held
 * across two HTTP calls to the accounting system — the ledger read that authorises the post and the
 * post. Folding them together would put every enqueue transaction for a document behind a remote
 * round trip, which is longer than Prisma's transaction timeout: the enqueue would not merely
 * wait, it would abort.
 *
 * Kept distinct also means no transaction ever waits on this lock, so a caller that holds it and
 * then needs a pooled connection of its own cannot deadlock against a queue of waiters. Taken
 * with `pg_try_advisory_lock` — a caller that cannot have it refuses the post and lets the row
 * retry, because a concurrent post to the same document is precisely the payment it might be
 * about to duplicate, and waiting for it only to refuse afterwards buys nothing.
 */
export const ACCOUNTING_MONEY_POST_LOCK_NAMESPACE = 411_220_870

/**
 * Per-POSTING-KEY serialization of "mark handled" against every automatic enqueue of that posting
 * (o3d-j625 r7). Transaction-scoped. Taken by createAccountingSyncLogRow before it reads the suppression
 * and creates the row, and by the mark-handled action before it cancels unposted rows and sets the
 * suppression — so a row cannot be created between the mark's cancellation and its commit, which is the
 * window in which a hand-posted journal would be posted a second time. 411_220_873 is retired (see below)
 * and deliberately skipped.
 */
export const ACCOUNTING_POSTING_SUPPRESSION_LOCK_NAMESPACE = 411_220_874

/**
 * Per-STEP single-runner lock of the first-load apply runner (suppliers, products, opening-stock, purchase-orders).
 *
 * Two-int form, `pg_try_advisory_lock(namespace, stepNumber)`, SESSION-scoped on a pinned connection and held for the
 * whole step (the read, the importer calls and the accounting read-back), because a transaction-scoped lock cannot
 * span the importers' own per-row transactions. Taken with the TRY form: a second runner is told it is not alone and
 * stops, it does not queue behind a load that may take minutes. One step number per step, in the runner's load order
 * (the numbers are the 1-based positions in APPLY_STEP_IDS and are asserted equal to it).
 */
export const FIRST_LOAD_APPLY_STEP_LOCK_NAMESPACE = 411_220_875

/**
 * Per-storefront-order serialisation of FIRST imports (pg_advisory_lock(namespace, hash of the storefront order id)): two deliveries of an order IMS
 * has never seen (one anonymised, one not) must not both run the customer step. Taken on a SESSION-lock connection, never the Prisma pool.
 */
export const WC_FIRST_IMPORT_LOCK_NAMESPACE = 411_220_876

/**
 * The single-owner lease of the WooCommerce anonymisation sweep (pg_try_advisory_lock(namespace, 0)): the cron tick and a manual reconcile must not
 * each run it at once with their own budgets. Taken on a SESSION-lock connection, never the Prisma pool.
 */
export const WC_ERASURE_SWEEP_LEASE_NAMESPACE = 411_220_877

/**
 * Per-STOREFRONT-CUSTOMER serialisation of a customer erasure against an import of that customer's order (pg_advisory_xact_lock(namespace, hash of
 * connector + storefront customer id)), taken on the TRANSACTION's own connection. The erasure takes it for every storefront customer id it tombstones
 * BEFORE it locks the customer row; the importer takes it inside the order-create transaction BEFORE it reads the tombstone and before its customer step.
 * GLOBAL LOCK ORDER (nothing waits against it): first-import session lock -> this key lock -> customer row -> sales_order rows -> linked rows.
 */
export const WC_CUSTOMER_KEY_LOCK_NAMESPACE = 411_220_878

/**
 * THE INVOICE-DOCUMENT RESET LOCK (two-int, key 0).
 *
 * Stored customer invoice documents are a retained record, and a database reset is a sequence of separate deletes that must not meet one that
 * appears halfway. The reset takes this lock EXCLUSIVE (session-scoped, pinned connection) before its preflight and holds it through every delete;
 * the promotion of a fetched document takes it SHARED for the length of its transaction, with the TRY form, so a fetch that meets a running reset
 * promotes nothing and is retried instead of waiting on, or racing, the reset. Shared holders coexist, so fetches do not serialise each other.
 */
export const INVOICE_DOCUMENT_RESET_LOCK_NAMESPACE = 411_220_879

/** The key, within that namespace, that the reset's own sales-deletion TRANSACTION takes exclusive (transaction scope); the session lock above is key 0. A promotion takes both shared. */
export const INVOICE_DOCUMENT_RESET_TRANSACTION_LOCK_KEY = 1

/**
 * THE INVOICE-DOCUMENT PROMOTION LOCK (two-int, key = a hash of the document's subject).
 *
 * Held transaction-scoped (`pg_advisory_xact_lock`) by the promotion of a fetched invoice / credit note document, so two promotions of the SAME
 * document are applied one after the other. Its own namespace: it never contends with the reset lock above, which is a different question.
 */
export const INVOICE_DOCUMENT_PROMOTION_LOCK_NAMESPACE = 411_220_880

/**
 * THE PURCHASE ORDER EMAIL SEND LOCK (two-int, key 0).
 *
 * The outbox drain takes it SHARED (transaction scope) from its final `purchase_order_email_enabled` check through the SMTP send of a
 * PURCHASE_ORDER row; saving the setting takes it EXCLUSIVE. So switching the setting off waits for sends already past their check, and
 * a send that starts after the save reads the committed value and is refused. Shared holders coexist, so sends do not serialise.
 */
export const PURCHASE_ORDER_EMAIL_SEND_LOCK_NAMESPACE = 411_220_881

/**
 * THE WC PRODUCT PUSH RECORD LOCK (two-int, key = hashtext(productId)).
 *
 * Taken (transaction scope) while recording the outcome of an IMS-to-WooCommerce product push, so one product never has two open
 * retry/failed rows. Never held while the WooCommerce PUT is in flight. A hashtext collision only serialises two products' bookkeeping.
 */
export const WC_PRODUCT_PUSH_RECORD_LOCK_NAMESPACE = 411_220_882

/**
 * THE CRM AUTO-MERGE AUDIT LOCK (two-int, key = hashtext of the customer pair).
 *
 * Taken (transaction scope) while writing the AUTO_EMAIL audit row of a customer pair, so two concurrent order imports that both see the same new
 * duplicate write ONE row between them (customer_merge_events has no unique key to say so). Never held across an external call; a hashtext collision
 * only serialises two pairs' bookkeeping.
 */
export const CRM_AUTO_MERGE_AUDIT_LOCK_NAMESPACE = 411_220_890

/**
 * THE CRM IDENTITY LOCK (two-int, key = 0: one global lock).
 *
 * Taken (transaction scope) by an operator MERGE, an operator UNMERGE, and the snapshot of a cluster erasure, so a cluster erasure resolves its member list
 * against a state no merge or unmerge is changing, and a merge or unmerge sees whether an erasure of the same people is in flight. Held only for IMS-local
 * reads and writes (never across an external call), and only by operator actions and the erasure snapshot, so contention is negligible. Taken BEFORE any pair
 * lock (CRM_AUTO_MERGE_AUDIT_LOCK_NAMESPACE); the importer takes only the pair lock, so the order cannot cycle.
 */
export const CRM_IDENTITY_LOCK_NAMESPACE = 411_220_891

/**
 * THE WC ORDER AMENDMENT LOCK (two-int, key = hashtext(orderId)).
 *
 * Held (transaction scope) across the whole write step of a WooCommerce order amendment: re-reading the refunded quantities, claiming and creating the refund, so two deliveries for one
 * order cannot both refund the same units. NOT the order row lock: createRefund takes that in its own transaction and would wait on this one. A hashtext collision only serialises two orders.
 */
export const WC_AMENDMENT_LOCK_NAMESPACE = 411_220_883

/**
 * THE WC ORDER DIVERGENCE RECHECK DRAIN (two-int, key 0). Try-acquired (transaction scope, pg_try_advisory_xact_lock) around one drain of the deferred comparisons, so the cron sweep and a manual reconcile do not both
 * read the same rows from WooCommerce. A drain that does not get it does nothing (the other one is working the queue); it is never queued behind it.
 */
export const WC_DIVERGENCE_DRAIN_LOCK_NAMESPACE = 411_220_892

/**
 * THE XERO SHARED CALL BUDGET LOCK (two-int, key = hashtext(tenantId)).
 *
 * Taken (transaction scope) FIRST by every reservation or release of a slot of the organisation's shared rolling-day Xero budget (lib/connectors/xero/shared-call-budget.ts), so the
 * sum of the hour buckets and the increment are one decision across every IMS process. Held for three short statements, never across the Xero call. A hashtext collision only
 * serialises two organisations' reservations.
 */
export const XERO_SHARED_CALL_BUDGET_LOCK_NAMESPACE = 411_220_896

/**
 * The warehouse supplier-list read sync's single-flight lease (pg_try_advisory_lock(namespace, 0)): two operators clicking Refresh must not double the
 * request rate on the shared live warehouse tenant. Taken on a SESSION-lock connection, never the Prisma pool; a second caller is refused, not queued.
 */
export const WMS_SUPPLIER_LIST_SYNC_LOCK_NAMESPACE = 411_220_884

/**
 * The namespace the SESSION-LOCK-SPACE PROBE takes its key in (o3d-2k5r r26).
 *
 * Declared in `lib/db/database-url-schema.mjs` and re-exported here rather than written down twice:
 * that module is `.mjs` and cannot import this registry — the dependency runs the other way — but a
 * namespace that lived outside the registry would be exactly the unregistered constant o3d-4ajo is
 * about, invisible to the distinctness test below.
 *
 * It is not a lock over any application state. When `DATABASE_SESSION_LOCK_URL` is set, the first
 * session-lock connection takes this key on the override URL and asks a DATABASE_URL connection for
 * the same one; the second must be blocked, or the two URLs are not the same PostgreSQL and every
 * session lock in the process excludes nobody. The `objid` half is RANDOM per probe, so two
 * instances booting at once cannot refuse each other.
 */
export const SESSION_LOCK_SPACE_PROBE_NAMESPACE = SESSION_LOCK_SPACE_PROBE_NAMESPACE_FROM_URL_SCHEMA

/**
 * THERE IS NO THROWAWAY-TEST-DATABASE LOCK IN THIS REGISTRY ANY MORE (o3d-alnk r10).
 *
 * r9 put one here — `THROWAWAY_DATABASE_PROVISION_LOCK_NAMESPACE = 411_220_873` — so that
 * `tests/helpers/throwaway-database.ts` could hold a minted database name across its existence
 * probe, its `CREATE DATABASE` and a cleanup that decided whether to reclaim what it found. r10
 * DELETED that cleanup: the helper now drops only a name whose `CREATE` it watched complete, and
 * leaks anything ambiguous rather than inferring ownership from what is on the server. With
 * nothing left to decide, the lock excluded nobody worth excluding — two lanes mint 64 bits of
 * fresh randomness each and never contend for a name — while its id, a 31-bit hash of that name,
 * could make two UNRELATED lanes wait on each other. It was removed rather than kept as an
 * optimisation of a contention that does not occur.
 *
 * 411_220_873 is deliberately NOT reused for anything else, for the same reason 918_274_234 is
 * not: an operator reading an old `pg_locks` capture, or an old build still running, must not
 * find that number meaning something new.
 */



/**
 * Claiming a product barcode. The second int is `hashtext` of ONE canonical spelling of the code, so that a UPC-A and its
 * leading-zero EAN-13 twin, which the unique index treats as different values, take the same lock.
 */
export const PRODUCT_BARCODE_LOCK_NAMESPACE = 411_220_893

/**
 * One scanner `requestId`, whatever kind of stock write it names (lib/domain/inventory/request-claim.ts). The second int is
 * `hashtext` of the id. Always the FIRST lock of its transaction.
 */
export const REQUEST_ID_CLAIM_LOCK_NAMESPACE = 411_220_894

/**
 * Starting a stock count from a scanner, one start per warehouse at a time, so that two rolling counts never pick the same
 * product (lib/mobile/stock-counts.ts). The second int is `hashtext` of the warehouse id. Taken after the request id claim.
 */
export const STOCK_COUNT_START_LOCK_NAMESPACE = 411_220_897

/**
 * THE PRE-START REFUND TASK LOCK (two-int, key = hashtext(shop refund id)).
 *
 * Taken (transaction scope) while writing the one task of a shop refund (lib/domain/prestart-refunds/task.ts). The refused_actions unique key includes the gate,
 * so without it two deliveries that classify one refund differently could make two rows. Held only for the check and the insert.
 */
export const PRESTART_REFUND_TASK_LOCK_NAMESPACE = 411_220_899

/**
 * Moving a push address (Firebase Installation ID) to a scanner (lib/mobile/push/state.ts), one mover per FID. The second int is its `hashtext`.
 */
export const PUSH_FID_LOCK_NAMESPACE = 411_220_898

export const TWO_INT_ADVISORY_LOCK_NAMESPACES = {
  PUSH_FID_LOCK_NAMESPACE,
  STOCK_COUNT_START_LOCK_NAMESPACE,
  PRODUCT_BARCODE_LOCK_NAMESPACE,
  REQUEST_ID_CLAIM_LOCK_NAMESPACE,
  WC_PRODUCT_WRITE_LOCK_NAMESPACE,
  DISPATCH_SWEEP_LOCK_NAMESPACE,
  ORDER_PUSH_SWEEP_LOCK_NAMESPACE,
  MERGE_CANDIDATE_LOCK_NAMESPACE,
  REFUND_RELEASE_WARNING_LOCK_NAMESPACE,
  BACK_REFERENCE_PO_ATTRIBUTION_LOCK_NAMESPACE,
  ACCOUNTING_FOLLOWUP_SCOPE_LOCK_NAMESPACE,
  ACCOUNTING_MONEY_POST_LOCK_NAMESPACE,
  ACCOUNTING_POSTING_SUPPRESSION_LOCK_NAMESPACE,
  FIRST_LOAD_APPLY_STEP_LOCK_NAMESPACE,
  WC_FIRST_IMPORT_LOCK_NAMESPACE,
  WC_ERASURE_SWEEP_LEASE_NAMESPACE,
  WC_CUSTOMER_KEY_LOCK_NAMESPACE,
  INVOICE_DOCUMENT_RESET_LOCK_NAMESPACE,
  INVOICE_DOCUMENT_PROMOTION_LOCK_NAMESPACE,
  XERO_INVOICE_NUMBER_SLOT_LOCK_NAMESPACE,
  PURCHASE_ORDER_EMAIL_SEND_LOCK_NAMESPACE,
  WC_PRODUCT_PUSH_RECORD_LOCK_NAMESPACE,
  WMS_SUPPLIER_LIST_SYNC_LOCK_NAMESPACE,
  XERO_SHARED_CALL_BUDGET_LOCK_NAMESPACE,
  CRM_AUTO_MERGE_AUDIT_LOCK_NAMESPACE,
  CRM_IDENTITY_LOCK_NAMESPACE,
  WC_DIVERGENCE_DRAIN_LOCK_NAMESPACE,
  PRESTART_REFUND_TASK_LOCK_NAMESPACE,
  SESSION_LOCK_SPACE_PROBE_NAMESPACE,
  PRODUCT_TRANSLATE_COPY_LOCK_NAMESPACE,
} as const
