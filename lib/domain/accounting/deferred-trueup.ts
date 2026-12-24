/**
 * Refund-reversal-aware deferred-revenue true-up (cogs-audit scjz.68).
 *
 * The Group-B daily batch recognizes deferred revenue as shipments dispatch and,
 * on the final shipment of a fully-shipped terminal order, trues up the remainder
 * so rounding drift never strands pence in deferral (scjz.41). PARTIALLY_REFUNDED
 * orders were excluded from that true-up because:
 *
 *  1. A refund of an order's UNSHIPPED lines posts an UNEARNED_REV_REVERSAL that
 *     debits the unearned-revenue account — clearing part of the deferral OUTSIDE
 *     the shipment-recognition running total. `remainingDeferred` only subtracts
 *     prior shipment recognition, so truing up the raw remainder would recognize
 *     (and over-debit unearned revenue for) value the refund already reversed.
 *  2. The refund workflow can set PARTIALLY_REFUNDED from pre-shipment states, so
 *     the status alone does not mean the order is done shipping.
 *
 * These pure helpers make the true-up safe for partially-refunded orders:
 *  - `sumPostedUnearnedReversal` feeds a reversal-aware `remainingDeferred`.
 *  - `isFullyShippedNetOfRefunds` gates the true-up to orders that have actually
 *    shipped every line net of refunds.
 *  - `batchContainsFinalUnjournaledShipment` blocks a premature true-up when the
 *    daily-batch limit split the order's shipments across runs.
 *
 * They are deliberately DB-free so the (live-GL) decision logic is unit-tested in
 * isolation; the daily-sync / preview call sites only assemble their inputs.
 */

import {
  UNPROVEN_CANCELLED_WHERE,
  WORK_SLOT_OCCUPIED_WHERE,
  isShadowedObligation,
  ledgerStanding,
  workSlotStanding,
  type LedgerStandingRow,
} from '@/lib/domain/accounting/ledger-standing'
import { journalNetsReadable, unearnedReversalDebit } from '@/lib/domain/accounting/journal-account-nets'
import type { Prisma } from '@/app/generated/prisma/client'

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/**
 * Total unearned-revenue-account debit across an order's posted (PENDING /
 * PROCESSING / SYNCED) UNEARNED_REV_REVERSAL syncs.
 *
 * Only the debit to `unearnedRevenueAccount` counts: the same reversal payload may
 * also carry an allocation-reversal line that debits the INVENTORY account, which
 * is not deferred revenue and must not be subtracted from the deferral. Mirrors
 * refund-service's `extractPayloadAmount` / `priorUnearnedReversed` (the amount
 * the credit note actually took out of unearned revenue).
 */
export function sumPostedUnearnedReversal(
  reversalSyncs: Array<{ payload: unknown; payloadAccountNets?: unknown }>,
  unearnedRevenueAccount: string,
): number {
  let total = 0
  for (const sync of reversalSyncs) {
    // o3d-oyur (Codex r2 HIGH): the lines, or once compaction dropped them the preserved per-account net. A row with neither is
    // UNKNOWN, not zero: it adds nothing here and the caller MUST withhold the true-up (see `unreadableUnearnedReversalRows`).
    const debit = unearnedReversalDebit(sync, unearnedRevenueAccount)
    if (debit != null) total += debit
  }
  return round2(total)
}

/**
 * o3d-fk9py: the unearned revenue earlier refunds took that the readable sync rows no longer show.
 *
 * `sumPostedUnearnedReversal` rests on sync rows that `retention_sync_logs_months` hard-deletes. Each refund also stores the
 * figure durably (`SalesOrderRefund.unearnedReversedAmount`, never deleted). For every refund that recorded one, this returns
 * how much MORE the column says than that refund's still-readable rows sum to (never negative), so
 * `sumPostedUnearnedReversal + durableUnearnedReversalTopUp` is the larger of the two sources per refund and a row that is still
 * readable is never counted twice. A NULL column (written before it existed) adds nothing: the figure is unknown, not zero.
 * Mirrors the remainder sweep in refund-service.
 */
