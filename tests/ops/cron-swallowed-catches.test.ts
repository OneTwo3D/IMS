import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import ts from 'typescript'

/**
 * A CATCH THAT SWALLOWS A FAILURE. The cron routes answer 500 only for a failure that reaches the result; a catch clause that logs and carries on (the withdrawal
 * fence check and create claim of the WMS order push, the FX order retry) makes a failed run answer 200. This reads every cron route's module graph (the route and the
 * modules it imports, statically or dynamically, two levels deep; user-initiated server actions excluded) with the TypeScript compiler and flags every catch clause whose
 * body neither rethrows, returns, assigns or counts into a failure-like target (an assignment, an increment, a push, a property named like a failure) nor calls a
 * failure-named recorder (console and activity-log calls do not count: logging is not reporting). Each flagged function must be listed below with its count and the
 * reason it is safe; a new swallowing catch, or a count that changed, fails CI until it is folded into the result or justified, and a stale entry is reported.
 *
 * Limits: catch clauses only (promise `.catch(...)` callbacks are not read), module-level reachability to two import levels, and a name heuristic for "failure-like".
 */

const FAILURE_LIKE = /fail|error|dead|conflict|park|unresolved|reject|quarantin|incomplete|orphan|stuck|blocked|refus|unrecorded|unwritten|lost|missing|abandon|stale|skippedWithError|mismatch|drift|invalid|denied|timeout|unavailable|stoppedEarly|aborted|halted|interrupted|truncated|capped|held|skipped/i

