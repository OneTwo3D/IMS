import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { logActivity, logActivityPersisted } from '@/lib/activity-log'
import { compactableShoppingWebhookEventWhere } from '@/lib/connectors/shopping-webhook-retention'
import { alignmentDryRunEvidenceQuery } from '@/lib/domain/wms/alignment-dry-run'
import {
  UNRESOLVED_BACK_REFERENCE_EVIDENCE_WHERE,
  backReferenceEvidenceTombstone,
} from '@/lib/domain/accounting/back-reference-sweep'
import { retainedPayloadEvidence } from '@/lib/domain/accounting/retained-payload-evidence'
import { isJournalPayloadSyncType, summariseAccountNets } from '@/lib/domain/accounting/journal-account-nets'
import { followUpObligationsOwedBy } from '@/lib/domain/accounting/compacted-followup-loss'
import { POSTABLE_ACCOUNTING_SYNC_STATUSES } from '@/lib/domain/accounting/postable-sync-statuses'
import { WC_REFUND_PARK_RECOVERED_ACTION, WC_REFUND_PARK_VERIFICATION_MIGRATION } from '@/lib/domain/sales/refund-park-recovery'
import { openWcCompletionRefusalRowSql, openWcHandLinkedStatusRowSql, openWcOrderEditDriftRowSql, pendingAdmissionRefusalRowSql, recoveryAccusedRowSql, unresolvedWcOrderRowSql } from '@/lib/domain/sales/wc-sync-row-families'
import { EXTERNAL_DOCUMENT_EVIDENCE_WHERE } from '@/lib/domain/accounting/external-document-evidence'
import { requeueableRecordEvidenceWhere } from '@/lib/domain/accounting/requeueable-record-evidence'
import { ledgerStanding, namesADocument } from '@/lib/domain/accounting/ledger-standing'
import { invoiceRowTombstonePayload, POSTED_INVOICE_RECORD_WHERE, postedInvoicePayloadProjection } from '@/lib/domain/sales/posted-invoice-tax-codes'
import { REMOTE_MONEY_EVIDENCE_TYPES } from '@/lib/domain/accounting/remote-money-evidence'
import { UNRESOLVED_ABANDONED_CLAIM_WHERE } from '@/lib/domain/accounting/unresolved-abandoned-claim'
import { acknowledgeStopNotice, compactOutboundShadowWrites, newShadowRetentionReport } from '@/lib/domain/outbound-shadow/retention'
import {
  compactableInboundEventWhere,
  inboundEventCompactionData,
  receiptEventCompactionData,
} from '@/lib/domain/wms/inbound-event-retention'
import { failAbandonedAsnCreateJobs } from '@/lib/domain/wms/abandoned-asn-create-job'

/**
 * Rows read per page by the back-reference evidence compaction (o3d-bqw7 r2). Small on purpose: the
 * population is the unresolved-posted backlog, not the history, and each page is fully consumed
 * before the next is read.
 */
const BACK_REFERENCE_EVIDENCE_COMPACTION_PAGE_SIZE = 100

/** How long the text and delivery history of a scanner notification is kept. */
const PUSH_HISTORY_MS = 30 * 24 * 60 * 60_000

/**
 * Hard ceiling on rows this compaction touches in ONE run (o3d-bqw7 r3).
 *
 * It is the only PER-ROW loop in the purge — every sibling compaction below is a single bulk
 * statement whose cost the database bounds for us — and its page loop reads from the head until the
 * predicate is empty. That is fine for the steady state (a day's worth of rows crossing the cutoff)
 * and unbounded for the states that are not steady: the first run after this shipped, a connector
 * reconnected after months of unswept rows, a retention period shortened by an operator. Those cost
 * one statement per row, in a nightly job that holds a connection while it runs.
 *
 * Capping it costs nothing, because the work is RESUMABLE by construction: every compacted row
 * leaves the predicate for good (`backReferenceEvidenceCompactedAt` is no longer null), so the next
 * run continues from where this one stopped rather than repeating it. The bound is on the run, not
 * on the backlog.
 */
const BACK_REFERENCE_EVIDENCE_COMPACTION_MAX_ROWS = 5_000

const RETENTION_KEYS = [
  'retention_sales_orders_months',
  'retention_purchase_orders_months',
  'retention_customers_months',
  'retention_stock_movements_months',
  'retention_sync_logs_months',
  'retention_webhook_events_months',
  'retention_wms_events_months',
  'retention_wms_sync_jobs_months',
] as const

const DEFAULTS: Record<string, number> = {
  retention_sales_orders_months: 0,
  retention_purchase_orders_months: 0,
  retention_customers_months: 0,
  retention_stock_movements_months: 0,
  retention_sync_logs_months: 6,
  // o3d-ahk: COMPACT succeeded shopping-webhook-inbox rows after N months — clear the bulky payloadJson
  // to reclaim storage while KEEPING the (connector, resource, payloadHash) row as an idempotency
  // tombstone (deleting it would let a redelivered/replayed old payload reprocess). Default 3 months.
  // Only PROCESSED rows are compacted; DEAD_LETTER (failed, unresolved) and PENDING/FAILED (undelivered)
  // are left fully intact for investigation/replay.
  retention_webhook_events_months: 3,
  // q66in.7.4: COMPACT resolved rows in the two inbound WMS event tables (wms_inbound_receipt_events,
  // wms_webhook_events) after N months. Same 3-month default and the same compact-don't-delete rule
  // as the shopping inbox above: the row is an idempotency tombstone, so only its payload expires,
  // and only once the event has RESOLVED. See lib/domain/wms/inbound-event-retention.ts.
  retention_wms_events_months: 3,
  // q66in.7.4: DELETE finished WMS sync jobs after N months — which cascades their wms_sync_logs
  // lines (the FK is ON DELETE CASCADE), the table the issue named as growing unbounded. Twelve
  // months, deliberately: WmsMutationEvent — the audit-grade mutation timeline — keeps a full year
  // and correlates to a run through its free-string `jobId`, so a shorter window here would leave
  // the timeline pointing at runs that no longer exist. Tune this DOWN only together with
  // WMS_MUTATION_EVENT_RETENTION_DAYS.
  retention_wms_sync_jobs_months: 12,
}

/**
 * The configured shopping-inbox window, in months (0 = compaction off).
 *
 * Exported for the operator notice on Settings > System > Data Retention, which has to state how many
 * payloads the WooCommerce order hold is keeping alive PAST this window (o3d-j7y4, Codex r19 MEDIUM).
 * Reading it from here rather than restating the key and its default is what stops the notice
 * describing a window the purge is not using.
 */
export async function getWebhookEventRetentionMonths(): Promise<number> {
  const settings = await getRetentionSettings()
  return settings.retention_webhook_events_months
}

async function getRetentionSettings(): Promise<Record<string, number>> {
  const rows = await db.setting.findMany({
    where: { key: { in: [...RETENTION_KEYS] } },
  })
  const result: Record<string, number> = {}
  for (const key of RETENTION_KEYS) {
    const row = rows.find((r) => r.key === key)
    const parsed = row ? Number.parseInt(row.value, 10) : DEFAULTS[key]
    result[key] = Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULTS[key]
  }
  return result
}

/** Exported alongside {@link getWebhookEventRetentionMonths}, for the same reason. */
export function monthsAgo(months: number): Date {
  const d = new Date()
  d.setMonth(d.getMonth() - months)
  return d
}