export function durableUnearnedReversalTopUp(
  reversalSyncs: Array<{ payload: unknown; payloadAccountNets?: unknown; refundId?: string | null }>,
  refunds: Array<{ id: string; unearnedReversedAmount: unknown; accountingRetryRequired?: boolean | null; reversalStagingState?: string | null; deletedAt?: Date | null; shadowed?: boolean }>,
  unearnedRevenueAccount: string,
): number {
  let total = 0
  for (const refund of refunds) {
    if (refund.unearnedReversedAmount == null) continue
    // With no counted row for the refund the column is netted except in two cases. A SHADOWED journal is never sent. A refund that
    // still owes its accounting counts only when its staging COMMITTED (the retry queues the recorded journals, or a person raises
    // them by hand): netting it is what keeps the daily batch from releasing the same revenue while it waits. It is netted rather than
    // holding the order out of the batch because some retries are refused until someone acts, which would strand the order's cost
    // and revenue. Un-staged, or deleted while still waiting, nothing will ever be posted for it.
    const hasRows = reversalSyncs.some((sync) => sync.refundId === refund.id)
    if (!hasRows) {
      if (refund.shadowed) continue
      if (refund.accountingRetryRequired && (refund.deletedAt || refund.reversalStagingState !== 'STAGED')) continue
    }
    const durable = Number(refund.unearnedReversedAmount)
    if (!Number.isFinite(durable)) continue
    const rowsTotal = sumPostedUnearnedReversal(
      reversalSyncs.filter((sync) => sync.refundId === refund.id),
      unearnedRevenueAccount,
    )
    total += Math.max(0, durable - rowsTotal)
  }
  return round2(total)
}

/**
 * The counted reversal rows whose unearned-revenue movement cannot be read (no `lines` and no valid compaction summary: a legacy
 * compacted row). `sumPostedUnearnedReversal` cannot net them, so a true-up that recognises the remaining deferral must not run while
 * any exist, or it debits Unearned Revenue for an amount a refund already reversed.
 */
export function unreadableUnearnedReversalRows<T extends { payload: unknown; payloadAccountNets?: unknown }>(reversalSyncs: T[]): T[] {
  return reversalSyncs.filter((sync) => !journalNetsReadable(sync))
}

/**
 * Whether a PARTIALLY_REFUNDED order has, for every shippable line, shipped the
 * full ordered quantity once units refunded WHILE UNSHIPPED are credited — i.e.
 * it is "fully shipped net of refunds" and so the remaining deferred revenue is
 * safe to true up.
 *
 * `coveredQty` is in sales-line units and must combine, per line, the dispatched
 * (status SHIPPED) shipment coverage accumulated across the order's whole shipment
 * history AND the allocation-source (unshipped) refund coverage. Combining the
 * underlying component quantities BEFORE taking line coverage (min-of-sums) is the
 * caller's job; doing so is exact for kits, whereas summing two separate coverages
 * would under-count and needlessly strand them in deferral.
 *
 * Returns false when there are no shippable lines: nothing anchors the true-up, so
 * the conservative choice is to leave the order deferred rather than recognize.
 */
export function isFullyShippedNetOfRefunds(
  lines: Array<{ orderedQty: number; coveredQty: number }>,
  epsilon = 1e-6,
): boolean {
  let hasShippableLine = false
  for (const line of lines) {
    if (line.orderedQty <= 0) continue
    hasShippableLine = true
    if (line.coveredQty < line.orderedQty - epsilon) {
      return false
    }
  }
  return hasShippableLine
}

/**
 * Whether this daily-batch run contains the order's final still-unjournaled
 * shipment. When `XERO_DAILY_BATCH_LIMIT` puts only some of an order's unjournaled
 * shipments in the current run, truing up the full remainder on this slice's last
 * shipment would pre-empt the revenue of shipments that journal in a later run, so
 * the true-up must wait until every unjournaled shipment is in the same batch.
 *
 * Callers pass the order's DISPATCHED (status SHIPPED) shipments only — those are
 * the ones Group B will journal. A still-undispatched shipment is handled by the
 * eligibility coverage check (its line is not yet covered), not here, so it must
 * not be counted as a blocking unjournaled shipment or a never-dispatched row
 * would strand the true-up permanently.
 */