/** "<file>::<innermost named function>" -> how many flagged catch clauses it holds and why each is safe. */
const JUSTIFIED: Record<string, { count: number; reason: string }> = {
  "lib/connectors/mintsoft/sync/product-discontinue-jobs.ts::processMintsoftProductDiscontinueJobs": { count: 1, reason: "the failure IS the result: a thrown attempt becomes a retry verdict, recorded on the job's row, counted in retried, added to errors (which fails the run) and written as a WARNING activity entry" },
  "lib/domain/product-master/settings.ts::getOnceImsGroups": { count: 1, reason: "not a failure of a run: a stored value that cannot be read counts as every group, the careful answer, and only the product import (no cron route) asks for it; the module is in the graph for its master map" },
  "lib/domain/product-master/translate/settings.ts::read": { count: 1, reason: "not a lost failure: a setting row that cannot be read is answered as unreadable, which stops the run as settings_unreadable and marks it failed; a stored value that cannot be decrypted counts as missing, which marks the run failed as well" },
  "lib/domain/product-master/translate/draft.ts::book": { count: 1, reason: "not a lost failure: where a spend entry cannot be booked the reservation stands, which is the higher figure, so the budget is never understated; the paid answer is kept and the failure is counted in the run's summary as unbooked" },
  "lib/products/status-change-effects.ts::attempt": { count: 1, reason: "runs AFTER the status change has committed: a follow-up that could not be queued is written as a WARNING activity entry on the parent, and throwing would report a saved status as failed and stop the archive run or shop import halfway" },
  "lib/domain/returns/case-refund-withdraw.ts::reserveAgain": { count: 2, reason: "the failure IS the result: either catch sets retry, so the sweep counts the refund as owed (one nobody has been told about yet is added to the reallocation sweep's errors, which fails that run), leaves the follow-up unmarked for the next run and writes a WARNING activity" },
  "lib/connectors/woocommerce/sync/order-status.ts::advanceReleasedOrder": { count: 1, reason: "best effort AFTER the status move to PROCESSING has committed: allocating again only takes the order from PROCESSING to ALLOCATED, which the reallocation sweep (every PROCESSING and ALLOCATED order, each run) does anyway, so a failed attempt delays that by one sweep and loses nothing; the failure is logged to the console and, for an allocation that answered an error, written as a WARNING activity entry" },
  "lib/connectors/woocommerce/sync/unpaid-reservation-release.ts::resolveHoldStockMinutes": { count: 1, reason: "the failure IS the result: a thrown store read is an unreadable answer, which keeps the last known period for at most 24 hours and otherwise releases nothing and reports holdPeriodProblem, which fails the cron run while the switch is on" },
  "lib/connectors/woocommerce/sync/unpaid-reservation-release.ts::noteGone": { count: 1, reason: "the warning entry for an order deleted in the store is a visibility aid: its write failing is logged and retried on the next run (the order keeps its reservation either way and is counted in gone)" },
  "lib/connectors/woocommerce/sync/unpaid-reservation-release.ts::releaseExpiredUnpaidReservations": { count: 2, reason: "both run AFTER the release has committed: a failed storefront stock-push enqueue or activity-log write is logged and must never fail or undo a committed release (the stock push is retried by the next stock sync; the release itself is counted in released); a failed re-read or re-allocation is counted in failed" },
  "lib/connectors/xero/sync-processor.ts::releaseOutboxJobAfterUnrecordedWrite": { count: 1, reason: "runs AFTER Xero has accepted a document whose record failed: a job that cannot be released must not throw into the failure handling, which would report an accepted post as failed; the entry is already counted as failed in the result and the job stays locked, which sends nothing" },
  "lib/connectors/xero/sync-processor.ts::reenqueueMissingSalesCreditNoteSettlements": { count: 2, reason: "the sweep mark is a position hint: an unreadable mark starts the scan from the oldest candidate (the behaviour before the mark existed) and an unsaved mark makes the next tick scan again; neither changes what is owed, which every evaluated refund still decides from the plan, and the logged failure is the only signal there is to give" },
  "lib/connectors/xero/sync-processor.ts::reportStoreCreditSettlement": { count: 1, reason: "the review item of a store-credit invoice that has ALREADY posted: a failed activity or inbox write is logged and must never fail or retry the posted invoice (a retry would post it again); the unsettled credit stays visible as the invoice's amount due in the ledger" },
  "lib/connectors/xero/shared-call-budget.ts::releaseSharedXeroCall": { count: 1, reason: "giving a slot back for an attempt that was refused before it was sent is best effort by design: a failed release leaves the slot counted, which over-counts and so errs towards refusing, never towards sending; the attempt itself was already refused and reported" },
  "lib/connectors/xero/shared-call-budget.ts::reserveSharedXeroCallsOnConnection": { count: 1, reason: "the ROLLBACK that follows a failed reservation on the command's own connection: the failure is already returned as budget-unavailable (the caller refuses and sends nothing); a failed rollback only leaves the connection to be closed by the caller" },
  "lib/connectors/xero/shared-call-budget.ts::releaseSharedXeroCallsOnConnection": { count: 1, reason: "giving unused slots of a bulk reservation back is best effort by design (a failed release is now returned as false and reported by the caller): the rollback after a failed release leaves the slots counted, which over-counts and so errs towards refusing, never towards sending" },
  "lib/connectors/xero/shared-call-budget.ts::moveSharedXeroHeldCallsOnConnection": { count: 1, reason: "the ROLLBACK that follows a failed move of held slots into the current hour: the failure is already returned (null) and the caller then sends nothing more; a failed rollback only leaves the connection to be closed by the caller" },
  "lib/connectors/xero/store-credit-settlement.ts::settleStoreCreditAllocations": { count: 1, reason: "the failure IS the result: a thrown allocation is turned into a per-credit-note outcome with ok false and its error, which the caller raises as an ERROR on the order and a Sync exceptions row; the posted invoice is never failed by it" },
  "lib/connectors/woocommerce/sync/store-credit-origin.ts::couponIdOfLine": { count: 1, reason: "an unreadable coupon_info is 'no coupon id': the credit's origin then cannot be established from the coupon and is recorded UNKNOWN, which the poster refuses with nothing sent; a parse failure is the answer, not an error to count" },
  "lib/domain/accounting/invariants.ts::collectAccountingInvariantRows": { count: 1, reason: "fail-closed: a failed read of the durable shadow record leaves the held set empty, so revenue_posted_without_payment stands critical exactly as before the held downgrade existed; nothing is hidden, only a downgrade is withheld" },
  "lib/domain/accounting/invariants.ts::runAccountingInvariantReport": { count: 4, reason: "the failure IS the result: a failure of the store-credit allocation check, of the Allocated Inventory check, or of the returns-in-transit ageing check is pushed into the report as its own 'store_credit_allocation_check_failed' / 'allocated_inventory_check_failed' / 'return_in_transit_check_failed' finding, so the nightly run reports it and the rest of the report is unaffected" },
  "lib/connectors/xero/sync-processor.ts::recordStoreCreditOutcomeFallback": { count: 1, reason: "the fallback record of an outcome entry that could not be written, for an invoice that has ALREADY posted: a failed inbox write is logged and must never fail or retry the posted invoice (a retry would post it again)" },
  'lib/connectors/xero/invoices.ts::reportCouponTotals': { count: 1, reason: 'The post-response totals check of a coupon-discount-shaped invoice is a visibility aid after the document already posted: its own failure (rate list unreadable, hook failing) must never fail or retry a posted invoice, and the document is unchanged either way.' },
  'lib/connectors/xero/credit-notes.ts::pushCreditNote': { count: 1, reason: 'The post-response totals check of a coupon-discount-shaped credit note, as for the invoice: a visibility aid after the credit note posted; its failure must never fail or retry a posted document.' },
  "lib/connectors/xero/sync-processor.ts::handBackSettlementWait": { count: 1, reason: "o3d-0lpnb: the hand-back of a credit-note settlement that WAITS sent nothing; a failed hand-back is reported (WARNING activity row) and the row is retaken once its claim goes stale, and throwing into the per-entry catch would spend a retry on a row that sent nothing. The runner already counts the row as skipped." },
  "lib/connectors/woocommerce/sync/pre-cutover-order-read.ts::verifyPreCutoverCompletionByFreshRead": { count: 1, reason: "the failure IS the result: the catch turns an unreadable verification into a `verified: false, code: read_failed` verdict that the caller acts on (the part stays pending and is retried); it is fail-closed, not swallowed" },
  "lib/connectors/woocommerce/sync/completion-flow.ts::processWcCompletion": { count: 1, reason: "the failure is carried in the outcome: when the refusal row cannot be written the refusal is reported TRANSIENT (`permanent = false`), so the webhook answers 5xx or the owed-despatch retry counts it, and the next attempt writes the row" },
  "lib/connectors/mintsoft/sync/product-sync.ts::release": { count: 1, reason: "releasing the customs-clear lease must never mask the clear request's own result or error: a failed release is logged and the lease expires on its own after 10 minutes, so nothing is stranded" },
  "lib/order-attachment-storage.ts::removeQuietly": { count: 1, reason: "cleanup of a rejected upload's own quarantine file: a failed unlink is logged and the upload itself is already refused or failed; files owed a deletion after an erasure go through the durable queue (removeOrderAttachmentFiles reports failures), not this" },
  "lib/connectors/woocommerce/sync/withdrawal-outcome.ts::writeWithdrawalOutcomeForEvent": { count: 1, reason: "the storefront order note for a withdrawal event is advisory and runs AFTER the withdrawal itself (the hold or the cancellation) has been handled and logged: failing the handler over the note would make the inbox redeliver an event whose real work already committed. The transport's own failure is logged as wc_withdrawal_outcome_failed inside the writer; this catch only covers the settings or log write failing, and the note is idempotent per outcome key so the next delivery of the event tries again" },
  "lib/connectors/woocommerce/sync/tracking-sync.ts::applyProviderMappingIfEnabled": { count: 1, reason: "an unreadable optional, default-off setting (the AST provider mapping) is treated as OFF so the tracking push still writes today's item and the order can complete: failing the push would withhold the order's completion over a cosmetic provider slug; the read failure is logged as wc_tracking_provider_setting_unreadable and the item is exactly what IMS wrote before the setting existed" },
  "lib/connectors/woocommerce/sync/tracking-sync.ts::pushImsTrackingToWc": { count: 1, reason: "the re-open of the order's TrackShip re-fire state runs AFTER the changed tracking has already been written to WooCommerce and its sync row recorded: failing the push here would report a failed push for numbers that landed, and the retry would compare equal to the storefront and skip, so it could never retry the re-open either; the failure is logged with the order id and costs only the optional, default-off re-fire sweep's re-check of the new number (the order stays COVERED, exactly as before this change)" },
  "lib/domain/wms/order-push-sweep.ts::healHandLinkedTasksAfterLinkIdRecorded": { count: 1, reason: "the failed order lookup is already logged and written as a WARNING activity entry; the activity write itself is best effort and must not turn a committed bind or compare-and-set into a reported failure" },
  "lib/domain/wms/order-push-sweep.ts::healHandLinkedTasksAfterIdRecorded": { count: 1, reason: "the failed heal is already logged to the console; the WARNING activity write is best effort and its own failure (module load included) must not reach the caller or turn a committed bind into a reported failure" },
  "lib/connectors/woocommerce/sync/field-mapping.ts::logWcUnmatchedLines": { count: 1, reason: "the unmatched-line WARNING is an advisory activity write after the order has already imported: a failed write is logged and must not fail the import; the unbound lines themselves stay visible on the order and the warning is re-raised on the next sync because the dedupe set is only updated after a successful write" },
  "lib/connectors/woocommerce/sync/order-admission.ts::linkHandMadeOrderToWcRefusal": { count: 4, reason: "pointing the link-time warehouse task at the recorded warehouse id is likewise best effort (logged under its own message; the task still names the order reference and a same-status redelivery heals it). Surfacing the WooCommerce cancellation or withdrawal at link time is best effort after the link has committed: a failure is logged (the live-read failure and the check-it task failure each under their own message, plus the outer module-load guard), and the same status is surfaced by the next delivery of that order (hand-linked deliveries all surface), so it must not fail a committed link; the hold row already stands and fences the order" },
  "lib/connectors/woocommerce/sync/withdrawal.ts::shouldSkipUnlinkedWithdrawalImport": { count: 1, reason: "the order is refused whether or not the operator warning could be written (that is the fail-closed answer), and a failed write leaves no row, so the next sweep, which re-offers the order every pass, tries the warning again; the failure is logged. Throwing would only turn a correct refusal into a failed import" },
  "lib/connectors/woocommerce/sync/withdrawal.ts::screenLiveWithdrawals": { count: 1, reason: "fails CLOSED: a hand-linked order whose cancel or withdrawal row could not be written is added to the held set for this sweep (so it is not pushed) and the next sweep tries again" },
  "lib/connectors/woocommerce/sync/order-edit-drift.ts::surfaceWcOrderEditDrift": { count: 1, reason: "the exception row for an order edited in WooCommerce is advisory and is re-derived from the payload on every later delivery of that order; a failed write is logged and must not fail a delivery whose real work (the import) already committed" },
  "lib/connectors/woocommerce/sync/order-edit-drift.ts::detectWcOrderEditDrift": { count: 1, reason: "an unreadable order total in the payload is no evidence of an edit: the comparison simply reports nothing for the total" },
  "lib/products/shop-status.ts::kickShopStatusSync": { count: 1, reason: "the un-awaited first attempt after a commit: the job is already queued, so the cron takes it and reports its failure" },
  "lib/connectors/woocommerce/sync/product-status-jobs.ts::processWcProductStatusJobs": { count: 1, reason: "turns a thrown attempt into a retry verdict, which is then counted in the result (errors, retried or deadLettered)" },
  "lib/connectors/woocommerce/sync/order-divergence.ts::rerunDeferredWcOrderDivergence": { count: 1, reason: "a best-effort repeat of a read-only report: the deferral is a durable row that the next order sweep drains, so a failure is logged and the delivery is never failed" },
  "lib/connectors/woocommerce/sync/order-divergence.ts::surfaceWcOrderDivergence": { count: 1, reason: "the divergence record is a read-only report (behind a setting that is off by default) re-derived from the payload on every later delivery of that order; a failed comparison or write is logged and must never fail or delay a delivery whose real work (the import and the refund sync) already committed" },
  "lib/connectors/woocommerce/sync/order-import.ts::importWcOrderOnce": { count: 1, reason: "the park of the invoice whose enqueue failed: its failure is carried (`held` stays false and the failure is thrown next; the order keeps its `salesInvoiceOwedAt` mark, so a redelivery fails until an invoice stands for it)" },
  "lib/connectors/woocommerce/sync/duty-tax-regime-mirror.ts::mirrorIossFromRegime": { count: 1, reason: "the mirrored IOSS number and delivery term are informational columns re-derived from the order's EU VAT stamp on every later import or update, and the failure is logged; the warehouse create reads the stamp and the current shop setting, never these columns, so a failed mirror cannot send a wrong or missing number" },
  "lib/connectors/mintsoft/sync/stock-sync.ts::enqueueAlignmentStockSync": { count: 1, reason: "the WARNING activity write after a failed stock enqueue: the enqueue failure itself is counted (`stockEnqueueFailures`), this only logs it" },
  "lib/connectors/xero/accounts.ts::syncChartOfAccounts": { count: 1, reason: "the best-effort refresh of the imported books lock date after the chart is already stored: refreshXeroBooksLockDate never throws and logs its own failure as a WARNING, so this only guards the settings read in front of it; the chart result is already decided" },
  "lib/accounting.ts::logUnknownAccountingConnector": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/domain/wms/product-sync-dispatch.ts::syncWmsProductBestEffort": { count: 1, reason: "the product editor's fire-and-forget form (after()); the product-sync-marks drain does not use it: it calls syncWmsProductNow, which throws so the product keeps its mark and is retried" },
  "lib/domain/wms/product-sync-dispatch.ts::syncWmsBundleBestEffort": { count: 1, reason: "the product editor's fire-and-forget form (after()); the product-sync-marks drain calls syncWmsProductNow, which throws" },
  "lib/domain/wms/product-sync-dispatch.ts::syncWmsParentBundlesBestEffort": { count: 2, reason: "the product editor's fire-and-forget form (after()); the product-sync-marks drain calls syncWmsProductNow, which throws" },
  "lib/cron-auth.ts::scheduleCronAuthRejectedLog": { count: 2, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/domain/wms/dispatch-sweep-lock.ts::withSweepLockOrSkip": { count: 1, reason: "a failed advisory unlock is logged and the pinned connection is destroyed, which releases the lock; the sweep's own result is already decided" },
  "lib/domain/wms/mutation-audit.ts::recordWmsMutationEvent": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/domain/wms/mutation-audit.ts::recordWmsMutationEvents": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/connectors/xero/auth.ts::readStoredToken": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/connectors/xero/auth.ts::logTenantRefusal": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/connectors/xero/auth.ts::warnNameOnlyGuard": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/connectors/xero/auth.ts::storedTenantAllowed": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/connectors/xero/auth.ts::logStaleRefreshDiscarded": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/connectors/xero/auth.ts::exchangeCodeForTokens": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/connectors/accounting-settlement-probe.ts::reportLostMoneyPostExclusion": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/connectors/woocommerce/sync/invoice-note.ts::recordNoteWritten": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/connectors/woocommerce/sync/refund-sync.ts::applyWcRefund": { count: 1, reason: "the shop stock figure push after a linked return case refund: the refund is committed, and the order sweep pushes the figure again" },
  "lib/domain/sales/refund-service.ts::createSalesOrderRefund": { count: 1, reason: "best-effort logging or notice: a warning written after the refund committed must not fail it" },
  "lib/connectors/woocommerce/sync/refund-sync.ts::recordRefundWithoutReturnWarehouse": { count: 1, reason: "best-effort warning and operator task: the refund is already recorded, so a failed warning write must not turn the sync into a failure whose retry takes the already-created path; the refund_synced line and the readiness check (no default return warehouse) still say it" },
  "lib/connectors/woocommerce/sync/refund-sync.ts::warnIfHistoricalRefund": { count: 1, reason: "the warning-only check after a recorded refund: a failure to run it must not turn a committed refund into a failed sync" },
  "lib/connectors/woocommerce/sync/prestart-refund.ts::noticeHistoricalShopRefund": { count: 1, reason: "warning only, after the refund is committed: it writes its own WARNING activity naming the order and the refund, and every later delivery of the refund asks again" },
  "lib/connectors/woocommerce/sync/refund-sync.ts::logIncompleteRefundRead": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/domain/sales/refund-reservation-release-outbox.ts::processOneRefundReservationReleaseJob": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/domain/wms/order-push-sweep.ts::audit": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/cost-layers.ts::refuseJournaledShipmentRevaluation": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/cost-layers.ts::recordLateCostTransitShare": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/connectors/woocommerce/sync/order-import.ts::recordCustomerAccountMoved": { count: 1, reason: "best-effort warning note: a failed audit write must not decide the run; the order keeps its original customer, and the next delivery re-detects the moved account and writes the note again" },
  "lib/connectors/woocommerce/sync/order-import.ts::recordRepopulationRefused": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/connectors/woocommerce/sync/order-import.ts::noteWcOrderAdmissionRefusal": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/connectors/woocommerce/sync/stock-sync.ts::clampBatchToCurrentStock": { count: 1, reason: "the clamp is a freshness refinement of a quantity the sweep already computed: when the re-read of current stock fails the batch is sent at the pre-clamp quantity (what the push sent before the clamp existed) and the failure is logged and written as a stock_sync_clamp_failed WARNING; the next stock sweep re-pushes every changed quantity, so a briefly high figure is corrected, and failing the batch would withhold the stock push altogether" },
  "lib/connectors/woocommerce/sync/product-sync.ts::pushImsProductToWc": { count: 1, reason: "only the bookkeeping of the outcome failed: the push result itself (success or the failure text) is returned to the caller unchanged, so the failure is still reported by whoever called the push; the failure row is just not stored, and the error is logged. Recording must never turn a push result into a throw" },
  "lib/connectors/woocommerce/sync/product-sync.ts::retryFailedWcProductPushes": { count: 1, reason: "a retry that threw is counted: it was added to `retried` and not to `resolved`, so it is in the returned `remaining` count (retried minus resolved), and its FAILED row stays open and comes due again on its own backoff; one product's throw must not stop the retries of the others" },
  "lib/domain/cart/checkout/staff-notices.ts::noteUnknownPayment": { count: 1, reason: "a payment provider's notification, not a cron run: the notice and the entry that staff were told roll back together and the failure is logged, the answer stays the 404 it would be anyway, so the provider sends the notification again, and the recovery job, whose own call of the same telling counts a failure, tells the unknown reference later" },
  "lib/domain/cart/providers/woo-reference.ts::wooCouponsSource": { count: 1, reason: "the failure IS the result: when the catalogue maps cannot be read, every code the shop has a coupon for is answered 'unsupported', which leaves the quote incomplete and says so to whoever asked. Only the staff test quote builds this source (test-quote.ts); the cart comparison run uses liveCouponsSource, which throws" },
  "lib/domain/cart/comparison/from-wc-order.ts::walk": { count: 1, reason: "a rule column that is not JSON gives no cart label here. For a rule that applies, parseWooRules reads all six adjustment columns and refuses the rule ('adjustment'), so the quote is incomplete and the order is saved as a failure, or as skipped where the coupon line has no record of its rule (no_coupon_type). A rule it leaves out (already over, or used up) can only lose a label: a coupon line without a coupon record is then not told as that rule's, and the order is saved as skipped or failed with its reason" },
  "lib/ops/cron-run.ts::safeWriteCronRunLog": { count: 1, reason: "a failed cron run-log write is logged; the run's class and the HTTP status come from the result, not from the log write" },
  "app/api/cron/delivery-status/route.ts::GET": { count: 1, reason: "the read-sync scheduler coverage guard started in the background is its own monitor and is isolated by design (its failures show in its own notifications)" },
  "lib/connectors/xero/parallel-draft-retirement.ts::retireStrandedParallelDrafts": { count: 2, reason: "an unreadable draft switch before a row, or inside the row's cancel transaction (the locked re-read), stops the sweep with nothing further retired (fail-closed: a row is cancelled only on a successful read of OFF); the rows left stay queued and the next cron run retries them, as the up-front switch read already does" },
  "lib/connectors/xero/payment-poller.ts::processDeltaChunk": { count: 1, reason: "best-effort payment auto-allocation after a payment advanced an order: the reallocation sweep re-attempts unallocated orders every run and reports in its own result" },
  "lib/connectors/xero/payment-reconcile.ts::markPaid": { count: 1, reason: "best-effort payment auto-allocation after a payment advanced an order: the reallocation sweep re-attempts unallocated orders every run and reports in its own result" },
  "lib/connectors/xero/payment-poller.ts::reconcilePartialRemovals": { count: 1, reason: "naming the removed ledger payment is best-effort: the measured amount is recorded without it, and the warning says the payment could not be identified" },
  "lib/connectors/xero/payment-poller.ts::restorePaidAgainOrders": { count: 1, reason: "an unreadable AmountCredited is treated as unknown (null), which keeps the recorded shortfall and reports it: fail-closed, never a silent clear" },
  "lib/connectors/xero/payment-poller.ts::pollXeroPaymentsLocked": { count: 2, reason: "the unreadable-paid-date retry: a second look at documents the first pass already reported in `errors`; counting it again would double-count; and the removal credit note enable-time sync, which is best-effort and warned: it must never hold the cursor (a removal is only credited after the checkpoint)" },
  "lib/connectors/xero/payment-poller.ts::retryStrandedRemovalWithdrawals": { count: 2, reason: "the retry of a blocked removal credit note withdrawal is best effort by design: it runs every poll, a failure for one order is warned and the next poll retries it (the note stays visible and was already reported as blocked); it must not fail or hold the payment poll" },
  "lib/connectors/xero/payment-poller.ts::reportUnreportedHandCredits": { count: 1, reason: "the repeat of a failed hand-credit report is best effort by design: it runs every poll, a failure is warned and the next poll repeats it (the remainder is marked reported only after the report is persisted); it must not fail or hold the payment poll" },
  "lib/connectors/xero/payment-poller.ts::reportStalledPendingChargebacks": { count: 1, reason: "the stalled-wait alert is a visibility aid repeated every poll until it lands (it is written once, only after its activity row persisted); a failure is warned and the next poll tries again, and nothing it reports is changed by it" },
  "lib/domain/accounting/payment-removal-reconciliation.ts::withdrawRemovalCreditNotesBeforeChargeback": { count: 1, reason: "fail-closed: an unreadable credit note setting is read as ON, so the removals are held for the pending chargeback (the held state is inert while the setting is off); nothing is skipped on a read error" },
  "lib/connectors/xero/payment-poller.ts::retryPartialRemovalCreditNotes": { count: 2, reason: "runs once per poll AFTER the checkpoint, by design: a failure is a per-removal WARNING activity retried next poll (capped at five), the outer catch is warned; nothing here may reach result.errors and hold the cursor for every later invoice" },
  "lib/domain/accounting/removal-credit-note-lifecycle.ts::resolve": { count: 1, reason: "a withdrawal that fails unexpectedly is rolled back to its savepoint and returned as BLOCKED in the result, which the caller reports as an ERROR activity and admin alert: the restoration is still recorded and nothing is half-withdrawn" },
  "lib/domain/wms/dispatch-sweep.ts::formatCursorInTimeZone": { count: 1, reason: "an unknown IANA zone falls back to UTC (a defined conservative value)" },
  "lib/connectors/woocommerce/sync/order-import.ts::recordWcPaidTransition": { count: 1, reason: "a total that cannot be read is carried as null and then judged as a mismatch (fail closed)" },
  "lib/connectors/woocommerce/sync/order-import.ts::resolveDirectCreateShortfall": { count: 1, reason: "the direct-create coverage check: its durable marker stays and the marker sweep re-resolves it (listed as best-effort in the PR)" },
  "lib/connectors/woocommerce/sync/order-import.ts::retryPendingWcOrdersWaitingForFx": { count: 1, reason: "a missed stamp only delays the rotation of the pending rows" },
  "lib/connectors/woocommerce/sync/order-import.ts::resolveWcOrderTaxResolution": { count: 1, reason: "an exchange rate that cannot be read gives no wider shipping-tax allowance: the order keeps the ordinary tolerance and is held if it disagrees (fail closed)" },
  "lib/domain/invoice-documents/sweep.ts::refreshStaleInvoiceDocument": { count: 1, reason: "a refresh that failed serves the stored document, which is still valid" },
  "lib/connectors/mintsoft/sync/bundle-sync.ts::syncBundleInternal": { count: 1, reason: "carried: the lookup failure becomes `reconciliation.kind = lookup-failed`, which is written into the maybe-sent error text of the result" },
  "lib/connectors/mintsoft/sync/returns-sync.ts::writeReturnsErrorLog": { count: 1, reason: "fail closed: an erasure state that cannot be determined is treated as erased (`determined = false`), so nothing is written" },
  "lib/security/outbound-write-grant.ts::explicitMintsoftLoginUsername": { count: 1, reason: "a parse or read fallback to a defined conservative value (null, unknown, invalid, unparseable) that is judged downstream, fail closed" },
  "lib/security/outbound-write-grant.ts::explicitMintsoftClientIds": { count: 1, reason: "a parse or read fallback to a defined conservative value (null, unknown, invalid, unparseable) that is judged downstream, fail closed" },
  "lib/connectors/woocommerce/sync/coupon-classification.ts::readStoreCreditContributionRecord": { count: 1, reason: "a parse or read fallback to a defined conservative value (null, unknown, invalid, unparseable) that is judged downstream, fail closed" },
  "lib/connectors/woocommerce/sync/anonymisation-sweep.ts::loadState": { count: 1, reason: "a parse or read fallback to a defined conservative value (null, unknown, invalid, unparseable) that is judged downstream, fail closed" },
  "lib/connectors/woocommerce/sync/eu-vat-invoice-treatment.ts::readRegimeInputOnce": { count: 2, reason: "a parse or read fallback to a defined conservative value (null, unknown, invalid, unparseable) that is judged downstream, fail closed" },
  "lib/connectors/woocommerce/sync/eu-vat-facts.ts::buildEuVatRegimeInputFromSettings": { count: 1, reason: "a parse or read fallback to a defined conservative value (null, unknown, invalid, unparseable) that is judged downstream, fail closed" },
  "lib/ops/readiness-gate-collect.ts::readNewestRehearsal": { count: 1, reason: "a parse or read fallback to a defined conservative value (null, unknown, invalid, unparseable) that is judged downstream, fail closed" },
  "lib/ops/readiness-gate-collect.ts::readApplyReports": { count: 1, reason: "a parse or read fallback to a defined conservative value (null, unknown, invalid, unparseable) that is judged downstream, fail closed" },
  "lib/reconciliation-pack/schedule.ts::classifyChildEnd": { count: 1, reason: "a parse or read fallback to a defined conservative value (null, unknown, invalid, unparseable) that is judged downstream, fail closed" },
  "lib/ops/read-sync-scheduler-guard.ts::schedulerObserverId": { count: 1, reason: "a parse or read fallback to a defined conservative value (null, unknown, invalid, unparseable) that is judged downstream, fail closed" },
  "lib/connectors/mintsoft/producer-seam.ts::mintsoftProducerSeam": { count: 1, reason: "a parse or read fallback to a defined conservative value (null, unknown, invalid, unparseable) that is judged downstream, fail closed" },
  "lib/connectors/woocommerce/producer-seam.ts::wooProducerSeam": { count: 1, reason: "a parse or read fallback to a defined conservative value (null, unknown, invalid, unparseable) that is judged downstream, fail closed" },
  "lib/ops/readiness-gate-collect.ts::collectGateResults": { count: 4, reason: "carried: the read failure is assigned to a variable (unreadable, untrusted, null) that the check evaluates as a failing item" },
  "lib/ops/writers-check.ts::readWritersCheckInputs": { count: 3, reason: "carried: the read failure is assigned to a variable (unreadable, untrusted, null) that the check evaluates as a failing item" },
  "lib/ops/readiness-gate-collect.ts::startNpmScript": { count: 1, reason: "a kill of a process group that already exited" },
  "lib/ops/reconciliation-pack-schedule.ts::finish": { count: 1, reason: "carried: `recorded = false` is part of the result (the mapping fails an unrecorded run), and a result that never came is a start that failed" },
  "lib/ops/reconciliation-pack-schedule.ts::runScheduledReconciliationPack": { count: 1, reason: "carried: `recorded = false` is part of the result (the mapping fails an unrecorded run), and a result that never came is a start that failed" },
  "lib/backup-remote.ts::uploadArtifacts": { count: 1, reason: "cleanup of an orphaned upload: `orphanCleanupSucceeded: false` is carried in the BackupArtifactUploadError that is thrown next" },
  "lib/backup-remote.ts::uploadToSftp": { count: 1, reason: "the directory may already exist" },
  "lib/domain/purchasing/purchase-return.ts::runPurchaseReturnStockFollowUps": { count: 2, reason: "read by the walk through a type import of the return report writer only; the accounting-sync tick runs no stock follow-up. They follow a committed return booked by a person or a scanner" },
  "lib/domain/purchasing/purchase-return.ts::repeatPurchaseReturnStockFollowUps": { count: 1, reason: "read by the walk through a type import of the return report writer only; no cron calls it: it runs on a repeated page submit" },
  "lib/email-outbox.ts::recordUnknownOutcomeOnReference": { count: 2, reason: "the WARNING note (on the purchase order, or for a customer email on the sales order / system log) is written after the row has settled FAILED (the unknown outcome is already recorded on the outbox row, and the drain counts it into `failed`); a failed note write must not reach the row's catch, which would requeue a possibly delivered email. Both catches log the failure to the console" },
  "lib/email-outbox.ts::recordAttempt": { count: 1, reason: "the attempt history is observability only: a failed history write is logged (console.error) and must never change whether, how often or how an email is sent, retried, parked or failed" },
  "lib/email-outbox.ts::recordDeliveredAfterPark": { count: 1, reason: "the note that a copy was delivered after the row was parked is visibility only, written after the settlement was already refused: a failed write is logged (console.error) and must never reach the row's catch, which would change how the email is settled; the parked row itself and its ERROR activity entry already stand and an operator still has to act on it" },
  "lib/email-outbox.ts::processPendingEmailOutbox": { count: 1, reason: "the suppression branch's attempt-history READ: on failure it is logged and the label says no history could be read; the row is settled exactly as before" },
  "lib/email-outbox.ts::proveDelegateIsInMemory": { count: 1, reason: "a refusal may already be on its way out; masking it would report the symptom instead of the finding" },
  "lib/domain/wms/order-push-sweep.ts::runWmsOrderPushSweepCore": { count: 1, reason: "the verification of unapplied amendments: a failed warehouse read or listing leaves the refusal open and re-checked next sweep, and the refusal stays visible on Sync > Exceptions" },
  "lib/domain/wms/order-push-sweep.ts::recordUnbuildableAmendment": { count: 2, reason: "(1) an unreadable warehouse line read is carried as lineChange = UNKNOWN, which is judged as HIGH severity (fail closed); (2) the refused-action record for an unbuildable amendment is an operator trail only: the caller throws the build error next, so the link still fails and is reported, and the link stays due and the record is retried every sweep" },
  "lib/domain/wms/order-push-sweep.ts::mapWarehouseItemsToOrderLines": { count: 1, reason: "a kit line whose pinned recipe cannot be read is \"cannot say\", so the line is not compared (the same rule as the despatch quantity check): it is recorded as IMS would send it, which the amend pass then judges; nothing is decided from the unreadable pin" },
  "lib/domain/wms/order-push-sweep.ts::kitComponentProductIds": { count: 1, reason: "a kit line whose pinned recipe cannot be read names no components: the mapper then treats every unclaimed item as possibly the kit's (cannot say) and the adoption always schedules an amendment, which corrects the warehouse order from its live items" },
  "lib/domain/wms/order-push-sweep.ts::closeUnbuildableAmendment": { count: 1, reason: "closing the standing unbuildable row after the order builds again: a failed close is logged and leaves a stale row that the next sweep closes (the link is due again); the sweep's own outcome is already decided" },
  "lib/fulfillment/external-fulfillment.ts::logQuantityMismatchIfChanged": { count: 1, reason: "the read of the standing refusal row only decides whether the WARNING is repeated: a failed read falls through and LOGS it (flagged standingRowUnreadable), so a failure makes more noise, never less; the refusal itself is returned to the sweep unchanged" },
  "lib/domain/inventory/inventory-snapshot.ts::recordLockActivity": { count: 1, reason: "only the activity rows about the floor lock (duration, half-cap warning, unfenced error), written around or AFTER the snapshot: the run's own result or failure is returned or rethrown unchanged (an unfenced run is thrown as InventorySnapshotLockLostError whether or not the row could be written), and a failed bookkeeping write is logged" },
  "lib/domain/accounting/sync-log-row.ts::createAccountingSyncLogRow": { count: 1, reason: "best effort: the refusal (a throw) follows; the inbox row is only the operator's trail" },
  "lib/domain/accounting/posting-refusal-inbox.ts::guarded": { count: 1, reason: "the refusal itself is already decided and thrown or counted; the inbox bookkeeping failure is reported by activity log or a savepoint-contained counter" },
  "lib/domain/accounting/posting-refusal-inbox.ts::clearAccountingPostingRefusal": { count: 1, reason: "the refusal itself is already decided and thrown or counted; the inbox bookkeeping failure is reported by activity log or a savepoint-contained counter" },
  "lib/db/pinned-advisory-lock.ts::release": { count: 1, reason: "lock or connection cleanup: a failed unlock destroys the connection (which releases every session lock), or the socket is already gone" },
  "lib/db/database-url-schema.mjs::destroyClientSocket": { count: 2, reason: "lock or connection cleanup: a failed unlock destroys the connection (which releases every session lock), or the socket is already gone" },
  "lib/connectors/xero/payment-write-lock.ts::withPaymentWriteLockOrSkip": { count: 1, reason: "lock or connection cleanup: a failed unlock destroys the connection (which releases every session lock), or the socket is already gone" },
  "lib/connectors/woocommerce/sync/first-import-lock.ts::acquireWcFirstImportLock": { count: 1, reason: "lock or connection cleanup: a failed unlock destroys the connection (which releases every session lock), or the socket is already gone" },
  "lib/connectors/woocommerce/sync/erasure-sweep-lease.ts::tryAcquireWcErasureSweepLease": { count: 1, reason: "lock or connection cleanup: a failed unlock destroys the connection (which releases every session lock), or the socket is already gone" },
  "lib/db/post-remote-persist.ts::writeStderrLine": { count: 1, reason: "last-resort reporter fallback" },
  "lib/db/post-remote-persist.ts::reportUnrecordedRemoteWrite": { count: 2, reason: "the last-resort reporter must never throw: it falls back, and there is nothing left to try" },
  "lib/domain/accounting/back-reference-sweep.ts::warnAndDefer": { count: 1, reason: "the row can legitimately be gone (retention, a connector switch): nothing to record and nothing to retry" },
  "lib/domain/accounting/back-reference-sweep.ts::repairAccountingBackReferences": { count: 3, reason: "the rotating cursor could not be read or saved (the sweep restarts from the oldest row) and a follow-up enqueue deferred to the next sweep with an activity-log entry; the row stays PENDING" },
  "lib/connectors/woocommerce/sync/invoice-note.ts::pushInvoiceNoteToWc": { count: 1, reason: "the invoice-URL settings read is non-critical: a missing URL ends the push as nothing to write" },
  "lib/domain/accounting/invoice-payment-enqueue.ts::registerInvoicePaymentWithLedger": { count: 2, reason: "o3d-2gv2g LOW-6: the second only reads whether the held-behind-a-delete notice was already written; unreadable, the notice is written again (visible, never lost). The first: the callers prove the obligation is on record afterwards (`registerReceiptAndProveObligation` throws ReceiptRegistrationNotRecorded, which keeps the order in the pending-FX retry queue and is counted by the fx-rates and wc-reconcile mappings); this entry is also written as a durable ERROR activity (`invoice_payment_not_queued`)" },
  "lib/domain/incumbent-evidence/record.ts::recordWcIncumbentEvidence": { count: 1, reason: "never throws into the import; the unrecorded evidence is reported as `unrecorded: true`" },
  "lib/domain/incumbent-evidence/record.ts::startWcIncumbentEvidence": { count: 1, reason: "never throws into the import" },
  "lib/domain/inventory/invariants.ts::collectDisproportionateCommittedKitFindings": { count: 1, reason: "reported as an invariant finding, not judged against the current graph" },
  "lib/domain/wms/dispatch-sweep.ts::settleOrderLevelVerify": { count: 1, reason: "carried: an unverifiable storefront order becomes `verified: false`, which holds the link" },
  "lib/domain/wms/dispatch-sweep.ts::reconcileSplitOrder": { count: 1, reason: "carried: an unverifiable pre-cutover part becomes `verified: false`, which leaves the order pending" },
  "lib/domain/wms/dispatch-sweep.ts::processOne": { count: 3, reason: "a withdrawal park, the operator row for a WMS-terminal order, or the refused-action record that did not commit leaves the link a candidate again and HOLDS the read watermark (passClean = false; read-sync liveness watches it)" },
  "lib/domain/wms/dispatch-sweep.ts::runWmsDispatchSweepCore": { count: 6, reason: "bookkeeping around a decision the sweep already made (the split probe stops further probes and holds coverage; the recency stamp, the drift report and the unresolved streak are advisory; a failed quarantine leaves the link counted unresolved; a control probe that failed is treated as no evidence); each either holds the read watermark or leaves the link unresolved and re-examined" },
  "lib/currencies/fx-refresh.ts::warnIfAeliaUpdateIsOld": { count: 1, reason: "the old-Aelia-update warning: the rates are already stored and the refresh succeeded, so a warning that cannot be written must not answer as a failed refresh; the next run warns again while the update stays old, and the health check judges the same age on its own" },
  "lib/domain/wms/systemic-failure.ts::runSystemicPass": { count: 3, reason: "the circuit breaker fails TOWARD the previous behaviour and never throws into the sweep it protects: an unreadable counter (the first catch) isolates per record, a verdict that cannot be saved (second) is not acted on and isolates per record, and a failed announcement (third) clears the incident marker so the next pass retries it; the sweep's own failed run (its failed attempts, `systemicSuppressed`) is what the cron reads, and the fallback is reported through onDegraded to the sweep's error log" },
  "lib/domain/wms/dispatch-sweep.ts::parkWithdrawn": { count: 1, reason: "alerting or audit after the park or quarantine already committed; the link state is the durable record" },
  "lib/domain/wms/dispatch-sweep.ts::escalateScopeMismatch": { count: 1, reason: "alerting or audit after the set-aside already committed (the compare-and-set on the link is the durable record and the link is on Sync > Exceptions); the failure is logged and the escalation is reported as made" },
  "lib/domain/wms/dispatch-sweep.ts::quarantineUnresolved": { count: 1, reason: "alerting or audit after the park or quarantine already committed; the link state is the durable record" },
  "lib/domain/wms/dispatch-sweep.ts::probeControlLinks": { count: 1, reason: "counted as probed-but-unresolved, which is the evidence wanted" },
  "lib/fulfillment/external-fulfillment.ts::applyExternalFulfillment": { count: 1, reason: "a not-ready despatch notice that could not be written (`noticesPersisted` stays false)" },
  "lib/fulfillment/external-fulfillment.ts::warnDespatchRecordFailed": { count: 1, reason: "the WARNING that a warehouse despatch record could not be written is itself advisory and runs after the despatch committed: if the activity log is also down the failure is logged to the console, and the no-refund close keeps refusing the order (fail closed) until a later poll writes the record" },
  "lib/fulfillment/pre-fulfilment-reallocation.ts::deferFailedMarker": { count: 1, reason: "the failed marker stays pending and the marker sweep retries it next run" },
  "lib/connectors/woocommerce/webhooks.ts::logInitialImportPendingSkip": { count: 1, reason: "a webhook delivery or its inbox bookkeeping, not a cron run: the sender retries and the reconcile cron repairs; the failure is logged" },
  "lib/connectors/woocommerce/webhooks.ts::logWcOrderWebhookNotAdmitted": { count: 1, reason: "a webhook delivery or its inbox bookkeeping, not a cron run: the sender retries and the reconcile cron repairs; the failure is logged" },
  "lib/connectors/woocommerce/webhooks.ts::handleOrderWebhook": { count: 1, reason: "a webhook delivery or its inbox bookkeeping, not a cron run: the sender retries and the reconcile cron repairs; the failure is logged" },
  "lib/connectors/woocommerce/webhooks.ts::refuseNonBoundStoreDelivery": { count: 2, reason: "a webhook delivery or its inbox bookkeeping, not a cron run: the sender retries and the reconcile cron repairs; the failure is logged" },
  "lib/jobs/shopping/process-shopping-webhook-events.ts::staleClaim": { count: 1, reason: "a webhook delivery or its inbox bookkeeping, not a cron run: the sender retries and the reconcile cron repairs; the failure is logged" },
  "lib/domain/invoice-documents/ims/after-posting.ts::makeImsCreditNoteAfterPosting": { count: 1, reason: "runs AFTER Xero has accepted the credit note and must not fail its follow-ups: the failure is written as a WARNING activity entry on the order, and the invoice_documents job takes the credit note up again (selected by when it was posted)" },
  "lib/accounting-fx-revaluation.ts::runArApFxRevaluation": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
  "lib/connectors/xero/tax-rate-drift-sweeper.ts::runXeroTaxRateDriftSweep": { count: 1, reason: "best-effort logging or notice: a warning or audit write that failed must not decide the run; the state it describes is recorded elsewhere" },
}

const isRepoSource = (file: string): boolean => Boolean(file) && !file.includes('node_modules') && !file.includes('/app/generated/') && !file.endsWith('.d.ts')

test('every catch clause in the module graph of a cron route reports its failure or is justified (a swallowed failure answers 200)', () => {
  const configPath = path.resolve('tsconfig.json')
  const config = ts.readConfigFile(configPath, ts.sys.readFile)
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(configPath))
  const routes = parsed.fileNames.filter((file) => /app\/api\/cron\/.*route\.ts$/.test(file))
  const program = ts.createProgram(routes, parsed.options)
  const seen = new Map<string, number>()
  const queue: Array<[string, number]> = routes.map((route) => [route, 0])
  while (queue.length > 0) {
    const [file, depth] = queue.shift()!
    if (seen.has(file) && seen.get(file)! <= depth) continue
    seen.set(file, depth)
    if (depth >= 2) continue
    const source = program.getSourceFile(file)
    if (!source) continue
    const visit = (node: ts.Node): void => {
      let specifier: string | null = null
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) specifier = node.moduleSpecifier.text
      else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) specifier = node.arguments[0].text
      if (specifier && !specifier.startsWith('node:')) {
        const resolved = ts.resolveModuleName(specifier, file, parsed.options, ts.sys).resolvedModule?.resolvedFileName
        if (resolved && isRepoSource(resolved) && !resolved.includes('/tests/')) queue.push([resolved, depth + 1])
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }

  const flagged = new Map<string, number>()
  let catches = 0
  let scanned = 0
  for (const [file] of seen) {
    if (file.includes('/app/actions/')) continue
    const source = program.getSourceFile(file)!
    scanned++
    const text = (node: ts.Node): string => node.getText(source)
    const reports = (body: ts.Node): boolean => {
      let found = false
      const visit = (node: ts.Node): void => {
        if (found) return
        if (ts.isThrowStatement(node) || ts.isReturnStatement(node)) { found = true; return }
        if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.EqualsToken || node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken)) {
          if (FAILURE_LIKE.test(text(node.left))) { found = true; return }
          let hit = false
          const inner = (child: ts.Node): void => {
            if ((ts.isPropertyAssignment(child) || ts.isShorthandPropertyAssignment(child)) && FAILURE_LIKE.test(text(child.name))) hit = true
            ts.forEachChild(child, inner)
          }
          inner(node.right)
          if (hit) { found = true; return }
        }
        if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && node.operator === ts.SyntaxKind.PlusPlusToken && FAILURE_LIKE.test(text(node.operand))) { found = true; return }
        if (ts.isCallExpression(node)) {
          const callee = text(node.expression)
          if (/\.push$/.test(callee) && FAILURE_LIKE.test(callee)) { found = true; return }
          if (!/^console\./.test(callee) && !/logActivity|logger|warn/i.test(callee) && FAILURE_LIKE.test(callee.split('.').pop()!)) { found = true; return }
        }
        ts.forEachChild(node, visit)
      }
      visit(body)
      return found
    }
    const stack: string[] = []
    const nameOf = (node: ts.Node): string | null => {
      if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) return text(node.name)
      if (ts.isVariableDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) return text(node.name)
      if (ts.isPropertyAssignment(node) && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) return text(node.name)
      return null
    }
    const visit = (node: ts.Node): void => {
      const name = nameOf(node)
      if (name) stack.push(name)
      if (ts.isCatchClause(node)) {
        catches++
        if (!reports(node.block)) {
          const key = `${path.relative('.', file)}::${stack.at(-1) ?? '(module)'}`
          flagged.set(key, (flagged.get(key) ?? 0) + 1)
        }
      }
      ts.forEachChild(node, visit)
      if (name) stack.pop()
    }
    visit(source)
  }
  assert.ok(scanned > 100 && catches > 300, `the module graph was read (${scanned} files, ${catches} catch clauses), so the test is not vacuous`)
  const problems: string[] = []
  for (const [key, count] of flagged) {
    const justified = JUSTIFIED[key]
    if (!justified) problems.push(`${key}: ${count} catch clause(s) swallow a failure: count it into the result (and the mapping) or justify it in JUSTIFIED`)
    else if (justified.count !== count) problems.push(`${key}: ${count} swallowing catch clause(s), justified for ${justified.count}: justify the new one or fold it into the result`)
  }
  for (const key of Object.keys(JUSTIFIED)) if (!flagged.has(key)) problems.push(`${key}: justified but no longer swallows a failure (remove the entry)`)
  assert.deepEqual(problems, [], `\n${problems.join('\n')}`)
})
