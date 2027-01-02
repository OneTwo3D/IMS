/**
 * Daily batch sync — the core of the Xero Sub-Ledger architecture.
 *
 * Execution order: A1 → A2 → B (always in this sequence).
 *
 * Group A1 — Revenue Deferral: DR Sales / CR Unearned Revenue
 *   Any paid order, regardless of stock status (incl. backorders).
 *
 * Group A2 — Inventory Reclassification: DR Allocated / CR Available
 *   Only allocated orders (stock physically reserved).
 *
 * Group B — Shipment: DR Unearned / CR Sales + DR COGS / CR Allocated
 *   Per-shipment, with FIFO cost layer consumption.
 */

import { isDeferralMarkCleared } from '@/lib/domain/accounting/revenue-deferral-state'
import { loadConfirmedJournalIds } from '@/lib/domain/accounting/asserted-journal-confirmation'
import { completedOrderStillHoldsUndispatched } from '@/lib/domain/sales/completed-order-leftovers'
import { INVENTORY_CLOSING_DESCRIPTION, INVENTORY_CLOSING_WITH_LATE_COST_DESCRIPTION, openAllocatedBalancesForClosing } from '@/lib/domain/accounting/allocated-close'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { createAccountingSyncLogRow } from '@/lib/domain/accounting/sync-log-row'
import { destinationAndOperationForSyncType, xeroBeforeCutoffRefusal, xeroCutoffFloor, xeroNotBeforeCutoffWhere, xeroProducerSeamVerdict } from '@/lib/domain/accounting/xero-producer-seam'
import { producerOperationCutoffFloor, readProducerEnforcement } from '@/lib/security/producer-seam'
import { createHash } from 'node:crypto'