export function batchContainsFinalUnjournaledShipment(
  dispatchedOrderShipments: Array<{ id: string; shipmentJournalDate: Date | string | null }>,
  shipmentIdsInThisBatch: ReadonlySet<string>,
): boolean {
  const unjournaled = dispatchedOrderShipments.filter((shipment) => !shipment.shipmentJournalDate)
  if (unjournaled.length === 0) return false
  return unjournaled.every((shipment) => shipmentIdsInThisBatch.has(shipment.id))
}

// ---------------------------------------------------------------------------
// o3d-3la07 (M5/M6, D3) - WHAT THE UNEARNED-REVENUE NETTING RESTS ON, REPORT-ONLY.
//
// `sumPostedUnearnedReversal` nets the debit of an order's PENDING / PROCESSING / SYNCED
// UNEARNED_REV_REVERSAL rows out of the deferral the true-up recognises. Two of the rows that decision
// rests on are not ledger facts:
//
//   * a SYNCED row an OPERATOR settled as posted (ASSERTED_POSTED) is COUNTED, on its queued payload;
//   * a CANCELLED row that may have reached the ledger (ASSERTED_NOT_POSTED, or a claimed attempt
//     cancelled with no proof) is NOT counted, though the reversal may exist.
//
// Batch 1 changes NO ARITHMETIC (D3: the hold-out design belongs to P2-7). This module's job is that
// the run SAYS it: one warning per order, naming the rows. `UNEARNED_REVERSAL_NETTING_WHERE` is the
// read width (the counted set plus the unproven cancelled rows) and `countedUnearnedReversalRows` is
// the counted set, derived from the module's own work-slot predicate so the netting is byte-for-byte
// what it was.
// ---------------------------------------------------------------------------

/** The rows to LOAD: the counted set (work-slot statuses) and the CANCELLED rows that may have posted. */
export const UNEARNED_REVERSAL_NETTING_WHERE: Prisma.AccountingSyncLogWhereInput = {
  OR: [WORK_SLOT_OCCUPIED_WHERE, UNPROVEN_CANCELLED_WHERE],
}

export type UnearnedReversalSyncRow = LedgerStandingRow & {
  id: string
  referenceType: string
  referenceId: string
  payload: unknown
  payloadAccountNets?: unknown
}

/** The rows the netting COUNTS: exactly the PENDING / PROCESSING / SYNCED set it always summed. */
export function countedUnearnedReversalRows<T extends LedgerStandingRow>(rows: T[]): T[] {
  return rows.filter((row) => workSlotStanding(row).slot === 'OCCUPIED')
}

export type UnearnedReversalStandingReport = {
  /** Counted in the netting although an operator typed the document id (their figure is queued intent). */
  assertedCounted: string[]
  /** NOT counted although they may have reached the ledger (asserted NOT_POSTED / unproven CANCELLED). */
  mayHavePostedNotCounted: string[]
  /**
   * NOT counted: a reversal IMS recorded as a shadow (the producer hold; IMS sent nothing and the incumbent system owns it), for a
   * refund whose shadow the DURABLE record proves. Reported apart from `mayHavePostedNotCounted` because "cancelled but may have
   * reached the ledger" is the wrong sentence for a row that never could have been sent by IMS; it is still a warning, since the
   * incumbent system may have posted it.
   */
  heldShadowNotCounted: string[]
}

/** The rows an order's netting rests on that are not ledger facts. Empty when there are none. */
export function unearnedReversalStandingReport(
  rows: UnearnedReversalSyncRow[],
  /** Refund ids whose shadow the durable record proves. Absent or empty: a shadow row reads as it always did (unproven cancelled). */
  durablyShadowedRefundIds: ReadonlySet<string> = new Set(),
): UnearnedReversalStandingReport {
  const counted = new Set(countedUnearnedReversalRows(rows).map((row) => row.id))
  const assertedCounted: string[] = []
  const mayHavePostedNotCounted: string[] = []
  const heldShadowNotCounted: string[] = []
  for (const row of rows) {
    const standing = ledgerStanding(row)
    if (counted.has(row.id)) {
      if (standing === 'ASSERTED_POSTED') assertedCounted.push(row.id)
    } else if (isShadowedObligation(row) && row.referenceType === 'SalesOrderRefund' && durablyShadowedRefundIds.has(row.referenceId)) {
      heldShadowNotCounted.push(row.id)
    } else if (standing !== 'PROVEN_NOT_POSTED') {
      mayHavePostedNotCounted.push(row.id)
    }
  }
  return { assertedCounted, mayHavePostedNotCounted, heldShadowNotCounted }
}

