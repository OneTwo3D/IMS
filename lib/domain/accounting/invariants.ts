import { isDeferralMarkCleared } from '@/lib/domain/accounting/revenue-deferral-state'
import { isOperatorClosedPreCutoffRow, OPERATOR_CLOSED_PRE_CUTOFF_WHERE } from '@/lib/domain/accounting/pre-cutoff-closed-row'
import { isRefundAwaitingPayment, wasRefundHeldForPayment } from '@/lib/domain/sales/refund-payment-hold'
import { heldUnearnedReversalKey, parseRefundHeldEntries } from '@/lib/domain/sales/refund-held-entries'
import { db } from '@/lib/db'
import { Prisma } from '@/app/generated/prisma/client'
import { isCreditNotePostingEnabled, refundCreditNoteHandedOff } from '@/lib/domain/sales/refund-credit-note-evidence'
import { WAITING_REFUND_JOURNAL_UNSETTLED } from '@/lib/domain/sales/waiting-refund-text'
import { STOCK_TRACKED_PRODUCT_TYPES } from '@/lib/domain/inventory/backorder-policy'
// decimal-boundary-ok: report-only (accounting invariant finding details)
import { allocationDebitRecreateTargets, allocationPassRaisedNoJournalByDesign, parseAllocationDebitPasses, sumAllocationDebitPasses } from '@/lib/domain/accounting/allocation-debit-passes'
import { decimalToNumber, type DecimalLike } from '@/lib/decimal'
import { isFullyShippedTerminalStatus } from '@/lib/domain/accounting/revenue-recognition'
import { LEDGER_STANDING_SELECT, SHADOWED_OBLIGATION_WHERE, isShadowedObligation, ledgerStanding, workSlotStanding } from '@/lib/domain/accounting/ledger-standing'
import { loadInventoryGlReconciliation } from '@/lib/domain/accounting/inventory-gl-reconciliation'
import type { LevelItemState } from '@/lib/domain/accounting/allocated-level'
import { ALLOCATED_OPENING_COMMAND, describeOpeningRecordState } from '@/lib/domain/accounting/allocated-opening-journal'
import { loadAllocatedInventoryGlReconciliation, loadStoredAllocatedOpenItem, scanShippedOrderAllocatedResidue, type AllocatedInventoryGlReconciliationResult, type ShippedOrderAllocatedResidueScan } from '@/lib/domain/accounting/allocated-inventory-gl-reconciliation'
import { loadCogsGlReconciliation } from '@/lib/domain/accounting/cogs-gl-reconciliation'
import { COGS_CROSS_CHECK_FLOWS, TRANSIT_CROSS_CHECK_FLOWS, crossCheckSubledgerAgainstQueuedJournals, type SubledgerCrossCheck } from '@/lib/domain/accounting/subledger-journal-cross-check'
import { loadTransitGlReconciliation } from '@/lib/domain/accounting/transit-gl-reconciliation'
import { ledgerComparisonNotRunFindings } from '@/lib/domain/accounting/ledger-comparison-not-run'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { businessDay } from '@/lib/domain/accounting/daily-batch-event-date'
import { openInvoiceBasisDeferral, type OpenDeferralInputs } from '@/lib/domain/accounting/invoice-basis-deferral'
import { chunkOrderIds } from '@/lib/domain/accounting/daily-batch-discount-fence'
import { findNothingToShipOrderIds, NOTHING_TO_SHIP_CANDIDATE_WHERE } from '@/lib/domain/accounting/no-shipment-release'
import { reversalRecordVerdict } from '@/lib/domain/sales/refund-reversal-record'
import { findDurableShadowRecords, type ShadowEvidenceClient } from '@/lib/domain/outbound-shadow/durable-evidence'

/**
 * Every A2 batch ref an order's allocation debit rests on: the latest stamp plus every recorded pass. The stamp is REPLACED by each
 * pass, so it says nothing of an earlier pass that may have posted live. null = the history is absent or unreadable (or a pass
 * with money names no batch), which proves nothing, so a caller deciding "held" must read it as NOT held.
 */
export function allocationBatchRefsForHold(order: { inventoryAllocatedBatchRef?: string | null; allocationBatchPasses?: unknown }): string[] | null {
  const passes = parseAllocationDebitPasses(order.allocationBatchPasses)
  if (passes === null) return null
  const refs = new Set<string>()
  const latest = order.inventoryAllocatedBatchRef?.trim()
  if (latest) refs.add(latest)
  for (const pass of passes) {
    const ref = pass.batchRef?.trim()
    if (ref) refs.add(ref)
    else if (pass.amount !== 0) return null
  }
  return refs.size > 0 ? [...refs] : null
}

export type AccountingInvariantSeverity = 'info' | 'warning' | 'critical'

export type AccountingInvariantFinding = {
  severity: AccountingInvariantSeverity
  code: string
  orderId?: string
  shipmentId?: string
  refundId?: string
  syncLogId?: string
  message: string
  details: unknown
}

export type AccountingInvariantReport = {
  checkedAt: string
  findings: AccountingInvariantFinding[]
  summary: {
    total: number
    info: number
    warning: number
    critical: number
  }
}

type AccountingSyncStatus = 'PENDING' | 'PROCESSING' | 'SYNCED' | 'FAILED'

type SalesOrderAccountingRow = {
  id: string
  orderNumber: string | null
  externalOrderNumber: string | null
  status: string
  // Optional so existing pure-evaluator callers/fixtures that don't supply it are
  // treated as "unknown" (the check below fires only when paidAt is explicitly
  // null — i.e. a payment reversal cleared it). The DB loader always selects it.
  paidAt?: Date | string | null
  revenueDeferredDate: Date | string | null
  // unpaid-invoice deferral: INVOICE = deferred from the invoice while unpaid (switch `xero_defer_unpaid_invoiced_revenue_enabled`). Absent/NULL = PAID.
  revenueDeferralBasis?: string | null
  // Unpaid-invoice deferral: what an unwind (invoice deleted or voided) already took back out of Unearned Revenue.
  revenueDeferralUnwoundAmount?: DecimalLike | null
  // o3d-0qoo: the exact A1 batch referenceId stamped on this row in the same
  // transaction as revenueDeferredDate. Optional for the same reason as paidAt
  // (pure-evaluator fixtures); the DB loader always selects it. Absent/null means
  // a pre-migration row, which can only be matched by deriving from the stamp.
  revenueDeferredBatchRef?: string | null
  unearnedRevenueAmount: DecimalLike
  // The gift card flags of its lines: an order that sold only gift cards defers nothing and has no journal. Absent = unknown.
  lines?: ReadonlyArray<{ giftCard?: boolean | null }>
  inventoryAllocatedDate: Date | string | null
  // o3d-0qoo: the exact A2 batch referenceId (pairs with inventoryAllocatedDate).
  inventoryAllocatedBatchRef?: string | null
  // o3d-gzfm: the pass history (`SalesOrder.allocationBatchPasses`). The ref above is the LATEST pass's;
  // an earlier pass is only visible here. Optional for pure-evaluator fixtures; absent = one batch.
  allocationBatchPasses?: unknown
  allocationBatchAmount: DecimalLike
  shipments: Array<{
    id: string
    status: string
    shipmentJournalDate: Date | string | null
    revenueRecognizedAmount: DecimalLike
    cogsBatchAmount: DecimalLike
    // ACC-H12: set on a shipment whose COGS the batch relieved straight from Inventory before the order was
    // deferred. Optional so pure-evaluator fixtures that predate it type-check; absent means "costed the ordinary way".
    cogsRelievedFromInventoryAt?: Date | string | null
  }>
  refunds: Array<{
    id: string
    creditNoteNumber: string | null
    accountingCreditNoteId: string | null
    totalBase: DecimalLike
    accountingRetryRequired: boolean
    accountingWarning: string | null
    accountingRetrySyncs: unknown
    // scjz.70: a revenue-only chargeback intentionally posts NO COGS/unearned
    // reversal (only the credit note), so it must be exempt from the reversal-
    // evidence requirement below. Optional: the Prisma select always provides it;
    // absent (e.g. legacy fixtures) is treated as a normal (non-chargeback) refund.
    chargeback?: boolean
    // scjz.71: durable — whether a COGS/unearned reversal was staged for this refund.
    reversalStaged?: boolean
    // o3d-hqvrp.35: when the refund was entered, and what its totals mean. A refund entered BEFORE the
    // order's A1 deferral is netted out of the deferral itself (see revenueDeferralAmount), so it does not
    // need the refund-aware tie-out. Optional: absent (fixtures) reads as "not known to be pre-batch".
    refundedAt?: Date | string | null
    totalsBasis?: string | null
    /** Where the refund's returned units came from, and where they went. Optional for pure-evaluator fixtures. */
    returnShipmentQty?: unknown
    returnWarehouseId?: string | null
    // The A1 adjustment journal that netted this refund; its log must still be live (see below).
    deferralAdjustmentRef?: string | null
    /** A refund that waits, or waited, for its payment (lib/domain/sales/refund-payment-hold.ts). */
    paymentState?: string | null
    heldEntries?: unknown
    /** What this refund's staging gave back out of Unearned, and whether it staged at all. */
    unearnedReversedAmount?: DecimalLike
    reversalStagingState?: string | null
  }>
}

export type StrandedDeferralRow = {
  id: string
  orderNumber: string | null
  externalOrderNumber: string | null
  status: string
  refundStatus: string
  revenueDeferredDate: Date | string | null
  unearnedRevenueAmount: DecimalLike
  revenueDeferralUnwoundAmount?: DecimalLike
  shipments: Array<{ shipmentJournalDate: Date | string | null; cogsRelievedFromInventoryAt: Date | string | null; revenueRecognizedAmount: DecimalLike }>
  refunds: Array<{ accountingRetryRequired: boolean; reversalStagingState: string | null; unearnedReversedAmount: DecimalLike; unearnedReversalParkedAmount: DecimalLike }>
}

/**
 * o3d-o97 r4 — THE REFUSALS, LOADED ON THEIR OWN TERMS.
 *
 * `SalesOrderRefund.allocationBasisUnresolved` is set when a refund could not establish what was
 * still open on the order's Allocated Inventory contra, so it deliberately credited less than the
 * account holds — or nothing. r3 reported it from inside the per-order loop above, which is fed by
 * a query that excludes `refundStatus: 'FULL'` and `status: 'CANCELLED'` and is bounded by the
 * sync-log retention window. A refusal is written almost exclusively on a FULL refund (that is the
 * last moment anything will take the residue out), so the report filtered out precisely the
 * refusals that cost money, and the branch broke its own rule — a refusal an operator cannot see is
 * not a remedy — in the same area for the second time.
 *
 * This row set is therefore loaded by its OWN query, with none of those filters and no window: the
 * pounds do not stop sitting in the account because the order reached a terminal state or because
 * six months went by. Group A2 excludes a fully-refunded order for ever and Group B relieves only what a waiting dispatched
 * shipment itself cost, so no automatic path will take out the unresolved part. The finding stands until the refund's note is cleared.
 *
 * o3d-o97 r5: "almost exclusively on a FULL refund" is no longer true, and the query is what makes
 * that safe. r4 made a refusal WITHHOLD the line reversal rather than un-cap it, so a PARTIAL
 * refund that could not establish the open balance now credits nothing where it would have credited
 * pounds — and r5 records that on the refund row for exactly the same reason a full one is
 * recorded. Such an order is still inside both batch windows, so a later refund may yet settle it;
 * the finding names what was withheld until one does.
 */
type UnresolvedAllocationBasisRefundRow = {
  id: string
  orderId: string
  creditNoteNumber: string | null
  allocationBasisUnresolved: string | null
  /** Owner decision C: the unearned revenue reversal this refund PARKED on an unconfirmed operator-asserted journal (null: nothing parked). */
  unearnedReversalParkedAmount?: DecimalLike
  allocatedReliefAmount?: DecimalLike
  order?: {
    orderNumber?: string | null
    externalOrderNumber?: string | null
    status?: string
    refundStatus?: string | null
    inventoryAllocatedDate?: Date | string | null
    allocationBatchAmount?: DecimalLike
  } | null
}

/**
 * o3d-2sm1 — REFUNDS WHOSE REVERSAL STAGING COMMITTED AND WAS NEVER RECORDED.
 *
 * Loaded on the same terms and for the same reason as the refusal row set above: the state is
 * written almost exclusively on a FULL refund (only a full refund un-stages the order), so the
 * per-order query's `refundStatus: { not: 'FULL' }` filters out precisely the rows that carry it,
 * and its `postedShipments` requirement would additionally miss an unshipped order whose only owed
 * reversal is the unearned one. Neither filter applies here.
 */
type ReversalNeverRecordedRefundRow = {
  id: string
  orderId: string
  creditNoteNumber: string | null
  totalBase: DecimalLike
  accountingRetryRequired: boolean
  accountingRetrySyncs: unknown
  accountingWarning: string | null
  allocatedReliefAmount?: DecimalLike
  /**
   * o3d-2sm1 (Codex r1): the witness. Optional here for the same reason it is nullable in the
   * database — a row written before the column existed carries nothing, and that absence is the
   * third state, not the second.
   */
  reversalStagingState?: unknown
  order?: {
    orderNumber?: string | null
    externalOrderNumber?: string | null
    status?: string
    refundStatus?: string | null
    revenueDeferredDate?: Date | string | null
    unearnedRevenueAmount?: DecimalLike
  } | null
}

type ShipmentAccountingRow = {
  id: string
  orderId: string
  status: string
  shipmentJournalDate: Date | string | null
  // o3d-0qoo: the exact Group-B batch referenceId (pairs with shipmentJournalDate).
  shipmentJournalBatchRef?: string | null
  revenueRecognizedAmount: DecimalLike
  cogsBatchAmount: DecimalLike
  releaseOnly?: boolean
  cogsRelievedFromInventoryAt?: Date | string | null
  order: {
    id: string
    orderNumber: string | null
    status: string
    revenueDeferredDate: Date | string | null
    unearnedRevenueAmount?: DecimalLike
    inventoryAllocatedDate: Date | string | null
    /** Every refund, deleted ones too: a deleted full refund is what cleared the mark. */
    refunds?: Array<{ createdAt: Date | string; unearnedReversedAmount: DecimalLike; unearnedReversalParkedAmount: DecimalLike }>
  }
}

/**
 * Costed straight from Inventory AFTER a full refund cleared the deferral mark, so there was no revenue left to record on it.
 * A shipment costed straight from Inventory BEFORE the order was deferred looks the same but should carry revenue. The two are
 * told apart by a refund that had already taken deferred revenue back when the shipment was costed: the order was deferred by
 * then, and a shipment is only costed this way while the mark is not standing.
 */
function costedAfterMarkCleared(shipment: ShipmentAccountingRow): boolean {
  const costedAt = shipment.cogsRelievedFromInventoryAt
  if (costedAt == null || !isDeferralMarkCleared({
    revenueDeferredDate: shipment.order.revenueDeferredDate,
    unearnedRevenueAmount: shipment.order.unearnedRevenueAmount ?? null,
  })) return false
  return (shipment.order.refunds ?? []).some((refund) => (
    new Date(refund.createdAt) < new Date(costedAt)
    && decimalToNumber(refund.unearnedReversedAmount ?? 0) + decimalToNumber(refund.unearnedReversalParkedAmount ?? 0) > 0
  ))
}

type AccountingSyncLogRow = {
  id: string
  connector: string
  type: string
  status: AccountingSyncStatus | string
  referenceType: string
  referenceId: string
  externalTransactionId: string | null
  payload: unknown
  errorMessage: string | null
  retryCount: number
  createdAt: Date | string
  syncedAt: Date | string | null
  /**
   * o3d-1e7sl (D5): the two columns `ledgerStanding` / `workSlotStanding` need beside status + id.
   * REQUIRED: a collector that forgot them would read every operator-typed SYNCED row as the connector's.
   */
  settlementBasis: string | null
  abandonedBeforeRemoteCall: boolean | null
}

export type AccountingInvariantRows = {
  /**
   * o3d-gzfm: start of the sync-log retention window the rows were read over. An earlier A2 pass whose
   * batch is dated before it is not asked about (its log may have been pruned). Optional: absent = no bound.
   */
  historicalBatchCutoff?: Date | null
  salesOrders: SalesOrderAccountingRow[]
  postedShipments: ShipmentAccountingRow[]
  syncLogs: AccountingSyncLogRow[]
  /**
   * Of the A2-stamped orders read with no allocation amount, those with nothing physical to ship (the no-shipment release's
   * own predicate): A2 stamps them at zero cost and raises no journal for them. Optional: absent = none.
   */
  nothingToShipOrderIds?: string[]
  /** Read only where a refund says it is waiting. Optional: absent = credit notes post. */
  creditNotePostingEnabled?: boolean
  /** Refunds whose credit note posting was marked handled in the exception inbox. Read with `creditNotePostingEnabled`. */
  markedHandledCreditNoteRefundIds?: ReadonlySet<string>
  /**
   * The daily batch references (of the unpaid orders read) whose posting the producer hold recorded as a shadow, PROVEN by the
   * durable shadow record (the sync rows expire with retention; the record does not). Optional: absent or empty = no batch is known
   * to have been held, so every stamp reads as posted revenue exactly as before.
   */
  durablyShadowedBatchRefs?: string[]
  /**
   * o3d-o97 r4: every refund carrying an unresolved allocated-inventory basis, whatever its order's
   * refund status, lifecycle status or age. REQUIRED, not optional: a collector that forgets it
   * would drop the findings silently, which is the exact failure this field exists to end.
   */
  unresolvedAllocationBasisRefunds: UnresolvedAllocationBasisRefundRow[]
  /**
   * o3d-2sm1: every refund still owing accounting whose reversal staging committed without its
   * syncs ever being recorded. REQUIRED for the same reason as the field above — a collector that
   * forgot it would make the drop invisible again, which is the whole defect.
   */
  reversalNeverRecordedRefunds: ReversalNeverRecordedRefundRow[]
  /**
   * Unpaid-invoice deferral: every order Group A1 deferred FROM its invoice whose deferral is not yet unwound and whose
   * invoice is gone (none linked, or Xero reported it voided) or which is CANCELLED. CANCELLED orders are deliberately
   * included: the lifecycle checks above skip them, and a cancelled order never ships, so nothing would release it.
   * Optional for pure-evaluator fixtures; the DB loader always reads it.
   */
  strandedInvoiceBasisDeferrals?: StrandedInvoiceBasisDeferralRow[]
  /** Open orders whose deferral mark a full refund cleared, for `strandedDeferredRevenue`. */
  markClearedOrders?: StrandedDeferralRow[]
  /** Finished, refunded orders carrying an A2 debit: their Allocated Inventory should be closed. Report-only. */
  finishedRefundedAllocations?: StrandedInvoiceBasisDeferralRow[]
  /**
   * The outcome of `sales_order_allocation_passes_do_not_account_for_amount` over every order with a recorded A2 debit above zero.
   * A tally, not the rows: the loader evaluates each page as it reads it (see {@link tallyAllocationDebitPasses}), so the lifetime set of
   * orders and their pass JSON is never held in memory. Optional for pure-evaluator fixtures (absent = not checked); the DB loader always builds it.
   */
  allocationDebitPasses?: AllocationDebitPassTally
  /**
   * Refunds that should have restocked at once, no longer owe accounting, and show neither a return movement nor a record of what
   * they restocked, although what they refund had shipped: their restock failed and the accounting was released anyway. Optional for fixtures; the DB loader always reads it.
   */
  unbookedRefundRestocks?: Array<{ id: string; orderId: string; creditNoteNumber: string | null }>
}