/**
 * TRUE for a `shopping_sync_logs` row the recovery witness names and retention must therefore keep.
 *
 * Until the migration's checks have passed (recorded by the verification runner) every witnessed row is kept.
 * After that only the rows check 7 would ACCUSE are kept: a witnessed row now shaped or stamped as a held
 * invoice. Check 7 drives from this table, so deleting such a row would turn a real accusation into zero; a clean
 * witnessed row has nothing left to prove and expires by age. A verification run that fails removes the pass,
 * which restores the full protection.
 */
export function recoveryWitnessRetainsRowSql(): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1
      FROM "activity_logs"
     WHERE "activity_logs".action = ${WC_REFUND_PARK_RECOVERED_ACTION}
       AND "activity_logs".metadata->>'shoppingSyncLogId' = "shopping_sync_logs".id
       AND (
             NOT EXISTS (
               SELECT 1
                 FROM "migration_verification_passes"
                WHERE "migration_verification_passes"."migration_name" = ${WC_REFUND_PARK_VERIFICATION_MIGRATION}
             )
          OR ${recoveryAccusedRowSql()}
       )
  )`
}

/**
 * Purge or archive expired data based on retention settings.
 * - Sync logs & stock movements: hard-deleted
 * - Sales orders, purchase orders, customers: soft-archived (archived = true)
 * Call on a daily schedule via /api/cron/activity-cleanup.
 *
 * THIS PASS ARCHIVES; IT ERASES NO PERSONAL DATA. An archived order or customer is only hidden from lists: every name, address and email on it survives. The
 * erasure of personal data is a separate act (lib/domain/erasure), triggered by a WooCommerce anonymisation that IMS mirrors, or by an operator's GDPR
 * Anonymise. By owner ruling there is no separate IMS erasure schedule: IMS erases when WooCommerce does. Nothing here may be read as a data lifecycle for
 * personal data, and nothing here may be turned into an anonymise-by-age without that ruling being changed.
 */
export async function purgeExpiredData(): Promise<{
  syncLogsDeleted: number
  /** Resolved inbound WMS event rows whose payload was cleared, keeping the idempotency tombstone (q66in.7.4). */
  wmsInboundEventsCompacted: number
  /** ASN_CREATE runs left RUNNING by a run that never finished, marked FAILED (history only). */
  wmsAsnCreateJobsAbandoned: number
  /** Finished WMS sync jobs deleted; their wms_sync_logs lines go with them by FK cascade (q66in.7.4). */
  wmsSyncJobsDeleted: number
  /** Outbound shadow records COMPACTED (never deleted), 6 months after their destination's writes were first seen live. */
  outboundShadowWritesCompacted: number
  /** Failures of that compaction (recorded in the activity log); a failure never stops the rest of the run. */
  outboundShadowCompactionFailures: number
  /**
   * Expired-but-unresolved accounting sync rows reduced to an attribution-only tombstone: unresolved
   * back-reference evidence (o3d-9kek) and unresolved abandoned claims (o3d-nepa). One counter for
   * both because it is one write producing one tombstone shape; the two differ only in which
   * question keeps the row.
   */
  backReferenceEvidenceCompacted: number
  /**
   * Journal rows (o3d-oyur) LEFT WHOLE because their payload could not be summarised into the per-account
   * net the posting proof needs, so dropping it would have made them unprovable for no reason: payload
   * kept, reported here and in the cleanup activity row. They stay eligible and are retried every run.
   */
  backReferenceEvidenceKeptUnsummarisable: number
  stockMovementsDeleted: number
  webhookEventsCompacted: number
  salesOrdersArchived: number
  purchaseOrdersArchived: number
  customersArchived: number
}> {
  const settings = await getRetentionSettings()
  let syncLogsDeleted = 0
  let wmsInboundEventsCompacted = 0
  let wmsSyncJobsDeleted = 0
  let wmsAsnCreateJobsAbandoned = 0
  let outboundShadowWritesCompacted = 0
  let outboundShadowCompactionFailures = 0
  let backReferenceEvidenceCompacted = 0
  let backReferenceEvidenceKeptUnsummarisable = 0
  const unsummarisableSyncLogIds: string[] = []
  let stockMovementsDeleted = 0
  let webhookEventsCompacted = 0
  let salesOrdersArchived = 0
  let purchaseOrdersArchived = 0
  let customersArchived = 0

  // Sync logs — hard delete
  const syncMonths = settings.retention_sync_logs_months
  if (syncMonths > 0) {
    const cutoff = monthsAgo(syncMonths)
    // Read once, before either pass: a mark set after it is harmless because no path sets one on a finished refund and then queues an already posted journal (requeueable-record-evidence.ts).
    const requeueableWhere = await requeueableRecordEvidenceWhere(db)
    const [wc, acct] = await Promise.all([
      // RAW, AND NOT A `deleteMany`, FOR ONE REASON (o3d-xnwu r15, Codex HIGH): the second exemption
      // below is a fact held in ANOTHER TABLE, and Prisma cannot express it. Reading the witness ids
      // first and passing `id: { notIn: [...] }` would work almost always and lose exactly the case
      // this exists for: a park recovered between the read and the DELETE has an OLD `createdAt`, so
      // it is in scope of the very sweep that just decided it was not protected. A check whose
      // evidence a cron can delete in a race is not a check either. `NOT EXISTS` is evaluated by the
      // same statement that deletes, so there is no window.
      //
      // o3d-w00 / o3d-iup / o3d-7yf: never retention-delete an UNRESOLVED WooCommerce refund park
      // (PENDING/FAILED amount-mismatch or QUARANTINED monetary-only). Each is a refund whose money
      // already left the business but has no SalesOrderRefund / credit note yet; deleting it erases the
      // only record of an unaccounted refund and defeats the deletion/rebind guards that rely on it.
      // It must persist until an operator resolves it (which flips it to SYNCED, after which it expires
      // normally). Now that upsertRefundPark dedups parks to one row per refund, excluding PENDING/
      // FAILED no longer risks the unbounded growth that scoped this to QUARANTINED before. entityId
      // IS NOT NULL also skips the entity-less missing-FX queue rows.
      //
      // AND o3d-xnwu r15 — NEVER DELETE A ROW THE RECOVERY WITNESS ACCUSES. Round 14 made the
      // `wc_refund_park_recovered` activity entry durable: written in the recovery's own transaction
      // and exempt from activity-log retention, so check 7 of the 20260822120000 verification can
      // still see that a park recovery once acted on a row. IT IS A JOIN, AND A JOIN NEEDS BOTH
      // SIDES. The row itself was left unprotected the moment it stopped being an active park —
      // which is precisely the documented damage sequence: the predecessor rewrites the recovered
      // row as a held invoice, the ordinary release path settles it to SYNCED, and from then on
      // its ORIGINAL `createdAt` (six months by default, and the park may already have been old
      // when it was recovered) expires it here. verify.sql's check 7 drives FROM this table and
      // uses the witness only in an EXISTS subquery, so a deleted row is not an accusation with
      // half its evidence missing — it is ZERO VIOLATIONS. The cutover proceeds, the accounting
      // payload is gone, and the one row that proved it was destroyed by this statement.
      //
      // THE ROW IS EXEMPTED RATHER THAN THE EVIDENCE BEING MOVED INTO THE WITNESS, and that choice
      // has a price, stated here rather than discovered later. The accusation check 7 makes is
      // about the row's CURRENT state — "a row a recovery once acted on is NOW shaped or stamped as
      // a held sales invoice" — and no entry written at recovery time can carry a fact about a
      // write that had not happened yet. The alternative Codex offers, treating an ABSENT
      // witness-referenced row as an incident, is a false-positive engine: a legitimately recovered
      // park settles to SYNCED and expires by age like anything else, so on any installation older
      // than the retention period it would fail the cutover over healthy history — the one outcome
      // this file's own comments call a cutover outage. So the row is kept.
      //
      // WHAT THAT COSTS, AND WHAT BOUNDS IT. Until the migration's verification has passed, these
      // rows outlive the retention period the settings UI promises. The exemption is bounded by that
      // pass: `scripts/run-migration-verifications.mjs` records it in `migration_verification_passes`
      // once every check of the migration returned zero (check 7 included), and the NOT EXISTS below
      // then protects only the witnessed rows check 7 would accuse (see `recoveryAccusedRowSql`);
      // a clean one expires by age like any other settled row. Check 7 cannot report a deleted row,
      // so an accused row must never be deleted, and that is what the narrowed exemption guarantees.
      // A later verification run that FAILS removes the record, so the full protection comes back. The set is bounded by MANUAL OPERATOR RECOVERIES, which are rare.
      // components/settings/data-retention.tsx says so.
      db.$queryRaw<Array<{ count: number }>>`
        WITH deleted AS (
          DELETE FROM "shopping_sync_logs"
           WHERE "createdAt" < ${cutoff}
             -- o3d-272i: the exemption is the SHARED predicate, rendered as SQL by the module that
             -- also renders the Prisma one, not a hand-written fourth copy of it standing beside a
             -- helper it cannot call. It keeps exactly the set it kept before — an unresolved
             -- WooCommerce row that names an IMS order, refund park or held sales invoice — and now
             -- says so by asking the row's own recordKind column, so a family added to this table
             -- later has to claim the exemption rather than inherit it.
             --
             -- o3d-272i r3 (Codex MEDIUM): THIS IS THE ONE READER THAT NEGATES THE SHARED RULE,
             -- and negation is where a three-valued predicate stops meaning what it reads as
             -- meaning. recordKind is NULLABLE, so an UNSTAMPED row answers UNKNOWN to the
             -- predicate -- and NOT UNKNOWN is UNKNOWN, so the row would be in neither the exempt
             -- set nor the deletable one. HERE that means silently exempt from retention forever:
             -- the row the shared module says belongs to no family would inherit the families'
             -- protection from deletion.
             --
             -- THE FIX IS NOT LOCAL. unresolvedWcOrderRowSql() renders COALESCE((...), FALSE), so
             -- the fragment is two-valued and this negation is its exact complement. Nothing is
             -- added here on top of it, deliberately: an IS NOT TRUE at this call site would
             -- protect this DELETE and no future one, and the next reader would write the obvious
             -- negation and be wrong again with nothing in the tree to say so.
             AND NOT (${unresolvedWcOrderRowSql()})
             -- A PENDING admission-refusal row is an order's only record (no entityId: IMS never
             -- created it), and the drain that keeps it young only runs while sync is on. Never
             -- deleted by age while PENDING; a resolved one (SYNCED) expires like any other row.
             AND NOT (${pendingAdmissionRefusalRowSql()})
             -- An OPEN (QUARANTINED) refused WooCommerce completion is the order's only record (the delivery was acknowledged); kept while open.
             AND NOT (${openWcCompletionRefusalRowSql()})
             -- An open "order edited in WooCommerce after import" row is an operator's exception that nothing re-reads
             -- until the order changes again, so it is kept until it is resolved (the row is then deleted, not aged).
             AND NOT (${openWcOrderEditDriftRowSql()})
             -- An open cancellation/withdrawal on a hand-linked order stays until the operator dismisses it.
             AND NOT (${openWcHandLinkedStatusRowSql()})
             AND NOT ${recoveryWitnessRetainsRowSql()}
          RETURNING 1
        )
        SELECT COUNT(*)::int AS count FROM deleted
      `,
      // o3d-nepa / o3d-y14: age alone NEVER expires accounting work that can still be posted.
      //
      // A PENDING, PROCESSING or FAILED row is not a log of something that happened — it is an
      // UNFINISHED JOB carrying the payload a worker will post from. Deleting one does not merely
      // lose an audit trail:
      //
      // o3d-nepa, THE ACTUAL P1: age alone never expires accounting work that CAN STILL BE POSTED.
      // A PENDING, PROCESSING or FAILED row is not a log of something that happened — it is an
      // UNFINISHED JOB carrying the payload a worker will post from, and both processors read the
      // row and its payload BEFORE they conditionally claim it, so a worker can be holding the
      // payload in memory while retention removes the row underneath it. The remote call still
      // happens and nothing is left to record that it did. The hard-delete guard counts the same
      // statuses (o3d-sref; o3d-ju8t: FAILED does NOT prove nothing was posted), so a deleted row
      // reads as zero and the order becomes hard-deletable with a document standing in the ledger.
      //
      // An earlier revision of this branch exempted PROCESSING rows from deletion and was REVERTED,
      // on the grounds that retaining the full row — payload included, holding customer names,
      // emails and financial lines — contradicts the retention period the settings UI promises.
      // That objection is answered by fixing the PROMISE rather than the data, because there is no
      // version of this that keeps both: a compacted payload cannot be posted, so retaining
      // unfinished work WHOLE is the only shape that works. What is retained is bounded by the
      // OUTSTANDING WORK BACKLOG — visible and actionable on the failed-sync dashboard — not by
      // history: every row leaves this exemption the moment it reaches SYNCED or CANCELLED and is
      // then expired by age normally. components/settings/data-retention.tsx says so.
      //
      // THE STATUS LIST IS THE SHARED CONSTANT, NOT A LOCAL COPY. o3d-nepa and PR #618 (o3d-y14,
      // branch o3d-y14-backfill-safety) introduced postable-sync-statuses.ts byte for byte
      // identically, so the two landed as the same add. BOTH READERS ARE NOW IN THE TREE: #618's
      // `applyWcCouponCorrection` counts these statuses under the sales-order row lock and declines
      // to correct an order that has any, because a queued payload is a SNAPSHOT built from the
      // pre-correction amount. Deleting the row by age would turn that decided fact into a false
      // one — the backfill would count zero, permanently stamp the order as corrected, and the
      // worker would still post the understated invoice. That is the same set this delete refuses
      // to touch, and if the two ever drift the hole reopens silently, which is the whole reason
      // neither side spells the statuses out.
      //
      // So the exemption is keyed on the SHARED constant both readers use — if the two sets ever
      // drift the hole reopens silently, which is why neither side spells the statuses out.
      //
      // AN EARLIER REVISION of this branch exempted PROCESSING only, and was reverted on the
      // grounds that retaining whole rows contradicts the retention period the settings UI
      // promises. That objection is answered by fixing the PROMISE rather than the data, because
      // there is no version of this that keeps both: a compacted payload cannot be posted, so
      // retaining unfinished work whole is the only shape that works. What is retained is bounded
      // by the OUTSTANDING WORK BACKLOG (visible and actionable on the failed-sync dashboard), not
      // by history — every row leaves the exemption the moment it reaches SYNCED or CANCELLED, and
      // is then expired by age normally. components/settings/data-retention.tsx says so.
      // o3d-9kek: what this ALSO does not delete is UNRESOLVED BACK-REFERENCE EVIDENCE — a posted row
      // whose repair sweep has not reached a verdict on it. Deleting one of those does not just
      // lose an audit trail: deleting a COMPETING sibling turns an ambiguity the sweep was
      // refusing to guess at into an apparent certainty (one unlinked bill, one surviving
      // claimant), and the sweep then attributes an external id whose competitor it can no longer
      // see. Nothing downstream can detect that, because the surviving state is genuinely
      // indistinguishable from an unambiguous one.
      //
      // Those rows are COMPACTED instead (below), not exempted. An earlier revision of this branch
      // exempted them outright and called it bounded because "the sweep stamps every row it
      // settles". It is not bounded: a permanently ambiguous row is never stamped by design, a
      // disconnected or retired connector's rows are never swept at all, so
      // full payloads — customer names, emails, addresses, financial lines — could outlive the
      // configured retention period indefinitely. That is the same defect as the reverted
      // PROCESSING exemption above, and it is fixed the same way the o3d-nepa note prescribes: a
      // compacted tombstone carrying only what a later reader must be able to see.
      //
      // o3d-nepa: and what it does not delete EITHER is a row whose existence is the only local
      // guard against moving the same money in the ledger twice — a registered INVOICE_PAYMENT, an
      // applied PURCHASE_CREDIT_NOTE_ALLOCATION, a sent BILL_PAYMENT. Those guards do not fail when
      // their evidence is deleted; they answer "nothing has been sent" and mean it, and Xero's
      // idempotency key expired six minutes after the original call, so nothing remote catches the
      // second one. The back-reference clause above does not cover them: it requires an
      // externalTransactionId AND one of the four DOCUMENT types, and the harm here comes from
      // FOLLOW-UP types whose row matters whatever their status. See remote-money-evidence.ts for
      // the three readers and for why this is not compaction (yet).
      //
      // o3d-nepa, THE OTHER HALF: AGE IS NOT EVIDENCE THAT A THING IS FINISHED. The status clause
      // releases a row the moment it is no longer postable, which leaves TWO deletable statuses —
      // and only one of them is an outcome. SYNCED is: the call was made and the ledger answered.
      // CANCELLED is an ABANDONMENT, written by a sweep, by the post-time retirement of a CLAIMED
      // row, or by an operator, none of whom can see whether the remote call had already landed.
      // A claimed row that was abandoned and never resolved therefore ages out and disappears, and
      // no reader FAILS when it does: the daily-batch recreate sweep reads "no row at all" as "the
      // journal never posted" and re-raises a DUPLICATE into a live ledger, and the money-retry
      // guard reads a scope one CANCELLED sibling short as UNAMBIGUOUS and posts a second payment.
      // The one abandonment that IS proof — `abandonedBeforeRemoteCall`, written only over a
      // provably PRE-CALL PENDING row — still expires by age. See unresolved-abandoned-claim.ts.
      //
      // FOUR CLAUSES, FOUR DIFFERENT QUESTIONS, AND NONE SUBSUMES ANOTHER:
      //
      //   status ∉ POSTABLE  — "can a document still be posted FROM this row?" PENDING carries no
      //                        externalTransactionId at all, so the back-reference predicate never
      //                        sees it; without this clause a PENDING SALES_INVOICE is still
      //                        deleted by age with its payload.
      //   type ∉ MONEY       — "is this row's bare existence the only thing suppressing a second
      //                        remote call?" That is about FINISHED work — SYNCED and CANCELLED
      //                        rows, which the status clause deliberately releases.
      //   NOT UNRESOLVED_…   — "is this row the only evidence that a document was posted without
      //                        being linked?" SYNCED/FAILED carrying an external id.
      //   NOT UNRESOLVED_ABANDONED_CLAIM
      //                      — "was this row ever RESOLVED at all?" A CANCELLED SALES_INVOICE is in
      //                        none of the other three: CANCELLED is outside POSTABLE by design,
      //                        SALES_INVOICE is deliberately outside the money-evidence list, and a
      //                        row abandoned before it posted carries no external id for the
      //                        back-reference clause to see.
      //
      // Where the first and third overlap (FAILED with an external id) the row is retained by both
      // and then COMPACTED below, which blanks the payload. That is safe rather than contradictory:
      // an external id means the document already posted and both processors short-circuit to the
      // follow-ups instead of re-posting when `externalTransactionId` is set, so no blanked payload
      // is ever sent, and what the delete guard needs is only that the ROW SURVIVES — it counts
      // rows, it does not read them.
      db.accountingSyncLog.deleteMany({
        where: {
          createdAt: { lt: cutoff },
          status: { notIn: [...POSTABLE_ACCOUNTING_SYNC_STATUSES] },
          type: { notIn: [...REMOTE_MONEY_EVIDENCE_TYPES] },
          // THREE exemptions, each expressed as a NOT over a SHARED constant, and none spelled out
          // here. `AND` rather than three `NOT` keys because an object literal has only one of those —
          // and writing them as one merged predicate would make the delete pass true when ANY ONE
          // clause was satisfied, which is the opposite of what all of them mean.
          //
          // o3d-v7sy — THE THIRD ASKS "IS THIS ROW THE ONLY LOCAL RECORD OF A DOCUMENT THAT POSTED?"
          // A SYNCED row keyed to a sales order, one of its shipments, or a daily batch it was staged
          // into is what `findSalesOrderDeleteBlocker` reads to refuse an IRREVERSIBLE hard delete.
          // It is in none of the other two: SYNCED is outside POSTABLE by design, a linked row has
          // `backReferenceCheckedAt` set so the back-reference clause releases it, and it is not
          // CANCELLED so the abandoned-claim clause never sees it. See external-document-evidence.ts.
          AND: [
            { NOT: UNRESOLVED_BACK_REFERENCE_EVIDENCE_WHERE },
            { NOT: UNRESOLVED_ABANDONED_CLAIM_WHERE },
            { NOT: EXTERNAL_DOCUMENT_EVIDENCE_WHERE },
            // Owner ruling 2026-11-28: the posted invoice records (the rows a refund reads the posted tax codes from) are never deleted, stated here rather than left to the exemption above. They are compacted to a projection by the pass below, not exempt from it.
            { NOT: POSTED_INVOICE_RECORD_WHERE },
            // The posted rows of a record that can still queue them again: without them it would post them twice.
            { NOT: requeueableWhere },
          ],
        },
      }),
    ])
    syncLogsDeleted = (wc[0]?.count ?? 0) + acct.count

    // The other half: expired-but-unresolved rows lose their CONTENT and keep their ATTRIBUTION.
    // Ordered after the delete deliberately — the two predicates are MUTUALLY EXCLUSIVE (the delete
    // requires NOT UNRESOLVED_…, this one requires it), so no row is both deleted and compacted, and
    // doing the delete first means a crash between them leaves rows un-compacted (repeated next run)
    // rather than un-deleted.
    //
    // They are no longer exact COMPLEMENTS, because o3d-nepa holds two further sets back from the
    // delete without adding either of them here — both are in NEITHER pass, deliberately:
    //
    //   • the MONEY-EVIDENCE types. Compaction writes `payload: {}`, and a money row with a blank
    //     body is the worst of both worlds — the follow-up planner can neither prove from it that
    //     nothing was sent nor re-send it, which is exactly the shape that made money retries
    //     permanently unusable in o3d-nepa's parked attempt (round 1 finding 2).
    //   • POSTABLE rows with no external id (PENDING, PROCESSING, and FAILED that never posted).
    //     These are unfinished JOBS, and the payload is the request a worker will build from, so
    //     blanking it would destroy the work while leaving the row claiming it is still owed.
    //
    // A POSTABLE row that DOES carry an external id (FAILED, already posted) is in both the delete's
    // exemption and this pass, and is compacted: its document exists, both processors short-circuit
    // to the follow-ups rather than re-posting, so the payload is not what makes it postable.
    //
    // o3d-nepa's UNRESOLVED ABANDONED CLAIM is the third set, and it IS in this pass — that is the
    // whole reason it can be held back from the delete without repeating the mistake the reverted
    // PROCESSING exemption made. A CANCELLED SALES_INVOICE payload is customer names, email and
    // delivery addresses and line descriptions, and retaining that whole and for ever contradicts
    // the period the settings UI promises. Nothing reads it: every reader that the deletion would
    // mislead — the daily-batch recreate verdict, the money-retry ambiguity guard, the staged-debit
    // resolver — reads COLUMNS. So the row survives as evidence and its content expires on schedule.
    //
    // `backReferenceEvidenceCompactedAt: null` PERMANENTLY excludes already-compacted rows from THIS
    // PASS, so each daily run rewrites only the newly-eligible slice instead of the whole tombstone
    // set — the same shape as the o3d-ahk webhook inbox compaction below.
    //
    // It does NOT exclude them from the repair sweep (o3d-9kek r4 finding 3). An earlier revision
    // did, which meant retention silently RETIRED unresolved repair work: compaction is scheduled by
    // age and says nothing about repairability, so an ambiguity that cleared after the horizon was
    // never reconsidered and a transiently failing back-reference was never repaired. A tombstone
    // keeps every column the id write needs and stays a candidate for it; what is genuinely lost is
    // only the payload-dependent follow-ups, which the sweep discards under an explicit terminal
    // policy and warns about.
    //
    // o3d-bqw7 r2 — AND IT RECORDS WHAT THE ROW OWED, WHICH IS WHY THIS IS NO LONGER ONE STATEMENT.
    //
    // The discard warning downstream claims "this row's outstanding follow-ups can no longer be
    // enqueued", and it used to answer that from the row's TYPE. A type is coarser than the truth: a
    // SALES_INVOICE owes a payment registration only when its payload carries `_registerPayment`, and
    // the ordinary sales path composes payloads without it — so tombstones that lost nothing were
    // warned about, and because the warning gates the obligation release, a false one that is also
    // unwritable holds an already-posted row at PENDING for ever.
    //
    // The only moment that question can be answered truthfully is THIS one: after it, the payload the
    // answer is derived from does not exist. So the compaction reads each row, derives what it owed
    // and writes that down in the SAME statement that empties the payload. Per row rather than one
    // `updateMany`, because a bulk UPDATE cannot compute a different value per row without moving the
    // enqueue's gate conditions into SQL, where they would drift from the branches they mirror.
    //
    // The volume is not the whole table: the predicate is `createdAt < cutoff` AND unresolved AND
    // holding an external id AND one of four types AND not already compacted, and each daily run only
    // sees the slice that has newly crossed the cutoff. It is nonetheless the ONLY per-row loop in
    // this purge, so it is BOUNDED by BACK_REFERENCE_EVIDENCE_COMPACTION_MAX_ROWS as well as by the
    // predicate — see that constant for why a cap costs nothing here.
    //
    // FAILING PART-WAY IS SAFE. Each row is its own statement, and a row that was not reached simply
    // keeps its payload and is compacted on the next run — the same property the single `updateMany`
    // had, for the same reason (`backReferenceEvidenceCompactedAt: null` excludes what is done).
    //
    // o3d-psvi — AND A ROW AN OPERATOR HAS JUST RE-OPENED IS NOT EXPIRED.
    //
    // `releaseRetiredAccountingSyncRowForLiveSale` puts a retired row back in front of the repair
    // sweep by writing SYNCED while leaving `backReferenceCheckedAt` null and keeping the document
    // id — which is EXACTLY this predicate. And such a row is OLD BY CONSTRUCTION: it was retired
    // long enough ago for somebody to notice and press the button. Compacting on `createdAt` alone
    // would therefore race the sweep for precisely the rows the release exists to rescue, and the
    // race is not harmless — the payload is what the PAYMENT registration is rebuilt from, so
    // compacting first means the sweep rebuilds only the PDF and warns that the payment is
    // unrecoverable, which is the opposite of what the release told the operator would happen.
    //
    // So the age test reads the row's LAST COMPLETION as well as its birth: a row whose `syncedAt`
    // falls inside the retention window is recent WORK, whatever its `createdAt` says. That is a
    // DEFERRAL and not an exemption — it moves with the cutoff, so a released row that nothing ever
    // finishes becomes compactable one full retention period later and the bound this compaction
    // exists to impose still holds.
    //
    // o3d-nepa — TWO POPULATIONS, ONE TOMBSTONE, because they lose the same thing and keep the same
    // thing. o3d-9kek's unresolved back-reference evidence, and the UNRESOLVED ABANDONED CLAIM: a
    // CANCELLED row whose abandonment does not establish that nothing was sent. Both are kept for
    // their COLUMNS (who, what, which document, what status) and neither has a reader that touches
    // the payload, so the payload is what expires. The money-evidence types are in NEITHER pass, for
    // the opposite reason: their payload IS the request.
    //
    // Both ORs are carried under an explicit `AND` rather than as two `OR` keys, which an object
    // literal cannot hold: the age deferral and the population disjunction are separate conditions
    // and collapsing them into one array would compact a row that satisfied EITHER.
    // AND THE MONEY EXCLUSION HAS TO BE A CLAUSE, NOT A COMMENT (o3d-nepa, Codex HIGH). It was only
    // ever true of the DELETE, which spells `type: { notIn: REMOTE_MONEY_EVIDENCE_TYPES }` out. Here
    // it was left to the shape of the two populations — and the SECOND one does not have that shape.
    // UNRESOLVED_ABANDONED_CLAIM_WHERE is keyed on status alone (`CANCELLED`, plus an unresolved
    // abandonment), and a money row is CANCELLED exactly as often as any other: the orphan sweep, the
    // post-time retirement of a claimed row, an operator. So an expired CANCELLED INVOICE_PAYMENT /
    // PURCHASE_CREDIT_NOTE_ALLOCATION / BILL_PAYMENT was held back from the delete by the money clause
    // and then COMPACTED by this pass — the row survived and its payload, which IS the request that
    // would be re-sent, did not.
    //
    // That is the worst of the three outcomes, not a middle one. The retry planner reads the stored
    // body to decide whether an attempt could have committed and which idempotency token to post
    // under; on `payload: {}` it can neither prove the attempt never left nor rebuild the request, so
    // a money follow-up whose row was compacted is permanently unretryable.
    //
    // Spelled as the SAME predicate the delete uses, over the SAME shared constant, so the two passes
    // cannot drift on what a money row is.
    //
    // o3d-v7sy — THE THIRD POPULATION, AND IT ENTERS BOTH PASSES IN THE SAME EDIT. Holding a row back
    // from the delete without adding it here is what puts a row in NEITHER pass: retained whole and
    // for ever, which is the objection that reverted the PROCESSING exemption. The external-document
    // evidence loses and keeps exactly what the other two do — the delete guard reads COLUMNS
    // (referenceType, referenceId, status, externalTransactionId, settlementBasis, connector, type)
    // and never the payload, so the customer names, addresses and line descriptions still expire on
    // the schedule the settings UI promises while the row survives as the guard's evidence.
    const compactableWhere = {
      createdAt: { lt: cutoff },
      backReferenceEvidenceCompactedAt: null,
      type: { notIn: [...REMOTE_MONEY_EVIDENCE_TYPES] },
      AND: [
        { OR: [{ syncedAt: null }, { syncedAt: { lt: cutoff } }] },
        {
          OR: [
            UNRESOLVED_BACK_REFERENCE_EVIDENCE_WHERE,
            UNRESOLVED_ABANDONED_CLAIM_WHERE,
            EXTERNAL_DOCUMENT_EVIDENCE_WHERE,
            requeueableWhere,
          ],
        },
      ],
    }
    let compacted = 0
    let examined = 0
    // Journal rows whose payload cannot be summarised (o3d-oyur): left whole, and excluded from the
    // page query for the rest of THIS run so they cannot starve the rows behind them.
    const keptWhole: string[] = []
    // Paged from the head each time rather than by cursor: every row this loop touches LEAVES the
    // predicate, so the next page is always what is left.
    for (;;) {
      const remaining = BACK_REFERENCE_EVIDENCE_COMPACTION_MAX_ROWS - examined
      if (remaining <= 0) break
      const page = await db.accountingSyncLog.findMany({
        where: keptWhole.length > 0 ? { ...compactableWhere, id: { notIn: keptWhole } } : compactableWhere,
        select: { id: true, type: true, referenceType: true, externalTransactionId: true, payload: true, connector: true, status: true, settlementBasis: true, abandonedBeforeRemoteCall: true },
        orderBy: { createdAt: 'asc' },
        take: Math.min(BACK_REFERENCE_EVIDENCE_COMPACTION_PAGE_SIZE, remaining),
      })
      if (page.length === 0) break
      examined += page.length
      const now = new Date()
      // A page whose rows all decline the write would otherwise be re-read for ever. The select and
      // the write now ask LITERALLY the same question, so a decline means a concurrent writer moved
      // the row out of the predicate — in which case the next select will not return it either, and
      // re-reading the page is work with no end. Stop and let the next run see the settled state.
      let writtenThisPage = 0
      const keptBefore = keptWhole.length
      for (const row of page) {
        // o3d-oyur — A JOURNAL'S PAYLOAD IS NEVER DROPPED WITHOUT ITS PER-ACCOUNT NET. The posting proof
        // reads the net of one account in one direction; once the lines are gone that summary is all
        // there is. It is derived here, from the very payload this statement empties, and written in the
        // SAME statement, so there is no state in which the lines are gone and the summary was never
        // written. A journal whose payload cannot be summarised (no `lines`, an unreadable line) is NOT
        // compacted: it keeps its payload, is reported, and is retried next run. Non-journal types
        // (invoices, bills, credit notes) have nothing for the proof to read and compact as before.
        let accountNets: Prisma.InputJsonValue | undefined
        if (isJournalPayloadSyncType(row.type)) {
          const summary = summariseAccountNets(row.payload)
          if (!summary) {
            keptWhole.push(row.id)
            backReferenceEvidenceKeptUnsummarisable += 1
            if (unsummarisableSyncLogIds.length < 20) unsummarisableSyncLogIds.push(row.id)
            continue
          }
          accountNets = summary as unknown as Prisma.InputJsonValue
        }
        // THE POSTED INVOICE RECORD (owner ruling: keep the tax codes, not the whole payload): a connector-confirmed invoice / update row of an order is reduced to its projection (the posted codes and the
        // non-personal fields other readers use; names, emails, line text and the reference are removed). Any other invoice / update row keeps only the document id it names, so a compacted newer update
        // stays a candidate of the reader's walk (and answers "no record") rather than letting an older version speak.
        const isPostedRecord = row.connector === 'xero' && row.referenceType === 'SalesOrder' && (row.type === 'SALES_INVOICE' || row.type === 'SALES_INVOICE_UPDATE')
          && namesADocument({ externalTransactionId: row.externalTransactionId })
          && ledgerStanding({ status: row.status, externalTransactionId: row.externalTransactionId, abandonedBeforeRemoteCall: row.abandonedBeforeRemoteCall ?? null, settlementBasis: row.settlementBasis ?? null }) === 'CONFIRMED_POSTED'
        // EVERY emptied row keeps the fields that are evidence of which posting it was and hold no personal data (retained-payload-evidence.ts).
        const invoiceKept = isPostedRecord ? postedInvoicePayloadProjection(row.payload) : invoiceRowTombstonePayload(row)
        const evidence = retainedPayloadEvidence(row.payload)
        const keptPayload = evidence || invoiceKept ? { ...evidence, ...invoiceKept } : null
        const { count } = await db.accountingSyncLog.updateMany({
          // THE WHOLE SELECTION PREDICATE, RE-ASSERTED — not just the row id and the compaction stamp
          // (o3d-bqw7 r3, Codex HIGH). The read and the write are separate statements, so every
          // column the selection turned on is a column a concurrent writer can turn off in between:
          // the sweep stamping `backReferenceCheckedAt` or repairing the row, an operator retry
          // taking FAILED back to PENDING, `decideSaleRelease` retiring it to CANCELLED. Narrowing
          // this to `{ id, backReferenceEvidenceCompactedAt: null }` compacted such a row ANYWAY —
          // payload emptied, error message cleared, and an obligation record computed from a payload
          // the row had already moved on from, which is the one way this pass can UNDER-report what
          // is owed. Re-asserting the predicate makes the write a no-op instead, and the row is
          // re-selected on the next run if it is still eligible.
          //
          // o3d-oyur: for a journal the PAYLOAD is part of that predicate too. The summary was computed
          // from the payload read above; if a concurrent writer replaced it in between, the summary
          // would describe lines that are not the ones being dropped. Equality on the stored JSON makes
          // that write a no-op instead, and the row is summarised afresh on the next run.
          where: {
            ...compactableWhere,
            id: row.id,
            // The kept payload was derived from the payload read above, as the journal's summary was: equality makes a write over a payload that changed since a no-op (re-selected next run).
            ...(accountNets || keptPayload ? { payload: { equals: row.payload as Prisma.InputJsonValue } } : {}),
          },
          data: {
            ...backReferenceEvidenceTombstone(now),
            ...(keptPayload ? { payload: keptPayload as Prisma.InputJsonValue } : {}),
            ...(accountNets ? { payloadAccountNets: accountNets } : {}),
            // Keys only — no name, address, amount or document text. See the migration.
            followUpObligations: followUpObligationsOwedBy(row),
          },
        })
        compacted += count
        writtenThisPage += count
      }
      // Rows kept whole are excluded from the next page's query, so a page of them is progress too.
      if (writtenThisPage === 0 && keptWhole.length === keptBefore) break
      if (page.length < BACK_REFERENCE_EVIDENCE_COMPACTION_PAGE_SIZE) break
    }
    backReferenceEvidenceCompacted = compacted
  }

  // Shopping webhook inbox — COMPACT succeeded rows (o3d-ahk). Clear the bulky payloadJson to reclaim
  // storage but KEEP the row: its (connector, resource, payloadHash) unique key is the inbox's
  // idempotency record, so deleting it would let a redelivered or replayed old payload be accepted as
  // new and reprocessed (re-applying stale addresses/status, re-enqueueing stock). Only PROCESSED rows
  // are compacted; DEAD_LETTER (failed/unresolved — the only record of the failed event) and
  // PENDING/FAILED (undelivered work) are left fully intact. The `payloadJson != {}` predicate
  // PERMANENTLY excludes already-compacted rows, so each daily run only touches the newly-eligible set
  // (a day's worth of rows crossing the cutoff) rather than rewriting the whole retained tombstone set.
  //
  // ONE SET IS HELD BACK: every WooCommerce ORDER delivery, at any age, while `o3d-j7y4` is open
  // (Codex r17 HIGH; bounded in r18, unbounded again in r19). Their payloads are the only positive
  // evidence of an order created on a currency WooCommerce never stated, and emptying one destroys
  // that evidence for good. The predicate, the whole of the reasoning, and why r18's per-installation
  // cutoff was withdrawn rather than repaired live in lib/connectors/shopping-webhook-retention.ts,
  // next to the constant that lifts the hold.

  const webhookMonths = settings.retention_webhook_events_months
  if (webhookMonths > 0) {
    const cutoff = monthsAgo(webhookMonths)
    const { count } = await db.shoppingWebhookEvent.updateMany({
      where: compactableShoppingWebhookEventWhere(cutoff),
      data: { payloadJson: {}, lastError: null },
    })
    webhookEventsCompacted = count
  }

  // Inbound WMS event tables — COMPACT resolved rows (q66in.7.4). Both tables were previously
  // untouched by every retention pass, so a payload (delivery addresses, contact names, line detail)
  // and a full dry-run review image lived forever. The predicate — resolved only, never a
  // dead-letter or a review that is still waiting — lives in lib/domain/wms/inbound-event-retention.ts
  // next to the reasoning for it.
  const wmsEventMonths = settings.retention_wms_events_months
  if (wmsEventMonths > 0) {
    const cutoff = monthsAgo(wmsEventMonths)
    const [receipts, webhooks] = await Promise.all([
      db.wmsInboundReceiptEvent.updateMany({
        where: compactableInboundEventWhere(cutoff),
        data: receiptEventCompactionData(Prisma.JsonNull),
      }),
      db.wmsWebhookEvent.updateMany({
        where: compactableInboundEventWhere(cutoff),
        data: inboundEventCompactionData(),
      }),
    ])
    wmsInboundEventsCompacted = receipts.count + webhooks.count
  }

  // Abandoned ASN create runs are finished first, whatever the window, so the pass below can expire them.
  wmsAsnCreateJobsAbandoned = await failAbandonedAsnCreateJobs(db)

  // WMS sync jobs — hard delete FINISHED runs, which cascades their per-SKU wms_sync_logs lines
  // (q66in.7.4). Deleting the parent is what bounds the child: a stock sync writes one log line per
  // checked SKU per run, so the lines are the volume and the job is the only handle on them.
  //
  // WHAT THIS REFUSES TO DELETE, and why age alone is not a licence:
  //   • A job that has not FINISHED (PENDING/RUNNING, or any row with a null finishedAt). An
  //     unfinished run is either in flight or stuck; either way its lines are live state, and an old
  //     timestamp on a stuck job is a REASON to keep it, not to remove it. (An ASN_CREATE run was finished above.)
  //   • THE ONE DRY RUN each unconfirmed ALIGN_TO_WMS binding is waiting on. The confirm-alignment
  //     action refuses to arm live downward corrections without a completed dry run for that
  //     warehouse, so that job is the unmet precondition of an outstanding operator decision and
  //     deleting it silently revokes a confirmation nobody has made yet.
  //
  //     IT IS ONE ROW, NOT A WAREHOUSE (Codex r10 #3). An earlier revision excluded every STOCK_SYNC
  //     job for the warehouse and called the imprecision "over-retains a little". It is not a
  //     little: a stock sync writes one wms_sync_logs line per checked SKU per run and runs on a
  //     schedule, so a single binding left unconfirmed pinned every run and every line for that
  //     warehouse indefinitely — the highest-volume table here, exempted without bound by a
  //     condition nothing forces anyone to clear. The exemption is now exactly the row
  //     wms-connector-boundary-ok: q66in.7.4: naming the confirm helper the exemption mirrors is the point of the comment.
  //     `confirmMintsoftAlignmentMode` would read, resolved through the SHARED query so the two
  //     cannot drift: narrower than the confirm predicate deletes the evidence the operator is about
  //     to be asked for, wider re-opens the unbounded exemption.
  //
  //     A binding with no qualifying dry run protects nothing — there is no decision pending on a
  //     row that does not exist, and the operator has to run a fresh dry run either way.
  const wmsJobMonths = settings.retention_wms_sync_jobs_months
  if (wmsJobMonths > 0) {
    const cutoff = monthsAgo(wmsJobMonths)
    const pendingAlignmentBindings = await db.externalWmsBinding.findMany({
      where: { stockSyncMode: 'ALIGN_TO_WMS', alignmentConfirmedAt: null },
      select: { connector: true, warehouseId: true, externalWarehouseId: true, connectionId: true, pairingChangedAt: true, discrepancyThresholds: true },
    })
    // Deduplicated on the SCOPE the query keys on, so two bindings of one connector on one warehouse
    // resolve the same single job once.
    const scopes = new Map(
      pendingAlignmentBindings.map((row) => [`${row.connector}:${row.warehouseId}:${row.externalWarehouseId}:${row.connectionId}`, row] as const),
    )
    const protectedJobIds: string[] = []
    for (const scope of scopes.values()) {
      const evidence = await db.wmsSyncJob.findFirst({
        ...alignmentDryRunEvidenceQuery(scope),
        select: { id: true },
      })
      if (evidence) protectedJobIds.push(evidence.id)
    }

    const { count } = await db.wmsSyncJob.deleteMany({
      where: {
        startedAt: { lt: cutoff },
        finishedAt: { not: null },
        status: { in: ['SUCCEEDED', 'FAILED', 'PARTIAL'] },
        ...(protectedJobIds.length > 0 ? { id: { notIn: protectedJobIds } } : {}),
      },
    })
    wmsSyncJobsDeleted = count
  }

  // Outbound shadow records — COMPACT to a tombstone in batches (never delete: the guards read them), 6 months after the destination's egress was first seen open
  // (lib/domain/outbound-shadow/retention.ts). No setting: the policy is fixed, and nothing is compacted while the hold is on or its end cannot be read.
  // It never takes the rest of the run down: a failure is recorded in the activity log and the run goes on (nothing is compacted for what failed).
  const shadowReport = newShadowRetentionReport()
  try {
    outboundShadowWritesCompacted = await compactOutboundShadowWrites(db, process.env, new Date(), shadowReport)
  } catch (error) {
    shadowReport.failures.push(error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300))
  }
  // A stamp that was removed is an irreversible decision, so its warning is PERSISTED (logActivityPersisted) and the notice is kept until it is: a write that
  // fails is counted as a failure (the cron outcome goes red) and raised again on the next run.
  for (const removed of shadowReport.stampsRemoved) {
    const cause = removed.state === 'legacy'
      ? 'write enforcement switched off for it'
      : removed.state === 'no_operations'
        ? 'the ownership map gives IMS no second-phase operation for it'
        : 'a rollback, a lost grant or a missing confirmation'
    const persisted = await logActivityPersisted({
      entityType: 'SYSTEM',
      action: 'outbound_shadow_compaction_stopped',
      tag: 'system',
      level: 'WARNING',
      description: `Outbound shadow records for ${removed.destination} will not be compacted: its writes no longer read as live (${cause}), so the 6-month count was cleared. It starts again only after the destination is seen live again.`,
      metadata: { destination: removed.destination, state: removed.state },
      resolveUser: false,
    })
    if (persisted) {
      try {
        await acknowledgeStopNotice(db, removed.destination)
      } catch (error) {
        shadowReport.failures.push(`${removed.destination}: stop notice not cleared: ${error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)}`)
      }
    } else {
      shadowReport.failures.push(`${removed.destination}: the stopped-compaction warning could not be written; it is raised again on the next run`)
    }
  }
  outboundShadowCompactionFailures = shadowReport.failures.length
  if (shadowReport.failures.length > 0) {
    await logActivity({
      entityType: 'SYSTEM',
      action: 'outbound_shadow_compaction_failed',
      tag: 'system',
      level: 'WARNING',
      description: `Outbound shadow record compaction hit a failure tonight (rows compacted before it stay compacted and are counted): ${shadowReport.failures.join('; ')}`,
      metadata: { failures: shadowReport.failures },
      resolveUser: false,
    })
  }

  // Stock movements — hard delete (exclude historical import types)
  const movementMonths = settings.retention_stock_movements_months
  if (movementMonths > 0) {
    const cutoff = monthsAgo(movementMonths)
    const movementIds = (await db.stockMovement.findMany({
      where: {
        createdAt: { lt: cutoff },
        NOT: { referenceType: { in: ['WcHistorical', 'WcInitialImport', 'CsvHistorical'] } },
      },
      select: { id: true },
    })).map((row) => row.id)

    if (movementIds.length > 0) {
      await db.cogsEntry.deleteMany({
        where: { movementId: { in: movementIds } },
      })
      await db.costLayer.updateMany({
        where: { adjustmentMovementId: { in: movementIds } },
        data: { adjustmentMovementId: null },
      })
      const { count } = await db.stockMovement.deleteMany({
        where: { id: { in: movementIds } },
      })
      stockMovementsDeleted = count
    }
  }

  // Sales orders — soft archive terminal-status orders
  const soMonths = settings.retention_sales_orders_months
  if (soMonths > 0) {
    const cutoff = monthsAgo(soMonths)
    const { count } = await db.salesOrder.updateMany({
      where: {
        createdAt: { lt: cutoff },
        // Terminal lifecycle, or any refunded order (refund state is now orthogonal).
        OR: [
          { status: { in: ['COMPLETED', 'DELIVERED', 'CANCELLED'] } },
          { refundStatus: { not: 'NONE' } },
        ],
        archived: false,
      },
      data: { archived: true },
    })
    salesOrdersArchived = count
  }

  // Purchase orders — soft archive terminal-status POs
  const poMonths = settings.retention_purchase_orders_months
  if (poMonths > 0) {
    const cutoff = monthsAgo(poMonths)
    const { count } = await db.purchaseOrder.updateMany({
      where: {
        createdAt: { lt: cutoff },
        status: { in: ['RECEIVED', 'CLOSED', 'INVOICED', 'PARTIALLY_RETURNED', 'RETURNED', 'CANCELLED'] },
        archived: false,
      },
      data: { archived: true },
    })
    purchaseOrdersArchived = count
  }

  // Customers — soft archive inactive customers with no unarchived orders.
  // ARCHIVES ONLY: `archived: true` and nothing else. No personal data is erased here (see the header of this function).
  // The predicate reads `updatedAt`, and an erasure writes the customer row (which bumps `updatedAt`), so an erased customer moves back out of this window. That is
  // safe ONLY because this pass does nothing conditional on age except hide a row: it never erases, so a reset clock changes when a row is hidden and nothing else.
  // If this pass ever starts doing anything else by age, the clock must stop being `updatedAt`.
  // It is also gated on every order of the customer being archived, and orders are archived by the SEPARATE `retention_sales_orders_months` setting (default 0 = off):
  // turning this setting on alone archives nothing.
  const custMonths = settings.retention_customers_months
  if (custMonths > 0) {
    const cutoff = monthsAgo(custMonths)
    const { count } = await db.customer.updateMany({
      where: {
        updatedAt: { lt: cutoff },
        archived: false,
        salesOrders: { none: { archived: false } },
      },
      data: { archived: true },
    })
    customersArchived = count
  }

  // Scanner notifications. Deliveries are deleted; events are EMPTIED, never deleted: the (type, sourceKey) of an event is what stops an
  // order, ASN or notification that still matches from being announced again (lib/mobile/push/producer.ts).
  const pushCutoff = new Date(Date.now() - PUSH_HISTORY_MS)
  const { count: pushDeliveriesDeleted } = await db.pushDelivery.deleteMany({ where: { createdAt: { lt: pushCutoff }, status: { not: 'PENDING' } } })
  const { count: pushEventsEmptied } = await db.pushEvent.updateMany({
    where: { createdAt: { lt: pushCutoff }, title: { not: '' } },
    data: { title: '', body: '', path: null, po: null, userId: null },
  })

  // Log activity for each type that had changes
  const parts: string[] = []
  if (syncLogsDeleted > 0) parts.push(`${syncLogsDeleted} sync logs deleted`)
  if (backReferenceEvidenceCompacted > 0) parts.push(`${backReferenceEvidenceCompacted} unresolved back-reference sync logs compacted`)
  if (backReferenceEvidenceKeptUnsummarisable > 0) parts.push(`${backReferenceEvidenceKeptUnsummarisable} journal sync logs left uncompacted because their payload could not be summarised`)
  if (stockMovementsDeleted > 0) parts.push(`${stockMovementsDeleted} stock movements deleted`)
  if (webhookEventsCompacted > 0) parts.push(`${webhookEventsCompacted} webhook events compacted`)
  if (wmsInboundEventsCompacted > 0) parts.push(`${wmsInboundEventsCompacted} WMS inbound events compacted`)
  if (wmsAsnCreateJobsAbandoned > 0) parts.push(`${wmsAsnCreateJobsAbandoned} abandoned ASN create runs marked failed`)
  if (wmsSyncJobsDeleted > 0) parts.push(`${wmsSyncJobsDeleted} WMS sync jobs deleted (with their log lines)`)
  if (outboundShadowWritesCompacted > 0) parts.push(`${outboundShadowWritesCompacted} outbound shadow records compacted`)
  if (salesOrdersArchived > 0) parts.push(`${salesOrdersArchived} sales orders archived`)
  if (purchaseOrdersArchived > 0) parts.push(`${purchaseOrdersArchived} purchase orders archived`)
  if (customersArchived > 0) parts.push(`${customersArchived} customers archived`)
  if (pushDeliveriesDeleted > 0) parts.push(`${pushDeliveriesDeleted} scanner notification deliveries deleted`)
  if (pushEventsEmptied > 0) parts.push(`${pushEventsEmptied} scanner notification events emptied`)

  if (parts.length > 0) {
    await logActivity({
      entityType: 'SYSTEM',
      action: 'cleanup',
      tag: 'system',
      description: `Data retention cleanup: ${parts.join(', ')}`,
      metadata: { syncLogsDeleted, backReferenceEvidenceCompacted, backReferenceEvidenceKeptUnsummarisable, unsummarisableSyncLogIds, stockMovementsDeleted, webhookEventsCompacted, wmsInboundEventsCompacted, wmsAsnCreateJobsAbandoned, wmsSyncJobsDeleted, outboundShadowWritesCompacted, outboundShadowCompactionFailures, salesOrdersArchived, purchaseOrdersArchived, customersArchived },
      resolveUser: false,
    })
  }

  return { syncLogsDeleted, backReferenceEvidenceCompacted, backReferenceEvidenceKeptUnsummarisable, stockMovementsDeleted, webhookEventsCompacted, wmsInboundEventsCompacted, wmsAsnCreateJobsAbandoned, wmsSyncJobsDeleted, outboundShadowWritesCompacted, outboundShadowCompactionFailures, salesOrdersArchived, purchaseOrdersArchived, customersArchived }
}