/** The operator-facing sentence for one order, or null when its netting rests on ledger facts alone. */
export function describeUnearnedReversalReport(
  orderRef: string,
  report: UnearnedReversalStandingReport,
): string | null {
  if (report.assertedCounted.length === 0 && report.mayHavePostedNotCounted.length === 0 && report.heldShadowNotCounted.length === 0) return null
  const parts: string[] = []
  if (report.assertedCounted.length > 0) {
    parts.push(`sync log(s) ${report.assertedCounted.join(', ')} were settled as posted by an OPERATOR and are COUNTED as unearned revenue already reversed on their queued figure, which was not verified against the ledger`)
  }
  if (report.mayHavePostedNotCounted.length > 0) {
    parts.push(`sync log(s) ${report.mayHavePostedNotCounted.join(', ')} are cancelled but may have reached the ledger and are NOT counted, so the true-up may recognise revenue a reversal already took out`)
  }
  if (report.heldShadowNotCounted.length > 0) {
    parts.push(`sync log(s) ${report.heldShadowNotCounted.join(', ')} are shadows held by the parallel run (IMS sent no reversal; the incumbent system owns it) and are NOT counted, so a true-up IMS posts once the hold is lifted may recognise revenue the incumbent system's reversal already took out`)
  }
  return `Order ${orderRef}: the deferred-revenue true-up netted UNEARNED_REV_REVERSAL rows it cannot vouch for - ${parts.join('; ')}. The arithmetic is unchanged (report only); check the unearned revenue account for this order.`
}

// ---------------------------------------------------------------------------
// HOLD-OUT (owner decision C, replacing the report-only M5/M6 behaviour above for the asserted-counted rows).
//
// An order whose deferral netting COUNTS an operator-asserted UNEARNED_REV_REVERSAL on its queued figure is not trued up: its
// shipments are not journaled this run (no revenue, no COGS, no stamp) and the run says so, exactly like an unreadable reversal. It
// resumes by itself on the first run after an operator confirms the journal (lib/domain/accounting/asserted-journal-confirmation.ts).
// A row that moves no unearned revenue (an allocation-only journal) or whose lines cannot be read does not hold the order out here
// (the unreadable case has its own withhold).
// ---------------------------------------------------------------------------

/** The counted, operator-asserted, still-unconfirmed reversal rows whose unearned-revenue debit the netting rests on. */
export function heldOutAssertedUnearnedRows<T extends UnearnedReversalSyncRow>(
  rows: T[],
  confirmedSyncLogIds: ReadonlySet<string>,
  unearnedRevenueAccount: string,
): T[] {
  return countedUnearnedReversalRows(rows).filter((row) => {
    if (ledgerStanding(row) !== 'ASSERTED_POSTED' || confirmedSyncLogIds.has(row.id)) return false
    const debit = unearnedReversalDebit(row, unearnedRevenueAccount)
    return debit != null && debit > 0.005
  })
}

/** The operator-facing sentence for an order held out of the true-up, naming the rows to confirm. */
export function describeHeldOutAssertedUnearned(orderRef: string, rows: Array<{ id: string }>): string {
  return `Order ${orderRef}: HELD OUT of the deferred-revenue true-up. Its unearned revenue netting rests on ${rows.length} UNEARNED_REV_REVERSAL journal(s) (sync log ${rows.map((row) => row.id).join(', ')}) that an OPERATOR settled as posted by typing in a document id, and nobody has confirmed them in the ledger. Its shipments were NOT journaled this run (no revenue, no COGS, no stamp) and resume on the first run after the journal(s) are confirmed in Xero and recorded with "Confirm in Xero" on the sync page.`
}