/**
 * One order whose recorded A2 debit (`allocationBatchAmount` > 0) is checked against its pass history. Loaded on its own terms (every
 * order, any status, no retention window): a debit the passes do not account for is unprovable for the life of the order.
 */
export type AllocationDebitPassCheckRow = {
  id: string
  orderNumber: string | null
  externalOrderNumber: string | null
  status: string
  createdAt: Date | string | null
  inventoryAllocatedDate: Date | string | null
  allocationBatchAmount: DecimalLike | null
  allocationBatchPasses: unknown
}

/** What the pass-history check keeps of the orders it has read: the per-order findings, and counters for the one aggregated population. */
export type AllocationDebitPassTally = {
  findings: AccountingInvariantFinding[]
  preMigrationCount: number
  preMigrationTotal: number
  preMigrationSampleOrderIds: string[]
}

export function emptyAllocationDebitPassTally(): AllocationDebitPassTally {
  return { findings: [], preMigrationCount: 0, preMigrationTotal: 0, preMigrationSampleOrderIds: [] }
}

/**
 * The deploy of the migration that added `SalesOrder.allocationBatchPasses` (its migration timestamp). An order whose pass history is
 * NULL and whose debit was staged BEFORE this instant predates the column: expected, bounded, never repairable by inference. After it,
 * every writer goes through `buildAllocationDebitOrderUpdate`, so NULL (or a history that does not sum) is a writer that bypassed it.
 */
export const ALLOCATION_PASSES_MIGRATION_CUTOFF = new Date('2026-09-11T09:00:00.000Z')
/** The history must sum to the recorded amount within half a penny. */
export const ALLOCATION_PASSES_SUM_TOLERANCE = 0.005
const ALLOCATION_PASSES_PRE_MIGRATION_SAMPLE = 50

export type StrandedInvoiceBasisDeferralRow = OpenDeferralInputs & {
  id: string
  orderNumber: string | null
  externalOrderNumber: string | null
  status: string
  accountingInvoiceId: string | null
  revenueDeferralUnwindOwedAt: Date | string | null
  revenueDeferralUnwindReason: string | null
  revenueDeferralBasis: string | null
  /** Set by the operator's no-refund close: the order's unshipped units are gone for good. */
  noRefundClosedAt?: Date | string | null
  inventoryAllocatedDate?: Date | string | null
  allocationBatchAmount?: DecimalLike | null
  /**
   * o3d-9su94: whether the A2 journal(s) carrying `allocationBatchAmount` are proved posted to the ledger (CONFIRMED_POSTED). Under the
   * producer hold the batch still stamps the amount while the journal is only a HELD_SHADOW, so the amount alone proves no debit. The loader
   * always sets it; the stranded-Allocated arithmetic counts the order only on 'CONFIRMED_POSTED' (absent reads as not proved).
   */
  allocationDebitStanding?: 'CONFIRMED_POSTED' | 'NOT_POSTED'
  allocationReversalAmount?: DecimalLike | null
  allocationShipmentRelief?: ReadonlyArray<{ allocatedReliefAmount: DecimalLike | null }>
  allocationRefundRelief?: ReadonlyArray<{ allocatedReliefAmount: DecimalLike | null }>
}

type AccountingInvariantClient = {
  salesOrder: {
    findMany(args: unknown): Promise<SalesOrderAccountingRow[]>
  }
  shipment: {
    findMany(args: unknown): Promise<ShipmentAccountingRow[]>
  }
  accountingSyncLog: {
    findMany(args: unknown): Promise<AccountingSyncLogRow[]>
  }
  // The unbooked-restock read: the oldest movement kept, the refunds' return movements and what had shipped. Optional: a double without them reports none.
  stockMovement?: {
    findFirst(args: unknown): Promise<{ createdAt: Date } | null>
    findMany(args: unknown): Promise<Array<{ referenceId: string | null }>>
  }
  shipmentLine?: { findMany(args: unknown): Promise<Array<{ lineId: string; shipment: { shippedAt: Date | null } }>> }
  // Reads outbound_shadow_writes for the held-batch proof. Optional: a double without it simply proves nothing (nothing is held).
  $queryRaw?: ShadowEvidenceClient['$queryRaw']
  // o3d-o97 r4: the refusal query, and REQUIRED — unlike `setting` below, which has a documented
  // default. A double that omits it would make every refusal invisible, which is the failure this
  // whole row set exists to end, and it would do so without any signal at all.
  salesOrderRefund: {
    // One delegate, two selects (o3d-2sm1). The signature names the older of the two row shapes and
    // the second call casts its own result — the alternative, a row type that is the union of both
    // selects, would make every field of both optional and lose the compiler's hold on either.
    findMany(args: unknown): Promise<UnresolvedAllocationBasisRefundRow[]>
  }
  setting?: {
    findUnique(args: unknown): Promise<{ value: string } | null>
  }
  // The handled marks of refund credit notes. Optional: a double without it has none, so nothing is excused.
  accountingPostingRefusal?: {
    findMany(args: unknown): Promise<Array<{ referenceId: string }>>
  }
}

// o3d-1e7sl (D5): WHAT COUNTS AS A "LIVE" SYNC ROW is the work slot (ledger-standing.ts: PENDING / PROCESSING
// / SYNCED, the unique indexes' own predicate), asked of the module through `rowHoldsWorkSlot` below instead of
// a status set restated here. It is an EXISTENCE reading (D2): an operator-typed SYNCED row still counts as
// the posting being there - and is reported (`accounting_sync_evidence_operator_asserted`), never silently.
const IDEMPOTENCY_REQUIRED_STATUSES = new Set(['PENDING', 'PROCESSING', 'SYNCED', 'FAILED'])
const DAILY_BATCH_TYPES = new Set([
  'DAILY_BATCH_REVENUE_DEFERRAL',
  'DAILY_BATCH_INVENTORY_ALLOC',
  'DAILY_BATCH_GROUP_B',
])
const REFUND_REVERSAL_TYPES = new Set([
  'COGS_REVERSAL',
  'UNEARNED_REV_REVERSAL',
])
const DEFAULT_SYNC_LOG_RETENTION_MONTHS = 6

function dateKey(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = typeof value === 'string' ? new Date(value) : value
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString().slice(0, 10)
}

function orderLabel(order: { orderNumber: string | null; externalOrderNumber?: string | null; id: string }): string {
  return order.orderNumber ?? order.externalOrderNumber ?? order.id
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function payloadIdempotencyKey(payload: unknown): string | null {
  if (!isRecord(payload)) return null
  return typeof payload._idempotencyKey === 'string' && payload._idempotencyKey.trim()
    ? payload._idempotencyKey
    : null
}

function lineAmount(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value ?? 0)
  return Number.isFinite(n) ? n : 0
}

/**
 * Sum the debit and credit columns of a journal payload's lines. Returns null
 * when the payload carries no journal lines (e.g. a daily-batch metadata-only
 * payload), so callers only balance-check actual journals.
 */
function journalLineTotals(payload: unknown): { debit: number; credit: number; lineCount: number } | null {
  if (!isRecord(payload) || !Array.isArray(payload.lines)) return null
  let debit = 0
  let credit = 0
  let lineCount = 0
  for (const line of payload.lines) {
    if (!isRecord(line)) continue
    debit += lineAmount(line.debit)
    credit += lineAmount(line.credit)
    lineCount += 1
  }
  if (lineCount === 0) return null
  return { debit, credit, lineCount }
}

function retrySyncTypes(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set()
  return new Set(value.flatMap((entry) => (
    isRecord(entry) && typeof entry.type === 'string' ? [entry.type] : []
  )))
}

function buildSummary(findings: AccountingInvariantFinding[]): AccountingInvariantReport['summary'] {
  return findings.reduce<AccountingInvariantReport['summary']>(
    (summary, finding) => {
      summary.total += 1
      summary[finding.severity] += 1
      return summary
    },
    { total: 0, info: 0, warning: 0, critical: 0 },
  )
}

function rowHoldsWorkSlot(log: AccountingSyncLogRow): boolean {
  return workSlotStanding(log).slot === 'OCCUPIED'
}

function liveSyncLogIndexKey(type: string, referenceId: string, referenceType: string): string {
  return `${type}\u0000${referenceType}\u0000${referenceId}`
}

// Live Xero daily-batch logs carry a digest-suffixed referenceId
// (buildDailyBatchReferenceId -> `<group>-<date>-<8 hex>`), while the invariant's
// expected key, like any bare (digest-less) log, is the bare `<group>-<date>`. Strip a trailing 8-hex
// digest so a digest-suffixed log still matches the bare expected key (scjz.37).
function stripDailyBatchDigest(referenceId: string): string {
  return referenceId.replace(/-[0-9a-f]{8}$/, '')
}

const DAILY_BATCH_LOG_TYPES = new Set([
  'DAILY_BATCH_REVENUE_DEFERRAL',
  'DAILY_BATCH_INVENTORY_ALLOC',
  'DAILY_BATCH_GROUP_B',
])

// o3d-0qoo: two indexes, because the two lookup paths need different strictness.
//  - `exact`: every live log under the referenceId as written. A row that carries a
//    persisted batch ref is matched here and ONLY here — the ref is the literal
//    referenceId the batch wrote, so any bridging would widen the match beyond the
//    single journal it names.
//  - `digestBridged`: `exact` plus the digest-stripped aliases (scjz.37). Only the
//    legacy derive-from-stamp path uses it, since a bare derived key is all a
//    pre-migration row has to offer against a digest-suffixed Xero log.
type LiveSyncLogIndex = {
  exact: Set<string>
  digestBridged: Set<string>
}

function buildLiveSyncLogIndex(syncLogs: AccountingSyncLogRow[]): LiveSyncLogIndex {
  const exact = new Set<string>()
  const digestBridged = new Set<string>()
  for (const log of syncLogs) {
    // A shadow (the producer-side hold recorded it instead of queuing the posting) is evidence that the obligation was
    // seen and deliberately not produced: the batch it belongs to is not "stamped with nothing behind it". It is not a
    // live row and is indexed for this question only.
    // A row an operator closed through the pre-cut-off exit (proven never sent) explains the stamp the same way a shadow does.
    if (!rowHoldsWorkSlot(log) && !isShadowedObligation(log) && !isOperatorClosedPreCutoffRow(log)) continue
    const key = liveSyncLogIndexKey(log.type, log.referenceId, log.referenceType)
    exact.add(key)
    digestBridged.add(key)
    // Also index the digest-stripped key so a digest-suffixed Xero daily-batch
    // log matches the bare `<group>-<date>` the invariant expects.
    if (DAILY_BATCH_LOG_TYPES.has(log.type)) {
      const bare = stripDailyBatchDigest(log.referenceId)
      if (bare !== log.referenceId) {
        digestBridged.add(liveSyncLogIndexKey(log.type, bare, log.referenceType))
      }
    }
  }
  return { exact, digestBridged }
}

// referenceType is required: an earlier version made it optional and, when
// omitted, matched a sync log of the right type+referenceId under *any*
// referenceType. That loose match could cross entity kinds (e.g. a DailyBatch
// log satisfying a SalesOrderRefund lookup that shared a referenceId), so the
// evidence check is now keyed on the full (type, referenceType, referenceId)
// triple — every call site already supplies referenceType (scjz.75).
function hasLiveSyncLog(
  syncLogIndex: Set<string>,
  type: string,
  referenceId: string,
  referenceType: string,
): boolean {
  return syncLogIndex.has(liveSyncLogIndexKey(type, referenceId, referenceType))
}

// Legacy fallback ONLY (o3d-0qoo). Kept because pre-migration rows carry no
// persisted batch ref and never will — they have nothing but the stage stamp.
// It is wrong whenever a batch crossed UTC midnight: both daily syncs capture the
// batch date once at run start and write the stage stamps with later new Date()
// calls, so a batch keyed `A1-2026-01-01` can leave a stamp of 2026-01-02T00:0x:xxZ.
function expectedDailyBatchReference(prefix: 'A1' | 'A2' | 'B', stagedAt: Date | string | null): string | null {
  const key = dateKey(stagedAt)
  return key ? `${prefix}-${key}` : null
}

// o3d-0qoo: the persisted referenceId wins whenever the row has one — it IS the
// referenceId the batch wrote, so it survives a midnight crossing and needs no
// digest bridging. Only a row without one falls back to deriving from the stamp,
// which is why the derive helper and the digest bridge both stay.
function dailyBatchSyncEvidence(
  syncLogIndex: LiveSyncLogIndex,
  group: 'A1' | 'A2' | 'B',
  logType: string,
  persistedReferenceId: string | null | undefined,
  stagedAt: Date | string | null,
): { expectedReferenceId: string | null; referenceSource: 'persisted' | 'derived'; hasSyncEvidence: boolean } {
  const persisted = persistedReferenceId?.trim()
  if (persisted) {
    return {
      expectedReferenceId: persisted,
      referenceSource: 'persisted',
      hasSyncEvidence: hasLiveSyncLog(syncLogIndex.exact, logType, persisted, 'DailyBatch'),
    }
  }
  const derived = expectedDailyBatchReference(group, stagedAt)
  return {
    expectedReferenceId: derived,
    referenceSource: 'derived',
    hasSyncEvidence: derived
      ? hasLiveSyncLog(syncLogIndex.digestBridged, logType, derived, 'DailyBatch')
      : false,
  }
}



/**
 * o3d-hqvrp.35: the lifecycle tie-out used to skip EVERY refunded order, because a refund's Unearned
 * Revenue reversal adjusts the deferred base outside the recognised sum. A refund entered before the
 * order's A1 deferral posts no reversal at all - its net value was taken out of the deferral itself - so
 * for an order whose every refund is NET-basis and predates the deferral, recognised revenue must still
 * equal the deferred amount, and a stranded Unearned balance (the 110 vs 70 case) is visible here.
 * Any other refund (after the deferral, legacy gross totals, or an unknown time) keeps the old skip.
 */
function refundsAllNettedIntoDeferral(order: SalesOrderAccountingRow): boolean {
  return order.refunds.every((refund) => refundNettedIntoDeferral(order, refund))
}

function refundNettedIntoDeferral(order: SalesOrderAccountingRow, refund: SalesOrderAccountingRow['refunds'][number]): boolean {
  const deferredAt = order.revenueDeferredDate == null ? null : new Date(order.revenueDeferredDate).getTime()
  if (deferredAt == null || Number.isNaN(deferredAt)) return false
  if (refund.totalsBasis !== 'NET' || refund.refundedAt == null) return false
  const refundedAt = new Date(refund.refundedAt).getTime()
  return !Number.isNaN(refundedAt) && refundedAt < deferredAt
}

/** Staged, gave back no Unearned Revenue and brought no goods back: there is no journal it should have raised. */
function stagedWithNothingToReverse(refund: SalesOrderAccountingRow['refunds'][number]): boolean {
  if (refund.reversalStagingState == null || decimalToNumber(refund.unearnedReversedAmount ?? 0) !== 0) return false
  return refund.returnWarehouseId == null || (Array.isArray(refund.returnShipmentQty) && refund.returnShipmentQty.length === 0)
}

/**
 * Revenue still sitting in Unearned on an order whose deferral mark a full refund cleared: what Group A1 stored, less what
 * was unwound, recorded as recognised on shipments and given back by the live refunds. No batch will ever release it. A
 * deleted refund is not counted: a delete is refused once its Unearned reversal may have posted. 0 where a live refund has
 * still to stage, or predates the record of what it gave back (cannot be established).
 */
function strandedDeferredRevenue(order: StrandedDeferralRow): number {
  if (!isDeferralMarkCleared(order) || order.refundStatus === 'FULL' || order.status === 'CANCELLED') return 0
  if (order.refunds.some((refund) => refund.accountingRetryRequired
    || (refund.unearnedReversedAmount == null && refund.reversalStagingState !== 'NOT_STAGED'))) return 0
  // Every journaled shipment, as refund staging counts them. That includes one costed before payment: `unearnedRevenueAmount`
  // is the WHOLE order's figure (`a1DeferralFor().storedAmount`), only the A1 journal leaves that shipment's share out, so
  // the share has to come off here to reach what is in the ledger. One costed after the mark was cleared records none.
  const recognised = order.shipments
    .filter((shipment) => shipment.shipmentJournalDate != null)
    .reduce((sum, shipment) => sum + decimalToNumber(shipment.revenueRecognizedAmount), 0)
  // A PARKED reversal is still in Unearned Revenue, but not stranded: it is reported on its own (critical, with its amount) by
  // sales_order_refund_unearned_reversal_parked, and "Confirm in Xero" posts it. Counting it here too would ask for a journal
  // by hand that the release then posts a second time. Once released it counts at the amount that was really reversed.
  const givenBack = order.refunds.reduce((sum, refund) => sum + decimalToNumber(refund.unearnedReversedAmount ?? 0) + decimalToNumber(refund.unearnedReversalParkedAmount ?? 0), 0)
  return Math.round((decimalToNumber(order.unearnedRevenueAmount) - decimalToNumber(order.revenueDeferralUnwoundAmount ?? 0) - recognised - givenBack) * 100) / 100
}

/**
 * Whether goods came back with this refund from a shipment whose cost had already been booked (one that left before its
 * order was paid): that cost is owed a reversal, whenever the revenue was deferred. A refund that recorded no source
 * shipments but named a return warehouse is taken as one that did.
 */