import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { getXeroSettings } from '@/lib/connectors/xero/settings'
import {
  StaleDailyBatchDeferralError,
  assertRevenueDeferralsUnchanged,
  preBatchRefundDeferredParts,
  preBatchRefundsNettedIntoStoredDeferral,
  goodsRefundsOf,
  revenueBearingLines,
  revenueDeferralGrossAmount,
  logStaleDailyBatchDeferral,
  revenueDeferralAmount,
} from '@/lib/domain/accounting/daily-batch-discount-fence'
import { Prisma } from '@/app/generated/prisma/client'
import {
  mirrorAccountingSyncLogToEvent,
  resetMirroredAccountingEventsToPending,
} from '@/lib/domain/accounting/accounting-event-mirror'
import { scheduleXeroAccountingOutbox } from '@/lib/connectors/xero/outbox'
import { stampingCustodyOnCreate } from '@/lib/domain/accounting/money-attempt-provenance'
import { activeAccountingIdProvenance } from '@/lib/connectors/accounting-id-provenance'
import {
  mintAccountingConnectionProvenanceColumn,
  stampAccountingPayloadConnection,
} from '@/lib/connectors/accounting-connection-provenance'
import {
  accountedAllocationQty,
  parseCostLayerSnapshot,
  recordedPostedBasis,
  reduceSnapshotByCostLayer,
  reduceSnapshotByQty,
  sumCostLayerSnapshot,
  sumCostLayerSnapshotQty,
  takeFromSnapshotEntries,
  unaccountedAllocationQty,
  refundRelievedEntriesByAllocation,
  refundRelievedQtyByAllocation,
  splitSnapshotByRefunds,
  unrecordedShipmentEntries,
  type CostLayerSnapshotEntry,
} from '@/lib/cost-layer-snapshots'
import {
  assertGroupBSnapshotsWereLocked,
  groupBShipmentWhere,
  groupBShipmentBelongsToPass,
  loadOrdersNeitherPassCosts,
  loadFullOrdersWithUnrecordedReturns,
  shippedBeforePayment,
  lockCostLayersForGroupBWindow,
} from '@/lib/domain/accounting/daily-batch-group-b-lock'
import { addMoney, roundQuantity, toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { GL_BASE_PRECISION, roundToGlPrecisionNumber } from '@/lib/domain/math/precision-policy'
import { buildInventoryReconciliationSweepJournal, loadInventoryGlReconciliation } from '@/lib/domain/accounting/inventory-gl-reconciliation'
import { buildCogsReconciliationSweepJournal, loadCogsGlReconciliation } from '@/lib/domain/accounting/cogs-gl-reconciliation'
import { buildTransitReconciliationSweepJournal, loadTransitGlReconciliation } from '@/lib/domain/accounting/transit-gl-reconciliation'
import {
  allocationDebitRecreateRefusal,
  allocationDebitRecreateTargets,
  allocationDebitForeignLedgerReports,
  buildAllocationDebitOrderUpdate,
  foldA2RecreateOrder,
  foreignJournalStateOf,
  newA2RecreateSummary,
  repointAllocationDebitPassesToRecreatedJournal,
  type A2RecreateSummary,
  type AllocationDebitBatchLedger,
  type ForeignJournalState,
} from '@/lib/domain/accounting/allocation-debit-passes'
import { recordCogsSubledgerMovement } from '@/lib/domain/accounting/cogs-subledger-movement'
import { recordTransitSubledgerMovement } from '@/lib/domain/accounting/transit-subledger-movement'
import {
  a2PostedBasisForShipment,
  lateCostTransitTotal,
  parseLateCostShares,
  splitShipmentCogsForLateCost,
  transitSharesByPurchaseOrder,
} from '@/lib/domain/accounting/group-b-late-cost-transit'
import { GRIR_BALANCE_SOURCE_TYPES } from '@/lib/domain/accounting/grir-subledger-movement'
import { buildGrirReclassJournal, buildGrirReclassReferenceId, grirAccountMappingRefusal, netGrirMovements } from '@/lib/domain/accounting/grir-reclass-journal'
import { resolveWarrantyCostAccount, warrantyCostOfShipment } from '@/lib/domain/accounting/warranty-coupons'
import { warnUncreditedInTransitReturns } from '@/lib/domain/accounting/uncredited-in-transit-returns'
import { loadUnjournaledReturnCredits, readCaseCreditOrderIds, readReturnCreditsToRebuild, recordCaseBatchCredit, restateTakenBackCaseEntries, unjournaledCreditKey } from '@/lib/domain/accounting/unjournaled-return-cogs'
import { clampRecreateWindowToCutoff, recreateRetentionWindow } from '@/lib/domain/accounting/daily-batch-retention'
import { dailyBatchReferenceDate } from '@/lib/domain/accounting/daily-batch-reference'
import { isOperatorAssertedSettlement } from '@/lib/domain/accounting/sync-row-settlement'
import { cancelledClaimIsResolved } from '@/lib/domain/accounting/unresolved-abandoned-claim'
import {
  dailyBatchLiveRefs,
  foldDailyBatchRow,
  LIVE_DAILY_BATCH_STATUSES,
  type DailyBatchLiveRefs,
  type DailyBatchRecreateBucket,
} from '@/lib/domain/accounting/daily-batch-reference'
import { resolveScheduledDailyBatchSweep } from '@/lib/domain/accounting/daily-batch-sweep-schedule'
import { INVOICE_BASIS_REDEFER_WHERE, INVOICE_BASIS_UNWIND_OWED_WHERE, UNPAID_INVOICE_BASIS_A1_WHERE, deferralAnchorDay, deferralJournalsThatMayHavePosted, findProvenInvoiceBasisCandidates, findProvenRedeferrals, invoiceBasisIdsInBatchOrder, openInvoiceBasisDeferral, readInvoiceBasisDeferralSwitch, unwindRefusalAllocatedDebitNote, unwindReversesAllocatedDebit, type InvoiceBasisProof } from '@/lib/domain/accounting/invoice-basis-deferral'
import { findNeverReleasableOrderIds, recordNoShipmentReleases } from '@/lib/domain/accounting/no-shipment-release'
import { calculateCoverageByLine } from '@/lib/products/fulfillment-coverage'
import { isFullyShippedTerminalStatus, recognizeShipmentRevenue } from '@/lib/domain/accounting/revenue-recognition'
import {
  UNEARNED_REVERSAL_NETTING_WHERE,
  countedUnearnedReversalRows,
  describeUnearnedReversalReport,
  describeHeldOutAssertedUnearned,
  heldOutAssertedUnearnedRows,
  sumPostedUnearnedReversal,
  durableUnearnedReversalTopUp,
  unreadableUnearnedReversalRows,
  isFullyShippedNetOfRefunds,
  batchContainsFinalUnjournaledShipment,
  unearnedReversalStandingReport,
  type UnearnedReversalSyncRow,
} from '@/lib/domain/accounting/deferred-trueup'
import { isOperatorClosedPreCutoffRow } from '@/lib/domain/accounting/pre-cutoff-closed-row'
import { LEDGER_STANDING_SELECT, isShadowedObligation, type LedgerStandingRow } from '@/lib/domain/accounting/ledger-standing'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'
import { lineFulfillmentRequirements } from '@/lib/products/fulfillment-requirement-snapshot'

type MutableLayer = {
  id: string
  remainingQty: number
  unitCostBase: number
}

export type LayerSnapshot = Map<string, MutableLayer[]>

type JournalLinePayload = {
  accountCode: string
  description: string
  debit?: number
  credit?: number
  /** Marks a warranty-account line (the COGS sub-ledger cross-check reads it). */
  _warranty?: boolean
}
type AccountingMirrorClient = Pick<Prisma.TransactionClient, 'accountingSyncLog' | 'accountingEvent' | 'accountingEventLog' | 'integrationOutbox' | 'activityLog' | '$executeRaw'>

import { XERO_DAILY_BATCH_LOCK_KEY } from '@/lib/db/advisory-locks'
import { lockFollowUpScope } from '@/lib/domain/accounting/followup-scope-lock'
import { refreshXeroBooksLockDate } from '@/lib/connectors/xero/books-lock-date'
import { businessDateYmd } from '@/lib/business-date'
import { groupByPostingDate, isOnOrBeforeLock, laterDay, lockBlocksRun, lockBlocksRunMessage, lockedJournalSkipMessage, lockedPeriodNarration, parseBatchDay, businessDay } from '@/lib/domain/accounting/daily-batch-event-date'
import { acquirePinnedAdvisoryLockOrNull } from '@/lib/db/pinned-advisory-lock'
import { findDurableShadowRecords, type ShadowEvidenceClient } from '@/lib/domain/outbound-shadow/durable-evidence'
import {
  GRIR_INCUMBENT_SHADOW_MARKER,
  dailyBatchFamilyPrefix,
  dailyBatchIncumbentEraScope,
  dailyBatchIncumbentEraNotice,
  findDailyBatchShadowRecords,
  recordDailyBatchIncumbentEraRefusal,
} from '@/lib/domain/accounting/daily-batch-incumbent-era'
import { withSavepoint } from '@/lib/db/savepoint'
import { accountingPostingKeyForRow } from '@/lib/accounting/posting-key'
import { readPostingSuppression, type PostingSuppressionClient } from '@/lib/domain/accounting/posting-suppression'
import type { PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'
const XERO_CONNECTOR = 'xero'
export const XERO_DAILY_BATCH_DEFAULT_LIMIT = 1_000
export const XERO_DAILY_BATCH_MAX_LIMIT = 5_000
/** Cap on ids a multi-pass group excludes from its window in one run (Prisma `notIn` fails above ~32,767 binds). */
export const DAILY_BATCH_MAX_EXCLUDED_IDS = 5_000
/**
 * Most passes one Group B mode makes per run. Every pass is its own transaction under the session
 * accounting lock (refund creation waits on it), so a refused backlog must not be walked one shipment
 * per pass: the bound is on passes, not just on the exclusion list.
 */
export const DAILY_BATCH_MAX_GROUP_B_PASSES = 5
/** Group B row-locks up to a whole batch window of orders and cost layers; Prisma's 5 s default would roll it back on one busy order. */
export const GROUP_B_TX_OPTIONS = { maxWait: 10_000, timeout: 120_000 }
const DAILY_BATCH_TYPES = [
  'DAILY_BATCH_REVENUE_DEFERRAL',
  'DAILY_BATCH_INVENTORY_ALLOC',
  'DAILY_BATCH_GROUP_B',
  'DAILY_BATCH_INVENTORY_RECONCILIATION',
  'DAILY_BATCH_COGS_RECONCILIATION',
  'DAILY_BATCH_TRANSIT_RECONCILIATION',
  'DAILY_BATCH_GRIR_RECLASS',
] as const

// GL postings round to the canonical GL precision (cogs-audit scjz.60); these
// thin aliases keep call sites terse while the precision lives in one place.
function round2(value: number): number {
  return roundToGlPrecisionNumber(value)
}

function round2Decimal(value: Decimal): number {
  return roundQuantity(value, GL_BASE_PRECISION).toNumber()
}

export function makeLayerKey(productId: string, warehouseId: string): string {
  return `${productId}|${warehouseId}`
}

export function buildDailyBatchReferenceId(
  group: 'A1' | 'A2' | 'B',
  date: string,
  entityIds: string[],
): string {
  const stableEntityIds = [...entityIds].sort()
  const digest = createHash('sha256')
    .update(stableEntityIds.join('|'))
    .digest('hex')
    .slice(0, 8)
  return `${group}-${date}-${digest}`
}

async function buildLayerSnapshot(
  tx: Prisma.TransactionClient,
  rows: Array<{ productId: string; warehouseId: string }>,
): Promise<LayerSnapshot> {
  const snapshot: LayerSnapshot = new Map()
  const keys = new Set(rows.map((row) => makeLayerKey(row.productId, row.warehouseId)))

  for (const key of keys) {
    const [productId, warehouseId] = key.split('|')
    const candidateLayers = await tx.costLayer.findMany({
      where: {
        productId,
        warehouseId,
        remainingQty: { gt: 0 },
      },
      orderBy: { receivedAt: 'asc' },
      select: { id: true, remainingQty: true, unitCostBase: true },
    })
    if (candidateLayers.length > 0) {
      await tx.$queryRaw`SELECT id FROM cost_layers WHERE id = ANY(${candidateLayers.map((layer) => layer.id)}::text[]) FOR UPDATE`
    }
    const layers = candidateLayers.length === 0
      ? []
      : await tx.costLayer.findMany({
          where: { id: { in: candidateLayers.map((layer) => layer.id) } },
          orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
          select: { id: true, remainingQty: true, unitCostBase: true },
        })
    snapshot.set(
      key,
      layers.map((layer) => ({
        id: layer.id,
        remainingQty: Number(layer.remainingQty),
        unitCostBase: Number(layer.unitCostBase),
      })),
    )
  }

  return snapshot
}

export type A2AllocationRow = {
  id: string
  lineId: string
  productId: string
  warehouseId: string
  qty: Prisma.Decimal | number
  costLayerSnapshot: Prisma.JsonValue | null
}

export type A2ShipmentRow<TLine> = {
  warehouseId: string
  lines: TLine[]
  /**
   * ACC-H12: set when the daily batch already relieved this shipment's COGS straight out of Inventory
   * (DR COGS / CR Inventory) because the order had not been deferred when the goods left. Its units are
   * COSTED: Allocated Inventory never held a debit for them, so Group A2 neither values them from the
   * shipment snapshots nor counts them against the allocation row's pin.
   */
  cogsRelievedFromInventoryAt?: Date | string | null
}

/**
 * WHAT GROUP A2 STILL OWES AN ORDER, ROW BY ROW (o3d-0i5y r5).
 *
 * A2 used to answer that per ORDER: has this order been stamped? On a first pass that is the same
 * question, and while a first pass was the only pass it was harmless. It stopped being the only pass
 * when the journal-safe allocation change let an order that has ALREADY been stamped and part-
 * journaled come back holding MORE allocated quantity than it did then. Per order, the answer for
 * such an order is either "all of it" — re-posting a shipped value the ledger already holds and
 * overwriting the snapshots a journal was posted against — or "none of it", which is what r4 chose
 * and is why the residual never reached the ledger at all. Group B still CREDITS Allocated Inventory
 * when that residual ships, against a debit nothing ever made.
 *
 * Two disjoint things can be owed, and they are SUMMED rather than chosen between:
 *
 *   outstandingByAllocation     allocated quantity nothing has reclassified, to be valued by pinning
 *                               FIFO layers — but only the outstanding PART of each row, per
 *                               {@link unaccountedAllocationQty}.
 *   shipmentAccountedByAllocation
 *                               dispatched quantity at the row's scope that no entry on the row
 *                               accounts for, valued from the SHIPMENT snapshots because dispatch
 *                               has already consumed those layers and A2 cannot pin them.
 *
 * THE PASS RECORDS WHAT IT ACCOUNTED THROUGH A SHIPMENT (o3d-0i5y r6). r5 left no record of those
 * units, so the next pass saw a residual pin (4 on the shelf) beside a shipment that PREDATES it (6
 * dispatched) and had to guess whether they were the same units. Its `max` said 6 accounted where 10
 * were, and it re-pinned and RE-POSTED the residual — every time the order came back. Writing those
 * units onto the row as shipment-source entries makes the pin the complete record of accounted
 * quantity, so the guess is gone: a dispatch can only consume a pin that already existed, and a
 * shipment-source entry is proof that it did not.
 *
 * AND THE JOURNAL DATE DECIDES NOTHING HERE ANY MORE (o3d-0i5y r7). r5 valued the whole of every
 * UNJOURNALED shipment and excluded journaled ones, reading a journal date as proof A2 had posted
 * that shipment's cost. It is not: Group B refuses to journal an unstamped ORDER, which says nothing
 * about which of that order's units A2 pinned. Both halves of that read are wrong once a shipment is
 * MIXED — part of it pinned by an earlier pass, part of it not:
 *
 *   an unjournaled mixed shipment had its already-pinned part re-posted, on that pass and every
 *   later one, because the whole shipment was valued;
 *   a journaled shipment's UNPINNED part was never posted at all, though Group B had already
 *   credited Allocated Inventory for the whole shipment's value when it journaled it.
 *
 * Both disappear when value follows the record: the pass posts exactly the entries it writes, and
 * `shipmentAccountedByAllocation` is by construction the dispatched quantity the row does not
 * already account for.
 *
 * `stampEmptyAllocationIds` are rows that owe nothing, have nothing to record and have never been
 * stamped; they keep the pre-existing empty-snapshot stamp. Rows that already carry a snapshot and
 * owe nothing appear in NO list and must be left completely alone — that snapshot is the posted
 * evidence Group B and the refund reversal resolve their cost basis through.
 */
export function planA2Reclassification<TLine extends { lineId: string; productId: string | null; qty: Prisma.Decimal | number }, TShipment extends A2ShipmentRow<TLine>>(order: {
  allocations: A2AllocationRow[]
  shipments: TShipment[]
  /** The order's refunds. Units they relieved stay pinned on the row but have left its quantity. */
  refunds?: Array<{ lines: Array<{ costLayerSnapshot: unknown }> }>
}): {
  outstandingByAllocation: Map<string, Decimal>
  shipmentAccountedByAllocation: Map<string, Decimal>
  stampEmptyAllocationIds: string[]
} {
  const scopeKey = (lineId: string, warehouseId: string, productId: string) => `${lineId}|${warehouseId}|${productId}`
  const shippedQtyByScope = new Map<string, Decimal>()
  // ACC-H12: units a direct-to-Inventory shipment already costed. They are neither dispatched-and-unrecorded
  // (A2 would value them from the shipment snapshots and debit Allocated Inventory for stock that was never
  // allocated-and-pinned) nor part of what is still to be pinned, so they come off the row's allocated quantity.
  const costedQtyByScope = new Map<string, Decimal>()
  for (const shipment of order.shipments) {
    const target = shipment.cogsRelievedFromInventoryAt ? costedQtyByScope : shippedQtyByScope
    for (const line of shipment.lines) {
      if (!line.productId) continue
      const key = scopeKey(line.lineId, shipment.warehouseId, line.productId)
      target.set(key, (target.get(key) ?? toDecimal(0)).add(toDecimal(line.qty)))
    }
  }

  const relievedQtyByAllocation = refundRelievedQtyByAllocation((order.refunds ?? []).flatMap((refund) => refund.lines))
  const outstandingByAllocation = new Map<string, Decimal>()
  const shipmentAccountedByAllocation = new Map<string, Decimal>()
  const stampEmptyAllocationIds: string[] = []
  for (const alloc of order.allocations) {
    const snapshot = parseCostLayerSnapshot(alloc.costLayerSnapshot)
    const shippedQty = shippedQtyByScope.get(scopeKey(alloc.lineId, alloc.warehouseId, alloc.productId)) ?? 0
    const { accounted, unrecordedShippedQty } = accountedAllocationQty({ snapshot, shippedQty })
    const costedQty = costedQtyByScope.get(scopeKey(alloc.lineId, alloc.warehouseId, alloc.productId))
    const outstanding = unaccountedAllocationQty({
      allocatedQty: costedQty ? toDecimal(alloc.qty).sub(costedQty) : alloc.qty,
      snapshot,
      shippedQty,
      relievedQty: relievedQtyByAllocation.get(alloc.id),
    })
    if (outstanding.gt(0)) outstandingByAllocation.set(alloc.id, outstanding)
    // Recorded even when the row owes nothing else: the record is what stops the NEXT pass
    // re-deriving these units from an overlap it cannot resolve, which is the double post.
    if (unrecordedShippedQty.gt(0)) shipmentAccountedByAllocation.set(alloc.id, unrecordedShippedQty)
    else if (accounted.lte(0) && outstanding.lte(0) && alloc.costLayerSnapshot === null) {
      stampEmptyAllocationIds.push(alloc.id)
    }
  }

  return {
    outstandingByAllocation,
    shipmentAccountedByAllocation,
    stampEmptyAllocationIds,
  }
}

/**
 * WHAT ONE GROUP A2 PASS WOULD POST FOR AN ORDER: the entries it writes per allocation row, what it took from the
 * in-memory layer snapshot, the pounds, and any negative-basis entries (the order is then refused). Writes nothing to
 * the database; it consumes `snapshot`. Shared with the preview.
 */
export function valueA2Order(
  order: {
    id: string
    allocations: A2AllocationRow[]
    shipments: Array<A2ShipmentRow<{ lineId: string; productId: string | null; id: string; costLayerSnapshot: Prisma.JsonValue | null; qty: Prisma.Decimal | number }>>
    refunds?: Array<{ lines: Array<{ costLayerSnapshot: unknown }> }>
  },
  plan: ReturnType<typeof planA2Reclassification>,
  snapshot: LayerSnapshot,
): {
  rows: Array<{ allocationId: string; alreadyRecorded: CostLayerSnapshotEntry[]; appended: CostLayerSnapshotEntry[] }>
  orderConsumption: Array<{ productId: string; warehouseId: string; consumed: CostLayerSnapshotEntry[] }>
  orderCostValue: Decimal
  negative: CostLayerSnapshotEntry[]
} {
  const rows: Array<{ allocationId: string; alreadyRecorded: CostLayerSnapshotEntry[]; appended: CostLayerSnapshotEntry[] }> = []
  // o3d-sidy: what this order took from the shared in-memory layer snapshot, so a refusal can
  // hand it back and the orders after it value exactly as they would without this one.
  const orderConsumption: Array<{ productId: string; warehouseId: string; consumed: CostLayerSnapshotEntry[] }> = []
  const orderAppended: CostLayerSnapshotEntry[] = []
  // o3d-0i5y r7: value is accumulated ROW BY ROW, from the entries this pass actually writes.
  // r6 valued the whole unjournaled shipment here instead, which posts the WHOLE of a MIXED
  // shipment — part of it already pinned and posted by an earlier pass. See the shipment-
  // sourced term below.
  let orderCostValue = toDecimal(0)

  for (const alloc of order.allocations) {
    const outstanding = plan.outstandingByAllocation.get(alloc.id)
    const shipmentAccounted = plan.shipmentAccountedByAllocation.get(alloc.id)
    if (!outstanding && !shipmentAccounted) continue
    // o3d-0i5y r8: the row's RECORD — what earlier passes already accounted and posted. It
    // is both the base the new entries are appended to and the pool the shipment take is
    // netted by, so a dispatched entry this row has already valued can never be valued again.
    const alreadyRecorded = parseCostLayerSnapshot(alloc.costLayerSnapshot)
    // o3d-0i5y r6: units this pass is accounting from the SHIPMENT snapshots, written onto the
    // row so a later pass reads them as evidence instead of inferring them from an overlap.
    // They add NO value here — the shipment value is posted once, above, and only while the
    // shipment is unjournaled — this is a record of quantity already in the ledger.
    const recorded = shipmentAccounted
      ? takeShipmentAccountedEntries(
          alreadyRecorded,
          order.shipments
            .filter((shipment) => shipment.warehouseId === alloc.warehouseId && !shipment.cogsRelievedFromInventoryAt)
            .flatMap((shipment) => shipment.lines.filter((line) => (
              line.lineId === alloc.lineId && line.productId === alloc.productId
            ))),
          shipmentAccounted,
          alloc.id,
        )
      : []
    // o3d-0i5y r7: THE RECORD IS ALSO THE VALUATION, and it must be, because the row is the
    // only place that says which dispatched units A2 has already posted. `shipmentAccounted`
    // is dispatched quantity NO entry on the row accounts for, so these entries are exactly
    // the units whose cost has never reached Allocated Inventory — never the pinned part of
    // the same shipment, which is what r6's whole-shipment sum re-posted every pass.
    //
    // A short take can only mean a dispatched line carries no snapshot to record. r6 let that
    // stand as a silent under-account; it is now as loud as r5's whole-shipment guard was,
    // and names the row and the quantity rather than the batch.
    if (shipmentAccounted) {
      const recordedQty = sumCostLayerSnapshotQty(recorded)
      if (recordedQty.lt(shipmentAccounted)) {
        throw new Error(
          `Missing FIFO snapshot on shipped line(s) for allocation ${alloc.id} on order ${order.id}: `
          + `${shipmentAccounted.toString()} dispatched unit(s) to account for, only ${recordedQty.toString()} recoverable`,
        )
      }
    }
    const consumed = outstanding
      ? consumeOutstandingLayers(snapshot, order, alloc, outstanding.toNumber())
      : []
    orderConsumption.push({ productId: alloc.productId, warehouseId: alloc.warehouseId, consumed })
    orderAppended.push(...recorded, ...consumed)
    // APPENDED, not replaced, so `snapshotQty` keeps naming everything ever posted against
    // this row — which is what makes the next pass's outstanding calculation right. The
    // shipped record goes BEFORE the fresh pin, so the qty-based contra relief that Group B
    // and the refund reversal run for each shipment line consumes exactly those units and
    // leaves the unshipped pin standing.
    //
    // o3d-0i5y r9: the entries THIS pass values are stamped with WHAT IT VALUED THEM AT, in
    // this same statement — and the journal for that amount is raised in this same
    // transaction, a few lines below. `alreadyRecorded` is left exactly as it is: an earlier
    // pass stamped it with the amount IT posted, and re-stamping at today's cost would turn
    // a record of a historical posting into a revaluation of it. That is the whole point of
    // the field — a landed-cost correction rewrites `unitCostBase` on these very rows
    // without touching Allocated Inventory, so the pin stops being able to say what was
    // debited the moment it is revalued.
    //
    // o3d-0i5y r10: the append is kept SEPARATE from `alreadyRecorded`, because the write is
    // no longer allowed to replay the base it planned from — see `lockAllocationRecords` and
    // the write loop below.
    const appended = [
      ...recorded.map(withPostedUnitCost),
      ...consumed.map(withPostedUnitCost),
    ]
    rows.push({ allocationId: alloc.id, alreadyRecorded, appended })
    orderCostValue = addMoney(
      orderCostValue,
      addMoney(sumCostLayerSnapshot(recorded), sumCostLayerSnapshot(consumed)),
    )
  }

  return { rows, orderConsumption, orderCostValue: roundQuantity(orderCostValue, 2), negative: negativeBasisEntries(orderAppended) }
}

/**
 * The entries that RECORD dispatched units as accounted, taken from the shipment lines that dispatched
 * them (o3d-0i5y r6).
 *
 * They carry the layers dispatch actually consumed, so the record is a truthful cost basis and not a
 * placeholder: Group B and the refund reversal both relieve the Allocated-Inventory contra by QTY
 * against these same entries, and both already subtract every shipment line's quantity from the row,
 * so recording the shipped units leaves the row holding exactly the UNSHIPPED remainder instead of
 * being driven straight through zero.
 *
 * They are decorated with `source: 'shipment'`, which is the marker {@link accountedAllocationQty}
 * reads to know these units are DISJOINT from the allocated pin rather than overlapping it.
 *
 * o3d-0i5y r8: AND THE POOL IS NETTED BY THE ROW'S OWN RECORD FIRST. Taking from every dispatched
 * line at the scope, as r6/r7 did, re-offers the entries an earlier pass already recorded and
 * posted — so a second shipment's units were valued at the FIRST shipment's layers, posting its
 * cost a second time. `recorded` is that row's existing snapshot, and
 * {@link unrecordedShipmentEntries} subtracts it before anything is taken, which makes valuing an
 * entry twice impossible rather than merely unlikely. See the worked example there.
 */
export function takeShipmentAccountedEntries(
  recorded: CostLayerSnapshotEntry[],
  lines: Array<{ id: string; costLayerSnapshot: Prisma.JsonValue | null }>,
  qty: Decimal,
  allocationId: string,
): CostLayerSnapshotEntry[] {
  const dispatched = lines.flatMap((line) => (
    parseCostLayerSnapshot(line.costLayerSnapshot).map((entry) => ({
      ...entry,
      shipmentLineId: entry.shipmentLineId ?? line.id,
    }))
  ))
  const available = unrecordedShipmentEntries(recorded, dispatched)
  return takeFromSnapshotEntries(available, qty.toNumber(), {
    orderAllocationId: allocationId,
    source: 'shipment',
  }).taken
}

/**
 * Stamp an entry with the amount the pass that is writing it is posting for it (o3d-0i5y r9).
 *
 * Called ONLY on entries the current A2 pass values into its own journal, so the stamp and the
 * posting are the same event. An entry that already carries a stamp keeps it — that entry was
 * valued by an earlier pass, and its posting was a different journal for a possibly different
 * amount.
 */
function withPostedUnitCost(entry: CostLayerSnapshotEntry): CostLayerSnapshotEntry {
  return entry.postedUnitCostBase != null
    ? entry
    : { ...entry, postedUnitCostBase: entry.unitCostBase }
}

function consumeSnapshotLayers(
  snapshot: LayerSnapshot,
  productId: string,
  warehouseId: string,
  qty: number,
  trackDecrements?: Map<string, number>,
): CostLayerSnapshotEntry[] {
  const layers = snapshot.get(makeLayerKey(productId, warehouseId)) ?? []
  let remaining = qty
  const consumed: CostLayerSnapshotEntry[] = []

  for (const layer of layers) {
    if (remaining <= 0) break
    const take = Math.min(remaining, layer.remainingQty)
    if (take <= 0) continue
    consumed.push({
      costLayerId: layer.id,
      qty: take,
      unitCostBase: layer.unitCostBase,
    })
    layer.remainingQty -= take
    remaining -= take
    if (trackDecrements) {
      trackDecrements.set(layer.id, (trackDecrements.get(layer.id) ?? 0) + take)
    }
  }

  return consumed
}

/**
 * The layers for quantity a pass still has to value, PASSING OVER the units this order already holds from earlier passes.
 * A pin does not reduce a layer's remaining quantity, so without this a second pass (a backorder's goods arriving, a line
 * added) took the same oldest layer again and valued the new units at its cost. What the order holds is its rows' own
 * recorded pins, less what has been dispatched or refunded out of them. Where the rest of the stock cannot cover the
 * quantity it is taken from anywhere, as before: a pass never values fewer units than it did.
 */
function consumeOutstandingLayers(
  snapshot: LayerSnapshot,
  order: {
    allocations: A2AllocationRow[]
    shipments: Array<{ lines: Array<{ costLayerSnapshot: unknown }> }>
    refunds?: Array<{ lines: Array<{ costLayerSnapshot: unknown }> }>
  },
  alloc: A2AllocationRow,
  qty: number,
): CostLayerSnapshotEntry[] {
  const rows = order.allocations.filter((row) => row.productId === alloc.productId && row.warehouseId === alloc.warehouseId)
  const held = buildAllocationAvailability(
    rows,
    order.shipments.flatMap((shipment) => shipment.lines),
    (order.refunds ?? []).flatMap((refund) => refund.lines),
  )
  const layers = snapshot.get(makeLayerKey(alloc.productId, alloc.warehouseId)) ?? []
  const setAside: Array<{ layer: (typeof layers)[number]; qty: number }> = []
  // A shipment-source entry records units that have left; it holds nothing on a layer.
  for (const entry of [...held.values()].flat()) {
    if (entry.source === 'shipment') continue
    const layer = layers.find((candidate) => candidate.id === entry.costLayerId)
    if (!layer) continue
    const take = Math.min(layer.remainingQty, toDecimal(entry.qty).toNumber())
    layer.remainingQty -= take
    setAside.push({ layer, qty: take })
  }
  const consumed = consumeSnapshotLayers(snapshot, alloc.productId, alloc.warehouseId, qty)
  for (const aside of setAside) aside.layer.remainingQty += aside.qty
  const short = roundQuantity(toDecimal(qty).sub(sumCostLayerSnapshotQty(consumed)), 6).toNumber()
  return short > 0 ? [...consumed, ...consumeSnapshotLayers(snapshot, alloc.productId, alloc.warehouseId, short)] : consumed
}

/**
 * o3d-sidy: hand back what `consumeSnapshotLayers` took, entry by entry, so an order Group A2 refuses
 * leaves the in-memory layer snapshot exactly as it found it for the orders valued after it.
 */
export function returnSnapshotLayers(
  snapshot: LayerSnapshot,
  productId: string,
  warehouseId: string,
  consumed: CostLayerSnapshotEntry[],
): void {
  const layers = snapshot.get(makeLayerKey(productId, warehouseId)) ?? []
  for (const entry of consumed) {
    const layer = layers.find((candidate) => candidate.id === entry.costLayerId)
    if (layer) layer.remainingQty += toDecimal(entry.qty).toNumber()
  }
}

/** What each allocation row still holds once the journaled shipments and the refunds of unshipped units are taken off. Shared with the preview. */
export function buildAllocationAvailability(
  orderAllocations: Array<{ id: string; costLayerSnapshot: unknown }>,
  priorShipmentLines: Array<{ costLayerSnapshot: unknown }>,
  priorRefundLines: Array<{ costLayerSnapshot: unknown }>,
): Map<string, CostLayerSnapshotEntry[]> {
  const allocationAvailability = new Map<string, CostLayerSnapshotEntry[]>()
  for (const allocation of orderAllocations) {
    allocationAvailability.set(
      allocation.id,
      parseCostLayerSnapshot(allocation.costLayerSnapshot),
    )
  }

  for (const priorShipmentLine of priorShipmentLines) {
    for (const entry of parseCostLayerSnapshot(priorShipmentLine.costLayerSnapshot)) {
      if (!entry.orderAllocationId) continue
      const available = allocationAvailability.get(entry.orderAllocationId) ?? []
      // Relieve the allocation contra by QTY, not by exact costLayerId: a
      // dispatch consumes FIFO-oldest layers that can differ from the layers
      // the allocation pinned, so a costLayerId match would strand the
      // Allocated-Inventory contra (cogs-audit scjz.21).
      allocationAvailability.set(
        entry.orderAllocationId,
        reduceSnapshotByQty(available, entry.qty),
      )
    }
  }

  // Not FIFO like the shipments above: a refund's units never ship, and it says which pins they were.
  for (const [allocationId, relieved] of refundRelievedEntriesByAllocation(priorRefundLines)) {
    allocationAvailability.set(allocationId, splitSnapshotByRefunds(allocationAvailability.get(allocationId) ?? [], relieved).rest)
  }
  return allocationAvailability
}

/** A refund line as the PARTIAL true-up reads it. */
export type TrueUpRefundLine = {
  costLayerSnapshot: unknown
  bookedUnshippedQty: Prisma.Decimal | number | string | null
  salesOrderLineId: string | null
  productId: string | null
  refund: { orderId: string }
}

/**
 * The component units of one order that refunds booked as UNSHIPPED, i.e. that will never ship: what the PARTIAL true-up
 * adds to the shipped units. A line booked with `bookedUnshippedQty` counts that many of its units (with or without any
 * allocation cost basis behind them), against the order line it names, else the product's other lines, never beyond what a
 * line has not shipped. A line booked before the column counts its allocation-source cost entries. Shared with the preview.
 */
export function refundedUnshippedRows(input: {
  orderId: string
  refundLines: ReadonlyArray<TrueUpRefundLine>
  orderLines: ReadonlyArray<{ id: string; productId: string | null; qty: Prisma.Decimal | number }>
  requirementsByLine: Map<string, Array<{ productId: string; factor: number }>>
  shippedRows: Array<{ lineId: string; productId: string; qty: number }>
  allocationById: ReadonlyMap<string, { orderId: string; lineId: string; productId: string | null }>
}): Array<{ lineId: string; productId: string; qty: number }> {
  const rows: Array<{ lineId: string; productId: string; qty: number }> = []
  const shipped = calculateCoverageByLine(input.requirementsByLine, input.shippedRows)
  const room = new Map(input.orderLines.map((line) => [line.id, Math.max(0, Number(line.qty) - (shipped.get(line.id) ?? 0))]))
  for (const refundLine of input.refundLines) {
    if (refundLine.bookedUnshippedQty == null) {
      for (const entry of parseCostLayerSnapshot(refundLine.costLayerSnapshot as never)) {
        if (entry.source !== 'allocation' || !entry.orderAllocationId) continue
        const allocation = input.allocationById.get(entry.orderAllocationId)
        if (!allocation?.productId || allocation.orderId !== input.orderId) continue
        rows.push({ lineId: allocation.lineId, productId: allocation.productId, qty: toDecimal(entry.qty).toNumber() })
      }
      continue
    }
    if (refundLine.refund.orderId !== input.orderId || !refundLine.productId) continue
    let units = Number(refundLine.bookedUnshippedQty)
    const candidates = input.orderLines
      .filter((line) => line.productId === refundLine.productId)
      .sort((a, b) => Number(b.id === refundLine.salesOrderLineId) - Number(a.id === refundLine.salesOrderLineId))
    for (const line of candidates) {
      const take = Math.min(units, room.get(line.id) ?? 0)
      if (take <= 0) continue
      room.set(line.id, (room.get(line.id) ?? 0) - take)
      units -= take
      for (const requirement of input.requirementsByLine.get(line.id) ?? []) {
        rows.push({ lineId: line.id, productId: requirement.productId, qty: take * requirement.factor })
      }
    }
  }
  return rows
}

/**
 * The cost of a shipment whose lines carry no snapshot and no batch amount, taken from its order's allocation rows.
 * Consumes `allocationAvailability`; throws when the layers do not cover a line. Shared with the preview.
 */
export function takeLegacyShipmentCost(
  shipment: { orderId: string; warehouseId: string; lines: Array<{ id: string; lineId: string; productId: string | null; qty: Prisma.Decimal | number }> },
  orderAllocations: Array<{ id: string; orderId: string; lineId: string; productId: string; warehouseId: string }>,
  allocationAvailability: Map<string, CostLayerSnapshotEntry[]>,
): CostLayerSnapshotEntry[] {
  const shipmentCostSnapshot: CostLayerSnapshotEntry[] = []
  for (const sl of shipment.lines) {
    let remainingQty = Number(sl.qty)
    const matchingAllocations = orderAllocations.filter((allocation) => (
      allocation.orderId === shipment.orderId
      && allocation.lineId === sl.lineId
      && allocation.productId === sl.productId
      && allocation.warehouseId === shipment.warehouseId
    ))

    for (const allocation of matchingAllocations) {
      if (remainingQty <= 0) break
      const availableEntries = allocationAvailability.get(allocation.id) ?? []
      const consumed = takeFromSnapshotEntries(availableEntries, remainingQty, {
        orderAllocationId: allocation.id,
        shipmentLineId: sl.id,
        source: 'shipment',
      })
      shipmentCostSnapshot.push(...consumed.taken)
      remainingQty = consumed.remainingQty
      allocationAvailability.set(
        allocation.id,
        reduceSnapshotByCostLayer(
          availableEntries,
          consumed.taken.map((entry) => ({ costLayerId: entry.costLayerId, qty: entry.qty })),
        ),
      )
    }

    if (remainingQty > 0.0000001) {
      throw new Error(`Missing allocated cost layers for shipment line ${sl.id}`)
    }
  }
  return shipmentCostSnapshot
}

export type PendingSyncLogParams = {
  type: 'DAILY_BATCH_REVENUE_DEFERRAL' | 'DAILY_BATCH_INVENTORY_ALLOC' | 'DAILY_BATCH_GROUP_B' | 'DAILY_BATCH_INVENTORY_RECONCILIATION' | 'DAILY_BATCH_COGS_RECONCILIATION' | 'DAILY_BATCH_TRANSIT_RECONCILIATION' | 'DAILY_BATCH_GRIR_RECLASS'
  referenceId: string
  payload: Record<string, unknown>
  currency: string
}

/**
 * A daily-batch posting key an operator marked handled (the incumbent-era refusal kinds make that possible) or holds a hand-post claim on: the primitive
 * answered 'suppressed' and wrote no row. The GR/IR reclass decides what that means for its movements; every other creator lets it propagate.
 */
export class DailyBatchSuppressedError extends Error {
  constructor(readonly batchType: string, readonly referenceId: string, readonly suppressed: 'handled_by_hand' | 'hand_post_claim') {
    super(`Daily-batch journal ${batchType} ${referenceId} was suppressed (${suppressed}): an operator marked the posting handled or holds a hand-post claim on it, so nothing was written.`)
    this.name = 'DailyBatchSuppressedError'
  }
}

export async function createPendingSyncLog(
  tx: AccountingMirrorClient,
  params: PendingSyncLogParams,
  /** Optional: set to whether the journal was QUEUED (false = the producer hold recorded a shadow and nothing was queued). */
  outcome?: { queued: boolean },
  /**
   * 'shadow': when the journal would SEND but a durable incumbent-era shadow record names its batch family (`<group>-<date>-`, see
   * daily-batch-incumbent-era.ts), record the batch as a shadow exactly as the hold does (the caller stamps its source rows with the shadow's id) and
   * raise an exception-inbox entry. Unset = no probe: the recreate and reconciliation sweeps are judged by dailyBatchRecreateVerdict, the GR/IR reclass
   * by its own per-order pre-pass, and the unwinds reverse journals IMS itself posted, so they are never shadowed.
   */
  incumbentEra?: 'shadow',
): Promise<string> {
  // o3d-19gy: the connection this batch was composed against. A daily-batch journal carries no external
  // document id, but every account code and tax type in it was resolved from the chart of accounts of
  // ONE organisation, so posting it into another is wrong for exactly the same reason.
  //
  // o3d-o97: the return type is the log's OWN id, handed back so A2 can stamp WHICH journal it raised.
  // An identifier cannot exist unless the row was created, and resolving it reads that row's status —
  // which is what stops a queued journal being read as a posted one. The two changes are independent:
  // this stamps whose ledger the batch was composed for, that records which row carries it.
  // The follow-up scope lock, FIRST in this transaction and before anything is read or written: settlement of a DailyBatch
  // row takes the same lock (accounting-settlement.ts) before it reads siblings and voids the shared mirror, so the enqueue
  // below and that settlement are ordered rather than racing. The batch's own pinned lock is a session lock taken before any
  // transaction opens, so it is always held first; nothing else is taken ahead of this one.
  await lockFollowUpScope(tx, { connector: XERO_CONNECTOR, type: params.type, referenceType: 'DailyBatch', referenceId: params.referenceId })
  const payload = stampAccountingPayloadConnection(
    params.payload,
    await activeAccountingIdProvenance(XERO_CONNECTOR),
  )
  let incumbentShadows: Awaited<ReturnType<typeof findDailyBatchShadowRecords>> = []
  const familyPrefix = incumbentEra ? dailyBatchFamilyPrefix(params.referenceId) : null
  const eraScope = dailyBatchIncumbentEraScope()
  // Only a batch that would SEND is probed (a held one is already a shadow, and a hold that is not enforced is the legacy behaviour untouched), and only
  // the incumbent's era counts: a shadow made after the live-from instant while the grant was missing is IMS's own held work.
  if (familyPrefix && eraScope.applies && xeroProducerSeamVerdict({ connector: XERO_CONNECTOR, type: params.type, payload }).kind === 'live'
    && (typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function' || process.env.IMS_TEST_STRUCTURAL_DOUBLES !== '1')) {
    incumbentShadows = await findDailyBatchShadowRecords(tx as unknown as ShadowEvidenceClient, { idPrefixes: [familyPrefix] }, { before: eraScope.before })
  }
  const created = await createAccountingSyncLogRow(tx, {
      connector: XERO_CONNECTOR,
      type: params.type,
      status: 'PENDING',
      referenceType: 'DailyBatch',
      referenceId: params.referenceId,
      // The CONNECTION-STAMPED payload (o3d-s36z), not `params.payload`. Writing the raw one here
      // would drop the stamp the const above exists to add, and the processor would refuse the row
      // at post time as 'no-origin-recorded'.
      payload: payload as never,
      // o3d-dzip: the DURABLE half of the same origin record, minted from the stamp in the payload
      // this statement is writing. Retention compacts the payload to `{}` and keeps the external id,
      // so a stamp that lives only in the payload is missing from exactly the rows whose tenant is
      // least knowable. Minted here and nowhere else — see mintAccountingConnectionProvenanceColumn
      // for why this is not a back-fill.
      connectionProvenance: mintAccountingConnectionProvenanceColumn(payload),
      // o3d-0m56 r10: created INSIDE attempt-stamping custody. That is what later lets a revival
      // read this row's unset `remoteAttemptedAt` as proof no remote call ever left it — see
      // money-attempt-provenance.ts. A row created without it is never recycled again.
      ...stampingCustodyOnCreate(),
    }, incumbentShadows[0] ? { forceShadow: { notice: dailyBatchIncumbentEraNotice(incumbentShadows[0]) } } : undefined)
  // A suppressed posting key (handled by hand, or a live hand-post claim) is reachable now that the incumbent-era refusal kinds can be marked handled.
  // It is thrown as its own error so the GR/IR reclass can decide (see stageGrirReclassJournals); a completed hand posting means the batch is in the
  // ledger, a live claim means it is not yet and the batch must be re-driven after the claim ends.
  if (created.suppressed !== null) throw new DailyBatchSuppressedError(params.type, params.referenceId, created.suppressed)
  // The producer-side hold said SHADOW: the journal is recorded as a shadow and NOTHING is queued - no outbox job and no
  // accounting event. The shadow row's own id is returned (status CANCELLED, never posted by IMS), so the batch stamps
  // the rows it was built from with an id whose status says what happened to it, exactly as for a queued journal.
  if (outcome) outcome.queued = false
  if (created.row === null && incumbentShadows.length > 0) {
    await recordDailyBatchIncumbentEraRefusal(tx as unknown as PostingRefusalClient, { type: params.type, referenceId: params.referenceId }, incumbentShadows, { withSavepoint: <R,>(fn: () => Promise<R>) => withSavepoint(tx as never, fn) })
  }
  if (created.shadowed) return created.shadowed.id
  if (outcome) outcome.queued = true
  const log = created.row
  await scheduleXeroAccountingOutbox(tx, {
    accountingSyncLogId: log.id,
  })
  // Mirror failure must not abort the whole daily batch: the sync log + outbox
  // are already created (and will post), so swallow + warn here exactly as
  // queueAccountingSyncTx does, instead of rolling back every order in the group
  // (cogs-audit scjz.40).
  await mirrorAccountingSyncLogToEvent(tx, {
    syncLogId: log.id,
    connector: XERO_CONNECTOR,
    type: params.type,
    referenceType: 'DailyBatch',
    referenceId: params.referenceId,
    payload: params.payload,
    currency: params.currency,
    status: 'PENDING',
  }).catch((mirrorError: unknown) => tx.activityLog.create({
    data: {
      entityType: 'SYSTEM',
      action: 'accounting_event_mirror_error',
      tag: 'sync',
      level: 'WARNING',
      description: `Daily-batch sync entry ${log.id} was queued but accounting event mirroring failed: ${String(mirrorError)}`,
    },
  }).then(() => undefined))
  // o3d-o97 r3: hand the row's OWN id back. A caller that stamps it on the rows the journal was
  // built from records a value that cannot exist unless this row does — so a stamped amount can no
  // longer merely imply a journal, and the row's status can be read back to ask whether it posted.
  return log.id
}

/** The paid orders Group A1 defers, and the order it takes them in. Shared with the preview. */
export const A1_PAID_ORDER_WHERE = {
  paidAt: { not: null },
  revenueDeferredDate: null,
  accountingInvoiceId: { not: null },
  // Deferred once, never again: a full refund clears `revenueDeferredDate` (the stored amount stays), and an order can stop being FULL afterwards.
  unearnedRevenueAmount: null,
  status: { notIn: ['CANCELLED', 'DRAFT'] },
  refundStatus: { not: 'FULL' },
} satisfies Prisma.SalesOrderWhereInput

export const A1_PAID_ORDER_SELECTION_ORDER: Prisma.SalesOrderOrderByWithRelationInput[] = [
  { paidAt: 'asc' },
  { id: 'asc' },
]

export const A1_ORDER_SELECT = {
  id: true,
  orderNumber: true,
  externalOrderNumber: true,
  fxRateToBase: true,
  subtotalBase: true,
  shippingBase: true,
  discountAmount: true,
  pricesIncludeVat: true,
  taxRatePercent: true,
  paidAt: true,
  // o3d-hqvrp.35: refunds entered before this first run, netted out of the deferral.
  refunds: { where: { deletedAt: null }, select: { id: true, totalBase: true, totalsBasis: true, refundedAt: true, lines: { select: { totalBase: true, lineKind: true, salesOrderLine: { select: { giftCard: true } } } } } },
  // ACC-H12: revenue already recorded by shipments whose COGS the batch posted before payment. The invoice
  // put it in Sales and nothing moved it to Unearned Revenue, so the deferral below leaves it out.
  // It also names a shipment that left while the order was unpaid and that the direct pass of Group B has not
  // costed yet (a backlog or a refusal): such an order is not deferred until that shipment is costed.
  shipments: {
    where: { OR: [{ cogsRelievedFromInventoryAt: { not: null } }, { status: 'SHIPPED', shipmentJournalDate: null }] },
    select: { id: true, revenueRecognizedAmount: true, cogsRelievedFromInventoryAt: true, shipmentJournalDate: true, shippedAt: true, createdAt: true },
  },
  shoppingLinks: {
    select: { connector: true, handLinked: true },
  },
  lines: {
    select: {
      totalBase: true,
      giftCard: true,
      taxRate: { select: { rate: true } },
    },
  },
} satisfies Prisma.SalesOrderSelect

type A1Order = Prisma.SalesOrderGetPayload<{ select: typeof A1_ORDER_SELECT }>

/**
 * ACC-H12: an order whose shipment left before it was paid and is still waiting for its direct cost is not deferred
 * yet. Deferring it first would send the ship-date COGS down the ordinary path at the payment date.
 * unpaid-invoice deferral: an UNPAID order (only ever in the window with the switch on) has every unjournaled shipment
 * before payment, so any such shipment holds it back until the direct pass has costed it. Shared with the preview.
 */
export function a1AwaitsDirectCost(order: Pick<A1Order, 'paidAt' | 'shipments'>, invoiceBasis: boolean): boolean {
  return (order.shipments ?? []).some((shipment) => (
    !shipment.cogsRelievedFromInventoryAt
    && !shipment.shipmentJournalDate
    && (invoiceBasis || !!order.paidAt)
    && shippedBeforePayment({ paidAt: order.paidAt, shippedAt: shipment.shippedAt, createdAt: shipment.createdAt })
  ))
}

/** ACC-H12: revenue already recorded by shipments whose COGS the batch posted before payment. */
function shippedRevenueOf(order: Pick<A1Order, 'shipments'>): number {
  return (order.shipments ?? []).filter((shipment) => !!shipment.cogsRelievedFromInventoryAt).reduce((sum, shipment) => sum + Number(shipment.revenueRecognizedAmount ?? 0), 0)
}

/**
 * The figures Group A1 defers for one order. Shared with the preview, which needs the stored amount of an order the
 * same run defers and then releases.
 */
export function a1DeferralFor(order: A1Order): { orderId: string; amount: number; storedAmount: number; grossAmount: number } {
  const amount = revenueDeferralAmount(order)
  const shippedRevenue = shippedRevenueOf(order)
  // ACC-H12: refunds of goods that shipped before payment never took value out of the deferral (their revenue is
  // still in Sales and the credit note reverses it), so the order stores the net figure PLUS that part. Group B's
  // true-up and the refund service then see exactly what the ledger holds in Unearned Revenue. The fence still
  // compares `amount`, the net figure.
  const parts = preBatchRefundDeferredParts(goodsRefundsOf(order), revenueDeferralGrossAmount(order), shippedRevenue)
  const undeferredRefunds = parts.reduce((sum, part) => sum + part.amount - part.deferredPart, 0)
  return {
    orderId: order.id,
    amount,
    storedAmount: round2(amount + undeferredRefunds),
    // Only the part not yet shipped moves from Sales to Unearned Revenue.
    grossAmount: Math.max(0, round2(revenueDeferralGrossAmount(order) - shippedRevenue)),
  }
}

/**
 * The orders Group A2 may reclassify. Held as one constant because it is asked TWICE — once to
 * pick candidates, once again under their row locks — and the second ask is the one that
 * authorises the posting, so the two must not be able to drift apart (o3d-0i5y r9).
 */
export const A2_ELIGIBLE_ORDER = {
  revenueDeferredDate: { not: null },
  inventoryAllocatedDate: null,
  status: { in: ['ALLOCATED', 'PICKING', 'PACKING', 'SHIPPED', 'COMPLETED', 'DELIVERED'] },
  refundStatus: { not: 'FULL' },
} satisfies Prisma.SalesOrderWhereInput

export const A2_ORDER_SELECTION_ORDER: Prisma.SalesOrderOrderByWithRelationInput[] = [
  { revenueDeferredDate: 'asc' },
  { id: 'asc' },
]

/**
 * Row-lock every order this A2 pass is about to plan from and stamp (o3d-0i5y r9).
 *
 * Locked in ID order, and BEFORE any other lock this transaction takes, which is what keeps it
 * deadlock-free against the allocation path: every writer in this domain takes its sales-order
 * lock first (`lockSalesOrder`) and its stock/cost-layer locks after, so a transaction holding a
 * lock A2 wants can never be waiting on a lock A2 holds.
 */
async function lockSalesOrders(
  tx: Prisma.TransactionClient,
  ids: string[],
): Promise<void> {
  if (ids.length === 0) return
  await tx.$queryRaw(
    Prisma.sql`SELECT id FROM "sales_orders" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`,
  )
}

/**
 * Row-lock the allocation rows this A2 pass is about to write, and hand back the record each one
 * holds AS OF THE LOCK (o3d-0i5y r10 — Codex round 10, finding 4).
 *
 * The sales-order lock r9 introduced does not cover these rows. `updateSnapshotsForCostLayerChange`
 * — the late-landed-cost correction — rewrites `unitCostBase` on `order_allocations` directly,
 * selecting them by `costLayerSnapshot @> [{costLayerId}] FOR UPDATE` and taking NO sales-order
 * lock at all, because it is a purchasing-side sweep that does not know which orders it will touch.
 * So it is the one writer that can move a row A2 has already read.
 *
 * TAKEN HERE, NOT AT THE TOP OF THE TRANSACTION. Locking these rows before `buildLayerSnapshot`
 * would put A2 on order_allocations → cost_layers while the correction runs cost_layers →
 * order_allocations, which is a deadlock cycle between two writers that both matter. Taken at the
 * point the `UPDATE` would take the row lock anyway, the ordering is unchanged and nothing new can
 * wait on anything new.
 *
 * Ordered by id so two lockers of the same set queue rather than interleave.
 */
async function lockAllocationRecords(
  tx: Prisma.TransactionClient,
  ids: string[],
): Promise<Map<string, Prisma.JsonValue | null>> {
  if (ids.length === 0) return new Map()
  const rows = await tx.$queryRaw<Array<{ id: string; costLayerSnapshot: Prisma.JsonValue | null }>>(
    Prisma.sql`SELECT id, "costLayerSnapshot" FROM "order_allocations" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`,
  )
  return new Map(rows.map((row) => [row.id, row.costLayerSnapshot ?? null]))
}

/**
 * ACC-H11: a journal dated on or before the Xero books lock date is never queued by the batch - not as a fresh
 * journal, not as a requeue of a failed one, not as a rebuild, not as a reconciliation sweep. Said once, in the
 * activity log, with what was skipped and why. Returns true when the journal must be skipped.
 */
async function skipJournalInLockedPeriod(what: string, day: string | null | undefined, lockDate: string | null | undefined): Promise<boolean> {
  if (!lockDate || !isOnOrBeforeLock(day, lockDate)) return false
  await logActivity({
    entityType: 'SYSTEM',
    action: 'daily_batch_journal_skipped_locked_period',
    tag: 'sync',
    level: 'WARNING',
    description: lockedJournalSkipMessage(what, day as string, lockDate),
    metadata: { what, day, lockDate },
    resolveUser: false,
  }).catch(() => { /* a report that cannot be written must not change what the batch did */ })
  return true
}

export async function resetFailedDailyBatchLogs(lockDate: string | null = null): Promise<void> {
  // THE PRODUCER-SIDE HOLD AT THE RE-QUEUE. The verdict is decided FIRST, on the switch and the destination alone.
  // Not enforced for Xero (the default): the ORIGINAL statements run unchanged - a status-wide reset that takes every
  // batch row FAILED at execution time, including one that failed after any earlier read - so the switch-off
  // behaviour is byte-identical to before the hold existed.
  const enforcement = readProducerEnforcement(process.env)
  if (!enforcement.enforced || !enforcement.destinations.has(XERO_CONNECTOR)) {
    // With a lock date known, a FAILED row whose own date is on or before it is NOT requeued (Xero would only
    // reject it again): it is decided here, row by row, and warned about. With none known the original statements run.
    const lockedFailedIds: string[] = []
    if (lockDate) {
      const failedRows = await db.accountingSyncLog.findMany({
        where: { connector: XERO_CONNECTOR, type: { in: [...DAILY_BATCH_TYPES] }, status: 'FAILED' },
        select: { id: true, type: true, payload: true },
      })
      for (const row of failedRows) {
        const day = parseBatchDay((row.payload as { date?: string } | null)?.date)
        if (await skipJournalInLockedPeriod(`Failed daily batch journal ${String(row.type)} ${row.id}`, day, lockDate)) lockedFailedIds.push(row.id)
      }
    }
    await db.$transaction(async (tx) => {
      const failedLogs = await tx.accountingSyncLog.findMany({
        where: {
          connector: XERO_CONNECTOR,
          type: { in: [...DAILY_BATCH_TYPES] },
          status: 'FAILED',
          ...(lockedFailedIds.length > 0 ? { id: { notIn: lockedFailedIds } } : {}),
        },
        select: { referenceId: true },
      })

      await tx.accountingSyncLog.updateMany({
        where: {
          connector: XERO_CONNECTOR,
          type: { in: [...DAILY_BATCH_TYPES] },
          status: 'FAILED',
          ...(lockedFailedIds.length > 0 ? { id: { notIn: lockedFailedIds } } : {}),
        },
        data: {
          status: 'PENDING',
          retryCount: 0,
          errorMessage: null,
          processingStartedAt: null,
        },
      })

      await resetMirroredAccountingEventsToPending(tx, {
        connector: XERO_CONNECTOR,
        types: [...DAILY_BATCH_TYPES],
        referenceType: 'DailyBatch',
        referenceIds: failedLogs.map((log) => log.referenceId),
      })
    })
    return
  }
  // Enforced: each row is decided on its own type and payload, and ONLY the rows decided not-SHADOW are reset. The write
  // is keyed on that decided set AND on the status still being FAILED (a compare-and-swap per row), so the set that is
  // reset is exactly the set that was decided; a row that fails after the read is left FAILED for the next run, to be
  // decided then, rather than reset undecided.
  await db.$transaction(async (tx) => {
    const failed = await tx.accountingSyncLog.findMany({
      where: {
        connector: XERO_CONNECTOR,
        type: { in: [...DAILY_BATCH_TYPES] },
        status: 'FAILED',
      },
      select: { id: true, type: true, referenceId: true, payload: true, createdAt: true },
    })
    // THE WRITER-SIDE CUT-OFF AT THE RE-QUEUE: a batch row queued before the live-from instant is not made claimable again (the claim
    // would refuse it, and it would cycle between FAILED and PENDING every run). The floor is read here, at the moment of the write, and
    // is also a clause of the write itself, so the set that is reset is exactly the set that passed it.
    const cutoffFloor = xeroCutoffFloor()
    const lockedEnforcedIds = new Set<string>()
    if (lockDate) {
      for (const log of failed) {
        const day = parseBatchDay((log.payload as { date?: string } | null)?.date)
        if (await skipJournalInLockedPeriod(`Failed daily batch journal ${String(log.type)} ${log.id}`, day, lockDate)) lockedEnforcedIds.add(log.id)
      }
    }
    const failedLogs = failed.filter((log) => xeroProducerSeamVerdict({ connector: XERO_CONNECTOR, type: String(log.type), payload: log.payload }).kind !== 'shadow'
      && xeroBeforeCutoffRefusal({ createdAt: log.createdAt, type: String(log.type) }) === null
      && !lockedEnforcedIds.has(log.id))

    await tx.accountingSyncLog.updateMany({
      where: { id: { in: failedLogs.map((log) => log.id) }, status: 'FAILED', ...xeroNotBeforeCutoffWhere(cutoffFloor) },
      data: {
        status: 'PENDING',
        retryCount: 0,
        errorMessage: null,
        processingStartedAt: null,
      },
    })

    await resetMirroredAccountingEventsToPending(tx, {
      connector: XERO_CONNECTOR,
      types: [...DAILY_BATCH_TYPES],
      referenceType: 'DailyBatch',
      referenceIds: failedLogs.map((log) => log.referenceId),
    })
  })
}

type DailyBatchLogType = typeof DAILY_BATCH_TYPES[number]
type DailyBatchGroup = 'groupA1' | 'groupA2' | 'groupB'

export type XeroDailyBatchResult = {
  groupA1: number
  groupA2: number
  groupB: number
  batchLimit: number
  hasMore: Record<DailyBatchGroup, boolean>
  errors: string[]
  /** Set when another run held the batch lock and this one did nothing, by design. */
  skipped?: boolean
  reason?: string
  // cogs-audit scjz.60.4: the rounding-residue (GL_BASE_PRECISION units) swept to the
  // rounding-difference account this run, or null when nothing was swept (balanced,
  // unavailable, material gap flagged, or no rounding account configured).
  inventoryReconciliationSwept?: number | null
  // khdw: same, for the COGS subledger-vs-GL rounding sweep.
  cogsReconciliationSwept?: number | null
  // 6oyu.4 (khdw): same, for the STOCK_IN_TRANSIT subledger-vs-GL rounding sweep.
  transitReconciliationSwept?: number | null
  /** GR/IR accrual: how many reclass journals this run staged (0 while `grir_xero_posting_enabled` is off, which is the default). */
  grirReclassJournals?: number
  /** GR/IR reclass journals the producer hold recorded as shadows this run (their source rows stay unconsumed). */
  grirReclassShadowed?: number
  /** GR/IR reclass groups refused after the hold lifted because a durable shadow record names their day (movements consumed terminally, exception-inbox entry raised). */
  grirIncumbentEra?: { groups: number; orders: number; movements: number }
  /** GR/IR movements whose own event day is before the Xero cut-off: marked terminally (never posted, never re-read), with their net (credit-positive). */
  grirPreCutoff?: { count: number; net: string; orders: number }
}

export function resolveXeroDailyBatchLimit(value = process.env.XERO_DAILY_BATCH_LIMIT): number {
  if (value === undefined || value.trim() === '') return XERO_DAILY_BATCH_DEFAULT_LIMIT
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return XERO_DAILY_BATCH_DEFAULT_LIMIT
  return Math.min(Math.floor(parsed), XERO_DAILY_BATCH_MAX_LIMIT)
}

export function takeDailyBatchWindow<T>(
  rows: T[],
  limit: number,
): { rows: T[]; hasMore: boolean } {
  if (rows.length <= limit) return { rows, hasMore: false }
  return {
    rows: rows.slice(0, limit),
    hasMore: true,
  }
}

/** In the outbox or in the ledger: a log in any of these states blocks a recreate outright. */

/**
 * o3d-o97 r6 — MAY THIS BATCH BE POSTED AGAIN? AND THE ANSWER IS NEVER A STATUS.
 *
 * This probe is the ONLY thing standing between the recreate sweep and a DUPLICATE journal in a
 * real ledger, and until r6 it asked "is a log for this batch still live?", where live meant
 * `status in (PENDING, PROCESSING, SYNCED)`. Everything else — CANCELLED above all — read as "no
 * log, so the journal never posted, so post it again".
 *
 * That is the exact inference r5 spent the rest of this branch dismantling, inverted. r5 made
 * CANCELLED stop being proof that a debit DID NOT post (`allocated-inventory-debit.ts`,
 * `proveJournalPosting` in refund-service.ts): it means SOMEBODY OR SOMETHING ABANDONED THE ROW —
 * a sweep, an order cancellation, an operator — and none of them can see whether the remote call
 * had already landed, because the processors POST BEFORE they persist SYNCED and the external id.
 * The same status was still proof to THIS reader that the batch must be posted again. Two readers,
 * opposite conclusions, one fact; and this is the reader that writes to the ledger.
 *
 * WORKED. Group A2 stages 30 orders into journal J for £4,120 and J reaches Xero. J is later marked
 * CANCELLED — by the cross-connector orphan sweep during a connector switch, or by an operator
 * tidying the sync screen. The next daily run sweeps: the 30 orders still carry
 * `inventoryAllocatedDate`, J is not "live", so a SECOND £4,120 DR Allocated Inventory / CR
 * Inventory is queued and posts. Allocated Inventory now holds £8,240 for £4,120 of allocations,
 * and each order's `allocationBatchAmount` records one £-share, so the eventual refunds can only
 * ever reverse half of it. r5 made this MORE reachable, not less: it stopped the un-stage sites
 * clearing the stamp on a cancelled journal, so those 30 orders now stay in this sweep's candidate
 * set instead of leaving it.
 *
 * SO THE QUESTION IS ASKED THE SAME WAY IT IS ASKED EVERYWHERE ELSE IN o3d-o97 — only POSITIVE
 * EVIDENCE moves money — and there are exactly three answers:
 *
 *   BLOCKED, live       a row in PENDING/PROCESSING/SYNCED. Unchanged: the journal is in the outbox
 *                       or in the ledger.
 *   BLOCKED, unproved   a row that is neither live nor provably pre-call — CANCELLED, FAILED, a row
 *                       cancelled before this column existed. It may already be in the ledger, so
 *                       re-raising it is a coin flip that costs a duplicate journal when it loses.
 *                       Nothing is posted and the batch is REPORTED on the run's errors, so the
 *                       refusal is visible instead of being a silent skip. (FAILED rows are already
 *                       reset to PENDING by `resetFailedDailyBatchLogs` before this runs, so in
 *                       practice this is the cancelled set.)
 *   ALLOWED             no row at all — which, INSIDE the retention window this sweep is bounded to
 *                       (scjz.36), means the log genuinely went missing before it posted — or every
 *                       row for the batch carries `abandonedBeforeRemoteCall`, the orphan sweep's
 *                       own record that it cancelled a PENDING row and nothing was ever sent.
 *
 * o3d-nepa: and "no row at all" is only trustworthy because RETENTION NO LONGER PRODUCES IT for the
 * rows this verdict blocks on. Deleting an unresolved abandoned row by age moved it out of the
 * BLOCKED-unproved arm and into ALLOWED — silently, and with no reader failing anywhere — so the
 * refusal below became a rebuild. Retention now keeps exactly the rows `cancelledClaimIsResolved`
 * calls unproved, and compacts their payload instead; the columns this function selects all survive.
 *
 * A row bearing an `externalTransactionId` blocks whatever its status says: that id exists only
 * because the remote call returned, so it is the ledger's own receipt and outranks any later
 * abandonment written over the top of it.
 *
 * ...UNLESS A PERSON TYPED IT (o3d-jit6 r2, Codex finding 2). The sentence above is true of an id the
 * CONNECTOR recorded, and false of one the per-row settlement action wrote: there, a human looked in
 * the ledger, typed a document id, and IMS accepted it without reading the document, checking which
 * organisation it belongs to, or comparing a single line of it. The row lands SYNCED all the same, and
 * SYNCED is the first entry in LIVE_DAILY_BATCH_STATUSES — so an assertion used to reach this reader
 * as an indistinguishable "the journal is in the ledger", and blocked the recreate SILENTLY, exactly
 * as a confirmed post does. That is o3d-anu8's defect (an operator assertion promoted into system
 * evidence) arriving through the settlement action, and o3d-nf9i's `settlementBasis` column is the
 * vocabulary for it.
 *
 * The BLOCK is right and stays — a recreate on top of a journal that really is there posts it twice,
 * and this reader must never move money on anything weaker than positive evidence. What changes is
 * that it stops being SILENT: an asserted row now returns a REFUSAL, which the caller surfaces on the
 * run, every run, until somebody confirms the journal. The two outcomes an operator has to be able to
 * tell apart are "this batch is in the accounts" and "this batch is BELIEVED to be in the accounts,
 * and if the belief is wrong its value is missing from them and nothing will ever raise it again".
 *
 * A connector-written SYNCED row has `settlementBasis` null and is unaffected: absence of an assertion
 * IS the confirmation case, and nothing is back-filled.
 *
 * `refs` is either a single derived `<group>-<date>` key (the reconciliation sweeps, whose identity
 * is `<PREFIX>-<date>` by construction and never persisted) or a bucket's full set of candidate
 * referenceIds. Every candidate is ORed together, and a bucket with NO candidates at all is blocked
 * rather than recreated blind.
 */
type DailyBatchRecreateVerdict = { blocked: boolean; refusal: string | null }

const ALLOCATED_REVERSAL_WHY = 'the order was cancelled or closed without a refund and the invoice its revenue was deferred from has been deleted or voided; the unshipped units will not ship'

/** The nightly run's error when the Allocated reversal of a cancelled or closed order was refused: the cause is fixed, never a hand-post. */
function allocatedReversalRefusedError(label: string): string {
  return `Group A1 Allocated reversal: order ${label}: the Allocated Inventory reversal for its unshipped units was refused (see the allocation_reversal_* record on the order for why); the nightly run retries it every night until it is raised. Fix the cause named in that record; do NOT post the reversal by hand (the nightly run is the only path for it and would reverse it a second time)`
}

/** Codex round 17: the refusal for a daily batch whose cancelled/failed row was settled BY HAND as posted. Pure, so the operator wording is rendered by the tests. */
export function dailyBatchAssertedRefusal(type: string, describeAsserted: string): string {
  return withLedgerCheck(`Daily batch ${type} not recreated: ${describeAsserted} — that row was settled BY HAND as ` +
        '"it DID post". The document id on it is what an operator typed after looking in the accounting ' +
        'system; IMS did not verify the document, which organisation holds it or its lines.' +
        ' The batch is deliberately NOT recreated, because if the journal really is ' +
        'there a rebuild posts it twice — but nothing has confirmed that it is. Open that document in ' +
        'the accounting system and check it covers this batch. If it does not exist, this batch\'s ' +
        'value is missing from the accounts and no sweep will ever raise it again: post it there from ' +
        'the row\'s own lines and correct the id.')
}

/** Codex round 17: the refusal for a daily batch with cancelled/failed rows that do not prove the journal never reached the ledger. Pure, so the tests render it. */
export function dailyBatchUnprovedRefusal(type: string, describe: string): string {
  return withLedgerCheck(
    `Daily batch ${type} not recreated: ${describe} — ` +
      'a cancelled or failed row does not establish that its journal never reached the ledger ' +
      '(the processor posts before it persists SYNCED), so re-raising it could post the same ' +
      'journal twice. Check the accounting system for a journal covering this batch first: if one is there, settle the row with its id; ' +
      'only if none is there, re-post it deliberately. Or leave it: the orders/shipments keep their stamps ' +
      'and the standing accounting invariants keep reporting them.',
  )
}

export async function dailyBatchRecreateVerdict(
  type: DailyBatchLogType,
  refs: string | DailyBatchLiveRefs,
): Promise<DailyBatchRecreateVerdict> {
  const { exact, derived } = typeof refs === 'string' ? { exact: [], derived: [refs] } : refs
  const alternatives: Prisma.AccountingSyncLogWhereInput[] = []
  // The exact persisted referenceId of the batch this row was staged into — the only
  // candidate that survives a run crossing UTC midnight (o3d-0qoo).
  for (const referenceId of exact) alternatives.push({ referenceId })
  // The live daily-batch posting stamps a digest-suffixed referenceId
  // (buildDailyBatchReferenceId -> `<group>-<date>-<8 hex>`), so an exact match on
  // the bare `<group>-<date>` never finds it and recreate would post a duplicate
  // batch (double-post). Match the bare key OR any digest-suffixed variant for the
  // same group+date (scjz.37). Kept ALONGSIDE the persisted refs, never replaced by
  // them: this probe must never see fewer logs than it did before the column.
  for (const bareReferenceId of derived) {
    alternatives.push(
      { referenceId: bareReferenceId },
      { referenceId: { startsWith: `${bareReferenceId}-` } },
    )
  }
  if (alternatives.length === 0) return { blocked: true, refusal: null }
  // NO STATUS PREDICATE. The rows are read and judged here, because "which rows exist" and "what
  // they prove" are two different questions and the old query answered the second one in the WHERE
  // clause, where a cancelled row simply vanished.
  const rows = await db.accountingSyncLog.findMany({
    where: {
      connector: XERO_CONNECTOR,
      type,
      OR: alternatives,
    },
    select: {
      id: true,
      referenceId: true,
      status: true,
      externalTransactionId: true,
      abandonedBeforeRemoteCall: true,
      // o3d-jit6 r2 #2: REQUIRED, not decorative. Dropping it would make every row arrive with
      // `settlementBasis` undefined, which `settlementBasisOf` reads as CONNECTOR_CONFIRMED — so a
      // forgotten column here silently restores the laundering rather than failing.
      settlementBasis: true,
    },
  })
  // NO SYNC ROW (OR NONE THAT STANDS) IS NOT "NEVER SHADOWED". A shadow's sync row expires with the sync-log retention window while its durable
  // record (outbound_shadow_writes, subject DailyBatch) persists, and the incumbent writer owns the batch the shadow stands for. Once the hold has
  // lifted, rebuilding it here would post the incumbent's journal a second time, so every "not blocked" answer below asks the durable record first and
  // a batch it names blocks. The shadow ROW itself blocks quietly (below); this arm raises the exception-inbox entry because no row survives to show
  // the operator.
  const notBlockedUnlessDurablyShadowed = async (judgement: 'no-row' | 'rows-exist'): Promise<DailyBatchRecreateVerdict> => {
    // A structural test double with no raw query is skipped only under a test run (IMS_TEST_STRUCTURAL_DOUBLES, set by tests/no-outbound-network.cjs);
    // production never skips: "could not ask" is never "none recorded".
    if (typeof (db as { $queryRaw?: unknown }).$queryRaw !== 'function' && process.env.IMS_TEST_STRUCTURAL_DOUBLES === '1') return { blocked: false, refusal: null }
    // The batch's OWN reference, exactly. Only a batch with NO sync row at all (and no persisted reference: a derived key) is matched by the day's family
    // as well, because its digest is unknown; a batch whose rows exist is never blocked by another batch of its day (that one may be IMS-era work).
    const eraScope = dailyBatchIncumbentEraScope()
    if (!eraScope.applies) return { blocked: false, refusal: null } // the hold is not enforced: the legacy behaviour, untouched
    const durable = await findDailyBatchShadowRecords(db as unknown as ShadowEvidenceClient, {
      exactIds: [...exact, ...derived],
      idPrefixes: judgement === 'no-row' ? derived.map((reference) => `${reference}-`) : [],
    }, { before: eraScope.before })
    if (durable.length === 0) return { blocked: false, refusal: null }
    // ONE entry, for the batch being judged, naming every matching record.
    const judged = exact[0] ?? derived[0]
    if (judged) await recordDailyBatchIncumbentEraRefusal(db as unknown as PostingRefusalClient, { type, referenceId: judged }, durable)
    return { blocked: true, refusal: null }
  }
  if (rows.length === 0) return notBlockedUnlessDurablyShadowed('no-row')
  const live = rows.filter((row) => LIVE_DAILY_BATCH_STATUSES.includes(row.status as typeof LIVE_DAILY_BATCH_STATUSES[number]))
  if (live.length > 0) {
    const asserted = live.filter((row) => isOperatorAssertedSettlement(row.settlementBasis))
    // Worst-first: one asserted row among the live ones is enough to make the whole block rest on an
    // assertion, because the batch is one journal and it is that row that claims to be it.
    if (asserted.length === 0) return { blocked: true, refusal: null }
    const describeAsserted = asserted
      .map((row) => `${row.referenceId} (${row.id}, ${row.status}${row.externalTransactionId ? `, external id ${row.externalTransactionId}` : ''})`)
      .join(', ')
    return {
      blocked: true,
      refusal:
        dailyBatchAssertedRefusal(type, describeAsserted),
    }
  }
  // Read from the SHARED rule, not restated (o3d-nepa). Retention's delete predicate asks the same
  // question of the same columns — "is this cancelled row's abandonment resolved?" — and it is
  // this reader's `rows.length === 0` arm that a wrong answer there turns into a duplicate journal.
  // Two spellings of one rule is how that hole reopens silently.
  //
  // The rule's OPERATOR-ASSERTION arm is unreachable through the SETTLEMENT action, which refuses DAILY_BATCH_* at every status. The ONE other
  // writer of that basis on a batch row is the pre-cut-off operator exit (pre-cutoff-row-exit.ts), which closes a batch row it proved never
  // left IMS; that row is handled below like a shadow. The column is selected anyway, because handing a shared rule a row with the field
  // missing is how a silent `undefined` becomes a verdict.
  const unprovedOrShadow = rows.filter((row) => !cancelledClaimIsResolved(row))
  if (unprovedOrShadow.length === 0) return notBlockedUnlessDurablyShadowed('rows-exist')
  // A SHADOW is the producer-side hold's record of this very batch: IMS did not send it and a rebuild must not happen over it (it blocks),
  // but it is not "a cancelled or failed row that might have posted by mistake", and there is nothing for an operator to settle or re-post: the
  // refusal's remedy would have them duplicate the owner's journal. It blocks quietly; any OTHER unproved row still gets the refusal.
  // A batch row an operator closed through the pre-cut-off exit is the same: the incumbent system owns that period, so it blocks quietly and the
  // refusal's "re-post it deliberately" remedy is never offered for it.
  const unproved = unprovedOrShadow.filter((row) => !isShadowedObligation(row) && !isOperatorClosedPreCutoffRow(row))
  if (unproved.length === 0) return { blocked: true, refusal: null }
  const describe = unproved
    .map((row) => `${row.referenceId} (${row.id}, ${row.status}${row.externalTransactionId ? `, external id ${row.externalTransactionId}` : ''})`)
    .join(', ')
  return {
    blocked: true,
    refusal:
      dailyBatchUnprovedRefusal(type, describe),
  }
}


/**
 * Rebuild daily-batch logs that went missing before they posted.
 *
 * o3d-0qoo: rows are bucketed by the referenceId the daily sync PERSISTED on them, not by
 * a key re-derived from their stage stamp. A run crossing UTC midnight stamps the row on
 * the day AFTER its batch's own date, so the derived key names a batch that never existed
 * — the sweep found no live log for it and re-posted a journal that was already in the
 * ledger. The persisted reference is the batch's real identity, so it is what the sweep
 * probes for, recreates under, and dates the journal from. Rows staged before that column
 * existed have no persisted ref and keep the old derived-key behaviour exactly.
 *
 * o3d-o97 r6: returns the batches it REFUSED to rebuild — a cancelled log is not evidence that its
 * journal never posted, so the sweep leaves it alone and the caller surfaces it on the run instead
 * of skipping silently. See `dailyBatchRecreateVerdict`.
 */
export async function recreateMissingDailyBatchLogs(
  settings: Awaited<ReturnType<typeof getXeroSettings>>,
  baseCurrency: string,
  // o3d-sidy: where a negative-basis refusal is also recorded, so the run can report it by name.
  negativeBasisRefusals?: NegativeCostBasisRefusal[],
  // ACC-H11: nothing dated on or before the Xero books lock date is rebuilt (see skipJournalInLockedPeriod).
  lockDate: string | null = null,
): Promise<string[]> {
  const refusals: string[] = []
  // A rebuild whose reference an operator marked handled by hand, or holds a claim on, is not this sweep's to post: it is reported (into the run's errors)
  // and the sweep carries on with the other batches. Never a throw out of the nightly run.
  // The suppression is caught INSIDE the transaction, so what the primitive wrote before answering (a hand-post claim's postponement record) commits instead of
  // rolling back, exactly as the GR/IR stage does. And it is reported ONCE per key and basis: the run-error line (and, for a handled key, the rebuild itself)
  // is skipped once a marker activity for that key exists, so a handled batch no longer reappears every night until it leaves the retention window.
  const rebuildOrReport = async (type: string, referenceId: string, date: string, rebuild: (tx: Prisma.TransactionClient) => Promise<unknown>): Promise<void> => {
    const markerFor = (basis: string) => db.activityLog.findFirst({
      where: { action: `daily_batch_recreate_suppressed_${basis}`, entityType: 'SYSTEM', entityId: referenceId },
      select: { id: true },
    })
    const key = accountingPostingKeyForRow({ type, referenceType: 'DailyBatch', referenceId, payload: { date } } as never)
    // A handled key counts as posted and nothing can change that by rebuilding: once reported, it is left alone.
    const known = await readPostingSuppression(db as unknown as PostingSuppressionClient, key)
    if (known.suppressed && known.basis === 'handled_by_hand' && await markerFor('handled_by_hand')) return
    let suppressed: DailyBatchSuppressedError | null = null
    await db.$transaction(async (tx) => {
      try {
        await rebuild(tx)
      } catch (error) {
        if (!(error instanceof DailyBatchSuppressedError)) throw error
        suppressed = error
      }
    })
    const caught = suppressed as DailyBatchSuppressedError | null
    if (!caught) return
    if (await markerFor(caught.suppressed)) return
    await logActivity({
      entityType: 'SYSTEM', entityId: referenceId, action: `daily_batch_recreate_suppressed_${caught.suppressed}`, tag: 'sync', level: 'INFO',
      description: `Daily batch ${referenceId} was not rebuilt (${caught.suppressed === 'handled_by_hand' ? 'marked handled by hand' : 'hand-post claim held'}). Reported once; later runs stay quiet about it.`,
      metadata: { type, referenceId, basis: caught.suppressed }, resolveUser: false,
    }).catch(() => { /* a report that cannot be written must not change what the sweep did */ })
    refusals.push(caught.suppressed === 'handled_by_hand'
      ? `Daily batch ${referenceId} was not rebuilt: its posting key is marked handled by hand, so it counts as posted. Nothing was queued.`
      : `Daily batch ${referenceId} was not rebuilt: an operator holds a hand-post claim on its posting key. It is offered again once the claim ends.`)
  }
  // scjz.36: only recreate within the sync-log retention window — beyond it, SYNCED
  // daily-batch logs are pruned by data-retention, so a "missing" log can't be told
  // apart from one that already posted, and rebuilding would double-post the journal.
  // o3d-i0o6 r7: the cutoff as well as the filter. The filter bounds which ORDERS are read;
  // the cutoff bounds which of the batches their pass histories name may be rebuilt.
  // THE WRITER-SIDE CUT-OFF: a batch dated before Xero's live-from instant is not this sweep's to rebuild (see clampRecreateWindowToCutoff).
  const { cutoff: retentionCutoff, dateFilter: journaledDateFilter } = clampRecreateWindowToCutoff(await recreateRetentionWindow(), xeroCutoffFloor())
  const orphanA1Orders = await db.salesOrder.findMany({
    where: { revenueDeferredDate: journaledDateFilter },
    select: {
      id: true,
      revenueDeferredDate: true,
      revenueDeferredBatchRef: true,
      unearnedRevenueAmount: true,
      // ACC-H13: the paid-day journal carries the GROSS deferral; pre-batch refunds are separate adjustment
      // journals. The stored amount is net, so the refunds that were netted are added back here.
      refunds: { where: { deletedAt: null }, select: { id: true, totalBase: true, totalsBasis: true, refundedAt: true, deferralAdjustmentRef: true, lines: { select: { totalBase: true, lineKind: true, salesOrderLine: { select: { giftCard: true } } } } } },
      // ACC-H12: the revenue shipments recognised before the deferral, which the paid-day journal leaves out. Such an
      // order is rebuilt from its gross figure (see below), so the inputs of that figure ride along.
      shipments: { where: { cogsRelievedFromInventoryAt: { not: null } }, select: { revenueRecognizedAmount: true } },
      subtotalBase: true,
      shippingBase: true,
      discountAmount: true,
      pricesIncludeVat: true,
      taxRatePercent: true,
      fxRateToBase: true,
      shoppingLinks: { select: { connector: true, handLinked: true } },
      lines: { select: { totalBase: true, giftCard: true, taxRate: { select: { rate: true } } } },
    },
  })
  const orphanA2Orders = await db.salesOrder.findMany({
    where: {
      inventoryAllocatedDate: journaledDateFilter,
      // o3d-o97 r3: never rebuild an A2 journal for a fully-refunded order whose debit nothing will relieve. Group A2's own
      // window excludes `refundStatus: FULL` permanently, and a refund that CANNOT account for the A2 debit deliberately
      // keeps the order's A2 stamp so the standing invariants stay able to report it (see refund-service.ts): those are
      // the orders with `allocationBasisUnresolved` on a live refund, and a fresh debit on one of them would be
      // permanently unrelievable. (o3d-o97 r6 closed the other half of that: a CANCELLED log no longer reads as "no
      // journal" and no longer licenses a rebuild on its own.)
      // The other fully refunded orders that still carry the stamp are the ones kept for Group B: goods left, the full
      // refund gave back only what never shipped, and Group B relieves the rest (before or after this sweep). Their A2
      // journal is owed like any other.
      OR: [
        { refundStatus: { not: 'FULL' } },
        {
          refunds: { none: { deletedAt: null, allocationBasisUnresolved: { not: null } } },
          shipments: { some: { status: 'SHIPPED', cogsRelievedFromInventoryAt: null } },
        },
      ],
    },
    select: {
      id: true,
      orderNumber: true,
      inventoryAllocatedDate: true,
      inventoryAllocatedBatchRef: true,
      allocationBatchAmount: true,
      // o3d-i0o6 r4: the pass history is what divides a CUMULATIVE debit between the batches that
      // carried it. Without it this sweep can only read the running total, and a batch rebuilt from
      // the running total re-posts every earlier batch's pounds (see allocationDebitShareOfBatch).
      allocationBatchPasses: true,
    },
  })
  const orphanBShipments = await db.shipment.findMany({
    where: { shipmentJournalDate: journaledDateFilter },
    select: { id: true, shipmentJournalDate: true, shipmentJournalBatchRef: true, revenueRecognizedAmount: true, cogsBatchAmount: true, cogsRelievedFromInventoryAt: true, cogsRelievedFromInventoryAmount: true, lateCostShares: true, lateCostPostedTransitAmount: true, lateCostPostedInventoryRestoreAmount: true },
  })

  // Warranty replacement share of each lost shipment journal's cost (from the stored cost snapshots), so a rebuilt journal debits the warranty account as the original did.
  const orphanWarrantyByShipment = new Map<string, number>()
  if (orphanBShipments.length > 0) {
    const orphanIds = new Set(orphanBShipments.map((s) => s.id))
    const warrantyShipments = await db.shipment.findMany({
      where: { id: { in: [...orphanIds] }, lines: { some: { line: { warrantyReplacement: true } } } },
      select: { id: true, cogsBatchAmount: true, cogsRelievedFromInventoryAmount: true, cogsRelievedFromInventoryAt: true, lines: { select: { qty: true, costLayerSnapshot: true, line: { select: { warrantyReplacement: true } } } } },
    })
    for (const ws of warrantyShipments) {
      if (!orphanIds.has(ws.id) || !Array.isArray(ws.lines)) continue
      const total = ws.cogsRelievedFromInventoryAt && ws.cogsRelievedFromInventoryAmount != null ? Number(ws.cogsRelievedFromInventoryAmount) : Number(ws.cogsBatchAmount ?? 0)
      orphanWarrantyByShipment.set(ws.id, warrantyCostOfShipment(total, ws.lines.map((l) => ({ warranty: l.line?.warrantyReplacement === true, cost: roundQuantity(sumCostLayerSnapshot(parseCostLayerSnapshot(l.costLayerSnapshot)), 6).toNumber(), qty: Number(l.qty) }))))
    }
  }

  const adjustmentBatches = new Map<string, DailyBatchRecreateBucket<{ refundCount: number; total: number }>>()
  // ACC-H13: the pre-batch refund adjustment journals, each identified by the ref stamped on its refunds and read
  // from the same orders (same retention window and cut-off) as the paid-day batches, so a lost adjustment is
  // rebuilt exactly once.
  for (const order of orphanA1Orders) {
    // ACC-H12: with revenue shipped before payment only the deferred part of a refund was adjusted against Unearned.
    const shippedBeforeDeferral = (order.shipments ?? []).reduce((sum, shipment) => sum + Number(shipment.revenueRecognizedAmount ?? 0), 0)
    const deferredPartByRefundId = shippedBeforeDeferral > 0
      ? new Map(preBatchRefundDeferredParts(goodsRefundsOf(order), revenueDeferralGrossAmount(order), shippedBeforeDeferral).map((part) => [part.refundId, part.deferredPart]))
      : null
    for (const refund of order.refunds ?? []) {
      if (!refund.deferralAdjustmentRef) continue
      const summary = foldDailyBatchRow(
        adjustmentBatches,
        'A1',
        { stagedAt: order.revenueDeferredDate, persistedRef: refund.deferralAdjustmentRef },
        () => ({ refundCount: 0, total: 0 }),
      )
      if (!summary) continue
      summary.refundCount += 1
      summary.total += deferredPartByRefundId ? (deferredPartByRefundId.get(refund.id) ?? 0) : Number(refund.totalBase ?? 0)
    }
  }
  // A refund request withdrawn after the adjustment took it out has a counter entry of its own, so a lost adjustment is rebuilt WITH it.
  const withdrawnDeletions = orphanA1Orders.length === 0 ? [] : await db.salesOrderRefundDeletion.findMany({
    where: { orderId: { in: orphanA1Orders.map((order) => order.id) }, reversal: { path: ['netted'], not: Prisma.AnyNull } },
    select: { orderId: true, reversal: true },
  })
  const deferralDayOf = new Map(orphanA1Orders.map((order) => [order.id, order.revenueDeferredDate]))
  for (const deletion of withdrawnDeletions) {
    const netted = (deletion.reversal as { netted?: { ref: string; amount: number } } | null)?.netted
    if (!netted) continue
    const summary = foldDailyBatchRow(
      adjustmentBatches,
      'A1',
      { stagedAt: deferralDayOf.get(deletion.orderId) ?? null, persistedRef: netted.ref },
      () => ({ refundCount: 0, total: 0 }),
    )
    if (!summary) continue
    summary.refundCount += 1
    summary.total += netted.amount
  }

  const a1Batches = new Map<string, DailyBatchRecreateBucket<{ orderCount: number; total: number }>>()
  for (const order of orphanA1Orders) {
    const summary = foldDailyBatchRow(
      a1Batches,
      'A1',
      { stagedAt: order.revenueDeferredDate, persistedRef: order.revenueDeferredBatchRef },
      () => ({ orderCount: 0, total: 0 }),
    )
    if (!summary) continue
    summary.orderCount += 1
    const nettedBack = preBatchRefundsNettedIntoStoredDeferral(order)
    const shippedBeforeDeferral = (order.shipments ?? []).reduce((sum, shipment) => sum + Number(shipment.revenueRecognizedAmount ?? 0), 0)
    // ACC-H12: the paid-day journal of an order with revenue shipped before payment is its gross deferral less that
    // revenue, whatever refunds were netted or not (the stored figure then also carries refunds of shipped goods).
    summary.total += shippedBeforeDeferral > 0
      ? Math.max(0, revenueDeferralGrossAmount(order) - shippedBeforeDeferral)
      : Number(order.unearnedRevenueAmount ?? 0) + nettedBack
  }

  // o3d-i0o6 r5 (Codex round 4, HIGH 1) — THE LEDGER THIS SWEEP WOULD POST INTO, NAMED ONCE.
  // The live-log probe below already filters by `connector`, so a batch that posted on another
  // connector is invisible to this sweep and reads as missing; without the same filter on the
  // EVIDENCE, the rebuild would carry another ledger's pounds into Xero accounts.
  const a2Ledger: AllocationDebitBatchLedger = {
    connector: XERO_CONNECTOR,
    accountCode: settings.xero_allocated_inventory_account,
  }
  const a2Batches = new Map<string, DailyBatchRecreateBucket<A2RecreateSummary>>()
  for (const order of orphanA2Orders) {
    // o3d-i0o6 r7 (Codex round 6, HIGH 2) — ONE BUCKET PER BATCH THIS ORDER PUT POUNDS INTO, read
    // from the PASS HISTORY. Bucketing on `inventoryAllocatedBatchRef` alone made the latest pass
    // stand for the whole debit again: an earlier batch whose journal went missing existed in no
    // bucket, so no sweep rebuilt it and no sweep reported it either.
    for (const target of allocationDebitRecreateTargets(order, { retentionCutoff })) {
      const summary = foldDailyBatchRow(
        a2Batches,
        'A2',
        { stagedAt: target.stagedAt, persistedRef: target.batchRef },
        newA2RecreateSummary,
      )
      if (!summary) continue
      // o3d-i0o6 r4 (Codex round 3, HIGH 1) — THIS BATCH'S SHARE, NEVER THE RUNNING TOTAL, and
      // (r5) never another ledger's share of it either. One shared fold, so no two sweeps
      // can answer the same question two ways.
      foldA2RecreateOrder(summary, order, a2Ledger, target.batchRef)
    }
  }

  const bBatches = new Map<string, DailyBatchRecreateBucket<{ shipmentCount: number; revenue: number; cogs: number; warrantyCogs: number; inventoryCogs: number; reliefCogs: number; transit: number; inventoryRestore: number; shipments: Array<{ id: string; cogs: number; warrantyCogs: number; transit: number; parts: Array<{ purchaseOrderId: string; amount: number }> }> }>>()
  for (const shipment of orphanBShipments) {
    const summary = foldDailyBatchRow(
      bBatches,
      'B',
      { stagedAt: shipment.shipmentJournalDate, persistedRef: shipment.shipmentJournalBatchRef },
      () => ({ shipmentCount: 0, revenue: 0, cogs: 0, warrantyCogs: 0, inventoryCogs: 0, reliefCogs: 0, transit: 0, inventoryRestore: 0, shipments: [] }),
    )
    if (!summary) continue
    // ACC-H12: a shipment costed straight out of Inventory is rebuilt at the amount that journal ORIGINALLY posted, which
    // is recorded once and never revalued. `cogsBatchAmount` is rewritten in place by landed-cost revaluation, which
    // posts its own correction separately, so using it here would count that correction twice.
    const costedOnShipment = Boolean(shipment.cogsRelievedFromInventoryAt && shipment.cogsRelievedFromInventoryAmount != null)
    const recordedCogs = costedOnShipment
      ? Number(shipment.cogsRelievedFromInventoryAmount)
      : Number(shipment.cogsBatchAmount ?? 0)
    // A late landed cost on the shipment while it was un-journaled: rebuilt from what that journal RECORDED it posted
    // (the posted columns, written by Group B in the same statement as the journal stamp), never from today's mapping
    // or from the share recorded at revaluation time. A costed-on-shipment shipment records only the Inventory relief,
    // so its total COGS is that plus the Transit share.
    const postedTransit = shipment.lateCostPostedTransitAmount != null ? Number(shipment.lateCostPostedTransitAmount) : 0
    const postedRestore = shipment.lateCostPostedInventoryRestoreAmount != null ? Number(shipment.lateCostPostedInventoryRestoreAmount) : 0
    const shipmentCogs = costedOnShipment && postedTransit !== 0 ? round2(recordedCogs + postedTransit) : recordedCogs
    const split = {
      relief: costedOnShipment ? toDecimal(recordedCogs) : toDecimal(round2(shipmentCogs - postedTransit + postedRestore)),
      transit: toDecimal(postedTransit),
      inventoryRestore: toDecimal(postedRestore),
    }
    summary.reliefCogs += split.relief.toNumber()
    summary.transit += split.transit.toNumber()
    summary.inventoryRestore += split.inventoryRestore.toNumber()
    summary.shipmentCount += 1
    // ACC-H12: a shipment costed straight out of Inventory recorded its revenue share but posted no revenue leg
    // (the invoice booked it), and its COGS credit went to Inventory rather than Allocated Inventory.
    if (costedOnShipment) summary.inventoryCogs += split.relief.toNumber()
    else summary.revenue += Number(shipment.revenueRecognizedAmount ?? 0)
    summary.cogs += shipmentCogs
    const shipmentWarranty = Math.min(orphanWarrantyByShipment.get(shipment.id) ?? 0, shipmentCogs)
    summary.warrantyCogs += shipmentWarranty
    // bcz9.3: carry the per-shipment list so the recreate path can write the same
    // per-shipment DISPATCH ledger rows the live dispatch path writes.
    summary.shipments.push({
      id: shipment.id,
      cogs: shipmentCogs,
      warrantyCogs: shipmentWarranty,
      transit: split.transit.toNumber(),
      parts: postedTransit === 0 ? [] : transitSharesByPurchaseOrder(parseLateCostShares(shipment.lateCostShares), toDecimal(postedTransit)).map((part) => ({ purchaseOrderId: part.purchaseOrderId, amount: part.amount.toNumber() })),
    })
  }

  for (const { referenceId, date, summary, ...batch } of a1Batches.values()) {
    if (summary.total <= 0) continue
    if (await skipJournalInLockedPeriod(`Missing revenue deferral batch ${referenceId}`, date, lockDate)) continue
    const verdict = await dailyBatchRecreateVerdict('DAILY_BATCH_REVENUE_DEFERRAL', dailyBatchLiveRefs(batch))
    if (verdict.blocked) {
      if (verdict.refusal) refusals.push(verdict.refusal)
      continue
    }
    await rebuildOrReport('DAILY_BATCH_REVENUE_DEFERRAL', referenceId, date, async (tx) => {
      await createPendingSyncLog(tx, {
        type: 'DAILY_BATCH_REVENUE_DEFERRAL',
        referenceId,
        currency: baseCurrency,
        payload: {
          date,
          reference: `Revenue Deferral ${date}`,
          narration: `Recreated revenue deferral batch: ${summary.orderCount} order(s), £${round2(summary.total).toFixed(2)}`,
          lines: [
            { accountCode: settings.xero_sales_account, description: `Daily revenue deferral — ${summary.orderCount} order(s)`, debit: round2(summary.total) },
            { accountCode: settings.xero_unearned_revenue_account, description: `Daily revenue deferral — ${summary.orderCount} order(s)`, credit: round2(summary.total) },
          ],
          _postingMode: 'submitted',
          _recreatedFromStage: true,
        },
      })
    })
  }

  for (const { referenceId, date, summary, ...batch } of adjustmentBatches.values()) {
    if (round2(summary.total) <= 0) continue
    if (await skipJournalInLockedPeriod(`Missing refund deferral adjustment batch ${referenceId}`, date, lockDate)) continue
    const verdict = await dailyBatchRecreateVerdict('DAILY_BATCH_REVENUE_DEFERRAL', dailyBatchLiveRefs(batch))
    if (verdict.blocked) {
      if (verdict.refusal) refusals.push(verdict.refusal)
      continue
    }
    await rebuildOrReport('DAILY_BATCH_REVENUE_DEFERRAL', referenceId, date, async (tx) => {
      await createPendingSyncLog(tx, {
        type: 'DAILY_BATCH_REVENUE_DEFERRAL',
        referenceId,
        currency: baseCurrency,
        payload: {
          date,
          reference: `Revenue Deferral refund adjustment ${date}`,
          narration: `Recreated revenue deferral adjustment: ${summary.refundCount} refund(s), £${round2(summary.total).toFixed(2)}`,
          lines: [
            { accountCode: settings.xero_unearned_revenue_account, description: `Pre-batch refund adjustment — ${summary.refundCount} refund(s)`, debit: round2(summary.total) },
            { accountCode: settings.xero_sales_account, description: `Pre-batch refund adjustment — ${summary.refundCount} refund(s)`, credit: round2(summary.total) },
          ],
          _postingMode: 'submitted',
          _recreatedFromStage: true,
        },
      })
    })
  }

  // o3d-i0o6 r6 (Codex round 5, HIGH 1) — WHO, IF ANYONE, IS COMING FOR THE OTHER LEDGER'S POUNDS.
  //
  // r5 stopped this sweep rebuilding another connector's share of a shared batch reference, which
  // was right, and then reported the share it had declined as a positive £0.00, which was not: the
  // cron runs ONE sweep, so after a switch the other connector's sweep never runs and its missing
  // journal has no reader left. Two reads settle it, and only for batches that actually have a
  // foreign pass, so the ordinary run makes no extra query:
  //
  //   * is that pass's own journal still a live row? (BY ID, with no connector filter — the question
  //     is about the OTHER ledger's row, and this sweep's own probes deliberately exclude it.)
  //   * is that ledger's sweep the one the cron runs? — from the schedule the cron route itself reads.
  const foreignPasses = [...a2Batches.values()].flatMap((bucket) => bucket.summary.foreign)
  // o3d-i0o6 r7 (Codex round 6, MEDIUM) — EVERY STATUS, NOT JUST THE LIVE THREE. The probe used to
  // filter `status in (PENDING, PROCESSING, SYNCED)`, so a FAILED or CANCELLED row came back exactly
  // like a deleted one and the report told an operator the journal was not on record and to post it
  // by hand. Neither status establishes that nothing reached the remote ledger, so that advice can
  // duplicate a posting. The status is carried instead, and the report distinguishes the two.
  const foreignJournalRowById = new Map<string, LedgerStandingRow>()
  let scheduledSweepConnector: string | null = null
  if (foreignPasses.length > 0) {
    scheduledSweepConnector = (await resolveScheduledDailyBatchSweep()).connector
    const foreignJournalIds = [...new Set(foreignPasses.map((pass) => pass.syncLogId).filter((id): id is string => !!id))]
    if (foreignJournalIds.length > 0) {
      const rows = await db.accountingSyncLog.findMany({
        where: { id: { in: foreignJournalIds } },
        // o3d-1e7sl (G15): the standing columns, because an operator-typed SYNCED journal is `asserted`, not
        // `live` - it still counts as existing (D2) but is reported.
        select: { id: true, ...LEDGER_STANDING_SELECT },
      })
      for (const row of rows) foreignJournalRowById.set(row.id, row)
    }
  }
  const foreignJournalState = (syncLogId: string | null): ForeignJournalState => {
    // A pass that named no journal raised none: unambiguously nothing in the other ledger.
    if (syncLogId == null) return 'absent'
    return foreignJournalStateOf(foreignJournalRowById.get(syncLogId))
  }

  for (const { referenceId, date, summary, ...batch } of a2Batches.values()) {
    // o3d-i0o6 r6: reported BEFORE every skip below, because none of them is about these pounds. A
    // batch whose own log is live, or whose own share rounds to zero, can still carry a foreign pass
    // nobody will ever raise — and those are exactly the runs that would otherwise `continue` past it.
    refusals.push(...allocationDebitForeignLedgerReports({
      referenceId,
      foreign: summary.foreign,
      journalState: foreignJournalState,
      scheduledSweepConnector,
    }))
    // ROUNDED, like the live writer's own `totalAllocatedValueNumber > 0` guard: a batch whose total
    // rounds to £0.00 raised no journal when it ran and must raise none now (o3d-i0o6 r4). The
    // unattributed arm is still reached at zero, because a batch nothing can value is not a batch
    // known to be worth nothing.
    if (round2(summary.total) <= 0 && summary.unattributed.length === 0) continue
    if (await skipJournalInLockedPeriod(`Missing inventory allocation batch ${referenceId}`, date, lockDate)) continue
    const verdict = await dailyBatchRecreateVerdict('DAILY_BATCH_INVENTORY_ALLOC', dailyBatchLiveRefs(batch))
    if (verdict.blocked) {
      if (verdict.refusal) refusals.push(verdict.refusal)
      continue
    }
    // The batch's log really is missing AND at least one of its orders cannot say what it put into
    // it. Reported, not skipped: this is the outcome a human has to resolve.
    if (summary.unattributed.length > 0) {
      refusals.push(allocationDebitRecreateRefusal(referenceId, summary.unattributed))
      continue
    }
    if (round2(summary.total) <= 0) continue
    await rebuildOrReport('DAILY_BATCH_INVENTORY_ALLOC', referenceId, date, async (tx) => {
      const recreatedLogId = await createPendingSyncLog(tx, {
        type: 'DAILY_BATCH_INVENTORY_ALLOC',
        referenceId,
        currency: baseCurrency,
        payload: {
          date,
          reference: `Inventory Allocation ${date}`,
          narration: `Recreated inventory allocation batch: ${summary.orderCount} order(s), £${round2(summary.total).toFixed(2)}`,
          lines: [
            { accountCode: settings.xero_allocated_inventory_account, description: `Daily inventory allocation — ${summary.orderCount} order(s)`, debit: round2(summary.total) },
            { accountCode: settings.xero_inventory_account, description: `Daily inventory allocation — ${summary.orderCount} order(s)`, credit: round2(summary.total) },
          ],
          _postingMode: 'submitted',
          _recreatedFromStage: true,
        },
      })
      // o3d-i0o6 r5 (Codex round 4, HIGH 2) — AND THE EVIDENCE MOVES WITH THE JOURNAL. The passes
      // that put these pounds into this batch name the log that went missing; left alone, every
      // later refund and orphan reversal resolves that dead id, refuses, and the recreated debit
      // can never be credited back out. Re-pointed in the SAME transaction as the create, so a row
      // can never name a journal this sweep replaced but did not record.
      for (const order of summary.orders) {
        const repointed = repointAllocationDebitPassesToRecreatedJournal({
          existingPasses: order.allocationBatchPasses,
          batchRef: order.batchRef,
          ledger: a2Ledger,
          syncLogId: recreatedLogId,
        })
        if (!repointed) continue
        await tx.salesOrder.update({
          where: { id: order.id },
          // Every column spelled out, not spread from the helper's return: o3d-psrx's write census
          // resolves this literal to check no writer sets `paidAt` without its provenance, and a
          // `data` it cannot read is a hole in that census rather than a pass.
          data: {
            allocationBatchPasses: repointed.allocationBatchPasses,
            ...(repointed.latestPass ? {
              allocationBatchSyncLogId: repointed.latestPass.syncLogId,
              allocationBatchConnector: repointed.latestPass.connector,
              allocationBatchAccountCode: repointed.latestPass.accountCode,
            } : {}),
          },
        })
      }
    })
  }

  for (const { referenceId, date, summary, ...batch } of bBatches.values()) {
    // o3d-sidy (review M2): the rebuild values each shipment at its LIVE cogsBatchAmount, which a
    // landed-cost revaluation rewrites — so a revalued negative would be rebuilt revenue-only under
    // the `> 0` gate below and written to the subledger as a negative dispatch.
    //
    // o3d-sidy r2 (HIGH): and ONLY for a batch that is actually lost. The revaluation rewrites
    // cogsBatchAmount on journaled shipments whose journal is perfectly live (the o3d-c08y path), so
    // judging the sign before the verdict refused LIVE batches every run and told the operator a
    // posted journal was lost and would be rebuilt — the invitation to re-post it that o3d-o97 r6
    // removed. So: the empty-batch skip spares a batch holding a negative (its only content may be
    // that negative), the verdict decides whether there is anything to rebuild at all, and only then
    // is a negative refused.
    //
    // PER SHIPMENT TOTAL, not per entry: the sweep reads cogsBatchAmount, not the snapshots, so a
    // shipment whose entries net positive is rebuilt at its netted total. Only a negative TOTAL is
    // refused here; the per-entry refusal is Group B's, before the journal was ever written.
    const negativeShipments = summary.shipments.filter((shipment) => shipment.cogs < 0)
    if (summary.revenue <= 0 && summary.cogs <= 0 && round2(summary.reliefCogs) <= 0 && round2(summary.inventoryRestore) === 0 && negativeShipments.length === 0) continue
    if (await skipJournalInLockedPeriod(`Missing shipment batch ${referenceId}`, date, lockDate)) continue
    const verdict = await dailyBatchRecreateVerdict('DAILY_BATCH_GROUP_B', dailyBatchLiveRefs(batch))
    if (verdict.blocked) {
      if (verdict.refusal) refusals.push(verdict.refusal)
      continue
    }
    if (negativeShipments.length > 0) {
      const named = negativeShipments.map((shipment) => `${shipment.id} (COGS ${round2(shipment.cogs).toFixed(2)})`).join(', ')
      const refusal = new NegativeCostBasisRefusal(
        `Daily batch DAILY_BATCH_GROUP_B not recreated: ${referenceId} — its journal is missing, and shipment(s) `
        + `${named} carry a negative cost basis, so rebuilding would post it revenue-only. `
        + `${NEGATIVE_BASIS_REMEDY}sweep rebuilds it (o3d-sidy).`,
        {
          group: 'B_RECREATE', orderId: null, orderRef: null, shipmentId: negativeShipments[0].id, batchRef: referenceId,
          negativeEntries: [], value: round2(summary.cogs).toFixed(2),
        },
      )
      refusals.push(refusal.message)
      negativeBasisRefusals?.push(refusal)
      continue
    }
    if (round2(summary.transit) !== 0 && !settings.xero_transit_account?.trim()) {
      // The original journal cleared a late landed cost from Stock in Transit; rebuilding it needs that account.
      refusals.push(`Daily batch DAILY_BATCH_GROUP_B not recreated: ${referenceId} — its journal is missing and it cleared a late landed cost from Stock in Transit, but the Stock in Transit account is not mapped now. Map it and the next run rebuilds the journal.`)
      continue
    }
    const lines: JournalLinePayload[] = []
    if (round2(summary.revenue) > 0) {
      lines.push(
        { accountCode: settings.xero_unearned_revenue_account, description: `Revenue recognition — ${summary.shipmentCount} shipment(s)`, debit: round2(summary.revenue) },
        { accountCode: settings.xero_sales_account, description: `Revenue recognition — ${summary.shipmentCount} shipment(s)`, credit: round2(summary.revenue) },
      )
    }
    {
      const inventoryCredit = Math.min(round2(summary.inventoryCogs), round2(summary.reliefCogs))
      const allocatedCredit = round2(round2(summary.reliefCogs) - inventoryCredit)
      const warrantyDebit = Math.min(round2(summary.warrantyCogs), round2(summary.cogs))
      if (round2(round2(summary.cogs) - warrantyDebit) > 0) lines.push({ accountCode: settings.xero_cogs_account, description: `COGS — ${summary.shipmentCount} shipment(s)`, debit: round2(round2(summary.cogs) - warrantyDebit) })
      if (warrantyDebit > 0) lines.push({ accountCode: resolveWarrantyCostAccount(settings.xero_warranty_cost_account), description: `Warranty replacement cost — ${summary.shipmentCount} shipment(s)`, debit: warrantyDebit, _warranty: true } as JournalLinePayload)
      if (allocatedCredit > 0) lines.push({ accountCode: settings.xero_allocated_inventory_account, description: `COGS — ${summary.shipmentCount} shipment(s)`, credit: allocatedCredit })
      if (inventoryCredit > 0) lines.push({ accountCode: settings.xero_inventory_account, description: `COGS shipped before payment — ${summary.shipmentCount} shipment(s)`, credit: inventoryCredit })
      // The Transit share of a late landed cost on these sold units (see group-b-late-cost-transit.ts), and the Inventory line that gives back a
      // Group A2 over-relief and carries the closing difference of a finished order (see allocated-close.ts).
      const transitShare = round2(summary.transit)
      if (transitShare !== 0) lines.push(transitShare > 0 ? { accountCode: settings.xero_transit_account, description: `Late landed cost on sold units — ${summary.shipmentCount} shipment(s)`, credit: transitShare } : { accountCode: settings.xero_transit_account, description: `Late landed cost on sold units — ${summary.shipmentCount} shipment(s)`, debit: -transitShare })
      const inventoryRestore = round2(summary.inventoryRestore)
      const restoreDescription = `${summary.shipments.some((shipment) => shipment.transit !== 0) ? INVENTORY_CLOSING_WITH_LATE_COST_DESCRIPTION : INVENTORY_CLOSING_DESCRIPTION} — ${summary.shipmentCount} shipment(s)`
      if (inventoryRestore !== 0) lines.push(inventoryRestore > 0 ? { accountCode: settings.xero_inventory_account, description: restoreDescription, debit: inventoryRestore } : { accountCode: settings.xero_inventory_account, description: restoreDescription, credit: -inventoryRestore })
    }
    await rebuildOrReport('DAILY_BATCH_GROUP_B', referenceId, date, async (tx) => {
      // Stock that came back before the shipment was journaled (refunds, return case bookings) was credited in this journal: again here.
      const shipmentIds = summary.shipments.map((shipment) => shipment.id)
      await lockSalesOrders(tx, await readCaseCreditOrderIds(tx, shipmentIds))
      const returned = await readReturnCreditsToRebuild(tx, shipmentIds)
      const returnedTotal = round2(returned.amount.toNumber())
      const returnedWarranty = Math.min(round2(returned.warrantyAmount.toNumber()), returnedTotal)
      const returnedLines: JournalLinePayload[] = []
      if (returnedTotal > 0) {
        returnedLines.push({ accountCode: settings.xero_inventory_account, description: `Returned before journaled — ${summary.shipmentCount} shipment(s)`, debit: returnedTotal })
        if (round2(returnedTotal - returnedWarranty) > 0) returnedLines.push({ accountCode: settings.xero_cogs_account, description: `Returned before journaled — ${summary.shipmentCount} shipment(s)`, credit: round2(returnedTotal - returnedWarranty) })
        if (returnedWarranty > 0) returnedLines.push({ accountCode: resolveWarrantyCostAccount(settings.xero_warranty_cost_account), description: `Returned before journaled (warranty) — ${summary.shipmentCount} shipment(s)`, credit: returnedWarranty, _warranty: true } as JournalLinePayload)
      }
      await createPendingSyncLog(tx, {
        type: 'DAILY_BATCH_GROUP_B',
        referenceId,
        currency: baseCurrency,
        payload: {
          date,
          reference: `Shipment COGS ${date}`,
          narration: `Recreated shipment batch: ${summary.shipmentCount} shipment(s), revenue £${round2(summary.revenue).toFixed(2)}, COGS £${round2(summary.cogs).toFixed(2)}`,
          lines: [...lines, ...returnedLines],
          _postingMode: 'submitted',
          _recreatedFromStage: true,
        },
      })
      // bcz9.3: the recreated Group B journal moves GL COGS, so write the same
      // per-shipment DISPATCH ledger rows the live dispatch path writes, dated to the
      // recreated journal date — the BATCH's own date, from its persisted reference, so a
      // midnight-crossing run does not date the subledger a day after its GL journal
      // (o3d-0qoo) — and keyed identically (dispatch:<shipmentId>). The key
      // is idempotent: where a live dispatch row already exists (the common case) this
      // is a no-op preserving the original value; where a shipment never got one it
      // fills the gap so the COGS reconciliation ties out instead of perpetually flagging.
      for (const shipment of summary.shipments) {
        await recordCogsSubledgerMovement(tx, {
          sourceType: 'DISPATCH',
          sourceRef: shipment.id,
          idempotencyKey: `dispatch:${shipment.id}`,
          baseDelta: shipment.cogs - shipment.warrantyCogs,
          journalDate: date,
        })
        for (const part of shipment.parts) {
          await recordTransitSubledgerMovement(tx, {
            sourceType: 'LANDED_COST_CONSUMED_OFFSET',
            sourceRef: part.purchaseOrderId,
            idempotencyKey: `dispatch-late-cost:${shipment.id}:${part.purchaseOrderId}`,
            baseDelta: -part.amount,
            journalDate: date,
          })
        }
      }
    })
  }

  return refusals
}

/**
 * o3d-sidy (P1) — THE DAILY BATCH REFUSES A NEGATIVE COST BASIS BY NAME, IN EVERY PLACE IT VALUES ONE.
 *
 * WHAT HAPPENED WITHOUT THIS, proved end to end on scratch databases (o3d-sidy): a landed-cost recalc
 * applying a CREDIT freight cost line drove a cost layer negative, and
 * `updateSnapshotsForCostLayerChange` rewrote already-shipped and allocated snapshots to that
 * negative unit cost in place — with no movement builder in the path, so neither negative-basis
 * refusal (#683, transfer re-layering) saw it. The batch then took it in three places, each gated on
 * a `> 0` total that turns a negative into SILENCE:
 *
 *   • GROUP B journaled the shipment with its revenue pair only (its narration said "COGS £-6.00"),
 *     stamped it, and wrote a COGS subledger dispatch the ledger never received;
 *   • GROUP A2 valued the dispatched units at the negative cost and debited Allocated Inventory short
 *     (£14 for a £24 batch, found by the independent review), stamped the order with the negative
 *     amount — so the correction that followed, which re-values the layer, left Allocated Inventory
 *     understated and Inventory overstated permanently;
 *   • the GROUP B RECREATE SWEEP rebuilt a lost journal from a revalued negative cogsBatchAmount
 *     revenue-only, writing a negative DISPATCH row.
 *
 * Beside healthy rows the same negative was NETTED into the total instead, understating it just as
 * silently.
 *
 * WHY REFUSE RATHER THAN POST SIGNED. A reversed pair is how a signed amount would be represented,
 * and whether IMS represents a negative basis at all is the deferred o3d-gd2f decision
 * (docs/todo/negative-basis-cost-layers-decision.md catalogues every path that can carry one; this
 * change covers the three above, not the rest of that list). Until it is taken, the established
 * answer is to refuse where an operator can see it (#683, transfer-cost-layer-recreation.ts).
 *
 * WHY NOT A FAILED SYNC ROW. `resetFailedDailyBatchLogs` returns every FAILED daily-batch row to
 * PENDING at the start of the next run, so a FAILED row would be re-queued for posting — the opposite
 * of a refusal — and in A2 and Group B there is no journal to attach one to.
 *
 * PER ENTRY, NOT PER TOTAL. `parseCostLayerSnapshot` drops non-positive quantities, so an entry values
 * below zero exactly when its unit cost does; a row that nets positive still carries the basis IMS
 * does not represent. A ZERO basis is not refused: free goods cost nothing, and a `> 0` gate dropping
 * a zero pair drops nothing.
 *
 * HOW AN OPERATOR LEARNS OF IT. Each refusal is (1) an ERROR entry in the activity log
 * against the sales order — or, for the recreate sweep, the batch — naming the shipment and the
 * layers, and (2) an entry at the FRONT of the run's errors, which fails the cron run with it as the
 * reason (CronRun.statusReason keeps 500 characters, so the refusals go first rather than behind the
 * recreate sweep's own messages).
 */
export class NegativeCostBasisRefusal extends Error {
  constructor(
    message: string,
    readonly detail: {
      group: 'A2' | 'B' | 'B_RECREATE'
      orderId: string | null
      orderRef: string | null
      shipmentId: string | null
      batchRef: string | null
      negativeEntries: Array<{ costLayerId: string; qty: string; unitCostBase: string }>
      value: string
    },
  ) {
    super(message)
    this.name = 'NegativeCostBasisRefusal'
  }
}

/** The entries of a snapshot whose unit cost is below zero — what the batch refuses to post. */
export function negativeBasisEntries(entries: CostLayerSnapshotEntry[]): CostLayerSnapshotEntry[] {
  return entries.filter((entry) => toDecimal(entry.unitCostBase).lt(0))
}

function describeNegativeEntries(entries: CostLayerSnapshotEntry[]): string {
  return entries.map((entry) => `${entry.costLayerId} (${toDecimal(entry.qty).toString()} @ ${toDecimal(entry.unitCostBase).toString()})`).join(', ')
}

function negativeEntryDetail(entries: CostLayerSnapshotEntry[]) {
  return entries.map((entry) => ({
    costLayerId: entry.costLayerId,
    qty: toDecimal(entry.qty).toString(),
    unitCostBase: toDecimal(entry.unitCostBase).toString(),
  }))
}

const NEGATIVE_BASIS_REMEDY = 'Correct the basis (usually a credit freight cost line a landed-cost recalculation '
  + 'applied to the purchase order) and the next batch '

/** Group B: refuse the shipment's ORDER when any entry it would post is negative. Thrown into the per-order catch. */
function refuseNegativeBasisShipmentCogs(
  order: { orderId: string; orderRef: string },
  shipmentId: string,
  entries: CostLayerSnapshotEntry[],
): void {
  const negative = negativeBasisEntries(entries)
  if (negative.length === 0) return
  const cogs = roundQuantity(sumCostLayerSnapshot(entries), 2)
  throw new NegativeCostBasisRefusal(
    `Group B order ${order.orderRef}: negative cost basis on shipment ${shipmentId} — cost layer(s) `
    + `${describeNegativeEntries(negative)}; COGS would be ${cogs.toFixed(2)}. Not journaled; it stays `
    + `queued. ${NEGATIVE_BASIS_REMEDY}posts it (o3d-sidy).`,
    {
      group: 'B', orderId: order.orderId, orderRef: order.orderRef, shipmentId, batchRef: null,
      negativeEntries: negativeEntryDetail(negative), value: cogs.toFixed(2),
    },
  )
}

/** What Group B posts as a shipment's cost from what the shipment already carries, before any allocation fallback. Shared with the preview. */
export function precomputedShipmentCost(shipment: {
  cogsBatchAmount: Prisma.Decimal | number | null
  lines: Array<{ costLayerSnapshot: unknown }>
}): { lineEntries: CostLayerSnapshotEntry[][]; hasPrecomputedSnapshots: boolean; cogs: Decimal } {
  const lineEntries = shipment.lines.map((line) => parseCostLayerSnapshot(line.costLayerSnapshot))
  const hasPrecomputedSnapshots = lineEntries.some((entries) => entries.length > 0)
  const cogs = hasPrecomputedSnapshots
    ? roundQuantity(lineEntries.reduce((sum, entries) => addMoney(sum, sumCostLayerSnapshot(entries)), toDecimal(0)), 2)
    : toDecimal(shipment.cogsBatchAmount ?? 0)
  return { lineEntries, hasPrecomputedSnapshots, cogs }
}

/** A recorded cost Group B will not post because it is incomplete or disagrees with the shipment's batch amount. */
export class ShipmentCostRecordRefusal extends Error {
  constructor(message: string, readonly reason: 'incomplete' | 'mismatch') {
    super(message)
    this.name = 'ShipmentCostRecordRefusal'
  }
}

/** Group B's refusals of a shipment that carries cost snapshots, in the order it applies them. Shared with the preview. */
export function assertPrecomputedShipmentCostPostable(
  order: { orderId: string; orderRef: string },
  shipment: { id: string; cogsBatchAmount: Prisma.Decimal | number | null; lines: Array<{ qty: Prisma.Decimal | number }> },
  cost: ReturnType<typeof precomputedShipmentCost>,
): void {
  if (!cost.hasPrecomputedSnapshots) return
  refuseNegativeBasisShipmentCogs(order, shipment.id, cost.lineEntries.flat())
  const missingSnapshotLines = shipment.lines.filter((line, lineIndex) => (
    Number(line.qty) > 0 && cost.lineEntries[lineIndex].length === 0
  ))
  if (missingSnapshotLines.length > 0) {
    throw new ShipmentCostRecordRefusal(`Incomplete precomputed FIFO snapshots for shipment ${shipment.id}`, 'incomplete')
  }
  const cogsBatchAmount = Number(shipment.cogsBatchAmount ?? 0)
  const precomputedCogsNumber = cost.cogs.toNumber()
  if (cogsBatchAmount > 0 && Math.abs(round2(cogsBatchAmount) - precomputedCogsNumber) > 0.01) {
    throw new ShipmentCostRecordRefusal(`Precomputed COGS mismatch for shipment ${shipment.id}: batch ${round2(cogsBatchAmount).toFixed(2)} != snapshots ${precomputedCogsNumber.toFixed(2)}`, 'mismatch')
  }
}

/** The lock reaches today, so a group stages nothing this run: say so, actionably, in the activity log. */
async function reportLockBlocksRun(group: 'A1' | 'A2' | 'B' | 'GR/IR', lockDate: string | null): Promise<void> {
  if (!lockDate) return
  await logActivity({
    entityType: 'SYSTEM',
    action: 'daily_batch_blocked_by_lock_date',
    tag: 'sync',
    level: 'WARNING',
    description: lockBlocksRunMessage(group, lockDate),
    metadata: { group, lockDate },
    resolveUser: false,
  }).catch(() => { /* a report that cannot be written must not change what the batch did */ })
}

/**
 * ACC-H11: say so when a journal was moved out of a locked period. Logged only AFTER the transaction that
 * staged the journal committed, so a rolled-back run does not report a move that never happened. A failed
 * log write must never change what the batch did.
 */
async function reportLockedPeriodMoves(
  group: 'A1' | 'A2' | 'B' | 'GR/IR',
  journalDate: string,
  movedFromLockedDays: readonly string[],
  lockDate: string | null,
): Promise<void> {
  if (movedFromLockedDays.length === 0) return
  await logActivity({
    entityType: 'SYSTEM',
    action: 'daily_batch_locked_period_event_moved',
    tag: 'sync',
    level: 'WARNING',
    description: `Daily batch group ${group}: event date(s) ${[...movedFromLockedDays].sort().join(', ')} fall in a locked period (locked through ${lockDate ?? 'unknown'}), so the journal was dated ${journalDate}, the first open day, instead of being back-dated.`,
    metadata: { group, journalDate, movedFromLockedDays: [...movedFromLockedDays].sort(), lockDate },
    resolveUser: false,
  }).catch(() => { /* a report that cannot be written must not change what the batch posted */ })
}

/** Put this run's negative-basis refusals where an operator will see them. See NegativeCostBasisRefusal. */
async function reportNegativeBasisRefusals(
  result: XeroDailyBatchResult,
  refusals: NegativeCostBasisRefusal[],
): Promise<void> {
  if (refusals.length === 0) return
  const messages = refusals.map((refusal) => refusal.message)
  result.errors = [...messages, ...result.errors.filter((error) => !messages.includes(error))]
  for (const refusal of refusals) {
    await logActivity({
      entityType: refusal.detail.orderId ? 'SALES_ORDER' : 'SYSTEM',
      entityId: refusal.detail.orderId ?? refusal.detail.batchRef ?? null,
      action: 'daily_batch_negative_cost_basis_refused',
      tag: 'sync',
      level: 'ERROR',
      description: refusal.message,
      metadata: refusal.detail,
      resolveUser: false,
    })
  }
}

/**
 * GR/IR ACCRUAL: stage the daily reclass journal(s) of the GR/IR sub-ledger, only while `grir_xero_posting_enabled` is 'true'.
 *
 * OFF (the default) is the whole of the first line: nothing is read, staged or stamped, and the sub-ledger keeps accruing from the receipts and bills
 * that write it. ON, every sub-ledger row not yet consumed (`xeroBatchRef` null) is grouped by its resolved posting day (the same lock-date rule
 * every group follows: an event in a locked period is dated the first open day, and waits while the lock reaches today), netted per day, and staged as
 * one DAILY_BATCH_GRIR_RECLASS journal through the SAME producer seam as every other batch journal, so the hold applies: a SHADOW is recorded and
 * nothing is queued. The rows a day's journal was built from are stamped with its reference in the same transaction, so they are never consumed twice,
 * and, when the journal was actually queued, the transit sub-ledger records the Stock in Transit movement the journal makes (a shadow moves nothing in
 * the ledger, so it records nothing there). A failure never aborts the batch: the postings above already committed.
 */
/** The terminal `xeroBatchRef` of a GR/IR movement that predates the Xero cut-off: consumed without a journal. */
const GRIR_PRE_CUTOFF_MARKER = 'PRE-CUTOFF'

/** The cut-off floor of the GR/IR reclass operation (the producer seam's own answer for its sync type), or null when none is in force. */
function grirOperationCutoffFloor(): Date | null {
  const target = destinationAndOperationForSyncType('DAILY_BATCH_GRIR_RECLASS')
  if (!target || target.destination !== 'xero') return xeroCutoffFloor()
  return producerOperationCutoffFloor('xero', target.operation as never)
}

async function stageGrirReclassJournals(
  settings: Awaited<ReturnType<typeof getXeroSettings>>,
  baseCurrency: string,
  context: { today: string; lockDate: string | null },
  batchLimit: number,
  result: XeroDailyBatchResult,
): Promise<void> {
  result.grirReclassJournals = 0
  if (settings.grir_xero_posting_enabled !== 'true') return
  try {
    const transitAccount = settings.xero_transit_account?.trim() ?? ''
    const grirAccount = settings.xero_grir_account?.trim() ?? ''
    if (!transitAccount || !grirAccount) {
      result.errors.push('GR/IR posting is switched on but the Stock in Transit account or the GR/IR account (setting xero_grir_account) is not mapped, so no GR/IR reclass journal was staged. Map both accounts, or switch GR/IR posting off.')
      return
    }
    // Both codes must be live accounts of the cached chart (GR/IR a liability): a bad mapping posts nothing, never to a wrong account.
    const chartRows = await db.accountingAccount.findMany({
      where: { connector: 'xero', code: { not: null } },
      select: { code: true, type: true, active: true },
    })
    const refusal = grirAccountMappingRefusal({
      transitAccount,
      grirAccount,
      chart: chartRows.flatMap((row) => (row.code === null ? [] : [{ code: row.code, type: row.type, active: row.active }])),
    })
    if (refusal) {
      result.errors.push(refusal)
      return
    }
    if (lockBlocksRun(context)) {
      await reportLockBlocksRun('GR/IR', context.lockDate)
      return
    }
    // NO OPENING BALANCE, PER ORDER: an order with any GR/IR movement whose own event day (before any lock re-dating) is before the Xero cut-off belongs
    // to the books of the writer that owned Xero then, WHOLE: reclassing only its later half would leave a residual that never clears (a prepaid bill
    // before the floor, the receipt after it). Every unconsumed movement of such an order, including ones written later, is marked terminally (not
    // posted, not re-read, so no catch-up journal and no starved window) and the order stays on the plain Stock in Transit treatment. The marker
    // records the floor it was made under; a LATER floor than a recorded one is refused (an operator must look), nothing marked.
    //
    // AN ORDER ALREADY RECLASSED UNDER A REAL JOURNAL IS NOT MARKED: once any of its movements was consumed by a GRIR- journal, the ledger holds that half
    // of the order, and marking a later back-dated half (a bill dated before the floor but entered after go-live, goods received after the floor) would
    // leave the first half's GR/IR credit uncleared for good. Such an order posts through the normal path below, a movement dated before the floor
    // posted on the floor day (a journal dated before the floor is a pre-cut-off write the producer seam would shadow forever).
    const preCutoffFloor = grirOperationCutoffFloor()
    let floorDay: string | null = null
    if (preCutoffFloor !== null) {
      const threshold = new Date(Date.UTC(preCutoffFloor.getUTCFullYear(), preCutoffFloor.getUTCMonth(), preCutoffFloor.getUTCDate()))
      if (threshold.getTime() < preCutoffFloor.getTime()) threshold.setUTCDate(threshold.getUTCDate() + 1)
      floorDay = threshold.toISOString().slice(0, 10)
      const marker = `${GRIR_PRE_CUTOFF_MARKER}:${preCutoffFloor.toISOString()}`
      let reported: { orders: number; count: number; net: string; poIds: string[] } | null = null
      let refusedFloor: string | null = null
      await db.$transaction(async (tx) => {
        const recorded = await tx.grirSubledgerMovement.findMany({
          where: { xeroBatchRef: { startsWith: `${GRIR_PRE_CUTOFF_MARKER}:` } },
          select: { xeroBatchRef: true },
          distinct: ['xeroBatchRef'],
        })
        const earlier = recorded.map((row) => row.xeroBatchRef!.slice(GRIR_PRE_CUTOFF_MARKER.length + 1)).find((iso) => {
          const ms = Date.parse(iso)
          return !Number.isFinite(ms) || ms < preCutoffFloor.getTime()
        })
        if (earlier !== undefined) { refusedFloor = earlier; return }
        const straddling = await tx.grirSubledgerMovement.findMany({
          where: { sourceType: { in: [...GRIR_BALANCE_SOURCE_TYPES] }, journalDate: { lt: threshold } },
          select: { poId: true },
          distinct: ['poId'],
        })
        if (straddling.length === 0) return
        // An order that carries a PRE-CUTOFF marking is never "reclassed", whatever else it holds: a movement that slipped past the marking (committed
        // between a marking and the window read) and was stamped GRIR- must not turn the order into one the batch posts from now on.
        const candidateIds = straddling.map((row) => row.poId)
        const markedBefore = new Set((await tx.grirSubledgerMovement.findMany({
          where: { xeroBatchRef: { startsWith: `${GRIR_PRE_CUTOFF_MARKER}:` }, poId: { in: candidateIds } },
          select: { poId: true },
          distinct: ['poId'],
        })).map((row) => row.poId))
        const reclassed = new Set((await tx.grirSubledgerMovement.findMany({
          where: { sourceType: { in: [...GRIR_BALANCE_SOURCE_TYPES] }, xeroBatchRef: { startsWith: 'GRIR-' }, poId: { in: candidateIds.filter((id) => !markedBefore.has(id)) } },
          select: { poId: true },
          distinct: ['poId'],
        })).map((row) => row.poId))
        const poIds = straddling.map((row) => row.poId).filter((id) => !reclassed.has(id))
        if (poIds.length === 0) return
        const unconsumed = await tx.grirSubledgerMovement.findMany({
          where: { sourceType: { in: [...GRIR_BALANCE_SOURCE_TYPES] }, xeroBatchRef: null, poId: { in: poIds } },
          select: { id: true, baseDelta: true, poId: true },
        })
        if (unconsumed.length === 0) return
        await tx.grirSubledgerMovement.updateMany({
          where: { id: { in: unconsumed.map((row) => row.id) }, xeroBatchRef: null },
          data: { xeroBatchRef: marker },
        })
        const markedPoIds = [...new Set(unconsumed.map((row) => row.poId))]
        reported = { orders: markedPoIds.length, count: unconsumed.length, net: netGrirMovements(unconsumed).toFixed(2), poIds: markedPoIds }
      })
      if (refusedFloor !== null) {
        result.errors.push(`GR/IR movements were already marked as before the Xero cut-off under an EARLIER cut-off (${refusedFloor}) than the current one (${preCutoffFloor.toISOString()}). Nothing was marked or staged. Check the cut-off setting; see the GR/IR section of the installation guide for how a marking is undone.`)
        return
      }
      if (reported) {
        const done: { orders: number; count: number; net: string; poIds: string[] } = reported
        result.grirPreCutoff = { count: done.count, net: done.net, orders: done.orders }
        await logActivity({
          entityType: 'SYSTEM',
          action: 'grir_pre_cutoff_movements_marked',
          tag: 'sync',
          level: 'WARNING',
          description: `GR/IR: ${done.count} movement(s) of ${done.orders} order(s), net ${done.net}, belong to orders that began before the Xero cut-off (${preCutoffFloor.toISOString()}). IMS does not post them; they stay on Stock in Transit.`,
          metadata: { ...done, cutoff: preCutoffFloor.toISOString() },
          resolveUser: false,
        }).catch(() => { /* a report that cannot be written must not change what the batch did */ })
      }
    }
    const moves: Array<{ date: string; movedFromLockedDays: string[] }> = []
    let incumbentLaterMarked: { orders: number; movements: number; net: string } | null = null
    const suppressedGroups: Array<{ referenceId: string; date: string; suppressed: 'handled_by_hand' | 'hand_post_claim'; count: number }> = []
    const handledButReclassed: Array<{ referenceId: string; date: string; orders: number; wholeGroup: boolean }> = []
    const incumbentRefusals: Array<{ referenceId: string; shadow: { id: string; subjectId: string }; count: number; orders: number; net: string; date: string }> = []
    await db.$transaction(async (tx) => {
      // A movement of an order already marked pre-cut-off (written after the marking above, before this read) is not posted: the next run marks it.
      const markedOrders = preCutoffFloor === null ? [] : (await tx.grirSubledgerMovement.findMany({
        where: { xeroBatchRef: { startsWith: `${GRIR_PRE_CUTOFF_MARKER}:` } },
        select: { poId: true },
        distinct: ['poId'],
      })).map((row) => row.poId)
      // THE INCUMBENT-ERA MARKING IS PER ORDER, like the pre-cut-off one: an order any of whose movements was refused over a durable shadow record stays whole
      // on Stock in Transit, so a movement written LATER for it (its bill, its next receipt) is marked the same way and never posted alone (the half that
      // posted would leave a GR/IR and Stock in Transit residual that nothing clears). AN ORDER IMS ALREADY RECLASSED UNDER A REAL `GRIR-` JOURNAL IS NEVER
      // MARKED (the incumbent posts no GR/IR reclass, so its half in Xero is IMS's alone): its remaining movements post normally and keep it whole.
      const reclassedOf = async (poIds: string[]): Promise<Set<string>> => poIds.length === 0 ? new Set() : new Set((await tx.grirSubledgerMovement.findMany({
        where: { sourceType: { in: [...GRIR_BALANCE_SOURCE_TYPES] }, xeroBatchRef: { startsWith: 'GRIR-' }, poId: { in: poIds } },
        select: { poId: true },
        distinct: ['poId'],
      })).map((row) => row.poId))
      // Bounded by what is still open: only orders that have an unconsumed movement are looked at, so the read does not grow with every marked order ever.
      const openOrderIds = (await tx.grirSubledgerMovement.findMany({
        where: { sourceType: { in: [...GRIR_BALANCE_SOURCE_TYPES] }, xeroBatchRef: null },
        select: { poId: true },
        distinct: ['poId'],
      })).map((row) => row.poId)
      const incumbentMarked = openOrderIds.length === 0 ? [] : await tx.grirSubledgerMovement.findMany({
        where: { xeroBatchRef: { startsWith: `${GRIR_INCUMBENT_SHADOW_MARKER}:` }, poId: { in: openOrderIds } },
        select: { poId: true, xeroBatchRef: true },
        distinct: ['poId'],
      })
      if (incumbentMarked.length > 0) {
        const reclassedMarked = await reclassedOf(incumbentMarked.map((row) => row.poId))
        const markerOf = new Map(incumbentMarked.filter((row) => !reclassedMarked.has(row.poId)).map((row) => [row.poId, row.xeroBatchRef as string]))
        const later = markerOf.size === 0 ? [] : await tx.grirSubledgerMovement.findMany({
          where: { sourceType: { in: [...GRIR_BALANCE_SOURCE_TYPES] }, xeroBatchRef: null, poId: { in: [...markerOf.keys()] } },
          select: { id: true, poId: true, baseDelta: true },
        })
        const idsByMarker = new Map<string, string[]>()
        for (const row of later) idsByMarker.set(markerOf.get(row.poId)!, [...(idsByMarker.get(markerOf.get(row.poId)!) ?? []), row.id])
        for (const [marker, ids] of idsByMarker) await tx.grirSubledgerMovement.updateMany({ where: { id: { in: ids }, xeroBatchRef: null }, data: { xeroBatchRef: marker } })
        if (later.length > 0) incumbentLaterMarked = { orders: new Set(later.map((row) => row.poId)).size, movements: later.length, net: netGrirMovements(later).toFixed(2) }
      }
      const window = takeDailyBatchWindow(await tx.grirSubledgerMovement.findMany({
        where: { sourceType: { in: [...GRIR_BALANCE_SOURCE_TYPES] }, xeroBatchRef: null, ...(markedOrders.length > 0 ? { poId: { notIn: markedOrders } } : {}) },
        select: { id: true, baseDelta: true, journalDate: true, poId: true },
        orderBy: [{ journalDate: 'asc' }, { id: 'asc' }],
        take: batchLimit + 1,
      }), batchLimit)
      if (window.rows.length === 0) return
      // A movement dated before the floor (only a back-dated one of an order already reclassed reaches here) posts on the floor day.
      const dated = groupByPostingDate(window.rows, (row) => { const day = businessDay(row.journalDate); return floorDay !== null && day !== null && day !== undefined && day < floorDay ? floorDay : day }, context)
      // A group the hold lifted over, whose day a durable INCUMBENT-ERA shadow record names, is refused WHOLE-ORDER: every unconsumed movement of its orders is
      // marked (including movements of other days in this window, which is why every group is probed before any is posted), except the orders IMS already
      // reclassed, whose rows stay and post normally below.
      const consumedHere = new Set<string>()
      const refuseOrdersOf = async (rowsOfGroup: Array<{ id: string; poId: string }>, date: string, referenceId: string, shadow: { id: string; subjectId: string }) => {
        const poIds = [...new Set(rowsOfGroup.map((row) => row.poId))]
        const unconsumedOfOrders = await tx.grirSubledgerMovement.findMany({
          where: { sourceType: { in: [...GRIR_BALANCE_SOURCE_TYPES] }, xeroBatchRef: null, poId: { in: poIds } },
          select: { id: true, baseDelta: true },
        })
        await tx.grirSubledgerMovement.updateMany({
          where: { id: { in: unconsumedOfOrders.map((row) => row.id) }, xeroBatchRef: null },
          data: { xeroBatchRef: `${GRIR_INCUMBENT_SHADOW_MARKER}:${shadow.id}` },
        })
        for (const row of unconsumedOfOrders) consumedHere.add(row.id)
        incumbentRefusals.push({ referenceId, shadow, count: unconsumedOfOrders.length, orders: poIds.length, net: netGrirMovements(unconsumedOfOrders).toFixed(2), date })
      }
      const eraScope = dailyBatchIncumbentEraScope()
      const canAskShadows = typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function' || process.env.IMS_TEST_STRUCTURAL_DOUBLES !== '1'
      for (const candidate of dated.groups) {
        if (!eraScope.applies || !canAskShadows || xeroProducerSeamVerdict({ connector: XERO_CONNECTOR, type: 'DAILY_BATCH_GRIR_RECLASS', payload: { date: candidate.date } }).kind !== 'live') continue
        const pending = candidate.rows.filter((row) => !consumedHere.has(row.id))
        if (pending.length === 0) continue
        const [named] = await findDailyBatchShadowRecords(tx as unknown as ShadowEvidenceClient, { idPrefixes: [`GRIR-${candidate.date}-`] }, { before: eraScope.before })
        if (!named) continue
        const reclassed = await reclassedOf([...new Set(pending.map((row) => row.poId))])
        const toRefuse = pending.filter((row) => !reclassed.has(row.poId))
        if (toRefuse.length > 0) await refuseOrdersOf(toRefuse, candidate.date, buildGrirReclassReferenceId(candidate.date, toRefuse.map((row) => row.id)), named)
      }
      // A group whose posting key an operator marked HANDLED means "left unsent" (a GR/IR reclass is never posted by hand). Decided HERE, for every group, before any
      // group posts, so a whole order is judged before any of its movements is stamped `GRIR-` this run. An order IMS already reclassed under a real
      // `GRIR-` journal is NEVER marked (its other half is in Xero): its rows stay unconsumed and the run reports it. The rest are consumed WHOLE-ORDER under
      // the incumbent-shadow marker, so the order never counts as reclassed and no transit leg is written.
      for (const candidate of dated.groups) {
        const pending = candidate.rows.filter((row) => !consumedHere.has(row.id))
        if (pending.length === 0) continue
        const handledRef = buildGrirReclassReferenceId(candidate.date, pending.map((row) => row.id))
        const suppression = await readPostingSuppression(tx as unknown as PostingSuppressionClient, accountingPostingKeyForRow({ type: 'DAILY_BATCH_GRIR_RECLASS', referenceType: 'DailyBatch', referenceId: handledRef, payload: { date: candidate.date } }))
        if (!suppression.suppressed || suppression.basis !== 'handled_by_hand') continue
        const handledOrders = [...new Set(pending.map((row) => row.poId))]
        const reclassedHandled = await reclassedOf(handledOrders)
        const markOrders = handledOrders.filter((poId) => !reclassedHandled.has(poId))
        if (reclassedHandled.size > 0) handledButReclassed.push({ referenceId: handledRef, date: candidate.date, orders: handledOrders.filter((poId) => reclassedHandled.has(poId)).length, wholeGroup: markOrders.length === 0 })
        if (markOrders.length === 0) continue
        const unconsumedOfOrders = await tx.grirSubledgerMovement.findMany({
          where: { sourceType: { in: [...GRIR_BALANCE_SOURCE_TYPES] }, xeroBatchRef: null, poId: { in: markOrders } },
          select: { id: true },
        })
        await tx.grirSubledgerMovement.updateMany({
          where: { id: { in: unconsumedOfOrders.map((row) => row.id) }, xeroBatchRef: null },
          data: { xeroBatchRef: `${GRIR_INCUMBENT_SHADOW_MARKER}:handled:${handledRef}` },
        })
        for (const row of unconsumedOfOrders) consumedHere.add(row.id)
        suppressedGroups.push({ referenceId: handledRef, date: candidate.date, suppressed: 'handled_by_hand', count: unconsumedOfOrders.length })
      }
      for (const original of dated.groups) {
        const group = { ...original, rows: original.rows.filter((row) => !consumedHere.has(row.id)) }
        if (group.rows.length === 0) continue
        const referenceId = buildGrirReclassReferenceId(group.date, group.rows.map((row) => row.id))
        const journal = buildGrirReclassJournal({
          net: netGrirMovements(group.rows),
          rowCount: group.rows.length,
          transitAccount,
          grirAccount,
          lockedPeriodNote: lockedPeriodNarration(group.movedFromLockedDays, context.lockDate),
        })
        if (journal) {
          const staged = { queued: false }
          try {
            await createPendingSyncLog(tx, {
              type: 'DAILY_BATCH_GRIR_RECLASS',
            referenceId,
            currency: baseCurrency,
            payload: {
              date: group.date,
              reference: `GR/IR reclass ${group.date} ${referenceId.slice(-8)}`,
              narration: journal.narration,
              lines: journal.lines,
              batchReferenceId: referenceId,
              batchDate: group.date,
              batchGroup: 'GRIR_RECLASS',
              batchEntityCount: group.rows.length,
              _postingMode: 'submitted',
            },
          }, staged)
          } catch (error) {
            if (!(error instanceof DailyBatchSuppressedError)) throw error
            // Handled keys were decided in the pre-pass above (consumed whole-order, or reported when the order was already reclassed): what reaches here
            // consumes NOTHING. A claim leaves the group to be offered again once the claim ends. Never a nightly failure.
            if (error.suppressed === 'hand_post_claim') suppressedGroups.push({ referenceId, date: group.date, suppressed: error.suppressed, count: group.rows.length })
            continue
          }
          // A shadow is never posted by IMS: the ledger did not move, so the transit sub-ledger must not claim it did, and the rows the journal was
          // built from are NOT consumed. Unlike A2 and Group B (which stamp their source rows with the shadow's id), a GR/IR movement is the only
          // record of its accrual: nothing re-derives it, so consuming it into a shadow would lose it for good when the hold is lifted. The shadow is
          // recorded again (same batch reference while the rows are unchanged) and the rows post on the first run after the hold is lifted.
          if (!staged.queued) {
            result.grirReclassShadowed = (result.grirReclassShadowed ?? 0) + 1
            continue
          }
          await recordTransitSubledgerMovement(tx, {
            sourceType: 'GRIR_RECLASS',
            sourceRef: referenceId,
            idempotencyKey: `grir-reclass:${referenceId}`,
            baseDelta: journal.transitDelta,
            journalDate: group.date,
          })
          result.grirReclassJournals = (result.grirReclassJournals ?? 0) + 1
        }
        await tx.grirSubledgerMovement.updateMany({
          where: { id: { in: group.rows.map((row) => row.id) }, xeroBatchRef: null },
          data: { xeroBatchRef: referenceId },
        })
        moves.push({ date: group.date, movedFromLockedDays: group.movedFromLockedDays })
      }
    })
    // Reported only AFTER the transaction committed, so a rolled-back run does not report a move that never happened.
    for (const move of moves) await reportLockedPeriodMoves('GR/IR', move.date, move.movedFromLockedDays, context.lockDate)
    if (incumbentLaterMarked) {
      const marked: { orders: number; movements: number; net: string } = incumbentLaterMarked
      await logActivity({
        entityType: 'SYSTEM', action: 'grir_incumbent_era_later_movements_marked', tag: 'sync', level: 'WARNING',
        description: `GR/IR: ${marked.movements} later movement(s), net ${marked.net}, of ${marked.orders} order(s) already held back as work of the incumbent's era were marked too, so the orders stay whole on Stock in Transit. IMS does not post them.`,
        metadata: marked, resolveUser: false,
      }).catch(() => { /* a report that cannot be written must not change what the batch did */ })
    }
    for (const kept of handledButReclassed) {
      result.errors.push(kept.wholeGroup
        ? `GR/IR reclass ${kept.referenceId} (${kept.date}): marked handled, but ${kept.orders} of its order(s) already have a movement under a real GR/IR journal, so their movements were NOT marked and stay unconsumed (marking them would leave the order half-reclassed). Resolve with the owner; nothing was posted.`
        : `GR/IR reclass ${kept.referenceId} (${kept.date}): marked handled, but ${kept.orders} of its order(s) already have a movement under a real GR/IR journal, so their movements were NOT marked (marking them would leave the order half-reclassed). They post normally under a new reference, which keeps those orders whole; the other orders of the group were consumed as handled.`)
    }
    for (const group of suppressedGroups) {
      await logActivity({
        entityType: 'SYSTEM', action: 'grir_reclass_group_suppressed', tag: 'sync', level: 'WARNING',
        description: group.suppressed === 'handled_by_hand'
          ? `GR/IR reclass ${group.referenceId} (${group.date}): an operator marked this posting handled, which means left unsent (a GR/IR reclass is never posted by hand): ${group.count} movement(s), the whole of their orders, are consumed under the incumbent-shadow marker and nothing was queued.`
          : `GR/IR reclass ${group.referenceId} (${group.date}): an operator is settling this posting (a claim is held), so its ${group.count} movement(s) wait until the claim ends.`,
        metadata: group, resolveUser: false,
      }).catch(() => { /* a report that cannot be written must not change what the batch did */ })
    }
    for (const refused of incumbentRefusals) {
      await recordDailyBatchIncumbentEraRefusal(db as unknown as PostingRefusalClient, { type: 'DAILY_BATCH_GRIR_RECLASS', referenceId: refused.referenceId }, [refused.shadow])
      result.grirIncumbentEra = { groups: (result.grirIncumbentEra?.groups ?? 0) + 1, orders: (result.grirIncumbentEra?.orders ?? 0) + refused.orders, movements: (result.grirIncumbentEra?.movements ?? 0) + refused.count }
      await logActivity({
        entityType: 'SYSTEM',
        action: 'grir_reclass_refused_incumbent_era',
        tag: 'sync',
        level: 'WARNING',
        description: `GR/IR reclass for ${refused.date} not posted: ${refused.count} movement(s) of ${refused.orders} order(s), net ${refused.net}, because the parallel-run hold recorded that day as a shadow (batch ${refused.shadow.subjectId}), so the order began in the incumbent's era. The incumbent posts no GR/IR reclass; IMS leaves the WHOLE order on Stock in Transit (its later movements are marked too). Leave it unsent: a hand entry would cover one half of an order. The documented undo of an incumbent-era marking is the only way back.`,
        metadata: { ...refused, shadowRecordId: refused.shadow.id },
        resolveUser: false,
      }).catch(() => { /* a report that cannot be written must not change what the batch did */ })
    }
  } catch (e) {
    result.errors.push(`GR/IR reclass error: ${String(e)}`)
  }
}

export async function runDailyBatchSync(): Promise<XeroDailyBatchResult> {
  const batchLimit = resolveXeroDailyBatchLimit()
  const result: XeroDailyBatchResult = {
    groupA1: 0,
    groupA2: 0,
    groupB: 0,
    batchLimit,
    hasMore: { groupA1: false, groupA2: false, groupB: false },
    errors: [],
  }
  // o3d-sidy: every negative-basis refusal this run makes, from A2, Group B and the recreate sweep.
  const negativeBasisRefusals: NegativeCostBasisRefusal[] = []
  // o3d-4ajo: pinned to ONE connection. Taking this through Prisma and releasing
  // it through Prisma can hit different pooled sockets, so the unlock silently
  // no-ops and the lock leaks — and this key is shared with refund creation /
  // the Xero payment jobs, so a leak stalls those too, not just the batch.
  const batchLock = await acquirePinnedAdvisoryLockOrNull(XERO_DAILY_BATCH_LOCK_KEY)
  if (!batchLock) {
    // By design, not a failure: another run holds the batch lock, so this tick does nothing and the next one carries on.
    return { ...result, skipped: true, reason: 'already-running' }
  }

  try {
    const settings = await getXeroSettings()
    const baseCurrency = await getBaseCurrencyCode()
    // The run's day is the BUSINESS day, like the paid days it is compared with (an event day after the run's date is clamped to it).
    const today = businessDateYmd(new Date())
    // ACC-H11: journals are dated by their EVENT, not by the run. `lockDate` is the operator-declared last
    // locked day in Xero (empty = none); an event on or before it is dated the first open day instead of
    // being back-dated into the locked period. See lib/domain/accounting/daily-batch-event-date.ts.
    // Imported from Xero's Organisation endpoint at the start of every run (read-only; falls back to the last
    // stored value, then to none, and never blocks the batch).
    const lockDate = (await refreshXeroBooksLockDate(settings.xero_books_lock_date)).lockDate
    const dateContext = { today, lockDate }
    // The lock reaches today: there is no open day to date a journal on, so NOTHING is staged this run (the
    // events wait and are picked up once the lock moves or the period opens).
    const lockBlocked = lockBlocksRun(dateContext)


    if (settings.xero_sync_enabled !== 'true') {
      return result
    }

    await resetFailedDailyBatchLogs(lockDate)
    // o3d-o97 r6: a batch the sweep REFUSED to rebuild (its only log is cancelled, which does not
    // establish that the journal never reached the ledger) is reported on the run rather than
    // skipped silently — it is the one outcome where a human has to decide whether to re-post.
    // Wording only: it must never stop the run.
    await restateTakenBackCaseEntries(db).catch((error) => console.warn('xero: could not restate entries of taken-back return bookings', error))
    result.errors.push(...await recreateMissingDailyBatchLogs(settings, baseCurrency, negativeBasisRefusals, lockDate))

  /** Said once per order: the batch skips it every night and the warning stays in the activity log. */
  const reportUncostedFullOrder = async (orderId: string, description: string, refundIds: string[]) => {
    const action = 'daily_batch_full_refund_return_not_costed'
    if (await db.activityLog.count({ where: { entityId: orderId, action } }) > 0) return
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action,
      tag: 'accounting',
      level: 'WARNING',
      description,
      metadata: { orderId, refundIds },
      resolveUser: false,
    }).catch(() => { /* a report that cannot be written must not change what the batch posts */ })
  }
  const orderName = (order: { orderId: string; orderNumber: string | null }) => order.orderNumber ?? order.orderId.slice(0, 8)

  // --- Group B: Shipment Revenue Recognition + COGS ---
  //
  // ACC-H12: RUN IN TWO PASSES, THE DIRECT ONE FIRST. A shipment that left while its order was not yet deferred is
  // costed straight out of Inventory (DR COGS / CR Inventory) on the day it shipped. That decision must not depend on
  // whether payment, Group A1 and Group A2 happened to run first: if A1 and A2 ran before it, the order would be
  // stamped, the shipment would take the ordinary path, A2 would reclassify its units through Allocated Inventory and
  // its COGS would be dated at the payment day. So the direct pass runs BEFORE A1 and A2, while the deferral stamp still
  // says what the order's state was when the goods left. A2 and A1 then see the marker and skip or net the costed units,
  // and Allocated Inventory nets to zero. The ordinary pass (paid, deferred, allocated) stays after A2 as before.
  const runGroupB = async (mode: 'direct' | 'paid'): Promise<void> => {
  // o3d-f3a8 M-1 — SHIPMENTS A PASS COULD NOT JOURNAL MUST NOT STARVE THE WINDOW.
  //
  // The window is `createdAt asc`, `batchLimit` shipments, and a shipment refused for a negative cost
  // basis (or skipped by any older per-order rule) stays eligible. `batchLimit` or more of them would
  // therefore sit at the front of the window every run and Group B would journal nothing else. A pass
  // that left shipments unjournaled with more candidates behind them is followed by another pass that
  // EXCLUDES every shipment skipped so far and has only the slots this run has not spent, the shape
  // Group A2 uses. The first pass is the old query unchanged, so nothing already queued changes key;
  // later passes only reach shipments the old query never reached.
  const excludedShipmentIds = new Set<string>()
  // An order that failed or was refused in an earlier pass is skipped AS A UNIT: its later shipments
  // must not be journaled past its stuck earlier one (the old single window failed whole orders).
  const excludedOrderIds = new Set<string>()
  const unrecordedReturnOrders = mode === 'direct' ? await loadFullOrdersWithUnrecordedReturns(db) : []
  for (const order of unrecordedReturnOrders) {
    if (order.reportRefundIds.length === 0) continue
    await reportUncostedFullOrder(order.orderId, `Order ${orderName(order)} was refunded in full with its goods returned, by a refund that does not record what came back from the shipments still waiting for the daily batch. Their cost of goods sold was NOT journaled, so that returned goods are not booked as sold. If some dispatched goods did not come back, book their cost to COGS by journal.`, order.reportRefundIds)
  }
  for (const order of mode === 'direct' ? await loadOrdersNeitherPassCosts(db) : []) {
    await reportUncostedFullOrder(order.orderId, `Order ${orderName(order)} was refunded in full (and may since have stopped being) and still carries its inventory allocation stamp but not its revenue deferral stamp, so no daily batch pass takes its dispatched shipments. Their cost of goods sold was NOT journaled. Check what left and did not come back, and book its cost to COGS by journal.`, [])
  }
  const groupBStartedAt = Date.now()
  let bPasses = 0
  const hasMoreBeforeThisGroup = result.hasMore.groupB
  let bAccepted = 0
  for (;;) {
  const passLimit = batchLimit - bAccepted
  if (passLimit <= 0) break
  let nextPass = false
  bPasses++
  groupBSkip: try {
    // o3d-4ajo: Postgres frees a session lock the instant its connection dies,
    // so from that moment another batch — or a refund, which shares this domain
    // — can start while we are still writing. Stop instead.
    batchLock.assertHeld('Group B (shipment revenue + COGS)')
    if (lockBlocked) {
      if (mode === 'paid') await reportLockBlocksRun('B', lockDate)
      break groupBSkip
    }
    const bPostedGroups: Array<{ date: string; movedFromLockedDays: string[] }> = []
    const lateCostNotApplied: string[] = []
    let passWindowHasMore = false
    let passSkippedShipmentIds: string[] = []
    let passSkippedOrderIds: string[] = []
    const groupBCount = await db.$transaction(async (tx) => {
      // o3d-c08y r2 (Codex HIGH): PROBE -> LOCK -> READ. This window's ids are read first, every cost
      // layer their data references is locked, and only then is the data itself read — under those
      // locks. Reading the snapshots first and locking afterwards let a landed-cost revaluation commit
      // a negative basis in between and be posted from the stale positive copy (measured; see
      // lib/domain/accounting/daily-batch-group-b-lock.ts). The same read also REVALIDATES status: a
      // shipment that stopped qualifying while we waited for the lock is simply not returned.
      const candidateWindow = takeDailyBatchWindow(await tx.shipment.findMany({
        where: excludedShipmentIds.size > 0 || unrecordedReturnOrders.length > 0
          ? { AND: [groupBShipmentWhere(mode), { id: { notIn: [...excludedShipmentIds] } }, { orderId: { notIn: [...excludedOrderIds, ...unrecordedReturnOrders.map((order) => order.orderId)] } }] }
          : groupBShipmentWhere(mode),
        select: { id: true, orderId: true, createdAt: true, shippedAt: true, order: { select: { revenueDeferredDate: true, unearnedRevenueAmount: true, paidAt: true, refundStatus: true } }, lines: { select: { costLayerSnapshot: true } } },
        orderBy: { createdAt: 'asc' },
        take: passLimit + 1,
      }), passLimit)
      result.hasMore.groupB = hasMoreBeforeThisGroup || candidateWindow.hasMore
      passWindowHasMore = candidateWindow.hasMore
      const windowShipmentIds = candidateWindow.rows.map((row) => row.id)
      // The where-clause already splits the passes by the order's deferral stamp; restating it on the probe rows means a pass
      // with nothing of its own takes no lock and reads nothing (the stamp is only written by Group A1, under this lock).
      candidateWindow.rows = candidateWindow.rows.filter((row) => groupBShipmentBelongsToPass(mode, row))
      if (candidateWindow.rows.length === 0) {
        passSkippedShipmentIds = windowShipmentIds
        passSkippedOrderIds = [...new Set(candidateWindow.rows.map((row) => row.orderId))]
        return 0
      }
      const candidateShipmentIds = candidateWindow.rows.map((row) => row.id)
      // Row-lock every order this window journals, in id order and BEFORE the cost-layer locks (the order every other
      // writer in this domain uses, so no cycle). A refund stages its unearned reversal, which can sweep the whole
      // remaining deferral, under the same lock; without it the two could each read the other's uncommitted state and
      // both debit Unearned for the same remainder. Everything below (shipments, refunds, reversal rows) is read after
      // the lock, so a refund that committed first is seen and one that comes later waits for this transaction.
      await lockSalesOrders(tx, [...new Set(candidateWindow.rows.map((row) => row.orderId))].sort())
      const lockedCostLayerIds = await lockCostLayersForGroupBWindow(tx, { candidates: candidateWindow.rows })

      const shipmentRows = await tx.shipment.findMany({
        where: { ...groupBShipmentWhere(mode), id: { in: candidateShipmentIds } },
        select: {
          id: true,
          orderId: true,
          warehouseId: true,
          createdAt: true,
          // An order with nothing to ship: this record releases the whole open deferral.
          releaseOnly: true,
          // ACC-H11: the day the goods left, which dates the journal.
          shippedAt: true,
          cogsBatchAmount: true,
          // A late landed cost on these units while the shipment was un-journaled: the share Group B credits to Transit.
          lateCostShares: true,
          lines: {
            select: {
              id: true,
              lineId: true,
              productId: true,
              qty: true,
              costLayerSnapshot: true,
              line: {
                select: { id: true, productId: true, qty: true, totalBase: true, warrantyReplacement: true },
              },
            },
          },
          order: {
            select: {
              orderNumber: true,
              externalOrderNumber: true,
              status: true,
              refundStatus: true,
              // ACC-H11: Group B never dates a journal before the payment that created the deferral it draws on.
              paidAt: true,
              // unpaid-invoice deferral: or, for a deferral made from the invoice (unpaid order), before the invoice's document day.
              revenueDeferralBasis: true,
              revenueDeferralEventAt: true,
              // Unpaid-invoice deferral: what an unwind (invoice deleted or voided) already took back out of Unearned Revenue.
              revenueDeferralUnwoundAmount: true,
              totalBase: true,
              unearnedRevenueAmount: true,
              // ACC-H12: an order with no deferral stamp is on the COGS-on-shipment path, and the revenue share
              // its shipments record is sized from the same figure Group A1 will later defer.
              revenueDeferredDate: true,
              fxRateToBase: true,
              subtotalBase: true,
              shippingBase: true,
              discountAmount: true,
              pricesIncludeVat: true,
              taxRatePercent: true,
              shoppingLinks: { select: { connector: true, handLinked: true } },
              refunds: { where: { deletedAt: null }, select: { id: true, totalBase: true, totalsBasis: true, refundedAt: true, lines: { select: { totalBase: true, lineKind: true, salesOrderLine: { select: { giftCard: true } } } } } },
              lines: {
                select: {
                  id: true,
                  productId: true,
                  qty: true,
                  totalBase: true,
                  giftCard: true,
                  taxRate: { select: { rate: true } },
                  // o3d-kouj: the recipe this line was allocated from. Group B's per-line component
                  // requirements decide which shipped component units belong to which sales line, and
                  // the basis it relieves was recorded in exactly those units at dispatch.
                  fulfillmentRequirements: true,
                },
              },
              shipments: {
                select: {
                  id: true,
                  status: true,
                  shipmentJournalDate: true,
                  revenueRecognizedAmount: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      })

      // The where-clause already splits the two passes by the order's deferral stamp; this restates it on the rows read,
      // so a pass can never process the other pass's shipment (the stamp is only ever written by Group A1, under this lock).
      const shipments = shipmentRows.filter((shipment) => groupBShipmentBelongsToPass(mode, shipment))

      if (shipments.length === 0) {
        passSkippedShipmentIds = windowShipmentIds
        passSkippedOrderIds = [...new Set(candidateWindow.rows.map((row) => row.orderId))]
        return 0
      }

      const layerDecrements = new Map<string, number>()
      // `warrantyCogs`: the part of `cogs` that belongs to warranty replacement lines (booked to the warranty account, not COGS). 0 on every order that has none.
      const shipmentResults = new Map<string, { revenue: number; cogs: number; warrantyCogs: number }>()
      const shipmentSnapshots = new Map<string, CostLayerSnapshotEntry[]>()
      const shipmentsByOrder = new Map<string, typeof shipments>()
      const orderIds = Array.from(new Set(shipments.map((shipment) => shipment.orderId)))
      // Orders on their last shipment with nothing left to ship: that shipment closes the order's Allocated balance.
      const closingShipmentByOrder = new Map<string, string>()

      const [orderAllocations, priorShipmentLines, priorRefundLines] = await Promise.all([
        tx.orderAllocation.findMany({
          where: { orderId: { in: orderIds } },
          select: {
            id: true,
            orderId: true,
            lineId: true,
            productId: true,
            warehouseId: true,
            costLayerSnapshot: true,
          },
        }),
        tx.shipmentLine.findMany({
          where: {
            shipment: {
              orderId: { in: orderIds },
              shipmentJournalDate: { not: null },
              // ACC-H12: units a direct-to-Inventory shipment costed never drew on an allocation pin (Group A2
              // pins only what is still to ship), so they must not relieve one here.
              cogsRelievedFromInventoryAt: null,
            },
          },
          select: {
            costLayerSnapshot: true,
          },
        }),
        tx.salesOrderRefundLine.findMany({
          where: {
            refund: {
              orderId: { in: orderIds },
              deletedAt: null,
            },
          },
          select: {
            costLayerSnapshot: true,
            bookedUnshippedQty: true,
            salesOrderLineId: true,
            productId: true,
            refund: { select: { orderId: true } },
          },
        }),
      ])

      // o3d-c08y r2: the locks were taken above, BEFORE any of this was read. What is asserted here is
      // the closure that makes that sound — everything just loaded stays inside the locked set, so no
      // value below can still be changed by a concurrent revaluation. A miss skips the window with a
      // named error rather than posting from a value that may already be stale.
      assertGroupBSnapshotsWereLocked(lockedCostLayerIds, [
        { what: 'the shipment lines it would post', rows: shipments.flatMap((shipment) => shipment.lines) },
        { what: 'the order allocations it would consume from', rows: orderAllocations },
        { what: 'the already-journaled shipment lines it nets against', rows: priorShipmentLines },
        { what: 'the refund lines it nets against', rows: priorRefundLines },
      ])
      const graph = await loadFulfillmentProductGraph(
        tx,
        Array.from(new Set(
          shipments.flatMap((shipment) => (
            shipment.order.lines.map((line) => line.productId).filter((value): value is string => !!value)
          )),
        )),
      )

      // --- scjz.68: refund-reversal-aware deferred-revenue true-up inputs ---
      // (1) posted UNEARNED_REV_REVERSAL per order — deferred revenue a refund credit
      //     note already took out of the unearned account, which the true-up must not
      //     recognize again; (2) for PARTIALLY_REFUNDED orders, the per-line coverage
      //     used to decide whether the order is fully shipped net of refunds.
      const allocationById = new Map(orderAllocations.map((allocation) => [allocation.id, allocation]))
      const partialOrderIds = new Set(
        shipments.filter((shipment) => shipment.order.refundStatus === 'PARTIAL').map((shipment) => shipment.orderId),
      )

      // soft-delete exception (ledger cascade): includes soft-deleted refunds on purpose, their credit-note and reversal rows are still in the ledger and must be netted.
      const refunds = await tx.salesOrderRefund.findMany({
        where: { orderId: { in: orderIds } },
        select: { id: true, orderId: true, unearnedReversedAmount: true, accountingRetryRequired: true, reversalStagingState: true, deletedAt: true },
      })
      // o3d-fk9py: a refund whose journal was only shadowed (never sent) is not proof the reversal reached the ledger.
      const shadowedRefundIds = new Set(
        refunds.length === 0 ? [] : (await findDurableShadowRecords(tx, 'xero', [{ subjectType: 'SalesOrderRefund', exactIds: refunds.map((refund) => refund.id), operations: ['inventory.journals'] }])).map((record) => record.subjectId),
      )
      const refundsByOrder = new Map<string, Array<(typeof refunds)[number] & { shadowed: boolean }>>()
      for (const refund of refunds) refundsByOrder.set(refund.orderId, [...(refundsByOrder.get(refund.orderId) ?? []), { ...refund, shadowed: shadowedRefundIds.has(refund.id) }])
      const refundIdToOrderId = new Map(refunds.map((refund) => [refund.id, refund.orderId]))
      // o3d-3la07 (M5, D3: REPORT-ONLY). The netting below still sums exactly the PENDING / PROCESSING /
      // SYNCED rows it always did (`countedUnearnedReversalRows`); the read is widened by the CANCELLED
      // rows that may have reached the ledger so the per-order warning can name them. No arithmetic moves.
      const reversalSyncs = await tx.accountingSyncLog.findMany({
        where: {
          AND: [
            { connector: 'xero', type: 'UNEARNED_REV_REVERSAL' },
            UNEARNED_REVERSAL_NETTING_WHERE,
            {
              OR: [
                { referenceType: 'SalesOrder', referenceId: { in: orderIds } },
                { referenceType: 'SalesOrderRefund', referenceId: { in: refunds.map((refund) => refund.id) } },
              ],
            },
          ],
        },
        select: { id: true, referenceType: true, referenceId: true, payload: true, payloadAccountNets: true, ...LEDGER_STANDING_SELECT },
      })
      const reversalSyncsByOrder = new Map<string, Array<{ payload: unknown; payloadAccountNets?: unknown; refundId?: string | null }>>()
      const reversalStandingRowsByOrder = new Map<string, UnearnedReversalSyncRow[]>()
      for (const sync of reversalSyncs) {
        const targetOrderId = sync.referenceType === 'SalesOrder'
          ? sync.referenceId
          : refundIdToOrderId.get(sync.referenceId)
        if (!targetOrderId) continue
        const allRows = reversalStandingRowsByOrder.get(targetOrderId) ?? []
        allRows.push(sync)
        reversalStandingRowsByOrder.set(targetOrderId, allRows)
      }
      for (const [targetOrderId, allRows] of reversalStandingRowsByOrder) {
        reversalSyncsByOrder.set(
          targetOrderId,
          countedUnearnedReversalRows(allRows).map((sync) => ({
            payload: sync.payload,
            payloadAccountNets: sync.payloadAccountNets,
            refundId: sync.referenceType === 'SalesOrderRefund' ? sync.referenceId : null,
          })),
        )
      }

      const shippedRowsByOrder = new Map<string, Array<{ lineId: string; productId: string; qty: number }>>()
      {
        const dispatchedShipmentLines = await tx.shipmentLine.findMany({
          where: { shipment: { orderId: { in: orderIds }, status: 'SHIPPED' } },
          select: { lineId: true, productId: true, qty: true, shipment: { select: { orderId: true } } },
        })
        for (const line of dispatchedShipmentLines) {
          if (!line.productId) continue
          const rows = shippedRowsByOrder.get(line.shipment.orderId) ?? []
          rows.push({ lineId: line.lineId, productId: line.productId, qty: Number(line.qty) })
          shippedRowsByOrder.set(line.shipment.orderId, rows)
        }
      }

      const allocationAvailability = buildAllocationAvailability(orderAllocations, priorShipmentLines, priorRefundLines)

      // What Group A2 debited for each shipment's units, read from the committed allocation entries under the locks held
      // here, only for a shipment carrying a late landed cost (see group-b-late-cost-transit.ts). A private copy of the
      // availability, consumed shipment by shipment in the order they are processed.
      const a2BasisAvailability = new Map<string, CostLayerSnapshotEntry[]>(
        [...allocationAvailability].map(([id, entries]) => [id, entries.map((entry) => ({ ...entry }))]),
      )
      const a2BasisByShipmentId = new Map<string, Decimal | null>()

      for (const shipment of shipments) {
        const existing = shipmentsByOrder.get(shipment.orderId) ?? []
        existing.push(shipment)
        shipmentsByOrder.set(shipment.orderId, existing)
      }

      for (const [orderId, orderShipments] of shipmentsByOrder) {
        const firstShipment = orderShipments[0]
        // Wrap per-order processing so a single order with a COGS gap
        // (e.g. cross-warehouse allocation mismatch, missing cost layers)
        // is skipped with an error log instead of aborting the entire
        // daily batch and rolling back every other order's revenue
        // recognition and COGS posting.
        try {
        const orderLayerDecrements = new Map<string, number>()
        const negativeBasisOrder = {
          orderId,
          orderRef: firstShipment.order.orderNumber ?? firstShipment.order.externalOrderNumber ?? orderId.slice(0, 8),
        }
        // ACC-H12: an order Group A1 has not deferred yet is costed on shipment (DR COGS / CR Inventory). Its
        // shipments still record their revenue share, sized from the figure A1 will store as the deferral, but
        // post no revenue leg: the invoice already put the revenue in Sales.
        const costedOnShipment = firstShipment.order.revenueDeferredDate === null
        // One whose full refund cleared the mark is never deferred again: nothing is left to hold back from a later deferral.
        const deferredBase = costedOnShipment
          ? (isDeferralMarkCleared(firstShipment.order) ? 0 : revenueDeferralAmount({ id: orderId, ...firstShipment.order }))
          : Number(firstShipment.order.unearnedRevenueAmount ?? firstShipment.order.totalBase)
        // Gift card lines take no share of the deferral (none of it is theirs).
        const bearingLines = revenueBearingLines(firstShipment.order.lines)
        const bearingLineIds = new Set(bearingLines.map((line) => line.id))
        const orderLineTotal = bearingLines.reduce((sum, line) => sum + Number(line.totalBase), 0)
        const requirementsByLine = new Map(
          firstShipment.order.lines
            .filter((line) => !!line.productId)
            .map((line) => [
              line.id,
              lineFulfillmentRequirements(line, graph).map((requirement) => ({
                productId: requirement.productId,
                factor: requirement.factor.toNumber(),
              })),
            ]),
        )
        const orderLineById = new Map(firstShipment.order.lines.map((line) => [line.id, line]))
        const recognizedPreviously = firstShipment.order.shipments.reduce((sum, shipment) => (
          shipment.shipmentJournalDate ? sum + Number(shipment.revenueRecognizedAmount ?? 0) : sum
        ), 0)
        // scjz.68: subtract deferred revenue a refund credit note already reversed
        // out of the unearned account so the true-up never re-recognizes it.
        // o3d-fk9py: plus what earlier refunds durably recorded that retention has since erased from the sync rows.
        const postedUnearnedReversal = round2(
          sumPostedUnearnedReversal(reversalSyncsByOrder.get(orderId) ?? [], settings.xero_unearned_revenue_account)
          + durableUnearnedReversalTopUp(reversalSyncsByOrder.get(orderId) ?? [], refundsByOrder.get(orderId) ?? [], settings.xero_unearned_revenue_account),
        )
        // o3d-oyur (Codex r2 HIGH): a counted reversal with no readable lines and no compaction summary moved an UNKNOWN amount.
        // The true-up (which recognises the whole remaining deferral) is withheld rather than risk debiting it twice.
        const unreadableUnearnedReversals = unreadableUnearnedReversalRows(reversalSyncsByOrder.get(orderId) ?? [])
        if (unreadableUnearnedReversals.length > 0) {
          await logActivity({
            entityType: 'SALES_ORDER',
            entityId: orderId,
            action: 'daily_batch_trueup_withheld_unreadable_unearned_reversal',
            tag: 'sync',
            level: 'WARNING',
            description: `Order ${firstShipment.order.orderNumber ?? firstShipment.order.externalOrderNumber ?? orderId.slice(0, 8)}: ${unreadableUnearnedReversals.length} UNEARNED_REV_REVERSAL row(s) have no readable lines and no preserved account summary, so how much unearned revenue a refund already reversed cannot be established. Its shipments were NOT journaled this run (no revenue, no COGS, no stamp) and will be retried once the reversal is readable; check the unearned revenue account.`,
            metadata: { orderId, unreadableCount: unreadableUnearnedReversals.length },
            resolveUser: false,
          }).catch(() => { /* a report that cannot be written must not change what the batch posts */ })
        }
        // o3d-3la07 (M5, D3): say which rows the netting rests on that are not ledger facts.
        const unearnedStanding = unearnedReversalStandingReport(reversalStandingRowsByOrder.get(orderId) ?? [], shadowedRefundIds)
        const unearnedReport = describeUnearnedReversalReport(
          firstShipment.order.orderNumber ?? firstShipment.order.externalOrderNumber ?? orderId.slice(0, 8),
          unearnedStanding,
        )
        if (unearnedReport) {
          await logActivity({
            entityType: 'SALES_ORDER',
            entityId: orderId,
            action: 'daily_batch_unearned_reversal_netting_unproven',
            tag: 'sync',
            level: 'WARNING',
            description: unearnedReport,
            metadata: { orderId, ...unearnedStanding },
            resolveUser: false,
          }).catch(() => { /* a report that cannot be written must not change what the batch posts */ })
        }
        // o3d-oyur (Codex r3): an unreadable counted reversal means the figure is unknown, so this order's shipments are NOT processed at
        // all this run: no revenue, no COGS, no stamp. Nothing is published for them (results, snapshots and layer decrements are only
        // recorded further down), so shipmentJournalDate stays null and a later run picks them up once the reversal is readable, exactly
        // once. Recognising 0 and stamping the shipment journaled would strand the deferral for good.
        if (unreadableUnearnedReversals.length > 0) continue
        // Owner decision C (replaces the M5 report-only behaviour for these rows): an order whose netting COUNTS an operator-asserted
        // reversal that nobody has confirmed in the ledger is HELD OUT, the same way as an unreadable one. Resumes on the first run
        // after an operator confirms the journal (app/actions/accounting-journal-confirmation.ts).
        const orderStandingRows = reversalStandingRowsByOrder.get(orderId) ?? []
        const heldOutAsserted = heldOutAssertedUnearnedRows(
          orderStandingRows,
          await loadConfirmedJournalIds(tx, unearnedStanding.assertedCounted),
          settings.xero_unearned_revenue_account,
        )
        if (heldOutAsserted.length > 0) {
          await logActivity({
            entityType: 'SALES_ORDER',
            entityId: orderId,
            action: 'daily_batch_trueup_held_out_asserted_unearned_reversal',
            tag: 'sync',
            level: 'WARNING',
            description: describeHeldOutAssertedUnearned(
              firstShipment.order.orderNumber ?? firstShipment.order.externalOrderNumber ?? orderId.slice(0, 8),
              heldOutAsserted,
            ),
            metadata: { orderId, heldOutSyncLogIds: heldOutAsserted.map((row) => row.id) },
            resolveUser: false,
          }).catch(() => { /* a report that cannot be written must not change what the batch posts */ })
          continue
        }
        const remainingDeferred = round2(Math.max(0, deferredBase - recognizedPreviously - postedUnearnedReversal - Number(firstShipment.order.revenueDeferralUnwoundAmount ?? 0)))
        let runningRevenue = 0

        // scjz.68: a fully-shipped terminal order trues up the remainder; a
        // PARTIALLY_REFUNDED order may too, but only once every shippable line is
        // shipped net of refunds. Either way hold the true-up until this batch holds
        // the order's final dispatched-but-unjournaled shipment, so a batch-window
        // split cannot recognize a later shipment's revenue early.
        let isTrueUpEligible = isFullyShippedTerminalStatus(firstShipment.order.status) && firstShipment.order.refundStatus !== 'PARTIAL'
        if (!isTrueUpEligible && firstShipment.order.refundStatus === 'PARTIAL') {
          const combinedCoverageByLine = calculateCoverageByLine(requirementsByLine, [
            ...(shippedRowsByOrder.get(orderId) ?? []),
            ...refundedUnshippedRows({
              orderId,
              refundLines: priorRefundLines,
              orderLines: firstShipment.order.lines,
              requirementsByLine,
              shippedRows: shippedRowsByOrder.get(orderId) ?? [],
              allocationById,
            }),
          ])
          isTrueUpEligible = isFullyShippedNetOfRefunds(
            firstShipment.order.lines
              // A service or fee line never ships, so it cannot be what the true-up waits for.
              .filter((line) => !!line.productId && graph.get(line.productId)?.type !== 'NON_INVENTORY')
              .map((line) => ({
                orderedQty: Number(line.qty),
                coveredQty: combinedCoverageByLine.get(line.id) ?? 0,
              })),
          )
        }
        if (isTrueUpEligible) {
          isTrueUpEligible = batchContainsFinalUnjournaledShipment(
            firstShipment.order.shipments.filter((shipment) => shipment.status === 'SHIPPED'),
            new Set(orderShipments.map((shipment) => shipment.id)),
          )
        }
        const closingCoverageByLine = calculateCoverageByLine(requirementsByLine, [
          ...(shippedRowsByOrder.get(orderId) ?? []),
          ...refundedUnshippedRows({
            orderId,
            refundLines: priorRefundLines,
            orderLines: firstShipment.order.lines,
            requirementsByLine,
            shippedRows: shippedRowsByOrder.get(orderId) ?? [],
            allocationById,
          }),
        ])
        // A line that never ships (a service or fee) holds no stock and nothing to wait for.
        const nothingLeftToShip = isFullyShippedNetOfRefunds(
          firstShipment.order.lines
            .filter((line) => !!line.productId && graph.get(line.productId)?.type !== 'NON_INVENTORY')
            .map((line) => ({ orderedQty: Number(line.qty), coveredQty: closingCoverageByLine.get(line.id) ?? 0 })),
        ) && batchContainsFinalUnjournaledShipment(
          firstShipment.order.shipments.filter((shipment) => shipment.status === 'SHIPPED'),
          new Set(orderShipments.map((shipment) => shipment.id)),
        )
        // Nothing will ever ship on such an order (a partial refund included), so whatever is still deferred is released now.
        if (orderShipments.some((shipment) => shipment.releaseOnly)) isTrueUpEligible = true

        for (let index = 0; index < orderShipments.length; index++) {
          const shipment = orderShipments[index]
          const shippedCoverageByLine = calculateCoverageByLine(
            requirementsByLine,
            shipment.lines.map((line) => ({
              lineId: line.lineId,
              productId: line.productId,
              qty: Number(line.qty),
            })),
          )
          const shipmentLineValue = [...shippedCoverageByLine.entries()].reduce((sum, [lineId, coveredQty]) => {
            const line = orderLineById.get(lineId)
            const lineQty = Number(line?.qty ?? 0)
            if (!line || lineQty <= 0 || coveredQty <= 0 || !bearingLineIds.has(lineId)) return sum
            return sum + (Number(line.totalBase) * Math.min(coveredQty, lineQty)) / lineQty
          }, 0)

          const proportionalRevenue = orderLineTotal > 0
            ? round2((shipmentLineValue / orderLineTotal) * deferredBase)
            : 0
          const revenueProportion = recognizeShipmentRevenue({
            proportionalRevenue,
            remainingDeferred,
            runningRevenue,
            isFinalShipmentOfFullyShippedTerminalOrder:
              isTrueUpEligible && index === orderShipments.length - 1,
          })

          // COGS: prefer immutable shipment-line snapshots when present.
          // This ensures retrospective landed-cost updates flow through
          // stored shipment COGS without re-consuming inventory.
          const recordedCost = precomputedShipmentCost(shipment)
          const { lineEntries: shipmentSnapshotsForLines, hasPrecomputedSnapshots, cogs: precomputedCogs } = recordedCost
          const precomputedCogsNumber = precomputedCogs.toNumber()
          if (shipment.order.revenueDeferredDate !== null) {
            const basis = a2PostedBasisForShipment({
              warehouseId: shipment.warehouseId,
              lines: shipment.lines,
              allocations: orderAllocations,
              availability: a2BasisAvailability,
            })
            if (parseLateCostShares(shipment.lateCostShares).length > 0) a2BasisByShipmentId.set(shipment.id, basis)
          }
          // o3d-sidy: before anything is accumulated, so a refusal leaves nothing behind.
          assertPrecomputedShipmentCostPostable(negativeBasisOrder, shipment, recordedCost)

          // If no pre-computed COGS and no snapshots, fall back to the
          // legacy allocation-based consumption path for backward compat.
          if (!hasPrecomputedSnapshots && precomputedCogs.lte(0)) {
            const shipmentCostSnapshot = takeLegacyShipmentCost(shipment, orderAllocations, allocationAvailability)

            // o3d-sidy: the allocation snapshots are rewritten in place by the same revaluation.
            refuseNegativeBasisShipmentCogs(negativeBasisOrder, shipment.id, shipmentCostSnapshot)

            for (const entry of shipmentCostSnapshot) {
              orderLayerDecrements.set(
                entry.costLayerId,
                (orderLayerDecrements.get(entry.costLayerId) ?? 0) + toDecimal(entry.qty).toNumber(),
              )
            }

            const legacyCogs = roundQuantity(sumCostLayerSnapshot(shipmentCostSnapshot), 2)
            const legacyCogsNumber = legacyCogs.toNumber()
            runningRevenue += revenueProportion
            shipmentResults.set(shipment.id, {
              revenue: revenueProportion,
              cogs: legacyCogsNumber,
              warrantyCogs: warrantyCostOfShipment(legacyCogsNumber, shipment.lines.map((sl) => ({ warranty: sl.line?.warrantyReplacement === true, cost: roundQuantity(sumCostLayerSnapshot(shipmentCostSnapshot.filter((entry) => entry.shipmentLineId === sl.id)), 6).toNumber(), qty: Number(sl.qty) }))),
            })
            for (const sl of shipment.lines) {
              shipmentSnapshots.set(
                sl.id,
                shipmentCostSnapshot.filter((entry) => entry.shipmentLineId === sl.id),
              )
            }
          } else {
            // Pre-computed path — snapshots already stored on shipment lines
            runningRevenue += revenueProportion
            shipmentResults.set(shipment.id, {
              revenue: revenueProportion,
              cogs: precomputedCogsNumber,
              warrantyCogs: warrantyCostOfShipment(precomputedCogsNumber, shipment.lines.map((sl, lineIndex) => ({ warranty: sl.line?.warrantyReplacement === true, cost: roundQuantity(sumCostLayerSnapshot(shipmentSnapshotsForLines[lineIndex] ?? []), 6).toNumber(), qty: Number(sl.qty) }))),
            })
            // Snapshots are already on the shipment lines — no need to
            // write them again or track layerDecrements (already consumed)
          }
        }
        // Only publish legacy FIFO decrements after the whole order succeeds.
        // Failed orders keep shipmentJournalDate null and must not mutate layer
        // balances before their next retry.
        if (nothingLeftToShip && !costedOnShipment) closingShipmentByOrder.set(orderId, orderShipments[orderShipments.length - 1].id)
        for (const [layerId, decrement] of orderLayerDecrements) {
          layerDecrements.set(layerId, (layerDecrements.get(layerId) ?? 0) + decrement)
        }
        } catch (orderError) {
          // Per-order failure: skip this order, log the error, continue
          // with remaining orders so the batch isn't blocked by one bad order.
          const orderRef = firstShipment.order.orderNumber ?? firstShipment.order.externalOrderNumber ?? orderId.slice(0, 8)
          // o3d-sidy: a negative-basis refusal is reported with the others at the end of the run —
          // first in the errors and as an ERROR activity entry. See NegativeCostBasisRefusal.
          if (orderError instanceof NegativeCostBasisRefusal) negativeBasisRefusals.push(orderError)
          else result.errors.push(`Group B order ${orderRef}: ${String(orderError)}`)
          // Remove any partially-accumulated results for this order's shipments
          for (const s of orderShipments) {
            const sr = shipmentResults.get(s.id)
            if (sr) {
              shipmentResults.delete(s.id)
            }
            for (const sl of s.lines) shipmentSnapshots.delete(sl.id)
          }
        }
      }

      const processedShipmentCount = shipmentResults.size
      passSkippedShipmentIds = windowShipmentIds.filter((id) => !shipmentResults.has(id))
      passSkippedOrderIds = [...new Set(candidateWindow.rows.filter((row) => !shipmentResults.has(row.id)).map((row) => row.orderId))]

      // ACC-H11: ONE JOURNAL PER EVENT DATE. A shipment is dated the later of the day it shipped and the
      // day its order was paid (Group B waits for the deferral, and cannot recognise revenue before the
      // payment that created the Unearned Revenue it draws on). Revenue and COGS of one shipment share
      // that date. Each date is its own journal with its own reference, the identity the stamps carry.
      const processedShipments = shipments.filter((shipment) => shipmentResults.has(shipment.id))
      // unpaid-invoice deferral: the deferral's own day (`deferralAnchorDay`): the payment day, as before, unless the order was deferred
      // from its invoice, when it is the invoice's document day and a later payment does not move the release.
      const groupBDay = (shipment: (typeof shipments)[number]): string | null => laterDay(
        businessDay(shipment.shippedAt ?? shipment.createdAt),
        deferralAnchorDay(shipment.order),
      )
      // ACC-H12: a shipment of an order that is not deferred yet is costed on its own journal, dated the day the
      // goods left (there is no payment to wait for), so its group never mixes with the ordinary ones.
      const isCostedOnShipment = (shipment: (typeof shipments)[number]): boolean => shipment.order.revenueDeferredDate === null
      const bDated = groupByPostingDate(processedShipments.filter((shipment) => !isCostedOnShipment(shipment)), groupBDay, dateContext)
      const bDatedDirect = groupByPostingDate(
        processedShipments.filter(isCostedOnShipment),
        (shipment) => businessDay(shipment.shippedAt ?? shipment.createdAt),
        dateContext,
      )
      if (bDated.deferred.length > 0 || bDatedDirect.deferred.length > 0) throw new Error('Group B: a shipment has no open posting day although the lock-blocks-run check passed')
      const bGroups = [
        ...bDated.groups.map((group) => ({ ...group, costedOnShipment: false })),
        ...bDatedDirect.groups.map((group) => ({ ...group, costedOnShipment: true })),
      ]
      // o3d-hqvrp.32: stock that came back from these shipments before they were journaled has no COGS
      // reversal of its own (refund staging only reads journaled shipments), so it is booked here, in the
      // same journal: DR Inventory / CR COGS. Booked per source shipment, capped by that shipment's COGS.
      const batchShipmentCogs: Array<{ shipmentId: string; orderId: string; cogs: number }> = []
      for (const shipment of shipments) {
        const shipmentResult = shipmentResults.get(shipment.id)
        if (shipmentResult) batchShipmentCogs.push({ shipmentId: shipment.id, orderId: shipment.orderId, cogs: shipmentResult.cogs })
      }
      const unjournaledReturnCredits = await loadUnjournaledReturnCredits(tx, batchShipmentCogs)

      const returnCreditsToRecord: Array<{ credit: (typeof unjournaledReturnCredits)[number]; date: string; warrantyPart: Decimal }> = []
      const bJournalByShipmentId = new Map<string, { referenceId: string; syncLogId: string | null; date: string; costedOnShipment: boolean }>()
      const lateCostSplitByShipmentId = new Map<string, ReturnType<typeof splitShipmentCogsForLateCost>>()
      // A late landed cost on sold units while a shipment was un-journaled: its share leaves Stock in Transit.
      for (const group of bGroups) {
        for (const shipment of group.rows) {
          lateCostSplitByShipmentId.set(shipment.id, splitShipmentCogsForLateCost({
            cogs: shipmentResults.get(shipment.id)!.cogs,
            transit: lateCostTransitTotal(parseLateCostShares(shipment.lateCostShares)),
            a2PostedBasis: a2BasisByShipmentId.get(shipment.id) ?? null,
            costedOnShipment: group.costedOnShipment,
            transitAccountMapped: Boolean(settings.xero_transit_account?.trim()),
          }))
        }
      }
      // The last shipment of a finished order relieves the order's whole open Allocated balance, not just its own cost,
      // and the difference goes to Inventory. It adds to any late landed cost restore on the same shipment.
      const closing = [...closingShipmentByOrder].filter(([, shipmentId]) => lateCostSplitByShipmentId.has(shipmentId))
      const openBalances = await openAllocatedBalancesForClosing(tx, closing.map(([orderId, closingShipmentId]) => {
        const batchShipmentIds = new Set((shipmentsByOrder.get(orderId) ?? []).map((shipment) => shipment.id).filter((id) => shipmentResults.has(id)))
        return {
          orderId,
          batchShipmentIds,
          otherBatchRelief: [...batchShipmentIds].filter((id) => id !== closingShipmentId)
            .reduce((sum, id) => addMoney(sum, lateCostSplitByShipmentId.get(id)!.relief), toDecimal(0)),
          closingRelief: lateCostSplitByShipmentId.get(closingShipmentId)!.relief,
        }
      }), { activeConnector: XERO_CONNECTOR, allocatedInventoryAccount: settings.xero_allocated_inventory_account })
      for (const [orderId, closingShipmentId] of closing) {
        const open = openBalances.get(orderId)
        if (open === undefined) continue
        const split = lateCostSplitByShipmentId.get(closingShipmentId)!
        lateCostSplitByShipmentId.set(closingShipmentId, {
          relief: open,
          transit: split.transit,
          inventoryRestore: split.inventoryRestore.add(open).sub(split.relief),
        })
      }
      for (const group of bGroups) {
        let groupRevenueRaw = 0
        let groupCogs = toDecimal(0)
        let groupWarrantyCogs = toDecimal(0)
        let groupRelief = toDecimal(0)
        let groupTransit = toDecimal(0)
        let groupInventoryRestore = toDecimal(0)
        let groupHasLateCost = false
        for (const shipment of group.rows) {
          const shipmentResult = shipmentResults.get(shipment.id)!
          groupRevenueRaw += shipmentResult.revenue
          groupCogs = addMoney(groupCogs, shipmentResult.cogs)
          groupWarrantyCogs = addMoney(groupWarrantyCogs, shipmentResult.warrantyCogs)
          const split = lateCostSplitByShipmentId.get(shipment.id)!
          if (!split.transit.isZero()) groupHasLateCost = true
          groupRelief = addMoney(groupRelief, split.relief)
          groupTransit = addMoney(groupTransit, split.transit)
          groupInventoryRestore = addMoney(groupInventoryRestore, split.inventoryRestore)
        }
        const groupRevenue = round2(groupRevenueRaw)
        const groupCogsNumber = round2Decimal(groupCogs)
        // The warranty replacement part of the group's cost is debited to the warranty account, not COGS (the credit side is unchanged). Never above the group's COGS.
        const groupWarrantyNumber = Math.min(round2Decimal(groupWarrantyCogs), groupCogsNumber)
        const warrantyAccount = resolveWarrantyCostAccount(settings.xero_warranty_cost_account)
        const groupCount = group.rows.length
        const journalLines: JournalLinePayload[] = []

        // Revenue: the ordinary group moves it from Unearned to Sales. A costed-on-shipment group posts none (the
        // invoice already booked it to Sales); the share is still recorded on each shipment below.
        if (groupRevenue > 0 && !group.costedOnShipment) {
          journalLines.push(
            { accountCode: settings.xero_unearned_revenue_account, description: `Revenue recognition — ${groupCount} shipment(s)`, debit: groupRevenue },
            { accountCode: settings.xero_sales_account, description: `Revenue recognition — ${groupCount} shipment(s)`, credit: groupRevenue },
          )
        }

        // Closing a finished order can leave something to relieve where the shipments cost nothing.
        const groupReliefNumber = round2Decimal(groupRelief)
        const groupInventoryRestoreNumber = round2Decimal(groupInventoryRestore)
        if (groupCogsNumber > 0) {
          if (round2(groupCogsNumber - groupWarrantyNumber) > 0) journalLines.push({ accountCode: settings.xero_cogs_account, description: `COGS — ${groupCount} shipment(s)`, debit: round2(groupCogsNumber - groupWarrantyNumber) })
          if (groupWarrantyNumber > 0) journalLines.push({ accountCode: warrantyAccount, description: `Warranty replacement cost — ${groupCount} shipment(s)`, debit: groupWarrantyNumber, _warranty: true } as JournalLinePayload)
        }
        if (groupCogsNumber > 0 || groupReliefNumber > 0 || groupInventoryRestoreNumber !== 0) {
          // ACC-H12: units shipped before payment were never reclassified into Allocated Inventory, so there is
          // no allocated debit to relieve: the cost leaves Inventory directly.
          if (groupReliefNumber > 0) {
            journalLines.push({
              accountCode: group.costedOnShipment ? settings.xero_inventory_account : settings.xero_allocated_inventory_account,
              description: `COGS — ${groupCount} shipment(s)`,
              credit: groupReliefNumber,
            })
          }
          // Late landed cost on sold units of these un-journaled shipments: clear their share of Stock in Transit
          // (a decrease goes the other way), and give back to Inventory what Group A2 over-relieved by valuing the
          // units at the revalued cost. The same Inventory line carries the closing difference of a finished order.
          const groupTransitNumber = round2Decimal(groupTransit)
          if (groupTransitNumber !== 0) {
            journalLines.push(groupTransitNumber > 0
              ? { accountCode: settings.xero_transit_account, description: `Late landed cost on sold units — ${groupCount} shipment(s)`, credit: groupTransitNumber }
              : { accountCode: settings.xero_transit_account, description: `Late landed cost on sold units — ${groupCount} shipment(s)`, debit: -groupTransitNumber })
          }
          if (groupInventoryRestoreNumber !== 0) {
            const description = `${groupHasLateCost ? INVENTORY_CLOSING_WITH_LATE_COST_DESCRIPTION : INVENTORY_CLOSING_DESCRIPTION} — ${groupCount} shipment(s)`
            journalLines.push(groupInventoryRestoreNumber > 0
              ? { accountCode: settings.xero_inventory_account, description, debit: groupInventoryRestoreNumber }
              : { accountCode: settings.xero_inventory_account, description, credit: -groupInventoryRestoreNumber })
          }
          // o3d-hqvrp.32: stock returned before these shipments were journaled is credited in the journal of the
          // date its source shipment is journaled on, capped by that shipment's COGS (see unjournaled-return-cogs.ts).
          const groupShipmentIds = new Set(group.rows.map((shipment) => shipment.id))
          const groupReturnCredits = unjournaledReturnCredits.filter((credit) => groupShipmentIds.has(credit.shipmentId))
          const groupReturnTotal = round2Decimal(groupReturnCredits.reduce((sum, credit) => addMoney(sum, credit.amount), toDecimal(0)))
          if (groupReturnTotal > 0) {
            // A return of a warranty shipment hands its warranty share back to the warranty account (the shipment's own warranty / COGS ratio), the rest to COGS.
            let groupReturnWarranty = toDecimal(0)
            // The warranty part is the refund's own (the returned lines' cost), never the shipment's ratio.
            const warrantyPartOf = (credit: (typeof groupReturnCredits)[number]) => credit.warrantyAmount
            for (const credit of groupReturnCredits) groupReturnWarranty = addMoney(groupReturnWarranty, warrantyPartOf(credit))
            const returnWarrantyNumber = Math.min(round2Decimal(groupReturnWarranty), groupReturnTotal)
            journalLines.push({ accountCode: settings.xero_inventory_account, description: `Returned before journaled — ${groupCount} shipment(s)`, debit: groupReturnTotal })
            if (round2(groupReturnTotal - returnWarrantyNumber) > 0) journalLines.push({ accountCode: settings.xero_cogs_account, description: `Returned before journaled — ${groupCount} shipment(s)`, credit: round2(groupReturnTotal - returnWarrantyNumber) })
            if (returnWarrantyNumber > 0) journalLines.push({ accountCode: warrantyAccount, description: `Returned before journaled (warranty) — ${groupCount} shipment(s)`, credit: returnWarrantyNumber, _warranty: true } as JournalLinePayload)
            for (const credit of groupReturnCredits) returnCreditsToRecord.push({ credit, date: group.date, warrantyPart: warrantyPartOf(credit) })
          }
        }

        // o3d-0qoo: identity over the shipments that actually made it into this batch —
        // shipmentResults has already had failed orders' shipments removed, and the stamping
        // loop below skips exactly the same ones, so the digest input and the stamped set are
        // the same set by construction. Persisted per shipment rather than re-derived from
        // shipmentJournalDate, which is written later and can land on the next UTC day.
        const referenceId = buildDailyBatchReferenceId('B', group.date, group.rows.map((shipment) => shipment.id))

        // o3d-o97 r4: null unless a journal row was created AND it carried a CR Allocated Inventory
        // line. Both halves matter, and they are not the same guard: the log is skipped entirely when
        // the window produced no lines at all, and — separately — a window whose ROUNDED COGS total is
        // zero still raises a revenue-only journal that credits Allocated Inventory NOTHING, while
        // `allocatedReliefAmount` below is stamped on every member shipment regardless. Stamping the
        // id off `journalLines.length` alone would attribute a credit to a journal that does not
        // contain one, which is the same amount-implies-a-posting inference in a new place.
        let groupBSyncLogId: string | null = null
        if (journalLines.length > 0) {
          const createdLogId = await createPendingSyncLog(tx, {
            type: 'DAILY_BATCH_GROUP_B',
            referenceId,
            currency: baseCurrency,
            payload: {
              date: group.date,
              reference: `Shipment COGS ${group.date} ${referenceId.slice(-8)}`,
              narration: group.costedOnShipment
                ? `Daily shipment batch, shipped before payment: ${groupCount} shipment(s), COGS £${groupCogsNumber.toFixed(2)} relieved from Inventory (revenue already booked by the invoice)${lockedPeriodNarration(group.movedFromLockedDays, lockDate)}`
                : `Daily shipment batch: ${groupCount} shipment(s), revenue £${groupRevenue.toFixed(2)}, COGS £${groupCogsNumber.toFixed(2)}${lockedPeriodNarration(group.movedFromLockedDays, lockDate)}`,
              lines: journalLines,
              batchReferenceId: referenceId,
              batchDate: group.date,
              batchGroup: 'B',
              batchEntityCount: groupCount,
              splitBatch: result.hasMore.groupB,
              _postingMode: 'submitted',
            },
          }, undefined, 'shadow')
          if (groupCogsNumber > 0 || round2Decimal(groupRelief) > 0) groupBSyncLogId = createdLogId
        }
        for (const shipment of group.rows) {
          bJournalByShipmentId.set(shipment.id, { referenceId, syncLogId: groupBSyncLogId, date: group.date, costedOnShipment: group.costedOnShipment })
        }
        bPostedGroups.push({ date: group.date, movedFromLockedDays: group.movedFromLockedDays })
      }

      // Only mark shipments that were successfully processed. Failed
      // orders had their results removed from shipmentResults by the
      // per-order catch block — those shipments must remain untouched
      // (shipmentJournalDate stays null) so the next batch run retries.
      for (const shipment of shipments) {
        const resultForShipment = shipmentResults.get(shipment.id)
        if (!resultForShipment) continue // failed order — skip, leave retryable
        const journalForShipment = bJournalByShipmentId.get(shipment.id)!
        const referenceId = journalForShipment.referenceId
        const groupBSyncLogId = journalForShipment.syncLogId
        for (const line of shipment.lines) {
          const lineSnapshot = shipmentSnapshots.get(line.id)
          if (lineSnapshot) {
            await tx.shipmentLine.update({
              where: { id: line.id },
              data: {
                costLayerSnapshot: lineSnapshot as never,
              },
            })
          }
        }
        const shipmentJournalDate = new Date()
        const shipmentCostedOnShipment = journalForShipment.costedOnShipment
        const lateCostSplit = lateCostSplitByShipmentId.get(shipment.id)!
        await tx.shipment.update({
          where: { id: shipment.id },
          data: {
            shipmentJournalDate,
            shipmentJournalBatchRef: referenceId,
            cogsBatchAmount: resultForShipment.cogs,
            revenueRecognizedAmount: resultForShipment.revenue,
            // o3d-o97 r3: the CR Allocated Inventory this shipment's share of the journal above
            // raised — the same figure as the COGS debit, recorded once and never revalued.
            // `cogsBatchAmount` on the line above carries the same number TODAY and a different
            // one after the next landed-cost correction rewrites it in place.
            //
            // ACC-H12: a shipment costed straight out of Inventory raised NO relief of the Allocated Inventory
            // contra (A2 never debited it for these units), so it records £0 and names no journal. The refund
            // service reads a recorded zero as "relieved nothing", which is exactly right.
            allocatedReliefAmount: shipmentCostedOnShipment ? 0 : lateCostSplit.relief.toNumber(),
            // o3d-o97 r4: and WHICH journal raised it, on WHICH ledger, against WHICH account —
            // all null when no CR Allocated Inventory line was raised at all. The refund resolves
            // the id back to the row to read its STATUS, so a Group B journal still queued, or one
            // that ended CANCELLED, is never counted as relief the contra has already received.
            allocatedReliefSyncLogId: shipmentCostedOnShipment ? null : groupBSyncLogId,
            allocatedReliefConnector: !shipmentCostedOnShipment && groupBSyncLogId ? XERO_CONNECTOR : null,
            allocatedReliefAccountCode: !shipmentCostedOnShipment && groupBSyncLogId ? settings.xero_allocated_inventory_account : null,
            // ACC-H12: THE DURABLE MARKER, in the same statement as `shipmentJournalDate`. Group A2, Group B and the
            // refund service read it to tell these units from the ones that went through Allocated Inventory.
            ...(shipmentCostedOnShipment ? {
              cogsRelievedFromInventoryAt: shipmentJournalDate,
              cogsRelievedFromInventoryAmount: lateCostSplit.relief.toNumber(),
              cogsRelievedFromInventorySyncLogId: groupBSyncLogId,
            } : {}),
            // What this journal actually posted for a late landed cost on these units (never revalued): the lost-journal
            // rebuild reads only these.
            ...(lateCostSplit.transit.isZero() ? {} : { lateCostPostedTransitAmount: lateCostSplit.transit.toNumber() }),
            ...(lateCostSplit.inventoryRestore.isZero() ? {} : { lateCostPostedInventoryRestoreAmount: lateCostSplit.inventoryRestore.toNumber() }),
          },
        })
        // khdw: record this shipment's dispatch COGS in the COGS subledger ledger as
        // an immutable, correctly-dated row. The reconciliation reads the ledger (not
        // the live, revaluation-mutated cogsBatchAmount), so a same-window dispatch +
        // revaluation can't double-count. Idempotent per shipment.
        //
        // Dated on the JOURNAL's date (ACC-H11: the event day; before that, the run's date) — NOT on
        // shipmentJournalDate (o3d-0qoo r1, found by Codex). The GL journal above is posted under that
        // date, while the stamp is written with a later new Date(); on a midnight-crossing run the two
        // differ, and the subledger row would land a day after the journal whose value it records.
        // Reconciliation windows on journalDate, so that gap reads as a real one — and because this
        // upsert is first-write-wins and keyed per shipment, a row written on the wrong day can never be
        // corrected by a later run.
        await recordCogsSubledgerMovement(tx, {
          sourceType: 'DISPATCH',
          sourceRef: shipment.id,
          idempotencyKey: `dispatch:${shipment.id}`,
          // The COGS sub-ledger tracks the COGS account only (it is reconciled against that account's GL balance): the warranty share is debited to the warranty account.
          baseDelta: resultForShipment.cogs - resultForShipment.warrantyCogs,
          journalDate: journalForShipment.date,
        })
        // The Transit leg of the same journal (CR on an increase, DR on a decrease), dated with it. One sub-ledger row per
        // purchase order that funded the share: the transit schedule reads a row's source as a purchase order.
        if (!lateCostSplit.transit.isZero()) {
          for (const part of transitSharesByPurchaseOrder(parseLateCostShares(shipment.lateCostShares), lateCostSplit.transit)) {
            await recordTransitSubledgerMovement(tx, {
              sourceType: 'LANDED_COST_CONSUMED_OFFSET',
              sourceRef: part.purchaseOrderId,
              idempotencyKey: `dispatch-late-cost:${shipment.id}:${part.purchaseOrderId}`,
              baseDelta: part.amount.negated(),
              journalDate: journalForShipment.date,
            })
          }
        } else if (!lateCostTransitTotal(parseLateCostShares(shipment.lateCostShares)).isZero()) {
          lateCostNotApplied.push(shipment.id)
        }
      }

      // The reversal above is in a journal only when that journal's COGS is, and each refund is recorded once,
      // under the same transaction as the journal, dated with it. The same for a return-case booking.
      for (const { credit, date, warrantyPart } of returnCreditsToRecord) {
        await recordCogsSubledgerMovement(tx, {
          sourceType: credit.caseReceiptId ? 'RETURN_CASE' : 'REFUND_REVERSAL',
          sourceRef: credit.caseReceiptId ?? credit.refundId!,
          idempotencyKey: unjournaledCreditKey(credit),
          // The COGS sub-ledger tracks the COGS account only: the warranty share is booked elsewhere.
          baseDelta: credit.amount.sub(warrantyPart).negated(),
          journalDate: date,
        })
        if (credit.caseReceiptId) await recordCaseBatchCredit(tx, { caseReceiptId: credit.caseReceiptId, shipmentId: credit.shipmentId, amount: credit.amount })
      }

      for (const [layerId, decrement] of layerDecrements) {
        await tx.costLayer.update({
          where: { id: layerId },
          data: { remainingQty: { decrement } },
        })
      }

      // With the journal that books their full cost: returns held in transit that nothing has credited.
      await warnUncreditedInTransitReturns(tx, {
        journaled: processedShipments.map((shipment) => ({ id: shipment.id, orderId: shipment.orderId })),
        accounts: {
          cogs: settings.xero_cogs_account,
          inventory: settings.xero_inventory_account,
          transit: settings.xero_transit_account,
          warranty: resolveWarrantyCostAccount(settings.xero_warranty_cost_account),
        },
      })

      return processedShipmentCount
    }, GROUP_B_TX_OPTIONS)
    if (groupBCount > 0) {
      result.groupB += groupBCount
    }
    bAccepted += groupBCount
    for (const journal of bPostedGroups) await reportLockedPeriodMoves('B', journal.date, journal.movedFromLockedDays, lockDate)
    if (lateCostNotApplied.length > 0) {
      // A late landed cost was recorded on these shipments but their journal did not clear it from Stock in Transit
      // (no Transit account mapped, or the split would relieve a negative amount): the share stays in Transit.
      await logActivity({
        entityType: 'SYSTEM',
        action: 'daily_batch_group_b_late_cost_not_applied',
        tag: 'sync',
        level: 'WARNING',
        description: `Daily batch Group B journaled ${lateCostNotApplied.length} shipment(s) without clearing the late landed cost recorded on them from Stock in Transit (the Stock in Transit account is not mapped, or the share exceeds the shipment's cost). The share stays in Stock in Transit; clear it by journal.`,
        metadata: { shipmentIds: lateCostNotApplied.slice(0, 50), mode },
      })
    }
    // Another pass only when this one skipped something AND more candidates sit behind the window
    // (otherwise the window already held everything), and only while the exclusion list stays under
    // the cap (o3d-f3a8 L-2: Prisma's notIn fails above ~32,767 bind values).
    for (const id of passSkippedShipmentIds) excludedShipmentIds.add(id)
    for (const id of passSkippedOrderIds) excludedOrderIds.add(id)
    const wantsMore = passSkippedShipmentIds.length > 0 && passWindowHasMore
    // Stop when the pass skipped nothing new (nothing left to walk past), when the pass bound or the
    // exclusion cap is reached, or when the run budget is spent (loop head). A first pass that journaled
    // nothing still continues: that is exactly the starved-window case.
    nextPass = wantsMore && bPasses < DAILY_BATCH_MAX_GROUP_B_PASSES
      && excludedShipmentIds.size + excludedOrderIds.size < DAILY_BATCH_MAX_EXCLUDED_IDS
    if (wantsMore && !nextPass) {
      const heldMs = Date.now() - groupBStartedAt
      console.warn(`Group B (${mode}) stopped after ${bPasses} pass(es), ${heldMs} ms under the accounting lock; ${excludedShipmentIds.size} shipment(s) skipped this run, candidates remain for the next run`)
      await logActivity({
        entityType: 'SYSTEM',
        action: 'daily_batch_group_b_pass_bound_reached',
        tag: 'sync',
        level: 'WARNING',
        description: `Daily batch Group B (${mode}) made ${bPasses} pass(es) holding the accounting lock for ${heldMs} ms and stopped with candidates remaining (${excludedShipmentIds.size} shipment(s) skipped). The rest wait for the next run.`,
        metadata: { mode, passes: bPasses, lockHeldMs: heldMs, skippedShipments: excludedShipmentIds.size, skippedOrders: excludedOrderIds.size, journaled: bAccepted },
      })
    }
  } catch (e) {
    result.errors.push(`Group B error: ${String(e)}`)
  }
  if (!nextPass) break
  }
  }

  await runGroupB('direct')

  // --- Group A1: Revenue Deferral ---
  groupA1Skip: try {
    // o3d-4ajo: Postgres frees a session lock the instant its connection dies,
    // so from that moment another batch — or a refund, which shares this domain
    // — can start while we are still writing. Stop instead.
    batchLock.assertHeld('Group A1 (revenue deferral)')
    if (lockBlocked) {
      await reportLockBlocksRun('A1', lockDate)
      break groupA1Skip
    }
    // DELIBERATELY NOT the shared invoiced-revenue basis (lib/domain/sales/invoiced-revenue-basis.ts).
    // The reports count an order once it carries an invoice, paid or not, and accept a Xeroom-era
    // invoice number. This batch decides what IMS itself must post, so it needs a PAID order whose
    // invoice IMS posted (accountingInvoiceId). The two differ on purpose; do not unify them.
    const neverReleasable = await findNeverReleasableOrderIds(db, A1_PAID_ORDER_WHERE)
    const orderWindow = takeDailyBatchWindow(await db.salesOrder.findMany({
      where: neverReleasable.length > 0 ? { ...A1_PAID_ORDER_WHERE, id: { notIn: neverReleasable } } : A1_PAID_ORDER_WHERE,
      select: A1_ORDER_SELECT,
      orderBy: A1_PAID_ORDER_SELECTION_ORDER,
      take: batchLimit + 1,
    }), batchLimit)
    // unpaid-invoice deferral: with `xero_defer_unpaid_invoiced_revenue_enabled` on, the slots the paid window left are given to
    // UNPAID orders whose AUTHORISED invoice IMS posted at or after the switch went on (proved from the invoice's own
    // sync row), oldest invoice document day first. With the switch off this reads one setting and nothing else, so
    // the window, the journals and every stamp are what they were.
    const invoiceBasisSwitch = await readInvoiceBasisDeferralSwitch(db)
    const invoiceBasisProofs = new Map<string, InvoiceBasisProof>()
    let invoiceBasisHasMore = false
    if (invoiceBasisSwitch.on && orderWindow.rows.length < batchLimit) {
      // ISOLATED: a failure anywhere in the invoice-basis read is reported and only this part is skipped; the paid
      // orders already in the window are deferred exactly as with the switch off.
      try {
        const proofs = await findProvenInvoiceBasisCandidates(db, invoiceBasisSwitch.since)
        // An order already in the paid window is never also taken here (a payment landing between the two reads).
        const paidWindowIds = new Set(orderWindow.rows.map((row) => row.id))
        const provenIds = invoiceBasisIdsInBatchOrder(proofs).filter((id) => !paidWindowIds.has(id))
        const slots = batchLimit - orderWindow.rows.length
        const chosen = provenIds.slice(0, slots)
        const picked: Array<(typeof orderWindow.rows)[number]> = []
        if (chosen.length > 0) {
          // Re-read with the eligibility test as a WHERE: an order paid, cancelled or deferred since the probe is not returned.
          const rows = await db.salesOrder.findMany({ where: { ...UNPAID_INVOICE_BASIS_A1_WHERE, id: { in: chosen } }, select: A1_ORDER_SELECT })
          const byId = new Map(rows.map((row) => [row.id, row]))
          for (const id of chosen) {
            const row = byId.get(id)
            if (row) picked.push(row)
          }
        }
        for (const row of picked) {
          invoiceBasisProofs.set(row.id, proofs.get(row.id) as InvoiceBasisProof)
          orderWindow.rows.push(row)
        }
        invoiceBasisHasMore = provenIds.length > slots
      } catch (error) {
        invoiceBasisProofs.clear()
        result.errors.push(`Group A1 (unpaid invoices): the invoice-basis read failed and no unpaid order was deferred this run; paid orders were not affected: ${String(error)}`)
      }
    }
    const orders = orderWindow.rows.filter((order) => !a1AwaitsDirectCost(order, invoiceBasisProofs.has(order.id)))
    result.hasMore.groupA1 = orderWindow.hasMore || invoiceBasisHasMore
    // The day each order's deferral is dated: the payment day, or (INVOICE basis) the invoice's document day.
    const a1AnchorDay = (order: (typeof orders)[number] | undefined): string | null => {
      if (!order) return null
      const proof = invoiceBasisProofs.get(order.id)
      return proof ? deferralAnchorDay({ paidAt: null, revenueDeferralBasis: 'INVOICE', revenueDeferralEventAt: proof.eventAt }) : businessDay(order.paidAt)
    }

    if (orders.length > 0) {
      // o3d-y14: derived through the SAME function the in-transaction fence re-derives with, so a
      // disagreement can only mean the ORDER moved — never that the two sides do different sums.
      // `amount` is the NETTED figure (what the order stores and the fence re-derives); `grossAmount` is what the
      // paid-day journal moves, so a refund entered in a LATER period never changes an earlier period's journal.
      const orderDeferrals = orders.map(a1DeferralFor)
      // ACC-H11: one journal per EVENT date (the day the order was paid), each with its own reference. The
      // fence below still covers EVERY order of the run in one lock, once.
      const orderById = new Map(orders.map((order) => [order.id, order]))
      const a1Dated = groupByPostingDate(
        orderDeferrals,
        (deferral) => a1AnchorDay(orderById.get(deferral.orderId)),
        dateContext,
      )
      if (a1Dated.deferred.length > 0) throw new Error('A1: an order has no open posting day although the lock-blocks-run check passed')
      const a1Plans = a1Dated.groups.map((group) => {
        const totalRevenueDeferred = round2(group.rows.reduce((sum, order) => sum + order.grossAmount, 0))
        const invariantTotal = round2(group.rows.reduce((sum, order) => sum + order.grossAmount, 0))
        if (Math.abs(invariantTotal - totalRevenueDeferred) > 0.01) {
          throw new Error(`A1 revenue deferral invariant failed: per-order ${invariantTotal.toFixed(2)} != journal ${totalRevenueDeferred.toFixed(2)}`)
        }
        const journalLines: Array<{ accountCode: string; description: string; debit?: number; credit?: number }> = []
        if (totalRevenueDeferred > 0) {
          journalLines.push(
            { accountCode: settings.xero_sales_account, description: `Daily revenue deferral — ${group.rows.length} order(s)`, debit: totalRevenueDeferred },
            { accountCode: settings.xero_unearned_revenue_account, description: `Daily revenue deferral — ${group.rows.length} order(s)`, credit: totalRevenueDeferred },
          )
        }
        // o3d-0qoo: computed ONCE, here, and stamped onto every member order inside the same
        // transaction as the stage stamp. It is deliberately NOT re-derived per order from
        // revenueDeferredDate: `today` is captured at run start while the stamps are written
        // with later new Date() calls, so a run crossing UTC midnight makes the two disagree
        // and every consumer that re-derives looks for a batch that does not exist.
        // ACC-H11: the reference carries the JOURNAL's date (the event day), so the persisted reference
        // stays the batch's identity and its date for every consumer.
        const referenceId = buildDailyBatchReferenceId('A1', group.date, group.rows.map((row) => row.orderId))
        return { group, totalRevenueDeferred, journalLines, referenceId }
      })

      // ACC-H13 + ACC-H11: each refund entered before this first run is a SEPARATE adjustment (DR Unearned
      // Revenue / CR Sales, the same direction the refund service uses after a deferral), dated the day of the
      // refund (never before the deferral it adjusts) and subject to the same lock rule. One journal per date.
      type RefundAdjustmentRow = { orderId: string; refundId: string | null; amount: number; day: string | null }
      const adjustmentRows: RefundAdjustmentRow[] = []
      for (const order of orders) {
        const paidDay = a1AnchorDay(order)
        for (const adjustment of preBatchRefundDeferredParts(goodsRefundsOf(order), revenueDeferralGrossAmount(order), shippedRevenueOf(order))) {
          // ACC-H12: only the part of a refund that came out of deferred revenue is adjusted against Unearned.
          if (!(adjustment.deferredPart > 0)) continue
          adjustmentRows.push({
            orderId: order.id,
            refundId: adjustment.refundId,
            amount: adjustment.deferredPart,
            day: laterDay(businessDay(adjustment.refundedAt), paidDay),
          })
        }
      }
      const adjustmentDated = groupByPostingDate(adjustmentRows, (row) => row.day, dateContext)
      if (adjustmentDated.deferred.length > 0) throw new Error('A1: a refund adjustment has no open posting day although the lock-blocks-run check passed')
      const adjustmentPlans = adjustmentDated.groups.map((group) => {
        const total = round2(group.rows.reduce((sum, row) => sum + row.amount, 0))
        // The identity digest is over a distinct namespace so it can never collide with the paid-day journal of the same date.
        const referenceId = buildDailyBatchReferenceId('A1', group.date, group.rows.map((row) => `refund-adjustment:${row.refundId ?? row.orderId}`))
        return { group, total, referenceId }
      })

      await db.$transaction(async (tx) => {
        // o3d-y14: every figure below — the payload, the journal total and the per-order stamp —
        // was derived from a read taken OUTSIDE this transaction and without a lock. Re-derive it
        // now that the member rows are locked, and refuse the whole group rather than persist a
        // deferral the order itself contradicts. See daily-batch-discount-fence.ts.
        await assertRevenueDeferralsUnchanged(tx, orderDeferrals)

        for (const plan of adjustmentPlans) {
          if (plan.total <= 0) continue
          await createPendingSyncLog(tx, {
            type: 'DAILY_BATCH_REVENUE_DEFERRAL',
            referenceId: plan.referenceId,
            currency: baseCurrency,
            payload: {
              date: plan.group.date,
              reference: `Revenue Deferral refund adjustment ${plan.group.date} ${plan.referenceId.slice(-8)}`,
              narration: `Revenue deferral adjustment for refund(s) entered before the first batch run: ${plan.group.rows.length} refund(s), £${plan.total.toFixed(2)}${lockedPeriodNarration(plan.group.movedFromLockedDays, lockDate)}`,
              lines: [
                { accountCode: settings.xero_unearned_revenue_account, description: `Pre-batch refund adjustment — ${plan.group.rows.length} refund(s)`, debit: plan.total },
                { accountCode: settings.xero_sales_account, description: `Pre-batch refund adjustment — ${plan.group.rows.length} refund(s)`, credit: plan.total },
              ],
              refundAdjustments: plan.group.rows,
              batchReferenceId: plan.referenceId,
              batchDate: plan.group.date,
              batchGroup: 'A1',
              batchEntityCount: plan.group.rows.length,
              splitBatch: result.hasMore.groupA1,
              _postingMode: 'submitted',
            },
          }, undefined, 'shadow')
          // The durable witness: each refund carries the adjustment journal that netted it, in the same
          // transaction as the journal, so a lost log can be rebuilt (and rebuilt once) and the rebuilt paid-day
          // journal knows which refunds to add back.
          const stampedRefundIds = plan.group.rows.map((row) => row.refundId).filter((id): id is string => !!id)
          if (stampedRefundIds.length > 0) {
            await tx.salesOrderRefund.updateMany({ where: { id: { in: stampedRefundIds } }, data: { deferralAdjustmentRef: plan.referenceId } })
          }
        }

        for (const plan of a1Plans) {
          const { group, totalRevenueDeferred, journalLines, referenceId } = plan
          if (journalLines.length > 0) {
            await createPendingSyncLog(tx, {
              type: 'DAILY_BATCH_REVENUE_DEFERRAL',
              referenceId,
              currency: baseCurrency,
              payload: {
                date: group.date,
                reference: `Revenue Deferral ${group.date} ${referenceId.slice(-8)}`,
                narration: `Daily revenue deferral: ${group.rows.length} order(s), £${totalRevenueDeferred.toFixed(2)}${lockedPeriodNarration(group.movedFromLockedDays, lockDate)}`,
                lines: journalLines,
                orderDeferrals: group.rows,
                batchReferenceId: referenceId,
                batchDate: group.date,
                batchGroup: 'A1',
                batchEntityCount: group.rows.length,
                splitBatch: result.hasMore.groupA1,
                _postingMode: 'submitted',
              },
            }, undefined, 'shadow')
          }

          const deferralByOrderId = new Map(group.rows.map((order) => [order.orderId, order.storedAmount]))
          for (const deferral of group.rows) {
            // Re-checked under the fence's row locks: the order is still undeferred and still in the state it was chosen in
            // (paid for the paid window, unpaid for the invoice basis). Anything else refuses the whole group (rolled
            // back, nothing staged) and the next run recalculates, so one order can never be deferred twice.
            // (Only with the switch on: the paid window alone cannot meet an order twice, and a switch-off run is left as it was.)
            const chosenUnpaid = invoiceBasisProofs.has(deferral.orderId)
            const stillEligible = invoiceBasisSwitch.on
              ? await tx.salesOrder.count({ where: { id: deferral.orderId, revenueDeferredDate: null, unearnedRevenueAmount: null, paidAt: chosenUnpaid ? null : { not: null } } })
              : 1
            if (stillEligible !== 1) throw new Error(`A1: order ${deferral.orderId} was deferred or changed paid state since it was selected; the group is refused and retried next run`)
            await tx.salesOrder.update({
              where: { id: deferral.orderId },
              data: {
                revenueDeferredDate: new Date(),
                revenueDeferredBatchRef: referenceId,
                unearnedRevenueAmount: deferralByOrderId.get(deferral.orderId) ?? 0,
                // unpaid-invoice deferral: written only with the switch on, so a switch-off run writes exactly what it always did.
                ...(invoiceBasisProofs.has(deferral.orderId)
                  ? { revenueDeferralBasis: 'INVOICE' as const, revenueDeferralEventAt: invoiceBasisProofs.get(deferral.orderId)?.eventAt ?? null }
                  : invoiceBasisSwitch.on ? { revenueDeferralBasis: 'PAID' as const } : {}),
              },
            })
          }
        }
      })
      for (const plan of a1Plans) await reportLockedPeriodMoves('A1', plan.group.date, plan.group.movedFromLockedDays, lockDate)
      for (const plan of adjustmentPlans) await reportLockedPeriodMoves('A1', plan.group.date, plan.group.movedFromLockedDays, lockDate)

      result.groupA1 = orders.length
    }
  } catch (e) {
    // o3d-y14: the fence aborts the transaction, so nothing recorded the refusal. Log it here,
    // OUTSIDE the rolled-back transaction, before it becomes one more line in result.errors.
    if (e instanceof StaleDailyBatchDeferralError) await logStaleDailyBatchDeferral(XERO_CONNECTOR, e)
    result.errors.push(`Group A1 error: ${String(e)}`)
  }

  // --- Group A1 (unwind): an INVOICE-basis deferral whose invoice is gone ---
  //
  // The invoice an unpaid order was deferred from was deleted (IMS document delete) or voided in Xero, which took its
  // Sales credit back; the deferral would otherwise stay in Unearned Revenue for good. The obligation was recorded on the
  // order in the transaction that learned it (`revenueDeferralUnwindOwedAt`); this posts DR Unearned Revenue / CR Sales
  // for what is still open, dated the day the invoice went (subject to the lock rule), one journal per date, and records
  // the pounds and the journal on the order in the same transaction. A figure that cannot be proved is refused and
  // reported; the order stays owed. Only INVOICE-basis orders are ever marked, so with none this reads nothing else.
  const reversalAttemptedOrderIds = new Set<string>()
  groupA1UnwindSkip: try {
    batchLock.assertHeld('Group A1 (deferral unwind)')
    if (lockBlocked) break groupA1UnwindSkip
    const owed = await db.salesOrder.findMany({
      where: INVOICE_BASIS_UNWIND_OWED_WHERE,
      select: { id: true },
      orderBy: [{ revenueDeferralUnwindOwedAt: 'asc' }, { id: 'asc' }],
      take: batchLimit,
    })
    if (owed.length > 0) {
      const unwindPlans: Array<{ date: string; rows: Array<{ orderId: string; amount: string }>; referenceId: string; movedFromLockedDays: string[] }> = []
      const refusedReversals: Array<{ orderId: string; label: string }> = []
      await db.$transaction(async (tx) => {
        await lockSalesOrders(tx, owed.map((row) => row.id).sort())
        const orders = await tx.salesOrder.findMany({
          where: { ...INVOICE_BASIS_UNWIND_OWED_WHERE, id: { in: owed.map((row) => row.id) } },
          select: {
            id: true,
            orderNumber: true,
            externalOrderNumber: true,
            status: true,
            noRefundClosedAt: true,
            unearnedRevenueAmount: true,
            revenueDeferralUnwoundAmount: true,
            revenueDeferralUnwindOwedAt: true,
            revenueDeferredDate: true,
            revenueDeferredBatchRef: true,
            shipments: { select: { shipmentJournalDate: true, revenueRecognizedAmount: true } },
            refunds: { where: { deletedAt: null }, select: { id: true, deferralAdjustmentRef: true, unearnedReversedAmount: true, reversalStagingState: true, accountingRetryRequired: true } },
          },
        })
        const refs = orders.map((order) => order.revenueDeferredBatchRef).filter((ref): ref is string => !!ref)
        const postedRefs = await deferralJournalsThatMayHavePosted(tx, refs)
        const ready: Array<{ orderId: string; label: string; amount: string; day: string | null; cancelled: boolean }> = []
        for (const order of orders) {
          const label = order.orderNumber ?? order.externalOrderNumber ?? order.id.slice(0, 8)
          const open = openInvoiceBasisDeferral(order)
          if (!open.ok) {
            result.errors.push(`Group A1 unwind: order ${label}: the open deferral cannot be proved (${open.reason}); nothing was posted and the unwind stays owed${unwindRefusalAllocatedDebitNote(order)}`)
            continue
          }
          if (open.open.greaterThan(0) && !(order.revenueDeferredBatchRef && postedRefs.has(order.revenueDeferredBatchRef))) {
            result.errors.push(withLedgerCheck(`Group A1 unwind: order ${label}: its deferral journal ${order.revenueDeferredBatchRef ?? '(none)'} is not known to have reached the ledger, so the £${open.open.toFixed(2)} is not reversed; check the Unearned Revenue account and post the release by hand if the deferral did post${unwindRefusalAllocatedDebitNote(order)}`))
            continue
          }
          // Dated on the deferral journal's own day (the invoice's document day it was deferred on), so the reversal
          // lands where the invoice's void lands in Xero; subject to the lock rule like every batch journal.
          ready.push({ orderId: order.id, label, amount: open.open.toFixed(2), day: dailyBatchReferenceDate(order.revenueDeferredBatchRef, 'A1') ?? businessDay(order.revenueDeferralUnwindOwedAt), cancelled: unwindReversesAllocatedDebit(order) })
        }
        const dated = groupByPostingDate(ready, (row) => row.day, dateContext)
        for (const group of dated.groups) {
          const total = group.rows.reduce((sum, row) => addMoney(sum, row.amount), toDecimal(0))
          const referenceId = buildDailyBatchReferenceId('A1', group.date, group.rows.map((row) => `deferral-unwind:${row.orderId}`))
          if (total.greaterThan(0)) {
            await createPendingSyncLog(tx, {
              type: 'DAILY_BATCH_REVENUE_DEFERRAL',
              referenceId,
              currency: baseCurrency,
              payload: {
                date: group.date,
                reference: `Revenue Deferral unwind ${group.date} ${referenceId.slice(-8)}`,
                narration: `Revenue deferral unwind for unpaid order(s) whose invoice was deleted or voided: ${group.rows.filter((row) => toDecimal(row.amount).greaterThan(0)).length} order(s), £${total.toFixed(2)}${lockedPeriodNarration(group.movedFromLockedDays, lockDate)}`,
                lines: [
                  { accountCode: settings.xero_unearned_revenue_account, description: `Deferral unwind (invoice gone) — ${group.rows.length} order(s)`, debit: Number(total.toFixed(2)) },
                  { accountCode: settings.xero_sales_account, description: `Deferral unwind (invoice gone) — ${group.rows.length} order(s)`, credit: Number(total.toFixed(2)) },
                ],
                deferralUnwinds: group.rows.map((row) => ({ orderId: row.orderId, amount: row.amount })),
                batchReferenceId: referenceId,
                batchDate: group.date,
                batchGroup: 'A1',
                batchEntityCount: group.rows.length,
                _postingMode: 'submitted',
              },
            })
          }
          for (const row of group.rows) {
            const stamped = await tx.salesOrder.updateMany({
              where: { id: row.orderId, revenueDeferralUnwoundAmount: null },
              data: { revenueDeferralUnwoundAmount: row.amount, revenueDeferralUnwoundAt: new Date(), revenueDeferralUnwindRef: toDecimal(row.amount).greaterThan(0) ? referenceId : null },
            })
            if (stamped.count !== 1) throw new Error(`Group A1 unwind: order ${row.orderId} was unwound concurrently; the whole unwind is rolled back and retried next run`)
            // A CANCELLED (or no-refund-closed, COMPLETED) order never ships its unshipped units, so A2's debit for them would stand for good: reverse what
            // is still open (DR Inventory / CR Allocated Inventory), proved and capped by the one allocation-reversal implementation. The Unearned Revenue
            // unwind above is posted and stamped whatever this answers (a permanent refusal must not hold the deferral in Unearned Revenue for ever); a
            // refused reversal is its OWN obligation, retried every night by the Allocated reversal retry below and reported until it is raised.
            if (row.cancelled) {
              const { lockSalesOrder, reverseOrphanedAllocationPosting } = await import('@/lib/domain/sales/allocation-service')
              // Already row-locked above (lockSalesOrders); this is the registered order lock the enqueue fence checks for.
              await lockSalesOrder(tx, row.orderId)
              const reversal = await reverseOrphanedAllocationPosting(tx, row.orderId, [], {
                why: ALLOCATED_REVERSAL_WHY,
                retriedByUnwind: true,
              })
              if (reversal === 'not_reversed') refusedReversals.push({ orderId: row.orderId, label: row.label })
              reversalAttemptedOrderIds.add(row.orderId)
            }
          }
          unwindPlans.push({ date: group.date, rows: group.rows, referenceId, movedFromLockedDays: group.movedFromLockedDays })
        }
      })
      for (const plan of unwindPlans) await reportLockedPeriodMoves('A1', plan.date, plan.movedFromLockedDays, lockDate)
      for (const refused of refusedReversals) result.errors.push(allocatedReversalRefusedError(refused.label))
    }
  } catch (e) {
    result.errors.push(`Group A1 unwind error: ${String(e)}`)
  }

  // --- Allocated reversal retry: the nightly unwind is the ONLY path for the Allocated reversal ---
  //
  // A cancelled (or closed-without-refund) order whose invoice-based deferral has been unwound still holds whatever of A2's Allocated Inventory
  // debit nothing has relieved. The unwind above attempts that reversal in its own run; a refusal (no ledger, accounts not mapped, a relief that
  // cannot be read, an unproved debit, a dispatched shipment not yet journaled, not queued) used to be recorded and then never tried again. Nobody
  // posts it by hand (a hand-posted journal is not recorded by IMS and the reversal would be raised again), so every night this retries it for each
  // such order with an open debit; the reversal is proved and capped at what is open, so a retry that finds nothing open raises nothing, and a
  // stuck one is reported here every night until the cause is fixed. Independent of the Unearned Revenue unwind: that is stamped whatever this does.
  groupAllocatedRetrySkip: try {
    batchLock.assertHeld('Group A1 (Allocated reversal retry)')
    if (lockBlocked) break groupAllocatedRetrySkip
    let cursor: string | undefined
    let attempts = 0
    // COMPLETED INVOICE-basis orders (owner ruling 2026-12-03): a re-allocation trim's refused reversal on such an order has no later cancel, close,
    // refund or unwind to reverse it, so its pounds would stay in Allocated Inventory for good. Every open trim (or earlier retry) refusal row that
    // an operator has not claimed makes its COMPLETED order a candidate here, reversed by the same capped, idempotent, order-locked implementation.
    // An order with no such row is never touched (its open debit is the shipments' business).
    // (`?.`: the narrow fakes several unit tests pass as `db` carry no inbox table; with none there is no row, hence no candidate.)
    // Its own try: a failed read costs only the completed-order candidates, never the cancelled / closed retry below. Bounded (an unbounded id
    // list could pass the bind-parameter limit); open trim rows are rare, one per order, and a truncation is reported.
    const TRIM_ORDER_ID_LIMIT = 5000
    let trimOrderIds: string[] = []
    try {
      const trimRefusals = (await db.accountingPostingRefusal?.findMany({
        where: { type: 'ALLOCATION_REVERSAL', referenceType: 'SalesOrder', kind: { in: ['allocation_reversal_trim', 'allocation_reversal_unwind'] }, resolvedAt: null, handPostClaimedAt: null },
        select: { referenceId: true },
        distinct: ['referenceId'],
        orderBy: { referenceId: 'asc' },
        take: TRIM_ORDER_ID_LIMIT + 1,
      })) ?? []
      if (trimRefusals.length > TRIM_ORDER_ID_LIMIT) result.errors.push(`Group A1 Allocated reversal retry: more than ${TRIM_ORDER_ID_LIMIT} orders have an open trim refusal row; only the first ${TRIM_ORDER_ID_LIMIT} completed orders are retried tonight`)
      trimOrderIds = trimRefusals.slice(0, TRIM_ORDER_ID_LIMIT).map((row) => row.referenceId)
    } catch (e) {
      result.errors.push(`Group A1 Allocated reversal retry: reading the open trim refusal rows of completed orders failed (${String(e)}); completed orders are not retried tonight, cancelled and closed ones still are`)
    }
    for (;;) {
      batchLock.assertHeld('Group A1 (Allocated reversal retry) pass')
      const page = await db.salesOrder.findMany({
        where: {
          OR: [
            {
              revenueDeferralBasis: 'INVOICE',
              revenueDeferralUnwoundAmount: { not: null },
              inventoryAllocatedDate: { not: null },
              OR: [{ status: 'CANCELLED' }, { noRefundClosedAt: { not: null } }],
            },
            // Any revenue basis, COMPLETED or DELIVERED (a terminal state a completed order moves to). A CANCELLED order is selected only by the INVOICE branch above: on any other basis a cancel's own entry advises a hand-post of the open debit, and an automatic reversal on top of it could credit twice. One query, one row per order; the reversal is capped at what is open.
            ...(trimOrderIds.length > 0 ? [{ status: { in: ['COMPLETED', 'DELIVERED'] as Array<'COMPLETED' | 'DELIVERED'> }, id: { in: trimOrderIds } }] : []),
          ],
        },
        select: {
          id: true, orderNumber: true, externalOrderNumber: true, status: true, noRefundClosedAt: true, allocationBatchAmount: true, allocationBatchPasses: true, allocationReversalAmount: true,
          shipments: { select: { allocatedReliefAmount: true } },
          refunds: { select: { allocatedReliefAmount: true } },
        },
        orderBy: { id: 'asc' },
        take: 200,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      })
      if (page.length === 0) break
      cursor = page[page.length - 1].id
      // The same arithmetic, used by the pre-filter and rechecked under the order lock before a clear. `> 0`, exactly like the inner reversal: a
      // residue of a penny is retried (and reversed), never cleared as "not open".
      const openAmount = (order: (typeof page)[number]) => {
        let remaining = toDecimal(order.allocationBatchAmount ?? 0).sub(toDecimal(order.allocationReversalAmount ?? 0))
        for (const row of [...order.shipments, ...order.refunds]) remaining = remaining.sub(toDecimal(row.allocatedReliefAmount ?? 0))
        return remaining
      }
      const openCandidates = page.filter((order) => !reversalAttemptedOrderIds.has(order.id) && openAmount(order).greaterThan(0))
      // An order whose A2 debit was a shadow (the incumbent owns it) already has the reversal recorded as a shadow by the reversal itself, and
      // it never records relief, so it would be retried (and shadowed again) every night and crowd out the orders IMS owes. A client that cannot
      // read the record leaves the order in the retry. An order whose reversal is NOT yet a shadow (raised after the cut-over, or never raised)
      // is not skipped: it goes through the normal reversal, which records the shadow while the hold shadows it and otherwise refuses with the
      // incumbent wording and an inbox entry an operator can mark handled, so nothing stays open without anyone seeing it.
      let shadowedReversalOrderIds = new Set<string>()
      if (openCandidates.length > 0) {
        try {
          shadowedReversalOrderIds = new Set((await findDurableShadowRecords(db, 'xero', [{ subjectType: 'SalesOrder', exactIds: openCandidates.map((order) => order.id), operations: [destinationAndOperationForSyncType('ALLOCATION_REVERSAL')?.operation ?? 'inventory.journals'], summaryEquals: { type: 'ALLOCATION_REVERSAL' } }], { onePerSubject: true })).map((record) => record.subjectId))
        } catch (e) {
          result.errors.push(`Group A1 Allocated reversal retry: the shadow record of the orders' reversals could not be read (${String(e)}); every open order is retried as before`)
        }
      }
      // ...and only where the WHOLE A2 debit is the incumbent's (every journal durably shadowed): a debit IMS posted itself keeps being retried.
      if (shadowedReversalOrderIds.size > 0) {
        const { shadowedA2JournalIds } = await import('@/lib/domain/sales/allocation-service')
        for (const order of openCandidates) {
          if (!shadowedReversalOrderIds.has(order.id)) continue
          if (!(await shadowedA2JournalIds(db as never, order, 'xero'))) shadowedReversalOrderIds.delete(order.id)
        }
      }
      const open = openCandidates.filter((order) => !shadowedReversalOrderIds.has(order.id))
      // An order that fails the open-debit pre-filter (relieved by shipments, refunds or earlier reversals) never reaches the reversal, so its
      // refusal rows (the retry's, an INVOICE-basis trim's, an unclaimed manual trim's) are cleared here: nothing is open for them to be about.
      const notOpenIds = page.filter((order) => !reversalAttemptedOrderIds.has(order.id) && !open.includes(order)).map((order) => order.id)
      if (notOpenIds.length > 0) {
        try {
          const stale = await db.accountingPostingRefusal.findMany({
            where: { type: 'ALLOCATION_REVERSAL', referenceType: 'SalesOrder', referenceId: { in: notOpenIds }, resolvedAt: null, handPostClaimedAt: null },
            select: { referenceId: true },
            distinct: ['referenceId'],
          })
          for (const row of stale) {
            await db.$transaction(async (tx) => {
              const { withSavepoint } = await import('@/lib/db/savepoint')
              const { lockSalesOrder } = await import('@/lib/domain/sales/allocation-service')
              const { clearOrderAllocatedReversalRefusals } = await import('@/lib/domain/accounting/posting-refusal-inbox')
              // The pre-filter read the order outside any lock: a shipment, refund or reversal committing since could have changed what is open, so
              // the order is locked and its arithmetic re-read here, and the rows are cleared only if nothing is still open.
              await lockSalesOrder(tx, row.referenceId)
              const fresh = await tx.salesOrder.findUnique({
                where: { id: row.referenceId },
                select: {
                  allocationBatchAmount: true, allocationReversalAmount: true,
                  shipments: { select: { allocatedReliefAmount: true } },
                  refunds: { select: { allocatedReliefAmount: true } },
                },
              })
              if (!fresh || openAmount(fresh as never).greaterThan(0)) return
              await clearOrderAllocatedReversalRefusals(tx as never, row.referenceId, { resolution: 'not_open', withSavepoint: <T,>(fn: () => Promise<T>) => withSavepoint(tx, fn) })
            })
          }
        } catch (e) {
          result.errors.push(`Group A1 Allocated reversal retry: clearing the inbox rows of orders with nothing open failed (${String(e)}); the nightly run tries again`)
        }
      }
      for (const order of open) {
        if (attempts >= batchLimit) break
        // A 'waits' answer (a completed order that still has something to ship) is decided before any reversal work and is no attempt: it must not
        // use up the nightly budget, or orders that wait for good would crowd out the cancelled / closed ones behind them in id order. Everything
        // else, a thrown error included, counts.
        const label = order.orderNumber ?? order.externalOrderNumber ?? order.id.slice(0, 8)
        // Each order in its own try: one that throws (a deadlock, a lock timeout, a bad row) is reported by name and the pass goes on to the next,
        // so a single poisoned order cannot stop the retry for every other order every night.
        try {
          const reversal = await db.$transaction(async (tx) => {
            const { lockSalesOrder, reverseOrphanedAllocationPosting } = await import('@/lib/domain/sales/allocation-service')
            await lockSalesOrder(tx, order.id)
            // A COMPLETED order (not cancelled, not closed without a refund) can still ship what it holds allocated: dispatch is not refused on it,
            // and Group B credits Allocated Inventory for every dispatched unit with no cap. Reversing the whole open debit while units are still
            // allocated or a shipment is not yet dispatched would have that dispatch credit them a second time. Fail safe: nothing is reversed until
            // nothing is left to ship (every allocated unit is on a dispatched shipment and no shipment is still in progress).
            if ((order.status === 'COMPLETED' || order.status === 'DELIVERED') && order.noRefundClosedAt === null) {
              const [allocations, shipments] = await Promise.all([
                tx.orderAllocation.findMany({ where: { orderId: order.id }, select: { lineId: true, productId: true, warehouseId: true, qty: true } }),
                tx.shipment.findMany({ where: { orderId: order.id }, select: { status: true, warehouseId: true, lines: { select: { lineId: true, productId: true, qty: true } } } }),
              ])
              // The one definition of "something is left to ship" (keyed per line, product and warehouse) is shared with the order page's
              // release action, so the wait and its remedy cannot disagree.
              if (completedOrderStillHoldsUndispatched(allocations, shipments)) return 'waits' as const
            }
            return reverseOrphanedAllocationPosting(tx, order.id, [], { why: ALLOCATED_REVERSAL_WHY, retriedByUnwind: true })
          })
          if (reversal === 'waits') result.errors.push(`Group A1 Allocated reversal: order ${label}: needs a person: the order still holds allocated units or an undispatched shipment, so its trim's Allocated reversal waits (nothing reversed; dispatch credits Allocated for what ships). An Admin or Manager should use "Release leftover allocation / discard drafts" on the completed or delivered order's page (or dispatch what is left). If that action refuses, because the warehouse could still pick goods for the order or because the stock level's reservation no longer covers other orders, resolve what it says first; the nightly run retries it once nothing is left to ship`)
          else {
            attempts += 1
            if (reversal === 'not_reversed') result.errors.push(allocatedReversalRefusedError(label))
          }
        } catch (e) {
          attempts += 1
          result.errors.push(`Group A1 Allocated reversal: order ${label}: the retry failed with an error (${String(e)}); the nightly run tries again, and the other orders were still retried`)
        }
      }
      if (attempts >= batchLimit || page.length < 200) break
    }
  } catch (e) {
    result.errors.push(`Group A1 Allocated reversal retry error: ${String(e)}`)
  }

  // --- Group A1 (re-deferral): the order was re-invoiced after its unwind ---
  //
  // An unwound INVOICE-basis order (its invoice was deleted, say, and the order then re-issued) that now carries a NEW
  // invoice proved AUTHORISED after the unwind was owed (and after switch-on) has its revenue back in Sales from that
  // invoice. The A1 stamp stayed (A2 may hold its units), so A1 cannot pick it up again; instead the unwind is reversed:
  // DR Sales / CR Unearned Revenue for exactly what the unwind took out, dated the new invoice's document day, and the
  // unwind record is cleared so every reader sees the deferral whole again. Switch off: nothing here runs.
  groupA1RedeferSkip: try {
    batchLock.assertHeld('Group A1 (re-deferral)')
    if (lockBlocked) break groupA1RedeferSkip
    const redeferSwitch = await readInvoiceBasisDeferralSwitch(db)
    if (!redeferSwitch.on) break groupA1RedeferSkip
    // o3d-04dyj R3-2: paged, proved a page at a time, until `batchLimit` are proven (no window to starve behind).
    const proven = await findProvenRedeferrals(db, redeferSwitch.since, batchLimit)
    if (proven.size > 0) {
      const redeferPlans: Array<{ date: string; movedFromLockedDays: string[] }> = []
      await db.$transaction(async (tx) => {
        await lockSalesOrders(tx, [...proven.keys()].sort())
        const orders = await tx.salesOrder.findMany({
          where: { ...INVOICE_BASIS_REDEFER_WHERE, id: { in: [...proven.keys()] } },
          select: {
            id: true,
            orderNumber: true,
            externalOrderNumber: true,
            status: true,
            unearnedRevenueAmount: true,
            revenueDeferralUnwoundAmount: true,
            revenueDeferralUnwoundAt: true,
            revenueDeferralUnwindOwedAt: true,
            shipments: { select: { shipmentJournalDate: true, revenueRecognizedAmount: true } },
            refunds: { where: { deletedAt: null }, select: { id: true, createdAt: true, deferralAdjustmentRef: true, unearnedReversedAmount: true, reversalStagingState: true, accountingRetryRequired: true } },
          },
        })
        // o3d-04dyj R3-2 / round 2 (MED-1, MED-3): what is restored is what the deferral would be had it never been unwound,
        // reckoned from the durable rows exactly as the unwind reckons it, never more than was unwound. Two cases are WITHHELD
        // (nothing posted, the order stays unwound, a terminal marker stops it using a re-deferral slot every night):
        //
        //  * a refund made while the order was unwound (MED-1). The refund sweep is capped at what Unearned Revenue held, which
        //    was nothing, so it recorded no reversal for that share; restoring the whole unwound figure would put back the
        //    refunded share too and leave Unearned Revenue overstated for good. Its share is not recorded anywhere, so it is not
        //    guessed: the unshipped part of the new invoice stays in Sales (the pre-switch state). Reported once.
        //  * a FULLY shipped order with a shipment journaled while unwound (MED-3). That shipment released nothing (the deferral
        //    was gone), and nothing is left to ship, so a restored figure would never be released. Silent: nothing is left to defer.
        //
        // A PARTLY shipped order with a shipment journaled while unwound IS restored in full. That shipment stamped 0 recognised
        // (Group B caps at what the deferral still held, which was nothing while unwound), so the restored figure is released by
        // the later shipments and the final shipment's true-up (which releases whatever remains): the shipped share's release
        // is only LATER than the shipment, never lost. A figure that cannot be proved is refused and reported.
        const rows: Array<{ orderId: string; amount: Prisma.Decimal; eventAt: Date }> = []
        const withheld: Array<{ orderId: string }> = []
        for (const order of orders) {
          const label = order.orderNumber ?? order.externalOrderNumber ?? order.id.slice(0, 8)
          const unwound = toDecimal(order.revenueDeferralUnwoundAmount ?? 0).toDecimalPlaces(2)
          const unwoundAt = order.revenueDeferralUnwoundAt ?? order.revenueDeferralUnwindOwedAt
          const after = (when: Date | null) => when !== null && (unwoundAt === null || when.getTime() > unwoundAt.getTime())
          if (order.refunds.some((refund) => after(refund.createdAt))) {
            withheld.push({ orderId: order.id })
            result.errors.push(withLedgerCheck(`Group A1 re-deferral: order ${label}: a refund was made while its deferral was unwound, so what the refund took out of the deferral is not recorded and the unwound £${unwound.toFixed(2)} is NOT put back into Unearned Revenue (it would leave the refunded share there for good); the unshipped part of the new invoice stays in Sales. This is not retried and IMS will not release or restore it; it needs a decision by hand against the ledger if it matters`))
            continue
          }
          if (isFullyShippedTerminalStatus(order.status) && order.shipments.some((shipment) => after(shipment.shipmentJournalDate))) {
            withheld.push({ orderId: order.id })
            continue
          }
          const open = openInvoiceBasisDeferral(order, { ignoreUnwind: true })
          if (!open.ok) {
            result.errors.push(`Group A1 re-deferral: order ${label}: the open deferral cannot be proved (${open.reason}); nothing was posted and the order stays unwound`)
            continue
          }
          rows.push({
            orderId: order.id,
            amount: open.open.lessThan(unwound) ? open.open : unwound,
            eventAt: (proven.get(order.id) as InvoiceBasisProof).eventAt,
          })
        }
        // LOW-1: a withheld order is final, so it stops being a candidate (and stops being proved and reported every night).
        if (withheld.length > 0) {
          await tx.salesOrder.updateMany({
            where: { id: { in: withheld.map((row) => row.orderId) }, revenueDeferralUnwoundAmount: { not: null } },
            data: { revenueRedeferralWithheldAt: new Date() },
          })
        }
        const dated = groupByPostingDate(rows, (row) => businessDay(row.eventAt), dateContext)
        for (const group of dated.groups) {
          const total = group.rows.reduce((sum, row) => addMoney(sum, row.amount), toDecimal(0))
          const referenceId = buildDailyBatchReferenceId('A1', group.date, group.rows.map((row) => `re-deferral:${row.orderId}`))
          if (total.greaterThan(0)) {
            await createPendingSyncLog(tx, {
              type: 'DAILY_BATCH_REVENUE_DEFERRAL',
              referenceId,
              currency: baseCurrency,
              payload: {
                date: group.date,
                reference: `Revenue Deferral re-deferral ${group.date} ${referenceId.slice(-8)}`,
                narration: `Revenue re-deferral for unpaid order(s) re-invoiced after their deferral was unwound: ${group.rows.length} order(s), £${total.toFixed(2)}${lockedPeriodNarration(group.movedFromLockedDays, lockDate)}`,
                lines: [
                  { accountCode: settings.xero_sales_account, description: `Re-deferral (re-invoiced) — ${group.rows.length} order(s)`, debit: Number(total.toFixed(2)) },
                  { accountCode: settings.xero_unearned_revenue_account, description: `Re-deferral (re-invoiced) — ${group.rows.length} order(s)`, credit: Number(total.toFixed(2)) },
                ],
                reDeferrals: group.rows.map((row) => ({ orderId: row.orderId, amount: row.amount.toFixed(2) })),
                batchReferenceId: referenceId,
                batchDate: group.date,
                batchGroup: 'A1',
                batchEntityCount: group.rows.length,
                _postingMode: 'submitted',
              },
            })
          }
          for (const row of group.rows) {
            const cleared = await tx.salesOrder.updateMany({
              where: { id: row.orderId, revenueDeferralUnwoundAmount: { not: null } },
              data: {
                revenueDeferralUnwindOwedAt: null,
                revenueDeferralUnwindReason: null,
                revenueDeferralUnwoundAmount: null,
                revenueDeferralUnwoundAt: null,
                revenueDeferralUnwindRef: null,
                revenueDeferralUnwindInvoiceId: null,
                revenueDeferralEventAt: row.eventAt,
              },
            })
            if (cleared.count !== 1) throw new Error(`Group A1 re-deferral: order ${row.orderId} changed concurrently; rolled back and retried next run`)
          }
          redeferPlans.push({ date: group.date, movedFromLockedDays: group.movedFromLockedDays })
        }
      })
      for (const plan of redeferPlans) await reportLockedPeriodMoves('A1', plan.date, plan.movedFromLockedDays, lockDate)
    }
  } catch (e) {
    result.errors.push(`Group A1 re-deferral error: ${String(e)}`)
  }

  // --- Group A2: Inventory Reclassification ---
  groupA2Skip: try {
    // o3d-4ajo: Postgres frees a session lock the instant its connection dies,
    // so from that moment another batch — or a refund, which shares this domain
    // — can start while we are still writing. Stop instead.
    batchLock.assertHeld('Group A2 (inventory reclassification)')
    if (lockBlocked) {
      await reportLockBlocksRun('A2', lockDate)
      break groupA2Skip
    }
    // o3d-0i5y r9 — THE PLAN AND THE STAMP NOW DESCRIBE THE SAME STATE OF THE ORDER.
    //
    // This selection used to run on `db`, OUTSIDE the transaction below and under no row lock. Every
    // input A2 decides on — the allocation rows, their records, the dispatched lines — was therefore
    // a snapshot of a moment that had already passed by the time the transaction opened, while the
    // writes at the end of it (the row records, the stamp, the batch ref, the amount) landed
    // unconditionally on the rows as they stood THEN. Between the two, the very paths that share
    // this domain move exactly these rows: `allocateSalesOrder` rewrites the allocation set and
    // carries the records between scopes, a refund un-stages and reverses, a dispatch writes
    // shipment snapshots. The batch's session lock does not close this — it excludes another BATCH,
    // not an operator re-allocating an order from the UI.
    //
    // Three concrete losses, all of them money:
    //
    //   * a re-allocation that lands in the gap has its NEW record overwritten by `next`, which was
    //     computed from the OLD one — so units the rewrite carried to another warehouse are
    //     re-presented as unaccounted and posted a second time, or a record is erased outright.
    //   * an allocation row deleted in the gap makes the per-row `update` throw, aborting a
    //     transaction that has already valued every other order in the window.
    //   * quantity ADDED in the gap is stamped as accounted without ever being valued: the stamp is
    //     order-level, so A2 never looks at the order again, and Group B still credits Allocated
    //     Inventory for it when it ships.
    //
    // So the read moves inside the transaction that writes, and the orders are ROW-LOCKED before
    // anything is read off them — the shape `e2mz`, `small2` and `settle` all closed tonight, and
    // the shape `buildLayerSnapshot` just below already uses for cost layers: select the candidates,
    // lock them, then re-read under the lock and re-apply the eligibility test, so an order that
    // stopped qualifying while we waited for the lock is dropped rather than posted.
    // o3d-sidy r2 (review MEDIUM) — REFUSED ORDERS MUST NOT STARVE THE WINDOW.
    //
    // A refused order keeps its place at the front of the window (it stays eligible, and the window
    // is `revenueDeferredDate asc`), so a window filled with refused orders would reclassify nothing
    // every night while healthy orders queued behind it. So a pass that refused anything and left
    // candidates behind is followed by another pass that EXCLUDES every order refused so far, given
    // only the slots this run has not yet spent on ACCEPTED orders — the run still reclassifies at
    // most `batchLimit` orders. It terminates: every further pass either accepts nothing new and
    // refuses nothing (stop), or refuses at least one more order, which the next pass excludes, so
    // the candidate set shrinks strictly. Each pass is its own transaction and its own journal, the
    // same shape a batch already takes when it is split across runs.
    //
    // o3d-sidy r2 (review LOW 2): a pass's refusals are PUBLISHED only once its transaction has
    // committed. A pass that later aborts (a "Missing FIFO snapshot" on another order, say) rolls back
    // as a whole and is reported as the group error it is; its refusals are not reported as if the
    // rest of that pass had gone through.
    const refusedA2OrderIds = new Set<string>()
    let a2Accepted = 0
    let a2HasMore = false
    for (;;) {
      const passLimit = batchLimit - a2Accepted
      if (passLimit <= 0) break
      // o3d-f3a8 L-3: passes 2..N open new journal transactions, so the lock is re-checked per pass.
      batchLock.assertHeld('Group A2 (inventory reclassification)')
      const passRefusals: NegativeCostBasisRefusal[] = []
      const groupA2 = await db.$transaction(async (tx) => {
        const candidateWindow = takeDailyBatchWindow(await tx.salesOrder.findMany({
          where: refusedA2OrderIds.size > 0
            ? { ...A2_ELIGIBLE_ORDER, id: { notIn: [...refusedA2OrderIds] } }
            : A2_ELIGIBLE_ORDER,
          orderBy: A2_ORDER_SELECTION_ORDER,
          select: { id: true },
          take: passLimit + 1,
        }), passLimit)
        const candidateIds = candidateWindow.rows.map((row) => row.id)
        if (candidateIds.length === 0) return { count: 0, hasMore: candidateWindow.hasMore, journals: [] as Array<{ date: string; movedFromLockedDays: string[] }> }
        await lockSalesOrders(tx, candidateIds)

        // Re-read UNDER THE LOCK, and re-apply the eligibility test as a WHERE rather than trusting
        // the candidate list: the permission to post this order is evaluated in exactly one place,
        // immediately before the act it authorises. An order that was stamped, fully refunded or
        // cancelled while we blocked on its lock simply is not in this result.
        const orders = await tx.salesOrder.findMany({
          where: { id: { in: candidateIds }, ...A2_ELIGIBLE_ORDER },
          orderBy: A2_ORDER_SELECTION_ORDER,
          select: {
            id: true,
            orderNumber: true,
            externalOrderNumber: true,
            status: true,
            // ACC-H11: the journal is dated by the event - paid, and stock allocated.
            paidAt: true,
            // unpaid-invoice deferral: an order deferred from its invoice dates from the invoice's document day instead of payment.
            revenueDeferralBasis: true,
            revenueDeferralEventAt: true,
            // o3d-0i5y r5 (rebase onto o3d-o97): what EARLIER A2 passes already recorded posting for
            // this order. Since the residual rebuild hands a stamped order back for the INCREMENT,
            // this pass is no longer necessarily the first, and the order-level record has to be the
            // running total rather than the latest instalment. Read under the same lock as everything
            // else A2 plans from.
            allocationBatchAmount: true,
            // o3d-i0o6 r3: and the pass history that figure is the sum of, read in the same statement
            // so this pass appends to what it actually planned from.
            allocationBatchPasses: true,
            allocations: {
              select: {
                id: true,
                lineId: true,
                productId: true,
                warehouseId: true,
                qty: true,
                createdAt: true,
                // o3d-0i5y r5: what THIS row has already had reclassified. Without it A2 can only ask an
                // order-level question, and the residual added to a part-journaled order is invisible.
                costLayerSnapshot: true,
              },
            },
            refunds: { where: { deletedAt: null }, select: { lines: { select: { costLayerSnapshot: true } } } },
            shipments: {
              where: { status: 'SHIPPED' },
              select: {
                id: true,
                status: true,
                warehouseId: true,
                // ACC-H12: shipments already costed straight out of Inventory are not A2's to value or record.
                cogsRelievedFromInventoryAt: true,
                // o3d-0i5y r7: the journal date is deliberately NOT read. What a pass owes is decided by
                // the allocation row's own entries against the dispatched quantity — see
                // `planA2Reclassification`. Selecting a shipment's journal date here only ever supported
                // the whole-shipment valuation that re-posted the pinned part of a mixed shipment.
                lines: {
                  select: {
                    id: true,
                    lineId: true,
                    productId: true,
                    qty: true,
                    costLayerSnapshot: true,
                  },
                },
              },
            },
          },
        })
        if (orders.length === 0) return { count: 0, hasMore: candidateWindow.hasMore, journals: [] as Array<{ date: string; movedFromLockedDays: string[] }> }

        const plans = new Map(orders.map((order) => [order.id, planA2Reclassification(order)]))

        const snapshot = await buildLayerSnapshot(
          tx,
          orders.flatMap((order) => {
            const plan = plans.get(order.id)!
            return order.allocations
              .filter((alloc) => plan.outstandingByAllocation.has(alloc.id))
              .map((alloc) => ({
                productId: alloc.productId,
                warehouseId: alloc.warehouseId,
              }))
          }),
        )
        const orderValues = new Map<string, number>()
        const allocationSnapshots = new Map<string, CostLayerSnapshotEntry[]>()
        /**
         * o3d-0i5y r10: the entries THIS pass adds to a row, kept apart from the ones it merely read.
         *
         * A2 appends; it never authors what is already on the row. Holding the two halves separately
         * is what lets the write rebase its append onto the record AS LOCKED instead of replaying the
         * base it planned from — see `lockAllocationRecords`.
         */
        const allocationAppends = new Map<string, CostLayerSnapshotEntry[]>()
        /** The quantity the planned-from base recorded, so a base that MOVED can be told from one that was revalued. */
        const allocationBaseQty = new Map<string, Decimal>()

        // o3d-sidy (review H1): orders refused for a negative basis. Everything this pass computed for
        // them is withdrawn before any journal, stamp or record is written, so they are exactly as if
        // this batch had never seen them — see the refusal below the allocation loop.
        const refusedOrderIds = new Set<string>()

        for (const order of orders) {
          const plan = plans.get(order.id)!
          // Rows that have never been reclassified at all, owe nothing and have nothing to record are
          // still STAMPED with an empty snapshot, exactly as before.
          for (const allocationId of plan.stampEmptyAllocationIds) {
            allocationSnapshots.set(allocationId, [])
            allocationAppends.set(allocationId, [])
            allocationBaseQty.set(allocationId, toDecimal(0))
          }

          const { rows, orderConsumption, orderCostValue, negative } = valueA2Order(order, plan, snapshot)
          for (const row of rows) {
            allocationAppends.set(row.allocationId, row.appended)
            allocationBaseQty.set(row.allocationId, sumCostLayerSnapshotQty(row.alreadyRecorded))
            allocationSnapshots.set(row.allocationId, [...row.alreadyRecorded, ...row.appended])
          }

          // o3d-sidy (review H1) — A2 REFUSES A NEGATIVE BASIS PER ORDER, BEFORE ANYTHING IS WRITTEN.
          //
          // Both halves of what this pass values can carry one: `recorded` comes off the shipment
          // snapshots, which a landed-cost revaluation rewrites in place (same-day allocate-and-ship is
          // the ordinary case), and `consumed` off live layers whose unit cost the same revaluation
          // changed. Unrefused, the negative was debited to Allocated Inventory short, stamped onto the
          // order and pinned as `postedUnitCostBase`, and the correction that followed re-valued the
          // layer and left the ledger short for good. PER ORDER, like Group B, rather than failing the
          // whole transaction: A2 is ONE journal for every order in the window, and aborting it would
          // hold back every other order's reclassification — and so every other order's Group B, which
          // waits for this stamp — until one purchase order was corrected.
          //
          // o3d-sidy r2 (review MEDIUM) — WHAT "PER ORDER" MEANS FOR A NEGATIVE LIVE LAYER. The refused
          // order hands its layers back, so the next order's FIFO take starts from the same place and
          // reaches the same negative layer: ONE negative layer refuses EVERY order whose take reaches
          // it (2 units at -6 ahead of 5 at 20, three 1-unit orders: all three refused), not just the
          // negative quantity, until the basis is corrected. That is deliberate — it values each order
          // exactly as if the refused ones were absent — and the window loop above keeps those refused
          // orders from starving the orders behind them.
          if (negative.length > 0) {
            for (const { productId, warehouseId, consumed } of orderConsumption) {
              returnSnapshotLayers(snapshot, productId, warehouseId, consumed)
            }
            for (const alloc of order.allocations) {
              allocationSnapshots.delete(alloc.id)
              allocationAppends.delete(alloc.id)
              allocationBaseQty.delete(alloc.id)
            }
            refusedOrderIds.add(order.id)
            const orderRef = order.orderNumber ?? order.externalOrderNumber ?? order.id.slice(0, 8)
            passRefusals.push(new NegativeCostBasisRefusal(
              `Group A2 order ${orderRef}: negative cost basis — cost layer(s) ${describeNegativeEntries(negative)}; `
              + `the reclassification would be ${orderCostValue.toFixed(2)}. Not reclassified, so its shipments `
              + `wait too. ${NEGATIVE_BASIS_REMEDY}reclassifies it and posts its COGS (o3d-sidy).`,
              {
                group: 'A2', orderId: order.id, orderRef, shipmentId: null, batchRef: null,
                negativeEntries: negativeEntryDetail(negative), value: orderCostValue.toFixed(2),
              },
            ))
            continue
          }

          orderValues.set(order.id, orderCostValue.toNumber())
        }

        // o3d-sidy: the batch is built from the orders that were NOT refused, and only from them.
        const accepted = orders.filter((order) => !refusedOrderIds.has(order.id))
        if (accepted.length === 0) return { count: 0, hasMore: candidateWindow.hasMore, journals: [] as Array<{ date: string; movedFromLockedDays: string[] }> }
        // ACC-H11: ONE JOURNAL PER EVENT DATE. An order's reclassification is dated the later of the day it
        // was paid and the day its stock was allocated (the rows this pass actually touched), so a backorder
        // allocated weeks after payment lands on the day the stock arrived. Each date is its own journal with
        // its own reference; each order is stamped with the journal that carries ITS pounds.
        const a2OrderDay = (order: (typeof accepted)[number]): string | null => laterDay(
          deferralAnchorDay(order),
          ...order.allocations
            .filter((alloc) => allocationSnapshots.has(alloc.id))
            .map((alloc) => businessDay(alloc.createdAt)),
        )
        const a2Dated = groupByPostingDate(accepted, a2OrderDay, dateContext)
        if (a2Dated.deferred.length > 0) throw new Error('A2: an order has no open posting day although the lock-blocks-run check passed')
        const a2Groups = a2Dated.groups
        const a2JournalByOrderId = new Map<string, { referenceId: string; syncLogId: string | null }>()
        const a2PostedGroups: Array<{ date: string; movedFromLockedDays: string[] }> = []
        for (const group of a2Groups) {
          // o3d-0qoo: batch identity, computed once from this journal's own date and order set, then
          // persisted on every member row alongside its stage stamp. See the A1 note above for why
          // deriving it back from inventoryAllocatedDate is not equivalent.
          // o3d-0i5y r9: derived from the LOCKED set, so the ref names the orders the journal is
          // actually built from rather than the ones a pre-transaction read happened to see.
          // o3d-sidy: and from the ACCEPTED set, so a refused order is not named by a batch it is not in.
          const referenceId = buildDailyBatchReferenceId('A2', group.date, group.rows.map((order) => order.id))
          let groupValue = toDecimal(0)
          for (const order of group.rows) groupValue = addMoney(groupValue, orderValues.get(order.id) ?? 0)
          const groupValueNumber = round2Decimal(groupValue)
          // o3d-o97 r3: null when NO journal was raised. The guard below is on the batch's ROUNDED
          // total, so a window whose only member values at £0.004 stamps that order with an amount
          // and creates no journal at all — which is exactly the inference ("an amount implies a
          // pass that created a journal") the refund reversal used to rest on.
          let groupSyncLogId: string | null = null
          if (groupValueNumber > 0) {
            groupSyncLogId = await createPendingSyncLog(tx, {
              type: 'DAILY_BATCH_INVENTORY_ALLOC',
              referenceId,
              currency: baseCurrency,
              payload: {
                date: group.date,
                reference: `Inventory Allocation ${group.date} ${referenceId.slice(-8)}`,
                narration: `Daily inventory reclassification: ${group.rows.length} order(s), £${groupValueNumber.toFixed(2)}${lockedPeriodNarration(group.movedFromLockedDays, lockDate)}`,
                lines: [
                  { accountCode: settings.xero_allocated_inventory_account, description: `Daily inventory allocation — ${group.rows.length} order(s)`, debit: groupValueNumber },
                  { accountCode: settings.xero_inventory_account, description: `Daily inventory allocation — ${group.rows.length} order(s)`, credit: groupValueNumber },
                ],
                batchReferenceId: referenceId,
                batchDate: group.date,
                batchGroup: 'A2',
                batchEntityCount: group.rows.length,
                splitBatch: candidateWindow.hasMore, // o3d-f3a8 L-4: this pass's own window, not the previous pass's
                _postingMode: 'submitted',
              },
            }, undefined, 'shadow')
          }
          for (const order of group.rows) a2JournalByOrderId.set(order.id, { referenceId, syncLogId: groupSyncLogId })
          a2PostedGroups.push({ date: group.date, movedFromLockedDays: group.movedFromLockedDays })
        }

        // -----------------------------------------------------------------------------------
        // o3d-0i5y r10 (Codex round 10, finding 4) — THE WRITE REBASES ONTO THE ROW AS LOCKED.
        //
        // r9 moved the PLAN inside the transaction and under the orders' row locks, which was the
        // right half of the fix. This is the other half: the write the plan leads to. It rewrites the
        // WHOLE `costLayerSnapshot` array, and the front of that array is `alreadyRecorded` — entries
        // read at the top of this transaction and not touched by A2 since.
        //
        // One writer can change them in that window, and it is not covered by the sales-order lock:
        // `updateSnapshotsForCostLayerChange` rewrites `unitCostBase` in place on `order_allocations`
        // when a landed cost lands late. It takes no order lock (it selects by cost layer, across
        // every table that carries a snapshot), so it commits freely between A2's read and A2's
        // write — and then A2 writes the array it read and the correction is gone.
        //
        //   a layer bought at £4 is corrected to £5 while the batch runs. 10 recorded units on the
        //   row are repriced £40 -> £50 and the revaluation posts that £10 to COGS/Inventory.
        //   A2 then writes back its planned array, at £4. The row says £40 again while the ledger
        //   says £50, and Group B relieves those units at £4 when they ship: £10 of real cost never
        //   reaches COGS, permanently, and the refund reversal reverses the same £10 short.
        //
        // So the base is RE-READ under the row lock at the moment of writing, and this pass's own
        // entries are appended to THAT. A2 appends; it does not author what it merely read. The
        // append is unaffected — `recorded` and `consumed` are this pass's own valuations, stamped
        // with `postedUnitCostBase` — and a correction that lands after the lock waits for it, then
        // patches the array A2 committed.
        //
        // A base whose QUANTITY moved is a different matter and is refused: the revaluation cannot
        // change quantities or entry counts (it maps each entry to itself), so a base that grew or
        // shrank means a writer nothing here can account for, and the plan built on it — `outstanding`
        // above all — is describing a row that no longer exists. It cannot be reached today, because
        // every path that changes WHICH units are recorded takes the order lock this pass holds.
        const lockedRecords = await lockAllocationRecords(
          tx,
          accepted.flatMap((order) => order.allocations
            .filter((alloc) => allocationSnapshots.has(alloc.id))
            .map((alloc) => alloc.id)),
        )

        for (const order of accepted) {
          for (const alloc of order.allocations) {
            const next = allocationSnapshots.get(alloc.id)
            // `undefined` means "this row was already accounted and is not being changed". It is NOT
            // the same as `[]`, which is a deliberate stamp; writing `?? []` here would erase the
            // pinned layers of every row a previous pass posted (o3d-0i5y r5).
            if (!next) continue
            const lockedBase = parseCostLayerSnapshot(lockedRecords.get(alloc.id) ?? null)
            const plannedBaseQty = allocationBaseQty.get(alloc.id) ?? toDecimal(0)
            const lockedBaseQty = sumCostLayerSnapshotQty(lockedBase)
            if (!lockedBaseQty.eq(plannedBaseQty)) {
              throw new Error(
                `Allocation ${alloc.id} on order ${order.id} recorded ${plannedBaseQty.toString()} unit(s) when this `
                + `pass planned from it and ${lockedBaseQty.toString()} unit(s) under the write lock — the record moved `
                + 'under Group A2 and the plan built on it cannot be trusted',
              )
            }
            const written = [...lockedBase, ...(allocationAppends.get(alloc.id) ?? [])]
            await tx.orderAllocation.update({
              where: { id: alloc.id },
              data: {
                costLayerSnapshot: written as never,
                // o3d-o97 r3: the pounds this row contributed to the DR above, pinned beside the
                // layers it was pinned from. Revaluation rewrites those layers' unitCostBase in
                // the snapshot; it never posts to Allocated Inventory, so this figure is what a
                // refund of part of this row has to reverse at.
                //
                // o3d-0i5y r10 (rebase): read off the array actually WRITTEN — the record re-read
                // under the write lock plus this pass's appends — never the array this pass planned
                // from. A landed-cost correction landing mid-batch rewrites the former and not the
                // latter, and writing the planned copy back is how £10 of real cost never reaches
                // COGS. And the figure is the POSTED basis where the entries carry one, so an
                // earlier pass's pounds are the pounds it debited rather than what its layers have
                // been revalued to since; pre-r9 entries carry no posted basis, and for those the pin
                // is the only evidence there is, exactly as before.
                //
                // Where THIS pass raised no journal an EARLIER pass's record is left alone rather
                // than nulled: `undefined` is "do not update", while `null` would erase a debit that
                // is still standing and is the evidence-deletion o3d-o97 r4 refused.
                allocationBatchAmount: a2JournalByOrderId.get(order.id)?.syncLogId
                  ? roundQuantity(recordedPostedBasis(written), 4).toNumber()
                  : lockedBase.length > 0 ? undefined : null,
              },
            })
          }
          await tx.salesOrder.update({
            where: { id: order.id },
            data: {
              inventoryAllocatedDate: new Date(),
              inventoryAllocatedBatchRef: a2JournalByOrderId.get(order.id)?.referenceId,
              // o3d-o97 r3 + o3d-0i5y r5: the pounds A2 has debited to Allocated Inventory for this
              // order — ACCUMULATED, not replaced. o3d-o97 wrote this as one pass's figure because
              // the stamp only ever came off an order A2 was about to re-value in full. It does not
              // any more: `resetAllocationAccountingIfStaged` hands a stamped order back when the
              // declared set leaves NEW quantity, and A2 then posts that increment alone. Replacing
              // the figure would leave the order recording £20 of a £70 debit, and the refund's open
              // balance would strand the other £50 permanently.
              //
              // o3d-i0o6 r3 — AND THE ATTRIBUTION IS ACCUMULATED WITH IT, BY THE SAME CALL. The amount
              // was cumulative while the journal id, connector and account code beside it were
              // REPLACED by this pass, so the row said "£55, carried by the £5 journal" and a proof
              // read the second half as covering the first. `buildAllocationDebitOrderUpdate` produces
              // the running total, the appended pass history and those three columns TOGETHER — there
              // is no way to write the figure here without recording the pass that made it, which is
              // what stops the next connector from reintroducing the same gap by omission.
              ...buildAllocationDebitOrderUpdate({
                existingAmount: order.allocationBatchAmount,
                existingPasses: order.allocationBatchPasses,
                passAmount: orderValues.get(order.id) ?? 0,
                syncLogId: a2JournalByOrderId.get(order.id)?.syncLogId ?? null,
                connector: XERO_CONNECTOR,
                accountCode: settings.xero_allocated_inventory_account,
                batchRef: a2JournalByOrderId.get(order.id)?.referenceId ?? '',
                at: new Date(),
              }),
            },
          })
        }

        return { count: accepted.length, hasMore: candidateWindow.hasMore, journals: a2PostedGroups }
      })

      for (const journal of groupA2.journals) await reportLockedPeriodMoves('A2', journal.date, journal.movedFromLockedDays, lockDate)
      negativeBasisRefusals.push(...passRefusals)
      for (const refusal of passRefusals) {
        if (refusal.detail.orderId) refusedA2OrderIds.add(refusal.detail.orderId)
      }
      a2Accepted += groupA2.count
      a2HasMore = groupA2.hasMore
      result.groupA2 = a2Accepted
      result.hasMore.groupA2 = a2HasMore
      if (passRefusals.length === 0 || !groupA2.hasMore) break
      // o3d-f3a8 L-2: bound the exclusion list. Refused orders do not spend batch slots, so without a
      // cap a large blocked backlog is walked in full every run and `notIn` eventually exceeds
      // Prisma's bind-parameter limit, failing every later pass. The remainder waits for the next run.
      if (refusedA2OrderIds.size >= DAILY_BATCH_MAX_EXCLUDED_IDS) break
    }
  } catch (e) {
    result.errors.push(`Group A2 error: ${String(e)}`)
  }

  // An order with nothing to ship gets its release record here, so the pass below releases its deferred revenue.
  try {
    batchLock.assertHeld('release records for orders with nothing to ship')
    if (!lockBlocked) {
      const releases = await db.$transaction((tx) => recordNoShipmentReleases(tx, batchLimit), GROUP_B_TX_OPTIONS)
      if (releases.hasMore) result.hasMore.groupB = true
      if (releases.withoutWarehouse > 0) result.errors.push(`Group B: ${releases.withoutWarehouse} completed order(s) with nothing to ship keep their deferred revenue because IMS has no warehouse to record the release against`)
    }
  } catch (e) {
    result.errors.push(`Group B (orders with nothing to ship) error: ${String(e)}`)
  }
  await runGroupB('paid')


    // cogs-audit scjz.60.4: sweep the inventory subledger-vs-GL rounding residue to
    // the rounding-difference account. Runs after the batch postings so the GL/
    // subledger snapshots it compares already reflect this run's journals. Guarded:
    //  - a rounding-difference account must be configured (its absence is the opt-out;
    //    residue is then accepted within tolerance, no line posted),
    //  - the comparison must be available (both GL accounts mapped AND point-in-time
    //    snapshots exist for the as-of date), and
    //  - the gap must be pure accumulated rounding ('sweep'); a material gap ('flag')
    //    is surfaced by the reconciliation invariant and NEVER swept (sweeping it
    //    would mask a genuine misstatement).
    // Idempotent per as-of date via dailyBatchRecreateVerdict, so re-running the batch the
    // same period never double-posts. A failure here must never abort the batch — the
    // core postings already committed.
    result.inventoryReconciliationSwept = null
    try {
      const reconciliation = await loadInventoryGlReconciliation()
      const journal = buildInventoryReconciliationSweepJournal(reconciliation, {
        inventoryAccount: settings.xero_inventory_account ?? '',
        roundingAccount: settings.xero_rounding_difference_account ?? '',
        currency: baseCurrency,
      })
      if (journal && !(await skipJournalInLockedPeriod('The inventory reconciliation sweep journal', journal.date, lockDate))) {
        const referenceId = `INVRECON-${journal.date}`
        // o3d-o97 r6: the same idempotency guard the recreate sweep uses, and for the same reason —
        // a CANCELLED sweep journal for this as-of date does not establish that nothing was posted,
        // so it blocks a second one and is reported rather than silently re-raised.
        const reconciliationVerdict = await dailyBatchRecreateVerdict('DAILY_BATCH_INVENTORY_RECONCILIATION', referenceId)
        if (reconciliationVerdict.refusal) result.errors.push(reconciliationVerdict.refusal)
        if (!reconciliationVerdict.blocked) {
          await db.$transaction((tx) => createPendingSyncLog(tx, {
            type: 'DAILY_BATCH_INVENTORY_RECONCILIATION',
            referenceId,
            currency: baseCurrency,
            payload: {
              date: journal.date,
              reference: `Inventory reconciliation ${journal.date}`,
              narration: journal.narration,
              lines: journal.lines,
              batchReferenceId: referenceId,
              batchDate: journal.date,
              batchGroup: 'INVENTORY_RECONCILIATION',
              _postingMode: 'submitted',
            },
          }))
          // delta is signed (subledger - GL); records both magnitude and direction.
          result.inventoryReconciliationSwept = journal.subledgerHigher ? journal.amount : -journal.amount
        }
      }
    } catch (e) {
      result.errors.push(`Inventory reconciliation sweep error: ${String(e)}`)
    }

    // khdw: COGS subledger-vs-GL rounding sweep — same guard/idempotency/safety as
    // the inventory sweep above, on the COGS account. Reconciles the PERIOD MOVEMENT
    // (Σ dispatch cogsBatchAmount − Σ refund cogsReversalBase over the GL window) vs
    // the COGS account GL movement; sub-penny → swept, material → flagged (never
    // swept). Independent of inventory; a failure must never abort the batch.
    result.cogsReconciliationSwept = null
    try {
      const reconciliation = await loadCogsGlReconciliation()
      const journal = buildCogsReconciliationSweepJournal(reconciliation, {
        cogsAccount: settings.xero_cogs_account ?? '',
        roundingAccount: settings.xero_rounding_difference_account ?? '',
        currency: baseCurrency,
      })
      if (journal && !(await skipJournalInLockedPeriod('The COGS reconciliation sweep journal', journal.date, lockDate))) {
        const referenceId = `COGSRECON-${journal.date}`
        // o3d-o97 r6: the same idempotency guard the recreate sweep uses, and for the same reason —
        // a CANCELLED sweep journal for this as-of date does not establish that nothing was posted,
        // so it blocks a second one and is reported rather than silently re-raised.
        const reconciliationVerdict = await dailyBatchRecreateVerdict('DAILY_BATCH_COGS_RECONCILIATION', referenceId)
        if (reconciliationVerdict.refusal) result.errors.push(reconciliationVerdict.refusal)
        if (!reconciliationVerdict.blocked) {
          await db.$transaction((tx) => createPendingSyncLog(tx, {
            type: 'DAILY_BATCH_COGS_RECONCILIATION',
            referenceId,
            currency: baseCurrency,
            payload: {
              date: journal.date,
              reference: `COGS reconciliation ${journal.date}`,
              narration: journal.narration,
              lines: journal.lines,
              batchReferenceId: referenceId,
              batchDate: journal.date,
              batchGroup: 'COGS_RECONCILIATION',
              _postingMode: 'submitted',
            },
          }))
          // delta is signed (subledger - GL); records both magnitude and direction.
          result.cogsReconciliationSwept = journal.subledgerHigher ? journal.amount : -journal.amount
        }
      }
    } catch (e) {
      result.errors.push(`COGS reconciliation sweep error: ${String(e)}`)
    }

    // 6oyu.4 (khdw): STOCK_IN_TRANSIT subledger-vs-GL rounding sweep — same
    // guard/idempotency/safety as the inventory + COGS sweeps above, on the transit
    // clearing account. Reconciles the PERIOD MOVEMENT (Σ signed transit subledger
    // rows over the GL window) vs the transit account GL movement; sub-penny → swept,
    // material → flagged (never swept — an uninstrumented transit flow or a genuine
    // misstatement must surface, not be masked). Independent of inventory/COGS; a
    // failure must never abort the batch (the core postings already committed).
    result.transitReconciliationSwept = null
    try {
      const reconciliation = await loadTransitGlReconciliation()
      const journal = buildTransitReconciliationSweepJournal(reconciliation, {
        transitAccount: settings.xero_transit_account ?? '',
        roundingAccount: settings.xero_rounding_difference_account ?? '',
        currency: baseCurrency,
      })
      if (journal && !(await skipJournalInLockedPeriod('The transit reconciliation sweep journal', journal.date, lockDate))) {
        const referenceId = `TRANSITRECON-${journal.date}`
        // o3d-o97 r6: the same idempotency guard the recreate sweep uses, and for the same reason —
        // a CANCELLED sweep journal for this as-of date does not establish that nothing was posted,
        // so it blocks a second one and is reported rather than silently re-raised.
        const reconciliationVerdict = await dailyBatchRecreateVerdict('DAILY_BATCH_TRANSIT_RECONCILIATION', referenceId)
        if (reconciliationVerdict.refusal) result.errors.push(reconciliationVerdict.refusal)
        if (!reconciliationVerdict.blocked) {
          await db.$transaction((tx) => createPendingSyncLog(tx, {
            type: 'DAILY_BATCH_TRANSIT_RECONCILIATION',
            referenceId,
            currency: baseCurrency,
            payload: {
              date: journal.date,
              reference: `Transit reconciliation ${journal.date}`,
              narration: journal.narration,
              lines: journal.lines,
              batchReferenceId: referenceId,
              batchDate: journal.date,
              batchGroup: 'TRANSIT_RECONCILIATION',
              _postingMode: 'submitted',
            },
          }))
          // delta is signed (subledger - GL); records both magnitude and direction.
          result.transitReconciliationSwept = journal.subledgerHigher ? journal.amount : -journal.amount
        }
      }
    } catch (e) {
      result.errors.push(`Transit reconciliation sweep error: ${String(e)}`)
    }

    await stageGrirReclassJournals(settings, baseCurrency, dateContext, batchLimit, result)

    await reportNegativeBasisRefusals(result, negativeBasisRefusals)

    // Log summary
    if (result.groupA1 > 0 || result.groupA2 > 0 || result.groupB > 0) {
      await logActivity({
        entityType: 'SYSTEM',
        action: 'xero_daily_batch',
        tag: 'sync',
        level: 'INFO',
        description: `Daily batch: A1=${result.groupA1} deferred, A2=${result.groupA2} allocated, B=${result.groupB} shipped`,
        metadata: result,
        resolveUser: false,
      })
    }

    return result
  } finally {
    await batchLock.release()
  }
}