function refundReturnedBookedGoods(order: SalesOrderAccountingRow, refund: SalesOrderAccountingRow['refunds'][number]): boolean {
  if (refund.refundedAt == null) return true
  const refundedAt = new Date(refund.refundedAt).getTime()
  const booked = new Set(order.shipments
    .filter((shipment) => shipment.cogsRelievedFromInventoryAt != null && new Date(shipment.cogsRelievedFromInventoryAt).getTime() <= refundedAt)
    .map((shipment) => shipment.id))
  if (booked.size === 0) return false
  if (!Array.isArray(refund.returnShipmentQty)) return refund.returnWarehouseId != null
  return (refund.returnShipmentQty as Array<{ shipmentId?: string; qty?: number } | null>)
    .some((entry) => !!entry?.shipmentId && booked.has(entry.shipmentId) && Number(entry.qty) > 0)
}
/**
 * How long a still-owed revenue-deferral unwind keeps the stranded-Allocated finding quiet. The nightly unwind reverses the whole open
 * Allocated debit of a cancelled order together with the deferral, so for a normal run (nightly, a few retries over a weekend) a finding
 * would only invite a hand-posted reversal the unwind then credits a second time. But the unwind REFUSES (stamps nothing, stays owed)
 * when the open deferral cannot be proved or its journal is not known posted, and then the debit would stay unreported for good. Three
 * days covers a weekend of nightly retries; past it the finding is reported again, worded as "the unwind is still owed".
 */
export const UNWIND_OWED_SUPPRESSION_DAYS = 3

/** Nothing more will ship from an order in one of these. */
const FINISHED_ORDER_STATUSES = ['SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED']

/**
 * The pass-history check, one page of orders at a time. The proof refuses (fails closed, GBP 0.00 credited) unless the passes sum to the
 * recorded amount, but that refusal is only seen when a refund or orphan reversal touches the order, possibly months later. Populations:
 * a NULL history on a debit whose stamp predates the migration is expected and bounded (counted into ONE info finding); everything else is
 * one finding per order. Orders with a null amount (including the un-stage path, which nulls amount and history together) are out of scope.
 *
 * THE STAGING TIME IS `inventoryAllocatedDate` AND NOTHING ELSE. The declared allocation rewrite clears that stamp and leaves the debit
 * standing, so a null stamp does not say when the debit was written; `createdAt` is only the EARLIEST it can have been. An order created at
 * or after the cutoff was therefore certainly staged after it; an older one with no stamp is unknown, and is never counted as pre-migration.
 */
export function tallyAllocationDebitPasses(tally: AllocationDebitPassTally, orders: readonly AllocationDebitPassCheckRow[]): AllocationDebitPassTally {
  for (const order of orders) {
    const amount = decimalToNumber(order.allocationBatchAmount ?? 0)
    if (!(amount > 0)) continue
    const passes = parseAllocationDebitPasses(order.allocationBatchPasses)
    const recordedSum = passes ? sumAllocationDebitPasses(passes) : null
    if (recordedSum !== null && Math.abs(recordedSum - amount) <= ALLOCATION_PASSES_SUM_TOLERANCE) continue
    const absent = order.allocationBatchPasses == null
    const stagedAt = order.inventoryAllocatedDate
    if (absent && stagedAt != null && new Date(stagedAt) < ALLOCATION_PASSES_MIGRATION_CUTOFF) {
      tally.preMigrationCount += 1
      tally.preMigrationTotal += amount
      if (tally.preMigrationSampleOrderIds.length < ALLOCATION_PASSES_PRE_MIGRATION_SAMPLE) tally.preMigrationSampleOrderIds.push(order.id)
      continue
    }
    const createdBeforeCutoff = order.createdAt == null || new Date(order.createdAt) < ALLOCATION_PASSES_MIGRATION_CUTOFF
    const stagingTimeUnknown = absent && stagedAt == null && createdBeforeCutoff
    // A legible, non-empty history that is SHORT of the amount may be a debit seeded before the column existed and then incremented through the
    // single writer (which appends to an empty history but adds to the legacy debit). An old createdAt does not PROVE that, so it is never hidden
    // in an aggregate: it is its own per-order warning, flagged `possibleLegacyPortion`. An order created after the cutoff cannot carry a legacy
    // portion, so the same shortfall there stays critical, as does a sum above the amount, an empty or an illegible history.
    const shortOfAmount = passes !== null && passes.length > 0 && recordedSum !== null && recordedSum < amount
    const possibleLegacyPortion = shortOfAmount && createdBeforeCutoff
    const label = order.orderNumber ?? order.externalOrderNumber ?? order.id
    const reason = absent ? 'absent' : passes === null ? 'illegible' : shortOfAmount ? 'short_of_amount' : 'does_not_sum'
    const history = reason === 'absent' ? 'is absent' : reason === 'illegible' ? 'is illegible' : `sums to £${(recordedSum ?? 0).toFixed(2)}`
    // Say only what the row proves: the two cases an old order leaves open do not assert that a writer bypassed the single A2 writer.
    const explanation = possibleLegacyPortion
      ? 'the shortfall may be a debit recorded before the pass history existed and added to since, or a write that bypassed the single A2 writer; the row cannot say which'
      : stagingTimeUnknown
        ? 'no staging date is recorded, so whether the debit predates the pass history or was written without going through the single A2 writer cannot be established'
        : 'something wrote the amount without going through the single A2 writer'
    tally.findings.push({
      severity: possibleLegacyPortion ? 'warning' : 'critical',
      code: 'sales_order_allocation_passes_do_not_account_for_amount',
      orderId: order.id,
      message: `Sales order ${label} records an A2 debit of £${amount.toFixed(2)} but its pass history ${history}, so the debit cannot be proved and any refund or reversal against it will be refused — ${explanation}`,
      details: {
        population: possibleLegacyPortion ? 'short_history_possible_legacy_portion' : stagingTimeUnknown ? 'no_history_staging_time_unknown' : 'post_migration_bypassed_writer',
        reason,
        ...(shortOfAmount ? { shortfall: Math.round((amount - (recordedSum ?? 0)) * 10000) / 10000, possibleLegacyPortion } : {}),
        status: order.status,
        inventoryAllocatedDate: order.inventoryAllocatedDate,
        allocationBatchAmount: amount,
        passesSum: recordedSum,
      },
    })
  }
  return tally
}

export function evaluateAccountingInvariantRows(rows: AccountingInvariantRows, options: { now?: Date } = {}): AccountingInvariantFinding[] {
  const findings: AccountingInvariantFinding[] = []
  const syncLogIndex = buildLiveSyncLogIndex(rows.syncLogs)

  for (const refund of rows.unbookedRefundRestocks ?? []) {
    findings.push({
      severity: 'warning',
      code: 'refund_return_stock_not_booked',
      orderId: refund.orderId,
      refundId: refund.id,
      message: `Refund ${refund.creditNoteNumber ?? refund.id} names a return warehouse but no returned stock was ever booked for it, while its accounting is no longer pending. Check the order's return movements and the warehouse count, and book any missing units with a stock adjustment.`,
      details: {},
    })
  }

  for (const shipment of rows.postedShipments) {
    // A release record for an order with nothing to ship: no cost of goods ever, and no journal when refunds had
    // already taken the whole deferral.
    if (shipment.releaseOnly && decimalToNumber(shipment.revenueRecognizedAmount) <= 0) continue
    const { expectedReferenceId, referenceSource, hasSyncEvidence } = dailyBatchSyncEvidence(
      syncLogIndex,
      'B',
      'DAILY_BATCH_GROUP_B',
      shipment.shipmentJournalBatchRef,
      shipment.shipmentJournalDate,
    )

    if (!hasSyncEvidence) {
      findings.push({
        severity: 'warning',
        code: 'shipment_posted_without_sync_evidence',
        orderId: shipment.orderId,
        shipmentId: shipment.id,
        message: `Shipment ${shipment.id} is marked posted but has no live Group B sync evidence`,
        details: {
          shipmentStatus: shipment.status,
          shipmentJournalDate: shipment.shipmentJournalDate,
          expectedReferenceId,
          referenceSource,
          orderNumber: shipment.order.orderNumber,
        },
      })
    }

    if (decimalToNumber(shipment.revenueRecognizedAmount) <= 0 && !costedAfterMarkCleared(shipment)) {
      findings.push({
        severity: 'critical',
        code: 'shipment_posted_missing_revenue_amount',
        orderId: shipment.orderId,
        shipmentId: shipment.id,
        message: `Shipment ${shipment.id} is marked posted with no revenue batch amount`,
        details: {
          revenueRecognizedAmount: decimalToNumber(shipment.revenueRecognizedAmount),
        },
      })
    }

    if (!shipment.releaseOnly && decimalToNumber(shipment.cogsBatchAmount) <= 0) {
      findings.push({
        severity: 'critical',
        code: 'shipment_posted_missing_cogs_amount',
        orderId: shipment.orderId,
        shipmentId: shipment.id,
        message: `Shipment ${shipment.id} is marked posted with no COGS batch amount`,
        details: {
          cogsBatchAmount: decimalToNumber(shipment.cogsBatchAmount),
        },
      })
    }
  }

  for (const log of rows.syncLogs) {
    if (!log.referenceType.trim() || !log.referenceId.trim()) {
      findings.push({
        severity: 'critical',
        code: 'accounting_sync_missing_reference',
        syncLogId: log.id,
        message: `Accounting sync log ${log.id} is missing reference metadata`,
        details: {
          connector: log.connector,
          type: log.type,
          referenceType: log.referenceType,
          referenceId: log.referenceId,
          status: log.status,
        },
      })
    }

    // A posted (or to-be-posted) journal must balance: total debits == total
    // credits. The suite previously only checked that evidence existed, never the
    // amounts, so an unbalanced journal could reach the GL undetected (scjz.38).
    if (rowHoldsWorkSlot(log)) {
      const totals = journalLineTotals(log.payload)
      if (totals && Math.abs(totals.debit - totals.credit) > 0.005) {
        findings.push({
          severity: 'critical',
          code: 'accounting_sync_journal_unbalanced',
          syncLogId: log.id,
          message: `Accounting sync log ${log.id} journal is unbalanced (debit ${totals.debit.toFixed(2)} != credit ${totals.credit.toFixed(2)})`,
          details: {
            connector: log.connector,
            type: log.type,
            referenceType: log.referenceType,
            referenceId: log.referenceId,
            debit: Math.round(totals.debit * 100) / 100,
            credit: Math.round(totals.credit * 100) / 100,
            lineCount: totals.lineCount,
          },
        })
      }
    }

    // o3d-1e7sl (D5, D2): A POSTING THAT IS "THERE" ONLY ON AN OPERATOR'S WORD IS SAID TO BE. The row counts as
    // evidence (so the "no sync evidence" findings stay quiet, as they did), but nothing about it was read
    // from the ledger: the document id is what somebody typed in. One finding per such row.
    if (rowHoldsWorkSlot(log) && workSlotStanding(log).asserted) {
      findings.push({
        severity: 'info',
        code: 'accounting_sync_evidence_operator_asserted',
        syncLogId: log.id,
        message: `Accounting sync log ${log.id} counts as evidence of a posting only on an operator's assertion `
          + `(document ${log.externalTransactionId?.trim() || 'id not recorded'} was typed in; IMS did not verify it against the ledger)`,
        details: {
          connector: log.connector,
          type: log.type,
          referenceType: log.referenceType,
          referenceId: log.referenceId,
          status: log.status,
          standing: ledgerStanding(log),
        },
      })
    }

    if (
      IDEMPOTENCY_REQUIRED_STATUSES.has(log.status) &&
      !DAILY_BATCH_TYPES.has(log.type) &&
      !payloadIdempotencyKey(log.payload)
    ) {
      findings.push({
        severity: 'warning',
        code: 'accounting_sync_missing_idempotency_key',
        syncLogId: log.id,
        message: `Accounting sync log ${log.id} has no idempotency key in its payload`,
        details: {
          connector: log.connector,
          type: log.type,
          referenceType: log.referenceType,
          referenceId: log.referenceId,
          status: log.status,
        },
      })
    }

    if (log.status === 'FAILED') {
      findings.push({
        severity: 'warning',
        code: 'accounting_sync_failed',
        syncLogId: log.id,
        message: `Accounting sync log ${log.id} is failed and requires retry or investigation`,
        details: {
          connector: log.connector,
          type: log.type,
          referenceType: log.referenceType,
          referenceId: log.referenceId,
          retryCount: log.retryCount,
          errorMessage: log.errorMessage,
        },
      })

      if (!log.errorMessage?.trim()) {
        findings.push({
          severity: 'critical',
          code: 'accounting_sync_failed_without_error',
          syncLogId: log.id,
          message: `Accounting sync log ${log.id} failed without a visible error message`,
          details: {
            connector: log.connector,
            type: log.type,
            referenceType: log.referenceType,
            referenceId: log.referenceId,
            retryCount: log.retryCount,
          },
        })
      }
    }
  }

  const shadowedBatchRefs = new Set(rows.durablyShadowedBatchRefs ?? [])
  const nothingToShip = new Set(rows.nothingToShipOrderIds ?? [])
  for (const order of rows.salesOrders) {
    const label = orderLabel(order)
    const hasA1 = order.revenueDeferredDate != null
    const hasA2 = order.inventoryAllocatedDate != null
    const postedShipments = order.shipments.filter((shipment) => shipment.shipmentJournalDate != null)
    // ACC-H12: a shipment costed on shipment legitimately precedes payment and Group A1/A2, so it is neither
    // "revenue posted without payment" nor "posted without prior staging". It stays in `postedShipments` for the
    // tie-out and refund checks, which apply to it as to any other.
    const stagedPostedShipments = postedShipments.filter((shipment) => shipment.cogsRelievedFromInventoryAt == null)

    // Lifecycle tie-out (scjz.75): once an order has fully shipped and every
    // recognizable (SHIPPED) shipment has posted its Group-B revenue, the sum of
    // the shipments' recognized revenue must equal the A1 deferred amount — the
    // terminal-status true-up exists precisely to absorb rounding so it lands
    // exactly. A divergence beyond rounding means revenue is stranded in
    // deferral or over-recognized. Refunded orders are skipped: their
    // UNEARNED_REV_REVERSAL adjusts the deferred base outside this sum, which a
    // refund-reversal-aware tie-out (scjz.68) must account for separately. The
    // `every` guard skips orders mid-recognition (a SHIPPED shipment still
    // awaiting its next daily batch), where recognized < deferred is expected.
    if (
      hasA1 &&
      isFullyShippedTerminalStatus(order.status) &&
      refundsAllNettedIntoDeferral(order) &&
      postedShipments.length > 0 &&
      order.shipments.every((shipment) => shipment.shipmentJournalDate != null || shipment.status !== 'SHIPPED')
    ) {
      const deferred = decimalToNumber(order.unearnedRevenueAmount) - decimalToNumber(order.revenueDeferralUnwoundAmount ?? 0)
      const recognized = postedShipments.reduce(
        (sum, shipment) => sum + decimalToNumber(shipment.revenueRecognizedAmount),
        0,
      )
      if (deferred > 0 && Math.abs(recognized - deferred) > 0.01) {
        findings.push({
          severity: 'warning',
          code: 'sales_order_recognized_revenue_deferral_mismatch',
          orderId: order.id,
          message: `Sales order ${label} is fully shipped but recognized Group-B revenue (${recognized.toFixed(2)}) does not tie out to A1 deferred revenue (${deferred.toFixed(2)})`,
          details: {
            status: order.status,
            unearnedRevenueAmount: deferred,
            recognizedRevenueTotal: Math.round(recognized * 100) / 100,
            postedShipmentCount: postedShipments.length,
            difference: Math.round((recognized - deferred) * 100) / 100,
          },
        })
      }
    }

    // A1 revenue deferral is only ever staged for a paid order (the daily batch
    // selects paidAt != null), so a posted order whose paidAt is now null had its
    // payment reversed (chargeback) without a compensating credit note — recognized
    // revenue with no cash, otherwise invisible to reconciliation (scjz.42/.72).
    // Require durable accounting evidence (the external credit-note id), not the
    // locally-generated creditNoteNumber which is assigned at refund creation
    // before the credit-note sync queues — otherwise a never-synced/failed refund
    // would falsely suppress exactly the missing-accounting case this surfaces.
    const creditNotes = order.refunds.filter((refund) => refund.accountingCreditNoteId != null)
    const postedRevenue = decimalToNumber(order.unearnedRevenueAmount)
    const creditedTotal = creditNotes.reduce((sum, refund) => sum + decimalToNumber(refund.totalBase), 0)
    // A credit note only compensates the reversed payment if it covers the posted
    // revenue. A prior PARTIAL refund must NOT suppress the finding. When the posted
    // amount is unknown (<= 0) fall back to presence to avoid false positives.
    const fullyCompensated = creditNotes.length > 0
      && (postedRevenue <= 0 || creditedTotal + 0.01 >= postedRevenue)
    // unpaid-invoice deferral: an order Group A1 deferred from its invoice while unpaid never took that deferral from a payment, so
    // revenue with no cash is its ordinary state (an open receivable), not a reversed payment.
    if ((hasA1 || hasA2 || stagedPostedShipments.length > 0) && order.paidAt === null && !fullyCompensated && order.revenueDeferralBasis !== 'INVOICE') {
      // Held by the parallel run: every posting leg IMS stamped on this order was a shadow (IMS sent nothing, and the incumbent
      // system owns the journals), proven by the durable shadow record, and no shipment journal rests on it. A shadow never sets
      // a credit-note id either, so "no compensating credit note" is the held state, not a missing one. Still reported (a warning,
      // not silence): the incumbent system's ledger is where the reversed payment must be checked.
      const batchRef = (value: string | null | undefined) => (value?.trim() ? value.trim() : null)
      const a1Ref = batchRef(order.revenueDeferredBatchRef)
      const a2Ref = batchRef(order.inventoryAllocatedBatchRef)
      // EVERY A2 pass counts (the stamp is only the latest, and a reset that un-stages the allocation clears the stamp but keeps the
      // pass history and the debit amount): an order carries an A2 leg whenever it has ANY pass history or a recorded debit, stamp or not.
      const hasA2Leg = hasA2 || order.allocationBatchPasses != null || (order.allocationBatchAmount != null && decimalToNumber(order.allocationBatchAmount) !== 0)
      const a2Refs = hasA2Leg ? allocationBatchRefsForHold(order) : []
      const heldByParallelRun = postedShipments.length === 0
        && (hasA1 || hasA2Leg)
        && (!hasA1 || (a1Ref !== null && shadowedBatchRefs.has(a1Ref)))
        && (!hasA2Leg || (a2Refs !== null && a2Refs.every((ref) => shadowedBatchRefs.has(ref)) && (!hasA2 || (a2Ref !== null && a2Refs.includes(a2Ref)))))
      findings.push({
        severity: heldByParallelRun ? 'warning' : 'critical',
        code: 'revenue_posted_without_payment',
        orderId: order.id,
        message: heldByParallelRun
          ? `Sales order ${label} has its revenue/allocation batches held as shadows by the parallel run (IMS sent no journal; the incumbent system owns them) but paidAt is cleared and no compensating credit note exists in IMS — check whether the incumbent system recognised revenue for a reversed payment`
          : `Sales order ${label} has posted revenue/allocation but paidAt is cleared and no compensating credit note exists — a reversed payment left recognized revenue without cash`,
        details: {
          heldByParallelRun,
          status: order.status,
          revenueDeferredDate: order.revenueDeferredDate,
          inventoryAllocatedDate: order.inventoryAllocatedDate,
          postedShipmentCount: postedShipments.length,
          unearnedRevenueAmount: decimalToNumber(order.unearnedRevenueAmount),
        },
      })
    }

    // o3d-hqvrp.35: a refund the batch netted out of the deferral carries the adjustment journal that did it. A
    // journal with no live sync row is a deferral adjustment that never reached (or left) the ledger, so
    // Unearned Revenue is overstated by the refund until the recreate sweep rebuilds it.
    for (const refund of order.refunds) {
      const adjustmentRef = refund.deferralAdjustmentRef?.trim()
      if (!adjustmentRef) continue
      if (!hasLiveSyncLog(syncLogIndex.exact, 'DAILY_BATCH_REVENUE_DEFERRAL', adjustmentRef, 'DailyBatch')) {
        findings.push({
          severity: 'warning',
          code: 'refund_deferral_adjustment_without_sync_evidence',
          orderId: order.id,
          message: `Sales order ${label} has a refund netted out of its revenue deferral by adjustment ${adjustmentRef}, but no live daily batch sync row carries it`,
          details: { refundId: refund.id, expectedReferenceId: adjustmentRef, totalBase: decimalToNumber(refund.totalBase) },
        })
      }
    }

    // An order that sold only gift cards is stamped with nothing to defer: no journal and no amount is missing.
    const giftCardsOnly = (order.lines?.length ?? 0) > 0 && order.lines!.every((line) => line.giftCard === true) && decimalToNumber(order.unearnedRevenueAmount) === 0
    if (hasA1 && !giftCardsOnly) {
      const { expectedReferenceId, referenceSource, hasSyncEvidence } = dailyBatchSyncEvidence(
        syncLogIndex,
        'A1',
        'DAILY_BATCH_REVENUE_DEFERRAL',
        order.revenueDeferredBatchRef,
        order.revenueDeferredDate,
      )

      if (!hasSyncEvidence) {
        findings.push({
          severity: 'warning',
          code: 'sales_order_revenue_deferral_without_sync_evidence',
          orderId: order.id,
          message: `Sales order ${label} has A1 revenue deferral but no live daily batch sync evidence`,
          details: {
            status: order.status,
            revenueDeferredDate: order.revenueDeferredDate,
            expectedReferenceId,
            referenceSource,
            unearnedRevenueAmount: decimalToNumber(order.unearnedRevenueAmount),
          },
        })
      }
    }

    // A2 stamps an order with nothing physical to ship at zero cost, with no journal and no amount to be missing.
    const zeroCostByNature = nothingToShip.has(order.id) && !(decimalToNumber(order.allocationBatchAmount) > 0)

    if (hasA2 && !zeroCostByNature) {
      // o3d-gzfm: ask about EVERY A2 batch the order contributed to, not just the latest pass's stamp.
      // The first target is the current stamp (unchanged); the rest come from the pass history and are
      // bounded by the retention window. Each finding carries its batch reference so two findings on
      // one order are distinguishable.
      const targets = order.allocationBatchPasses == null
        ? [{ batchRef: order.inventoryAllocatedBatchRef ?? null, stagedAt: order.inventoryAllocatedDate, index: 0 }]
        : allocationDebitRecreateTargets({
          allocationBatchAmount: null,
          allocationBatchPasses: order.allocationBatchPasses,
          inventoryAllocatedBatchRef: order.inventoryAllocatedBatchRef?.trim() || null,
          inventoryAllocatedDate: null,
        }, { retentionCutoff: rows.historicalBatchCutoff ?? null }).map((target, index) => ({
          batchRef: target.batchRef,
          stagedAt: index === 0 ? order.inventoryAllocatedDate : target.stagedAt,
          index,
        })).filter((target) => target.index === 0
          // An earlier pass that raised no journal by design (no log id, zero amount) has none to be missing.
          || !target.batchRef || !allocationPassRaisedNoJournalByDesign(order.allocationBatchPasses, target.batchRef))
      for (const target of targets) {
        const { expectedReferenceId, referenceSource, hasSyncEvidence } = dailyBatchSyncEvidence(
          syncLogIndex,
          'A2',
          'DAILY_BATCH_INVENTORY_ALLOC',
          target.batchRef,
          target.stagedAt,
        )

        if (!hasSyncEvidence) {
          findings.push({
            severity: 'warning',
            code: 'sales_order_inventory_allocation_without_sync_evidence',
            orderId: order.id,
            message: `Sales order ${label} has A2 inventory allocation but no live daily batch sync evidence`,
            details: {
              status: order.status,
              inventoryAllocatedDate: order.inventoryAllocatedDate,
              expectedReferenceId,
              referenceSource,
              allocationBatchAmount: decimalToNumber(order.allocationBatchAmount),
            },
          })
        }
      }
    }

    if (hasA2 && !hasA1) {
      findings.push({
        severity: 'critical',
        code: 'sales_order_inventory_allocated_without_revenue_deferral',
        orderId: order.id,
        message: `Sales order ${label} has A2 inventory allocation without A1 revenue deferral`,
        details: {
          status: order.status,
          inventoryAllocatedDate: order.inventoryAllocatedDate,
          allocationBatchAmount: decimalToNumber(order.allocationBatchAmount),
        },
      })
    }

    if (hasA1 && !giftCardsOnly && decimalToNumber(order.unearnedRevenueAmount) <= 0) {
      findings.push({
        severity: 'warning',
        code: 'sales_order_revenue_deferral_missing_amount',
        orderId: order.id,
        message: `Sales order ${label} has A1 revenue deferral with no deferred amount`,
        details: {
          revenueDeferredDate: order.revenueDeferredDate,
          unearnedRevenueAmount: decimalToNumber(order.unearnedRevenueAmount),
        },
      })
    }

    if (hasA2 && !zeroCostByNature && decimalToNumber(order.allocationBatchAmount) <= 0) {
      findings.push({
        severity: 'warning',
        code: 'sales_order_inventory_allocation_missing_amount',
        orderId: order.id,
        message: `Sales order ${label} has A2 inventory allocation with no allocation amount`,
        details: {
          inventoryAllocatedDate: order.inventoryAllocatedDate,
          allocationBatchAmount: decimalToNumber(order.allocationBatchAmount),
        },
      })
    }

    if (hasA1 && hasA2 && new Date(order.inventoryAllocatedDate as Date | string) < new Date(order.revenueDeferredDate as Date | string)) {
      findings.push({
        severity: 'warning',
        code: 'sales_order_stage_dates_out_of_order',
        orderId: order.id,
        message: `Sales order ${label} has A2 inventory allocation before A1 revenue deferral`,
        details: {
          revenueDeferredDate: order.revenueDeferredDate,
          inventoryAllocatedDate: order.inventoryAllocatedDate,
        },
      })
    }

    // A full refund clears both marks and keeps both amounts: such a shipment was staged, whether or not the order is open again.
    const markCleared = isDeferralMarkCleared(order)
    const staged = (hasA1 || markCleared) && (hasA2 || (markCleared && order.allocationBatchAmount != null))
    for (const shipment of stagedPostedShipments) {
      if (!staged) {
        findings.push({
          severity: 'critical',
          code: 'sales_order_shipment_posted_without_prior_stage',
          orderId: order.id,
          shipmentId: shipment.id,
          message: `Sales order ${label} has a posted shipment without prior A1/A2 staging`,
          details: {
            shipmentJournalDate: shipment.shipmentJournalDate,
            revenueDeferredDate: order.revenueDeferredDate,
            inventoryAllocatedDate: order.inventoryAllocatedDate,
          },
        })
      }
    }

    for (const refund of order.refunds) {
      const refundRetryTypes = retrySyncTypes(refund.accountingRetrySyncs)
      // scjz.70/.71: a chargeback is exempt from the reversal-evidence requirement
      // ONLY when it staged no COGS/unearned reversal (fully-shipped, credit-note-only).
      // A partial/deferred chargeback that staged an UNEARNED_REV_REVERSAL must still
      // have that evidence. `reversalStaged` is a DURABLE per-refund flag set at staging
      // time (accountingRetrySyncs is cleared once syncs queue, so it can't carry this).
      const chargebackExemptReversal = Boolean(refund.chargeback) && !refund.reversalStaged
      const hasPostedShipment = postedShipments.length > 0
      if (!hasPostedShipment) continue

      // A refund waiting for a journal to post has nothing to re-queue yet, and says why: that is not a fault to alert on.
      // The text alone proves nothing: it also needs evidence that the credit note was handed off.
      const waitsForJournal = refund.accountingRetrySyncs == null && refund.accountingWarning === WAITING_REFUND_JOURNAL_UNSETTLED
        && refundCreditNoteHandedOff({
          accountingCreditNoteId: refund.accountingCreditNoteId,
          creditNoteRows: rows.syncLogs.filter((log) => log.type === 'CREDIT_NOTE' && log.referenceType === 'SalesOrderRefund' && log.referenceId === refund.id),
          postingEnabled: rows.creditNotePostingEnabled !== false,
          markedHandled: rows.markedHandledCreditNoteRefundIds?.has(refund.id) === true,
        })
      if (refund.accountingRetryRequired && !waitsForJournal && (!refund.accountingWarning?.trim() || refundRetryTypes.size === 0)) {
        findings.push({
          severity: 'critical',
          code: 'refund_accounting_retry_not_visible',
          orderId: order.id,
          refundId: refund.id,
          message: `Refund ${refund.creditNoteNumber ?? refund.id} requires accounting retry but lacks visible retry details`,
          details: {
            accountingWarning: refund.accountingWarning,
            retrySyncTypes: [...refundRetryTypes],
          },
        })
      }

      const hasCreditNoteEvidence = Boolean(refund.accountingCreditNoteId) ||
        hasLiveSyncLog(syncLogIndex.exact, 'CREDIT_NOTE', refund.id, 'SalesOrderRefund') ||
        refundRetryTypes.has('CREDIT_NOTE')
      // Refund lookups key on the refund id, which is never digest-suffixed, so they
      // use the exact index (the bridge is daily-batch-only anyway).
      const hasReversalEvidence = hasLiveSyncLog(syncLogIndex.exact, 'COGS_REVERSAL', refund.id, 'SalesOrderRefund') ||
        hasLiveSyncLog(syncLogIndex.exact, 'UNEARNED_REV_REVERSAL', refund.id, 'SalesOrderRefund') ||
        [...refundRetryTypes].some((type) => REFUND_REVERSAL_TYPES.has(type))

      // WAITING FOR ITS PAYMENT IS NO FAULT: the credit note and the revenue journal are held on the refund until the money is paid back.
      const awaitingPayment = isRefundAwaitingPayment(refund)
      // PAID, AND THE HELD REVENUE JOURNAL IS NOT THERE: the allocation journal sent at the request must not stand in for it.
      const held = !awaitingPayment && wasRefundHeldForPayment(refund) ? parseRefundHeldEntries(refund.heldEntries) : null
      const heldJournalMissing = Boolean(held && held.unearned.length > 0) && !buildLiveSyncLogIndex(rows.syncLogs.filter((log) => (
        isRecord(log.payload) && log.payload._idempotencyKey === heldUnearnedReversalKey(refund.id)
      ))).exact.has(liveSyncLogIndexKey('UNEARNED_REV_REVERSAL', refund.id, 'SalesOrderRefund'))
        && !refundRetryTypes.has('UNEARNED_REV_REVERSAL')

      if (
        !awaitingPayment &&
        refund.accountingRetryRequired &&
        refundRetryTypes.size > 0 &&
        (
          !hasCreditNoteEvidence ||
          (decimalToNumber(refund.totalBase) > 0 && !hasReversalEvidence && !chargebackExemptReversal)
        )
      ) {
        findings.push({
          severity: 'critical',
          code: 'refund_accounting_retry_incomplete',
          orderId: order.id,
          refundId: refund.id,
          message: `Refund ${refund.creditNoteNumber ?? refund.id} requires accounting retry but retry details do not cover all missing accounting actions`,
          details: {
            orderNumber: label,
            totalBase: decimalToNumber(refund.totalBase),
            retrySyncTypes: [...refundRetryTypes],
            hasCreditNoteEvidence,
            hasReversalEvidence,
          },
        })
      }

      if (!awaitingPayment && !hasCreditNoteEvidence && !refund.accountingRetryRequired) {
        findings.push({
          severity: 'warning',
          code: 'refund_missing_credit_note_sync',
          orderId: order.id,
          refundId: refund.id,
          message: `Refund ${refund.creditNoteNumber ?? refund.id} is linked to posted shipments but has no credit-note sync evidence`,
          details: {
            orderNumber: label,
            postedShipmentIds: postedShipments.map((shipment) => shipment.id),
          },
        })
      }

      // scjz.70: a fully-shipped chargeback stages no COGS/unearned reversal (credit
      // note only), so don't flag it; but a partial/deferred chargeback that staged
      // an UNEARNED_REV_REVERSAL is still required to have that evidence.
      // A refund netted out of the deferral before the first batch owes no reversal, unless booked goods came back.
      const nothingToReverse = (refundNettedIntoDeferral(order, refund) && !refundReturnedBookedGoods(order, refund))
        || (markCleared && stagedWithNothingToReverse(refund))
      if (!awaitingPayment && ((!hasReversalEvidence && !nothingToReverse) || heldJournalMissing) && !refund.accountingRetryRequired && !chargebackExemptReversal && decimalToNumber(refund.totalBase) > 0) {
        findings.push({
          severity: 'warning',
          code: 'refund_missing_reversal_sync',
          orderId: order.id,
          refundId: refund.id,
          message: `Refund ${refund.creditNoteNumber ?? refund.id} is linked to posted shipments but has no reversal sync evidence`,
          details: {
            orderNumber: label,
            totalBase: decimalToNumber(refund.totalBase),
            postedShipmentIds: postedShipments.map((shipment) => shipment.id),
          },
        })
      }
    }
  }

  // o3d-o97 r4 — THE REFUSAL AN OPERATOR HAS TO BE ABLE TO ACT ON, FROM ITS OWN ROW SET.
  //
  // Emitted here rather than inside the per-order loop above, because that loop only ever sees the
  // orders the main query returns — and that query excludes `refundStatus: 'FULL'` and
  // `status: 'CANCELLED'` and is bounded by the retention window. A refusal is written almost
  // exclusively on a FULL refund, so r3's version reported nothing an operator would ever be shown.
  //
  // Critical, and standing: the refund reversed less than the Allocated Inventory account holds (or
  // nothing at all). On a FULL refund no sweep will take the remainder out (Group B relieves only what a
  // waiting dispatched shipment itself cost); on a partial (o3d-o97 r5, which records those too) the order
  // is still in both windows and a later refund may settle it. Either way the pounds are open and
  // unexplained now, so the finding stands until the refund's own note clears — `refundStatus` in
  // the details is what tells an operator which of the two they are looking at.
  for (const refund of rows.unresolvedAllocationBasisRefunds) {
    const note = refund.allocationBasisUnresolved?.trim()
    const order = refund.order ?? null
    const label = order?.orderNumber ?? order?.externalOrderNumber ?? refund.orderId
    // Owner decision C: an unearned revenue reversal parked until an operator confirms the journal it rests on. Critical and standing:
    // the refund's unearned revenue is still in the liability account until "Confirm in Xero" is recorded on the sync page.
    if (refund.unearnedReversalParkedAmount != null) {
      const parked = decimalToNumber(refund.unearnedReversalParkedAmount)
      findings.push({
        severity: 'critical',
        code: 'sales_order_refund_unearned_reversal_parked',
        orderId: refund.orderId,
        refundId: refund.id,
        message: `Refund ${refund.creditNoteNumber ?? refund.id} on order ${label} has £${parked.toFixed(2)} of unearned revenue reversal PARKED: it rests on an earlier UNEARNED_REV_REVERSAL journal an operator marked as posted by typing in a document id, which nobody has confirmed in the ledger. Open the journal in Xero and use "Confirm in Xero" on the sync page to release it (the amount is re-checked against the open balance then).`,
        details: { orderNumber: label, orderStatus: order?.status ?? null, refundStatus: order?.refundStatus ?? null, unearnedReversalParkedAmount: parked },
      })
    }
    if (!note) continue
    findings.push({
      severity: 'critical',
      code: 'sales_order_refund_allocation_basis_unresolved',
      orderId: refund.orderId,
      refundId: refund.id,
      message: `Refund ${refund.creditNoteNumber ?? refund.id} on order ${label} could not account for the order's allocated-inventory debit: ${note}`,
      details: {
        orderNumber: label,
        orderStatus: order?.status ?? null,
        refundStatus: order?.refundStatus ?? null,
        allocationBasisUnresolved: note,
        allocatedReliefAmount: decimalToNumber(refund.allocatedReliefAmount ?? 0),
        inventoryAllocatedDate: order?.inventoryAllocatedDate ?? null,
        allocationBatchAmount: decimalToNumber(order?.allocationBatchAmount ?? 0),
      },
    })
  }

  // THE A2 DEBIT THE RECORDED PASSES DO NOT ACCOUNT FOR. Judged order by order in `tallyAllocationDebitPasses` as the loader reads them.
  const allocationDebitPasses = rows.allocationDebitPasses
  if (allocationDebitPasses) {
    for (const finding of allocationDebitPasses.findings) findings.push(finding)
    if (allocationDebitPasses.preMigrationCount > 0) {
      findings.push({
        severity: 'info',
        code: 'sales_order_allocation_passes_do_not_account_for_amount',
        message: `${allocationDebitPasses.preMigrationCount} sales order(s) staged before the pass history existed record an A2 debit with no pass history; expected and bounded, never repairable by inference (a refund against one credits nothing automatically)`,
        details: {
          population: 'pre_migration_no_history',
          count: allocationDebitPasses.preMigrationCount,
          totalAllocationBatchAmount: Math.round(allocationDebitPasses.preMigrationTotal * 100) / 100,
          sampleOrderIds: allocationDebitPasses.preMigrationSampleOrderIds,
          migrationCutoff: ALLOCATION_PASSES_MIGRATION_CUTOFF.toISOString(),
        },
      })
    }
  }

  // o3d-2sm1 — A REVERSAL THAT WAS STAGED AND NEVER SENT, NAMED WHERE SOMEONE SEES IT — AND, IN ITS
  // OWN WORDS, THE ROWS THAT CANNOT SAY WHICH THEY ARE.
  //
  // `stageRefundAccountingReversals` committed for this refund — `reversalStagingState` is written
  // in the same transaction, in the statement before the un-stage — and the syncs it produced were
  // never recorded. The COGS reversal, the unearned reversal and the allocation reversal exist
  // nowhere: not as sync logs, not on the refund, and not derivable any more, because the same
  // transaction cleared the order's A1 deferral and A2 attribution. `retrySalesOrderRefundAccounting`
  // now refuses such a row rather than reporting success and letting the caller clear the flag; this
  // is what tells an operator the row is there before they go looking.
  //
  // Critical and standing: `accountingRetryRequired` is never cleared on this path, so the finding
  // lives until the reversal is raised by hand and the flag cleared with it. What it CANNOT see is a
  // row a pre-fix retry already cleared the flag on — those are gone from the query's bound and are
  // only reachable through the reconciliation's `terminal_refunded_order_missing_reversal_evidence`,
  // which is windowed by `refundedAt` and needs a posted shipment. Nothing here can invent them
  // back; what it can do is stop the set growing.
  //
  // AND A PRE-FIX RETRY IS NOT ONLY HISTORY: it is what serves between this branch's migration being
  // applied and this build starting, and it clears the bound on rows it has just lost. Nothing on
  // this table stops it — the migration ships no trigger, for reasons it sets out at length — so a
  // row cleared in that window is not reported here or anywhere else. That window is closed by
  // deploying differently (o3d-2sm1.1), not by this query.
  //
  // The un-stage having HAPPENED is part of the test, exactly as it is in the retry: a refund whose
  // staging committed while the order is still A1-deferred lost its syncs too, but a retry re-derives
  // them from the stamps that are still there, so it is recoverable rather than lost.
  for (const refund of rows.reversalNeverRecordedRefunds) {
    const verdict = reversalRecordVerdict(refund)
    if (verdict === 'nothing-lost') continue
    if (refund.order?.revenueDeferredDate) continue
    const order = refund.order ?? null
    const label = order?.orderNumber ?? order?.externalOrderNumber ?? refund.orderId
    const details = {
      orderNumber: label,
      orderStatus: order?.status ?? null,
      refundStatus: order?.refundStatus ?? null,
      revenueDeferredDate: order?.revenueDeferredDate ?? null,
      unearnedRevenueAmount: decimalToNumber(order?.unearnedRevenueAmount ?? 0),
      allocatedReliefAmount: decimalToNumber(refund.allocatedReliefAmount ?? 0),
      totalBase: decimalToNumber(refund.totalBase),
      accountingWarning: refund.accountingWarning,
    }
    if (verdict === 'undecidable') {
      // -----------------------------------------------------------------------------------------
      // o3d-2sm1 (Codex r1): SAID, NOT CLAIMED — AND NOT DROPPED.
      //
      // Nothing spoke for this row's staging — it predates `reversalStagingState`, or it was written
      // by a binary that does not set it — so nothing in the database distinguishes "staging
      // committed and its record was lost" from "staging never ran". Reporting it as the critical
      // above would be a fabricated accusation on every historical row that still owes accounting,
      // and the critical has to stay trustworthy because it is the only thing that says a reversal
      // WAS lost. Dropping it would recreate the silence this whole issue is about.
      //
      // So it gets its own code and its own severity: a standing warning naming a row an operator
      // has to decide by hand, against the ledger. It is bounded (the flag is the query's bound) and
      // it clears when the operator clears the flag, which is the same act that answers the question.
      //
      // WHAT STILL ADDS TO IT, SAID PLAINLY: the window between the migration being applied and the
      // new build serving. The predecessor creates refunds without the column, so its rows arrive
      // here as warnings rather than decided rows — which is the correct outcome, and the reason
      // this branch ships no trigger that would decide them instead. An earlier round shipped one
      // that did, and it decided them `nothing-lost`.
      //
      // AND THE HONEST HALF OF THAT SENTENCE: the predecessor's own retry can clear the flag on such
      // a row, which takes it outside this query's bound entirely. This report is then not the thing
      // that finds it, and nothing else is either. See o3d-2sm1.1.
      // -----------------------------------------------------------------------------------------
      findings.push({
        severity: 'warning',
        code: 'refund_reversal_record_undecidable',
        orderId: refund.orderId,
        refundId: refund.id,
        message: `Refund ${refund.creditNoteNumber ?? refund.id} on order ${label} still owes accounting and predates the record of whether its reversals were staged — it cannot be told apart from one whose staged reversals were lost, and the order's revenue deferral is already gone, so it must be decided against the ledger by hand`,
        details: { ...details, reversalStagingState: null },
      })
      continue
    }
    findings.push({
      severity: 'critical',
      code: 'refund_reversal_staged_never_recorded',
      orderId: refund.orderId,
      refundId: refund.id,
      message: `Refund ${refund.creditNoteNumber ?? refund.id} on order ${label} staged its accounting reversals but no record of them was ever written — they were never queued and cannot be derived again`,
      details,
    })
  }

  // Unpaid-invoice deferral: a deferral still open on an order whose invoice is gone, or which is cancelled. Nothing will
  // ever release it (no shipment of a voided invoice, or of a cancelled order, recognises revenue), so Unearned Revenue
  // is overstated by it until the daily batch's unwind posts (when the invoice was deleted or voided) or an operator
  // credits the order (a cancellation with its invoice still standing).
  const allocationShadowExcluded: string[] = []
  for (const order of rows.markClearedOrders ?? []) {
    const openAmount = strandedDeferredRevenue(order)
    if (!(openAmount > 0.01)) continue
    const label = order.orderNumber ?? order.externalOrderNumber ?? order.id.slice(0, 8)
    findings.push({
      severity: 'critical',
      code: 'sales_order_deferred_revenue_stranded',
      orderId: order.id,
      message: `Sales order ${label} has ${openAmount.toFixed(2)} left in Unearned Revenue that no daily batch will release: a full refund cleared its revenue deferral mark and the reversal did not cover it. Move it to Sales (or wherever the ledger shows it belongs) by journal`,
      details: { openAmount, unearnedRevenueAmount: decimalToNumber(order.unearnedRevenueAmount), refundStatus: order.refundStatus },
    })
  }

  for (const order of rows.strandedInvoiceBasisDeferrals ?? []) {
    if (order.revenueDeferralBasis !== 'INVOICE') continue
    // ALLOCATED INVENTORY: a CANCELLED order whose invoice is gone will neither ship nor be refunded, so whatever of A2's
    // debit is still open (recorded debit less every relief: shipments, refunds, reversals) stands for good unless the
    // cancel or the unwind reversed it.
    const invoiceGone = order.accountingInvoiceId == null || order.revenueDeferralUnwindOwedAt != null || order.revenueDeferralUnwoundAmount != null
    // o3d-04dyj R3-4: NOT ONLY CANCELLED ORDERS. A voided (or deleted) invoice whose deferral has been unwound leaves the
    // order's A2 debit open whatever the order's status: a PARTLY shipped order cannot be cancelled in IMS (a dispatched
    // shipment refuses it) and its unshipped remainder may never ship, so its debit is neither relieved by a shipment nor
    // by a refund (there is no invoice left to credit). The relief-aware open figure is the same for every status.
    const unwound = order.revenueDeferralUnwoundAmount != null
    // The unwind is still OWED (recorded, not yet posted) on a cancelled order: the nightly unwind reverses the whole open Allocated
    // debit with it, so a finding now would only invite a hand-posted reversal that the unwind then credits a second time. Reported
    // again once the unwind has run and the debit still stands, and ALSO once the unwind has been owed past the window below: the
    // unwind refuses (stays owed, stamps nothing) when it cannot prove the open deferral, so an unbounded wait would hide the debit
    // for good.
    const unwindStillOwed = order.revenueDeferralUnwindOwedAt != null && order.revenueDeferralUnwoundAmount == null
    const owedSince = unwindStillOwed ? new Date(order.revenueDeferralUnwindOwedAt as Date | string) : null
    // Bounded: an unwind that has been owed longer than the window is not "about to run", it is failing (see its error).
    const unwindOverdue = owedSince != null && (options.now ?? new Date()).getTime() - owedSince.getTime() > UNWIND_OWED_SUPPRESSION_DAYS * 86_400_000
    const allocationCandidate = invoiceGone && (order.status === 'CANCELLED' || unwound) && order.inventoryAllocatedDate != null
    // o3d-9su94: the stamped amount counts only when its A2 journal(s) are CONFIRMED_POSTED. A held (shadow) journal sent nothing to the ledger, so
    // the order carries no debit there to strand; it is left out and COUNTED (reported once after the loop), never silently dropped.
    if (allocationCandidate && order.allocationDebitStanding !== 'CONFIRMED_POSTED' && Math.abs(decimalToNumber(order.allocationBatchAmount ?? 0)) > 0.01) {
      allocationShadowExcluded.push(order.orderNumber ?? order.externalOrderNumber ?? order.id.slice(0, 8))
    } else if (allocationCandidate) {
      const relieved = [...(order.allocationShipmentRelief ?? []), ...(order.allocationRefundRelief ?? [])]
        .reduce((sum, row) => sum + decimalToNumber(row.allocatedReliefAmount ?? 0), 0)
      const openAllocated = Math.round((decimalToNumber(order.allocationBatchAmount ?? 0) - decimalToNumber(order.allocationReversalAmount ?? 0) - relieved) * 100) / 100
      // Either sign is wrong: open means a debit nothing will relieve; NEGATIVE means more was credited back than A2 debited.
      // Only an OPEN debit is held back while the unwind is owed and recent: an over-credit (negative open) is not something the unwind
      // reverses, so it always reports.
      const quietWhileOwed = unwindStillOwed && !unwindOverdue && openAllocated > 0
      if (Math.abs(openAllocated) > 0.01 && !quietWhileOwed) {
        const label = order.orderNumber ?? order.externalOrderNumber ?? order.id.slice(0, 8)
        const cancelled = order.status === 'CANCELLED'
        // Only a cancelled order or one the operator closed without a refund (`noRefundClosedAt`) is KNOWN never to ship what is open: an ordinary
        // COMPLETED order is not, and neither is an order with a dispatched shipment the daily batch has not journaled yet (journaling relieves part of the
        // debit itself, so a hand-posted reversal would credit it twice).
        const closedNoRefund = order.noRefundClosedAt != null
        const unjournaledDispatch = (order.shipments ?? []).some((shipment) => (shipment as { status?: string }).status === 'SHIPPED' && !shipment.shipmentJournalDate)
        const neverShips = (cancelled || closedNoRefund) && !unjournaledDispatch
        const state = cancelled ? 'is cancelled' : closedNoRefund ? 'was closed without a refund (its unshipped units will never ship) and its deferral is unwound' : `is ${order.status} (not cancelled) with its deferral unwound`
        // o3d-04dyj MED-5: a hand-posted reversal is only right when the units will NEVER ship. An order that is not cancelled may
        // still ship its remainder (Group B then relieves the debit itself, and a hand-posted reversal would credit it twice);
        // an order re-invoiced after the unwind has a live invoice again, so "no invoice" and "no refund" are not true of it.
        const reinvoiced = order.accountingInvoiceId != null
        findings.push({
          severity: openAllocated < 0 ? 'critical' : 'warning',
          code: 'invoice_basis_allocation_stranded',
          orderId: order.id,
          message: withLedgerCheck(openAllocated > 0
            ? `Sales order ${label} ${state} and the invoice its revenue was deferred from is gone, but £${openAllocated.toFixed(2)} of Group A2's Allocated Inventory debit is still open (the recorded debit less every reversal, shipment relief and refund relief). ${unwindStillOwed
              // The unwind has been owed past the window. It is the ONLY path for this reversal (it reverses the whole open debit itself), so
              // there is nothing to post by hand: a hand-posted journal would be reversed a second time when it finally runs. The finding names
              // the causes and how to fix them instead, and keeps reporting for as long as the unwind is owed.
              ? `The revenue-deferral unwind for this order has been owed since ${businessDay(owedSince) ?? 'an unknown date'} and has not run; the nightly unwind reverses this debit itself and is the only path for it, so do NOT post DR Inventory / CR Allocated Inventory by hand (the unwind would reverse it a second time when it runs). Fix the cause so the next nightly run can: the Group A1 unwind error on the daily-sync result names it. The usual ones are that the open deferral cannot be proved, that its deferral journal is not known to have reached the ledger, that the Allocated Inventory reversal was refused (see the allocation_reversal_* record on this order: no ledger, accounts not mapped, the connector not posting this journal type, an unproved debit), or that the accounting lock date reaches today (the whole batch then stages nothing). This finding keeps reporting until the unwind has run${reinvoiced ? '. A refund (credit note) of its new live invoice also relieves the debit: if one is coming, wait for it' : ''}`
              : unjournaledDispatch
              ? 'A dispatched shipment of this order has not been journaled yet and journaling it relieves part of this debit itself: wait for the daily batch to journal it. Do NOT post anything by hand (a hand-posted reversal is not recorded by IMS and would be reversed again by the nightly reversal). This finding clears by itself once the open figure is relieved or reversed'
              : neverShips
              // Cancelled or closed without a refund: the nightly unwind / Allocated reversal retry reverses the whole open debit and is the ONLY path for it.
              ? `The nightly run retries the Allocated reversal for this order every night and has not been able to raise it: fix the cause (the Group A1 Allocated reversal error on the daily-sync result and the allocation_reversal_* record on this order name it). Do NOT post DR Inventory / CR Allocated Inventory by hand (the nightly run is the only path for it and would reverse it a second time)${reinvoiced ? '. A refund (credit note) of its new live invoice also relieves the debit: if one is coming, wait for it' : ''}`
              // Not cancelled: its remainder may still ship. If it never will, the order's own Cancel (or Close without refund when partly shipped) reverses the
              // whole open debit automatically, which a hand-posted journal would then be reversed against a second time.
              : `If its unshipped units will still ship, this is expected and clears as they ship: do NOT post anything. If they will never ship, Cancel the order (or Close it without a refund if it is partly shipped): that reverses the open debit automatically. Do NOT post DR Inventory / CR Allocated Inventory by hand (the cancel or close would reverse it again)${reinvoiced ? '. A refund (credit note) of its new live invoice also relieves the debit: if one is coming, wait for it' : ''}`}${reinvoiced || unwindStillOwed ? '' : '; no refund is involved, as there is no invoice left to credit'}.`
            : `Sales order ${label} ${state} and the invoice its revenue was deferred from is gone, but £${(-openAllocated).toFixed(2)} MORE has been credited out of Allocated Inventory than Group A2 debited for it (reversals plus shipment and refund reliefs). Post DR Allocated Inventory / CR Inventory by hand for the excess.`),
          details: { status: order.status, unwound, unwindStillOwed, openAllocated, allocationBatchAmount: decimalToNumber(order.allocationBatchAmount ?? 0), allocationReversalAmount: decimalToNumber(order.allocationReversalAmount ?? 0) },
        })
      }
    }
    // Restated on the rows: only a deferral made from the invoice, not yet unwound, with its invoice gone or the order cancelled.
    if (order.revenueDeferralUnwoundAmount != null) continue
    if (!(order.status === 'CANCELLED' || order.accountingInvoiceId == null || order.revenueDeferralUnwindOwedAt != null)) continue
    const open = openInvoiceBasisDeferral(order)
    const label = order.orderNumber ?? order.externalOrderNumber ?? order.id.slice(0, 8)
    if (open.ok && !open.open.greaterThan('0.01')) continue
    const why = order.status === 'CANCELLED'
      ? 'the order is cancelled'
      : order.revenueDeferralUnwindOwedAt != null
        ? `its invoice was ${order.revenueDeferralUnwindReason === 'INVOICE_VOIDED' ? 'voided in Xero' : 'deleted'}`
        : 'it has no invoice'
    findings.push({
      severity: 'warning',
      code: 'invoice_basis_deferral_stranded',
      orderId: order.id,
      message: open.ok
        ? withLedgerCheck(`Sales order ${label} still holds £${open.open.toFixed(2)} of revenue deferred from its invoice in Unearned Revenue, but ${why}, so no shipment will release it`
          + (order.revenueDeferralUnwindOwedAt != null ? '; the daily batch owes its unwind and has not posted it yet' : '; credit the order (refund) or post the release by hand'))
        : `Sales order ${label} holds revenue deferred from its invoice, but ${why}, and the open amount cannot be established (${open.reason})`,
      details: {
        status: order.status,
        accountingInvoiceId: order.accountingInvoiceId,
        unwindOwedAt: order.revenueDeferralUnwindOwedAt,
        unwindReason: order.revenueDeferralUnwindReason,
        openDeferral: open.ok ? Number(open.open.toFixed(2)) : null,
      },
    })
  }

  // A finished order with a refund should hold nothing in Allocated Inventory. The shipped-order residue scan leaves refunded
  // orders out, so this is their check. Report only: a cost that changed between the reclassification and dispatch also shows here.
  for (const order of rows.finishedRefundedAllocations ?? []) {
    if (order.allocationDebitStanding !== 'CONFIRMED_POSTED' || order.inventoryAllocatedDate == null) continue
    if (!FINISHED_ORDER_STATUSES.includes(order.status)) continue
    // An invoice that is gone is the check above, and a dispatch not yet journaled or a refund not yet accounted still has relief to come.
    if (order.revenueDeferralUnwindOwedAt != null || order.revenueDeferralUnwoundAmount != null) continue
    if ((order.shipments ?? []).some((shipment) => (shipment as { status?: string }).status === 'SHIPPED' && !shipment.shipmentJournalDate)) continue
    const refunds = order.refunds ?? []
    if (refunds.length === 0 || refunds.some((refund) => refund.accountingRetryRequired)) continue
    const relieved = [...(order.allocationShipmentRelief ?? []), ...(order.allocationRefundRelief ?? [])]
      .reduce((sum, row) => sum + decimalToNumber(row.allocatedReliefAmount ?? 0), 0)
    const openAllocated = Math.round((decimalToNumber(order.allocationBatchAmount ?? 0) - decimalToNumber(order.allocationReversalAmount ?? 0) - relieved) * 100) / 100
    if (Math.abs(openAllocated) <= 0.01) continue
    const label = order.orderNumber ?? order.externalOrderNumber ?? order.id.slice(0, 8)
    findings.push({
      severity: 'warning',
      code: 'allocated_inventory_refunded_order_open',
      orderId: order.id,
      message: withLedgerCheck(`Sales order ${label} is finished and refunded, but its Group A2 Allocated Inventory debit less every reversal, shipment relief and refund relief is £${openAllocated.toFixed(2)}, not zero. A cost that changed between the reclassification and dispatch can explain it; check the order's journals before posting anything by hand.`),
      details: { status: order.status, openAllocated, allocationBatchAmount: decimalToNumber(order.allocationBatchAmount ?? 0), allocationReversalAmount: decimalToNumber(order.allocationReversalAmount ?? 0) },
    })
  }

  // o3d-9su94: orders left out of the stranded-Allocated arithmetic above because their A2 journal is not proved posted (a HELD_SHADOW under the
  // producer hold, or a failed / expired / unnamed journal). Stated, not dropped: one info finding names how many and which.
  if (allocationShadowExcluded.length > 0) {
    findings.push({
      severity: 'info',
      code: 'invoice_basis_allocation_unposted_excluded',
      message: `${allocationShadowExcluded.length} cancelled or unwound order(s) with a recorded Allocated Inventory debit were left out of the stranded-Allocated check because the A2 journal carrying that debit is not confirmed as posted to the ledger (held by the parallel run as a shadow, or failed, expired or unrecorded): no debit reached the ledger for them, so none can be stranded there. Orders: ${allocationShadowExcluded.slice(0, 20).join(', ')}${allocationShadowExcluded.length > 20 ? `, and ${allocationShadowExcluded.length - 20} more` : ''}.`,
      details: { excludedOrders: allocationShadowExcluded.length, orderRefs: allocationShadowExcluded.slice(0, 50) },
    })
  }

  return findings
}

function monthsAgo(now: Date, months: number): Date {
  const date = new Date(now)
  const targetDay = date.getUTCDate()
  date.setUTCDate(1)
  date.setUTCMonth(date.getUTCMonth() - months)
  const lastTargetMonthDay = new Date(Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    0,
  )).getUTCDate()
  date.setUTCDate(Math.min(targetDay, lastTargetMonthDay))
  return date
}

async function resolveSyncLogRetentionMonths(
  client: AccountingInvariantClient,
  override?: number,
): Promise<number> {
  if (override !== undefined) return Math.max(0, Math.floor(override))
  if (!client.setting) return DEFAULT_SYNC_LOG_RETENTION_MONTHS
  const row = await client.setting.findUnique({
    where: { key: 'retention_sync_logs_months' },
    select: { value: true },
  }).catch(() => null)
  const parsed = Number.parseInt(row?.value ?? '', 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_SYNC_LOG_RETENTION_MONTHS
}

/** Refunds read per page by the unbooked-restock read, which also bounds each id list it then asks about. */
export const UNBOOKED_RESTOCK_PAGE = 500

/** Movement types history imports write under; retention keeps them for ever, so they say nothing about how far back it has deleted. */
const RETAINED_MOVEMENT_REFERENCE_TYPES = ['WcHistorical', 'WcInitialImport', 'CsvHistorical']

/**
 * A restock that failed after its refund committed, with the accounting released since: nothing else shows it (no movement, level or layer).
 * Reported only where it can be PROVED: the refund is newer than the oldest movement retention has kept (so its movements cannot have been
 * deleted), and it names units of a stock product that had shipped before it.
 */
async function loadUnbookedRefundRestocks(client: AccountingInvariantClient): Promise<Array<{ id: string; orderId: string; creditNoteNumber: string | null }>> {
  if (!client.stockMovement || !client.shipmentLine) return []
  const oldest = await client.stockMovement.findFirst({
    where: { OR: [{ referenceType: null }, { referenceType: { notIn: RETAINED_MOVEMENT_REFERENCE_TYPES } }] },
    orderBy: { createdAt: 'asc' },
    select: { createdAt: true },
  })
  if (!oldest) return []
  const unbooked: Array<{ id: string; orderId: string; creditNoteNumber: string | null }> = []
  for (let cursor: string | undefined; ;) {
    const page = await client.salesOrderRefund.findMany({
      where: {
        deletedAt: null, returnWarehouseId: { not: null }, returnInTransit: false, chargeback: false, accountingRetryRequired: { equals: false },
        returnShipmentQty: { equals: Prisma.DbNull },
        createdAt: { gt: oldest.createdAt },
        lines: { some: { salesOrderLineId: { not: null }, qty: { gt: 0 } } },
      },
      select: { id: true, orderId: true, creditNoteNumber: true, createdAt: true, lines: { select: { salesOrderLineId: true, qty: true } } },
      orderBy: { id: 'asc' },
      take: UNBOOKED_RESTOCK_PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }) as unknown as Array<{ id: string; orderId: string; creditNoteNumber: string | null; createdAt: Date; lines: Array<{ salesOrderLineId: string | null; qty: DecimalLike }> }>
    if (page.length > 0) {
      const booked = new Set((await client.stockMovement.findMany({
        where: { type: 'RETURN_INBOUND', referenceType: 'SalesOrderRefund', referenceId: { in: page.map((refund) => refund.id) } },
        select: { referenceId: true },
      })).map((movement) => movement.referenceId))
      const candidates = page.filter((refund) => !booked.has(refund.id))
      const lineIdsOf = (refund: (typeof page)[number]) => refund.lines.flatMap((line) => line.salesOrderLineId && decimalToNumber(line.qty) > 0 ? [line.salesOrderLineId] : [])
      const shipped = new Map<string, Date>()
      for (const ids of chunkOrderIds([...new Set(candidates.flatMap(lineIdsOf))])) {
        const rows = await client.shipmentLine.findMany({
          where: { lineId: { in: ids }, shipment: { status: 'SHIPPED' }, product: { type: { in: [...STOCK_TRACKED_PRODUCT_TYPES] } } },
          select: { lineId: true, shipment: { select: { shippedAt: true } } },
        })
        for (const row of rows) {
          const at = row.shipment.shippedAt
          if (at && (!shipped.has(row.lineId) || at < shipped.get(row.lineId)!)) shipped.set(row.lineId, at)
        }
      }
      for (const refund of candidates) {
        if (lineIdsOf(refund).some((lineId) => { const at = shipped.get(lineId); return at != null && at <= refund.createdAt })) {
          unbooked.push({ id: refund.id, orderId: refund.orderId, creditNoteNumber: refund.creditNoteNumber })
        }
      }
    }
    if (page.length < UNBOOKED_RESTOCK_PAGE) break
    cursor = page[page.length - 1].id
  }
  return unbooked
}

/** Orders read per page by the stranded invoice-basis deferral read. */
export const STRANDED_DEFERRAL_PAGE = 500

/**
 * o3d-9su94: sets `allocationDebitStanding` on each row. 'CONFIRMED_POSTED' only when EVERY pass that made up the cumulative
 * `allocationBatchAmount` names a journal whose ledger standing is CONFIRMED_POSTED (the same rule the shipped-order residue scan applies:
 * allocated-inventory-gl-reconciliation.ts, `ledgerStanding(log) === 'CONFIRMED_POSTED'`). With no readable pass history the latest-pass
 * journal (`allocationBatchSyncLogId`) is the only evidence there is; a history that does not sum to the amount proves nothing. A shadow
 * is a CANCELLED row with settlementBasis HELD_SHADOW, so it is never CONFIRMED_POSTED.
 */
async function stampAllocationDebitStanding(
  client: AccountingInvariantClient,
  rows: Array<StrandedInvoiceBasisDeferralRow & { allocationBatchPasses?: unknown; allocationBatchSyncLogId?: string | null }>,
): Promise<void> {
  const needed = (row: StrandedInvoiceBasisDeferralRow) => row.inventoryAllocatedDate != null && Math.abs(decimalToNumber(row.allocationBatchAmount ?? 0)) > 0.01
  const passIds = (row: (typeof rows)[number]): { ids: string[]; provable: boolean } => {
    const passes = parseAllocationDebitPasses(row.allocationBatchPasses)
    if (passes === null) return row.allocationBatchSyncLogId ? { ids: [row.allocationBatchSyncLogId], provable: true } : { ids: [], provable: false }
    const contributing = passes.filter((pass) => Math.abs(pass.amount) > 0.005)
    const sumsToAmount = Math.abs(sumAllocationDebitPasses(contributing) - decimalToNumber(row.allocationBatchAmount ?? 0)) <= 0.005
    if (contributing.length === 0 || !sumsToAmount || contributing.some((pass) => pass.syncLogId === null)) return { ids: [], provable: false }
    return { ids: contributing.map((pass) => pass.syncLogId as string), provable: true }
  }
  const wanted = new Set<string>()
  for (const row of rows) if (needed(row)) for (const id of passIds(row).ids) wanted.add(id)
  const posted = new Set<string>()
  const ids = [...wanted]
  for (let i = 0; i < ids.length; i += 200) {
    const logs = await client.accountingSyncLog.findMany({ where: { id: { in: ids.slice(i, i + 200) } }, select: { ...LEDGER_STANDING_SELECT, id: true } })
    for (const log of logs as unknown as Array<LedgerStandingRowWithId>) if (ledgerStanding(log) === 'CONFIRMED_POSTED') posted.add(log.id)
  }
  for (const row of rows) {
    const proof = needed(row) ? passIds(row) : { ids: [], provable: false }
    row.allocationDebitStanding = proof.provable && proof.ids.every((id) => posted.has(id)) ? 'CONFIRMED_POSTED' : 'NOT_POSTED'
  }
}

type LedgerStandingRowWithId = Parameters<typeof ledgerStanding>[0] & { id: string }

export async function collectAccountingInvariantRows(
  client: AccountingInvariantClient = db as unknown as AccountingInvariantClient,
  options: { now?: Date; syncLogRetentionMonths?: number } = {},
): Promise<AccountingInvariantRows> {
  const retentionMonths = await resolveSyncLogRetentionMonths(client, options.syncLogRetentionMonths)
  const retentionCutoff = retentionMonths > 0 ? monthsAgo(options.now ?? new Date(), retentionMonths) : null
  const retainedDateFilter = retentionCutoff ? { gte: retentionCutoff } : { not: null }
  const syncLogWhere = retentionCutoff
    ? {
        createdAt: { gte: retentionCutoff },
        OR: [
          { status: 'FAILED' },
          { status: { in: ['PENDING', 'PROCESSING', 'SYNCED'] } },
          SHADOWED_OBLIGATION_WHERE,
          OPERATOR_CLOSED_PRE_CUTOFF_WHERE,
        ],
      }
    : {
        OR: [
          { status: 'FAILED' },
          { status: { in: ['PENDING', 'PROCESSING', 'SYNCED'] } },
          SHADOWED_OBLIGATION_WHERE,
          OPERATOR_CLOSED_PRE_CUTOFF_WHERE,
        ],
      }
  // Unpaid-invoice deferral: CANCELLED orders included on purpose (see the row set's comment). Bounded by what qualifies:
  // INVOICE-basis deferrals not yet unwound, so with the switch never turned on this returns nothing.
  // Read in id-ordered pages (keyset) so the read never loads the whole qualifying set at once; the rows are the same, in id order.
  const strandedInvoiceBasisDeferrals: StrandedInvoiceBasisDeferralRow[] = []
  for (let cursor: string | undefined; ;) {
    const page = await client.salesOrder.findMany({
      where: {
        revenueDeferralBasis: 'INVOICE',
        revenueDeferredDate: { not: null },
        OR: [
          { revenueDeferralUnwoundAmount: null, OR: [{ accountingInvoiceId: null }, { status: 'CANCELLED' }, { revenueDeferralUnwindOwedAt: { not: null } }] },
          { status: 'CANCELLED', inventoryAllocatedDate: { not: null } },
          // o3d-04dyj R3-4: an unwound order of ANY status whose A2 debit may still be open (a partly shipped voided order).
          { revenueDeferralUnwoundAmount: { not: null }, inventoryAllocatedDate: { not: null } },
        ],
      },
      select: {
        id: true,
        orderNumber: true,
        externalOrderNumber: true,
        status: true,
        accountingInvoiceId: true,
        revenueDeferralBasis: true,
        unearnedRevenueAmount: true,
        revenueDeferralUnwoundAmount: true,
        revenueDeferralUnwindOwedAt: true,
        revenueDeferralUnwindReason: true,
        noRefundClosedAt: true,
        inventoryAllocatedDate: true,
        allocationBatchAmount: true,
        allocationBatchPasses: true,
        allocationBatchSyncLogId: true,
        allocationReversalAmount: true,
        shipments: { select: { status: true, shipmentJournalDate: true, revenueRecognizedAmount: true, allocatedReliefAmount: true } },
        refunds: { where: { deletedAt: null }, select: { id: true, deferralAdjustmentRef: true, unearnedReversedAmount: true, reversalStagingState: true, accountingRetryRequired: true, allocatedReliefAmount: true } },
      },
      orderBy: { id: 'asc' },
      take: STRANDED_DEFERRAL_PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }) as unknown as Array<StrandedInvoiceBasisDeferralRow & { id: string; shipments: Array<{ allocatedReliefAmount: DecimalLike | null }>; refunds: Array<{ allocatedReliefAmount: DecimalLike | null }> }>
    for (const order of page) strandedInvoiceBasisDeferrals.push({ ...order, allocationShipmentRelief: order.shipments, allocationRefundRelief: order.refunds } as StrandedInvoiceBasisDeferralRow)
    if (page.length < STRANDED_DEFERRAL_PAGE) break
    cursor = page[page.length - 1].id
  }
  await stampAllocationDebitStanding(client, strandedInvoiceBasisDeferrals)
  const finishedRefundedAllocations: StrandedInvoiceBasisDeferralRow[] = []
  for (let cursor: string | undefined; ;) {
    const page = await client.salesOrder.findMany({
      where: { status: { in: FINISHED_ORDER_STATUSES }, inventoryAllocatedDate: { not: null }, refunds: { some: { deletedAt: null } } },
      select: {
        id: true,
        orderNumber: true,
        externalOrderNumber: true,
        status: true,
        revenueDeferralUnwoundAmount: true,
        revenueDeferralUnwindOwedAt: true,
        inventoryAllocatedDate: true,
        allocationBatchAmount: true,
        allocationBatchPasses: true,
        allocationBatchSyncLogId: true,
        allocationReversalAmount: true,
        shipments: { select: { status: true, shipmentJournalDate: true, allocatedReliefAmount: true } },
        refunds: { where: { deletedAt: null }, select: { accountingRetryRequired: true, allocatedReliefAmount: true } },
      },
      orderBy: { id: 'asc' },
      take: STRANDED_DEFERRAL_PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }) as unknown as Array<StrandedInvoiceBasisDeferralRow & { id: string; shipments: Array<{ allocatedReliefAmount: DecimalLike | null }>; refunds: Array<{ allocatedReliefAmount: DecimalLike | null }> }>
    for (const order of page) finishedRefundedAllocations.push({ ...order, allocationShipmentRelief: order.shipments, allocationRefundRelief: order.refunds } as StrandedInvoiceBasisDeferralRow)
    if (page.length < STRANDED_DEFERRAL_PAGE) break
    cursor = page[page.length - 1].id
  }
  await stampAllocationDebitStanding(client, finishedRefundedAllocations)
  // Orders a full refund took the deferral mark off, any age, in id-ordered pages (a small set: only those no longer fully refunded).
  const markClearedOrders: StrandedDeferralRow[] = []
  for (let cursor: string | undefined; ;) {
    const page = await client.salesOrder.findMany({
      where: { revenueDeferredDate: null, unearnedRevenueAmount: { gt: 0 }, refundStatus: { not: 'FULL' }, status: { not: 'CANCELLED' } },
      select: {
        id: true,
        orderNumber: true,
        externalOrderNumber: true,
        status: true,
        refundStatus: true,
        revenueDeferredDate: true,
        unearnedRevenueAmount: true,
        revenueDeferralUnwoundAmount: true,
        shipments: { select: { shipmentJournalDate: true, cogsRelievedFromInventoryAt: true, revenueRecognizedAmount: true } },
        refunds: { where: { deletedAt: null }, select: { accountingRetryRequired: true, reversalStagingState: true, unearnedReversedAmount: true, unearnedReversalParkedAmount: true } },
      },
      orderBy: { id: 'asc' },
      take: STRANDED_DEFERRAL_PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }) as unknown as StrandedDeferralRow[]
    markClearedOrders.push(...page)
    if (page.length < STRANDED_DEFERRAL_PAGE) break
    cursor = page[page.length - 1].id
  }
  // Every order with a recorded A2 debit, any status and age, in id-ordered pages: the check is about the order's own columns, not the sync-log window.
  // Each page is judged as it is read and dropped; only the findings and counters are kept.
  const allocationDebitPasses = emptyAllocationDebitPassTally()
  for (let cursor: string | undefined; ;) {
    const page = await client.salesOrder.findMany({
      where: { allocationBatchAmount: { gt: 0 } },
      select: {
        id: true,
        orderNumber: true,
        externalOrderNumber: true,
        status: true,
        createdAt: true,
        inventoryAllocatedDate: true,
        allocationBatchAmount: true,
        allocationBatchPasses: true,
      },
      orderBy: { id: 'asc' },
      take: STRANDED_DEFERRAL_PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }) as unknown as AllocationDebitPassCheckRow[]
    tallyAllocationDebitPasses(allocationDebitPasses, page)
    if (page.length < STRANDED_DEFERRAL_PAGE) break
    cursor = page[page.length - 1].id
  }
  const [salesOrders, postedShipments, syncLogs, unresolvedAllocationBasisRefunds, reversalNeverRecordedRefunds] = await Promise.all([
    client.salesOrder.findMany({
      where: {
        status: { not: 'CANCELLED' },
        refundStatus: { not: 'FULL' },
        OR: [
          { revenueDeferredDate: retainedDateFilter },
          { inventoryAllocatedDate: retainedDateFilter },
          { shipments: { some: { shipmentJournalDate: retainedDateFilter } } },
          { refunds: { some: retentionCutoff ? { refundedAt: { gte: retentionCutoff }, deletedAt: null } : { deletedAt: null } } },
        ],
        // NB: the revenue_posted_without_payment invariant (scjz.72) only evaluates
        // orders collected by the retention window above — i.e. recent reversed
        // payments (the common case). A chargeback on an order posted outside the
        // window is not caught here; we deliberately do NOT pull those unwindowed,
        // because the sync-log query is also windowed, so evaluating an old order
        // would emit false *_without_sync_evidence warnings for its (unloaded) old
        // batch logs. The full chargeback handling (scjz.42) creates a credit note
        // / moves the order terminal, which is the durable fix.
      },
      select: {
        id: true,
        orderNumber: true,
        externalOrderNumber: true,
        status: true,
        paidAt: true,
        revenueDeferredDate: true,
        // unpaid-invoice deferral: an INVOICE-basis deferral is not evidence of a payment.
        revenueDeferralBasis: true,
        revenueDeferralUnwoundAmount: true,
        // o3d-0qoo: the persisted batch refs are what the evidence check matches on;
        // omitting them silently demotes every row to the derive-from-stamp fallback.
        revenueDeferredBatchRef: true,
        unearnedRevenueAmount: true,
        lines: { select: { giftCard: true } },
        inventoryAllocatedDate: true,
        inventoryAllocatedBatchRef: true,
        allocationBatchPasses: true,
        allocationBatchAmount: true,
        shipments: {
          select: {
            id: true,
            status: true,
            shipmentJournalDate: true,
            revenueRecognizedAmount: true,
            cogsBatchAmount: true,
            cogsRelievedFromInventoryAt: true,
          },
        },
        refunds: {
          where: { deletedAt: null },
          select: {
            id: true,
            creditNoteNumber: true,
            accountingCreditNoteId: true,
            totalBase: true,
            accountingRetryRequired: true,
            accountingWarning: true,
            accountingRetrySyncs: true,
            chargeback: true,
            reversalStaged: true,
            refundedAt: true,
            totalsBasis: true,
            deferralAdjustmentRef: true,
            returnWarehouseId: true,
            returnShipmentQty: true,
            paymentState: true,
            heldEntries: true,
            unearnedReversedAmount: true,
            reversalStagingState: true,
          },
        },
      },
    }),
    client.shipment.findMany({
      where: {
        shipmentJournalDate: retainedDateFilter,
        order: { status: { not: 'CANCELLED' }, refundStatus: { not: 'FULL' } },
      },
      select: {
        id: true,
        orderId: true,
        status: true,
        shipmentJournalDate: true,
        shipmentJournalBatchRef: true,
        revenueRecognizedAmount: true,
        cogsBatchAmount: true,
        releaseOnly: true,
        cogsRelievedFromInventoryAt: true,
        order: {
          select: {
            id: true,
            orderNumber: true,
            status: true,
            revenueDeferredDate: true,
            unearnedRevenueAmount: true,
            inventoryAllocatedDate: true,
            refunds: { select: { createdAt: true, unearnedReversedAmount: true, unearnedReversalParkedAmount: true } },
          },
        },
      },
    }),
    client.accountingSyncLog.findMany({
      where: syncLogWhere,
      select: {
        id: true,
        connector: true,
        type: true,
        status: true,
        referenceType: true,
        referenceId: true,
        externalTransactionId: true,
        payload: true,
        errorMessage: true,
        retryCount: true,
        createdAt: true,
        syncedAt: true,
        // o3d-1e7sl (D5): asked for EXPLICITLY - a select is not a `*`, and dropping these makes every
        // operator-typed row read as the connector's.
        settlementBasis: true,
        abandonedBeforeRemoteCall: true,
      },
    }),
    // o3d-o97 r4 — THE REFUSALS, AND DELIBERATELY OUTSIDE EVERY FILTER ABOVE.
    //
    // No `refundStatus: { not: 'FULL' }`, no `status: { not: 'CANCELLED' }`, and no retention
    // window. Each of those exclusions is right for the queries above and fatal here:
    //
    //   refundStatus  a refusal is recorded when it COST something, and it only costs something on
    //                 a FULL refund — that is the last moment anything in IMS looks at the order's
    //                 A2 posting, because Group A2 and Group B both exclude a fully-refunded order
    //                 for ever. The one filter that made the report cheap also made it silent.
    //   status        the same pounds are stranded whether or not the order later went CANCELLED.
    //   window        an unrelieved debit does not expire. The other queries are windowed to avoid
    //                 emitting false *_without_sync_evidence findings for batch logs they did not
    //                 load; this one reads nothing but the refund row and its order, so it has no
    //                 such dependency and no reason to forget.
    //
    // Bounded instead by the predicate itself: the column is NULL on every refund that could
    // account for the debit, and `sales_order_refunds_allocation_basis_unresolved_idx` (migration
    // 20260821090100) is the matching partial index; `sales_order_refunds_unearned_reversal_parked_idx`
    // (migration 20261212130000) is the partial index for the parked-reversal arm of the OR, so this
    // reads the outstanding refusals and parked reversals and nothing else. A row leaves the set when a retry resolves the basis and clears the note.
    client.salesOrderRefund.findMany({
      where: { OR: [{ allocationBasisUnresolved: { not: null } }, { unearnedReversalParkedAmount: { not: null } }], deletedAt: null },
      select: {
        id: true,
        unearnedReversalParkedAmount: true,
        orderId: true,
        creditNoteNumber: true,
        allocationBasisUnresolved: true,
        allocatedReliefAmount: true,
        order: {
          select: {
            orderNumber: true,
            externalOrderNumber: true,
            status: true,
            refundStatus: true,
            inventoryAllocatedDate: true,
            allocationBatchAmount: true,
          },
        },
      },
    }),
    // o3d-2sm1 — THE REVERSALS THAT WERE STAGED AND NEVER SENT, ALSO OUTSIDE EVERY FILTER ABOVE.
    //
    // Bounded by `accountingRetryRequired`, which is the flag o3d-mrwu made durable: it is set on
    // every refund at creation that owes accounting and cleared only once the syncs that staging
    // recorded have ACTUALLY BEEN QUEUED (o3d-2sm1 r6 moved the clear out of the staging transaction
    // and into the caller, after `queueRefundAccountingActions` returns), so the outstanding set is
    // small and the predicate is the bound.
    //
    // That widening admits one benign row: a refund whose queueing landed and whose clearing UPDATE
    // did not. It arrives here with `accountingRetrySyncs` recorded, so `reversalRecordVerdict`
    // answers `nothing-lost` and this block skips it — a stale flag is never reported as a staged
    // reversal that was lost. It is still named by `refund_accounting_retry_not_visible` in the
    // per-order loop above, which is the intended outcome: loud and one retry away from resolved,
    // where the state it replaced was silent and unrecoverable. No refundStatus
    // filter (the state is written by the FULL-refund un-stage, the one refundStatus the per-order
    // query excludes), no status filter and no retention window — an unraised COGS/unearned/
    // allocation reversal does not expire, and the daily batch never raises a refund's own reversal. `evaluateAccountingInvariantRows` sorts this set into the rows whose staging demonstrably
    // committed (critical), the rows too old to say either way (warning) and the rest; see
    // `reversalRecordVerdict`. The query deliberately does NOT filter on the witness column — a row
    // that carries no witness is precisely the one that has to be reported as undecidable, and
    // filtering it out here would be the silence this whole issue is about.
    client.salesOrderRefund.findMany({
      where: { accountingRetryRequired: true, deletedAt: null },
      select: {
        id: true,
        orderId: true,
        creditNoteNumber: true,
        totalBase: true,
        accountingRetryRequired: true,
        accountingRetrySyncs: true,
        accountingWarning: true,
        allocatedReliefAmount: true,
        reversalStagingState: true,
        order: {
          select: {
            orderNumber: true,
            externalOrderNumber: true,
            status: true,
            refundStatus: true,
            revenueDeferredDate: true,
            unearnedRevenueAmount: true,
          },
        },
      },
    }) as unknown as Promise<ReversalNeverRecordedRefundRow[]>,
  ])

  const zeroAmountStampedIds = salesOrders
    .filter((order) => order.inventoryAllocatedDate != null && !(decimalToNumber(order.allocationBatchAmount) > 0))
    .map((order) => order.id)
  const nothingToShipOrderIds: string[] = []
  for (const ids of chunkOrderIds(zeroAmountStampedIds)) {
    nothingToShipOrderIds.push(...await findNothingToShipOrderIds(client as unknown as Prisma.TransactionClient, { ...NOTHING_TO_SHIP_CANDIDATE_WHERE, id: { in: ids } }))
  }

  // Only the unpaid orders can raise revenue_posted_without_payment, so only their stamped batches are asked about. "Could not ask"
  // is never "held": a failed or unavailable read leaves the set empty and the finding stands critical as before.
  const unpaidBatchRefs = [...new Set(
    salesOrders
      .filter((order) => order.paidAt === null)
      .flatMap((order) => [order.revenueDeferredBatchRef, order.inventoryAllocatedBatchRef, ...(allocationBatchRefsForHold(order) ?? [])])
      .map((ref) => ref?.trim())
      .filter((ref): ref is string => !!ref),
  )]
  let durablyShadowedBatchRefs: string[] = []
  if (unpaidBatchRefs.length > 0 && typeof client.$queryRaw === 'function') {
    try {
      const evidenceClient = client as unknown as ShadowEvidenceClient
      for (let i = 0; i < unpaidBatchRefs.length; i += 200) {
        const records = await findDurableShadowRecords(evidenceClient, 'xero', [{ subjectType: 'DailyBatch', exactIds: unpaidBatchRefs.slice(i, i + 200), operations: ['inventory.journals'] }], { onePerSubject: true })
        durablyShadowedBatchRefs.push(...records.map((record) => record.subjectId))
      }
    } catch {
      durablyShadowedBatchRefs = []
    }
  }
  const unbookedRefundRestocks = await loadUnbookedRefundRestocks(client)
  const anyWaiting = (salesOrders as SalesOrderAccountingRow[]).some((order) => order.refunds?.some((refund) => refund.accountingWarning === WAITING_REFUND_JOURNAL_UNSETTLED))
  const creditNotePostingEnabled = anyWaiting ? await isCreditNotePostingEnabled() : undefined
  const markedHandled = anyWaiting
    ? await client.accountingPostingRefusal?.findMany({
      where: { type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', suppressedAt: { not: null } },
      select: { referenceId: true },
    })
    : undefined
  const markedHandledCreditNoteRefundIds = markedHandled ? new Set(markedHandled.map((row) => row.referenceId)) : undefined

  return { creditNotePostingEnabled, markedHandledCreditNoteRefundIds, salesOrders, postedShipments, syncLogs, nothingToShipOrderIds, durablyShadowedBatchRefs, unresolvedAllocationBasisRefunds, reversalNeverRecordedRefunds, strandedInvoiceBasisDeferrals, markClearedOrders, finishedRefundedAllocations, allocationDebitPasses, unbookedRefundRestocks, historicalBatchCutoff: retentionCutoff }
}

/**
 * The finding for an inventory reconciliation, or null. A `flag` that is only the recurring-sweep cap (the residue is within the
 * per-day limit, it recurs) is a warning with its own code and wording; any other `flag` is a gap beyond rounding tolerance, critical.
 */
export function inventoryGlReconciliationFinding(
  inventoryReconciliation: Awaited<ReturnType<typeof loadInventoryGlReconciliation>>,
): AccountingInvariantFinding | null {
  if (!inventoryReconciliation.available || inventoryReconciliation.action !== 'flag') return null
  if (inventoryReconciliation.recurringSweepCap) {
    const cap = inventoryReconciliation.recurringSweepCap
    return {
      severity: 'warning',
      code: 'inventory_recurring_residue_not_swept',
      message: `Recurring small residue not swept (cap reached): the inventory subledger (${inventoryReconciliation.subledgerValue.toFixed(2)}) differs from the GL balance (${inventoryReconciliation.glBalance.toFixed(2)}) by ${inventoryReconciliation.delta.toFixed(2)}, within the ${inventoryReconciliation.sweepLimit.toFixed(2)} per-day limit, but sweeping it would take the net swept over the last 30 days to ${cap.projectedNet.toFixed(2)}, past the ${cap.cap.toFixed(2)} cap`,
      details: {
        balanceDate: inventoryReconciliation.balanceDate,
        glBalance: inventoryReconciliation.glBalance,
        subledgerValue: inventoryReconciliation.subledgerValue,
        onHandValue: inventoryReconciliation.onHandValue ?? null,
        inTransitValue: inventoryReconciliation.inTransitValue ?? null,
        delta: inventoryReconciliation.delta,
        sweepLimit: inventoryReconciliation.sweepLimit,
        recurringSweepCap: cap,
      },
    }
  }
  return {
    severity: 'critical',
    code: 'inventory_gl_subledger_mismatch',
    message: `GL inventory balance (${inventoryReconciliation.glBalance.toFixed(2)}) does not reconcile to the cost-layer subledger (${inventoryReconciliation.subledgerValue.toFixed(2)}) beyond rounding tolerance`,
    details: {
      balanceDate: inventoryReconciliation.balanceDate,
      glProvenance: inventoryReconciliation.glProvenance ?? null,
      glBalance: inventoryReconciliation.glBalance,
      subledgerValue: inventoryReconciliation.subledgerValue,
      onHandValue: inventoryReconciliation.onHandValue ?? null,
      inTransitValue: inventoryReconciliation.inTransitValue ?? null,
      delta: inventoryReconciliation.delta,
      sweepLimit: inventoryReconciliation.sweepLimit,
    },
  }
}

/**
 * SEVERITY OF THE LEVEL DIFFERENCE. The one place it is set.
 *
 * It is a WARNING for now and becomes 'critical' (blocking the go-live gate) the day the operator UI for acknowledging a difference and recording
 * a hand posting lands: a gate-blocking finding nobody can clear from the application has no remedy. Everything else about it is already as it
 * will be: the expected level includes the by-design spread and the recorded hand postings, and an unexplained difference is carried forward as an
 * open item until an operator acknowledges it, so it cannot show once and vanish. Changing this one line (and its pin test) restores critical.
 */
export const ALLOCATED_LEVEL_DIFFERENCE_SEVERITY = 'warning' as const

/**
 * ACC-M6: findings for the Allocated Inventory account read ON ITS OWN (the Inventory reconciliation only sees it added to Inventory), as a
 * LEVEL against the expected balance. A difference beyond the tolerance, or an item still open from an earlier night, is
 * ALLOCATED_LEVEL_DIFFERENCE_SEVERITY until an operator acknowledges it; every other finding here is a notifiable warning with a stable code
 * (or an info note).
 */
export function allocatedInventoryReconciliationFindings(
  reconciliation: AllocatedInventoryGlReconciliationResult,
  residue: ShippedOrderAllocatedResidueScan | null,
  /** The stored open item, for a night when the comparison could not even run (the check failed): it is reported whatever tonight did. */
  storedOpenItem?: LevelItemState | null,
): AccountingInvariantFinding[] {
  const findings: AccountingInvariantFinding[] = []
  let openReported = false
  if (!reconciliation.available) {
    if (reconciliation.reason !== 'no_account_configured') {
      findings.push({
        severity: 'warning',
        code: 'allocated_inventory_check_unavailable',
        message: `The Allocated Inventory check did not run, so a negative balance or a difference would not be reported: ${reconciliation.reason.replace(/_/g, ' ')}. If this stands for more than a day the account is not being checked; look at the Xero balance sync`,
        details: { reason: reconciliation.reason },
      })
    }
  } else {
    const level = reconciliation.level
    if (level) {
      const d = level.decision
      const b = level.breakdown
      const parts = `open A2 debits on unshipped orders ${b.openOnUnshippedOrders.toFixed(2)} (${b.unshippedOrderCount} order(s)) + pin-vs-dispatch spread on shipped orders ${b.shippedSpread.toFixed(2)} (${b.shippedSpreadOrderCount}, lifetime) + reversal credits not yet in the ledger ${b.creditsNotYetInLedger.toFixed(2)} + recorded hand postings ${b.handPostings.toFixed(2)} (${b.handPostingCount})`
      const detailsBase = {
        balanceDate: reconciliation.balanceDate, accountCode: reconciliation.accountCode, glBalance: level.glBalance, expectedBalance: level.expected, difference: level.difference,
        tolerance: level.tolerance, breakdown: b, uncertainJournals: level.uncertainJournals.slice(0, 50), glProvenance: reconciliation.glProvenance, producerHold: reconciliation.producerHold,
      }
      if (b.openingJournalMissing && !reconciliation.producerHold) {
        const m = b.openingJournalMissing
        findings.push({
          severity: ALLOCATED_LEVEL_DIFFERENCE_SEVERITY,
          code: 'allocated_inventory_opening_journal_missing',
          message: m.awaitingNewerBalance
            ? `The Allocated Inventory opening journal has posted, but it is not in the balance being checked (it posted after that balance was read, or is dated after the balance date ${reconciliation.balanceDate}), so ${m.orderCount} open order(s) (£${m.amount.toFixed(2)}) show no opening debit in it yet. There is nothing to apply: wait for a newer Xero balance snapshot.`
            : `The Xero switch is on but ${m.recorded ? `the Allocated Inventory opening journal ${m.recordState ? describeOpeningRecordState(m.recordState) : 'does not cover'}` : 'no Allocated Inventory opening journal has been posted for'} ${m.orderCount} open order(s) whose Group A2 allocation debit was only a shadow before the switch (£${m.amount.toFixed(2)}). The Group B relief that follows on those orders credits ${reconciliation.accountCode} with no matching debit, so the account goes negative. Run the dry run of ${ALLOCATED_OPENING_COMMAND} to see the orders, amount and the journal's state, then apply it when it says so (it posts one journal, DR Allocated Inventory / CR Inventory; a journal proven never to have posted is replaced, never doubled). See the Xero sync help page, "Allocated Inventory opening journal".`,
          details: { balanceDate: reconciliation.balanceDate, accountCode: reconciliation.accountCode, orderCount: m.orderCount, amount: m.amount, openingJournalRecorded: m.recorded, ...(m.recordState ? { openingJournalState: m.recordState } : {}), ...(m.awaitingNewerBalance ? { openingJournalAwaitingNewerBalance: true } : {}) },
        })
      }
      if (d.kind === 'open') {
        openReported = true
        const standing = d.withinToleranceNow
          ? `The difference is back within the tolerance (${level.difference.toFixed(2)}) but the item stays open until an operator acknowledges it.`
          : `Difference ${level.difference.toFixed(2)} (ledger ${level.glBalance.toFixed(2)} against expected ${level.expected.toFixed(2)}).`
        const since = d.firstBalanceDate === reconciliation.balanceDate ? `first seen on ${reconciliation.balanceDate}` : `open since ${d.firstBalanceDate} (peak ${d.peakAbsDifference.toFixed(2)})`
        if (reconciliation.producerHold) {
          findings.push({
            severity: ALLOCATED_LEVEL_DIFFERENCE_SEVERITY,
            code: 'allocated_inventory_foreign_posting_while_held',
            message: `The Allocated Inventory account (${reconciliation.accountCode}) holds ${level.glBalance.toFixed(2)} but IMS expects ${level.expected.toFixed(2)} while the Xero producer hold is in force: IMS posts nothing to this account (it was opened at zero and only IMS posts to it), so Xeroom, Qoblex or a manual posting has written to it (${since}). ${standing} Acknowledge it once the posting is understood`,
            details: { ...detailsBase, itemId: d.itemId, firstBalanceDate: d.firstBalanceDate, observationCount: d.observationCount },
          })
        } else {
          findings.push({
            severity: ALLOCATED_LEVEL_DIFFERENCE_SEVERITY,
            code: 'allocated_inventory_level_difference',
            message: `The Allocated Inventory account (${reconciliation.accountCode}) does not hold the level IMS expects on ${reconciliation.balanceDate} (${since}). ${standing} Expected = ${parts}. The account was opened at zero and only IMS posts to it, so a posting by Xeroom, Qoblex or a person that was not recorded as a hand posting is drift too. The item stays open until an operator acknowledges it.${level.uncertainJournals.length > 0 ? ` ${level.uncertainJournals.length} reversal journal(s) of unproven standing may explain it: ${level.uncertainJournals.slice(0, 5).map((j) => `${j.type} ${j.referenceId}${j.amount === null ? '' : ` ${j.amount.toFixed(2)}`}`).join(', ')}.` : ''}`,
            details: { ...detailsBase, itemId: d.itemId, firstBalanceDate: d.firstBalanceDate, observationCount: d.observationCount, peakAbsDifference: d.peakAbsDifference },
          })
        }
      } else if (d.kind === 'acknowledged_baseline') {
        findings.push({
          severity: 'info',
          code: 'allocated_inventory_level_difference_acknowledged',
          message: `The Allocated Inventory account differs from the expected level by ${level.difference.toFixed(2)}, exactly the difference an operator acknowledged (${d.acknowledgedDifference.toFixed(2)}). It is not reported again unless it changes or returns to within the tolerance`,
          details: { ...detailsBase, itemId: d.itemId, acknowledgedDifference: d.acknowledgedDifference },
        })
      } else if (reconciliation.negative) {
        // A negative balance the expected level explains: the pin-vs-dispatch spread can by itself drive the account below zero.
        findings.push({
          severity: 'info',
          code: 'allocated_inventory_negative_by_design',
          message: `The Allocated Inventory account (${reconciliation.accountCode}) is negative (${level.glBalance.toFixed(2)}) on ${reconciliation.balanceDate} and the expected level is ${level.expected.toFixed(2)}: the cost spread (A2 values at the pinned layer cost, dispatch relieves at the cost at dispatch) accounts for it, so it is not a difference`,
          details: detailsBase,
        })
      }
    } else if (reconciliation.withheld) {
      const w = reconciliation.withheld
      findings.push({
        severity: 'warning',
        code: 'allocated_inventory_comparison_withheld',
        message: `The Allocated Inventory level could not be compared with the ledger on ${reconciliation.balanceDate} (${w.reason.replace(/_/g, ' ')}${w.detail ? `: ${w.detail}` : ''}); the next night compares the whole lifetime again, so nothing is skipped${reconciliation.negative ? `. The balance is NEGATIVE (${reconciliation.glBalance.toFixed(2)}) and has no expected level to judge it against until then` : ''}`,
        details: { balanceDate: reconciliation.balanceDate, reason: w.reason, glBalance: reconciliation.glBalance },
      })
    }
  }
  // An item that is still open is reported on EVERY night, including one on which the level could not be compared, was unavailable or failed.
  const carried = reconciliation.openItem ?? storedOpenItem ?? null
  if (carried && !openReported) {
    const hold = (carried.details as { producerHold?: boolean } | null)?.producerHold === true
    findings.push({
      severity: ALLOCATED_LEVEL_DIFFERENCE_SEVERITY,
      code: hold ? 'allocated_inventory_foreign_posting_while_held' : 'allocated_inventory_level_difference',
      message: `An Allocated Inventory difference stays OPEN (since ${carried.firstBalanceDate}, last compared ${carried.lastBalanceDate}: ledger ${carried.glBalance.toFixed(2)} against expected ${carried.expectedBalance.toFixed(2)}, difference ${carried.difference.toFixed(2)}, peak ${carried.peakAbsDifference.toFixed(2)}) and tonight's comparison could not confirm or clear it. Only an operator's acknowledgement closes it`,
      details: { itemId: carried.id, firstBalanceDate: carried.firstBalanceDate, lastBalanceDate: carried.lastBalanceDate, glBalance: carried.glBalance, expectedBalance: carried.expectedBalance, difference: carried.difference, peakAbsDifference: carried.peakAbsDifference, observationCount: carried.observationCount, comparedTonight: false },
    })
  }
  if (residue && residue.total > 0) {
    const spreadOrders = residue.total - residue.unshippedOrders
    findings.push({
      severity: 'warning',
      code: 'allocated_inventory_shipped_order_residue',
      message: `${residue.total} shipped order(s) journaled in the last ${residue.windowDays} days still hold a non-zero Allocated Inventory amount although every shipment is journaled: £${residue.strandedTotal.toFixed(2)} left in the account and £${residue.overCreditedTotal.toFixed(2)} credited out beyond what was debited. ${residue.unshippedOrders} of them (£${residue.unshippedStrandedTotal.toFixed(2)} left) have ordered units that were never shipped: that is the unshipped units' debit, not a cost spread. The other ${spreadOrders} show the spread between the pinned layer cost A2 debited and the cost at dispatch Group B relieved; it has no automatic clearing and needs an accounting decision (the level reconciliation expects it). Not counted: orders whose allocation or dispatch journal is not a proved posting (shadowed, failed, expired: ${residue.excludedUnproven}) and orders touched by a refund or an order reversal (${residue.excludedRefundedOrReversed}, named here rather than netted)`,
      details: { total: residue.total, strandedTotal: residue.strandedTotal, overCreditedTotal: residue.overCreditedTotal, unshippedOrders: residue.unshippedOrders, unshippedStrandedTotal: residue.unshippedStrandedTotal, windowDays: residue.windowDays, excludedUnproven: residue.excludedUnproven, excludedRefundedOrReversed: residue.excludedRefundedOrReversed, newestOrders: residue.orders },
    })
  }
  return findings
}

export async function runAccountingInvariantReport(options: {
  client?: AccountingInvariantClient
  /** A WRITE: store the night's Allocated Inventory level comparison on its open item. Only the scheduled check (the cron route) passes it; the gate and the admin read stay read only. */
  recordAllocatedLevel?: boolean
} = {}): Promise<AccountingInvariantReport> {
  const rows = await collectAccountingInvariantRows(
    options.client ?? (db as unknown as AccountingInvariantClient),
  )
  const findings = evaluateAccountingInvariantRows(rows)

  // Store-credit settlement: a posted credit invoice whose refund-credit allocation left no record (the worker stopped between the post and the allocation). Real database only
  // (a caller-supplied client is a test double), and a failure of this one check is reported as its own finding and must not take the nightly report down.
  if (options.client === undefined) {
    try {
      // READ ONLY: this report runs inside the reconciliation pack's read-only snapshot and from the admin GET route. The Exceptions rows are raised by the scheduled cron (lib/cron/invariant-check.ts).
      const { findLostStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement-sweep')
      const lost = await findLostStoreCreditAllocations()
      if (lost.length > 0) {
        findings.push({
          severity: 'warning',
          code: 'store_credit_allocation_unrecorded',
          message: `${lost.length} posted store-credit invoice(s) have a refund credit note whose allocation left no record; the scheduled check raises a row on Sync > Exceptions for each`,
          details: { orders: lost.slice(0, 50).map((l) => ({ orderId: l.orderId, invoiceNumber: l.invoiceNumber, refundIds: l.refundIds })) },
        })
      }
    } catch (error) {
      findings.push({ severity: 'warning', code: 'store_credit_allocation_check_failed', message: 'the store-credit allocation check could not run; the rest of the report is unaffected', details: { error: error instanceof Error ? error.message : String(error) } })
    }
  }

  // Refund in transit: a return still in transit past the alert age (30 days by default, setting return_in_transit_alert_days). The proof
  // rule (units booked into quarantine or the restock warehouse, or a logged Fulfillable return) takes returned units out of the figure.
  // Real database only, like the check above; a failure of this check is its own finding and never takes the report down.
  if (options.client === undefined) {
    try {
      const { findOverdueReturnsInTransit } = await import('@/lib/domain/sales/return-expectation-writeoff')
      const overdue = await findOverdueReturnsInTransit(db)
      for (const doc of overdue.slice(0, 200)) {
        findings.push({
          severity: 'warning',
          code: 'return_in_transit_overdue',
          message: `Return ${doc.reference} (order ${doc.orderReference}) has been in transit for ${doc.ageDays} days (alert after ${doc.thresholdDays}); ${doc.qtyInTransit} unit(s) worth ${doc.valueInTransit} are still counted in Stock in Transit. Write them off from Stock Control > Returns in transit if the parcel is not coming`,
          details: { expectationId: doc.expectationId, reference: doc.reference, orderId: doc.orderId, ageDays: doc.ageDays, thresholdDays: doc.thresholdDays, qtyInTransit: doc.qtyInTransit, valueInTransit: doc.valueInTransit, lines: doc.lines },
        })
      }
    } catch (error) {
      findings.push({ severity: 'warning', code: 'return_in_transit_check_failed', message: 'the returns-in-transit ageing check could not run; the rest of the report is unaffected', details: { error: error instanceof Error ? error.message : String(error) } })
    }
  }

  // scjz.74/.60c: reconcile the GL inventory balance to the 6dp cost-layer
  // subledger. Only a gap beyond the rounding-scale sweep limit is a real
  // discrepancy worth a finding; rounding-scale residue is left for the
  // rounding-difference sweep (scjz.60c-2). Degrades silently when the inventory
  // account is unmapped or no trial-balance snapshot exists yet.
  const inventoryReconciliation = await loadInventoryGlReconciliation()
  const inventoryFinding = inventoryGlReconciliationFinding(inventoryReconciliation)
  if (inventoryFinding) findings.push(inventoryFinding)
  // ACC-M6: the Allocated Inventory account on its own. Two separate reads: a failure of either is a NOTIFIABLE warning of its own (never silent),
  // and one failing does not hide the other.
  let allocatedReconciliation: AllocatedInventoryGlReconciliationResult | null = null
  let storedAllocatedItem: LevelItemState | null = null
  try {
    allocatedReconciliation = await loadAllocatedInventoryGlReconciliation({ record: options.recordAllocatedLevel === true })
  } catch (error) {
    findings.push({ severity: 'warning', code: 'allocated_inventory_check_failed', message: 'the Allocated Inventory ledger comparison could not run, so a negative balance or a gap would not be reported; the rest of the report is unaffected', details: { error: error instanceof Error ? error.message : String(error) } })
  }
  let allocatedResidue: ShippedOrderAllocatedResidueScan | null = null
  try {
    allocatedResidue = await scanShippedOrderAllocatedResidue()
  } catch (error) {
    findings.push({ severity: 'warning', code: 'allocated_inventory_residue_check_failed', message: 'the shipped-order Allocated Inventory residue scan could not run; the rest of the report is unaffected', details: { error: error instanceof Error ? error.message : String(error) } })
  }
  // The check failed outright: the stored open item is still read on its own, so a failed night cannot hide an open difference.
  if (!allocatedReconciliation) storedAllocatedItem = await loadStoredAllocatedOpenItem().catch(() => null)
  if (allocatedReconciliation) findings.push(...allocatedInventoryReconciliationFindings(allocatedReconciliation, allocatedResidue))
  else if (allocatedResidue || storedAllocatedItem) findings.push(...allocatedInventoryReconciliationFindings({ available: false, reason: 'no_account_configured' }, allocatedResidue, storedAllocatedItem))
  // ACC-M12: a transfer with an unvalued dispatch or receipt movement is left out of the comparison (and the date is not swept), and
  // named on its own finding, so one legacy transfer cannot switch the whole reconciliation off.
  if (inventoryReconciliation.available && inventoryReconciliation.unvaluedTransitTransfers?.length) {
    findings.push({
      severity: 'warning',
      code: 'inventory_transit_transfer_unvalued',
      message: `${inventoryReconciliation.unvaluedTransitTransfers.length} transfer(s) in transit on ${inventoryReconciliation.balanceDate} have a dispatch or receipt movement with no value and are left out of the inventory reconciliation, which is not swept for that date`,
      details: { balanceDate: inventoryReconciliation.balanceDate, transferIds: inventoryReconciliation.unvaluedTransitTransfers.slice(0, 50) },
    })
  }

  // khdw: reconcile the GL COGS account to its IMS subledger period movement
  // (Σ dispatch cogsBatchAmount − Σ refund cogsReversalBase). Only a gap beyond the
  // rounding-scale sweep limit is a real discrepancy; rounding residue is left for
  // the COGS rounding-difference sweep. Degrades silently when the COGS account is
  // unmapped or no usable balance snapshots exist yet.
  const cogsReconciliation = await loadCogsGlReconciliation()
  if (cogsReconciliation.available && cogsReconciliation.action === 'flag') {
    findings.push({
      severity: 'critical',
      code: 'cogs_gl_subledger_mismatch',
      message: `GL COGS movement (${cogsReconciliation.glBalance.toFixed(2)}) does not reconcile to the COGS subledger movement (${cogsReconciliation.subledgerValue.toFixed(2)}) beyond rounding tolerance`,
      details: {
        balanceDate: cogsReconciliation.balanceDate,
        glProvenance: cogsReconciliation.glProvenance ?? null,
        glBalance: cogsReconciliation.glBalance,
        subledgerValue: cogsReconciliation.subledgerValue,
        delta: cogsReconciliation.delta,
        sweepLimit: cogsReconciliation.sweepLimit,
      },
    })
  }

  // 6oyu.4 (khdw): reconcile the GL STOCK_IN_TRANSIT clearing account to its IMS
  // subledger period movement (Σ signed transit_subledger_movements over the GL
  // window). Only a gap beyond the rounding-scale sweep limit is a real discrepancy —
  // a missing/double transit posting, or a new transit flow not recording a subledger
  // row; rounding residue is left for the transit rounding-difference sweep. Degrades
  // silently when the transit account is unmapped or no usable balance snapshots exist.
  const transitReconciliation = await loadTransitGlReconciliation()
  if (transitReconciliation.available && transitReconciliation.action === 'flag') {
    findings.push({
      severity: 'critical',
      code: 'transit_gl_subledger_mismatch',
      message: `GL transit movement (${transitReconciliation.glBalance.toFixed(2)}) does not reconcile to the transit subledger movement (${transitReconciliation.subledgerValue.toFixed(2)}) beyond rounding tolerance`,
      details: {
        balanceDate: transitReconciliation.balanceDate,
        glProvenance: transitReconciliation.glProvenance ?? null,
        glBalance: transitReconciliation.glBalance,
        subledgerValue: transitReconciliation.subledgerValue,
        delta: transitReconciliation.delta,
        sweepLimit: transitReconciliation.sweepLimit,
      },
    })
  }

  // A comparison above that could not run says so (where one is expected at all).
  findings.push(...await ledgerComparisonNotRunFindings([['inventory', inventoryReconciliation], ['cogs', cogsReconciliation], ['transit', transitReconciliation]]))

  // Independent of the GL: the journals as queued against what the sub-ledger recorded for the same window. A GL reconciliation that
  // agrees proves the journal arrived with the sub-ledger's own figure; this names a sub-ledger gap (a posting site that records no row,
  // a row with a different figure) that the GL comparison cannot tell from a ledger fault. A warning, as it is a diagnostic.
  const crossCheckFailures: Array<{ code: string; label: string; window: { openingExclusive: string; closingInclusive: string }; error: string }> = []
  for (const check of [
    { reconciliation: cogsReconciliation, ledger: 'cogs' as const, flows: COGS_CROSS_CHECK_FLOWS, code: 'cogs_subledger_queued_journal_mismatch', label: 'COGS' },
    { reconciliation: transitReconciliation, ledger: 'transit' as const, flows: TRANSIT_CROSS_CHECK_FLOWS, code: 'transit_subledger_queued_journal_mismatch', label: 'Transit' },
  ]) {
    const reconciliation = check.reconciliation
    if (!reconciliation.available || !reconciliation.accountCode || !reconciliation.windowOpening) continue
    let result: SubledgerCrossCheck
    try {
      result = await crossCheckSubledgerAgainstQueuedJournals({
        accountCode: reconciliation.accountCode,
        openingExclusive: reconciliation.windowOpening,
        closingInclusive: reconciliation.balanceDate,
        ...check.flows,
      }, check.ledger)
    } catch (err) {
      // The cross-check is a diagnostic and must not fail the report, but a failure to run it is itself reported (never swallowed): carried out of the loop and raised as a finding below.
      crossCheckFailures.push({ code: check.code, label: check.label, window: { openingExclusive: reconciliation.windowOpening, closingInclusive: reconciliation.balanceDate }, error: err instanceof Error ? err.message : String(err) })
      continue
    }
    if (result.inconclusive) {
      findings.push({
        severity: 'info',
        code: `${check.code}_inconclusive`,
        message: `The ${check.label} sub-ledger could not be compared with the queued journals: ${result.otherAccountJournalCount} journal(s) in the window carry lines for other accounts but not ${reconciliation.accountCode}, so the account was probably re-bound; the comparison resumes once the window is past it`,
        details: { window: { openingExclusive: reconciliation.windowOpening, closingInclusive: reconciliation.balanceDate }, ...result },
      })
      continue
    }
    if (result.agrees) continue
    findings.push({
      severity: 'warning',
      code: check.code,
      message: `The ${check.label} sub-ledger recorded ${result.ledgerNet.toFixed(2)} for the window, but the journals queued for the same window move the account by ${result.queuedNet.toFixed(2)} (a difference of ${result.delta.toFixed(2)} against a rounding allowance of ${result.tolerance.toFixed(2)}${result.unreadableJournalCount > 0 ? `; ${result.unreadableJournalCount} journal(s) could not be read${result.compactedJournalCount > 0 ? `, ${result.compactedJournalCount} of them compacted` : ''}` : ''}${result.notLiveJournalCount > 0 ? `; ${result.notLiveJournalCount} FAILED or cancelled journal(s) worth ${result.notLiveNet.toFixed(2)} are reported apart from the queued figure` : ''})`,
      details: { window: { openingExclusive: reconciliation.windowOpening, closingInclusive: reconciliation.balanceDate }, ...result },
    })
  }
  for (const failure of crossCheckFailures) {
    findings.push({
      severity: 'info',
      code: `${failure.code}_unavailable`,
      message: `The ${failure.label} sub-ledger could not be compared with the queued journals: the check failed to run (${failure.error}), so this report says nothing about it`,
      details: { window: failure.window },
    })
  }

  return {
    checkedAt: new Date().toISOString(),
    findings,
    summary: buildSummary(findings),
  }
}
