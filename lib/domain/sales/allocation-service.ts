import { markWcOrderDirtyForStockGuard } from '@/lib/connectors/woocommerce/sync/stock-dirty-orders'
import { partlyCreditedTaskText, readCancelledInvoiceCredit } from '@/lib/domain/sales/cancelled-order-refund'
import { raiseOwedRestTasks } from '@/lib/domain/returns/owed-rest-task'
import { caseMoneyCancelRefusal } from '@/lib/domain/returns/cancel-guard'
import { restageReturnCasesOfOrder } from '@/lib/domain/returns/stage'
import { MOVED_STOCK_HOLD_REFUSAL, OPEN_MOVED_STOCK_TASK } from '@/lib/domain/wms/moved-stock-hold'
import { isKitIgnoredComponentType } from '@/lib/products/kit-component-policy'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { randomUUID } from 'node:crypto'
import { isAwaitingShopPayment, DEMOTION_FACTS_SELECT, demotionBlocker, demotionFactsOf } from '@/lib/domain/sales/awaiting-payment'
import { markWmsScopeDirtyInTx } from '@/lib/domain/wms/scope-dirty'
import { readReturnConditionCheckEnabled } from '@/lib/domain/inventory/quarantine-warehouse'
import { allocatableWarehouseWhere } from '@/lib/domain/sales/allocatable-warehouses'

import { Prisma } from '@/app/generated/prisma/client'
import type { db } from '@/lib/db'
import type { AccountingEnqueueOutcome } from '@/lib/accounting'
import {
  availableQtyFromRequirements,
  calculateDecimalCoverageByLine,
  calculateDecimalFulfillmentCoverage,
  canonicalFulfillmentQty,
  findDisproportionateFulfillmentComponent,
  floorFulfillmentQty,
  fulfillmentCoverageQuantisationSlack,
  requirementsMapToDecimalRows,
  scaleFulfillmentRequirements,
  type DecimalFulfillmentRequirement,
} from '@/lib/products/fulfillment-coverage'
import { planUnshippedTrim, unshippedDemandRemains, type TrimStep } from '@/lib/domain/sales/refund-unshipped-trim-plan'
import {
  loadFulfillmentProductGraph,
  type FulfillmentGraphNode,
} from '@/lib/products/kit-fulfillment'
import {
  captureFulfillmentRequirementSnapshot,
  hasFulfillmentRequirementSnapshot,
  lineFulfillmentLeafProductIds,
  lineFulfillmentRequirements,
  parseFulfillmentRequirementSnapshot,
  selectCapturableLineIds,
  type SnapshotResolvableLine,
} from '@/lib/products/fulfillment-requirement-snapshot'
import { buildBackorderReport, type BackorderReportLine } from '@/lib/domain/inventory/backorder-report'
import {
  RESERVATION_RELEASING_SHIPMENT_STATUS,
  UNCOMMITTED_SHIPMENT_STATUS,
  allocationScopeKey,
  residualAllocationRows,
  residualAllocationRowsForOrder,
  type AllocationScope,
} from '@/lib/domain/inventory/reservation-residual'
import {
  EMPTY_PENDING_SHIPMENT_RECONCILIATION,
  reconcilePendingShipments,
  type RetiredPendingShipment,
} from '@/lib/domain/sales/pending-shipment-reconciliation'
import { resolveStagedAllocationDebit } from '@/lib/domain/accounting/allocated-inventory-debit'
import { logActivityInTransaction } from '@/lib/activity-log'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { isInvoiceGoneDeferral } from '@/lib/domain/accounting/invoice-basis-deferral'
import { ALLOCATION_ROUNDED_AWAY_ACTION } from '@/lib/domain/accounting/allocation-rounding-record'
import { NO_REFUND_CLOSE_ACTION, assessNoRefundClose, warehouseScopeOpen, type NoRefundCloseFacts } from '@/lib/domain/sales/no-refund-close'
import { allocationOpenBalanceFromSources, proveAllocationDebitPosting } from '@/lib/domain/accounting/allocation-debit-posting-proof'
import {
  assertNoSalesInvoicePostingInFlight,
  cancelPendingSalesInvoiceSyncForOrder,
  cancelWithPostedInvoiceMessage,
  cancelledWithPostedInvoiceTaskText,
  findPostedSalesInvoiceSync,
} from '@/lib/domain/accounting/cancel-order-invoice-sync'
import { raiseWmsOperatorTask } from '@/lib/domain/wms/operator-tasks'
import { PermanentStatusTransitionError, STATUS_GUARD_REFUSAL_PREFIX } from '@/lib/domain/sales/status-transition-errors'
import {
  validateManualSalesOrderStatusTransition,
  validateSalesOrderStatusTransition,
} from '@/lib/domain/workflows/action-guards'
import type { SalesOrderStatus } from '@/lib/domain/workflows/status-types'
import { applyPegCapsToStockMap, applyPegHoldsToStockMap, evaluateOrderPegsInTx, loadPegContext } from '@/lib/domain/sales/peg-service'
import { LEDGER_STANDING_SELECT, isShadowedObligation, workSlotStanding, type LedgerStandingRow } from '@/lib/domain/accounting/ledger-standing'
import { addMoney, roundQuantity, toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { withSavepoint } from '@/lib/db/savepoint'
import { clearOrderAllocatedReversalRefusals, type PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'
import { loadNettedRefundLines } from '@/lib/domain/sales/refund-demand-netting'
import {
  accountedAllocationQty,
  cappedRelievedQty,
  parseCostLayerSnapshot,
  reduceSnapshotByQty,
  serializeCostLayerSnapshot,
  sumCostLayerSnapshotQty,
  splitSnapshotByRefunds,
  sumPostedCostLayerSnapshot,
  takeFromSnapshotEntries,
  type CostLayerSnapshotEntry,
  type SerializedCostLayerSnapshotEntry,
} from '@/lib/cost-layer-snapshots'
import { loadRefundRelievedEntriesByAllocation } from '@/lib/domain/sales/refund-relieved-units'
import { businessDateYmd } from '@/lib/business-date'
import { buildAllocationDebitUnstageUpdate, parseAllocationDebitPasses, sumAllocationDebitPasses } from '@/lib/domain/accounting/allocation-debit-passes'
import { findDurableShadowRecords, shadowRecordNamesSyncLog } from '@/lib/domain/outbound-shadow/durable-evidence'
import { destinationAndOperationForSyncType, xeroProducerSeamVerdict } from '@/lib/domain/accounting/xero-producer-seam'
import { withScannerActivity } from '@/lib/mobile/principal'
import { findWaitingRefund } from '@/lib/domain/sales/refund-staging-pending'
import { WAITING_REFUND_RESERVATIONS_REFUSAL } from '@/lib/domain/sales/waiting-refund-text'

export const ALLOCATION_TX_OPTIONS = { maxWait: 5000, timeout: 20000 }

const ALLOCATION_EPSILON = 0.000001
const ALLOCATION_EPSILON_DECIMAL = new Prisma.Decimal('0.000001')

/**
 * Quantise `OrderAllocation.qty` to the scale it is persisted at, with the SAME rounding Postgres
 * `numeric(12,4)` applies on write (half-up). One name for the whole chain: see
 * {@link FULFILLMENT_QTY_DP}, which `ShipmentLine.qty`, `SalesOrderLine.qty` and
 * `ProductComponent.qty` share.
 *
 * THE ONE CANONICAL REPRESENTATION (o3d-4kfh r6, Codex finding 2). Everything downstream reads the
 * PERSISTED row: the reservation residual, `confirmSalesOrderShipments`, the draft reconciler, the
 * accounting sub-ledger and the `stock_reserved_source_mismatch` census. So a computed quantity the
 * column cannot hold is not a quantity IMS has — it is a quantity IMS is about to round. Deciding
 * equality, feasibility, the release and the reserve against three different renderings of "the
 * same" number is what let reservedQty and the rows disagree by 0.00002 per fractional-KIT run.
 *
 * Not a floor and not a truncation: flooring each row independently breaks the KIT proportionality
 * invariant, and disagrees with what the column would have stored anyway.
 *
 * o3d-i4qd — WHAT THIS DOES AND DOES NOT SETTLE. It settles the WRITE: the row, the reservation
 * delta and the unchanged-set comparison are now one number. It does NOT make the requirement
 * representable, and nothing can: 0.5 kits of a 0.3333 component is 0.16665 and the column holds
 * four decimals. So every READER that compares a computed requirement against a stored quantity
 * must quantise its own side too — `findDisproportionateFulfillmentComponent`,
 * `fulfillmentCoverageQuantisationSlack` and `selectOrdersNeedingAllocation` are the three places
 * that do, and before they did, a fractional kit was refused at dispatch by the very rows this
 * function wrote.
 *
 * o3d-aqke (Codex r1 finding 2) — THE RESIDUAL THIS USED TO KEEP IS NOW CLOSED AT THE OTHER END,
 * and the note that stood here was wrong about how it ended. It said that rounding half-up could
 * land a row at most half an ulp ABOVE the availability the allocator proved, and called that a
 * deliberate trade because the over-claim was "recoverable and visible to the census". It is
 * neither. `stock_levels` carries a VALIDATED check constraint
 * (`stock_levels_reserved_qty_lte_quantity`, migration 20260624120000), so the reserve that follows
 * the row does not over-claim — it raises a check violation and ABORTS THE WHOLE ALLOCATION
 * TRANSACTION. Nothing is written, so there is nothing for a census to see; the operator gets a raw
 * Postgres constraint name and no statement of what IMS was trying to do or how to proceed. It is
 * the branch's own wedge shape one layer down: the allocator computes a figure its own storage
 * layer then rejects.
 *
 * The fix is NOT to round the row differently — the single half-up rounding after the whole
 * multiplication is the rule this branch exists to enforce. It is to stop planning against a
 * ceiling the canonical row cannot honour: availability is now floored to the canonical scale
 * BEFORE feasibility is decided (see `floorAvailableStockMapToCanonicalScale`), which makes
 * `canonicalAllocationQty(requirement) <= flooredAvailability <= availability` true by
 * construction. Quantisation still happens once, here, on the computed side; what moved is the
 * LIMIT, and a limit is floored rather than rounded precisely because it must never authorise
 * something that is not there.
 */
export function canonicalAllocationQty(qty: DecimalInput): Prisma.Decimal {
  return canonicalFulfillmentQty(qty)
}

export type AllocationServiceClient = Prisma.TransactionClient | typeof db

export type AllocateSalesOrderInput = {
  orderId: string
  /** The client passed is the caller's open transaction: run the allocation in it (no nested transaction). */
  runInCallerTransaction?: boolean
  refuseIfShipmentsExist?: boolean
  /**
   * o3d-4kfh r5 (Codex finding 4): the NARROWER refusal — decline only when a COMMITTED
   * (non-PENDING) shipment exists, and proceed when the order's only shipments are PENDING drafts.
   *
   * `refuseIfShipmentsExist` predates `reconcilePendingShipments`. It exists because rebuilding
   * `OrderAllocation` while leaving stale draft ShipmentLines behind produced a dispatch against
   * rows that no longer matched. That hazard is now closed at the source: every allocation rewrite
   * reconciles the drafts against the rows it just wrote, retiring exactly the ones it unbacked and
   * leaving the rest — with their tracking metadata — alone.
   *
   * Keeping the blanket refusal after that turned a fix into a trap: the overallocation rebalancer
   * releases ONE (product, warehouse) row at a time, so trimming leaf A of an A+B kit leaves sibling
   * B disproportionate, and its post-release FIFO pass is what is supposed to rebuild the order. The
   * selective reconciler now RETAINS an unrelated still-backed PENDING draft — and that retained
   * draft made the rebuild refuse, stranding B's reservation until it failed integrity at
   * confirm-for-picking. The flat census does not report it.
   *
   * A non-PENDING shipment still refuses: those are commitments, and rebuilding rows underneath one
   * is the original hazard.
   */
  refuseIfCommittedShipmentsExist?: boolean
  /**
   * With `refuseIfShipmentsExist`: instead of declining once a shipment exists, give back the UNSHIPPED reservation of
   * the units a refund took off the order (see `trimUnshippedAllocationsForRefundTx`). Shipped quantity, shipments and
   * the rows they retain are left alone. Has no effect on an order with no shipment, which is rebuilt as usual.
   */
  trimUnshippedWhenShipmentsExist?: boolean
  /**
   * o3d-67y (Codex review r11): run INSIDE the allocation transaction, after reservations are mutated and
   * immediately before it commits, ONLY on the committed (non-refused) path. Lets the caller atomically mark a
   * durable backstop resolved so a redundant, non-idempotent re-allocation cannot run in the window between the
   * allocation commit and a separate resolve. A throw here rolls the allocation back (the backstop then retries).
   */
  onReconciledInTx?: (tx: Prisma.TransactionClient) => Promise<void>
  /**
   * o3d-6ab: the set of statuses the order must STILL be in when the row lock is acquired, for this
   * allocation to be legitimate. Batch callers (the backorder allocator, the periodic reallocation
   * sweep) pick candidates by status OUTSIDE the lock; the lock serializes the writes but does not
   * revalidate the REASON for writing, so an order that moved PROCESSING→ON_HOLD (or →PICKING) in the
   * selection→lock window would still be released, deleted, recreated and re-reserved. When set and the
   * under-lock status is not in the set, allocation is an explicit no-op: nothing is written, and the
   * result is `skipped` — NOT an error (the caller's premise simply expired; another actor now owns the
   * order). Leave unset for user- and event-driven callers that allocate a specific order on purpose.
   *
   * CANCELLED / refundStatus=FULL are deliberately exempt: those already take the zero-demand path
   * below, which RELEASES reservations. Deallocation is always safe and always wanted, so the guard
   * must not turn it into a no-op that strands reservations on a cancelled order.
   */
  requireStatusUnderLock?: readonly SalesOrderStatus[]
  /**
   * o3d-6zr2: the acting user, for the pending-shipment retirement record this allocation may write.
   * That record is written through the transaction client (`reconcilePendingShipments`), which
   * cannot resolve a session, so the identity has to arrive from the action boundary. Leave null on
   * the cron/batch paths (the reallocation sweep, the overallocation rebalancer): they genuinely
   * have no user, and inventing one would be worse than recording none.
   */
  userId?: string | null
  /**
   * SO-to-PO pegging: the receipt's peg pass. A pegged line may grow only by the stock that has landed for its pegs (on top of
   * what it already holds), so a pegged order cannot take free stock an older order is owed just because it is allocated first.
   * Leave unset for every other caller: they allocate the line's whole demand from what other orders' pegs leave free.
   */
  capPeggedLines?: boolean
}

export type AllocateSalesOrderResult = {
  success: boolean
  error?: string
  syncProductIds: string[]
  allocationCount: number
  unallocatedLines: AllocationUnallocatedLine[]
  unallocatedQty: number
  backorderLineCount: number
  /**
   * o3d-4kfh r4: the PENDING drafts this rewrite invalidated and retired, with their tracking /
   * shipping-service metadata. Reported so the caller can log something an operator can correlate
   * against an externally purchased label — a bare count cannot be.
   */
  retiredPendingShipments?: RetiredPendingShipment[]
  orderRef?: string
  isShoppingOrder?: boolean
  shipFromWarehouseId?: string | null
  logAttempt?: boolean
  // o3d-67y: true when refuseIfShipmentsExist declined because a shipment exists — the
  // reservation was deliberately left untouched (not a failure, not a reconciliation).
  refused?: boolean
  // A refund of this order is still waiting for its accounting (findWaitingRefund): nothing was written. Not `refused`,
  // which means a shipment exists; `error` carries the operator text for the buttons and the callers that roll back.
  waitingForRefund?: boolean
  // o3d-6ab: true when requireStatusUnderLock was set and the under-lock status was no longer
  // allocation-eligible. Explicit no-op: nothing was written, nothing was committed, and it is NOT a
  // failure — `error` is undefined so batch callers don't log it as one.
  skipped?: boolean
  // o3d-6ab: the under-lock status that caused the skip, for logging/telemetry.
  skippedStatus?: SalesOrderStatus
  /** True when the run computed the set the order already held and moved no status: it allocated nothing. */
  unchanged?: boolean
}

export type AllocationUnallocatedLine = Pick<
  BackorderReportLine,
  | 'lineId'
  | 'productId'
  | 'sku'
  | 'description'
  | 'orderedQty'
  | 'committedShipmentQty'
  | 'allocatedQty'
  | 'unallocatedQty'
  | 'backorderEligible'
  | 'reason'
> & { componentBlockers: string[] }

type AllocationRowInput = {
  lineId: string
  productId: string
  warehouseId: string
  qty: Prisma.Decimal
}

type DecimalStockMap = Map<string, Map<string, Prisma.Decimal>>

function canRunTransaction(
  client: AllocationServiceClient,
): client is typeof db {
  return typeof (client as typeof db).$transaction === 'function'
}

export function buildAvailableStockMap(
  rows: Array<{ productId: string; warehouseId: string; quantity: DecimalInput; reservedQty: DecimalInput }>,
): DecimalStockMap {
  const stockMap: DecimalStockMap = new Map()
  for (const row of rows) {
    let byWarehouse = stockMap.get(row.productId)
    if (!byWarehouse) {
      byWarehouse = new Map<string, Prisma.Decimal>()
      stockMap.set(row.productId, byWarehouse)
    }
    byWarehouse.set(
      row.warehouseId,
      Prisma.Decimal.max(new Prisma.Decimal(0), toDecimal(row.quantity).sub(toDecimal(row.reservedQty))),
    )
  }
  return stockMap
}

/**
 * Available stock with THIS order's own reservation added back, so a recomputation is not fighting
 * reservations it already holds.
 *
 * `ownRows` MUST be residual rows (`residualAllocationRows`) — this order's LIVE reservation, not
 * its retained `OrderAllocation` quantities. Raw rows over-state ownQty on a dispatched order,
 * which under-computes `otherReservedQty` by the shipped amount and lets this order allocate
 * straight into another order's live reservation (o3d-4kfh).
 */
export function buildAvailableStockMapIncludingOwnReservations(
  stockRows: Array<{ productId: string; warehouseId: string; quantity: DecimalInput; reservedQty: DecimalInput }>,
  ownRows: Array<{ productId: string; warehouseId: string; qty: DecimalInput }>,
): DecimalStockMap {
  const ownByProductWarehouse = new Map<string, Prisma.Decimal>()
  for (const row of ownRows) {
    const key = `${row.productId}:${row.warehouseId}`
    ownByProductWarehouse.set(
      key,
      (ownByProductWarehouse.get(key) ?? new Prisma.Decimal(0)).add(toDecimal(row.qty)),
    )
  }

  const stockMap: DecimalStockMap = new Map()
  for (const row of stockRows) {
    const quantity = toDecimal(row.quantity)
    const reservedQty = toDecimal(row.reservedQty)
    const ownQty = ownByProductWarehouse.get(`${row.productId}:${row.warehouseId}`) ?? new Prisma.Decimal(0)
    if (ownQty.gt(reservedQty.add(ALLOCATION_EPSILON_DECIMAL))) {
      console.warn(
        `[allocation-service] own allocations exceed reserved stock for product ${row.productId} in warehouse ${row.warehouseId}; reservedQty=${reservedQty.toString()}, ownQty=${ownQty.toString()}`,
      )
    }
    const otherReservedQty = Prisma.Decimal.max(new Prisma.Decimal(0), reservedQty.sub(ownQty))
    const available = Prisma.Decimal.max(new Prisma.Decimal(0), quantity.sub(otherReservedQty))

    let byWarehouse = stockMap.get(row.productId)
    if (!byWarehouse) {
      byWarehouse = new Map<string, Prisma.Decimal>()
      stockMap.set(row.productId, byWarehouse)
    }
    byWarehouse.set(row.warehouseId, available)
  }
  return stockMap
}

/**
 * (product, warehouse) scopes where this order's OWN LIVE reservation exceeds what is actually
 * reserved against it (o3d-4kfh).
 *
 * `ownRows` MUST be residual rows (`residualAllocationRows`), never raw `OrderAllocation` rows.
 * Dispatch decrements reservedQty and retains the allocation row, so on any partially or fully
 * dispatched order `rawQty > reservedQty` is the CORRECT steady state — feeding raw rows here made
 * this fire on healthy data, which is exactly the noise that hid the real leak.
 *
 * Detection only. The unconditional release/delete/recreate/reserve cycle does NOT repair such a
 * row — it releases this order's own quantity and reserves the same quantity straight back, which
 * nets to zero against the discrepancy. So neither allocating nor short-circuiting fixes it, and
 * forcing a rewrite would only reintroduce churn.
 *
 * With the release paths fixed to release residuals and to fail closed rather than floor a whole
 * scope to zero, the leak that GENERATED these shortfalls is gone. A surviving report now means a
 * writer outside these paths, and `invariants.ts` (`stock_reserved_source_mismatch`) is the census.
 */
export function findUnderReservedScopes(
  stockRows: Array<{ productId: string; warehouseId: string; reservedQty: DecimalInput }>,
  ownRows: Array<{ productId: string; warehouseId: string; qty: DecimalInput }>,
): Array<{ productId: string; warehouseId: string }> {
  const ownByScope = new Map<string, Prisma.Decimal>()
  for (const row of ownRows) {
    const key = `${row.productId}:${row.warehouseId}`
    ownByScope.set(key, (ownByScope.get(key) ?? new Prisma.Decimal(0)).add(toDecimal(row.qty)))
  }

  const scopes: Array<{ productId: string; warehouseId: string }> = []
  for (const row of stockRows) {
    const ownQty = ownByScope.get(`${row.productId}:${row.warehouseId}`)
    if (!ownQty) continue
    if (ownQty.gt(toDecimal(row.reservedQty).add(ALLOCATION_EPSILON_DECIMAL))) {
      scopes.push({ productId: row.productId, warehouseId: row.warehouseId })
    }
  }
  return scopes
}

function cloneAvailableStockMap(
  stockMap: DecimalStockMap,
): DecimalStockMap {
  const copy: DecimalStockMap = new Map()
  for (const [productId, byWarehouse] of stockMap) {
    copy.set(productId, new Map(byWarehouse))
  }
  return copy
}

/**
 * THE CEILING THE ALLOCATOR PLANS AGAINST, AT THE SCALE IT CAN ACTUALLY WRITE (o3d-aqke, Codex r1
 * finding 2).
 *
 * `StockLevel.quantity` and `reservedQty` are `Decimal(14,6)`; `OrderAllocation.qty` is
 * `Decimal(12,4)`. So availability routinely carries two decimals an allocation row cannot hold,
 * and `canonicalAllocationQty` — correctly half-up, once, after the whole multiplication — can move
 * the computed requirement UP into them. Feasibility decided against the raw 6dp figure therefore
 * proves something the write cannot honour, and `stock_levels_reserved_qty_lte_quantity` is a
 * VALIDATED check constraint: the reserve does not over-book, it aborts the transaction.
 *
 * Flooring here is not "quantising the stored side". Nothing is written and nothing is re-rounded:
 * this is the derived `quantity - otherReserved` budget the plan is drawn against, and it is
 * TRUNCATED (never half-up) because a ceiling that rounded up would authorise stock that does not
 * exist. The most it discards is one ulp of a column no allocation row could have represented.
 *
 * Applied to `tempStock` on every delta too, so the invariant "this map is a canonical-scale
 * budget" survives multi-line and multi-warehouse passes: `floor4(A - r) = A - ceil4(r)`, which is
 * never above `A - canonicalAllocationQty(r)`, so each successive line is bounded by what its
 * predecessors will actually persist rather than by what they computed.
 */
export function floorAvailableStockMapToCanonicalScale(stockMap: DecimalStockMap): DecimalStockMap {
  for (const byWarehouse of stockMap.values()) {
    for (const [warehouseId, available] of byWarehouse) {
      byWarehouse.set(warehouseId, floorFulfillmentQty(available))
    }
  }
  return stockMap
}

function applyRequirementDeltaToAvailableMap(
  stockMap: DecimalStockMap,
  requirements: Map<string, DecimalInput>,
  warehouseId: string,
  direction: 'reserve' | 'release',
) {
  for (const [productId, qty] of requirements) {
    const byWarehouse = stockMap.get(productId) ?? new Map<string, Prisma.Decimal>()
    const current = byWarehouse.get(warehouseId) ?? new Prisma.Decimal(0)
    const delta = toDecimal(qty)
    byWarehouse.set(
      warehouseId,
      // Floored, not rounded, and for the same reason the map was floored when it was built: this
      // is the REMAINING BUDGET, and the row that consumed it will be written at the canonical
      // scale by `canonicalAllocationQty`. Leaving the raw remainder here would hand the next line
      // a ceiling its own persisted row could exceed, which is the whole of Codex r1 finding 2.
      floorFulfillmentQty(direction === 'reserve' ? current.sub(delta) : current.add(delta)),
    )
    stockMap.set(productId, byWarehouse)
  }
}

/**
 * Which sales orders each open transaction has row-locked (o3d-3zgy).
 *
 * Postgres cannot answer this for us: an uncontended `SELECT ... FOR UPDATE` records the lock in the
 * tuple header, not in `pg_locks`, so there is nothing to query. This registry is therefore an
 * IN-PROCESS assertion aid, not a distributed guarantee — its job is to make a caller that forgot to
 * hoist the lock fail loudly instead of silently reopening the delete race.
 *
 * Keyed weakly on the transaction client, so entries disappear with the transaction object and
 * nothing has to clean up on commit or rollback.
 */
const ordersLockedByTx = new WeakMap<object, Set<string>>()

/** Has THIS transaction already row-locked this order? See ordersLockedByTx for the caveats. */
export function hasLockedSalesOrder(tx: Prisma.TransactionClient, orderId: string): boolean {
  return ordersLockedByTx.get(tx as object)?.has(orderId) ?? false
}

export async function lockSalesOrder(
  tx: Prisma.TransactionClient,
  orderId: string,
): Promise<void> {
  await tx.$queryRaw(
    Prisma.sql`SELECT id FROM "sales_orders" WHERE id = ${orderId} FOR UPDATE`,
  )
  // Recorded AFTER the lock is actually held, so a failed lock never registers.
  const locked = ordersLockedByTx.get(tx as object)
  if (locked) locked.add(orderId)
  else ordersLockedByTx.set(tx as object, new Set([orderId]))
}

// LOCK-ORDER RULE for stock_levels: every multi-row lock takes rows in ("productId","warehouseId") order. A caller that would lock rows one at a time
// in the order its lines were entered (transfer validation, manufacturing start/complete) must first call this with all its products so the shared
// order is taken up front; the per-row locks that follow re-take rows already held. A single-row statement (both columns pinned) needs no order.
// order_allocations rows are a different table with a different order (id), shared with the Xero lockAllocationRecords.
export async function lockStockLevels(
  tx: Prisma.TransactionClient,
  productIds: string[],
  warehouseIds: string[],
): Promise<void> {
  if (productIds.length === 0 || warehouseIds.length === 0) return
  await tx.$queryRaw(
    Prisma.sql`
      SELECT id
      FROM "stock_levels"
      WHERE "productId" IN (${Prisma.join(productIds)})
        AND "warehouseId" IN (${Prisma.join(warehouseIds)})
      ORDER BY "productId", "warehouseId"
      FOR UPDATE
    `,
  )
}

/**
 * The journal-safe check: would this proposed allocation set destroy evidence a Group B journal
 * has already posted against? (o3d-0i5y r4)
 *
 * Two ways to fail, and the message names which row and by how much, because "allocation change
 * refused" with no coordinates is not something an operator can act on:
 *
 *   - the caller DECLARED NOTHING. It cannot be permitted, because nothing it says can be checked.
 *     The remedy is stated outright: re-allocate the order, which does declare its set.
 *   - the declared set drops a posted row, or covers less of it than the journal posted. That
 *     really is the destructive case the original refusal existed for, and there is no way to
 *     write it safely — the remedy is a refund/return, which reverses through the very rows this
 *     refuses to disturb.
 *
 * Compared with the allocation epsilon, not exactly: `persistedAllocations` is canonicalised to
 * `numeric(12,4)` and a fractional-KIT component can round half an ulp below the raw shipped
 * quantity it covers. Refusing the whole recovery over 0.00005 of a component would be the same
 * over-refusal in miniature.
 */
async function assertJournalSafeAllocationChange(
  tx: Prisma.TransactionClient,
  orderId: string,
  nextAllocations: ReadonlyArray<{ lineId: string; productId: string; warehouseId: string; qty: Prisma.Decimal }> | undefined,
): Promise<void> {
  if (!nextAllocations) {
    throw new Error(
      'Cannot modify allocations one row at a time after shipments have been posted to accounting. '
      + 'Use Re-Allocate on the order instead — a re-allocation keeps every posted shipment\'s '
      + 'quantity on the row it was picked from, so it is allowed here. If the order has to lose '
      + 'allocated quantity that has already shipped, process a refund or return: that reverses '
      + 'through these rows instead of deleting them.',
    )
  }

  const floors = await journaledAllocationFloors(tx, orderId)
  if (floors.size === 0) return

  const nextByKey = new Map<string, Prisma.Decimal>()
  for (const row of nextAllocations) {
    const key = allocationScopeKey(row)
    nextByKey.set(key, (nextByKey.get(key) ?? new Prisma.Decimal(0)).add(toDecimal(row.qty)))
  }

  const shortfalls: string[] = []
  for (const [key, floor] of floors) {
    const proposed = nextByKey.get(key) ?? new Prisma.Decimal(0)
    if (proposed.gte(floor.qty.sub(ALLOCATION_EPSILON_DECIMAL))) continue
    shortfalls.push(
      `${floor.productId} @ ${floor.warehouseId} on line ${floor.lineId} `
      + `(posted ${floor.qty.toString()}, allocation would keep ${proposed.toString()})`,
    )
  }
  if (shortfalls.length === 0) return

  throw new Error(
    'Cannot reduce an allocation below the quantity already posted to accounting: '
    + `${shortfalls.join('; ')}. `
    + 'The shipment journal and the refund cost reversal both resolve their cost basis through '
    + 'these rows, so shrinking one reverses cost for units that have already left. Process a '
    + 'refund or return for the quantity that is coming back instead.',
  )
}

/**
 * The quantity each allocation row has already had POSTED against it by a Group B shipment
 * journal, at (lineId, warehouseId, productId) grain — the same grain `OrderAllocation` is unique
 * on, and the grain `residualAllocationRows` nets at.
 *
 * o3d-0i5y r4 — THIS IS THE FACT THE JOURNALED REFUSAL WAS STANDING IN FOR. Once Group B has
 * posted a shipment, two things on the allocation row it was picked from become evidence for a
 * ledger entry that already exists: the row's `id` (a shipment line's `costLayerSnapshot` carries
 * it as `orderAllocationId`, and `refund-service` relieves the allocation basis through exactly
 * that reference) and the row's own `costLayerSnapshot`. Destroy either and the refund reversal
 * silently reverses cost for units that already shipped, because a dangling `orderAllocationId`
 * relieves nothing.
 *
 * What must NOT happen is that a row is deleted, or shrunk below what a journal posted against it.
 * That is narrower than "no allocation change at all", and the difference is the whole of this
 * issue — see {@link resetAllocationAccountingIfStaged}.
 */
export async function journaledAllocationFloors(
  client: Pick<Prisma.TransactionClient, 'shipmentLine'>,
  orderId: string,
): Promise<Map<string, AllocationScope & { qty: Prisma.Decimal }>> {
  const lines = await client.shipmentLine.findMany({
    where: { shipment: { orderId, shipmentJournalDate: { not: null } } },
    select: {
      lineId: true,
      productId: true,
      qty: true,
      shipment: { select: { warehouseId: true } },
    },
  })
  const floors = new Map<string, AllocationScope & { qty: Prisma.Decimal }>()
  for (const line of lines) {
    const scope: AllocationScope = {
      lineId: line.lineId,
      productId: line.productId,
      warehouseId: line.shipment.warehouseId,
    }
    const key = allocationScopeKey(scope)
    const running = floors.get(key)?.qty ?? new Prisma.Decimal(0)
    floors.set(key, { ...scope, qty: running.add(toDecimal(line.qty)) })
  }
  return floors
}

/** What one (line, warehouse, product) scope will hold as its A2 record after a rewrite. */
export type AccountedRecordPlanEntry = {
  /** The complete record — the entries Group A2 has already posted against these units. */
  entries: CostLayerSnapshotEntry[]
  /**
   * The value to WRITE onto the row, when a record moved onto this scope from one the rewrite is
   * dropping. `null` when the row already holds its record and must simply be left alone.
   */
  write: SerializedCostLayerSnapshotEntry[] | null
  /**
   * The row's `allocationBatchAmount` to write WITH `write`: the price of the pins it now holds.
   * `undefined` = leave the row's amount as it is (no pin can be priced from a record).
   */
  amount?: number
}

/** Keyed by {@link allocationScopeKey} of the row in the NEXT set. */
export type AccountedRecordPlan = Map<string, AccountedRecordPlanEntry>

export type AccountedRecordCarryOver = {
  /** Where each surviving posted record lives once the caller has written its set. */
  records: AccountedRecordPlan
  /**
   * o3d-0i5y r9: recorded units NO row in the new set can hold — the part of Group A2's
   * Allocated-Inventory debit this rewrite orphans. Nothing downstream will ever relieve it (the
   * units will not ship, so Group B never credits; they were not refunded, so the refund reversal
   * never sees them), which makes it a reversal the caller owes, not a rounding detail. Valued by
   * {@link sumPostedCostLayerSnapshot} at what was POSTED, never at the pin as it stands now.
   */
  orphaned: CostLayerSnapshotEntry[]
}

/**
 * WHERE EACH POSTED RECORD LIVES AFTER THIS REWRITE (o3d-0i5y r8).
 *
 * An allocation row's `costLayerSnapshot` is not decoration and not a cache: it is the record that
 * Group A2 has already debited Allocated Inventory for those units. Group A2 decides what it owes by
 * reading it, so anything that DESTROYS it re-presents posted units as unaccounted, and the next
 * pass posts them a second time. Nothing reverses the first posting.
 *
 * The rewrite destroyed it in the ordinary course of business. Move a residual from warehouse-1 to
 * warehouse-2 — a stock transfer, a warehouse going out of stock, the 15-minute re-allocation sweep
 * finding a better source — and the (line, w1, product) scope is not in the new set, so its row is
 * deleted and a brand-new (line, w2, product) row is created with no record at all. A2 then sees a
 * row with an empty record and its full quantity outstanding, and pins and posts every unit again:
 *
 *   10 units allocated at w1, pinned and posted by A2 at £5 = £50 in Allocated Inventory.
 *   the stock moves to w2. The w1 row is deleted, the w2 row created blank.
 *   the next A2 pass posts another £50 for the SAME 10 units. Allocated Inventory now holds £100.
 *
 * So the record follows the units instead of following the row. A scope the new set keeps holds its
 * own record; a scope it drops hands its record to the new scopes of the same (line, product),
 * oldest warehouse first, filling each up to its quantity.
 *
 * AND WHAT NO SURVIVING ROW CAN HOLD IS NOT SILENTLY LEFT ON A ROW — IT IS HANDED BACK AS A DEBIT
 * TO REVERSE (o3d-0i5y r9). r8 filled the last destination with whatever was left over and let a
 * kept-but-SHRUNK row go on recording more units than it holds, on the reading that
 * {@link unaccountedAllocationQty}'s floor already tolerates that. The floor does — and the floor
 * is the wrong instrument, because it only stops the units being posted AGAIN. It says nothing
 * about the pounds already sitting in Allocated Inventory for units that have left the order:
 *
 *   line L allocated 10 at w1. A2 pins and posts 10 x £4 = £40 into Allocated Inventory.
 *   the customer drops the line to 6, so the rewrite leaves the w1 row holding 6.
 *   r8: the row still records 10. Group B relieves 6 x £4 = £24 when they ship, a refund relieves
 *       nothing (the 4 units were never invoiced), and £16 of a real debit stays in Allocated
 *       Inventory for ever, with Inventory understated by the same £16.
 *   r9: the record is trimmed to the 6 units the row will hold, and the 4 orphaned units are
 *       returned to the caller to REVERSE at the £4 a unit A2 recorded posting — CR Allocated £16,
 *       DR Inventory £16. Allocated Inventory then holds exactly the £24 Group B will relieve.
 *
 * A record whose (line, product) has no row left at all is orphaned in full, for the same reason:
 * those units are off the order (a deallocation, a cancellation, a full refund), nothing will
 * re-allocate them, and nothing else will ever relieve their debit either.
 *
 * The orphaned entries are valued by the caller AT WHAT WAS POSTED FOR THEM
 * ({@link sumPostedCostLayerSnapshot}), never at the pin as it stands now — see
 * `postedUnitCostBase`. A reversal posted wrongly is as bad as the original.
 *
 * This is the same rule as {@link resetAllocationAccountingIfStaged}'s: what has been posted is a
 * recorded FACT. A reset means "come back to A2 for whatever is NEW", never "forget what was posted".
 */
export function planAccountedRecordCarryOver(
  existing: ReadonlyArray<{ id?: string; lineId: string; productId: string; warehouseId: string; costLayerSnapshot?: Prisma.JsonValue | null; allocationBatchAmount?: Prisma.Decimal | number | string | null }>,
  next: ReadonlyArray<{ lineId: string; productId: string; warehouseId: string; qty: Prisma.Decimal }>,
  /** The pins refunds have relieved from each existing row, by row id ({@link refundRelievedEntriesByAllocation}). */
  relievedByAllocationId: ReadonlyMap<string, ReadonlyArray<CostLayerSnapshotEntry>> = new Map(),
): AccountedRecordCarryOver {
  const nextQtyByKey = new Map<string, Prisma.Decimal>()
  for (const row of next) {
    const key = allocationScopeKey(row)
    nextQtyByKey.set(key, (nextQtyByKey.get(key) ?? new Prisma.Decimal(0)).add(toDecimal(row.qty)))
  }

  const plan: AccountedRecordPlan = new Map()
  const orphaned: CostLayerSnapshotEntry[] = []
  const poolByLineProduct = new Map<string, CostLayerSnapshotEntry[]>()
  const addToPool = (lineId: string, productId: string, entries: CostLayerSnapshotEntry[]) => {
    if (entries.length === 0) return
    const lineProduct = `${lineId}|${productId}`
    poolByLineProduct.set(lineProduct, [...(poolByLineProduct.get(lineProduct) ?? []), ...entries])
  }
  // What a pin with no price of its own was debited at: its row's recorded amount, less the pins that do
  // carry a price, per unit of the rest. Carried with the entry, never read off a layer's current cost.
  const rowPriceByEntry = new Map<CostLayerSnapshotEntry, Prisma.Decimal>()
  const relievedByKey = new Map<string, Prisma.Decimal>()

  for (const row of existing) {
    const entries = parseCostLayerSnapshot(row.costLayerSnapshot ?? null)
    if (entries.length === 0) continue
    const rowPrice = recordedRowUnitPrice(entries, row.allocationBatchAmount)
    if (rowPrice != null) {
      for (const entry of entries) {
        if (entry.postedUnitCostBase == null) rowPriceByEntry.set(entry, rowPrice)
      }
    }
    // The row's pins with and without the ones its refunds took, each keeping its row price.
    const { rest: unrelieved, relieved: relievedPins } = splitSnapshotByRefunds(entries, (row.id == null ? undefined : relievedByAllocationId.get(row.id)) ?? [], (source, copy) => {
      const price = rowPriceByEntry.get(source)
      if (price != null) rowPriceByEntry.set(copy, price)
    })
    const relieved = sumCostLayerSnapshotQty(relievedPins)
    const key = allocationScopeKey(row)
    const surviving = nextQtyByKey.get(key)
    if (surviving === undefined) {
      // The row goes. What refunds relieved from it is already reversed by them, so it leaves with the
      // row; only the rest can move, or be owed a reversal.
      addToPool(row.lineId, row.productId, unrelieved)
      continue
    }
    relievedByKey.set(key, relieved)
    const recordedQty = sumCostLayerSnapshotQty(entries)
    // The row's quantity has already lost the units a refund took off it; its pins still hold them.
    const capacity = surviving.add(relieved)
    // Compared against the allocation epsilon, not exactly: `persistedAllocations` is canonicalised
    // to numeric(12,4) and can land half an ulp below the record it covers exactly. Trimming half a
    // millionth of a unit off a record — and raising a reversal for it — would be noise, not a fix.
    if (recordedQty.lte(capacity.add(ALLOCATION_EPSILON_DECIMAL))) {
      plan.set(key, { entries, write: null })
      continue
    }
    // FIFO from the FRONT, so the units this row keeps are the ones recorded earliest — which is
    // where A2 writes its `source: 'shipment'` entries, the record of units that have already left.
    // Trimming those off would re-present dispatched units as never accounted.
    // The relieved pins stay with the row their refund names; only the others can move.
    const { taken } = takePricedFromSnapshotEntries(unrelieved, surviving, rowPriceByEntry)
    const held = [...taken, ...relievedPins]
    plan.set(key, { entries: held, write: serializeCostLayerSnapshot(held), amount: pricedPinsAmount(held, rowPriceByEntry) })
    addToPool(row.lineId, row.productId, withoutFromFront(unrelieved, sumCostLayerSnapshotQty(taken), rowPriceByEntry))
  }

  for (const [lineProduct, stranded] of poolByLineProduct) {
    const destinations = next
      .filter((row) => `${row.lineId}|${row.productId}` === lineProduct)
      .slice()
      .sort((a, b) => (a.warehouseId === b.warehouseId ? 0 : a.warehouseId < b.warehouseId ? -1 : 1))

    let pool = stranded
    for (const destination of destinations) {
      if (pool.length === 0) break
      const key = allocationScopeKey(destination)
      const held = plan.get(key)?.entries ?? []
      const headroom = (nextQtyByKey.get(key) ?? toDecimal(0))
        .add(relievedByKey.get(key) ?? toDecimal(0))
        .sub(sumCostLayerSnapshotQty(held))
      if (headroom.lte(ALLOCATION_EPSILON_DECIMAL)) continue
      const { taken } = takePricedFromSnapshotEntries(pool, headroom, rowPriceByEntry)
      if (taken.length === 0) continue
      pool = withoutFromFront(pool, sumCostLayerSnapshotQty(taken), rowPriceByEntry)
      const entries = [...held, ...taken]
      plan.set(key, { entries, write: serializeCostLayerSnapshot(entries), amount: pricedPinsAmount(entries, rowPriceByEntry) })
    }

    // NOT dumped on the last destination the way r8 dumped it. A row cannot hold a record for units
    // it does not have without the floor quietly absorbing a debit nobody will ever relieve; these
    // units are off the order, and what they are owed is a REVERSAL.
    if (sumCostLayerSnapshotQty(pool).gt(ALLOCATION_EPSILON_DECIMAL)) orphaned.push(...pool)
  }

  return { records: plan, orphaned }
}

/** {@link reduceSnapshotByQty}, keeping each entry's row price with the entry that stands for it. */
function withoutFromFront(
  entries: CostLayerSnapshotEntry[],
  qty: Prisma.Decimal,
  rowPriceByEntry: Map<CostLayerSnapshotEntry, Prisma.Decimal>,
): CostLayerSnapshotEntry[] {
  let left = qty
  const rest: CostLayerSnapshotEntry[] = []
  for (const entry of entries) {
    const entryQty = toDecimal(entry.qty)
    const take = entryQty.lt(left) ? entryQty : left
    left = left.sub(take)
    const remaining = roundQuantity(entryQty.sub(take), 6)
    if (!remaining.gt('0.0000001')) continue
    const kept = { ...entry, qty: remaining.toFixed(6) }
    const price = rowPriceByEntry.get(entry)
    if (price != null) rowPriceByEntry.set(kept, price)
    rest.push(kept)
  }
  return rest
}

/** {@link takeFromSnapshotEntries} from the front, keeping each entry's row price with the taken copy. */
function takePricedFromSnapshotEntries(
  entries: CostLayerSnapshotEntry[],
  qty: Prisma.Decimal,
  rowPriceByEntry: Map<CostLayerSnapshotEntry, Prisma.Decimal>,
): { taken: CostLayerSnapshotEntry[] } {
  const { taken } = takeFromSnapshotEntries(entries, qty.toNumber())
  // Takes run over the entries in order, so the nth taken copy is of the nth positive entry.
  const sources = entries.filter((entry) => toDecimal(entry.qty).gt(0))
  taken.forEach((copy, index) => {
    const price = rowPriceByEntry.get(sources[index])
    if (price != null) rowPriceByEntry.set(copy, price)
  })
  return { taken }
}

/** The price of a row's pins that carry none, from the row's recorded amount. Null when it cannot be derived. */
function recordedRowUnitPrice(
  entries: CostLayerSnapshotEntry[],
  amount: Prisma.Decimal | number | string | null | undefined,
): Prisma.Decimal | null {
  if (amount == null) return null
  const { posted, unevidenced } = sumPostedCostLayerSnapshot(entries)
  const qty = sumCostLayerSnapshotQty(unevidenced)
  if (!qty.gt(0)) return null
  const rest = toDecimal(amount).sub(posted)
  return rest.gt(0) ? rest.div(qty) : toDecimal(0)
}

/** What these pins were debited at, or undefined when one of them has no recorded price at all. */
function pricedPinsAmount(
  entries: CostLayerSnapshotEntry[],
  rowPriceByEntry: ReadonlyMap<CostLayerSnapshotEntry, Prisma.Decimal>,
): number | undefined {
  let amount = toDecimal(0)
  for (const entry of entries) {
    const price = entry.postedUnitCostBase ?? rowPriceByEntry.get(entry)
    if (price == null) return undefined
    amount = amount.add(toDecimal(entry.qty).mul(toDecimal(price)))
  }
  return roundQuantity(amount, 4).toNumber()
}

/** One (line, product) scope's rows, with the record each held AS OF THE LOCK. */
export type LockedAccountedRecordRow = {
  id?: string
  allocationBatchAmount?: Prisma.Decimal | number | string | null
  lineId: string
  productId: string
  warehouseId: string
  costLayerSnapshot: Prisma.JsonValue | null
}

/**
 * ROW-LOCK THE RECORDS OF ONE (line, product) SCOPE AND HAND BACK WHAT THEY HOLD AS OF THE LOCK
 * (o3d-0i5y r11 — Codex round 11, finding 1).
 *
 * The sales-order lock does not cover `order_allocations`, and there is exactly one writer that
 * touches them without it: `updateSnapshotsForCostLayerChange`, the late-landed-cost correction. It
 * selects rows by `costLayerSnapshot @> [{costLayerId}] FOR UPDATE` across every table that carries
 * a snapshot and takes no order lock at all, because it is a purchasing-side sweep that does not
 * know which orders it will touch. So it is the one writer that can move a row a re-filing pass has
 * already read.
 *
 * The two locks answer two different questions and both are needed:
 *
 *   THE ORDER LOCK stops rows APPEARING OR DISAPPEARING in the scope — every writer of allocation
 *   rows takes it (the allocator, `addAllocation`, the manual editor, the rebalancer), and the
 *   correction only ever UPDATEs.
 *   THIS ROW LOCK stops the RECORD ON A ROW being revalued underneath the plan. Held from here to
 *   commit, so a correction that arrives after it waits, then patches the array this pass wrote.
 *
 * TAKEN AT THE WRITE, NOT EARLIER, and for round 10's reason. The correction runs
 * cost_layers -> order_allocations; a pass that locked these rows before its own cost-layer or
 * stock work would run order_allocations -> (cost_layers | stock_levels) and close a real deadlock
 * cycle between two writers that both matter. Taken at the point the caller's own UPDATE/DELETE
 * would take the row lock anyway, the ordering is unchanged and nothing new can wait on anything
 * new.
 *
 * Ordered by id so two lockers of the same set queue rather than interleave.
 */
export async function lockAccountedRecordsForScope(
  tx: Prisma.TransactionClient,
  orderId: string,
  lineId: string,
  productId: string,
): Promise<LockedAccountedRecordRow[]> {
  return tx.$queryRaw<LockedAccountedRecordRow[]>(
    Prisma.sql`
      SELECT id, "lineId", "productId", "warehouseId", "costLayerSnapshot", "accounting_allocation_batch_amount" AS "allocationBatchAmount"
      FROM "order_allocations"
      WHERE "orderId" = ${orderId} AND "lineId" = ${lineId} AND "productId" = ${productId}
      ORDER BY id
      FOR UPDATE
    `,
  )
}

/**
 * The same lock, for a caller that rewrites a WHOLE ORDER's rows rather than one scope's
 * (o3d-0i5y r11). See {@link lockAccountedRecordsForScope} for why it is taken where it is taken.
 */
export async function lockAccountedRecordsForOrder(
  tx: Prisma.TransactionClient,
  orderId: string,
): Promise<LockedAccountedRecordRow[]> {
  return tx.$queryRaw<LockedAccountedRecordRow[]>(
    Prisma.sql`
      SELECT id, "lineId", "productId", "warehouseId", "costLayerSnapshot", "accounting_allocation_batch_amount" AS "allocationBatchAmount"
      FROM "order_allocations"
      WHERE "orderId" = ${orderId}
      ORDER BY id
      FOR UPDATE
    `,
  )
}

/**
 * A BASE WHOSE QUANTITY MOVED IS REFUSED BY NAME (o3d-0i5y r11, r10's rule for Group A2).
 *
 * The landed-cost correction maps each entry to itself: it rewrites `unitCostBase` and can change
 * neither the recorded quantity nor the entry count. So a locked base recording a different quantity
 * than the read this pass planned from means a writer nothing here can account for, and the plan
 * built on that read — which scope inherits which units, and how many are orphaned — is describing
 * rows that no longer exist.
 *
 * It cannot be reached today: every path that changes WHICH units are recorded takes the order row
 * lock this pass holds. It fails closed rather than trusting that to stay true.
 */
function assertAccountedRecordBaseUnmoved(
  planned: ReadonlyArray<{ lineId: string; productId: string; warehouseId: string; costLayerSnapshot?: Prisma.JsonValue | null }>,
  locked: ReadonlyArray<LockedAccountedRecordRow>,
): void {
  const qtyByScope = (rows: ReadonlyArray<{ lineId: string; productId: string; warehouseId: string; costLayerSnapshot?: Prisma.JsonValue | null }>) => {
    const map = new Map<string, Prisma.Decimal>()
    for (const row of rows) {
      const key = allocationScopeKey(row)
      const qty = sumCostLayerSnapshotQty(parseCostLayerSnapshot(row.costLayerSnapshot ?? null))
      map.set(key, (map.get(key) ?? toDecimal(0)).add(qty))
    }
    return map
  }
  const plannedQty = qtyByScope(planned)
  const lockedQty = qtyByScope(locked)
  for (const key of new Set([...plannedQty.keys(), ...lockedQty.keys()])) {
    const before = plannedQty.get(key) ?? toDecimal(0)
    const after = lockedQty.get(key) ?? toDecimal(0)
    if (!before.eq(after)) {
      throw new Error(
        `Allocation scope ${key} recorded ${before.toString()} unit(s) when this pass planned from it `
        + `and ${after.toString()} unit(s) under the write lock — Group A2's record moved underneath `
        + 'the re-allocation and the plan built on it cannot be trusted',
      )
    }
  }
}

/** The row amount that goes into the same statement as the carried pins. */
function carriedAmount(record: AccountedRecordPlanEntry | undefined): { allocationBatchAmount?: number } {
  return record?.amount === undefined ? {} : { allocationBatchAmount: record.amount }
}

/**
 * RE-FILE GROUP A2'S RECORD ONTO THE ROWS THIS CHANGE LEFT BEHIND, AND REVERSE WHAT NOTHING CAN
 * HOLD (o3d-0i5y r11).
 *
 * ONE implementation, for the same reason {@link reverseOrphanedAllocationPosting} is exported: the
 * manual editor and the over-allocation rebalancer both take recorded units off a single
 * (line, product) scope, and a second copy of this sequence is a second thing to get wrong. The
 * allocator keeps its own call to {@link planAccountedRecordCarryOver} because it declares a whole
 * ORDER's next set in one pass and interleaves the record write with the row rewrite it is already
 * doing.
 *
 * `base` is what {@link lockAccountedRecordsForScope} read UNDER THE LOCK, before the caller's first
 * row write. It is not re-derived here: by the time this runs the source row may have been deleted
 * outright (a reduction to zero, a merge), and its record — which the surviving rows inherit — would
 * be unreadable.
 *
 * A2 APPENDS AND SO IT REBASES; THIS PATH RE-AUTHORS, SO IT PLANS FROM A BASE NOTHING CAN HAVE
 * MOVED. Round 10 gave A2 the append rule ("it appends, it does not re-author what it merely read")
 * because A2's own entries are additions to a record it has no business rewriting. A carry-over
 * cannot append: trimming a row to the units it keeps, and moving the remainder to the scopes that
 * inherit those units, is re-authoring by definition. So the equivalent guarantee is taken on the
 * other side — the base is read under a lock held to commit, so the correction cannot land between
 * the read and the write at all, and the entries this writes carry the CORRECTED `unitCostBase`
 * rather than the one the plan was drawn from.
 *
 * The reversal amount is unaffected either way: it comes from `postedUnitCostBase`, which no
 * revaluation rewrites. What the lock protects is the PIN the surviving rows keep, which Group B
 * relieves against when those units ship.
 */
export async function refileAccountedRecordsForScope(
  tx: Prisma.TransactionClient,
  orderId: string,
  scope: { lineId: string; productId: string },
  base: ReadonlyArray<LockedAccountedRecordRow>,
): Promise<void> {
  const writtenRows = await tx.orderAllocation.findMany({
    where: { orderId, lineId: scope.lineId, productId: scope.productId },
    select: { lineId: true, productId: true, warehouseId: true, qty: true },
  })
  const { records, orphaned } = planAccountedRecordCarryOver(
    base,
    writtenRows.map((row) => ({ ...row, qty: toDecimal(row.qty) })),
    await loadRefundRelievedEntriesByAllocation(tx, orderId),
  )
  for (const row of writtenRows) {
    // `write` is null for a row that already holds its own record and must simply be left alone;
    // re-writing it would serialize a value nothing asked to change.
    const record = records.get(allocationScopeKey(row))
    const carried = record?.write
    if (!carried) continue
    await tx.orderAllocation.update({
      where: {
        lineId_warehouseId_productId: {
          lineId: row.lineId,
          warehouseId: row.warehouseId,
          productId: row.productId,
        },
      },
      data: { costLayerSnapshot: carried as Prisma.InputJsonValue, ...carriedAmount(record) },
    })
  }
  // LAST, after every row write, so the journal and the state it describes commit together (the r9
  // rebase decision), and inside the caller's transaction under the order row lock it already holds
  // — which is what `queueAccountingSyncTx` requires of an order-scoped enqueue.
  await reverseOrphanedAllocationPosting(tx, orderId, orphaned)
}

/**
 * PRESERVE WHAT GROUP A2 POSTED FOR AN ORDER BEING CANCELLED — AND DO NOT REVERSE IT HERE
 * (o3d-0i5y r11 — Codex round 11, finding 3).
 *
 * A whole-order cancellation `deleteMany`s every allocation row, and each row's `costLayerSnapshot`
 * is Group A2's record that it DEBITED Allocated Inventory for those units and (through
 * `postedUnitCostBase`) the amount it debited. After this transaction commits, no row anywhere says
 * how many pounds of that debit these particular units carried, or which layers they came off.
 *
 * SO THE EVIDENCE IS KEPT, AND ONLY THE EVIDENCE — the reversal itself is not raised here.
 *
 * r11 justified that with an arithmetic claim: o3d-batch-cancelrb's open balance could not SEE an
 * `ALLOCATION_REVERSAL`, so raising one here would have been credited a second time on a
 * cancelled-then-refunded order. THAT CLAIM IS NO LONGER TRUE and must not be left where somebody
 * would trust it (o3d-xlk7). That branch merged as PR #635, and this branch's rebase onto it taught
 * the open balance to net `ALLOCATION_REVERSAL` relief — proved from those journals' own lines and
 * recorded durably on `SalesOrder.allocationReversalAmount`. A reversal raised here would now be
 * counted exactly once.
 *
 * WHAT STILL HOLDS, and is now the whole reason:
 *
 *   * THE MERGED BRANCH OWNS THIS CONTRA ON THE REFUND SIDE, and says so in
 *     `lib/domain/accounting/allocated-inventory-debit.ts`: "What is deliberately NOT attempted here
 *     is REVERSING the debit when the order's allocations shrink or the order is cancelled
 *     outright... keeping the record is what makes that repair possible later instead of
 *     impossible." What it reverses is the residual contra on a REFUND, and a cancelled order that
 *     is then refunded in full gets exactly that. Raising a second, competing reversal on the
 *     cancellation itself is a behaviour change this rebase has no evidence for, and it would credit
 *     an account for an order a human may still be deciding about.
 *   * AND THE ORDER-LEVEL RECORD SURVIVES THIS PATH, which is what makes waiting safe. r11 wrote
 *     that the un-stage a few statements earlier had already cleared the stamp, the batch ref and
 *     `allocationBatchAmount`, so every copy of the record died together. It has NOT since #635:
 *     `resetAllocationAccountingIfStaged` keeps the stamp, the recorded debit and the journal
 *     attribution wherever `resolveStagedAllocationDebit` says the debit stands. The refund's open
 *     balance, the batch-log recreate sweep and the delete guard all still find their figure.
 *
 * A RECORD CANNOT DOUBLE-COUNT: nothing is queued, nothing is posted, no relief is claimed. What it
 * adds over the surviving order-level figure is the part that figure cannot express — WHICH LAYERS
 * and HOW MANY UNITS were standing when the rows went, which is what a human repairing a cancelled,
 * never-refunded order needs and what `deleteMany` is about to destroy.
 *
 * The units that cannot say what was posted for them are named separately, on the same rule the
 * reversal path applies: an entry with no `postedUnitCostBase` is not evidence of £0, it is evidence
 * of nothing, and a human decides.
 */
async function recordStandingAllocationDebitOnCancel(
  tx: Prisma.TransactionClient,
  orderId: string,
  records: CostLayerSnapshotEntry[],
  /** o3d-04dyj MED-4: the order's invoice is gone (deleted or voided), so no refund will ever reverse this debit. */
  options: { invoiceGone?: boolean; invoiceBasisDeferred?: boolean } = {},
): Promise<void> {
  if (records.length === 0) return
  const { posted, unevidenced } = sumPostedCostLayerSnapshot(records)
  const amount = roundQuantity(posted, 2)
  if (amount.lte(0) && unevidenced.length === 0) return

  const unevidencedQty = sumCostLayerSnapshotQty(unevidenced)
  await tx.activityLog.create({
    data: withScannerActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'allocation_debit_standing_on_cancel',
      tag: 'accounting',
      level: 'WARNING',
      description:
        `Order ${orderId} was cancelled holding ${sumCostLayerSnapshotQty(records).toString()} unit(s) `
        + `Group A2 had already reclassified. £${amount.toFixed(2)} of DR Allocated Inventory / CR `
        + 'Inventory stands against this order and nothing downstream will relieve it: the units will '
        + 'not ship (Group B credits only what dispatches) and they were not refunded. The allocation '
        + 'rows carrying that record are deleted by this cancellation, so it is recorded here instead. '
        + (options.invoiceGone
          // The invoice is gone, so the revenue-deferral unwind is owed or has run, and the nightly unwind is the ONLY path for this reversal:
          // it retries it every night. A journal posted by hand would be reversed a second time by that run.
          ? 'The automatic reversal was REFUSED (see the allocation_reversal_* record on this order for why), and the invoice its '
            + `revenue was deferred from is gone. ${UNWIND_RETRIES_REVERSAL_NOTE}`
          : options.invoiceBasisDeferred
          ? 'NO reversal journal was raised here — the refund side of this contra owns it (o3d-o97): a full refund of this order reverses '
            + 'whatever of the A2 debit is still open, and if its invoice is later deleted or voided the nightly revenue-deferral unwind '
            + 'reverses the whole open debit itself. Do NOT post the reversal by hand: a hand-posted journal would be reversed a second time.'
          : 'NO reversal journal was raised here — the refund side of this contra owns it (o3d-o97): a '
            + 'full refund of this order reverses whatever of the A2 debit is still open. The order still '
            + 'carries its A2 stamp and recorded debit, so that repair remains available. Reverse by hand, '
            + 'or through a refund, if the debit is real and no refund is coming.')
        + (unevidenced.length > 0
          ? ` ${unevidencedQty.toString()} of those unit(s) carry no record of what was posted for them `
            + `(cost layer(s) ${[...new Set(unevidenced.map((entry) => entry.costLayerId))].join(', ')}) `
            + 'and are NOT included in the amount above.'
          : ''),
      metadata: {
        postedAmountBase: amount.toNumber(),
        recordedQty: sumCostLayerSnapshotQty(records).toString(),
        unevidencedQty: unevidencedQty.toString(),
        costLayerIds: [...new Set(records.map((entry) => entry.costLayerId))],
      },
    }),
  })
}

/**
 * THE RECORDED GROUP B / REFUND RELIEF AGAINST AN ORDER'S GROUP A2 DEBIT, and the first relief that cannot be read, if any.
 * Every journaled (or dispatched) shipment's `allocatedReliefAmount` and every refund's (soft-deleted refunds included:
 * refund-service excludes them, but refund-delete-service refuses to delete any refund with `allocatedReliefAmount > 0`, so a
 * deleted refund records no positive relief and contributes 0 on both sides). `unreadable` names a journaled shipment with no
 * recorded relief (a row from before the column), a dispatched shipment the daily batch has not journaled yet (`wait`), or a
 * refund that still owes its accounting or whose staging is not proved NOT_STAGED. The totals count every figure that IS
 * recorded, INCLUDING a retry-owing refund's: counting only lowers the cap (the least money moves). (refund-service does
 * NOT count it: it refuses while a prior refund still owes its accounting, so this is a deliberate difference, not parity.) The retry posts the
 * recorded figure; if it is instead written down to 0 because the posting type was switched off, the discharge files the held-back part for a
 * later whole-open-debit reversal (refund-accounting-discharge.ts). `unreadable` only makes the WHOLE-open-debit path refuse.
 */
export async function recordedAllocatedRelief(
  tx: Prisma.TransactionClient,
  orderId: string,
  /** Shipments whose recorded Group B relief is resolved at GBP 0 by the caller (their relief journal is PROVEN not posted, or an administrator's stored NOT_POSTED decision says so): they contribute nothing and are never `unreadable`. */
  zeroedReliefShipmentIds: ReadonlySet<string> = new Set(),
): Promise<{ groupB: Prisma.Decimal; refunds: Prisma.Decimal; unreadable: { reason: string; /** Journaling will change the answer: wait for the daily batch rather than post by hand. */ wait?: true } | null }> {
  const [shipments, refunds] = await Promise.all([
    tx.shipment.findMany({ where: { orderId, OR: [{ shipmentJournalDate: { not: null } }, { status: 'SHIPPED' }] }, select: { id: true, status: true, shipmentJournalDate: true, allocatedReliefAmount: true } }),
    tx.salesOrderRefund.findMany({ where: { orderId }, select: { id: true, allocatedReliefAmount: true, accountingRetryRequired: true, reversalStagingState: true } }),
  ])
  return sumRecordedAllocatedRelief(shipments, refunds, zeroedReliefShipmentIds)
}

/** {@link recordedAllocatedRelief} over rows already read: the shipments that are journaled or SHIPPED, and every refund. */
export function sumRecordedAllocatedRelief(
  shipments: ReadonlyArray<{ id: string; status: string; shipmentJournalDate: Date | null; allocatedReliefAmount: Prisma.Decimal | null }>,
  refunds: ReadonlyArray<{ id: string; allocatedReliefAmount: Prisma.Decimal | null; accountingRetryRequired: boolean; reversalStagingState: string | null }>,
  zeroedReliefShipmentIds: ReadonlySet<string> = new Set(),
): { groupB: Prisma.Decimal; refunds: Prisma.Decimal; unreadable: { reason: string; wait?: true } | null } {
  let groupB = toDecimal(0)
  let refundTotal = toDecimal(0)
  let unreadable: { reason: string; wait?: true } | null = null
  for (const shipment of shipments) {
    if (zeroedReliefShipmentIds.has(shipment.id)) continue
    // A dispatched shipment the daily batch has not journaled yet WILL relieve Allocated Inventory when it is journaled (Group B credits it without a cap),
    // so reversing the whole open debit now would credit the same units twice. Refused (retry once it is journaled).
    if (shipment.status === 'SHIPPED' && shipment.shipmentJournalDate == null) { unreadable ??= { reason: `dispatched shipment ${shipment.id} has not been journaled yet, and journaling it will relieve Allocated Inventory itself`, wait: true }; continue }
    if (shipment.allocatedReliefAmount == null) { unreadable ??= { reason: `journaled shipment ${shipment.id} records no Allocated Inventory relief` }; continue }
    groupB = addMoney(groupB, shipment.allocatedReliefAmount)
  }
  for (const refund of refunds) {
    // A recorded figure is COUNTED even when the refund still owes its accounting: its retry will credit it, so leaving it out
    // would let a trim credit pounds the refund is about to relieve.
    if (refund.allocatedReliefAmount != null) refundTotal = addMoney(refundTotal, refund.allocatedReliefAmount)
    if (refund.accountingRetryRequired) { unreadable ??= { reason: `refund ${refund.id} still owes its accounting` }; continue }
    if (refund.allocatedReliefAmount == null && refund.reversalStagingState !== 'NOT_STAGED') {
      unreadable ??= { reason: `refund ${refund.id} records no Allocated Inventory relief` }
    }
  }
  return { groupB, refunds: refundTotal, unreadable }
}

/**
 * How much of the open balance can be nothing but rounding: half a penny for every amount against this order's debit that
 * was rounded on its own (each Group A2 pass, reversal, journaled shipment and refund), plus, in full, every reversal that
 * rounded to nothing and so was never posted. For units costing under half a penny that last part is several whole units.
 */
async function allocatedRoundingAllowance(tx: Prisma.TransactionClient, orderId: string, pendingReversals = 0): Promise<Prisma.Decimal> {
  const [order, reversals, shipments, refunds, roundedAway] = await Promise.all([
    tx.salesOrder.findUnique({ where: { id: orderId }, select: { allocationBatchPasses: true } }),
    tx.accountingSyncLog.count({ where: { type: 'ALLOCATION_REVERSAL', referenceType: 'SalesOrder', referenceId: orderId } }),
    tx.shipment.count({ where: { orderId, shipmentJournalDate: { not: null } } }),
    tx.salesOrderRefund.count({ where: { orderId } }),
    tx.activityLog.findMany({ where: { entityType: 'SALES_ORDER', entityId: orderId, action: ALLOCATION_ROUNDED_AWAY_ACTION }, select: { metadata: true } }),
  ])
  const passes = parseAllocationDebitPasses(order?.allocationBatchPasses)?.length || 1
  return roundedAway.reduce(
    (sum, row) => sum.add(toDecimal((row.metadata as { postedAmount?: string } | null)?.postedAmount ?? 0)),
    toDecimal('0.005').mul(passes + reversals + shipments + refunds + pendingReversals),
  )
}

/** Does any row still pin a unit Group A2 reclassified and no refund has taken? */
async function rowsPinAccountedUnits(tx: Prisma.TransactionClient, orderId: string): Promise<boolean> {
  const rows = await tx.orderAllocation.findMany({ where: { orderId }, select: { id: true, costLayerSnapshot: true } })
  const relieved = await loadRefundRelievedEntriesByAllocation(tx, orderId)
  return rows.some((row) => sumCostLayerSnapshotQty(
    splitSnapshotByRefunds(parseCostLayerSnapshot(row.costLayerSnapshot), relieved.get(row.id) ?? []).rest,
  ).gt(ALLOCATION_EPSILON_DECIMAL))
}

/**
 * The units leaving are worth less than half a penny. Is a penny or more still open that only rounding can have left there:
 * no row pins an accounted unit any more, every relief is readable, and the balance is within the rounding allowance?
 * Returns that balance for the closing sweep, or null.
 */
async function roundingLeftToClose(tx: Prisma.TransactionClient, orderId: string): Promise<number | null> {
  const order = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { allocationBatchAmount: true, allocationReversalAmount: true } })
  if (order?.allocationBatchAmount == null || (await rowsPinAccountedUnits(tx, orderId))) return null
  const relief = await recordedAllocatedRelief(tx, orderId)
  if (relief.unreadable) return null
  const open = allocationOpenBalanceFromSources({
    recordedDebit: Number(order.allocationBatchAmount),
    groupBRelief: relief.groupB,
    refundRelief: relief.refunds,
    reversalRelief: order.allocationReversalAmount ?? 0,
  })
  if (roundQuantity(toDecimal(open), 2).lte(0)) return null
  return toDecimal(open).lte(await allocatedRoundingAllowance(tx, orderId, 1)) ? open : null
}

/**
 * What `reverseOrphanedAllocationPosting` did (o3d-04dyj MED-4): `reversed` - a reversal journal was queued;
 * `nothing_open` - nothing needed reversing (no posted amount, or every pound already relieved by reversals, shipments or
 * refunds); `not_reversed` - it REFUSED (no ledger, accounts unmapped, unreadable relief, unproved debit, not queued) and
 * recorded why. A caller that must file the standing debit acts on `not_reversed` only.
 */
export type OrphanedReversalResult = 'reversed' | 'nothing_open' | 'not_reversed'

/** The refusal records' advice while the revenue-deferral unwind is still owed on an invoice-gone cancelled order. */
const UNWIND_RETRIES_REVERSAL_NOTE =
  'The nightly unwind is the only path for this reversal and it retries it every night for whatever is still open (the order is cancelled or '
  + 'closed without a refund and its revenue-deferral unwind is owed or has run, or the order is completed and a re-allocation trim\'s reversal was refused): fix the cause named above so that it can run, and do NOT post the '
  + 'reversal by hand (the nightly unwind is the only path for it, and it would reverse the same debit a second time). Until then the order stays reported.'

/**
 * A re-allocation trim whose reversal is refused is NOT retried by anything on its own, but EVERY later cancel, close without refund, refund and
 * revenue-deferral unwind of the order reverses the whole open debit, trim included. A journal posted by hand is not recorded by IMS, so it would be
 * reversed again by whichever of them runs.
 */
const LATER_REVERSAL_WARNING =
  'Any later cancel, close without refund, refund or revenue-deferral unwind of this order reverses the whole open debit, so a manual journal for the same debit '
  + 'would be reversed a second time.'
/** The same, for an order whose revenue was deferred from its invoice: no hand-post at all (the owner ruling). */
/**
 * Parallel run: every journal of the order's Group A2 debit was held as a shadow (IMS did not send it, the incumbent accounting system owns it).
 * The debit, and the reversal of it, are that system's: IMS must not tell the operator to post anything by hand from here.
 */
export const INCUMBENT_OWNS_A2_DEBIT_NOTE =
  'The Group A2 journal(s) for this order were held as a shadow: IMS did not send them, so the incumbent accounting system owns that debit and the reversal of it. '
  + 'Do NOT post a reversal by hand from IMS; whether the incumbent system needs one is for its owner to decide there.'
const TRIM_NO_HAND_POST =
  'Do NOT post this reversal by hand: this order\'s revenue was deferred from its invoice, and the whole open debit, this included, is reversed by '
  + 'the order\'s cancel, close without refund, refund or revenue-deferral unwind, or, once the order is completed, by the nightly run, which retries it '
  + 'every night until it is raised; its inbox row stands until then. Resolve the cause named above instead.'

/**
 * REVERSE THE PART OF GROUP A2'S DEBIT THIS REWRITE ORPHANED (o3d-0i5y r9).
 *
 * Group A2 posts DR Allocated Inventory / CR Inventory for the units an order has allocated. Before
 * this function existed, two things relieved that debit and only two: Group B credits Allocated
 * Inventory for the units a shipment dispatches, and a refund credits it for the units it takes
 * back. A rewrite that removes recorded units from the order reaches NEITHER — the units will not
 * ship and were not refunded — so their share of the debit sat in Allocated Inventory for ever,
 * with Inventory understated by the same amount. r8 named this itself: a shrunk row's over-posted
 * value needs a REVERSAL, not a floor. This is the reversal, and it is the THIRD relief source.
 *
 * BEING THE THIRD IS NOT FREE (o3d-xlk7). o3d-o97's refund arithmetic computes how many pounds of
 * the A2 debit are still open by subtracting relief it can prove, and it was written knowing only
 * the first two — so a reversal raised here and a full refund later would credit the SAME units
 * twice. The enqueue below is therefore paired with a durable record on the order
 * (`SalesOrder.allocationReversalAmount`) that the refund's open balance nets off, and the refund
 * proves the figure from these journals' own lines. Neither half works without the other: without
 * the record the relief disappears when retention sweeps the journal, and without the netting the
 * account is credited twice.
 *
 * THE AMOUNT IS THE ONE A2 RECORDED, AND THE RECORD IS THE EVIDENCE THAT IT POSTED.
 * o3d-o97 (merged as PR #635) established the rule on the refund side of this same contra, and
 * both halves of it apply here:
 *
 *   * A reversal posted wrongly is as bad as the original, so this needs POSITIVE evidence that
 *     the original posted — never the absence of evidence against it, and never a stamp. An entry
 *     WITHOUT a `postedUnitCostBase` — every entry written before r9, and any entry a future path
 *     forgets to stamp — says nothing about what was posted, so it contributes NOTHING and is
 *     reported instead, exactly as the sibling reports a stamp with no recorded amount.
 *
 *     o3d-i0o6 — AND AN ENTRY *WITH* ONE IS NOT PROOF EITHER, WHICH IS WHAT THIS USED TO SAY.
 *     r9 argued: "an entry that carries one was valued by a pass whose batch total was therefore
 *     positive, which is a pass that created a journal". o3d-o97 r3 had already disproved exactly
 *     that inference ON THIS CONTRA, about `allocationBatchAmount` — the per-order twin of this
 *     field, written by the same statement — and the three reasons transfer verbatim, because
 *     `withPostedUnitCost` stamps every entry the pass values BEFORE the guard that decides whether
 *     a batch log exists at all:
 *
 *       no journal      the log is created only when the window's ROUNDED total is positive, while
 *                       the per-entry amount is written unconditionally;
 *       never posted    the log is created PENDING inside the batch transaction and the remote call
 *                       is a DIFFERENT transaction, which can end FAILED or CANCELLED as a
 *                       cross-connector orphan;
 *       no destination  the amount NAMES NO LEDGER AND NO ACCOUNT, while this credit is raised on
 *                       the connector active NOW against the account configured NOW.
 *
 *     So `postedUnitCostBase` answers only HOW MANY POUNDS these particular units carried — which is
 *     the one thing the order-level record cannot say, and the reason it is still read. WHETHER, and
 *     WHERE, is a different question and is now asked of the order's three-part A2 attribution
 *     through {@link proveAllocationDebitPosting}, the same rule and the same words the refund side
 *     of this contra already refuses on. Anything short of "a settled journal, on this connector,
 *     against this account, whose own lines carry the debit" raises NOTHING and reports.
 *
 *     AND THE CREDIT IS CAPPED AT WHAT IS STILL OPEN. One order can be trimmed many times, and each
 *     shrink's snapshot arithmetic knows only its own units; nothing bounded their sum by what A2
 *     actually debited. The shared open balance (`allocationOpenBalanceFromSources`: A2's debit less Group B, refund and reversal relief) is that bound.
 *   * It reverses what was recorded, never the pin revalued since. `unitCostBase` on these very
 *     entries is rewritten in place by `updateSnapshotsForCostLayerChange` when a landed cost
 *     arrives late, and that revaluation posts to COGS/Inventory and never to Allocated Inventory.
 *     Valuing the reversal from the live pin would credit £12 against a £30 debit when layers fell,
 *     or £42 when they rose. `sumPostedCostLayerSnapshot` consults no layer cost at all.
 *
 * THE SIBLING'S RULE IS REUSED; ITS CODE IS NOT, and deliberately. That path answers a LEDGER
 * BALANCE for a whole order — how many pounds of a debit nobody will relieve — from a per-order
 * amount, because a refund can fire long after the rows have been deleted and re-created. This one
 * answers a much smaller question at a much finer grain: these specific units, identified as they
 * leave, in the same transaction that removes them. Re-deriving an order-level balance here would
 * be the second notion of "what was posted" the rule warns against.
 *
 * NO IDEMPOTENCY KEY, on purpose. The enqueue is inside the caller's transaction, alongside the
 * row rewrite that orphaned the units, so it commits or rolls back with it — a retry re-does both
 * or neither. A key would instead make two genuinely separate shrinks of the same units at
 * different times collapse into one reversal, which is a silent under-reversal.
 *
 * AND THE ENQUEUE IS VERIFIED AGAINST THE DATABASE, NOT AGAINST ITS OWN RETURN (o3d-0i5y r10).
 * See {@link assertAllocationReversalQueued}.
 *
 * EXPORTED because it is not the allocator's private business: every path that takes recorded
 * units off an order owes the same reversal, and there must be exactly one implementation of it
 * (o3d-0i5y r10 — the manual editor and the deallocation teardown both call it now).
 */
export async function reverseOrphanedAllocationPosting(
  tx: Prisma.TransactionClient,
  orderId: string,
  orphaned: CostLayerSnapshotEntry[],
  wholeOpenDebit?: { why: string; retriedByUnwind?: boolean; zeroedReliefShipmentIds?: ReadonlySet<string> },
): Promise<OrphanedReversalResult> {
  const result = await reverseOrphanedAllocationPostingInner(tx, orderId, orphaned, wholeOpenDebit)
  // The order's whole open debit is now reversed (queued) or was not open: the refusal rows only that reversal can discharge (the nightly unwind's
  // retry row, an INVOICE-basis trim's row) are cleared here. A refused answer leaves them standing.
  if (wholeOpenDebit && (result === 'reversed' || result === 'nothing_open')) {
    await clearOrderAllocatedReversalRefusals(tx as unknown as PostingRefusalClient, orderId, { withSavepoint: <T,>(fn: () => Promise<T>) => withSavepoint(tx, fn) })
  }
  return result
}

function recordedAmountOf(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const parsed = Number((value as { toString(): string }).toString())
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * The A2 journals of this order when EVERY one of them was held as a shadow (IMS did not send it; the incumbent accounting system owns the debit),
 * otherwise null. A shadow counts only with the durable shadow record that names the journal's sync row (it outlives the row's retention), and the
 * passes must account for the whole recorded debit, each naming a journal and each on the Xero destination: a debit that is partly IMS's own journal
 * is not the incumbent's to reverse. A client that cannot read the record answers null ("could not ask" is never "shadowed").
 */
type AccountingSettingsChart = Awaited<ReturnType<typeof import('@/lib/accounting').getAccountingSettingsFor>>['connector']

export async function shadowedA2JournalIds(
  tx: Prisma.TransactionClient,
  order: { allocationBatchAmount?: unknown; allocationBatchPasses?: unknown } | null,
  activeConnector: string,
): Promise<string[] | null> {
  if (!order || activeConnector !== 'xero') return null
  const recorded = recordedAmountOf(order.allocationBatchAmount)
  const passes = parseAllocationDebitPasses(order.allocationBatchPasses)
  if (recorded === null || recorded <= 0 || !passes) return null
  const contributing = passes.filter((pass) => Math.abs(pass.amount) > 0.005)
  if (contributing.length === 0 || Math.abs(sumAllocationDebitPasses(contributing) - recorded) > 0.005) return null
  if (contributing.some((pass) => !pass.syncLogId || pass.amount < 0 || (pass.connector && pass.connector !== 'xero'))) return null
  const ids = [...new Set(contributing.map((pass) => pass.syncLogId as string))]
  try {
    for (const id of ids) if (!(await shadowRecordNamesSyncLog(tx as never, id))) return null
  } catch {
    return null
  }
  return ids
}

/**
 * The order's A2 debit is the incumbent's, so IMS credits nothing. Where the producer hold would shadow the reversal, it is raised through the
 * ordinary enqueue (which records the shadow instead of queuing) and verified by the durable record; no relief is recorded (IMS reversed nothing).
 * Answers `nothing_open` once the shadow is recorded (the incumbent system owns the reversal: nothing is owed by IMS), or null to fall through to
 * the refusal (the hold would not shadow it, the open balance is not readable, or the record could not be confirmed).
 */
async function recordShadowedOrphanReversal(
  tx: Prisma.TransactionClient,
  input: {
    orderId: string
    orderRef: string
    orphaned: CostLayerSnapshotEntry[]
    snapshotAmount: number
    wholeOpenDebit: boolean
    settings: { connector: AccountingSettingsChart; inventoryAccount: string; allocatedInventoryAccount: string }
    /** Always 'xero': the only destination a shadow record exists for (see shadowedA2JournalIds). */
    activeConnector: 'xero'
    recordedDebit: number | null
    reversalAmount: unknown
    journalIds: readonly string[]
  },
): Promise<OrphanedReversalResult | null> {
  const target = destinationAndOperationForSyncType('ALLOCATION_REVERSAL')
  if (!target || input.recordedDebit === null) return null
  const date = businessDateYmd(new Date())
  if (xeroProducerSeamVerdict({ connector: input.activeConnector, type: 'ALLOCATION_REVERSAL', payload: { date } }).kind !== 'shadow') return null
  const { queueAccountingSyncTx } = await import('@/lib/accounting')
  const relief = await recordedAllocatedRelief(tx, input.orderId)
  // A relief that cannot be read leaves the figure unknown: the shadow would record a made-up amount, so the plain refusal stands.
  if (relief.unreadable && input.wholeOpenDebit) return null
  const open = allocationOpenBalanceFromSources({
    recordedDebit: input.recordedDebit,
    groupBRelief: relief.groupB,
    refundRelief: relief.refunds,
    reversalRelief: input.reversalAmount as number,
  })
  if (open <= 0) return 'nothing_open'
  const amount = Math.min(input.snapshotAmount, open)
  const known = async () => (await findDurableShadowRecords(tx as never, 'xero', [{ subjectType: 'SalesOrder', exactIds: [input.orderId], operations: [target.operation], summaryEquals: { type: 'ALLOCATION_REVERSAL' } }])).length
  const before = await known()
  const outcome: { outcome?: AccountingEnqueueOutcome } = {}
  // `as const` on the type: the live path's recording of a refusal (assertAllocationReversalQueued, pinned on the plain literal) belongs to that call alone.
  const enqueueReturned = await queueAccountingSyncTx(tx, {
    type: 'ALLOCATION_REVERSAL' as const,
    connector: input.activeConnector,
    chartConnector: input.settings.connector,
    referenceType: 'SalesOrder',
    referenceId: input.orderId,
    payload: {
      date,
      reference: `Allocation reversal: ${input.orderRef}`,
      narration: `Allocation reversal (incumbent-owned A2 debit): order ${input.orderRef}`,
      lines: [
        { accountCode: input.settings.inventoryAccount, description: `Allocation reversal: ${input.orderRef}`, debit: amount },
        { accountCode: input.settings.allocatedInventoryAccount, description: `Allocation reversal: ${input.orderRef}`, credit: amount },
      ],
    },
    reportOutcome: (reported: AccountingEnqueueOutcome) => { outcome.outcome = reported },
  })
  // ONLY A SHADOWED ANSWER COUNTS. The verdict above and the enqueue's own are two reads: if the hold moved between them the enqueue may have
  // written a LIVE row for a debit the incumbent owns, and committing it would post that to the ledger. Throwing rolls the transaction back.
  // Only a row actually written counts: a queued answer that names a reason (handled-by-hand, already-queued) wrote nothing and falls through.
  if ((outcome.outcome?.queued === true && !outcome.outcome.reason) || (outcome.outcome === undefined && enqueueReturned === true)) {
    throw new Error(`Allocation reversal for order ${input.orderRef} was queued LIVE although the order's A2 debit is the incumbent's (the producer hold changed during the call); the change is rolled back, retry it`)
  }
  const recorded = outcome.outcome?.reason === 'shadowed' && ((await known()) > 0 || before > 0)
  await tx.activityLog.create({
    data: withScannerActivity({
      entityType: 'SALES_ORDER',
      entityId: input.orderId,
      action: recorded ? 'allocation_reversal_shadowed' : 'allocation_reversal_unqueued',
      tag: 'accounting',
      level: recorded ? 'INFO' : 'ERROR',
      description: recorded
        ? `Order ${input.orderRef}: ${sumCostLayerSnapshotQty(input.orphaned).toString()} recorded unit(s) left the order, and the £${amount.toFixed(2)} Allocated Inventory reversal was recorded as a SHADOW: IMS sent nothing. ${INCUMBENT_OWNS_A2_DEBIT_NOTE}`
        : `Order ${input.orderRef}: the Allocated Inventory reversal of £${amount.toFixed(2)} could not be recorded as a shadow (${outcome.outcome?.reason ?? 'no reason reported'}). ${INCUMBENT_OWNS_A2_DEBIT_NOTE}`,
      metadata: { amount, journalIds: [...input.journalIds], enqueueReason: outcome.outcome?.reason ?? null },
    }),
  })
  return recorded ? 'nothing_open' : null
}

async function reverseOrphanedAllocationPostingInner(
  tx: Prisma.TransactionClient,
  orderId: string,
  orphaned: CostLayerSnapshotEntry[],
  /**
   * Unpaid-invoice deferral: EVERY unit left the order for good (a cancelled order whose invoice is gone, so no refund
   * will ever reverse the contra) — reverse the whole of A2's debit that is still open, proved and capped exactly as
   * below, whatever the rows still record (a cancel may already have deleted them). `why` is the journal's narration.
   */
  wholeOpenDebit?: {
    why: string
    /**
     * The revenue-deferral unwind for this order is still owed, and the nightly unwind re-runs this same whole-open-debit reversal
     * (the cancel's invoice-gone path). A refusal written NOW must not advise a hand-post: the unwind would credit Allocated
     * Inventory a second time. The records say so instead.
     */
    retriedByUnwind?: boolean
    /** Shipments whose Group B relief is resolved at GBP 0 (see `recordedAllocatedRelief`): the refund release's gate decides it, under the order lock. */
    zeroedReliefShipmentIds?: ReadonlySet<string>
  },
): Promise<OrphanedReversalResult> {
  if (orphaned.length === 0 && !wholeOpenDebit) return 'nothing_open'
  const retriedByUnwind = wholeOpenDebit?.retriedByUnwind === true
  // An order whose revenue was deferred from its invoice can have a LATER cancel / close / refund / unwind reverse the whole open debit, so a hand
  // post is ruled out for it even where nothing retries this particular reversal (a re-allocation trim). Every other order: the hand-post stays, warned.
  const invoiceBasis = !retriedByUnwind
    && (await tx.salesOrder.findUnique({ where: { id: orderId }, select: { revenueDeferralBasis: true } }))?.revenueDeferralBasis === 'INVOICE'
  // Set once the order's A2 debit is found to be the incumbent's (see shadowedA2JournalIds): every advice below then says so.
  let incumbentOwnsA2 = false
  const refusalAdvice = (handPost: string): string => (incumbentOwnsA2
    ? INCUMBENT_OWNS_A2_DEBIT_NOTE
    : retriedByUnwind
    ? UNWIND_RETRIES_REVERSAL_NOTE
    : invoiceBasis ? TRIM_NO_HAND_POST : `${handPost} ${LATER_REVERSAL_WARNING}`)

  const { posted, unevidenced } = sumPostedCostLayerSnapshot(orphaned)
  if (unevidenced.length > 0) {
    // Not silently dropped, and not guessed at either: a human has to decide whether a legacy
    // debit needs reversing by hand, and cannot if nothing says the units left.
    await tx.activityLog.create({
      data: withScannerActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'allocation_reversal_unevidenced',
        tag: 'accounting',
        level: 'WARNING',
        description:
          `Re-allocation removed ${sumCostLayerSnapshotQty(unevidenced).toString()} recorded unit(s) `
          + `from order ${orderId} that carry no record of what Group A2 posted for them `
          + `(cost layer(s) ${[...new Set(unevidenced.map((entry) => entry.costLayerId))].join(', ')}). `
          + 'No Allocated Inventory reversal was raised for them — the amount cannot be established '
          + 'from the allocation pin, which a landed-cost revaluation rewrites. '
          + refusalAdvice('Reverse by hand if the debit is real.'),
      }),
    })
  }

  const snapshotAmount = wholeOpenDebit ? Number.POSITIVE_INFINITY : roundQuantity(posted, 2).toNumber()
  // Under half a penny: nothing to post for these units by themselves. Recorded, so the sweep below can count it.
  if (snapshotAmount <= 0 && posted.gt(0)) {
    await tx.activityLog.create({
      data: withScannerActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: ALLOCATION_ROUNDED_AWAY_ACTION,
        tag: 'accounting',
        level: 'INFO',
        description:
          `Re-allocation removed ${sumCostLayerSnapshotQty(orphaned).toString()} recorded unit(s) from order ${orderId} worth less than half a penny `
          + 'of Allocated Inventory: no reversal was posted for them by themselves. If the order\'s balance is closed later, this amount counts '
          + 'as rounding; it may stay on Allocated Inventory, for example when the balance cannot be proved.',
        metadata: { postedAmount: posted.toString() },
      }),
    })
  }
  // The closing sweep still runs when these were the last accounted units: what earlier roundings left open is taken now.
  const sweep = snapshotAmount <= 0 && unevidenced.length === 0 ? await roundingLeftToClose(tx, orderId) : null
  if (snapshotAmount <= 0 && sweep === null) return 'nothing_open'
  // What the operator messages below print for the amount: the whole open debit has no figure until the proof reads it.
  const snapshotText = wholeOpenDebit ? '[whole open A2 debit]' : (sweep ?? snapshotAmount).toFixed(2)

  const { getAccountingSettingsFor, getActiveAccountingConnectorInfo, queueAccountingSyncTx } = await import('@/lib/accounting')
  // o3d-i0o6 — THE LEDGER IS RESOLVED ONCE, AND EVERYTHING AFTER IT IS DERIVED FROM THAT ONE VALUE.
  //
  // This path used to resolve "the active connector" THREE separate times: `getAccountingSettings`
  // took the account codes from whichever connector was active when it ran, the proof below compared
  // A2's record against whichever was active when IT ran, and `queueAccountingSyncTx` wrote the row
  // for whichever was active when the enqueue ran. Nothing serialises a connector switch between
  // those reads, so a proof could pass for one ledger and the credit be queued against another —
  // against an Allocated Inventory account code taken from a third. The post-enqueue assertion could
  // not see it either: it looked the row up by token alone, found the one written for the other
  // connector, and recorded the amount as relief.
  //
  // So: one read, held in `activeConnector`, and the settings, the proof and the enqueue are all
  // taken FOR it. A switch during this transaction can now only make the enqueue refuse — never make
  // it post somewhere the debit was not proved to stand. Generic by construction: nothing here names
  // a connector, so it holds for any two.
  const activeConnector = (await getActiveAccountingConnectorInfo().catch(() => null))?.id ?? null
  // Caught, not thrown, exactly as `queueShipmentCogsRevaluationSync` catches it: a settings read
  // that fails must not roll back the ALLOCATION. The un-postable branch below then reports the
  // orphaned amount instead of losing it silently.
  // o3d-i0o6: NO LEDGER IS ITS OWN REFUSAL, and it is reported as one. With nothing active there is
  // also no chart of accounts, so the "accounts are not configured" branch below would swallow this
  // and tell an operator to go and map an account — when the fact that is missing is WHICH BOOKS.
  // The reason is the proof's, verbatim, because it is the same refusal: a caller that cannot say
  // which ledger it is about to credit has not established the one thing a credit needs.
  if (!activeConnector) {
    await tx.activityLog.create({
      data: withScannerActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'allocation_reversal_unproved',
        tag: 'accounting',
        level: 'ERROR',
        description:
          withLedgerCheck(`Re-allocation removed ${sumCostLayerSnapshotQty(orphaned).toString()} recorded unit(s) from order `
          + `${orderId} carrying £${snapshotText} of what Group A2 recorded posting for them, but `
          + `NO Allocated Inventory reversal was raised: the accounting connector this reversal would be `
          + `raised on cannot be established, so there is no way to tell whether it is the ledger A2 debited. `
          + refusalAdvice('Post the DR Inventory / CR Allocated Inventory reversal by hand if the debit is real and in these books.')),
      }),
    })
    return 'not_reversed'
  }

  const settings = await getAccountingSettingsFor(activeConnector).catch(() => null)
  if (!settings?.allocatedInventoryAccount || !settings.inventoryAccount) {
    await tx.activityLog.create({
      data: withScannerActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'allocation_reversal_unpostable',
        tag: 'accounting',
        level: 'WARNING',
        description:
          `Re-allocation orphaned £${snapshotText} of Group A2 Allocated Inventory on order `
          + `${orderId}, but the allocated-inventory/inventory accounts are not configured, so no `
          + 'reversal journal could be raised.'
          + (retriedByUnwind ? ` ${UNWIND_RETRIES_REVERSAL_NOTE}` : ''),
      }),
    })
    return 'not_reversed'
  }

  const order = await tx.salesOrder.findUnique({
    where: { id: orderId },
    // o3d-0i5y r12: the running total of pounds earlier reversals have already credited back out
    // of Allocated Inventory for this order. Read here, inside the caller's transaction and under
    // the order row lock it already holds, so the read-modify-write below cannot interleave.
    //
    // o3d-i0o6: and, in the SAME read, the three-part attribution A2 writes with the amount it
    // debited — the journal's own id, the connector it was raised on, and the account it landed on.
    // The snapshot entries beside them can say how many pounds these units carried and nothing else;
    // whether a journal exists, whether it settled, and which books it settled in are facts only
    // these columns hold, and every one of them is needed before a credit may be raised.
    select: {
      orderNumber: true,
      externalOrderNumber: true,
      allocationReversalAmount: true,
      inventoryAllocatedDate: true,
      allocationBatchAmount: true,
      // o3d-i0o6 r3: the PASSES that cumulative figure is the sum of. The three columns below are
      // the LATEST pass's, and proving one instalment does not prove the total (see the proof).
      allocationBatchPasses: true,
      allocationBatchSyncLogId: true,
      allocationBatchConnector: true,
      allocationBatchAccountCode: true,
    },
  })
  const orderRef = order?.orderNumber ?? order?.externalOrderNumber ?? orderId

  // o3d-i0o6 — REFUSE AND REPORT UNLESS THE DEBIT IS PROVED TO HAVE POSTED WHERE THIS CREDIT LANDS.
  //
  // The ledger this credit would move is `activeConnector`, resolved ONCE at the top of this function
  // and pinned through the enqueue below, so "where this credit lands" and "what the proof is about"
  // are the same value rather than two reads of a setting that can change between them. It is passed
  // as `string | null` and a null REFUSES — an optional connector reads as the permissive answer when
  // absent, which silently deletes the whole cross-ledger check (see `AllocationDebitCreditTarget`).
  const proof = await proveAllocationDebitPosting(tx, order ? { ...order, orderId } : {
    inventoryAllocatedDate: null,
    allocationBatchAmount: null,
    allocationBatchPasses: null,
    allocationBatchSyncLogId: null,
    allocationBatchConnector: null,
    allocationBatchAccountCode: null,
  }, { activeConnector, allocatedInventoryAccount: settings.allocatedInventoryAccount })

  // PARALLEL RUN: when the whole A2 debit was held as a shadow (the incumbent owns it), the refusal below is the right outcome but its advice is
  // not "post it by hand": the reversal is the incumbent's too. The shadow of the reversal is recorded (when the producer hold shadows it) so it
  // is not lost, and nothing is credited by IMS.
  if (proof.kind === 'refused') {
    const shadowedJournals = await shadowedA2JournalIds(tx, order, activeConnector)
    if (shadowedJournals) {
      incumbentOwnsA2 = true
      const shadowResult = await recordShadowedOrphanReversal(tx, {
        orderId, orderRef, orphaned, snapshotAmount: sweep ?? snapshotAmount, wholeOpenDebit: !!wholeOpenDebit, settings: { ...settings, connector: settings.connector, inventoryAccount: settings.inventoryAccount, allocatedInventoryAccount: settings.allocatedInventoryAccount }, activeConnector: activeConnector as 'xero',
        recordedDebit: recordedAmountOf(order?.allocationBatchAmount), reversalAmount: order?.allocationReversalAmount ?? 0, journalIds: shadowedJournals,
      })
      if (shadowResult) return shadowResult
    }
  }

  // A REFUSAL IS THE GOOD OUTCOME HERE, not a degraded one. Every branch below is a case where the
  // units really did leave the order but the pounds standing against them cannot be established, or
  // cannot be established IN THESE BOOKS — and a credit raised anyway takes real money out of a real
  // account. What the operator gets instead is everything needed to post it by hand: the units, the
  // layers, the amount the snapshot carried, both account codes, and why the automatic path stopped.
  //
  // `unattributed` is refused too, and that is not the same call the refund side makes. A refund can
  // fire years after the fact and legitimately meets orders staged before the attribution columns
  // existed, so it keeps the older amount-implies-posting inference for them. This path cannot meet
  // one: `postedUnitCostBase` and the attribution columns are written by the same A2 pass, so an
  // orphaned entry that carries the first and an order that lacks the second is not a legacy row —
  // it is a pass that recorded pounds and raised NO journal, which is o3d-o97 r3's first reason.
  if (proof.kind !== 'posted') {
    await tx.activityLog.create({
      data: withScannerActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'allocation_reversal_unproved',
        tag: 'accounting',
        level: 'ERROR',
        description:
          withLedgerCheck(`Re-allocation removed ${sumCostLayerSnapshotQty(orphaned).toString()} recorded unit(s) from order `
          + `${orderRef} carrying £${snapshotText} of what Group A2 recorded posting for them `
          + `(cost layer(s) ${[...new Set(orphaned.map((entry) => entry.costLayerId))].join(', ')}), but NO `
          + `Allocated Inventory reversal was raised: ${proof.reason}. An amount recorded beside the units `
          + `says how many pounds they carried, never that a journal posted them or which ledger it posted `
          + `them to (o3d-o97 r3), and a credit raised on that alone moves money that was never there. `
          + refusalAdvice(`Post CR ${settings.allocatedInventoryAccount} / DR ${settings.inventoryAccount} £`
            + `${snapshotText} by hand if the debit is real and in these books.`)),
      }),
    })
    // 'none': Group A2 never staged the order (or debited 0), so no debit stands and nothing was left unreversed.
    return proof.kind === 'none' ? 'nothing_open' : 'not_reversed'
  }

  // o3d-i0o6 — AND NO MORE THAN IS STILL OPEN. `postedUnitCostBase` is per-entry and every shrink
  // computes its own sum, so nothing stopped repeated orphanings of one order from together
  // crediting more than A2 ever debited. The bound is the order's own record: what A2 posted, less
  // what earlier reversals have already credited back out. Read under the same order row lock as the
  // running total it is netted against, so the cap and the increment cannot see different states.
  // The open balance is the SHARED one (`allocationOpenBalanceFromSources`, the refund's own arithmetic): A2's debit less
  // Group B's per-shipment relief, every earlier refund's relief and earlier reversals' credits. A trim used to net only
  // the reversals, so a shrink after a dispatch or refund could credit back pounds already relieved and drive the contra
  // negative. A relief that cannot be read refuses the WHOLE-open-debit reversal (below); a trim, which names only its own
  // units, nets what IS recorded and does not refuse over the rest.
  const recordedRelief = await recordedAllocatedRelief(tx, orderId, wholeOpenDebit?.zeroedReliefShipmentIds)
  // Unpaid-invoice deferral: the WHOLE open debit is reckoned against every relief. A relief that cannot be read refuses:
  // crediting the whole recorded debit over a relief already taken would drive Allocated Inventory below zero.
  if (wholeOpenDebit && recordedRelief.unreadable) {
    const relief = recordedRelief.unreadable
    await tx.activityLog.create({
      data: withScannerActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'allocation_reversal_unproved',
        tag: 'accounting',
        level: 'ERROR',
        description: withLedgerCheck(
          `Order ${orderRef}: ${wholeOpenDebit.why}, but NO Allocated Inventory reversal was raised: ${relief.reason}, so how much of `
          + `the £${proof.recordedDebit.toFixed(2)} Group A2 debited is still open cannot be established. `
          + (retriedByUnwind || invoiceBasis
            ? `${relief.wait ? 'A dispatched shipment is not journaled yet: wait for the daily batch to journal it. ' : ''}${refusalAdvice('')}`
            : relief.wait
            // A dispatched shipment the daily batch has not journaled yet will relieve part of this debit itself: a hand-post now would be credited twice.
            ? `Wait for the daily batch to journal that shipment; then post by hand only what the Stranded Allocated check reports for this order. ${LATER_REVERSAL_WARNING}`
            : refusalAdvice(`Post CR ${settings.allocatedInventoryAccount} / DR ${settings.inventoryAccount} by hand for what is still open.`)),
        ),
      }),
    })
    return 'not_reversed'
  }
  const openAllocatedContra = allocationOpenBalanceFromSources({
    recordedDebit: proof.recordedDebit,
    groupBRelief: recordedRelief.groupB,
    refundRelief: recordedRelief.refunds,
    reversalRelief: order?.allocationReversalAmount ?? 0,
  })
  if (openAllocatedContra <= 0 && wholeOpenDebit) return 'nothing_open'
  if (openAllocatedContra <= 0) {
    await tx.activityLog.create({
      data: withScannerActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'allocation_reversal_unproved',
        tag: 'accounting',
        level: 'ERROR',
        description:
          `Re-allocation removed ${sumCostLayerSnapshotQty(orphaned).toString()} recorded unit(s) from order `
          + `${orderRef} carrying £${snapshotText} of recorded Group A2 basis, but the whole of `
          + `the £${proof.recordedDebit.toFixed(2)} A2 debited to Allocated Inventory for this order has `
          + `already been credited back or relieved by earlier reversals, dispatched shipments and refunds. No further reversal was raised — crediting `
          + `again would move pounds the account never held.`,
      }),
    })
    return 'nothing_open'
  }
  // THE CLOSING REVERSAL. Each reversal is rounded to pence on its own, so several of them can leave a penny or two that no
  // later one names (or ask for a penny more than is open). When this one takes the last reclassified unit off the rows and
  // nothing else claims the debit (every relief readable), it takes what is open, so the account ends at exactly nothing.
  // Only rounding is swept up: a larger remainder (a refused or unevidenced reversal) is still owed by whoever was told so.
  let closing = false
  const remainder = toDecimal(openAllocatedContra).sub(wholeOpenDebit ? openAllocatedContra : snapshotAmount)
  if (!wholeOpenDebit && !remainder.eq(0) && !recordedRelief.unreadable && unevidenced.length === 0) {
    closing = !(await rowsPinAccountedUnits(tx, orderId)) && remainder.abs().lte(await allocatedRoundingAllowance(tx, orderId, 1))
  }
  const amount = closing ? openAllocatedContra : Math.min(snapshotAmount, openAllocatedContra)
  if (amount < snapshotAmount && !wholeOpenDebit && !closing) {
    await tx.activityLog.create({
      data: withScannerActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'allocation_reversal_capped',
        tag: 'accounting',
        level: 'WARNING',
        description:
          `Re-allocation orphaned units carrying £${snapshotText} of recorded Group A2 basis on `
          + `order ${orderRef}, but only £${openAllocatedContra.toFixed(2)} of the £`
          + `${proof.recordedDebit.toFixed(2)} A2 debited is still open after earlier reversals, dispatched shipments and refunds. The `
          + `reversal was capped at the open balance; the difference is either already relieved or is relieved by a refund whose accounting is still `
          + `to be retried: when that retry posts it credits its own share, so no hand posting is needed for the difference (it would be credited twice). `
          + `If that refund's journal is switched off instead, the discharge records the held-back part on this order and a later whole-open reversal credits it.`,
      }),
    })
  }

  // o3d-0i5y r10: a fresh identity for THIS enqueue, so the row it is supposed to create can be
  // asked for by name afterwards. Deliberately NOT `_idempotencyKey`: a key would make two
  // genuinely separate shrinks of the same units collapse into one reversal (see the note above),
  // whereas a token is unique per call and dedupes nothing.
  const reversalToken = randomUUID()

  // o3d-j625 r3 (Codex HIGH 1 family): the ANSWER is captured. The token re-read below is the stronger
  // check and it stays — it is what the relief write is gated on, and it survives a caller that forgets.
  // What the re-read cannot say is WHY there is no row, and that is the half the ERROR record was
  // missing: a REFUSAL (the pin and the chart disagree, or the pinned ledger has been retired) needs a
  // different action from a switched-off posting type.
  const reversalOutcome: { outcome?: AccountingEnqueueOutcome } = {}
  await queueAccountingSyncTx(tx, {
    type: 'ALLOCATION_REVERSAL',
    // o3d-i0o6 — PINNED TO THE LEDGER THE PROOF WAS MADE ON, carried out of the verdict itself
    // rather than re-resolved here. The enqueue therefore cannot write this credit under a connector
    // the debit was never proved to stand in: if the setting has moved, the pinned connector no
    // longer posts this type, nothing is written, and `assertAllocationReversalQueued` reports the
    // amount for a human instead of claiming relief. Verifying AFTERWARDS was the weaker option —
    // by then the row exists.
    connector: proof.provedOnConnector,
    // o3d-j625 r2 — AND, SEPARATELY FROM THE PIN, WHOSE ACCOUNT NUMBERS ARE ON THE PAGE.
    //
    // The two lines below are `settings.inventoryAccount` and `settings.allocatedInventoryAccount`, and
    // `settings` is `getAccountingSettingsFor(activeConnector)` — the ONE resolution this function makes.
    // The pin above is the ledger the DEBIT was proved to stand in, which is a different fact: this path
    // takes care to derive both from `activeConnector`, so they agree here by construction, and naming
    // the chart states that rather than leaving it to be re-derived by a reader. If they ever diverge,
    // `refuseUnattributableChart` refuses the enqueue rather than honouring either — which is right,
    // because a credit posted where the debit stands using the other books' account numbers is wrong
    // whichever half you believe.
    chartConnector: settings.connector,
    referenceType: 'SalesOrder',
    referenceId: orderId,
    payload: {
      _reversalToken: reversalToken,
      // The nightly unwind's whole-open-debit retry: one refusal key per order (see accountingPostingKey), so the row reopens nightly and clears when a retry queues.
      ...(retriedByUnwind ? { _unwindRetry: true } : {}),
      date: businessDateYmd(new Date()),
      reference: `Allocation reversal: ${orderRef}`,
      narration: wholeOpenDebit
        ? `Allocation reversal — ${wholeOpenDebit.why} (order ${orderRef})`
        : `Allocation reversal — re-allocation of order ${orderRef} removed `
          + `${sumCostLayerSnapshotQty(orphaned).toString()} unit(s) Group A2 had already reclassified`,
      lines: [
        { accountCode: settings.inventoryAccount, description: `Allocation reversal: ${orderRef}`, debit: amount },
        { accountCode: settings.allocatedInventoryAccount, description: `Allocation reversal: ${orderRef}`, credit: amount },
      ],
    },
    reportOutcome: (outcome) => { reversalOutcome.outcome = outcome },
    // o3d-j625 r5 (review M-1, the second HIGH 4 site) — THE TRIM COMMITS WHATEVER THIS ANSWERS. r4 wrote
    // an ERROR activity row here and nothing outstanding, so a refused allocation reversal — pounds left
    // standing in Allocated Inventory — was recorded only on the Activity page. Written inside THIS
    // transaction, so it commits with the trim that made the debt real.
    recordRefusalAsOutstanding: true,
    // The inbox row's remedy must not tell the operator to post it by hand where the nightly unwind owns the reversal (or a later cancel / close /
    // refund / unwind would reverse a hand post again): fix the cause instead.
    ...(retriedByUnwind
      ? {
        refusalRemedyOverride: 'Fix the cause the refusal names; the nightly unwind retries this reversal every night and is the only path for it. Do NOT post it by hand (it would be reversed a second time), and there is nothing to mark handled: the retry clears this row.',
        // No "Mark as handled": marking it would record a hand-post, which the nightly retry would then reverse again.
        refusalKindOverride: 'allocation_reversal_unwind' as const,
      }
      // A trim on an INVOICE-basis order: a site-named kind with no Mark as handled and no hand-post claim (the server refuses both). The row clears when
      // the order's whole-open reversal queues or finds nothing open.
      : invoiceBasis ? { refusalRemedyOverride: TRIM_NO_HAND_POST, refusalKindOverride: 'allocation_reversal_trim' as const } : {}),
  })

  const wasQueued = await assertAllocationReversalQueued(tx, orderId, reversalToken, amount, orphaned, proof.provedOnConnector, reversalOutcome.outcome ?? null, retriedByUnwind, invoiceBasis)
  if (!wasQueued) return 'not_reversed'

  // o3d-0i5y r12 / o3d-xlk7 — AND THE CREDIT IS RECORDED WHERE THE REFUND'S OPEN BALANCE LOOKS.
  //
  // o3d-o97 computes how many pounds of A2's debit are still open as `allocationBatchAmount` less
  // relief it can PROVE, and it knows exactly two relief sources: each journaled shipment's
  // `Shipment.allocatedReliefAmount` and each earlier refund's `SalesOrderRefund.allocatedReliefAmount`.
  // An ALLOCATION_REVERSAL is NEITHER. Left unrecorded, the journal above credits the orphaned
  // units and the eventual full refund's residue credits them AGAIN, because its open balance
  // still contains them — the double-credit measured in o3d-xlk7.
  //
  // The refund proves the figure from these journals' OWN LINES, netted, exactly as it proves the
  // other two. This record exists because the journals do not survive: `retention_sync_logs_months`
  // hard-deletes a terminal AccountingSyncLog row past the cutoff, and an orphaning can precede its
  // order's refund by months, after which a swept reversal reads as no relief at all.
  //
  // WRITTEN ONLY WHERE THE ROW EXISTS. `queueAccountingSyncTx` silently does nothing under three
  // ordinary conditions (see `assertAllocationReversalQueued`), and recording relief for a journal
  // nobody raised would SHRINK the open balance and under-reverse the refund — pounds left standing
  // in Allocated Inventory with nothing pointing at them. The un-queued case already writes its own
  // ERROR-level record naming the amount to post by hand; it must not also claim relief.
  //
  // A RUNNING TOTAL, because one order can be trimmed many times and there is no per-orphaning
  // business row to hang a figure on. Not netted into `allocationBatchAmount`: that is what A2
  // POSTED, `recreateMissingDailyBatchLogs` rebuilds the batch from it, and
  // `resolveStagedAllocationDebit` reads a recorded ZERO as positive proof that no debit stands —
  // so a fully-reversed order would clear its stamp and be posted all over again.
  await tx.salesOrder.update({
    where: { id: orderId },
    data: {
      allocationReversalAmount: roundQuantity(
        addMoney(toDecimal(order?.allocationReversalAmount ?? 0), toDecimal(amount)),
        4,
      ).toNumber(),
    },
  })
  return 'reversed'
}

/**
 * A REVERSAL THAT WAS NOT QUEUED IS NOT A REVERSAL (o3d-0i5y r10 — Codex round 10, finding 3).
 *
 * `queueAccountingSyncTx` does nothing at all under three ordinary, non-exceptional conditions:
 * the order was deleted while we were enqueuing (`scope: 'deleted'`), the PINNED connector does not
 * post this type (`getAccountingPostingContextFor` returns null — which since o3d-i0o6 includes the
 * connector having been switched away from the one the reversal was proved against), or the posting
 * is suppressed for that connector. It throws in none of them. So `await queueAccountingSyncTx(...)` followed by nothing
 * is the shape that treats all three as "reversed" — and this is the worst place in the codebase
 * to make that assumption, because the caller has already trimmed or deleted the very rows that
 * carried the evidence. The debit is stranded AND the record it could have been reconstructed
 * from is gone, in the same committed transaction.
 *
 * ITS RETURN VALUE IS NOT THE THING TO TRUST. It is a summary of a decision made several layers
 * away, and it can be `true` for "an existing row matched the idempotency key" as easily as for "I
 * created one". A queue call that silently does nothing has now been found three times in this
 * session on three unrelated queues; the answer each time was the same, and it is the answer here:
 * ASK THE DATABASE FOR THE ROW, under the enqueue's own predicate — same type, same reference,
 * plus the `_reversalToken` that identifies THIS call and no other.
 *
 * It does not throw. Rolling back would undo the allocation edit the operator asked for because
 * the accounting connector is switched off, which is the same trade the `unpostable` branch above
 * already refused. What it does instead is leave a durable, ERROR-level record that names the
 * exact amount, both account codes and the units — everything a human needs to post the reversal
 * by hand — which is precisely what the silent path destroyed.
 */
/** Does this sync row hold the work slot (PENDING / PROCESSING / SYNCED) on the connector's own word, not an operator's assertion? */
function isLiveUnassertedWorkSlot(row: LedgerStandingRow): boolean {
  const slot = workSlotStanding(row)
  return slot.slot === 'OCCUPIED' && !slot.asserted
}

async function assertAllocationReversalQueued(
  tx: Prisma.TransactionClient,
  orderId: string,
  reversalToken: string,
  amount: number,
  orphaned: CostLayerSnapshotEntry[],
  /**
   * o3d-i0o6: the connector the reversal was PROVED and PINNED to. Part of the predicate, not
   * decoration — a row is only this reversal if it is in the books the debit stands in. Without it
   * the token alone would answer "yes, queued" for a row written under another connector, and the
   * caller records that amount as relief against the refund's open balance.
   */
  connector: string,
  /**
   * o3d-j625 r3 (Codex HIGH 1 family) — WHAT THE ENQUEUE ITSELF SAID, where it said anything.
   *
   * The row re-read above is the predicate and it does not change. This is for the RECORD: without it
   * the ERROR below could only describe the absence, so an operator reading "was NOT queued" had no way
   * to tell a switched-off posting type (turn it on and re-trim) from a REFUSAL (the pinned ledger has
   * been retired, or the pin and the chart disagree — nothing to turn on). `null` = the enqueue reported
   * nothing at all, which is itself worth recording rather than papering over.
   */
  enqueueOutcome: AccountingEnqueueOutcome | null,
  /** The nightly revenue-deferral unwind retries this reversal (an invoice-gone cancel with the unwind still owed): no hand-post advice. */
  retriedByUnwind = false,
  /** A trim on an order deferred from its invoice: nothing retries it, but a later cancel / close / refund / unwind reverses the whole open debit, so no hand-post. */
  invoiceBasis = false,
): Promise<boolean> {
  const row = await tx.accountingSyncLog.findFirst({
    where: {
      connector,
      type: 'ALLOCATION_REVERSAL',
      referenceType: 'SalesOrder',
      referenceId: orderId,
      payload: { path: ['_reversalToken'], equals: reversalToken },
    },
    // THE ROW'S STANDING RIDES WITH IT. A row EXISTING is not the question; "is a journal going to move these pounds" is.
    select: { id: true, ...LEDGER_STANDING_SELECT },
  })
  // THE STANDING, NOT THE EXISTENCE. A shadow the producer-side hold recorded instead of queuing (CANCELLED, HELD_SHADOW) carries the
  // token too, and so does a terminal or operator-asserted row; none of them is a LIVE journal. Counting one as "queued" recorded
  // relief for a credit nobody will send, which shrinks the refund's open balance and leaves a real Allocated Inventory balance
  // unreversed with no record. Only a row that holds the work slot AND is not an operator's assertion counts.
  const queued = row !== null && isLiveUnassertedWorkSlot(row)
  // o3d-0i5y r12: the answer is RETURNED as well as reported, because the caller records relief off
  // the back of it. Relief claimed for a journal that was never queued shrinks the refund's open
  // balance and strands real pounds — the opposite error, and the silent one.
  if (queued) return true

  await tx.activityLog.create({
    data: withScannerActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'allocation_reversal_unqueued',
      tag: 'accounting',
      level: 'ERROR',
      description:
        withLedgerCheck(`Allocation reversal of £${amount.toFixed(2)} on order ${orderId} was NOT queued — no `
        + `LIVE AccountingSyncLog row exists for reversal token ${reversalToken}`
        + (row ? ` (the row that carries it is ${isShadowedObligation(row) ? 'a SHADOW the producer-side hold kept instead of queuing' : `not live: ${row.status}`})` : '') + '. '
        + `${sumCostLayerSnapshotQty(orphaned).toString()} recorded unit(s) left the order and their `
        + 'Group A2 Allocated Inventory debit has been left standing with nothing downstream to '
        + 'relieve it. '
        + (retriedByUnwind
          // A connector that does not post this journal type refuses every retry the same way: saying "the unwind retries" alone
          // would send the operator to wait. The cause has to be fixed first, and the hand-post stays ruled out.
          ? enqueueOutcome?.reason === 'not-configured'
            ? 'The revenue-deferral unwind for this order is still owed and retries this reversal every night, but it will be refused '
              + 'again until the accounting connector posts this journal type (allocation reversal): fix that first, then the nightly unwind '
              + 'can run. Do NOT post the reversal by hand (the nightly unwind is the only path for it, and it would reverse the same debit '
              + 'a second time). Until then the order stays reported. '
            : `${UNWIND_RETRIES_REVERSAL_NOTE} `
          : invoiceBasis
          ? `${TRIM_NO_HAND_POST} `
          : `Post DR Inventory / CR Allocated Inventory for this amount by hand. ${LATER_REVERSAL_WARNING} `)
        + (enqueueOutcome?.reason === 'refused'
          ? 'The accounting queue REFUSED it: the ledger this reversal was proved against is no longer '
            + 'the active one, or its chart of accounts and the pinned ledger disagree. Switching the '
            + 'connector selection back does not undo the debit'
            + (retriedByUnwind ? '.' : ' — post the journal by hand.')
          : enqueueOutcome?.reason === 'not-configured'
            ? 'The connector does not post this journal type, so nothing will ever queue for it.'
            : enqueueOutcome?.reason === 'shadowed' || (row !== null && isShadowedObligation(row))
              ? 'The producer-side hold recorded the journal as a shadow: IMS did not send it, so the ledger does not hold it from IMS.'
              : 'The enqueue reported no reason.')),
      metadata: {
        reversalToken,
        amount,
        connector,
        // o3d-j625 r3: the enqueue's own answer, beside the absence the re-read found.
        enqueueQueued: enqueueOutcome?.queued ?? null,
        enqueueReason: enqueueOutcome?.reason ?? null,
        enqueueConnector: enqueueOutcome?.connector ?? null,
        // The standing of the row that carries the token, where one does: a shadow or a terminal row is NOT a queued journal.
        rowStatus: row?.status ?? null,
        rowSettlementBasis: row?.settlementBasis ?? null,
      },
    }),
  })
  return false
}

/**
 * Does the declared allocation set leave quantity that Group A2 has never reclassified? (o3d-0i5y r5)
 *
 * THIS IS THE HALF r4 LEFT OUT. r4 was right that a journaled order must keep its A2 stamp for what
 * has already shipped — clearing it would re-post a reclassification the ledger already holds, and
 * re-snapshot nothing, because A2 values a shipped order from its SHIPMENT snapshots. But keeping the
 * stamp unconditionally answers a question nobody asked: the stamp is order-level, and the residual
 * rebuild this branch exists to enable ADDS allocated quantity to that same order. The added quantity
 * was never reclassified by anything. A2 never looks at a stamped order again, so DR Allocated /
 * CR Inventory never happens for it — and when the residual finally ships, Group B still posts
 * DR COGS / CR Allocated. The credit stands against a debit that was never made, so Allocated
 * Inventory drifts short by the residual's cost and Inventory stays overstated by it, permanently.
 *
 * So the stamp is cleared exactly when there is something new to account, and the decision is made at
 * the same (line, warehouse, product) grain as {@link journaledAllocationFloors}, by asking the same
 * accounted-quantity rule A2 itself applies (`accountedAllocationQty`) with the same two inputs:
 *
 *   * `costLayerSnapshot` on the persisted row — the layers a previous A2 pinned. Kept, never cleared
 *     here, because a journal was posted against them. Entries marked `source: 'shipment'` are units
 *     A2 accounted THROUGH a dispatch it arrived after, and they are DISJOINT from the allocated pin.
 *   * quantity already DISPATCHED at that scope — which overlaps the allocated pin, because a
 *     dispatch consumes the allocation it ships, and overlaps NOTHING that was recorded as shipped.
 *
 * A rebuild that only re-states what is already accounted (the common case: the residual reconciler
 * re-declaring committed shipment rows unchanged) leaves the stamp exactly where r4 put it — including
 * the case r5 got wrong, a residual pinned beside a shipment that predates A2, where reading the two
 * records as one made an unchanged rebuild look like new work and sent the residual back to be posted
 * a second time (o3d-0i5y r6).
 *
 * Cleared, the order is picked up by the very next A2 pass, which posts the residual ALONE — the
 * journaled shipment's value is excluded there by its journal date. Group B is held for one pass at
 * most, since the batch runs A1 → A2 → B in that order within a single run.
 */
async function declaresUnaccountedAllocationQty(
  tx: Prisma.TransactionClient,
  orderId: string,
  nextAllocations: ReadonlyArray<{ lineId: string; productId: string; warehouseId: string; qty: Prisma.Decimal }>,
  /**
   * o3d-0i5y r8: where each posted record will LIVE once the caller has written its set. Read the
   * records off the persisted rows instead and a warehouse move reads as "10 units nothing has
   * reclassified" at the destination scope, because the record is still filed under the scope the
   * rewrite is about to drop — which hands A2 an order to post a second time.
   */
  records?: AccountedRecordPlan,
): Promise<{ unaccounted: boolean; accountedQty: Prisma.Decimal }> {
  const nextByKey = new Map<string, Prisma.Decimal>()
  for (const row of nextAllocations) {
    const key = allocationScopeKey(row)
    nextByKey.set(key, (nextByKey.get(key) ?? new Prisma.Decimal(0)).add(toDecimal(row.qty)))
  }
  if (nextByKey.size === 0) return { unaccounted: false, accountedQty: new Prisma.Decimal(0) }

  const [rowsWithIds, relievedByAllocationId] = await Promise.all([
    tx.orderAllocation.findMany({ where: { orderId }, select: { id: true, lineId: true, productId: true, warehouseId: true } }),
    loadRefundRelievedEntriesByAllocation(tx, orderId),
  ])
  const relievedByKey = new Map<string, Prisma.Decimal>()
  for (const row of rowsWithIds) {
    const relieved = relievedByAllocationId.get(row.id)
    if (relieved) relievedByKey.set(allocationScopeKey(row), sumCostLayerSnapshotQty(relieved))
  }

  const [persisted, shippedLines] = await Promise.all([
    records
      ? Promise.resolve([])
      : tx.orderAllocation.findMany({
        where: { orderId },
        select: { lineId: true, productId: true, warehouseId: true, costLayerSnapshot: true },
      }),
    tx.shipmentLine.findMany({
      where: { shipment: { orderId, status: 'SHIPPED' } },
      select: { lineId: true, productId: true, qty: true, shipment: { select: { warehouseId: true } } },
    }),
  ])

  const pinnedByKey = new Map<string, CostLayerSnapshotEntry[]>()
  for (const [key, record] of records ?? []) pinnedByKey.set(key, record.entries)
  for (const row of persisted) {
    const key = allocationScopeKey(row)
    pinnedByKey.set(key, [
      ...(pinnedByKey.get(key) ?? []),
      ...parseCostLayerSnapshot(row.costLayerSnapshot),
    ])
  }
  const shippedByKey = new Map<string, Prisma.Decimal>()
  for (const line of shippedLines) {
    const key = allocationScopeKey({
      lineId: line.lineId,
      productId: line.productId,
      warehouseId: line.shipment.warehouseId,
    })
    shippedByKey.set(key, (shippedByKey.get(key) ?? new Prisma.Decimal(0)).add(toDecimal(line.qty)))
  }

  // o3d-0i5y r12 (rebase onto o3d-o97): the TOTAL accounted quantity is returned as well as the
  // verdict, because the caller now has a second question to answer — see the corroboration gate in
  // `resetAllocationAccountingIfStaged`. It is accumulated over every declared scope, so the loop
  // can no longer return early.
  let unaccounted = false
  let accountedQty = new Prisma.Decimal(0)
  for (const [key, nextQty] of nextByKey) {
    // o3d-0i5y r6: ONE accounted-quantity rule, shared with A2 itself. Asking it here with the row's
    // own entries — rather than re-deriving it from a bare quantity — is what keeps a residual pinned
    // beside a pre-A2 shipment out of this test: A2 records those shipped units on the row, so they
    // and the pin ADD UP instead of being maxed, and a rebuild that changes nothing no longer reads
    // as "there is something new to account" and hands the order back to A2 to post a second time.
    const { accounted } = accountedAllocationQty({
      snapshot: pinnedByKey.get(key) ?? [],
      shippedQty: shippedByKey.get(key) ?? 0,
    })
    accountedQty = accountedQty.add(accounted)
    // A row's quantity has lost the units refunds relieved; its record still holds them.
    const held = nextQty.add(cappedRelievedQty(pinnedByKey.get(key) ?? [], relievedByKey.get(key)))
    if (held.gt(accounted.add(ALLOCATION_EPSILON_DECIMAL))) unaccounted = true
  }
  return { unaccounted, accountedQty }
}

/**
 * If the daily batch A2 has already staged this order's allocations for
 * accounting (inventoryAllocatedDate is set), any subsequent allocation
 * edit would orphan the FIFO snapshots that Group B and refund reversals
 * depend on. Reset the accounting flags so A2 re-runs for this order on
 * the next daily batch, re-snapshotting the updated allocations.
 *
 * Invariant: allocation accounting is staged at the order level. A staged
 * order must treat every allocation snapshot as a single replaceable set; the
 * schema does not support mixed staged/unstaged snapshots for one order.
 *
 * Safe to call unconditionally; no-ops when inventoryAllocatedDate is null.
 *
 * WITHOUT `nextAllocations` IT CLEARS EVERY ROW'S PINS where the debit stands: the caller must have READ
 * them first, and must be about to delete the rows. A caller that keeps any row (a one-row edit, a
 * release of some units) must not call it that way: it reads the record under lock, changes the rows,
 * re-files them and then declares what is left ({@link handBackEditedAllocationsToA2}).
 * Must run inside the same transaction as the allocation mutation.
 *
 * ---------------------------------------------------------------------------
 * o3d-0i5y r4 — A JOURNALED PARTIAL SHIPMENT NO LONGER REFUSES THE RESIDUAL REBUILD.
 *
 * This guard used to refuse EVERY allocation change once any shipment on the order carried a
 * `shipmentJournalDate`. That took the r1–r3 remedy away from the exact orders r3 existed to
 * rescue: an order held short at PICKING/PACKING whose despatched part has since been posted by
 * Group B. The advice — re-allocate, create the residual shipments, dispatch them — begins with a
 * re-allocation, `allocateSalesOrder` rewrites the rows whenever the computed set differs, and
 * that rewrite came through here. So the order was stranded again, and a refusal with no remedy
 * the operator can perform is the defect r1 set out to avoid.
 *
 * The refusal is replaced by the invariant it was a proxy for: **no row a journal posted against
 * may be dropped or reduced below the posted quantity** ({@link journaledAllocationFloors}). A
 * caller that can show its proposed set honours those floors is allowed through — and by the
 * o3d-4kfh whole-claim contract the residual rebuild always can, because `persistedAllocations`
 * re-adds every committed shipment line, journaled ones included.
 *
 * The permit is CALLER-DECLARED, in the same sense as r2's completion authority: `nextAllocations`
 * is the caller stating what it is about to write, and this function checks it against the
 * database's own record of what was posted. A caller that declares nothing — the cancellation and
 * teardown releases, and the one-row editor through `assertOneRowAllocationEditAllowed` — is refused the JOURNAL-SAFE PATH
 * exactly as before, because none of them can show what the order will be left holding. It is no
 * longer refused the record: since r9 the blanket reset clears the stamp alone and leaves every
 * row's posted evidence where it stands.
 *
 * A permitted change also SKIPS THE UN-STAGE. That is not laziness, it is the only correct answer
 * here: A2 derives a shipped order's allocated value from its SHIPMENT snapshots and writes an
 * EMPTY `costLayerSnapshot` to every allocation row (see Group A2 in `xero/daily-sync.ts`), so
 * clearing the stamp on a journaled order would re-post the same inventory reclassification while
 * re-snapshotting nothing. Keeping the stamp keeps the posted evidence — and the row's snapshot —
 * exactly where Group B and the refund reversal expect to find it.
 * ---------------------------------------------------------------------------
 */
export async function resetAllocationAccountingIfStaged(
  tx: Prisma.TransactionClient,
  orderId: string,
  options: {
    /**
     * The complete set of allocation rows the caller is about to leave on this order, already
     * canonicalised to the persisted scale. Supplying it is what unlocks the journal-safe path;
     * omitting it keeps the old blanket refusal.
     */
    nextAllocations?: ReadonlyArray<{ lineId: string; productId: string; warehouseId: string; qty: Prisma.Decimal }>
    /**
     * o3d-0i5y r8: where the caller is about to leave each POSTED RECORD, from
     * {@link planAccountedRecordCarryOver}. Only meaningful alongside `nextAllocations`, and only
     * needed when the set moves a scope — without it a moved record is looked for under the scope
     * being dropped and the destination reads as never reclassified.
     */
    accountedRecords?: AccountedRecordPlan
    /**
     * The caller is about to reverse the debit of units this rewrite drops, and asks again afterwards
     * ({@link handBackEditedAllocationsToA2}): only the posted-shipment guard runs now. Deciding now would read the dropped
     * units' debit as still open and keep the stamp, so the units taking their place would never be reclassified.
     */
    decideAfterReversal?: boolean
  } = {},
): Promise<void> {
  const so = await tx.salesOrder.findUnique({
    where: { id: orderId },
    select: {
      inventoryAllocatedDate: true,
      // o3d-o97 r4: read WITH the stamp, because whether the stamp may be cleared depends on
      // whether the debit it stands for is still in a ledger.
      allocationBatchAmount: true,
      allocationBatchSyncLogId: true,
      allocationReversalAmount: true,
    },
  })
  if (!so?.inventoryAllocatedDate) return

  /**
   * HAND THE ORDER BACK TO GROUP A2 — AND KEEP EVERY RECORD OF WHAT A2 ALREADY POSTED
   * (o3d-0i5y r5, corrected on the rebase onto o3d-o97 / PR #635).
   *
   * This runs on the DECLARED path only, and it means one thing: the caller's set leaves quantity
   * nothing has reclassified, so A2 must look at this order again and post the INCREMENT. The stamp
   * is the claim about work still to be done, so the stamp is what is cleared.
   *
   * `allocationBatchAmount` is NOT. It is the record of what A2 has ALREADY debited to Allocated
   * Inventory for this order, and o3d-o97 made it the basis of the refund's open-balance
   * arithmetic, of `recreateMissingDailyBatchLogs` and of the hard-delete guard. Nulling it here
   * used to be harmless because the stamp only ever came off an order A2 was about to re-value in
   * full; it is not harmless now, because A2 comes back and posts the increment ALONE:
   *
   *   A2 debits £50 for 10 units and records £50. A residual rebuild adds 4 units, this clears the
   *   stamp, and A2 returns and posts £20 for the 4. Allocated Inventory holds £70. Under the
   *   nulled record the order says £20, so the eventual full refund reverses £20 and £50 STANDS FOR
   *   EVER with nothing anywhere pointing at it — the same "the debit is stranded AND the evidence
   *   died in the same committed transaction" failure o3d-o97 r4 refused at the other un-stage.
   *
   * So the record and its journal attribution survive, and Group A2's own write ADDS this pass's
   * pounds to them rather than replacing them (see the A2 order update in `xero/daily-sync.ts`).
   */
  const unstage = () => tx.salesOrder.update({
    where: { id: orderId },
    data: {
      // o3d-0qoo: stamp and batch ref move together, as everywhere else that un-stages.
      inventoryAllocatedDate: null,
      inventoryAllocatedBatchRef: null,
    },
  })

  const journaledShipment = await tx.shipment.findFirst({
    where: { orderId, shipmentJournalDate: { not: null } },
    select: { id: true },
  })
  if (journaledShipment) {
    await assertJournalSafeAllocationChange(tx, orderId, options.nextAllocations)
  }
  if (options.decideAfterReversal) return

  // o3d-0i5y r8 — ONE RULE FOR EVERY DECLARED SET, JOURNALED OR NOT.
  //
  // r4 gave the journaled order this treatment (keep the record, un-stage only for what is new) and
  // left the unjournaled one on the blanket reset below, on the reading that an unposted order has
  // no evidence worth keeping. It does: `inventoryAllocatedDate` is set precisely because GROUP A2
  // has already posted DR Allocated / CR Inventory for these rows, and Group B's journal is a later,
  // independent event. So the blanket reset was throwing away A2's posted evidence on every
  // ordinary allocation change — the extra unit arriving, the warehouse moving — and the next A2
  // pass, finding empty records, posted the whole order a second time. Nothing reverses the first.
  //
  // The record therefore stays wherever the caller's own plan puts it, and the stamp is cleared
  // exactly when the declared set leaves quantity nothing has reclassified.
  if (options.nextAllocations) {
    const declared = await declaresUnaccountedAllocationQty(
      tx,
      orderId,
      options.nextAllocations,
      options.accountedRecords,
    )
    if (!declared.unaccounted) return

    // o3d-0i5y r12 — AND THE RECORD HAS TO CORROBORATE THE STAMP BEFORE THE STAMP COMES OFF
    // (rebase onto o3d-o97 / PR #635).
    //
    // r5 cleared the stamp on the strength of "the declared set holds quantity nothing has
    // accounted", full stop. That is safe exactly while the ROWS say what A2 already accounted,
    // because A2's next pass reads those records and posts the difference. It is NOT safe when they
    // say nothing at all: the stamp then asserts that A2 ran, the records assert that it accounted
    // NOTHING, and the two cannot both be true. Hand that order back and A2 re-values EVERY unit —
    // the second whole-order debit o3d-o97 r4 built its gate against, arrived at from the other
    // side.
    //
    // Two questions, in the order that costs least:
    //
    //   1. IS A DEBIT STANDING AT ALL? Only o3d-o97's positive evidence answers no — no stamp
    //      (unreachable here) or a recorded debit of exactly £0.00. Then there is nothing to
    //      re-post and nothing to preserve, so the stamp, the amount and the attribution all go,
    //      exactly as the blanket path below clears them.
    //   2. DOES THE RECORD ACCOUNT FOR ANYTHING? With a debit standing, the stamp may come off only
    //      where the rows can show what was already accounted. Any accounted quantity at all is
    //      enough, because A2 posts the DIFFERENCE from those same records; zero is the legacy
    //      shape (a row staged before the pins were recorded, or one whose pins the blanket path
    //      cleared) and it is refused and reported rather than guessed at.
    //
    // Refusing costs the increment a pass, not a posting: the order is reported, and an operator or
    // a later pass with records can release it. Guessing costs a duplicate debit nothing reverses.
    const stagedDebit = await resolveStagedAllocationDebit(tx, so)
    if (!stagedDebit.standing) {
      await tx.salesOrder.update({
        where: { id: orderId },
        data: {
          inventoryAllocatedDate: null,
          inventoryAllocatedBatchRef: null,
          ...buildAllocationDebitUnstageUpdate(),
        },
      })
      return
    }
    if (declared.accountedQty.lte(0)) {
      // Nothing is pinned either when every unit A2 debited has since been taken off the order and relieved (the last row
      // deleted or released, the order deallocated, the line refunded). Then nothing stands, so what is allocated now is new:
      // hand it back.
      if (await onlyRoundingStandsOfDebit(tx, orderId, so)) {
        await unstage()
        return
      }
      await tx.activityLog.create({
        data: withScannerActivity({
          entityType: 'SALES_ORDER',
          entityId: orderId,
          action: 'allocation_accounting_stage_retained',
          tag: 'accounting',
          level: 'WARNING',
          description:
            `Allocations changed on an order whose Group A2 posting still stands, so the A2 stamp and its `
            + `recorded debit were KEPT rather than cleared: ${stagedDebit.reason}. The declared set holds `
            + `quantity nothing has accounted, but NO allocation row records what A2 already accounted, so `
            + `handing this order back would cause every unit on it to be re-valued and re-posted rather than the new ones. `
            + `The newly allocated quantity is NOT reclassified — reclassify it by hand, or re-run the `
            + `change once the rows carry their posted records.`,
        }),
      })
      return
    }
    await unstage()
    return
  }

  // o3d-o97 r4 — THE UN-STAGE IS NO LONGER A DELETION OF EVIDENCE.
  //
  // r3 nulled the stamp, the recorded amount and the journal attribution here unconditionally, and
  // flagged this site itself. Two harms, and the second only follows from the first: the ONLY
  // record of what A2 debited for this order goes (the refund's open-balance arithmetic, the
  // batch-log recreate sweep and the hard-delete guard all read it), and with the stamp gone Group
  // A2 — which selects on `inventoryAllocatedDate: null` — re-values the order at its new pins and
  // raises a SECOND debit. Only the second one has a record, so a later refund's residue can only
  // ever relieve that one and the first is stranded for ever, invisibly.
  //
  // Refusing was not an option: this function is on the allocation-edit, release AND ORDER
  // CANCELLATION paths, and blocking those would be a far larger harm than the one being fixed.
  // Keeping the record costs nothing instead — A2 will not re-post an order it can still see a
  // stamp on, so no second debit is raised, and the amount stays where every reader already looks
  // for it. What is cleared either way is the per-allocation pins, which the caller is replacing.
  //
  // NOT a reversal. Where the order is then cancelled outright the debit still stands unrelieved;
  // that needs a reversal journal of its own, and keeping the record is what leaves that repair
  // possible instead of impossible.
  //
  // o3d-0i5y r9, SUPERSEDED BY THE ABOVE (rebase onto o3d-o97 / PR #635). r9 argued the opposite
  // split for this same site: clear the STAMP alone and KEEP every row's `costLayerSnapshot`, on
  // the reading that the stamp is a claim about work still TO BE DONE while the record states what
  // already HAPPENED — so an undeclared caller may clear the first and must not touch the second,
  // because A2 reading an empty row posts the WHOLE order a second time.
  //
  // The premise was right and the conclusion no longer follows, because the merged rule removes the
  // re-post r9 was defending against: where the debit STANDS the stamp is kept, and Group A2 selects
  // only on `inventoryAllocatedDate: null`, so it never looks at this order again and cannot re-post
  // anything — with or without the row records. The only branch that DOES clear the record is the
  // one `resolveStagedAllocationDebit` proves is not standing, and that is either "A2 never staged
  // this order" (unreachable here — the early return above requires a stamp) or "A2 recorded a debit
  // of exactly £0.00". Clearing an empty record is not a deletion of evidence.
  //
  // Kept from r9 is the half the merged rule does not cover: the row is not the only place the
  // record can die. Where the row itself is DESTROYED — the deallocation teardown, the manual
  // editor, the rebalancer — the units are orphaned and their debit is stranded, so those paths
  // (only the teardown and the cancellation come through this branch; the other two re-file)
  // raise `reverseOrphanedAllocationPosting` rather than relying on a record that no longer exists.
  const stagedDebit = await resolveStagedAllocationDebit(tx, so)
  if (stagedDebit.standing) {
    await tx.activityLog.create({
      data: withScannerActivity({
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'allocation_accounting_stage_retained',
        tag: 'accounting',
        level: 'WARNING',
        description:
          `Allocations changed on an order whose Group A2 posting still stands, so the A2 stamp and its `
          + `recorded debit were KEPT rather than cleared: ${stagedDebit.reason}. Group A2 will not re-post `
          + `this order, and the recorded debit remains available for a refund to reverse. The allocation `
          + `pins behind it have been cleared and will not be re-valued.`,
      }),
    })
  } else {
    await tx.salesOrder.update({
      where: { id: orderId },
      data: {
        // o3d-0qoo: the A2 batch ref goes with its stamp in the same update — see the note at the
        // REFUNDED un-stage in refund-service.ts for why a ref without a stamp is worse than neither.
        inventoryAllocatedDate: null,
        inventoryAllocatedBatchRef: null,
        // o3d-o97 r3: the journal attribution and the pass history go with the amount they describe.
        // Leaving any of them behind on an order that is no longer staged would leave them describing
        // a posting the next A2 run has not made yet.
        ...buildAllocationDebitUnstageUpdate(),
      },
    })
  }
  await tx.orderAllocation.updateMany({
    where: { orderId },
    // o3d-o97 r3: and the per-row posted basis with the row's pinned layers. Cleared on BOTH paths:
    // the pins are being replaced either way, and a per-row basis left pointing at layers the row no
    // longer holds is the revaluation defect in miniature. The ORDER-level record is the one that
    // has to survive, and above it does.
    data: { costLayerSnapshot: Prisma.DbNull, allocationBatchAmount: null },
  })
}

/**
 * Does nothing but rounding of A2's recorded debit stand any more, whatever relieved it: reversals, refunds (a line
 * refunded before shipping while another line takes its stock) or shipments? A relief that cannot be read does not
 * matter: it could only make the open balance smaller than the recorded figures already do.
 */
async function onlyRoundingStandsOfDebit(
  tx: Prisma.TransactionClient,
  orderId: string,
  so: { allocationBatchAmount: Prisma.Decimal | number | null; allocationReversalAmount?: Prisma.Decimal | number | null },
): Promise<boolean> {
  if (so.allocationBatchAmount == null) return false
  const relief = await recordedAllocatedRelief(tx, orderId)
  const open = allocationOpenBalanceFromSources({
    recordedDebit: Number(so.allocationBatchAmount),
    groupBRelief: relief.groupB,
    refundRelief: relief.refunds,
    reversalRelief: so.allocationReversalAmount ?? 0,
  })
  return open <= 0 || toDecimal(open).lte(await allocatedRoundingAllowance(tx, orderId))
}

/**
 * The manual allocation editor and "add allocation" change one row at a time, so neither can declare the order's whole set
 * before writing. Both stay refused once a shipment of a stamped order has been journaled.
 */
export async function assertOneRowAllocationEditAllowed(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
  const so = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { inventoryAllocatedDate: true } })
  if (!so?.inventoryAllocatedDate) return
  const journaled = await tx.shipment.findFirst({ where: { orderId, shipmentJournalDate: { not: null } }, select: { id: true } })
  if (journaled) await assertJournalSafeAllocationChange(tx, orderId, undefined)
}

/**
 * AFTER a one-row edit has written its rows and re-filed their records: hand the order back to Group A2 only if the rows
 * now hold quantity nothing has reclassified. Units kept stay pinned and are not debited again. The rows are the declared
 * set, read back as persisted, and the rule is the re-allocation's own ({@link resetAllocationAccountingIfStaged}).
 */
export async function handBackEditedAllocationsToA2(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
  const rows = await tx.orderAllocation.findMany({
    where: { orderId },
    select: { lineId: true, productId: true, warehouseId: true, qty: true },
  })
  await resetAllocationAccountingIfStaged(tx, orderId, {
    nextAllocations: rows.map((row) => ({ ...row, qty: toDecimal(row.qty) })),
  })
}

export type ReleasedOrderAllocation = {
  lineId: string
  productId: string
  warehouseId: string
  qty: number
}

/**
 * TEARDOWN release: give the reserved quantities back and DESTROY every allocation row, inside a
 * caller-supplied transaction. Extracted from deallocateOrder (o3d-5r8) so deleteSalesOrder
 * can run the guard checks, the release and the delete under ONE order-row lock — checking
 * deletability in one transaction and deleting in another reopens exactly the window a
 * posting worker needs to claim the order out from under the deleter.
 *
 * o3d-4kfh — THIS FUNCTION IS FOR PATHS WHERE THE ORDER ITSELF IS GOING AWAY (hard delete, and the
 * cancellation shape that deletes the shipments alongside it). It deletes the rows unconditionally,
 * so it destroys two things a surviving order still needs:
 *
 *   - the row a committed (PICKING/PACKED) shipment was picked from. The reservation goes back but
 *     the shipment stays dispatchable, and dispatch checks only the shared per-(product, warehouse)
 *     `reservedQty` — so it either fails or spends another order's reservation.
 *   - the allocation IDENTITY and its `costLayerSnapshot`, which the Group B shipment journal and
 *     the refund cost reversal resolve through `orderAllocationId`.
 *
 * User-initiated deallocation on a LIVE order must therefore go through
 * {@link releaseOrderAllocationsForDeallocationInTx}, which refuses instead.
 *
 * o3d-0i5y r10 — AND IT DESTROYS A THIRD THING, WHICH IS WHY THE REVERSAL AT THE END EXISTS: the
 * `costLayerSnapshot` on each row is Group A2's record that it has DEBITED Allocated Inventory for
 * those units, and the amount it debited. Deleting the rows leaves that debit standing with
 * nothing that will ever relieve it and nothing left that can say what it was. On the live-order
 * (deallocation) path the debit is therefore REVERSED here; on the hard-delete path — where a
 * journal about the order could not resolve to one — the delete is refused instead.
 *
 * The caller MUST already hold the order's row lock (lockSalesOrder).
 *
 * Throws (via resetAllocationAccountingIfStaged) when a shipment on this order has already
 * been journaled — those allocations back a posted cost entry and must not be released.
 */
export type ReleaseOrderAllocationsResult = {
  allocations: ReleasedOrderAllocation[]
  clampedReservationCount: number
  deletedPendingShipmentCount: number
  /** o3d-4kfh r4: identity + tracking metadata of every retired draft, for the caller's log. */
  retiredPendingShipments: RetiredPendingShipment[]
}

export async function releaseOrderAllocationsInTx(
  tx: Prisma.TransactionClient,
  orderId: string,
  /**
   * o3d-4kfh r5: who/what to attribute the draft retirement to. The audit row is written inside
   * this transaction now (see `reconcilePendingShipments`), so the cause must arrive with the call
   * rather than being narrated by the caller after the commit.
   */
  audit: {
    cause?: string
    userId?: string | null
    /**
     * o3d-0i5y r10: the caller is about to DELETE the sales order in this same transaction.
     *
     * It changes exactly one thing — what may be done about a posted debit these rows carry. A
     * reversal is a journal ABOUT an order, enqueued as `referenceType: 'SalesOrder'`, so raising
     * one against an order that ceases to exist a few statements later is the o3d-hrak orphan the
     * enqueue lock exists to prevent. There is no third option that leaves the ledger right, so
     * this path REFUSES instead (see below) — and the refusal is already unreachable in the
     * ordinary case, because `findSalesOrderDeleteBlocker` will not let an order out of a live A2
     * batch be deleted at all.
     */
    orderIsBeingDeleted?: boolean
  } = {},
): Promise<ReleaseOrderAllocationsResult> {
  // READ THE RECORD BEFORE THE UN-STAGE, NOT AFTER (o3d-0i5y r12, rebase onto o3d-o97 / PR #635).
  //
  // o3d-0i5y r10: the RECORD is selected, because this function is about to delete the rows that
  // hold it — see the orphan reversal at the end. o3d-o97's blanket un-stage path clears
  // `costLayerSnapshot` on EVERY row of the order (the pins are being replaced or, here, deleted),
  // so reading after it returns an empty record for every row: the reversal below would value the
  // orphaned units at nothing and raise no journal at all, and the hard-delete refusal — which asks
  // the same question — would let a posted order through. Two statements swapped, no rule bent:
  // o3d-o97 still clears the pins, and this still reverses what they said.
  const currentAllocs = await tx.orderAllocation.findMany({
    where: { orderId },
    select: { lineId: true, productId: true, warehouseId: true, qty: true, costLayerSnapshot: true },
  })
  await resetAllocationAccountingIfStaged(tx, orderId)
  await lockStockLevels(
    tx,
    [...new Set(currentAllocs.map((alloc) => alloc.productId))],
    [...new Set(currentAllocs.map((alloc) => alloc.warehouseId))],
  )

  const allocations = currentAllocs.map((alloc) => ({
    lineId: alloc.lineId,
    productId: alloc.productId,
    warehouseId: alloc.warehouseId,
    qty: Number(alloc.qty),
  }))

  // o3d-4kfh: release the RESIDUAL, not the retained quantity. This path has no dispatched-shipment
  // guard at all, so it is routinely handed allocation rows whose units have already left: dispatch
  // decrements reservedQty and RETAINS the row. Releasing the raw row quantity therefore asked for
  // more than the order still holds, which the guarded decrement cannot satisfy.
  const releasedRows = await residualAllocationRowsForOrder(tx, orderId, currentAllocs)
  const releasedScopes = uniqueReservationScopes(releasedRows)
  const stockBefore = releasedScopes.length
    ? await tx.stockLevel.findMany({
      where: { OR: releasedScopes },
      select: { productId: true, warehouseId: true, reservedQty: true },
    })
    : []
  await applyAllocationReservationDelta(tx, releasedRows, 'release', orderId)
  const clampedReservations = await tx.stockLevel.updateMany({
    where: { reservedQty: { lt: 0 } },
    data: { reservedQty: 0 },
  })
  const stockAfter = releasedScopes.length
    ? await tx.stockLevel.findMany({
      where: { OR: releasedScopes },
      select: { productId: true, warehouseId: true, reservedQty: true },
    })
    : []
  // Bracket the release with the same fail-closed assertion cancelSalesOrderFulfillmentState uses,
  // so the actual database delta is verified rather than the requested decrement merely trusted.
  assertReservationReleaseDelta(stockBefore, stockAfter, releasedRows)
  // o3d-4kfh r3: THE DRAFTS GO WITH THE ROWS THEY WERE DRAWN FROM, in the same transaction.
  //
  // A PENDING shipment is a draft `confirmSalesOrderShipments` generated directly from these
  // allocation rows — same (line, warehouse, product), same quantities. Deleting the rows and
  // leaving the draft behind produced a shipment nothing backs, and PENDING is precisely the status
  // every guard on this branch is entitled to ignore: the deallocation refusal lets it through, the
  // committed floor in `updateAllocation` does not count it, and `allocateSalesOrder` does not
  // retain it. The ordinary UI sequence — raise a shipment, Deallocate, Re-Allocate somewhere else,
  // Start Picking — then committed a shipment with no allocation and no reservation behind it.
  // Deleting them here is what makes the teardown TOTAL; the commitment-transition check in
  // `transitionShipmentStatus` is the backstop for drafts invalidated by any other route.
  //
  // o3d-4kfh r4: through the SHARED reconciliation, and AFTER the allocation rows are gone. This
  // path used to `deleteMany({ orderId, status: 'PENDING' })` directly — correct here (there is no
  // backing left at all, so every draft is unbacked and the shared rule retires all of them) but it
  // was that blanket delete which got copied into the rebalancer, where it destroyed drafts that
  // were still fully backed. One rule, one implementation, no copy to get wrong.
  //
  // The allocation rows are deleted FIRST so the shared helper reads the true post-teardown state
  // (zero open quantity everywhere) rather than being told what to conclude.
  await tx.orderAllocation.deleteMany({ where: { orderId } })
  await markWmsScopeDirtyInTx(tx, orderId)
  // o3d-kouj: the rows are gone, so any pin on a line that holds nothing else is now dormant — a
  // recipe no reader should still be answering from. Retired here, under the same lock, in the same
  // transaction as the release that made it dormant.
  await clearDormantFulfillmentPinsInTx(tx, orderId)
  const pendingShipmentReconciliation = await reconcilePendingShipments(tx, orderId, {
    cause: audit.cause ?? 'a release of the order’s allocations',
    userId: audit.userId ?? null,
  })

  // -----------------------------------------------------------------------------------------
  // o3d-0i5y r10 (Codex round 10, finding 2) — THE ROWS GO; THE POSTED DEBIT DOES NOT JUST GO
  // WITH THEM.
  //
  // r9 flagged this itself and deferred it: "the teardown path deletes rows and the record dies
  // with them". That is not a bookkeeping detail, it is the entire evidence of a real posting
  // being destroyed by the one path that destroys the most of it. Every other route trims a
  // record; this one deletes all of them, for the whole order, unconditionally.
  //
  // What Group A2 posted for these units is DR Allocated Inventory / CR Inventory. Exactly two
  // things ever relieve that debit — Group B crediting Allocated Inventory when a shipment
  // dispatches, and a refund crediting it for units taken back — and a deallocation reaches
  // NEITHER: the units will not ship (there is nothing left to ship them from) and they were not
  // refunded. So on the live-order path the debit sits in Allocated Inventory for ever, with
  // Inventory understated by the same amount, and after `deleteMany` there is not one row left
  // that says how much it was.
  //
  // Ten units posted at £4 = £40. Deallocate: r9 left £40 of Allocated Inventory with nothing
  // that could ever relieve it and no record of the £40. r10 raises CR Allocated £40 / DR
  // Inventory £40 in this same transaction, so the account is back where it stood before A2 ran.
  //
  // ORPHANED IN FULL, and rightly: `planAccountedRecordCarryOver` moves a record between the
  // scopes of a DECLARED next set, and this teardown's next set is empty by construction. There
  // is no surviving row for any unit to carry to.
  //
  // RAISED LAST, after the delete and the pin retirement, for the reason the rebase settled: the
  // journal and the state it describes commit together. And the sibling's rule holds on both
  // halves — the amount comes from what A2 RECORDED posting (`postedUnitCostBase`), never from
  // the pin as a landed-cost correction has since revalued it, and a record that cannot say what
  // was posted for it reverses nothing and is reported.
  const orphanedRecord = currentAllocs.flatMap((alloc) => parseCostLayerSnapshot(alloc.costLayerSnapshot))
  if (audit.orderIsBeingDeleted) {
    // A reversal journal keyed to an order that is about to stop existing resolves to nothing, and
    // deleting without one strands the debit — so neither is available and the delete is refused.
    // `findSalesOrderDeleteBlocker` already refuses an order in a live A2 batch, which is why this
    // is a backstop rather than the primary guard; it is here so a retention sweep that removes
    // the batch log cannot quietly turn a posted order into a deletable one.
    const { posted } = sumPostedCostLayerSnapshot(orphanedRecord)
    if (roundQuantity(posted, 2).gt(0)) {
      throw new Error(
        `Cannot delete this order: Group A2 has already posted £${roundQuantity(posted, 2).toFixed(2)} of `
        + 'Allocated Inventory against its allocation rows, and deleting them would strand that debit with '
        + 'nothing left to say it exists. Cancel the order instead, so the reversal can be raised against an '
        + 'order that still exists.',
      )
    }
  } else {
    await reverseOrphanedAllocationPosting(tx, orderId, orphanedRecord)
  }

  return {
    allocations,
    clampedReservationCount: clampedReservations.count,
    deletedPendingShipmentCount: pendingShipmentReconciliation.retired.length,
    retiredPendingShipments: pendingShipmentReconciliation.retired,
  }
}

/**
 * o3d-kouj: DROP A PIN THAT IS NO LONGER ABOUT ANYTHING IN FLIGHT.
 *
 * The capture rule says a line pins while it holds nothing in flight and is untouchable once it
 * holds an allocation row or a committed shipment line. Read forward that is exactly right; read
 * backward it leaves a gap. When a line's last allocation row goes away — deallocation, an
 * allocation edited down to nothing, the rebalancer removing the row, an order cancelled — the line
 * becomes capturable again, and the NEXT allocation will therefore expand the CURRENT graph. But the
 * old pin is still sitting on the row until that allocation happens, and every reader goes through
 * `lineFulfillmentRequirements`, which uses a pin whenever one is present.
 *
 * So between the deallocation and the re-allocation, the coverage checks, the backorder report and
 * the fulfilment analytics answer from a recipe the next allocation has already decided not to use.
 * `allocateSalesOrder` gets this right for itself by nulling the pin for capturable lines in the set
 * it resolves against — but that is one reader making a local correction, and the disagreement is
 * between readers.
 *
 * The pin is therefore RETIRED at the moment it goes dormant, so the fallback (expand the current
 * graph) is what every reader and the next allocation both do. Nothing is lost: a dormant pin
 * certifies no allocation row, no shipment and no cost — that is precisely what made it dormant.
 *
 * DELIBERATELY RE-DERIVED, not passed in. The caller has just deleted rows; asking it which lines
 * are now empty is asking it to restate a fact the database already holds, and the two would drift.
 * Lines that still hold a committed shipment keep their pin, which is the frozen-forever half of the
 * rule — the unconditional teardown (`releaseOrderAllocationsInTx`) deletes allocation rows even for
 * those lines, so that distinction is load-bearing here rather than theoretical.
 *
 * The caller MUST already hold the order's row lock, and must call this AFTER the rows are gone.
 * Returns how many pins were retired.
 */
export async function clearDormantFulfillmentPinsInTx(
  tx: Prisma.TransactionClient,
  orderId: string,
): Promise<number> {
  const pinnedLines = await tx.salesOrderLine.findMany({
    // `not: DbNull` and not `NOT: { equals: DbNull }`: on a nullable Json column Prisma's own
    // documented form for "the SQL value is not NULL" is the filter shorthand.
    where: { orderId, fulfillmentRequirements: { not: Prisma.DbNull } },
    select: { id: true },
  })
  if (pinnedLines.length === 0) return 0

  const pinnedLineIds = pinnedLines.map((line) => line.id)
  const [linesHoldingAllocations, linesHoldingCommittedShipments] = await Promise.all([
    tx.orderAllocation.findMany({
      where: { orderId, lineId: { in: pinnedLineIds } },
      select: { lineId: true },
    }),
    tx.shipmentLine.findMany({
      where: {
        lineId: { in: pinnedLineIds },
        shipment: { orderId, status: { not: UNCOMMITTED_SHIPMENT_STATUS } },
      },
      select: { lineId: true },
    }),
  ])
  const dormant = selectCapturableLineIds({
    lineIds: pinnedLineIds,
    lineIdsHoldingAllocations: linesHoldingAllocations.map((row) => row.lineId),
    lineIdsHoldingCommittedShipments: linesHoldingCommittedShipments.map((row) => row.lineId),
  })
  if (dormant.length === 0) return 0

  const cleared = await tx.salesOrderLine.updateMany({
    where: { id: { in: dormant }, orderId },
    data: { fulfillmentRequirements: Prisma.DbNull },
  })
  return cleared.count
}

/**
 * USER deallocation: the same release, but REFUSED while the order holds any committed shipment
 * (o3d-4kfh).
 *
 * "Deallocate" is offered in the SO detail UI whenever allocations exist, and it used to run the
 * teardown release above on any order at all. On a PICKING or PACKED shipment that released the
 * live reservation while leaving the shipment dispatchable; on a SHIPPED-but-unjournaled one it
 * deleted the allocation identity and cost snapshot the Group B journal and the refund reversal
 * resolve through `orderAllocationId` — the very thing the manual-edit guard in `updateAllocation`
 * refuses to do one row at a time.
 *
 * The bounded fix is to refuse, not to invent cancellation semantics for a committed shipment.
 * A PENDING shipment is not a commitment and never blocks — but it is DELETED with the rows it was
 * drawn from (o3d-4kfh r3, see `releaseOrderAllocationsInTx`), because a draft that outlives its
 * allocation is exactly what later becomes a committed shipment with nothing behind it.
 *
 * WHAT THE OPERATOR IS LEFT WITH. `SHIPMENT_TRANSITIONS` is still forward-only (PENDING -> PICKING
 * -> PACKED -> SHIPPED) and there is still no per-shipment DELETE, so the refusal message must not
 * tell the operator to "cancel the shipment": that button does not exist. There are now three ways
 * out: DISPATCH the shipment; cancel the WHOLE order (`cancelSalesOrderFulfillmentState` deletes the
 * PENDING/PICKING/PACKED shipments in the same transaction as the release, which is exactly the
 * atomicity this path lacks); or REOPEN the shipment (`reopenShipmentForRepack`, o3d-2k5), which
 * reverts a PICKING/PACKED shipment to a PENDING draft — and a PENDING draft is not a commitment
 * and never reaches this refusal.
 *
 * The caller MUST already hold the order's row lock (lockSalesOrder).
 */
export async function releaseOrderAllocationsForDeallocationInTx(
  tx: Prisma.TransactionClient,
  orderId: string,
  audit: { cause?: string; userId?: string | null } = {},
): Promise<ReleaseOrderAllocationsResult> {
  const committedShipments = await tx.shipment.findMany({
    where: { orderId, status: { not: UNCOMMITTED_SHIPMENT_STATUS } },
    select: { id: true, status: true },
  })
  if (committedShipments.length > 0) {
    const byStatus = new Map<string, number>()
    for (const shipment of committedShipments) {
      const status = String(shipment.status)
      byStatus.set(status, (byStatus.get(status) ?? 0) + 1)
    }
    const summary = [...byStatus.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([status, count]) => `${count} ${status.toLowerCase()}`)
      .join(', ')
    throw new Error(
      `Cannot deallocate this order while it has committed shipments (${summary}). `
      + 'A picked or packed shipment is stock the warehouse is already holding against this order, and a '
      + 'shipped one is the cost evidence the accounting sub-ledger reverses through its allocation row — '
      + 'releasing either would leave the shipment dispatchable against another order\'s reservation. '
      + 'Dispatch those shipments, cancel the whole order, or — for a picked/packed one you want to '
      + 'rebuild rather than send — use "Reopen for repack" on it, which returns it to a pending draft.',
    )
  }
  return releaseOrderAllocationsInTx(tx, orderId, {
    cause: audit.cause ?? 'deallocating the order',
    userId: audit.userId ?? null,
  })
}

export async function updateSalesOrderStatusUnderLock(
  tx: Prisma.TransactionClient,
  input: {
    orderId: string
    targetStatus: SalesOrderStatus
    data?: Prisma.SalesOrderUpdateInput
    bypass?: boolean
    /**
     * Asked with the CURRENT status, under the order lock, before anything is written; a non-null answer refuses the
     * move. For callers that decided from a status they read earlier and write through the bypass (the WooCommerce
     * status sync): a transition that committed in between must not be overwritten.
     */
    guardUnderLock?: (currentStatus: string, current: { paidAt: Date | null; demotionBlocker: string | null }) => string | null
    beforeUpdate?: (context: {
      tx: Prisma.TransactionClient
      previousStatus: string
    }) => Promise<void>
  },
): Promise<{ previousStatus: string; releasedProductIds: string[] }> {
  await lockSalesOrder(tx, input.orderId)
  const lockedOrder = await tx.salesOrder.findUnique({
    where: { id: input.orderId },
    select: { status: true, paidAt: true, returnHoldAt: true, ...DEMOTION_FACTS_SELECT },
  })
  if (!lockedOrder) throw new Error('Order not found')
  // A return case holds the order: it leaves ON_HOLD only when the case lets it go (or by being cancelled).
  if (lockedOrder.returnHoldAt && lockedOrder.status === 'ON_HOLD' && input.targetStatus !== 'ON_HOLD' && input.targetStatus !== 'CANCELLED') {
    const reason = 'a return case holds this order: some of its units are not to be sent. Refund them from the case, or reject or withdraw it, first.'
    if (input.guardUnderLock) throw new PermanentStatusTransitionError(`${STATUS_GUARD_REFUSAL_PREFIX}${reason}`)
    throw new Error(`Cannot move this order: ${reason}`)
  }
  const guardRefusal = input.guardUnderLock?.(lockedOrder.status, { paidAt: lockedOrder.paidAt, demotionBlocker: demotionBlocker(demotionFactsOf(lockedOrder)) }) ?? null
  if (guardRefusal) throw new PermanentStatusTransitionError(`${STATUS_GUARD_REFUSAL_PREFIX}${guardRefusal}`)

  const transition = validateManualSalesOrderStatusTransition(lockedOrder.status, input.targetStatus, {
    bypass: input.bypass,
  })
  if (!transition.success) throw new Error(transition.error)

  await input.beforeUpdate?.({ tx, previousStatus: lockedOrder.status })
  await tx.salesOrder.update({
    where: { id: input.orderId },
    data: { ...(input.data ?? {}), status: input.targetStatus },
  })
  // A cancelled order brought back (or one cancelled by this move): units can ship again, or no longer can.
  if ((lockedOrder.status === 'CANCELLED') !== (input.targetStatus === 'CANCELLED')) {
    await restageReturnCasesOfOrder(tx, input.orderId, { code: input.targetStatus === 'CANCELLED' ? 'order_cancelled' : 'order_reopened', now: new Date() })
  }

  // o3d-hqvrp.79: closing an order as SHIPPED / COMPLETED / DELIVERED ends its demand, but nothing
  // gave back the unshipped part of its allocation: the sweep and the backorder allocator skip such
  // orders, deallocate and cancel refuse them, so the excess stayed reserved for ever (and the stock
  // invariant counts it as legitimate). Trim every allocation row down to what committed shipments
  // cover. The trim does NOT reverse the daily batch amounts of the trimmed units, so a caller closing a
  // partly shipped order must first refuse one that still owes units. Best effort inside a savepoint: a reservation that cannot be released (drift) must not
  // block the status change a storefront or operator is reporting, so it is left as it was today.
  let releasedProductIds: string[] = []
  let releaseFailure: unknown = null
  if (POST_DISPATCH_ORDER_STATUSES.has(input.targetStatus) && !POST_DISPATCH_ORDER_STATUSES.has(lockedOrder.status)) {
    try {
      const trimmed = await withSavepoint(tx, () => trimUnshippedAllocationsForRefundTx(tx, {
        orderId: input.orderId,
        noDemand: true,
        userId: null,
        cause: `the order being closed as ${input.targetStatus}`,
      }))
      releasedProductIds = trimmed.syncProductIds
    } catch (error) {
      releaseFailure = error
      console.warn(`[allocation-service] could not release the unshipped allocation of order ${input.orderId} on closing it as ${input.targetStatus}`, releaseFailure)
    }
  }
  return { previousStatus: lockedOrder.status, releasedProductIds }
}

const POST_DISPATCH_ORDER_STATUSES: ReadonlySet<string> = new Set(['SHIPPED', 'COMPLETED', 'DELIVERED'])

export type UnshippedTrimPlan = {
  rows: Array<{ id: string; lineId: string; productId: string; warehouseId: string; qty: Prisma.Decimal }>
  committed: Array<{ lineId: string; productId: string; warehouseId: string }>
  steps: TrimStep[]
  demandRemains: boolean
}

/**
 * Reads the order's rows and plans the shipment-safe trim (`planUnshippedTrim`) WITHOUT writing anything. The ONE place the trim is planned: the refund
 * trim, the close-as-shipped release, the no-refund close and the completed-order leftovers preview/release all take their steps from here, so what a
 * preview lists is exactly what the write will do. Run inside the order-locked transaction (or a read-only one for a preview).
 */
export async function planUnshippedTrimForOrder(
  tx: Prisma.TransactionClient,
  orderId: string,
  noDemand: boolean,
  perRowFloor = false,
): Promise<UnshippedTrimPlan> {
  const rawRows = await tx.orderAllocation.findMany({
    where: { orderId },
    orderBy: { id: 'asc' },
    select: { id: true, lineId: true, productId: true, warehouseId: true, qty: true },
  })
  const rows = rawRows.map((row) => ({ ...row, qty: toDecimal(row.qty) }))
  if (rows.length === 0) return { rows, committed: [], steps: [], demandRemains: true /* no rows: nothing proves the order fully shipped */ }

  if (perRowFloor) {
    // The per-row release needs no recipe, refund or demand reading: only the rows and what shipments commit from each.
    const committedRows = await tx.shipmentLine.findMany({
      where: { shipment: { orderId, status: { not: UNCOMMITTED_SHIPMENT_STATUS } } },
      select: { lineId: true, productId: true, qty: true, shipment: { select: { warehouseId: true } } },
    })
    const committedPerRow = committedRows.map((line) => ({ lineId: line.lineId, productId: line.productId, warehouseId: line.shipment.warehouseId, qty: line.qty }))
    return { rows, committed: committedPerRow, steps: planUnshippedTrim({ lines: [], rows, committed: committedPerRow, refundedByLine: new Map(), noDemand: true, perRowFloor: true }), demandRemains: true }
  }
  const lines = await tx.salesOrderLine.findMany({
    where: { orderId },
    select: { id: true, productId: true, qty: true, fulfillmentRequirements: true },
  })
  const graph = await loadFulfillmentProductGraph(tx, lines.map((line) => line.productId).filter((id): id is string => !!id))
  const trimLines = lines.filter((line) => line.productId).map((line) => ({
    id: line.id,
    qty: line.qty,
    requirements: lineFulfillmentRequirements(
      { id: line.id, productId: line.productId, fulfillmentRequirements: line.fulfillmentRequirements },
      graph,
    ),
  }))
  const refundLines = await loadNettedRefundLines(tx, { refund: { orderId } })
  const refundedByLine = new Map<string, Prisma.Decimal>()
  for (const refundLine of refundLines) {
    if (!refundLine.salesOrderLineId) continue
    refundedByLine.set(refundLine.salesOrderLineId, (refundedByLine.get(refundLine.salesOrderLineId) ?? new Prisma.Decimal(0)).add(toDecimal(refundLine.qty)))
  }
  const committedRaw = await tx.shipmentLine.findMany({
    where: { shipment: { orderId, status: { not: UNCOMMITTED_SHIPMENT_STATUS } } },
    select: { lineId: true, productId: true, qty: true, shipment: { select: { warehouseId: true } } },
  })
  const committed = committedRaw.map((line) => ({ lineId: line.lineId, productId: line.productId, warehouseId: line.shipment.warehouseId, qty: line.qty }))

  const steps = planUnshippedTrim({ lines: trimLines, rows, committed, refundedByLine, noDemand })
  const demandRemains = unshippedDemandRemains({ lines: trimLines, committed, refundedByLine })
  return { rows, committed, steps, demandRemains }
}

/**
 * Give back the UNSHIPPED reservation of the units a refund removed from an order that already has a shipment.
 *
 * Runs inside the allocation transaction, under the order lock and after the status re-read. The arithmetic is
 * `planUnshippedTrim` (read its note first): rows shrink toward `lineQty - refunded`, never below what committed
 * shipments cover, and the stock level's reserved quantity falls by exactly the trimmed amount through the same guarded
 * release every other path uses (a reserved quantity too low to release refuses and rolls the whole thing back, so the
 * outbox retries and dead-letters visibly rather than robbing another order). Pending drafts the shrunken rows no longer
 * back are retired by the shared rule. Shipments, shipped rows' cost snapshots and the order's posted allocation amount
 * are not touched.
 */
export async function trimUnshippedAllocationsForRefundTx(
  tx: Prisma.TransactionClient,
  params: {
    orderId: string
    noDemand: boolean
    userId: string | null
    cause?: string
    /**
     * The completed-order leftovers release: the trim also settles the ACCOUNTING record of the units it frees, through the same rules a manual
     * allocation reduction uses (the declared-set journal guard, the posted record carried onto the surviving rows, and the Allocated Inventory reversal
     * of the units that left the order). Off for a refund, whose own cost reversal has already consumed those units from the record.
     */
    reverseAccounting?: boolean
    /**
     * A PARTIAL refund's release: re-file the posted records onto the rows that survive the trim and reverse what no
     * row and no refund accounts for, WITHOUT the accounting reset or the integrity check `reverseAccounting` adds.
     */
    refileRecords?: boolean
    /** Default true. The release action passes false: the warehouse order is proven finished, so what it frees was never part of what was sent. */
    markWmsDirty?: boolean
    /**
     * The completed-order release only: the order is COMPLETED or DELIVERED (the trim reads the status itself and refuses otherwise, it does not trust
     * the caller), so nothing will ever be built from these rows again. When the product's component graph changed after they were written, the post-trim
     * integrity check is skipped for THOSE LINES ONLY ("re-allocate", which an operator cannot do on a completed order). Every other check (shipped rows kept,
     * reservations, accounting records) is unchanged, and the lines whose rows match the current graph are still checked.
     */
    completedOrder?: boolean
    /** The completed-order release: plan each row to its own committed floor (see planUnshippedTrim `perRowFloor`). Refund and close callers leave it off. */
    perRowFloor?: boolean
  },
): Promise<{ trimmed: number; syncProductIds: string[]; retiredPendingShipments: RetiredPendingShipment[]; steps: Array<{ lineId: string; productId: string; warehouseId: string; qty: Prisma.Decimal }>; demandRemains: boolean; relaxedIntegrity: { lineIds: string[]; reason: string } | null }> {
  if (params.completedOrder === true) {
    // The stale-graph relaxation below is only safe on an order that can never be re-allocated: check that here, not in the caller.
    const order = await tx.salesOrder.findUnique({ where: { id: params.orderId }, select: { status: true } })
    if (!order || (order.status !== 'COMPLETED' && order.status !== 'DELIVERED')) {
      throw new Error('The completed-order trim runs only on a COMPLETED or DELIVERED order.')
    }
  }
  let relaxedIntegrity: { lineIds: string[]; reason: string } | null = null
  const { rows, committed, steps, demandRemains } = await planUnshippedTrimForOrder(tx, params.orderId, params.noDemand, params.perRowFloor === true)
  if (rows.length === 0) return { trimmed: 0, syncProductIds: [], retiredPendingShipments: [], steps: [], demandRemains, relaxedIntegrity: null }
  if (steps.length === 0) return { trimmed: 0, syncProductIds: [], retiredPendingShipments: [], steps: [], demandRemains, relaxedIntegrity: null }

  const stepKey = (row: { lineId: string; productId: string; warehouseId: string }) => `${row.lineId}|${row.productId}|${row.warehouseId}`
  const stepQtyByRow = new Map(steps.map((step) => [stepKey(step), toDecimal(step.qty)]))
  const scopes = [...new Map(steps.map((step) => [`${step.lineId}|${step.productId}`, { lineId: step.lineId, productId: step.productId }])).values()]
  if (params.reverseAccounting) {
    // The complete set this trim leaves on the order, declared to the accounting guard before anything is written (the journal-safe path).
    const nextAllocations = rows
      .map((row) => ({ lineId: row.lineId, productId: row.productId, warehouseId: row.warehouseId, qty: canonicalAllocationQty(row.qty.sub(stepQtyByRow.get(stepKey(row)) ?? 0)) }))
      .filter((row) => row.qty.gt(0))
    await resetAllocationAccountingIfStaged(tx, params.orderId, { nextAllocations })
  }
  await lockStockLevels(tx, [...new Set(steps.map((step) => step.productId))], [...new Set(steps.map((step) => step.warehouseId))])
  // The posted records, read under the row lock this transaction holds until commit and before the first row write (see lockAccountedRecordsForScope).
  const lockedScopeRecords = new Map<string, Awaited<ReturnType<typeof lockAccountedRecordsForScope>>>()
  // With nothing left to ship, the debit is left to the refund's own closing reversal unless the caller reverses it here.
  const refileRecords = params.reverseAccounting === true || (params.refileRecords === true && !params.noDemand)
  if (refileRecords) {
    for (const scope of scopes) lockedScopeRecords.set(`${scope.lineId}|${scope.productId}`, await lockAccountedRecordsForScope(tx, params.orderId, scope.lineId, scope.productId))
  }
  for (const step of steps) {
    const row = rows.find((candidate) => candidate.lineId === step.lineId && candidate.productId === step.productId && candidate.warehouseId === step.warehouseId)
    if (!row) continue
    const remaining = toDecimal(row.qty).sub(step.qty)
    const stillCommitted = committed.some((line) => line.lineId === row.lineId && line.productId === row.productId && line.warehouseId === row.warehouseId)
    if (remaining.lte(ALLOCATION_EPSILON_DECIMAL) && !stillCommitted) {
      await tx.orderAllocation.delete({ where: { id: row.id } })
    } else {
      await tx.orderAllocation.update({ where: { id: row.id }, data: { qty: remaining.toFixed(4) } })
    }
    await applyAllocationReservationDelta(tx, [{ productId: step.productId, warehouseId: step.warehouseId, qty: step.qty }], 'release', params.orderId)
  }
  if (params.markWmsDirty !== false) await markWmsScopeDirtyInTx(tx, params.orderId)
  const reconciliation = await reconcilePendingShipments(tx, params.orderId, {
    cause: params.cause ?? 'a refund releasing the unshipped reservation of its units',
    userId: params.userId,
  })
  if (params.reverseAccounting) await clearDormantFulfillmentPinsInTx(tx, params.orderId)
  if (refileRecords) {
    for (const scope of scopes) {
      await refileAccountedRecordsForScope(tx, params.orderId, scope, lockedScopeRecords.get(`${scope.lineId}|${scope.productId}`) ?? [])
    }
  }
  if (params.reverseAccounting) {
    const integrityLineIds = [...new Set(scopes.map((scope) => scope.lineId))]
    // On a completed order only the lines whose rows were written against an older component graph skip the check; every other line is still validated.
    const staleLineIds = params.completedOrder === true ? new Set(await staleFulfillmentGraphLineIds(tx, params.orderId, integrityLineIds)) : new Set<string>()
    const checkedLineIds = integrityLineIds.filter((lineId) => !staleLineIds.has(lineId))
    if (checkedLineIds.length > 0) {
      const integrityError = await validateAllocationIntegrity(tx, params.orderId, checkedLineIds)
      if (integrityError && params.completedOrder === true) {
        // A completed order is never rebuilt, and the per-row release leaves each row at what shipped, so a kit line whose shipped components are only part
        // of a recipe set legitimately ends out of recipe proportion. Structure is then not the question; only "nothing shipped is un-reserved" is. The
        // relaxation is reported (the release action writes it to the activity log); any other refusal (an uncovered shipment) still throws.
        const coverageError = await validateCommittedScopeCoverage(tx, params.orderId, checkedLineIds)
        if (coverageError) throw new Error(coverageError)
        relaxedIntegrity = { lineIds: checkedLineIds, reason: integrityError }
      } else if (integrityError) {
        throw new Error(integrityError)
      }
    }
  }
  return {
    relaxedIntegrity,
    trimmed: steps.length,
    syncProductIds: [...new Set(steps.map((step) => step.productId))],
    retiredPendingShipments: reconciliation.retired,
    steps: steps.map((step) => ({ lineId: step.lineId, productId: step.productId, warehouseId: step.warehouseId, qty: toDecimal(step.qty) })),
    demandRemains,
  }
}

export async function applyAllocationReservationDelta(
  tx: Prisma.TransactionClient,
  rows: Array<{ productId: string; warehouseId: string; qty: DecimalInput }>,
  direction: 'reserve',
): Promise<void>
/** A release names the ORDER it frees, so the WooCommerce stock guard can re-check that order (see markWcOrderDirtyForStockGuard). */
export async function applyAllocationReservationDelta(
  tx: Prisma.TransactionClient,
  rows: Array<{ productId: string; warehouseId: string; qty: DecimalInput }>,
  direction: 'release',
  orderId: string,
): Promise<void>
export async function applyAllocationReservationDelta(
  tx: Prisma.TransactionClient,
  rows: Array<{ productId: string; warehouseId: string; qty: DecimalInput }>,
  direction: 'reserve' | 'release',
  orderId?: string,
): Promise<void> {
  let releasedAny = false
  for (const row of rows) {
    const qty = toDecimal(row.qty)
    if (qty.lte(0)) continue
    if (direction === 'reserve') {
      const updated = await tx.stockLevel.updateMany({
        where: { productId: row.productId, warehouseId: row.warehouseId },
        data: { reservedQty: { increment: qty } },
      })
      if (updated.count === 0) {
        throw new Error(`Cannot reserve stock for product ${row.productId} in warehouse ${row.warehouseId}: no stock level exists`)
      }
      continue
    }

    // l4jq: guard the release decrement so it can never drive reservedQty
    // negative (the reserve branch above already checks updated.count).
    // reservedQty is a per-(product,warehouse) AGGREGATE: in the normal case
    // (reservedQty >= qty) the guarded decrement below releases exactly this
    // allocation's qty and PRESERVES any co-existing reservations from other
    // orders (reservedQty - qty stays positive).
    const released = await tx.stockLevel.updateMany({
      where: { productId: row.productId, warehouseId: row.warehouseId, reservedQty: { gte: qty } },
      data: { reservedQty: { decrement: qty } },
    })
    if (released.count === 0) {
      // o3d-4kfh: FAIL CLOSED. This used to floor the WHOLE (product, warehouse) scope to 0 and
      // log about "upstream drift". reservedQty is an aggregate shared by every sales order and
      // every production order, so that floor annihilated every OTHER holder's reservation in the
      // scope — orders that were never touched by this transaction, and could not even be named in
      // the log line. It was also self-fulfilling: the commonest way to reach it was releasing an
      // allocation's RAW retained quantity instead of its residual after a partial dispatch, so the
      // line blaming "upstream drift" WAS the upstream drift.
      //
      // Refusing the write is strictly better. The caller's transaction rolls back, this order's
      // reservation is left exactly as it was, and no third party is silently robbed. It is the
      // same stance assertReservationReleaseDelta already took for cancellation — which is why
      // cancelSalesOrderFulfillmentState was the one release path that could not cause this.
      throw new Error(
        `Cannot release ${qty.toString()} reserved unit(s) of product ${row.productId} @ ${row.warehouseId}: `
        + 'reservedQty is lower than the release, or no stock level exists. Releasing anyway would '
        + 'zero the reservations of other orders sharing this product/warehouse.',
      )
    }
    releasedAny = true
  }
  // Every IMS release of a reservation (order delete, deallocation, cancel, refund trim, manual reduce/move, re-allocation rewrite) goes through
  // here and enqueues a stock push: record the order for the WooCommerce stock guard in the SAME transaction. Dispatch does not come through
  // here (it consumes the reservation via the shipment), so a normal shipment records nothing.
  if (releasedAny && orderId) await markWcOrderDirtyForStockGuard(tx, orderId)
}

type ReservationScope = { productId: string; warehouseId: string }

function reservationScopeKey(scope: ReservationScope): string {
  return `${scope.productId}:${scope.warehouseId}`
}

function uniqueReservationScopes(rows: ReservationScope[]): ReservationScope[] {
  const scopes = new Map<string, ReservationScope>()
  for (const row of rows) {
    // Construct a clean scope rather than storing `row`: callers pass allocation rows that also carry
    // `qty`, and these scopes are fed straight into `stockLevel.findMany({ where: { OR: scopes } })`.
    // A stray `qty` there is an "Unknown argument `qty`" Prisma error that makes cancelling any
    // ALLOCATED order throw (unallocated orders skip the read, which is why it stayed hidden).
    scopes.set(reservationScopeKey(row), { productId: row.productId, warehouseId: row.warehouseId })
  }
  return [...scopes.values()]
}

function sumReservationRows(rows: Array<ReservationScope & { qty: DecimalInput }>): Map<string, Prisma.Decimal> {
  const totals = new Map<string, Prisma.Decimal>()
  for (const row of rows) {
    const key = reservationScopeKey(row)
    totals.set(key, (totals.get(key) ?? new Prisma.Decimal(0)).add(toDecimal(row.qty)))
  }
  return totals
}

export function assertReservationReleaseDelta(
  beforeRows: Array<ReservationScope & { reservedQty: DecimalInput }>,
  afterRows: Array<ReservationScope & { reservedQty: DecimalInput }>,
  releasedRows: Array<ReservationScope & { qty: DecimalInput }>,
): void {
  const beforeByKey = new Map(beforeRows.map((row) => [reservationScopeKey(row), toDecimal(row.reservedQty)]))
  const afterByKey = new Map(afterRows.map((row) => [reservationScopeKey(row), toDecimal(row.reservedQty)]))
  const releasedByKey = sumReservationRows(releasedRows)

  for (const [key, releasedQty] of releasedByKey) {
    const beforeQty = beforeByKey.get(key)
    const afterQty = afterByKey.get(key)
    if (beforeQty == null || afterQty == null) {
      throw new Error(`Reservation release invariant failed for ${key}: stock level missing`)
    }
    if (beforeQty.lt(releasedQty)) {
      throw new Error(
        `Cannot cancel order because reservedQty drifted below allocation for ${key}: reservedQty ${beforeQty.toString()}, allocationQty ${releasedQty.toString()}`,
      )
    }
    const expectedAfter = beforeQty.sub(releasedQty)
    if (afterQty.lt(0)) {
      throw new Error(`Reservation release invariant failed for ${key}: reservedQty cannot be negative`)
    }
    if (afterQty.sub(expectedAfter).abs().gt(ALLOCATION_EPSILON_DECIMAL)) {
      throw new Error(
        `Reservation release invariant failed for ${key}: expected reservedQty ${expectedAfter.toString()}, got ${afterQty.toString()}`,
      )
    }
  }
}

export async function cancelSalesOrderFulfillmentState(
  tx: Prisma.TransactionClient,
  input: {
    orderId: string
    data?: Prisma.SalesOrderUpdateInput
    /** Skips the lifecycle state machine (a storefront force-sync). */
    bypass?: boolean
    /**
     * The cancel is driven by an automated source of truth (the storefront's own cancel, an approved EU withdrawal), not by an operator
     * choosing to cancel. Such a cancel cannot be refused for a posted invoice without dead-lettering it: it lands and is flagged with a
     * durable operator task. Only a manual operator cancel (neither flag) is refused. Implied by `bypass`.
     */
    automated?: boolean
  },
): Promise<{
  previousStatus: string
  releasedAllocationCount: number
  deletedShipmentCount: number
  releasedReservationScopes: ReservationScope[]
  // o3d-gz6: true when the order was SHIPPED with no dispatch evidence and its status was repaired to a
  // pre-ship state so this cancel could proceed. The caller should audit it.
  repairedFalseShipped: boolean
}> {
  await lockSalesOrder(tx, input.orderId)
  const lockedOrder = await tx.salesOrder.findUnique({
    where: { id: input.orderId },
    select: { status: true, refundStatus: true, accountingInvoiceId: true, revenueDeferralBasis: true, revenueDeferredDate: true, revenueDeferralUnwindOwedAt: true, revenueDeferralUnwoundAmount: true, revenueDeferralUnwindInvoiceId: true },
  })
  if (!lockedOrder) throw new Error('Order not found')
  // Unpaid-invoice deferral: the invoice an INVOICE-basis deferral came from is PROVEN gone (IMS deleted it, or Xero
  // voided it, and the unwind is owed or done). There is no invoice left to credit, so a cancel needs no refund first
  // (one would credit a document that no longer exists: a second Sales reversal and a receivable credit), and the units
  // will never ship, so A2's debit is reversed here (DR Inventory / CR Allocated Inventory) instead of left standing.
  const invoiceGoneDeferral = isInvoiceGoneDeferral(lockedOrder)

  // A return case may still owe money on this order, and a cancelled order cannot be refunded (returns/cancel-guard.ts).
  if (!input.bypass && !input.automated) {
    const owed = await caseMoneyCancelRefusal(tx, input.orderId)
    if (owed) throw new PermanentStatusTransitionError(owed)
  }

  // o3d-hqvrp.41: an invoice that already reached the ledger is not voided or credited by a cancellation,
  // and the deferral and allocation journals behind it stay too. A manual cancel is refused until the order
  // has been refunded in full (the credit note is the accounting reversal). A cancel driven by the storefront
  // (`bypass`) or by an approved withdrawal (`automated`) is the source of truth and cannot be refused without
  // dead-lettering, so it proceeds and raises a durable operator task for the credit note.
  let postedInvoiceAtCancel: Awaited<ReturnType<typeof findPostedSalesInvoiceSync>> = null
  if (lockedOrder.refundStatus !== 'FULL' && !invoiceGoneDeferral) {
    postedInvoiceAtCancel = await findPostedSalesInvoiceSync(tx, input.orderId)
    if (postedInvoiceAtCancel && !input.bypass && !input.automated) {
      throw new PermanentStatusTransitionError(cancelWithPostedInvoiceMessage(postedInvoiceAtCancel))
    }
  }

  // o3d-7o0: REFUSE WHILE AN INVOICE POST IS ON THE WIRE, under the row lock just taken and BEFORE any
  // write. The processor's PROCESSING claim is the posting intent, and `guardCancelledSalesOrderInvoice`
  // now reads the order status under this same lock — so a post that gets past its guard is one this
  // check can see, and a post whose guard has not run yet will read the CANCELLED this cancellation is
  // about to commit. The refusal is transient: the claim ages out within fifteen minutes.
  //
  // Also asserted again at the end of this function, inside cancelPendingSalesInvoiceSyncForOrder — the
  // invariant lives with the module that owns it, and this earlier call only avoids doing work that a
  // rollback would undo anyway.
  await assertNoSalesInvoicePostingInFlight(tx, input.orderId, new Date())

  // Durable evidence that goods actually left. Read BEFORE the status guard because it is what decides
  // whether a refusal is PERMANENT: SalesOrder.status alone is not proof of dispatch — importWcOrder
  // writes the configurable WooCommerce status mapping straight into it, and a store may map a status to
  // SHIPPED on an order that has allocations but no shipment at all (o3d-bx9).
  //
  // A partially-shipped order stays ALLOCATED (it only flips to SHIPPED when ALL
  // shipments ship), so the order-status guard below is not enough on its own. If any
  // shipment has already been dispatched/journaled, cancelling would release
  // reservations and delete pending shipments while the dispatched shipment's
  // COGS + revenue stay recognised in the ledger with no reversal. The
  // resetAllocationAccountingIfStaged check below is gated on inventoryAllocatedDate
  // (it early-returns when A2 hasn't run), so guard here unconditionally.
  const dispatchedShipment = await tx.shipment.findFirst({
    where: {
      orderId: input.orderId,
      OR: [{ shipmentJournalDate: { not: null } }, { status: 'SHIPPED' }],
    },
    select: { id: true },
  })

  // The status used to validate the CANCELLED transition. Normally the order's real status; for a
  // FALSE-SHIPPED order (o3d-gz6, below) it is repaired to the correct pre-ship state.
  let effectiveStatus: string = lockedOrder.status
  let repairedFalseShipped = false

  if (lockedOrder.status === 'SHIPPED') {
    if (dispatchedShipment) {
      // Genuinely dispatched — an irreversible fact. Cancelling would release reservations and delete
      // pending shipments while the dispatched shipment's recognised COGS + revenue stay in the ledger
      // with no reversal. Refuse permanently: process a refund instead.
      throw new PermanentStatusTransitionError(
        'Cannot cancel a shipped order — process a refund instead')
    }
    // FALSE-SHIPPED (o3d-gz6): the SHIPPED status came from the configurable WooCommerce status mapping
    // (importWcOrder writes it straight into status), NOT a real dispatch — there is no SHIPPED/journaled
    // shipment. The status is therefore unreliable, so REPAIR it to its correct pre-ship state and let
    // the Woo cancellation proceed to release fulfilment and reach CANCELLED, instead of the shipped-order
    // guard refusing it forever (the event exhausted its retries and dead-lettered). An order carrying
    // allocations is canonically ALLOCATED (allocation flow), else PROCESSING; both legally transition to
    // CANCELLED. The anomaly is surfaced via repairedFalseShipped so the caller can audit it.
    const allocCount = await tx.orderAllocation.count({ where: { orderId: input.orderId } })
    effectiveStatus = allocCount > 0 ? 'ALLOCATED' : 'PROCESSING'
    repairedFalseShipped = true
  }

  if (dispatchedShipment) {
    throw new PermanentStatusTransitionError('Cannot cancel an order with a dispatched shipment — process a refund instead')
  }

  const transition = validateManualSalesOrderStatusTransition(effectiveStatus, 'CANCELLED', {
    bypass: input.bypass,
  })
  if (!transition.success) throw new Error(transition.error)

  // o3d-0i5y r11 (Codex round 11, finding 3): the RECORD is selected with the rows, because the
  // `deleteMany` below destroys the only statement of WHICH LAYERS and HOW MANY UNITS Group A2
  // debited for this order. See `recordStandingAllocationDebitOnCancel`.
  //
  // o3d-0i5y r12 (rebase onto o3d-o97 / PR #635): read BEFORE the un-stage, which now clears
  // `costLayerSnapshot` on every row — read after it and the record written below is empty and the
  // cancellation is described as carrying no posted units at all.
  const currentAllocs = await tx.orderAllocation.findMany({
    where: { orderId: input.orderId },
    select: { productId: true, warehouseId: true, qty: true, costLayerSnapshot: true },
  })
  await resetAllocationAccountingIfStaged(tx, input.orderId)
  const releasedReservationScopes = uniqueReservationScopes(currentAllocs)
  await lockStockLevels(
    tx,
    releasedReservationScopes.map((scope) => scope.productId),
    releasedReservationScopes.map((scope) => scope.warehouseId),
  )
  const stockBefore = releasedReservationScopes.length
    ? await tx.stockLevel.findMany({
      where: { OR: releasedReservationScopes },
      select: { productId: true, warehouseId: true, reservedQty: true },
    })
    : []

  // Keep the before/after reads bracketing the release: the extra locked-row
  // read is small, and it verifies the actual database delta rather than only
  // trusting the requested decrement shape.
  await applyAllocationReservationDelta(tx, currentAllocs, 'release', input.orderId)
  // o3d-0i5y r11: written BEFORE the delete, from the rows as they still stand, so a failure to
  // record the evidence cannot leave the rows gone and the debit undescribed.
  if (invoiceGoneDeferral) {
    const cancelledUnits = currentAllocs.flatMap((alloc) => parseCostLayerSnapshot(alloc.costLayerSnapshot))
    const reversal = await reverseOrphanedAllocationPosting(tx, input.orderId, cancelledUnits, {
      why: 'order cancelled after the invoice its revenue was deferred from was deleted or voided; the units will not ship',
      // The invoice is gone: the unwind (owed) or the nightly Allocated reversal retry (already unwound) re-runs this whole-open-debit reversal
      // every night, so a refusal here must not advise a hand-post.
      retriedByUnwind: true,
    })
    // o3d-04dyj R3-3 / MED-4: the reversal REFUSES (no connector, accounts unmapped, a relief that cannot be read, an unproved
    // debit, not queued) rather than throwing, and the allocation rows this cancel deletes next were the only statement of
    // which layers and units the debit stood for. Only a REFUSED reversal files that record: a reversal that succeeded, or
    // found nothing open because shipments, refunds or earlier reversals had relieved it all, leaves no standing debit (the
    // order's recorded debit less its reversals alone would overstate it and raise a false warning). Invoice-gone wording:
    // no refund is coming for this order, so the advice is to fix the cause (the nightly unwind retries the reversal), never "refund it" and never a hand-post.
    if (reversal === 'not_reversed') await recordStandingAllocationDebitOnCancel(tx, input.orderId, cancelledUnits, { invoiceGone: true })
  } else {
    await recordStandingAllocationDebitOnCancel(
      tx,
      input.orderId,
      currentAllocs.flatMap((alloc) => parseCostLayerSnapshot(alloc.costLayerSnapshot)),
      { invoiceBasisDeferred: lockedOrder.revenueDeferralBasis === 'INVOICE' },
    )
  }
  await tx.orderAllocation.deleteMany({ where: { orderId: input.orderId } })

  const deletedShipments = await tx.shipment.deleteMany({
    where: {
      orderId: input.orderId,
      status: { in: ['PENDING', 'PICKING', 'PACKED'] },
    },
  })
  await markWmsScopeDirtyInTx(tx, input.orderId)
  // o3d-kouj: same rule as the release path — a pin with nothing in flight behind it is dormant.
  // AFTER the shipment delete, not before: the picked/packed shipments this cancel destroys are
  // exactly what would otherwise still make their lines look untouchable, and a line whose only
  // remaining evidence is a SHIPPED shipment correctly keeps its pin forever.
  await clearDormantFulfillmentPinsInTx(tx, input.orderId)

  const stockAfter = releasedReservationScopes.length
    ? await tx.stockLevel.findMany({
      where: { OR: releasedReservationScopes },
      select: { productId: true, warehouseId: true, reservedQty: true },
    })
    : []
  assertReservationReleaseDelta(stockBefore, stockAfter, currentAllocs)

  await tx.salesOrder.update({
    where: { id: input.orderId },
    data: { ...(input.data ?? {}), status: 'CANCELLED' },
  })
  // Retire any still-pending SALES_INVOICE accounting work in the SAME transaction, so the real-time
  // sync drain cannot post an ACCREC invoice for this now-cancelled, never-shipped order (o3d-5rs).
  await cancelPendingSalesInvoiceSyncForOrder(tx, input.orderId, new Date())
  // Nothing of a cancelled order can still ship, so a return case on it moves on in the same transaction. After the
  // retirement above: an invoice that was never sent does not count as charged (returns/stage.ts).
  await restageReturnCasesOfOrder(tx, input.orderId, { code: 'order_cancelled', now: new Date() })
  // An automated cancel cannot be refused for a second refund request still owed (returns/cancel-guard.ts refuses an operator's): it says so.
  if (input.bypass || input.automated) await raiseOwedRestTasks(tx, input.orderId)

  if (postedInvoiceAtCancel) {
    const orderRow = await tx.salesOrder.findUnique({
      where: { id: input.orderId },
      select: { orderNumber: true, externalOrderNumber: true },
    })
    const orderLabel = orderRow?.orderNumber ?? orderRow?.externalOrderNumber ?? input.orderId
    // What refunds before the cancel (or settled outside IMS) already credited is said, so nobody credits the whole invoice on top.
    const credit = await readCancelledInvoiceCredit(tx, input.orderId)
    const somethingCredited = credit.recorded.length + credit.settled.length > 0
    // Null: everything is already credited, so there is nothing to ask anybody to credit.
    const taskText = !somethingCredited ? cancelledWithPostedInvoiceTaskText(postedInvoiceAtCancel, orderLabel)
      : credit.left > 0 || credit.unknown ? partlyCreditedTaskText(credit) : null
    // A DURABLE task on the order, not just an activity row: a cancelled order drops out of the standing invariants, so nothing else would
    // ever say that a receivable is still open. One task per (order, invoice): a repeated cancel does not raise a second.
    if (taskText !== null) await raiseWmsOperatorTask(tx, {
      connector: postedInvoiceAtCancel.connector,
      orderId: input.orderId,
      externalOrderId: postedInvoiceAtCancel.id,
      reason: 'CANCELLED_POSTED_INVOICE',
      queryText: taskText,
      dedupeBasis: `cancelled-posted-invoice:${input.orderId}:${postedInvoiceAtCancel.id}`,
      payload: { orderNumber: orderRow?.orderNumber ?? null, externalOrderNumber: postedInvoiceAtCancel.id },
    })
    if (taskText !== null) await tx.activityLog.create({
      data: withScannerActivity({
        entityType: 'SALES_ORDER',
        entityId: input.orderId,
        action: 'cancelled_with_posted_invoice',
        tag: 'accounting',
        level: 'WARNING',
        description: taskText,
        metadata: { syncLogId: postedInvoiceAtCancel.id, invoiceConnector: postedInvoiceAtCancel.connector },
      }),
    })
  }

  return {
    previousStatus: lockedOrder.status,
    releasedAllocationCount: currentAllocs.length,
    deletedShipmentCount: deletedShipments.count,
    releasedReservationScopes,
    repairedFalseShipped,
  }
}


/**
 * The pinned layers of an allocation row LESS what its dispatched shipments consumed: a shipped entry takes from the pinned entry of the same layer first,
 * and any quantity dispatch took from a layer the row did not pin comes off the rest FIFO (the contra is one account, so only the quantity matters there).
 */
export function subtractShippedLayers(pinned: CostLayerSnapshotEntry[], shipped: CostLayerSnapshotEntry[]): CostLayerSnapshotEntry[] {
  const remaining = pinned.map((entry) => ({ ...entry }))
  let unmatched = toDecimal(0)
  for (const taken of shipped) {
    let left = toDecimal(taken.qty)
    for (const entry of remaining) {
      if (left.lte(0)) break
      if (entry.costLayerId !== taken.costLayerId) continue
      const take = toDecimal(entry.qty).lt(left) ? toDecimal(entry.qty) : left
      entry.qty = roundQuantity(toDecimal(entry.qty).sub(take), 6).toFixed(6)
      left = left.sub(take)
    }
    unmatched = unmatched.add(left)
  }
  return reduceSnapshotByQty(remaining.filter((entry) => toDecimal(entry.qty).gt('0.0000001')), unmatched)
}

/** The columns {@link isInvoiceGoneDeferral} and {@link assessNoRefundClose} read, selected together. */
export const NO_REFUND_CLOSE_ORDER_SELECT = {
  status: true, archived: true, refundStatus: true, orderNumber: true, externalOrderNumber: true, noRefundClosedAt: true,
  withdrawalHoldAt: true, withdrawalApprovedAt: true, returnHoldAt: true,
  wmsOrderPush: {
    select: {
      id: true, state: true, externalOrderId: true, dispatchedCallFloor: true, pushedAt: true, despatchSettledAt: true, sentLineSkus: true,
      scopeMode: true, scopeVersion: true, pushWarehouseId: true, scopeDirtyAt: true, scopeFrozenAt: true,
      amendLeaseOwner: true, amendLeaseExpiresAt: true, lineSnapshotUnsafeAt: true, lineSnapshotToken: true,
      scopeLines: { select: { scopeVersion: true, orderLineId: true, quantity: true } },
    },
  },
  accountingInvoiceId: true, revenueDeferralBasis: true, revenueDeferredDate: true,
  revenueDeferralUnwindOwedAt: true, revenueDeferralUnwoundAmount: true, revenueDeferralUnwindInvoiceId: true,
  shipments: { select: { status: true, shipmentJournalDate: true } },
} as const satisfies Prisma.SalesOrderSelect

/** A refund recorded within this long before the link was last sent may have missed the payload (the order is read, then the send time stamped): it does not reduce what the warehouse was sent. */
export const SENT_REFUND_SAFETY_MS = 60_000

/**
 * Has everything the warehouse was SENT been despatched, as proven by the warehouse's own despatch applications?
 *
 * Evidence is ONLY the shipments named by the link's `WmsDespatchApplication` rows (for a mixed scope at the current scope version, for a whole-order link
 * every application). A whole-order application exists only after the warehouse despatched the WHOLE warehouse order and every refusal in the despatch
 * passed (quantity fence, foreign-warehouse check, shipment transitions); it is written for the shipments that despatch drove to SHIPPED and for same-warehouse
 * shipments already SHIPPED since the link was created, and a later poll rewrites a lost one. A shipment shipped before the link existed, one in another
 * warehouse, and units that came back (not subtracted) do not change that. What was sent is the mixed scope's lines and quantities, or, for a whole-order push, the
 * order lines named in `sentLineSkus` at their ordered quantity LESS the units refunded when the push was built (the push sends ordered minus refunded; only
 * a refund recorded at least {@link SENT_REFUND_SAFETY_MS} before the link was last sent counts, so a refund the warehouse may not have seen never lowers the
 * cover that is required). That timestamp rule is only the FALLBACK, for a link whose record carries no per-line quantity: a record written with a create or an
 * applied line amendment names the quantity SENT per line (`sentLineSkus[line].qty`), which is used as it stands, so neither a refused amendment (the warehouse order
 * is past NEW) nor a refund recorded since can lower or raise what is required, and a refund deleted afterwards does not leave the close refusing forever. A whole-order
 * link counts only the applications of its CURRENT warehouse order (`externalOrderId`): a re-push, replay or adoption gives it a new warehouse order, and the
 * earlier one's records prove nothing about it. Each sent line is compared PER COMPONENT REQUIREMENT (a kit ships as components) against
 * what those shipments carried for that line. Anything that cannot be established (no record of what was sent, no application, a line or recipe that is
 * unknown) reads as NOT despatched: the close then keeps refusing.
 */
export async function wmsSentScopeDespatched(
  client: Prisma.TransactionClient | typeof db,
  link: {
    id: string; scopeMode: string | null; scopeVersion: number; sentLineSkus: unknown; pushedAt: Date | null; externalOrderId: string | null
    scopeLines: ReadonlyArray<{ scopeVersion: number; orderLineId: string; quantity: unknown }>
  },
  orderId: string,
): Promise<boolean> {
  const mixed = link.scopeMode === 'MIXED'
  const lines = await client.salesOrderLine.findMany({
    where: { orderId },
    select: { id: true, productId: true, qty: true, fulfillmentRequirements: true },
  })
  const recorded = !mixed && link.sentLineSkus && typeof link.sentLineSkus === 'object' ? (link.sentLineSkus as Record<string, { qty?: unknown } | null>) : {}
  const sentQtyOf = (lineId: string): Prisma.Decimal | null => {
    const qty = recorded[lineId]?.qty
    return typeof qty === 'number' && Number.isFinite(qty) && qty >= 0 ? toDecimal(qty) : null
  }
  // Whole-order evidence belongs to ONE warehouse order: without one on the link there is nothing to prove against.
  if (!mixed && !link.externalOrderId) return false
  const refundedByLine = new Map<string, Prisma.Decimal>()
  if (!mixed && link.pushedAt && Object.keys(recorded).some((lineId) => sentQtyOf(lineId) === null)) {
    const refunds = await client.salesOrderRefund.findMany({
      where: { orderId, deletedAt: null, createdAt: { lte: new Date(link.pushedAt.getTime() - SENT_REFUND_SAFETY_MS) } },
      select: { lines: { select: { salesOrderLineId: true, qty: true } } },
    })
    for (const refund of refunds) {
      for (const refundLine of refund.lines) {
        if (!refundLine.salesOrderLineId) continue
        refundedByLine.set(refundLine.salesOrderLineId, (refundedByLine.get(refundLine.salesOrderLineId) ?? toDecimal(0)).add(toDecimal(refundLine.qty as never)))
      }
    }
  }
  const sent: Array<{ lineId: string; qty: Prisma.Decimal }> = mixed
    ? link.scopeLines.filter((line) => line.scopeVersion === link.scopeVersion).map((line) => ({ lineId: line.orderLineId, qty: toDecimal(line.quantity as never) }))
    : (link.sentLineSkus && typeof link.sentLineSkus === 'object' ? Object.keys(link.sentLineSkus as Record<string, unknown>) : [])
      .map((lineId) => {
        const recordedQty = sentQtyOf(lineId)
        if (recordedQty) return { lineId, qty: recordedQty }
        const ordered = toDecimal(lines.find((line) => line.id === lineId)?.qty ?? 0)
        const covered = ordered.sub(refundedByLine.get(lineId) ?? toDecimal(0))
        return { lineId, qty: covered.lt(0) ? toDecimal(0) : covered }
      })
  if (sent.length === 0) return false
  const applications = await client.wmsDespatchApplication.findMany({
    where: { linkId: link.id, ...(mixed ? { scopeVersion: link.scopeVersion } : { externalOrderId: link.externalOrderId }) },
    select: { shipmentIds: true },
  })
  const shipmentIds = [...new Set(applications.flatMap((application) => (Array.isArray(application.shipmentIds) ? application.shipmentIds : []).filter((id): id is string => typeof id === 'string')))]
  if (shipmentIds.length === 0) return false
  const shipped = await client.shipmentLine.findMany({
    where: { shipmentId: { in: shipmentIds }, shipment: { orderId, status: 'SHIPPED' } },
    select: { lineId: true, productId: true, qty: true },
  })
  const graph = await loadFulfillmentProductGraph(client as never, lines.map((line) => line.productId).filter((id): id is string => !!id))
  for (const entry of sent) {
    const line = lines.find((candidate) => candidate.id === entry.lineId)
    if (!line || !line.productId) return false
    const requirements = lineFulfillmentRequirements(
      { id: line.id, productId: line.productId, fulfillmentRequirements: line.fulfillmentRequirements },
      graph,
    )
    if (requirements.length === 0) return false
    const factorByProduct = new Map<string, Prisma.Decimal>()
    for (const requirement of requirements) {
      factorByProduct.set(requirement.productId, (factorByProduct.get(requirement.productId) ?? toDecimal(0)).add(requirement.factor))
    }
    for (const [productId, factor] of factorByProduct) {
      const carried = shipped
        .filter((row) => row.lineId === entry.lineId && row.productId === productId)
        .reduce((sum, row) => addMoney(sum, row.qty), toDecimal(0))
      if (factor.mul(entry.qty).sub(carried).gt(ALLOCATION_EPSILON_DECIMAL)) return false
    }
  }
  return true
}

/** The facts {@link assessNoRefundClose} judges, from a row read with {@link NO_REFUND_CLOSE_ORDER_SELECT} (and, for a warehouse link, {@link wmsSentScopeDespatched}). */
export function noRefundCloseFacts(order: {
  status: string; archived: boolean; refundStatus: string
  withdrawalHoldAt: Date | null; withdrawalApprovedAt: Date | null; returnHoldAt: Date | null
  accountingInvoiceId: string | null; revenueDeferralBasis: string | null; revenueDeferredDate: Date | null
  revenueDeferralUnwindOwedAt: Date | null; revenueDeferralUnwoundAmount: unknown; revenueDeferralUnwindInvoiceId: string | null
  shipments: ReadonlyArray<{ status: string; shipmentJournalDate: Date | null }>
  wmsOrderPush: {
    state: string; externalOrderId: string | null; dispatchedCallFloor: number; pushedAt: Date | null; despatchSettledAt: Date | null
    scopeMode: string | null; scopeDirtyAt: Date | null; scopeFrozenAt: Date | null
    amendLeaseOwner: string | null; amendLeaseExpiresAt: Date | null; lineSnapshotUnsafeAt: Date | null; lineSnapshotToken?: string | null
  } | null
}, sentScopeDespatched: boolean): NoRefundCloseFacts {
  const link = order.wmsOrderPush
  return {
    status: order.status,
    archived: order.archived,
    refundStatus: order.refundStatus,
    // Approval keeps the hold marker when its cancellation is refused (a parcel has left): only an undecided request refuses.
    withdrawalUndecided: order.withdrawalHoldAt !== null && order.withdrawalApprovedAt === null,
    returnCaseHold: order.returnHoldAt !== null,
    invoiceGone: isInvoiceGoneDeferral(order),
    shipments: order.shipments,
    wmsLink: link
      ? {
        state: link.state,
        externalOrderId: link.externalOrderId,
        dispatchedCallFloor: link.dispatchedCallFloor,
        pushedAt: link.pushedAt,
        despatchSettledAt: link.despatchSettledAt,
        scopeOpen: warehouseScopeOpen(link, new Date(), sentScopeDespatched),
        sentScopeDespatched,
      }
      : null,
  }
}

export type CloseWithoutRefundResult =
  | { outcome: 'already_closed' }
  | {
    outcome: 'closed'
    previousStatus: string
    /** What the Allocated Inventory reversal did (`reversed`, `nothing_open`, or `not_reversed` = refused and recorded). */
    reversal: OrphanedReversalResult
    releasedProductIds: string[]
    releasedUnits: string
    retiredPendingShipments: RetiredPendingShipment[]
  }

/**
 * NO-REFUND CLOSE of a PARTLY SHIPPED order whose accounting invoice is gone (see lib/domain/sales/no-refund-close.ts for who
 * qualifies). Owner ruling: the order becomes COMPLETED and the reservation is released.
 *
 * One transaction, under the order lock, mirroring the invoice-gone cancel:
 *  1. re-read the order and judge it again under the lock (a page that showed the button may be stale); refused with a
 *     permanent error naming why;
 *  2. refuse while an invoice post is on the wire (`assertNoSalesInvoicePostingInFlight`);
 *  3. give back the UNSHIPPED reservation (rows trimmed to what the dispatched shipments cover, stock reservation released,
 *     pending drafts retired). Strict, unlike the status sync's best effort: an order that is COMPLETED while still holding
 *     reservation is exactly the state this exists to end, so a failure rolls the whole close back;
 *  4. reverse the open Allocated Inventory debit for the unshipped part (DR Inventory / CR Allocated Inventory) through
 *     `reverseOrphanedAllocationPosting`'s whole-open-debit mode: proved, and capped by the recorded reversals AND every
 *     journaled shipment's and refund's relief, so what shipped is never reversed. A REFUSED reversal files the standing-debit
 *     record (layers and units of the unshipped part) and, while the revenue-deferral unwind is still owed, says the nightly
 *     unwind retries it and nothing is to be hand-posted (the unwind reverses it for a COMPLETED order too);
 *  5. retire any pending sales-invoice post (no invoice is to be raised for a closed order) and write status COMPLETED.
 *
 * It creates NO refund and NO credit note, and the status write is a direct one: COMPLETED has no edge from ALLOCATED /
 * PICKING / PACKING in the state machine, so this is the only door, and it is guarded by the predicate above.
 * Idempotent: a repeat on an order this already closed (recognised by `noRefundClosedAt`, which also survives COMPLETED -> DELIVERED) answers `already_closed`.
 * `noRefundClosedAt` is also what tells the nightly unwind to reverse the open Allocated debit for this order and keeps it out of the re-deferral.
 */
export async function closeOrderWithoutRefundInTx(
  tx: Prisma.TransactionClient,
  input: { orderId: string; userId: string | null },
): Promise<CloseWithoutRefundResult> {
  await lockSalesOrder(tx, input.orderId)
  const order = await tx.salesOrder.findUnique({ where: { id: input.orderId }, select: NO_REFUND_CLOSE_ORDER_SELECT })
  if (!order) throw new PermanentStatusTransitionError('Order not found')
  // The durable marker: survives COMPLETED -> DELIVERED, so a repeat (a double click, a retried request) is a no-op whatever the status is now.
  if (order.noRefundClosedAt) return { outcome: 'already_closed' }
  // A direct trim, outside the allocator: it waits for the refund's accounting too. Not permanent, the retry clears it.
  if (await findWaitingRefund(tx, input.orderId)) throw new Error(WAITING_REFUND_RESERVATIONS_REFUSAL)
  const sentScopeDespatched = order.wmsOrderPush ? await wmsSentScopeDespatched(tx, order.wmsOrderPush, input.orderId) : false
  const verdict = assessNoRefundClose(noRefundCloseFacts(order, sentScopeDespatched))
  if (!verdict.eligible) throw new PermanentStatusTransitionError(verdict.reason)
  await assertNoSalesInvoicePostingInFlight(tx, input.orderId, new Date())

  // Read BEFORE the trim: the rows carry the layers and units of the debit (see recordStandingAllocationDebitOnCancel).
  const rows = await tx.orderAllocation.findMany({
    where: { orderId: input.orderId },
    select: { lineId: true, productId: true, warehouseId: true, qty: true, costLayerSnapshot: true },
  })
  const committedLines = await tx.shipmentLine.findMany({
    where: { shipment: { orderId: input.orderId, status: { not: UNCOMMITTED_SHIPMENT_STATUS } } },
    select: { lineId: true, productId: true, costLayerSnapshot: true, shipment: { select: { warehouseId: true } } },
  })

  const trimmed = await trimUnshippedAllocationsForRefundTx(tx, {
    orderId: input.orderId,
    noDemand: true,
    userId: input.userId,
    cause: 'the order being closed without a refund (its invoice is gone and the unshipped units will not ship)',
  })
  // Nothing to release and nothing owed: the order has nothing unshipped, it is not a partly shipped order to close this way. The trim plan decides
  // it per requirement (a kit owes its components, fee and note lines owe nothing, refunded units are not owed).
  if (trimmed.steps.length === 0 && trimmed.retiredPendingShipments.length === 0 && !trimmed.demandRemains) {
    throw new PermanentStatusTransitionError('Nothing is left on this order to release or to ship: everything it still owed has shipped or been refunded. Closing without a refund frees unshipped units and there are none, so this action does nothing here; complete the order through its shipments (set it to Shipped) instead.')
  }
  // The units of the unshipped part, from the trim's own plan: each step is what was taken off its row. Which cost layers they stood in is the row's pinned
  // snapshot LESS what the dispatched shipments of that row actually consumed (their own snapshots: same layer first, then FIFO for a layer dispatch took
  // instead), not the row's snapshot from its start.
  const unshippedUnits = trimmed.steps.flatMap((step) => {
    const row = rows.find((candidate) => candidate.lineId === step.lineId && candidate.productId === step.productId && candidate.warehouseId === step.warehouseId)
    if (!row) return []
    const shipped = committedLines
      .filter((line) => line.lineId === row.lineId && line.productId === row.productId && line.shipment.warehouseId === row.warehouseId)
      .flatMap((line) => parseCostLayerSnapshot(line.costLayerSnapshot))
    return subtractShippedLayers(parseCostLayerSnapshot(row.costLayerSnapshot), shipped)
  })

  const reversal = await reverseOrphanedAllocationPosting(tx, input.orderId, [], {
    why: 'order closed without a refund after the invoice its revenue was deferred from was deleted or voided; the unshipped units will not ship',
    // The nightly unwind (owed) or Allocated reversal retry (already unwound) re-runs this whole-open-debit reversal for a closed order too, so a
    // refusal here must not advise a hand-post.
    retriedByUnwind: true,
  })
  if (reversal === 'not_reversed') {
    await recordStandingAllocationDebitOnCancel(tx, input.orderId, unshippedUnits, { invoiceGone: true })
  }

  await cancelPendingSalesInvoiceSyncForOrder(tx, input.orderId, new Date())
  await tx.salesOrder.update({ where: { id: input.orderId }, data: { status: 'COMPLETED', noRefundClosedAt: new Date() } })
  const releasedUnits = trimmed.steps.reduce((sum, step) => addMoney(sum, step.qty), toDecimal(0)).toString()
  const reference = getSalesOrderReference({ id: input.orderId, orderNumber: order.orderNumber, externalOrderNumber: order.externalOrderNumber })
  // The activity-log entry the operator reads; it commits with the status. (The repeat-close marker is the `noRefundClosedAt` column, not this row.)
  await logActivityInTransaction(tx, {
    userId: input.userId,
    entityType: 'SALES_ORDER',
    entityId: input.orderId,
    action: NO_REFUND_CLOSE_ACTION,
    tag: 'sales',
    level: reversal === 'not_reversed' ? 'WARNING' : 'INFO',
    description:
      `Closed order ${reference} without a refund: its accounting invoice is gone, part of it had shipped, and the remaining ${releasedUnits} unit(s) will not ship. `
      + `Status ${order.status} -> COMPLETED; the unshipped reservation was released`
      + (trimmed.retiredPendingShipments.length > 0 ? ` and ${trimmed.retiredPendingShipments.length} pending shipment draft(s) were retired` : '')
      + `. Allocated Inventory reversal: ${reversal === 'reversed' ? 'queued (DR Inventory / CR Allocated Inventory)' : reversal === 'nothing_open' ? 'nothing was open' : 'REFUSED - see the allocation_reversal_* and standing-debit records on this order'}. `
      + 'No refund or credit note was created and nothing was sent to the storefront.',
    metadata: { orderNumber: reference, previousStatus: order.status, newStatus: 'COMPLETED', reversal, releasedUnits },
  })
  return {
    outcome: 'closed',
    previousStatus: order.status,
    reversal,
    releasedProductIds: trimmed.syncProductIds,
    releasedUnits,
    retiredPendingShipments: trimmed.retiredPendingShipments,
  }
}

/** A quantity carried at the grain `OrderAllocation` and `ShipmentLine` share (o3d-4kfh). */
type AllocationScopeQty = {
  lineId: string
  warehouseId: string
  productId: string
  qty: DecimalInput
}

/**
 * IS EVERY COMMITTED SHIPMENT LINE BACKED BY AN ALLOCATION ROW BIG ENOUGH TO COVER IT (o3d-4kfh)?
 *
 * The contract runs one way — `OrderAllocation.qty` = outstanding demand PLUS every committed
 * (non-PENDING) shipment line — and every other consumer takes it on trust: the reservation
 * residual, `confirmSalesOrderShipments`, the accounting sub-ledger and the reservation invariant
 * all compute `qty − committed` and floor at zero. A commitment LARGER than its row therefore does
 * not overflow anywhere; it silently vanishes, and the units it represents come out of whatever
 * shared `(product, warehouse)` reservation happens to be there at dispatch time.
 *
 * Three things are checked per `(line, warehouse)` that has any commitment:
 *   1. the committed product belongs to the line (no stranger components),
 *   2. an allocation row exists at that exact scope with `qty >= committed`,
 *   3. the committed quantities form a COMPLETE, PROPORTIONAL component set.
 *
 * (3) is not redundant with (2) for a KIT: 2 of a 2xA + 1xB kit committed as A-only is covered
 * product-by-product while covering zero whole kits, so `calculateDecimalCoverageByLine` credits
 * nothing and those A units strand against demand that still reads as unshipped. Shipment lines are
 * created only by `confirmSalesOrderShipments`, straight from the allocation rows the structural
 * check above already holds proportional to `ALLOCATION_EPSILON_DECIMAL`, so a proportional
 * commitment is the normal case and the same epsilon is the right one to judge it by.
 *
 * Returns the operator-facing message, or null when every commitment is backed.
 */
export function findUncoveredCommittedShipment(
  requirementsByLine: Map<string, DecimalFulfillmentRequirement[]>,
  lineLabelById: Map<string, string>,
  allocations: AllocationScopeQty[],
  committedShipmentLines: AllocationScopeQty[],
): string | null {
  const scopeKey = (row: { lineId: string; warehouseId: string; productId: string }) =>
    `${row.lineId}|${row.warehouseId}|${row.productId}`

  const allocatedByScope = new Map<string, Prisma.Decimal>()
  for (const allocation of allocations) {
    const key = scopeKey(allocation)
    allocatedByScope.set(
      key,
      (allocatedByScope.get(key) ?? new Prisma.Decimal(0)).add(toDecimal(allocation.qty)),
    )
  }

  // Grouped per (line, warehouse) because that is the grain a bundle is shipped at: one shipment
  // belongs to one warehouse, and its component lines are only a complete kit together.
  //
  // o3d-aqke (Codex r1 finding 1): the ROW COUNT is grouped with the sum, because the sum is what
  // gets judged. Every `ShipmentLine.qty` is its own half-up rounding to `Decimal(12,4)`, so a
  // component shipped across three partials is three roundings deep, and the one-ulp band that
  // describes a single row describes nothing about their total. See
  // `findDisproportionateFulfillmentComponent` — without the count, a LEGITIMATE sequence of
  // proportional partial shipments is refused as disproportionate, and it is refused at dispatch,
  // after the goods are picked and packed, on an order that can then never be completed.
  const committedByLineWarehouse = new Map<string, Map<string, Prisma.Decimal>>()
  const committedRowCounts = new Map<string, Map<string, number>>()
  for (const shipmentLine of committedShipmentLines) {
    // Lines outside the validated set (or with no product) have no requirements to judge against.
    if (!requirementsByLine.has(shipmentLine.lineId)) continue
    const group = `${shipmentLine.lineId}|${shipmentLine.warehouseId}`
    const quantities = committedByLineWarehouse.get(group) ?? new Map<string, Prisma.Decimal>()
    quantities.set(
      shipmentLine.productId,
      (quantities.get(shipmentLine.productId) ?? new Prisma.Decimal(0)).add(toDecimal(shipmentLine.qty)),
    )
    committedByLineWarehouse.set(group, quantities)
    const counts = committedRowCounts.get(group) ?? new Map<string, number>()
    counts.set(shipmentLine.productId, (counts.get(shipmentLine.productId) ?? 0) + 1)
    committedRowCounts.set(group, counts)
  }

  for (const [group, quantities] of committedByLineWarehouse) {
    // warehouseId never contains the separator, and lineId is whatever precedes the LAST one.
    const separator = group.lastIndexOf('|')
    const lineId = group.slice(0, separator)
    const warehouseId = group.slice(separator + 1)
    const requirements = requirementsByLine.get(lineId) ?? []
    if (requirements.length === 0) continue
    const label = lineLabelById.get(lineId) ?? lineId
    const requiredProductIds = new Set(requirements.map((requirement) => requirement.productId))

    for (const [productId, committedQty] of quantities) {
      if (committedQty.lte(ALLOCATION_EPSILON_DECIMAL)) continue
      if (!requiredProductIds.has(productId)) {
        return `Shipments for sales line ${label} in warehouse ${warehouseId} commit a component that is not part of that line`
      }
      const allocatedQty = allocatedByScope.get(`${lineId}|${warehouseId}|${productId}`)
        ?? new Prisma.Decimal(0)
      if (committedQty.sub(allocatedQty).gt(ALLOCATION_EPSILON_DECIMAL)) {
        return `Shipments for sales line ${label} in warehouse ${warehouseId} commit ${committedQty.toString()} unit(s) `
          + `but only ${allocatedQty.toString()} are allocated there — the allocation row is what the shipment, the `
          + 'reservation residual and the accounting sub-ledger net against, so it must cover what has been committed'
      }
    }

    // o3d-i4qd: judged at the PERSISTED scale. `ShipmentLine.qty` is `Decimal(12,4)` and these
    // rows were built from allocation rows at the same scale, so a kit whose expanded requirement
    // is not representable at four decimals (0.5 kits of a 0.3333 component -> 0.16665, stored as
    // 0.1667) is NOT exactly proportional to any coverage and never can be. The old
    // `coverage * factor` comparison to 1e-6 refused exactly those sets — at dispatch, after the
    // goods were picked and packed.
    const breach = findDisproportionateFulfillmentComponent(
      requirements,
      quantities,
      committedRowCounts.get(group),
    )
    if (breach) {
      return `Shipments for sales line ${label} in warehouse ${warehouseId} do not commit a complete component set`
    }
  }

  return null
}

/**
 * IS EVERY ALLOCATION ROW STILL ANSWERING THE QUESTION IT WAS COMPUTED FOR (o3d-4kfh r6, Codex
 * finding 1)?
 *
 * `OrderAllocation.fulfillmentGraphVersion` records `Product.fulfillmentGraphVersion` of the ORDER
 * LINE's product at the moment the row was expanded. A component-graph edit bumps that version for
 * the edited product AND every KIT above it, in the same transaction as the edit
 * (`bumpFulfillmentGraphVersions`). A stamp that no longer matches therefore means: these rows were
 * derived from a recipe that no longer exists.
 *
 * THIS IS THE CHECK THE PROPORTIONALITY BACKSTOP CANNOT REPLACE, and r5 was wrong to claim it
 * could. Interleave an allocation with an editor:
 *
 *   allocation reads 2xA + 1xB and computes A=2 / B=1;
 *   the editor sees no committed allocation (that transaction is still open) and rescales the kit
 *   to 4xA + 2xB;
 *   the allocation commits A=2 / B=1.
 *
 * `findUncoveredCommittedShipment` computes coverage 0.5 against the NEW graph and expects exactly
 * A=2 / B=1 — which is what it finds. The per-leaf dispatch cap sees neither leaf exceeding
 * A=4 / B=2. Both pass, and half the current kit ships. Proportionality against a MUTABLE current
 * graph cannot distinguish that race from a legitimate partial shipment, because on the numbers it
 * is not distinguishable. The version moves even when the proportions scale uniformly, which is
 * exactly why it catches this.
 *
 * Rows and products both start at 0, so nothing pre-existing reads as stale.
 *
 * `graphVersion` MUST be the version carried by the graph node the caller expanded (o3d-4kfh r7,
 * Codex finding 1) — never a separately-queried `Product.fulfillmentGraphVersion`. The check's
 * whole content is "were these rows derived from the recipe I am judging them against"; sourcing
 * the two halves from two snapshots reintroduces the race at the checking end, where an old version
 * certifies old rows while the quantities are compared against a new graph.
 *
 * ---------------------------------------------------------------------------------------------
 * o3d-kouj — THIS CHECK IS NOW SKIPPED FOR ANY LINE THAT CARRIES A REQUIREMENT SNAPSHOT, AND THAT
 * IS THE WHOLE OF o3d-57b0'S SERIALIZATION HALF BEING SUBSUMED. It is not an optimisation and it is
 * not optional: leaving the CAS running over a snapshot-backed line would be actively wrong.
 *
 * Read the escape above again with the snapshot in place. The allocation pins 2xA + 1xB onto the
 * line in the same transaction as the rows; the editor rescales the kit to 4xA + 2xB; the
 * allocation commits A=2 / B=1. `findUncoveredCommittedShipment` now expands the PINNED recipe, so
 * it computes coverage 1.0 against 2xA + 1xB and finds a complete set — because it IS a complete
 * set of what this order requires. There is no half-kit, so there is nothing for a version
 * comparison to catch. The current graph stopped being the authority for in-flight work, which is
 * the only reason the CAS ever had to exist.
 *
 * What the CAS WOULD do if it kept running is resurrect the o3d-4kfh r4 defect one layer down.
 * `bumpFulfillmentGraphVersions` walks the whole KIT-ancestor set, so after ANY component edit
 * anywhere below a kit, every in-flight order for that kit carries a stamp that no longer matches
 * the product — permanently, since the snapshot deliberately refuses to be re-captured while the
 * line holds allocations. Every such order would be refused at commitment and at dispatch, and the
 * remedy the message names ("re-allocate this order") would not clear it. A refusal with no
 * operator remedy is exactly what r5 removed from the edit guard.
 *
 * It is NOT deleted, because a line with a NULL snapshot — one that has never been allocated since
 * this column shipped, or whose snapshot was captured for a product the line no longer references —
 * is still resolved from the current graph, and for those lines every word above the line still
 * applies. One rule, conditioned on the same predicate the requirement resolution is conditioned on.
 * ---------------------------------------------------------------------------------------------
 */
export function findStaleFulfillmentGraphAllocation(
  lines: Array<{ id: string; sku: string | null; description: string; graphVersion: number; snapshotBacked?: boolean }>,
  allocations: Array<{ lineId: string; fulfillmentGraphVersion: number }>,
): string | null {
  const lineById = new Map(lines.map((line) => [line.id, line]))
  for (const allocation of allocations) {
    const line = lineById.get(allocation.lineId)
    if (!line) continue // outside the validated set — not this check's business
    // o3d-kouj: the line's requirements came from its own pinned snapshot, not from the product's
    // current graph, so the product's current version says nothing about these rows.
    if (line.snapshotBacked) continue
    if (allocation.fulfillmentGraphVersion === line.graphVersion) continue
    return `Allocation for sales line ${line.sku ?? line.description} was computed against an older `
      + `version of that product's component graph (allocation ${allocation.fulfillmentGraphVersion}, `
      + `product ${line.graphVersion}). The kit recipe changed after these rows were written, so what `
      + 'they represent is no longer what the order requires — a uniform rescale of a kit passes every '
      + 'quantity and proportionality check while shipping a fraction of it. Re-allocate this order '
      + 'to rebuild the rows against the current graph, then retry.'
  }
  return null
}

/**
 * The rows both allocation checks read. Extracted so `validateCommittedShipmentCoverage` cannot
 * end up asking a DIFFERENT question of a differently-filtered set than the full integrity check —
 * the two must agree about which shipments count as committed and which rows back them.
 *
 * THE SNAPSHOT BOUNDARY (o3d-4kfh r7/r8, Codex finding 1). There is exactly ONE read on this path
 * that is allowed to answer "what does this line require, and which version of the graph says so",
 * and it is `loadFulfillmentProductGraph` below. r7 said the two answers "come out of the same
 * statement per node" and treated that as sufficient; it is not, and r8 corrects it. Per-node
 * atomicity leaves the MAP torn: the walk is one statement per BFS level, so a nested KIT edited
 * between two levels paired an OLD root version with a NEW descendant recipe, and the CAS compares
 * the stamp to the ROOT. `loadFulfillmentProductGraph` now re-reads the version of EVERY visited
 * node after the walk and re-walks if any moved, so the map it returns belongs to one version of
 * the graph — that, not the per-node select, is why the version the CAS compares against is the
 * version of the recipe the quantities were checked against.
 *
 * r6 got this half right. It stamped the ALLOCATOR from the graph node, and then let VALIDATION
 * read `Product.fulfillmentGraphVersion` back through `salesOrderLine.product` — a THIRD snapshot,
 * taken one statement before the graph. Under READ COMMITTED an editor committing between those two
 * statements produced exactly the hole the stamp exists to close: the line query returns the OLD
 * version (matching the OLD stamp on the rows, so the CAS passes) while the graph query returns the
 * NEW recipe (against which a uniform rescale is still perfectly proportional, so
 * `findUncoveredCommittedShipment` passes too). Both checks pass and half a kit dispatches. The
 * `select` is gone rather than merely unused, so the stale value is not available to be read again.
 *
 * NOT solved here, and not claimed to be: this path still takes no lock against graph writers, so
 * an edit committing AFTER the graph load's verify read is invisible to the whole transaction. That
 * is the serialization gap filed as o3d-57b0 — and it will NOT be closed with a lock: the per-line
 * immutable fulfilment-requirement snapshot (o3d-kouj) removes the question instead of answering
 * it, because a line that carries the requirements it was allocated against no longer cares what
 * the current graph says. See `loadFulfillmentProductGraph` for the full reasoning. Nor is the
 * CAS a whole-graph CAS — the stamp is still the ROOT's single `Int`, so a
 * descendant edit is caught only because `bumpFulfillmentGraphVersions` walks up to the root; the
 * per-node version set is validated inside the loader, not persisted onto the allocation rows. What
 * r7 and r8 removed are the two AVOIDABLE windows inside our own read sequence: the third snapshot
 * that read `Product.fulfillmentGraphVersion` back through `salesOrderLine.product`, and the tear
 * between the graph walk's own statements.
 *
 * Returns null when the order has no product-bearing lines in scope; nothing to check.
 */
async function loadAllocationIntegrityRows(
  client: AllocationServiceClient,
  orderId: string,
  lineIds?: string[],
) {
  const lines = await client.salesOrderLine.findMany({
    where: {
      orderId,
      productId: { not: null },
      ...(lineIds?.length ? { id: { in: lineIds } } : {}),
    },
    select: {
      id: true,
      productId: true,
      qty: true,
      sku: true,
      description: true,
      // o3d-kouj: the pinned recipe, if this line has one. Selected HERE rather than resolved by a
      // second query for the same reason the graph version is taken from the graph node: the
      // requirements and the thing that certifies them have to come out of one read.
      fulfillmentRequirements: true,
    },
  })
  if (lines.length === 0) return null

  const graph = await loadFulfillmentProductGraph(
    client,
    lines.map((line) => line.productId!).filter(Boolean),
  )
  const requirementsByLine = new Map<string, DecimalFulfillmentRequirement[]>()
  // The CAS input, built in the SAME loop as the requirements and from the SAME graph, so the two
  // cannot drift apart later. A line whose product is missing from the graph (deleted under us)
  // reads 0 and therefore fails closed against any stamped row — there is no recipe left to certify.
  //
  // o3d-kouj: `snapshotBacked` is computed from the SAME `line` object the requirements were
  // resolved from, so "these requirements came from the snapshot" and "skip the CAS for this line"
  // can never disagree — they are one fact read once.
  const versionedLines: Array<{
    id: string
    sku: string | null
    description: string
    graphVersion: number
    snapshotBacked: boolean
  }> = []
  for (const line of lines) {
    requirementsByLine.set(line.id, lineFulfillmentRequirements(line, graph))
    versionedLines.push({
      id: line.id,
      sku: line.sku,
      description: line.description,
      graphVersion: graph.get(line.productId!)?.fulfillmentGraphVersion ?? 0,
      snapshotBacked: hasFulfillmentRequirementSnapshot(line),
    })
  }

  const [allocations, activeShipmentLines] = await Promise.all([
    client.orderAllocation.findMany({
      where: {
        orderId,
        ...(lineIds?.length ? { lineId: { in: lineIds } } : {}),
      },
      select: {
        lineId: true,
        productId: true,
        warehouseId: true,
        qty: true,
        fulfillmentGraphVersion: true,
      },
    }),
    client.shipmentLine.findMany({
      where: {
        shipment: { orderId, status: { not: 'PENDING' } },
        ...(lineIds?.length ? { lineId: { in: lineIds } } : {}),
      },
      select: {
        lineId: true,
        productId: true,
        qty: true,
        // o3d-4kfh: the warehouse is what makes a shipment line attributable to the allocation row
        // it commits — (lineId, warehouseId, productId) is the grain both tables share.
        shipment: { select: { warehouseId: true } },
      },
    }),
  ])

  return { lines, versionedLines, requirementsByLine, allocations, activeShipmentLines }
}

/** The committed shipment lines re-expressed at allocation-row grain. */
function committedScopeRows(
  activeShipmentLines: Array<{ lineId: string; productId: string; qty: DecimalInput; shipment: { warehouseId: string } }>,
): AllocationScopeQty[] {
  return activeShipmentLines.map((shipmentLine) => ({
    lineId: shipmentLine.lineId,
    productId: shipmentLine.productId,
    warehouseId: shipmentLine.shipment.warehouseId,
    qty: shipmentLine.qty,
  }))
}

/**
 * The DOWNWARD half of the integrity check on its own (o3d-4kfh r3): every committed shipment line
 * is backed by an allocation row big enough to cover it.
 *
 * Split out from {@link validateAllocationIntegrity} for the COMMITMENT TRANSITION
 * (PENDING -> PICKING), where the upward half must not be run: an order can legitimately sit with
 * allocation rows that a later refund has left above the remaining demand, and refusing to let the
 * warehouse start picking because of that would be a new operator dead end. What must never happen
 * is a shipment BECOMING committed with nothing behind it.
 */
export async function validateCommittedShipmentCoverage(
  client: AllocationServiceClient,
  orderId: string,
  lineIds?: string[],
): Promise<string | null> {
  const rows = await loadAllocationIntegrityRows(client, orderId, lineIds)
  if (!rows) return null
  // o3d-4kfh r6: THE CAS FIRST. It is the only check that catches a uniform kit rescale, and it is
  // cheap (an integer comparison on rows already loaded). Running it before the proportionality
  // check also means the operator gets the accurate, actionable message ("re-allocate") rather than
  // a proportionality complaint about numbers that are, against the new graph, proportional.
  //
  // r7: `versionedLines` — the version out of the graph read that produced `requirementsByLine`
  // below, not a separately-read `Product` column. See the snapshot-boundary note on
  // `loadAllocationIntegrityRows`.
  const staleGraphError = findStaleFulfillmentGraphAllocation(rows.versionedLines, rows.allocations)
  if (staleGraphError) return staleGraphError
  return findUncoveredCommittedShipment(
    rows.requirementsByLine,
    new Map(rows.lines.map((line) => [line.id, line.sku ?? line.description])),
    rows.allocations,
    committedScopeRows(rows.activeShipmentLines),
  )
}

/**
 * The ONLY integrity question left on a completed order's leftover release when the full check (`validateAllocationIntegrity`) refuses on RECIPE STRUCTURE:
 * does every allocation scope still cover what its committed shipments carry (nothing that shipped has been un-reserved)? Graph-free and recipe-free: per
 * (line, warehouse, component) the retained row must be at or above the committed quantity. Returns the refusal text, or null.
 */
export async function validateCommittedScopeCoverage(client: AllocationServiceClient, orderId: string, lineIds?: string[]): Promise<string | null> {
  const rows = await loadAllocationIntegrityRows(client, orderId, lineIds)
  if (!rows) return null
  const key = (row: { lineId: string; warehouseId: string; productId: string }) => `${row.lineId}|${row.warehouseId}|${row.productId}`
  const allocated = new Map<string, Prisma.Decimal>()
  for (const allocation of rows.allocations) allocated.set(key(allocation), (allocated.get(key(allocation)) ?? new Prisma.Decimal(0)).add(toDecimal(allocation.qty)))
  const committed = new Map<string, Prisma.Decimal>()
  for (const row of committedScopeRows(rows.activeShipmentLines)) committed.set(key(row), (committed.get(key(row)) ?? new Prisma.Decimal(0)).add(toDecimal(row.qty)))
  const labels = new Map(rows.lines.map((line) => [line.id, line.sku ?? line.description]))
  for (const [scope, committedQty] of committed) {
    const [lineId, warehouseId] = scope.split('|')
    const allocatedQty = allocated.get(scope) ?? new Prisma.Decimal(0)
    if (committedQty.sub(allocatedQty).gt(ALLOCATION_EPSILON_DECIMAL)) {
      return `Shipments for sales line ${labels.get(lineId) ?? lineId} in warehouse ${warehouseId} commit ${committedQty.toString()} unit(s) but only ${allocatedQty.toString()} are allocated there`
    }
  }
  return null
}

/** True when any of the lines' allocation rows was written against an older component graph than the one the line is judged by today. */
export async function hasStaleFulfillmentGraphAllocation(client: AllocationServiceClient, orderId: string, lineIds?: string[]): Promise<boolean> {
  const rows = await loadAllocationIntegrityRows(client, orderId, lineIds)
  if (!rows) return false
  return findStaleFulfillmentGraphAllocation(rows.versionedLines, rows.allocations) !== null
}

/** The ids of the given lines whose allocation rows were written against an older component graph than the one the line is judged by today (see hasStaleFulfillmentGraphAllocation). */
export async function staleFulfillmentGraphLineIds(client: AllocationServiceClient, orderId: string, lineIds?: string[]): Promise<string[]> {
  const rows = await loadAllocationIntegrityRows(client, orderId, lineIds)
  if (!rows) return []
  const stale = new Set<string>()
  for (const line of rows.versionedLines) {
    const own = rows.allocations.filter((allocation) => allocation.lineId === line.id)
    if (findStaleFulfillmentGraphAllocation([line], own) !== null) stale.add(line.id)
  }
  return [...stale]
}

/**
 * Structural + quantity check on an order's allocation rows.
 *
 * o3d-4kfh — reads `OrderAllocation.qty` under the contract stated in `allocateSalesOrder`: a row
 * covers its committed shipment lines as well as the outstanding demand. So the quantity test
 * subtracts the SAME non-PENDING shipment set from both sides — from the rows (per allocation
 * scope) and from the line's ordered quantity — and compares what is left. Comparing raw rows
 * against a net demand figure is not a stricter check, it is an incoherent one.
 */
export async function validateAllocationIntegrity(
  client: AllocationServiceClient,
  orderId: string,
  lineIds?: string[],
): Promise<string | null> {
  const rows = await loadAllocationIntegrityRows(client, orderId, lineIds)
  if (!rows) return null
  const { lines, versionedLines, requirementsByLine, allocations, activeShipmentLines } = rows

  // o3d-4kfh r6: the graph-version CAS runs here too, not only at the commitment/dispatch seam.
  // `confirmSalesOrderShipments` builds its drafts straight from these rows, so letting a stale set
  // through here would only move the refusal to the warehouse floor at Start Picking. The manual
  // allocation editor calls this as well: a stale row cannot be repaired by editing its quantity —
  // the whole set has to be rebuilt — so refusing with "re-allocate" is the correct answer there.
  //
  // r7: same snapshot as `requirementsByLine` — see `loadAllocationIntegrityRows`.
  const staleGraphError = findStaleFulfillmentGraphAllocation(versionedLines, allocations)
  if (staleGraphError) return staleGraphError

  const committedByLine = calculateDecimalCoverageByLine(
    requirementsByLine,
    activeShipmentLines,
  )
  // o3d-4kfh: committed quantity per ALLOCATION ROW, the subtrahend that turns a retained row into
  // the open (still-to-ship) quantity this check is about. Same non-PENDING set as committedByLine
  // above, so the two sides of the final comparison net the SAME shipments out.
  // o3d-aqke (Codex r1 finding 1): HOW MANY SEPARATELY ROUNDED VALUES EACH ALLOCATION ROW IS THE
  // SUM OF. An `OrderAllocation.qty` is canonicalised ONCE — but the value it canonicalises is
  // `mergeAllocationRows([...fresh requirement, ...committed ShipmentLine quantities])`, and every
  // one of those shipment quantities was itself rounded to `Decimal(12,4)` on its own write. So a
  // row that retains three partial shipments is four roundings deep, not one, and the one-ulp band
  // is not the band that describes it. Three legitimate partials of a 0.3333 x A + 0.6667 x B kit
  // are enough: the row lands at A = 1.5000 / B = 3.0003, whose one-ulp bands are disjoint — and
  // `validateAllocationIntegrity` then refuses the rows `allocateSalesOrder` had just written,
  // at the next shipment transition, with the goods already picked.
  const committedRowsByAllocationScope = new Map<string, number>()
  const committedByAllocationScope = new Map<string, Prisma.Decimal>()
  for (const shipmentLine of activeShipmentLines) {
    const key = `${shipmentLine.lineId}|${shipmentLine.shipment.warehouseId}|${shipmentLine.productId}`
    committedByAllocationScope.set(
      key,
      (committedByAllocationScope.get(key) ?? new Prisma.Decimal(0)).add(toDecimal(shipmentLine.qty)),
    )
    committedRowsByAllocationScope.set(key, (committedRowsByAllocationScope.get(key) ?? 0) + 1)
  }

  // o3d-4kfh r3: THE COMMITMENT MUST BE BACKED, and this is the only check that looks DOWNWARD.
  //
  // Everything else here rejects coverage ABOVE the remaining demand. Nothing rejected coverage
  // BELOW the commitment, and the arithmetic hid it perfectly: with committed 10 against a row of
  // 5, `openQuantities` floors `5 - 10` to 0 and `remainingQty` floors `qty - 10` to 0, so open
  // coverage 0 <= remaining 0 and validation SUCCEEDED on an order with five shipped-or-picked
  // units no allocation row accounts for. The residual arithmetic cannot surface it either — it
  // credits only what is actually left — so an order could be corrupted through the stale-PENDING
  // path or an unlocked commitment race and then pass every check IMS has.
  const committedCoverageError = findUncoveredCommittedShipment(
    requirementsByLine,
    new Map(lines.map((line) => [line.id, line.sku ?? line.description])),
    allocations,
    committedScopeRows(activeShipmentLines),
  )
  if (committedCoverageError) return committedCoverageError

  for (const line of lines) {
    const requirements = requirementsByLine.get(line.id) ?? []
    if (requirements.length === 0) continue

    const requiredProductIds = new Set(requirements.map((requirement) => requirement.productId))
    const lineAllocations = allocations.filter((allocation) => allocation.lineId === line.id)
    const byWarehouse = new Map<string, Map<string, Prisma.Decimal>>()
    // o3d-aqke (Codex r1 finding 1): the row's own canonicalisation, PLUS one for each committed
    // shipment quantity the row retains — see `committedRowsByAllocationScope`. Counting the rows
    // themselves rather than assuming one also removes the assumption that the scope is unique,
    // which the schema does not enforce.
    const rowCountsByWarehouse = new Map<string, Map<string, number>>()

    for (const allocation of lineAllocations) {
      const quantities = byWarehouse.get(allocation.warehouseId) ?? new Map<string, Prisma.Decimal>()
      quantities.set(
        allocation.productId,
        (quantities.get(allocation.productId) ?? new Prisma.Decimal(0)).add(toDecimal(allocation.qty)),
      )
      byWarehouse.set(allocation.warehouseId, quantities)
      const counts = rowCountsByWarehouse.get(allocation.warehouseId) ?? new Map<string, number>()
      counts.set(
        allocation.productId,
        (counts.get(allocation.productId) ?? 0)
          + 1
          + (committedRowsByAllocationScope.get(`${line.id}|${allocation.warehouseId}|${allocation.productId}`) ?? 0),
      )
      rowCountsByWarehouse.set(allocation.warehouseId, counts)
    }

    // o3d-4kfh: the STRUCTURAL checks below (complete component set, proportional components, no
    // stranger components) run on the RAW row quantities, because that is what is persisted and
    // what every other consumer expands. Only the total is netted, in `openCoverage`.
    let openCoverage = new Prisma.Decimal(0)
    for (const [warehouseId, quantities] of byWarehouse) {
      const coverage = calculateDecimalFulfillmentCoverage(requirements, quantities)
      if (coverage.lte(ALLOCATION_EPSILON_DECIMAL)) {
        return `Allocation for sales line ${line.sku ?? line.description} in warehouse ${warehouseId} does not contain a complete component set`
      }

      // o3d-i4qd: judged at the PERSISTED scale — see
      // `findDisproportionateFulfillmentComponent`. `coverage.mul(factor)` compared to 1e-6 asked
      // the rows to be exactly proportional to a coverage inferred by dividing a ROUNDED quantity
      // by an UNROUNDED factor, which a fractional kit can never satisfy; this refused allocations
      // `allocateSalesOrder` had just written, and refused them at shipment confirmation, leaving
      // the order allocated and unpickable for the rest of its life.
      if (findDisproportionateFulfillmentComponent(
        requirements,
        quantities,
        rowCountsByWarehouse.get(warehouseId),
      )) {
        return `Allocation for sales line ${line.sku ?? line.description} in warehouse ${warehouseId} must keep bundle components in matching quantities`
      }

      for (const productId of quantities.keys()) {
        if (!requiredProductIds.has(productId)) {
          return `Allocation for sales line ${line.sku ?? line.description} contains an unexpected component`
        }
      }

      // The OPEN coverage of this warehouse's rows: the same rows with their own committed
      // shipment lines netted off, floored per row exactly as `residualAllocationQty` floors.
      // Without this the check compared a retained row (which covers its shipments by contract)
      // against a demand figure with those same shipments already subtracted, so every partially
      // dispatched order read as over-allocated by the dispatched amount — blocking shipment
      // confirmation and every manual allocation edit for the rest of that order's life.
      const openQuantities = new Map<string, Prisma.Decimal>()
      for (const [productId, qty] of quantities) {
        const committed = committedByAllocationScope.get(`${line.id}|${warehouseId}|${productId}`)
          ?? new Prisma.Decimal(0)
        openQuantities.set(productId, Prisma.Decimal.max(new Prisma.Decimal(0), qty.sub(committed)))
      }
      openCoverage = openCoverage.add(calculateDecimalFulfillmentCoverage(requirements, openQuantities))
    }

    const committedCoverage = committedByLine.get(line.id) ?? new Prisma.Decimal(0)
    const remainingQty = Prisma.Decimal.max(new Prisma.Decimal(0), toDecimal(line.qty).sub(committedCoverage))
    // o3d-i4qd: BOTH sides here are coverages inferred by dividing a quantity stored at
    // `Decimal(12,4)` by an unquantised factor, so each carries up to `halfUlp / smallestFactor`
    // of error — one band per warehouse group summed into `openCoverage`, plus one for the
    // committed coverage netted out of `remainingQty`. Without that allowance a component the
    // COLUMN rounded up (0.16665 -> 0.1667) reads as coverage 0.50015 against a remaining 0.5 and
    // the order is refused as over-allocated. Only an EXCESS is an error; a shortfall is ordinary
    // partial allocation, which is why the comparison is one-sided.
    const coverageSlack = fulfillmentCoverageQuantisationSlack(requirements).mul(byWarehouse.size + 1)
    if (openCoverage.sub(remainingQty).gt(ALLOCATION_EPSILON_DECIMAL.add(coverageSlack))) {
      return `Allocation for sales line ${line.sku ?? line.description} exceeds the remaining quantity to fulfill`
    }
  }

  return null
}

function mergeAllocationRows(rows: AllocationRowInput[]): AllocationRowInput[] {
  const merged = new Map<string, AllocationRowInput>()

  for (const row of rows) {
    const key = `${row.lineId}|${row.warehouseId}|${row.productId}`
    const existing = merged.get(key)
    if (existing) {
      existing.qty = existing.qty.add(row.qty)
      continue
    }
    merged.set(key, { ...row })
  }

  return [...merged.values()].filter((row) => row.qty.gt(0))
}

/**
 * Is the freshly computed allocation set identical to what is already persisted (o3d-i5it)?
 *
 * Compared as a SET keyed on (lineId, warehouseId, productId) — the same key mergeAllocationRows
 * dedupes on — because row order is not meaningful and neither side is ordered.
 *
 * The quantity comparison is EXACT — Decimal.eq, not a tolerance. Comparing at one scale while
 * mutating reservations at another is precisely the mismatch that made an earlier version of this
 * check unreliable, so it must not quietly absorb a difference (o3d-i4qd).
 *
 * Exactness is affordable only because BOTH sides are at the persisted scale by the time they get
 * here: `existing` comes from the column and `next` has been through `canonicalAllocationQty`.
 * While it was fed the raw computed set, a nested KIT's 0.11102224 differed from its own persisted
 * 0.1110 on every run, the short-circuit never fired for exactly the orders that churn worst, and
 * each rewrite leaked ~0.000022 into reservedQty (o3d-i4qd). The answer was to canonicalise the
 * set, never to loosen this comparison.
 *
 * Decimal.eq rather than `===` because two Decimals of equal value can differ in representation.
 *
 * DO NOT ADD `fulfillmentGraphVersion` TO THIS COMPARISON (o3d-4kfh r7). It is the tempting fix for
 * the stale-stamp case Codex finding 3 raised, and it is the wrong one: a stamp mismatch would then
 * report the set as CHANGED and trigger the full destructive cycle — accounting reset, release,
 * delete, recreate, re-reserve — on an order whose quantities did not move. That is exactly the
 * churn o3d-i5it removed, and the reset is what lets the daily batch re-post an A2 journal. The
 * question this function answers is "would a rewrite move anything?", and the answer is still no.
 * The stamp is repaired by a targeted `updateMany` on the unchanged branch of `allocateSalesOrder`.
 */
export function allocationSetsMatch(
  existing: Array<{ lineId: string; productId: string; warehouseId: string; qty: Prisma.Decimal }>,
  next: AllocationRowInput[],
): boolean {
  if (existing.length !== next.length) return false

  const key = (row: { lineId: string; warehouseId: string; productId: string }) =>
    `${row.lineId}|${row.warehouseId}|${row.productId}`

  const existingByKey = new Map(existing.map((row) => [key(row), toDecimal(row.qty)]))
  if (existingByKey.size !== existing.length) return false // duplicate keys: not a canonical set

  for (const row of next) {
    const persisted = existingByKey.get(key(row))
    if (!persisted || !persisted.eq(row.qty)) return false
  }
  return true
}

export function collectNonOversellLeafComponents(
  productId: string,
  graph: Map<string, FulfillmentGraphNode>,
): string[] {
  const blockers = new Set<string>()

  function visit(currentProductId: string, stack: Set<string>) {
    if (stack.has(currentProductId)) return
    const node = graph.get(currentProductId)
    if (!node || node.type !== 'KIT') return

    stack.add(currentProductId)
    for (const component of node.productComponents) {
      if (component.componentType === 'KIT') {
        visit(component.componentId, stack)
        continue
      }
      if (isKitIgnoredComponentType(component.componentType)) continue
      if (!component.componentOversellAllowed) {
        blockers.add(component.componentSku || component.componentId)
      }
    }
    stack.delete(currentProductId)
  }

  visit(productId, new Set<string>())
  return [...blockers].sort()
}

function noAllocationResult(error: string): AllocateSalesOrderResult {
  return {
    success: false,
    error,
    syncProductIds: [],
    allocationCount: 0,
    unallocatedLines: [],
    unallocatedQty: 0,
    backorderLineCount: 0,
  }
}

export async function allocateSalesOrder(
  client: AllocationServiceClient,
  input: AllocateSalesOrderInput,
): Promise<AllocateSalesOrderResult> {
  const { orderId } = input
  const so = await client.salesOrder.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      orderNumber: true,
      externalOrderNumber: true,
      // b8i6.1: any shopping connector (not just WooCommerce) — a storefront order
      // allocates only from storefront-synced warehouses regardless of connector.
      shoppingLinks: { select: { id: true }, take: 1 },
      // A webshop order has no link to a shop, and is a storefront order all the same.
      cartCheckout: { select: { id: true } },
      status: true,
      shipFromWarehouseId: true,
      lines: {
        select: {
          id: true,
          orderId: true,
          productId: true,
          qty: true,
          sku: true,
          description: true,
          product: {
            select: {
              id: true,
              sku: true,
              type: true,
              oversellAllowed: true,
            },
          },
        },
      },
    },
  })
  if (!so) return noAllocationResult('Order not found')

  const isShoppingOrder = so.shoppingLinks.length > 0 || so.cartCheckout != null
  const orderRef = so.orderNumber ?? so.externalOrderNumber ?? so.id.slice(0, 8)
  const allWarehouses = await client.warehouse.findMany({
    where: {
      // The one rule for which warehouses can fill an order, shared with what the order screens say about free stock.
      // Switch return_condition_check_enabled: quarantine stock is never allocated.
      ...allocatableWarehouseWhere({ isShoppingOrder, conditionCheckEnabled: await readReturnConditionCheckEnabled(client) }),
    },
    select: { id: true, code: true, name: true, isDefault: true, syncToStore: true },
    orderBy: { isDefault: 'desc' },
  })
  if (!allWarehouses.length) {
    return {
      ...noAllocationResult(isShoppingOrder ? 'No storefront-synced warehouses available for sale' : 'No warehouses available for sale'),
      orderRef,
      isShoppingOrder,
      shipFromWarehouseId: so.shipFromWarehouseId,
    }
  }

  const primaryId = so.shipFromWarehouseId
  const sorted = [...allWarehouses].sort((a, b) => {
    if (a.id === primaryId) return -1
    if (b.id === primaryId) return 1
    if (a.isDefault && !b.isDefault) return -1
    if (!a.isDefault && b.isDefault) return 1
    if (a.syncToStore && !b.syncToStore) return -1
    if (!a.syncToStore && b.syncToStore) return 1
    return 0
  })

  const productIds = so.lines.filter((line) => line.productId).map((line) => line.productId!)

  const runAllocation = async (tx: Prisma.TransactionClient) => {
    await lockSalesOrder(tx, orderId)

    // Re-read status UNDER the row lock. `so.status` above was read for warehouse selection BEFORE
    // the lock, and the order may have moved since — a concurrent CANCELLED, ON_HOLD, or full refund.
    // Every decision below that depends on status uses THIS value, not the stale one (o3d-2s8, Codex
    // review of #496).
    const locked = await tx.salesOrder.findUnique({
      where: { id: orderId },
      select: {
        status: true, refundStatus: true, unpaidReservationReleasedAt: true, paidAt: true,
        // Whether this is an imported shop order (see awaiting-payment.ts): an unpaid one reserves stock but is not advanced to ALLOCATED.
        shoppingLinks: { where: { handLinked: false }, select: { id: true }, take: 1 },
        wmsOperatorTasks: { where: OPEN_MOVED_STOCK_TASK, select: { id: true }, take: 1 },
      },
    })
    const lockedStatus = locked?.status ?? so.status
    const awaitingShopPayment = locked != null && isAwaitingShopPayment({ paidAt: locked.paidAt, status: lockedStatus, shopImported: locked.shoppingLinks.length > 0 })

    // THE RELEASE WAITS. A refund whose reversals and returned stock are not booked yet is retried from the order's
    // reservations and posted batch amounts as they stand, so no route may rebuild or trim them until it succeeds. Read
    // under the order lock, which refund creation also commits under.
    if (await findWaitingRefund(tx, orderId)) {
      return { nextAllocations: [], syncProductIds: [], waitingForRefund: true as const, skippedStatus: null }
    }

    if (input.refuseIfShipmentsExist || input.refuseIfCommittedShipmentsExist) {
      const shipmentExists = await tx.shipment.findFirst({
        where: {
          orderId,
          // o3d-4kfh r5: the narrow flag ignores PENDING drafts entirely — `reconcilePendingShipments`
          // below handles them selectively. Both flags set means the strict one wins.
          ...(input.refuseIfShipmentsExist
            ? {}
            : { status: { not: UNCOMMITTED_SHIPMENT_STATUS } }),
        },
        select: { id: true },
      })
      if (shipmentExists) {
        if (input.refuseIfShipmentsExist && input.trimUnshippedWhenShipmentsExist) {
          const trim = await trimUnshippedAllocationsForRefundTx(tx, {
            orderId,
            noDemand: lockedStatus === 'CANCELLED' || locked?.refundStatus === 'FULL',
            userId: input.userId ?? null,
            refileRecords: true,
          })
          await input.onReconciledInTx?.(tx)
          return {
            nextAllocations: [],
            syncProductIds: trim.syncProductIds,
            refused: false as const,
            skippedStatus: null,
            trimmedUnshipped: true as const,
            unallocatedLines: [] as AllocationUnallocatedLine[],
            unallocatedQty: 0,
            backorderLineCount: 0,
            retiredPendingShipments: trim.retiredPendingShipments,
          }
        }
        return { nextAllocations: [], syncProductIds: [], refused: true as const, skippedStatus: null }
      }
    }

    // A CANCELLED or fully-refunded order has ZERO allocation demand — it must hold no reservations.
    // We do NOT refuse (that would strand its existing allocations); instead demand is treated as zero
    // so the release-and-delete below runs and reserves nothing, making allocation a pure
    // deallocation. FULL is included because it is a MONETARY classification (a full-value refund can
    // occur with less than full product QUANTITY — an amount-only or shipping refund), so the
    // per-line quantity demand can be non-zero even when the order is fully refunded; without this an
    // order refunded in full could be re-reserved and promoted. Both are read UNDER the lock, so a
    // refund committing between the payment advance and this allocation is honoured (Codex review #496).
    const zeroDemand = lockedStatus === 'CANCELLED' || locked?.refundStatus === 'FULL'

    // o3d-6ab: revalidate the CALLER'S PREMISE under the lock, not just the order's own state. Batch
    // callers select candidates by status outside the lock; by the time the lock is granted the order
    // may have moved to a status that no longer wants (re)allocation — ON_HOLD, or already advanced past
    // PROCESSING into PICKING/PACKED/SHIPPED. Without this the release/delete/recreate + re-reserve below
    // still runs, silently re-reserving stock for a held order and churning an order someone else now
    // owns. Skipped BEFORE the first write (resetAllocationAccountingIfStaged) so the no-op is total.
    // zeroDemand is exempt on purpose — see requireStatusUnderLock's doc comment: releasing a
    // cancelled/fully-refunded order's reservations is always correct, so it must not be short-circuited.
    // A DRAFT is not allocated here, whoever asks. A draft holds no stock and queues no invoice; it becomes live only through
    // updateSalesOrderStatus, which moves it off DRAFT first and THEN allocates and queues the sales invoice. Allocating a draft
    // used to promote it to ALLOCATED right here, which skipped that finalisation: the order shipped with no invoice ever queued
    // (a clone, a CSV-imported draft, or the detail page's "Allocated" button on a draft). Read UNDER the lock, like every status
    // decision in this transaction, and before the first write, so the refusal is total.
    // A transfer took this order's stock while the warehouse still holds it: allocating it again (from anywhere) could fulfil it twice. Releasing a
    // cancelled or fully refunded order is still allowed. Before the first write, so the refusal is total.
    if (!zeroDemand && (locked?.wmsOperatorTasks?.length ?? 0) > 0) {
      return {
        nextAllocations: [],
        syncProductIds: [],
        refused: false as const,
        skippedStatus: null,
        heldForMovedStock: true as const,
      }
    }
    if (!zeroDemand && lockedStatus === 'DRAFT') {
      return {
        nextAllocations: [],
        syncProductIds: [],
        refused: false as const,
        skippedStatus: lockedStatus,
      }
    }
    if (
      !zeroDemand &&
      input.requireStatusUnderLock &&
      !input.requireStatusUnderLock.includes(lockedStatus)
    ) {
      return {
        nextAllocations: [],
        syncProductIds: [],
        refused: false as const,
        skippedStatus: lockedStatus,
      }
    }

    // NOTE: resetAllocationAccountingIfStaged is deliberately NOT called here (o3d-i5it). It used
    // to run before the allocation was even computed, so a re-run that changed nothing still
    // cleared inventoryAllocatedDate and the cost snapshots. It now runs only once the computed
    // set is known to DIFFER from the persisted one — see the unchanged-set check below.
    const graph = await loadFulfillmentProductGraph(tx, productIds)

    // ---------------------------------------------------------------------------------------
    // o3d-kouj: WHICH LINES MAY (RE)PIN THEIR RECIPE, decided BEFORE anything is expanded.
    //
    // The order matters and is the whole subtlety. If the capture ran after the expansion, a line
    // that still carried a snapshot from a PREVIOUS in-flight life (allocated, then deallocated)
    // would have its rows expanded from the OLD recipe and then be re-pinned to the NEW one — rows
    // and snapshot describing different kits, on the row set this very run just wrote. So the
    // capturable set is computed first, and a capturable line is expanded from the CURRENT GRAPH,
    // which is by construction the same thing the capture below records.
    //
    // Both reads are under the order row lock and every writer of this order's allocations and
    // shipments takes that lock first, so the in-flight set cannot move between here and the
    // reads further down that use it for the reservation arithmetic. The committed-shipment read
    // is not folded into the allocation-row read even though a committed shipment line is always
    // backed by an allocation row (validateCommittedShipmentCoverage enforces exactly that): an
    // invariant is a reason a check passes, not a reason to delete it.
    // ---------------------------------------------------------------------------------------
    const snapshotLines = await tx.salesOrderLine.findMany({
      where: { orderId },
      select: { id: true, productId: true, fulfillmentRequirements: true },
    })
    const [linesHoldingAllocations, linesHoldingCommittedShipments] = await Promise.all([
      tx.orderAllocation.findMany({ where: { orderId }, select: { lineId: true } }),
      tx.shipmentLine.findMany({
        where: { shipment: { orderId, status: { not: UNCOMMITTED_SHIPMENT_STATUS } } },
        select: { lineId: true },
      }),
    ])
    const capturableLineIds = new Set(selectCapturableLineIds({
      lineIds: snapshotLines.map((line) => line.id),
      lineIdsHoldingAllocations: linesHoldingAllocations.map((row) => row.lineId),
      lineIdsHoldingCommittedShipments: linesHoldingCommittedShipments.map((row) => row.lineId),
    }))
    // A capturable line's stored snapshot is deliberately discarded here: it describes an in-flight
    // life this line no longer has, and this run is about to replace it.
    const resolvableLineById = new Map(snapshotLines.map((line) => [line.id, {
      id: line.id,
      productId: line.productId,
      fulfillmentRequirements: capturableLineIds.has(line.id) ? null : line.fulfillmentRequirements,
    }]))

    const requirementsByLine = new Map<string, DecimalFulfillmentRequirement[]>()
    // o3d-4kfh r6: THE VERSION OF THE GRAPH THIS RUN IS ABOUT TO EXPAND, per sales line.
    //
    // Taken from the graph node, which means it came out of the SAME statement as that product's
    // component list — under READ COMMITTED a second query could see a version the components do
    // not belong to, and the stamp would then certify a recipe that was never read. A line whose
    // product is missing from the graph (a deleted product) stamps 0 and is left to the existing
    // checks; there is no recipe to be stale about.
    //
    // o3d-kouj: the column keeps its meaning — THE GRAPH VERSION THESE ROWS WERE EXPANDED FROM — for
    // both kinds of line. For an unpinned line that is the current graph's version, and the CAS
    // still reads it. For a PINNED line the rows are expanded from the pin, so the honest value is
    // the version the pin recorded; writing the current version instead would leave the row claiming
    // a provenance it does not have, and would silently certify it as current if the pin were ever
    // lost. The CAS is skipped per line, not switched off — see findStaleFulfillmentGraphAllocation.
    const graphVersionByLine = new Map<string, number>()
    for (const line of so.lines) {
      if (!line.productId) continue
      const resolvable: SnapshotResolvableLine = resolvableLineById.get(line.id)
        ?? { id: line.id, productId: line.productId, fulfillmentRequirements: null }
      requirementsByLine.set(line.id, lineFulfillmentRequirements(resolvable, graph))
      const pin = parseFulfillmentRequirementSnapshot(resolvable.fulfillmentRequirements, line.id)
      graphVersionByLine.set(
        line.id,
        pin && pin.productId === line.productId
          ? pin.graphVersion
          : graph.get(line.productId)?.fulfillmentGraphVersion ?? 0,
      )
    }

    // o3d-kouj: the leaves to lock come from the RESOLVED requirements, not from a fresh walk of the
    // current graph. A line pinned to an older recipe can require a component the current recipe no
    // longer mentions, and that component's stock row is the one this transaction is about to
    // reserve — locking the current graph's leaves instead would leave it unlocked.
    const leafProductIds = lineFulfillmentLeafProductIds(
      so.lines
        .filter((line) => line.productId)
        .map((line) => resolvableLineById.get(line.id) ?? { id: line.id, productId: line.productId }),
      graph,
    )
    await lockStockLevels(tx, leafProductIds, sorted.map((warehouse) => warehouse.id))

    const stockLevels = await tx.stockLevel.findMany({
      where: { productId: { in: leafProductIds }, warehouseId: { in: sorted.map((warehouse) => warehouse.id) } },
      select: { productId: true, warehouseId: true, quantity: true, reservedQty: true },
    })
    // Loaded BEFORE the own-allocation read because the reservation view of those rows depends on
    // it: warehouseId is selected so a shipment line can be attributed to the allocation row it
    // dispatched, which is the (lineId, warehouseId, productId) grain.
    const activeShipmentLines = await tx.shipmentLine.findMany({
      where: {
        shipment: { orderId, status: { not: 'PENDING' } },
      },
      select: {
        lineId: true,
        productId: true,
        qty: true,
        shipment: { select: { status: true, warehouseId: true } },
      },
    })
    // Every COMMITTED shipment line at allocation-row grain. "Committed" is the demand view: any
    // non-PENDING shipment is a promise this order has already made, which is why the demand
    // netting below subtracts it and why the rows must keep covering it (see persistedAllocations).
    const committedAllocationLines = activeShipmentLines.map((line) => ({
      lineId: line.lineId,
      productId: line.productId,
      warehouseId: line.shipment.warehouseId,
      status: line.shipment.status,
      qty: toDecimal(line.qty),
    }))
    // o3d-4kfh: only DISPATCHED lines have given reservation back. The reservation view is
    // therefore a STRICT SUBSET of the committed set above: reservedQty is decremented solely on
    // the transition to SHIPPED, so a PICKING/PACKED line is committed demand AND live reservation
    // at the same time. Conflating the two under-releases (netting a picked line out of a residual
    // strands its reservation forever).
    const dispatchedAllocationLines = committedAllocationLines.filter(
      (line) => line.status === RESERVATION_RELEASING_SHIPMENT_STATUS,
    )

    const ownAllocations = await tx.orderAllocation.findMany({
      where: { orderId },
      select: { lineId: true, productId: true, warehouseId: true, qty: true },
    })
    // o3d-4kfh: this order's LIVE reservation, not its retained allocation rows. Feeding the raw
    // rows here did two separate kinds of damage on any partially/fully dispatched order:
    // otherReservedQty came out too low, over-stating availability and letting this order allocate
    // into another order's live reservation; and findUnderReservedScopes reported the perfectly
    // healthy steady state (ownQty > reservedQty by exactly the shipped amount) as an integrity
    // ERROR. Both are the same arithmetic mistake as the release paths.
    const ownReservationRows = residualAllocationRows(ownAllocations, dispatchedAllocationLines)
    // o3d-aqke (Codex r1 finding 2): floored to the canonical scale before ANY feasibility question
    // is asked of it, so a proven-available quantity is one the canonical row can actually hold.
    const stockMap = floorAvailableStockMapToCanonicalScale(
      buildAvailableStockMapIncludingOwnReservations(stockLevels, ownReservationRows),
    )

    // SO-to-PO pegging. Other orders' pegs hold back the stock that has landed for them and not yet been absorbed, so this order
    // (the sweep, the backorder pass, a poller re-run: all of them) cannot take it. This order's OWN pegs are not held back from
    // it. Taken after the stock locks, like every read here, and the peg rows are locked last (the allocation lock order).
    const pegContext = await loadPegContext(tx, orderId, leafProductIds)
    if (pegContext) applyPegHoldsToStockMap(stockMap, pegContext.holds)
    // The receipt's peg pass may add only what landed for the pegs, in the warehouse it landed in (the per-line quantity cap below
    // limits the total; this limits where it may come from, so a receipt into B cannot pull existing stock in A to the order).
    if (pegContext && input.capPeggedLines) {
      applyPegCapsToStockMap(stockMap, pegContext.ownExtraByProductWarehouse, ownReservationRows.map((row) => ({ productId: row.productId, warehouseId: row.warehouseId, qty: toDecimal(row.qty) })))
    }

    const committedByLine = calculateDecimalCoverageByLine(
      requirementsByLine,
      activeShipmentLines,
    )

    // Refunded quantities are no longer outstanding demand — a refund on a not-yet-
    // shipped order removes those units from what needs allocating. Only ever reduces
    // demand, so it is safe for every status (already-shipped lines clamp to 0).
    const refundLines = await loadNettedRefundLines(tx, { refund: { orderId } })
    const refundedByLine = new Map<string, Prisma.Decimal>()
    for (const refundLine of refundLines) {
      if (!refundLine.salesOrderLineId) continue
      refundedByLine.set(
        refundLine.salesOrderLineId,
        (refundedByLine.get(refundLine.salesOrderLineId) ?? new Prisma.Decimal(0)).add(toDecimal(refundLine.qty)),
      )
    }

    const lines = zeroDemand ? [] : so.lines.filter((line) => line.productId).map((line) => {
      const committed = committedByLine.get(line.id) ?? new Prisma.Decimal(0)
      const refunded = refundedByLine.get(line.id) ?? new Prisma.Decimal(0)
      return {
        id: line.id,
        productId: line.productId!,
        sku: line.sku ?? line.productId!,
        qty: Prisma.Decimal.max(new Prisma.Decimal(0), toDecimal(line.qty).sub(committed).sub(refunded)),
      }
    }).filter((line) => line.qty.gt(0))

    if (input.capPeggedLines && pegContext) {
      for (const line of lines) {
        const extra = pegContext.ownExtraByLine.get(line.id)
        if (extra === undefined) {
          // An UNPEGGED line takes nothing new in the peg pass: it keeps what it already holds and waits for the oldest-first
          // pass, so it cannot reserve newly received stock ahead of an older order. The cap is in line units, over the line's
          // resolved requirement set, so a kit line keeps its component reservations too.
          const perUnit = scaleFulfillmentRequirements(requirementsByLine.get(line.id) ?? [], new Prisma.Decimal(1))
          let heldUnits: Prisma.Decimal | null = null
          for (const [productId, qtyPerUnit] of perUnit) {
            if (!toDecimal(qtyPerUnit).gt(0)) continue
            const heldQty = ownAllocations
              .filter((row) => row.lineId === line.id && row.productId === productId)
              .reduce((sum, row) => sum.add(toDecimal(row.qty)), new Prisma.Decimal(0))
            const units = heldQty.div(toDecimal(qtyPerUnit))
            heldUnits = heldUnits === null ? units : Prisma.Decimal.min(heldUnits, units)
          }
          const kept = Prisma.Decimal.max(new Prisma.Decimal(0), (heldUnits ?? new Prisma.Decimal(0)).sub(committedByLine.get(line.id) ?? new Prisma.Decimal(0)))
          line.qty = Prisma.Decimal.min(line.qty, kept)
          continue
        }
        const held = ownAllocations
          .filter((row) => row.lineId === line.id && row.productId === line.productId)
          .reduce((sum, row) => sum.add(toDecimal(row.qty)), new Prisma.Decimal(0))
        const inFlight = Prisma.Decimal.max(new Prisma.Decimal(0), held.sub(committedByLine.get(line.id) ?? new Prisma.Decimal(0)))
        line.qty = Prisma.Decimal.min(line.qty, inFlight.add(extra))
      }
    }

    // SO-to-PO pegging: a pegged line is served before the order's other lines, so an unpegged line for the same product can not
    // consume the stock that landed for the peg (stable: otherwise the order of the lines is unchanged).
    if (pegContext && pegContext.own.length > 0) {
      const peggedLineIds = new Set(pegContext.own.map((peg) => peg.salesOrderLineId))
      lines.sort((a, b) => Number(peggedLineIds.has(b.id)) - Number(peggedLineIds.has(a.id)))
    }

    // o3d-kouj: FEASIBILITY AND EXPANSION NOW COME FROM ONE SOURCE — the line's RESOLVED requirement
    // set, which is its pinned snapshot when it has one and the current graph when it does not.
    // Asking `getFulfillmentAvailableQtyDecimal` here would re-walk the CURRENT graph, so a line
    // pinned to an older recipe would have its feasibility decided by one kit and its rows written
    // from another: the allocator would authorise three kits' worth of a recipe it is not about to
    // write. See `availableQtyFromRequirements` for the one place the two forms also differ on a
    // diamond graph, and why the requirement set is the correct side of that difference.
    const lineRequirements = (lineId: string) => requirementsByLine.get(lineId) ?? []

    const lineOptions = new Map<string, string[]>()
    for (const line of lines) {
      const options: string[] = []
      for (const warehouse of sorted) {
        const avail = availableQtyFromRequirements(lineRequirements(line.id), warehouse.id, stockMap)
        if (avail.gte(line.qty)) options.push(warehouse.id)
      }
      lineOptions.set(line.id, options)
    }

    const forcedWarehouses = new Set<string>()
    for (const [, options] of lineOptions) {
      if (options.length === 1) forcedWarehouses.add(options[0])
    }

    const nextAllocationRows: AllocationRowInput[] = []
    const tempStock = cloneAvailableStockMap(stockMap)

    for (const line of lines) {
      const options = lineOptions.get(line.id) ?? []
      let bestWh: string | null = null
      let remaining = line.qty

      if (options.length > 0) {
        const forcedOption = options.find((warehouseId) => forcedWarehouses.has(warehouseId))
        bestWh = forcedOption ?? options[0]
      }

      if (bestWh) {
        const avail = availableQtyFromRequirements(lineRequirements(line.id), bestWh, tempStock)
        const allocQty = Prisma.Decimal.min(remaining, avail)
        if (allocQty.gt(ALLOCATION_EPSILON_DECIMAL)) {
          const requirements = scaleFulfillmentRequirements(lineRequirements(line.id), allocQty)
          for (const [productId, qty] of requirements) {
            nextAllocationRows.push({ lineId: line.id, productId, warehouseId: bestWh, qty })
          }
          applyRequirementDeltaToAvailableMap(tempStock, requirements, bestWh, 'reserve')
          remaining = remaining.sub(allocQty)
        }
      }

      if (remaining.gt(ALLOCATION_EPSILON_DECIMAL)) {
        for (const warehouse of sorted) {
          if (remaining.lte(ALLOCATION_EPSILON_DECIMAL)) break
          if (bestWh && warehouse.id === bestWh) continue
          const avail = availableQtyFromRequirements(lineRequirements(line.id), warehouse.id, tempStock)
          if (avail.lte(ALLOCATION_EPSILON_DECIMAL)) continue
          const allocQty = Prisma.Decimal.min(remaining, avail)
          const requirements = scaleFulfillmentRequirements(lineRequirements(line.id), allocQty)
          for (const [productId, qty] of requirements) {
            nextAllocationRows.push({ lineId: line.id, productId, warehouseId: warehouse.id, qty })
          }
          applyRequirementDeltaToAvailableMap(tempStock, requirements, warehouse.id, 'reserve')
          remaining = remaining.sub(allocQty)
        }
      }
    }

    // NOT canonicalised HERE, per row (o3d-i4qd). The quantisation happens ONCE, on the MERGED
    // set below, and the reasons the per-row alternatives were rejected are worth keeping:
    //
    //   - rounding a row before the merge accumulates a rounding error per contribution, so a
    //     scope fed by two warehouse passes ends up a full ulp away from its own total.
    //   - flooring each row INDEPENDENTLY breaks the KIT invariant. Components of one kit are a
    //     COUPLED, proportional set. Flooring 0.11108889 -> 0.1110 while a sibling's 0.3333 stays
    //     exact makes the two disagree about how many kits they represent, and excluding a
    //     sub-scale component while keeping its siblings is the same corruption by another route:
    //     the survivors are persisted AND reserved, the set is incomplete, and the order is
    //     ALLOCATED but can never dispatch.
    //
    // THE REQUIREMENT ITSELF IS OFTEN NOT REPRESENTABLE, and no rounding policy changes that:
    // 0.5 kits of a 0.3333 component is 0.16665 and the column holds four decimals. That is why
    // the fix is not only here. The WRITE is canonical (below), and every READER that compares a
    // computed requirement against a stored quantity now quantises its own side to match —
    // `findDisproportionateFulfillmentComponent` at both integrity seams,
    // `fulfillmentCoverageQuantisationSlack` on the remaining-quantity test, and
    // `selectOrdersNeedingAllocation` in component units. Before that, the rows this function
    // wrote were refused by the checks run over them: perpetual re-selection by the sweep, and —
    // for any kit with two or more components — "must keep bundle components in matching
    // quantities" at shipment confirmation, leaving the order allocated and unpickable.
    //
    // What is still NOT done, and is deliberately left: feasibility is decided against the
    // UNROUNDED value, so a half-up round can land a row at most half an ulp above the
    // availability that was proven. See `canonicalAllocationQty`.

    // The OUTSTANDING allocation: demand this run still had to place, and therefore the only part
    // of the persisted set the allocator was free to choose. The backorder report and the status
    // promotion read it, because both are about work still to do.
    const nextAllocations = mergeAllocationRows(nextAllocationRows)

    // o3d-4kfh — THE CONTRACT. `OrderAllocation.qty` is the order's WHOLE claim on that
    // (line, warehouse, product): outstanding demand PLUS every committed shipment line, retained
    // through pick, pack and dispatch. Two readings are derived from it, and both are subtractions
    // of a shipment set the row is guaranteed to cover:
    //
    //   live reservation   = qty − SHIPPED          (reservedQty is decremented only there)
    //   open (unshipped)   = qty − non-PENDING      (what still has to be picked and shipped)
    //
    // Dispatch decrements reservedQty and deliberately keeps the row (shipment-service, and the
    // contract note in refund-service). Every other consumer already reads it that way:
    // confirmSalesOrderShipments derives its remaining quantity as `alloc.qty − committed`, the
    // backorder-demand report as `alloc.qty − committed`, and the reservation breakdown plus the
    // `stock_reserved_source_mismatch` invariant as `GREATEST(oa.qty − shipped, 0)`.
    //
    // The one place that broke the contract was HERE: demand is netted by committed shipments, so
    // a rewrite shrank the rows to the undispatched remainder. From that moment neither reading is
    // recoverable from the row, and nothing in it says which one applies. That is not a formula
    // you can fix — it is an ambiguity you have to remove, by writing rows that cover the
    // commitments again.
    //
    // Retention is over the COMMITTED set, not the dispatched one. Retaining only dispatch would
    // rebuild the same bug one status earlier: a PICKING shipment is netted out of demand but has
    // released NO reservation, so a row shrunk to the outstanding remainder would under-state this
    // order's live reservation by the picked quantity — released short here, and released again by
    // the dispatch that follows.
    //
    // o3d-4kfh r6 (Codex finding 2): CANONICALISED TO THE PERSISTED SCALE, once, here.
    //
    // `OrderAllocation.qty` is `Decimal(12,4)`. Everything downstream reads the STORED row, so a
    // computed 0.33338 is not a quantity IMS has — it is a quantity IMS is about to round to
    // 0.3334. Carrying the unrounded value past this point is what let the equality test, the
    // reservation delta and the persisted row be three different numbers: reservedQty received
    // 0.333380 while the row held 0.3334, the exact comparison then reported a change on every
    // subsequent run, and that rewrite's release of the persisted 0.3334 either failed closed (this
    // order only held 0.33338) or took 0.00002 out of another order sharing the scope — the exact
    // theft this branch exists to stop.
    //
    // Rounded AFTER the merge, so a scope receiving several contributions rounds its TOTAL once
    // rather than accumulating a rounding error per contribution.
    const persistedAllocations = mergeAllocationRows([
      ...nextAllocationRows,
      ...committedAllocationLines.map((line) => ({
        lineId: line.lineId,
        productId: line.productId,
        warehouseId: line.warehouseId,
        qty: line.qty,
      })),
    ]).map((row) => ({ ...row, qty: canonicalAllocationQty(row.qty) }))

    const existingAllocs = await tx.orderAllocation.findMany({
      where: { orderId },
      // o3d-4kfh r7 (Codex finding 3): the STAMP is selected too, so the unchanged branch below can
      // tell "identical rows, current recipe" from "identical rows, stale recipe" — which are the
      // same set of numbers and completely different states of the order.
      // o3d-0i5y r8: and the RECORD, because a rewrite that moves a scope has to carry it. Selecting
      // the quantities without it is what let the allocator delete Group A2's posted evidence and
      // hand the same units back to be posted again — see `planAccountedRecordCarryOver`.
      select: {
        lineId: true,
        productId: true,
        warehouseId: true,
        qty: true,
        fulfillmentGraphVersion: true,
        costLayerSnapshot: true,
      },
    })

    // o3d-i5it: when the computed set is identical to the persisted one, write NOTHING.
    //
    // The reset + release/delete/recreate/reserve cycle used to run unconditionally. That was
    // tolerable while a stock event was the only driver. The o3d-9lx sweep rotates every 15
    // minutes and selects every order with outstanding demand — including permanent partial
    // backorders that cannot improve because no more stock exists — so each rotation destructively
    // rewrote them.
    //
    // The damaging part is the accounting reset: for an ALLOCATED partial backorder already
    // processed by Group A2, clearing inventoryAllocatedDate and the cost snapshots lets the next
    // daily batch stage and post the SAME inventory reclassification again, and AccountingSyncLog
    // has no uniqueness constraint that would stop the later-dated journal. Duplicate journals, not
    // merely churn. Redundant storefront syncs and allocation activity came with it.
    //
    // Only the WRITES are skipped. The backorder report, the status promotion and the return value
    // are all still computed from in-memory state, so an unchanged run reports exactly what a
    // changed one would — callers cannot tell the difference except that nothing moved.
    // o3d-4kfh: surface an existing reservedQty shortfall, but do NOT force a rewrite for it.
    //
    // I first assumed the unconditional cycle repaired such a row as a side effect, and that
    // skipping it was therefore a regression. It does not: the cycle RELEASES this order's own
    // quantity and then RESERVES the same quantity back, which is a no-op on the discrepancy —
    // release 2 from a reservedQty of 0 and re-reserve 2 ends exactly where it started. Forcing
    // the rewrite would reintroduce the perpetual churn o3d-i5it removed and fix nothing.
    //
    // Compared against the order's LIVE reservation (residuals), so a dispatched order — where
    // retained rows legitimately exceed reservedQty — no longer reports a phantom shortfall.
    const underReserved = findUnderReservedScopes(stockLevels, ownReservationRows)
    if (underReserved.length > 0) {
      console.error(
        `[allocation-service] order ${orderId}: reservedQty is BELOW this order's own allocations for `
        + `${underReserved.map((scope) => `${scope.productId}@${scope.warehouseId}`).join(', ')} — `
        + 'stock this order believes it holds is available to another. Neither allocating nor '
        + 'short-circuiting repairs this; it needs reservation reconciliation (o3d-4kfh).',
      )
    }

    // Compared in PERSISTED space (retained commitments included), because that is what the rows
    // hold.
    //
    // o3d-4kfh — what this does NOT do: repair a row written under the pre-contract shape (shrunk
    // to the undispatched remainder after a dispatch). Such a row reads as residual 0 while the
    // order still holds a live reservation for it, and nothing here can tell that apart from
    // another order holding the same units — reservedQty is an aggregate with no per-holder
    // ledger. Either outcome is wrong: if the recomputed set matches, the short-circuit fires and
    // the row is left as it is; if it differs, the rewrite releases the under-stated residual and
    // reserves the full one, adding reservation rather than moving it. Neither is repaired here,
    // and no cheap guard can be: the repair is a recompute of reservedQty from every live
    // reservation source for the scope, which `invariants.ts`
    // (`stock_reserved_source_mismatch`) is the census for. IMS has no production data, and the
    // service is a single systemd unit restarted in place (deploy/systemd/ims-stage.service —
    // Type=simple, one instance), so no rolling deployment can run the two shapes against one
    // database and produce such a row after this ships.
    const unchanged = allocationSetsMatch(existingAllocs, persistedAllocations)

    let pendingShipmentReconciliation = EMPTY_PENDING_SHIPMENT_RECONCILIATION

    if (!unchanged) {
      // Reached only for a real modification, so the accounting reset — and its posted-shipment
      // guard — applies to an actual allocation change rather than to a no-op re-run.
      //
      // o3d-0i5y r4: THE SET IS DECLARED, so a journaled order can be re-allocated. The guard no
      // longer refuses every change on an order Group B has posted; it checks that this exact set
      // still covers what was posted. `persistedAllocations` re-adds every committed shipment line
      // — journaled ones included — so the residual rebuild satisfies it by construction, which is
      // what makes the r1–r3 remedy reachable from a part-despatched, part-posted order.
      // o3d-0i5y r8: computed BEFORE the first write, from the rows as they still stand, and used
      // twice — by the reset to decide whether anything is genuinely unaccounted, and by the
      // rewrite below to put each record on the row that inherits its units.
      // o3d-0i5y r9: and it says what the new set CANNOT hold, which is a debit to reverse rather
      // than a record to file — see `reverseOrphanedAllocationPosting`.
      // o3d-0i5y r11 (Codex round 11, finding 1, applied to the fourth caller of this rule): THE
      // PLAN IS DRAWN FROM THE ROWS AS LOCKED, not from `existingAllocs`.
      //
      // Everything the write does with a record — trimming a kept-but-shrunk scope, moving a dropped
      // scope's record onto the scopes that inherit its units — REWRITES the entries it read. The
      // sales-order lock this pass holds does not cover `order_allocations`, and
      // `updateSnapshotsForCostLayerChange` writes them without it (it selects by cost layer, across
      // every table carrying a snapshot, because it does not know which orders it will touch). So a
      // landed cost landing between `existingAllocs` and the rewrite below was written straight back
      // out at its old `unitCostBase`, and Group B then relieved those units at a cost the ledger had
      // already corrected — the same shape r10 fixed in Group A2 and r11 fixed in the manual editor.
      //
      // ONE plan, from the locked base, feeding both the un-stage decision and the write: the reset
      // asks a QUANTITY question, which a revaluation cannot move, so drawing it from the same plan
      // keeps a single notion of where each record lives rather than two that can drift.
      const lockedRecordBase = await lockAccountedRecordsForOrder(tx, orderId)
      assertAccountedRecordBaseUnmoved(existingAllocs, lockedRecordBase)
      const { records: accountedRecords, orphaned: orphanedRecord } = planAccountedRecordCarryOver(
        lockedRecordBase,
        persistedAllocations,
        await loadRefundRelievedEntriesByAllocation(tx, orderId),
      )

      await resetAllocationAccountingIfStaged(tx, orderId, {
        nextAllocations: persistedAllocations,
        accountedRecords,
        decideAfterReversal: orphanedRecord.length > 0,
      })

      // o3d-4kfh: release the RESIDUAL of the persisted rows, not their retained quantity.
      //
      // Worked example (the bug this replaces). Product P @ W holds 13 units, reservedQty 13:
      // order A allocated 10, order B allocated 3. Dispatch 5 of A -> reservedQty 8, and A's row
      // still says 10 because dispatch retains it. Re-allocating A recomputes demand net of the
      // dispatch, so the set changes and this branch runs. Releasing the raw 10 against a
      // reservedQty of 8 matched nothing, the old floor branch zeroed the WHOLE scope, and B's 3
      // reserved units vanished without B ever being touched. Releasing the residual (10 - 5 = 5)
      // takes reservedQty 8 -> 3, the re-reserve below puts A's 5 back, and B keeps its 3.
      await applyAllocationReservationDelta(
        tx,
        residualAllocationRows(existingAllocs, dispatchedAllocationLines),
        'release',
        orderId,
      )
      // o3d-0i5y r4 — THE REWRITE KEEPS THE ROWS IT IS KEEPING.
      //
      // This was `deleteMany({ orderId })` followed by a `create` per row. Every row therefore got
      // a NEW `id` even when its (line, warehouse, product) and quantity were untouched, and that
      // id is not decoration: a dispatched shipment line's `costLayerSnapshot` carries it as
      // `orderAllocationId`, and `refund-service` uses that reference to relieve the allocation
      // cost basis by the quantity that already shipped. A dangling reference relieves nothing, so
      // the next refund reverses allocation cost for units it had already reversed through the
      // shipment — over-reversal, silently, on any partly-dispatched order that gets re-allocated.
      // The blanket journaled refusal hid half of this and never covered the SHIPPED-but-unjournaled
      // half at all.
      //
      // So the rewrite is reconciled by key instead: rows the new set no longer contains are
      // deleted, rows it still contains are UPDATED in place (id and `costLayerSnapshot` intact),
      // and only genuinely new scopes are created. The old behaviour is the limiting case of this
      // one — when every key changes, every row is deleted and every row created — so there is
      // still ONE rule, not a journaled path and an ordinary path that can drift apart.
      const existingByScopeKey = new Map(existingAllocs.map((row) => [allocationScopeKey(row), row]))
      const nextByScopeKey = new Map(persistedAllocations.map((row) => [allocationScopeKey(row), row]))

      for (const existing of existingAllocs) {
        if (nextByScopeKey.has(allocationScopeKey(existing))) continue
        await tx.orderAllocation.deleteMany({
          where: {
            orderId,
            lineId: existing.lineId,
            productId: existing.productId,
            warehouseId: existing.warehouseId,
          },
        })
      }

      for (const alloc of persistedAllocations) {
        // o3d-4kfh r6: the graph version THIS run expanded, from the same statement as the
        // components. Commitment and dispatch refuse when the product has moved past it.
        const fulfillmentGraphVersion = graphVersionByLine.get(alloc.lineId) ?? 0
        // o3d-0i5y r8: a record that arrived here from a scope this rewrite is dropping — a
        // warehouse move — is WRITTEN onto the row that now holds those units. `write` is null for a
        // row that already carries its own record, which is then left exactly as it is: re-writing
        // it would serialize a value nothing asked to change.
        const record = accountedRecords.get(allocationScopeKey(alloc))
        const carriedRecord = record?.write
        if (existingByScopeKey.has(allocationScopeKey(alloc))) {
          await tx.orderAllocation.updateMany({
            where: {
              orderId,
              lineId: alloc.lineId,
              productId: alloc.productId,
              warehouseId: alloc.warehouseId,
            },
            data: {
              qty: alloc.qty,
              fulfillmentGraphVersion,
              ...(carriedRecord ? { costLayerSnapshot: carriedRecord as Prisma.InputJsonValue, ...carriedAmount(record) } : {}),
            },
          })
          continue
        }
        await tx.orderAllocation.create({
          data: {
            orderId,
            lineId: alloc.lineId,
            productId: alloc.productId,
            warehouseId: alloc.warehouseId,
            qty: alloc.qty,
            fulfillmentGraphVersion,
            ...(carriedRecord ? { costLayerSnapshot: carriedRecord as Prisma.InputJsonValue, ...carriedAmount(record) } : {}),
          },
        })
      }

      // The allocation set changed (this branch only runs for a changed set): the warehouse's part of the order must be re-derived.
      await markWmsScopeDirtyInTx(tx, orderId)

      // -------------------------------------------------------------------------------------
      // o3d-kouj: PIN THE RECIPE ONTO EVERY LINE THIS RUN JUST PUT IN FLIGHT.
      //
      // Written from the SAME graph map the rows above were expanded from, in the SAME transaction,
      // under the SAME order lock — so the snapshot and the rows cannot describe different kits.
      //
      // Only lines that ACTUALLY RECEIVED A ROW are pinned, and only inside this `!unchanged`
      // branch. Both restrictions exist for the same reason the branch itself does (o3d-i5it): the
      // reallocation sweep rotates every fifteen minutes over every order with outstanding demand,
      // including permanent backorders that can never improve. Pinning a line that got no rows
      // would be a write on every rotation, forever, for a line holding nothing — and it would
      // freeze a recipe for an order that has committed to nothing, which is the opposite of what
      // the capturable rule is for.
      //
      // A capturable line that receives a row necessarily CHANGES the set (it held no allocation
      // row before — that is what made it capturable), so there is no reachable case where a line
      // acquires its first row and the short-circuit skips the pin.
      // -------------------------------------------------------------------------------------
      const pinnedLineIds = new Set(
        persistedAllocations
          .map((alloc) => alloc.lineId)
          .filter((lineId) => capturableLineIds.has(lineId)),
      )
      for (const lineId of pinnedLineIds) {
        const productId = resolvableLineById.get(lineId)?.productId
        if (!productId) continue
        await tx.salesOrderLine.update({
          where: { id: lineId },
          data: {
            fulfillmentRequirements: captureFulfillmentRequirementSnapshot(productId, graph) as never,
          },
        })
      }

      // ...and drop the pin from any line this run left holding NOTHING. The delete/recreate above
      // can legitimately end with a line that had rows before and has none now (its stock went to a
      // line with older demand, or the availability vanished). That line is capturable again, so the
      // next run will expand the current graph for it — and until then every reader would be
      // answering from the pin it no longer has any commitment behind (o3d-kouj).
      await clearDormantFulfillmentPinsInTx(tx, orderId)

      // o3d-0i5y r9: raised AFTER the rows are written, so the journal and the state it describes
      // commit together — and inside this transaction, under the order row lock this path already
      // holds, which is what `queueAccountingSyncTx` requires of an order-scoped enqueue.
      await reverseOrphanedAllocationPosting(tx, orderId, orphanedRecord)
      // With units dropped, whether to hand the order back to Group A2 depends on what that reversal left open.
      if (orphanedRecord.length > 0) await handBackEditedAllocationsToA2(tx, orderId)

      // o3d-4kfh r6 (Codex finding 2): THE RESERVE DELTA COMES FROM THE ROWS AS PERSISTED.
      //
      // Not from the in-memory set, even though it was canonicalised above — the database is the
      // authority on what its own column stored, and the row is what every later release will read.
      // Deriving the reserve from anything else is the same class of mistake r5 fixed in the draft
      // reconciler and left in place here: it makes `reservedQty` and `OrderAllocation` two
      // different books that have to be reconciled by hand afterwards, and the reconciliation is
      // what steals from other orders in the shared (product, warehouse) aggregate.
      //
      // Still the RESIDUAL of those rows: the retained dispatch in them was already given back by
      // the dispatch itself and must not be reserved a second time, while the retained PICK/PACK
      // was never given back and must not be dropped.
      const writtenAllocations = await tx.orderAllocation.findMany({
        where: { orderId },
        select: { lineId: true, productId: true, warehouseId: true, qty: true },
      })
      const reservationRows = residualAllocationRows(writtenAllocations, dispatchedAllocationLines)
      await applyAllocationReservationDelta(
        tx,
        reservationRows.map((alloc) => ({
          productId: alloc.productId,
          warehouseId: alloc.warehouseId,
          qty: alloc.qty,
        })),
        'reserve',
      )

      // o3d-4kfh r3: DROP THE PENDING DRAFTS THIS REWRITE JUST INVALIDATED.
      //
      // The rows a PENDING shipment was generated from have just been deleted and rewritten,
      // possibly in a different warehouse or at a different quantity. A draft the new set no longer
      // covers is the same latent defect the deallocation path had: nothing refuses it while it is
      // PENDING, and `PENDING -> PICKING` would then turn it into a commitment with no allocation
      // behind it.
      //
      // Only the INVALIDATED ones. A draft the new set still covers is untouched — deleting every
      // PENDING shipment on any re-allocation would throw away the tracking number and shipping
      // service an operator had already typed onto it, on runs (the 15-minute reallocation sweep,
      // a stock-event re-run) that changed nothing about that warehouse.
      //
      // o3d-4kfh r4: the rule now lives in ONE place (`reconcilePendingShipments`) and all four
      // mutation paths call it.
      //
      // o3d-4kfh r5 (Codex finding 3): AND IT RE-READS. This call used to hand over the in-memory
      // `persistedAllocations` on the grounds that the rows had just been written from them. They
      // had not been written FAITHFULLY: `OrderAllocation.qty` is Decimal(12,4), so a fractional
      // KIT quantity of 0.33335 lands as 0.3334. Reconciling the stored 0.3334 draft against the
      // in-memory 0.33335 showed a 0.00005 shortage — fifty times the 0.000001 epsilon — and
      // deleted a draft the persisted row backed exactly, along with any label on it. The rounded
      // rows are the only ones Start Picking and dispatch will ever see, so they are the only ones
      // worth judging against.
      pendingShipmentReconciliation = await reconcilePendingShipments(tx, orderId, {
        cause: 'a re-allocation of the order',
        userId: input.userId ?? null,
      })
    } else {
      // o3d-4kfh r6 (Codex finding 3): THE UNCHANGED PATH RECONCILES TOO.
      //
      // r5 skipped it here, on the reasoning that "a run that rewrote nothing cannot have
      // invalidated a draft". True and irrelevant: the draft may have been invalidated EARLIER, by
      // a mutation whose own reconciliation was not reached, by a row an operator edited through a
      // path that predates the shared rule, or by a shipment that committed after the draft was
      // raised. The widened backorder allocator selects draft-bearing orders, computes an identical
      // set, and — under r5 — left that invalid draft in place for Start Picking or a WMS
      // transition to fail on, instead of the allocator repairing it. The claim that "no invalid
      // draft survives a mutation that invalidated it" was true; the claim it was standing in for,
      // that no invalid draft survives an allocation run, was false.
      //
      // The o3d-i5it churn property is preserved exactly, because `reconcilePendingShipments` is
      // read-only when nothing is unbacked: it returns immediately when the order has no drafts,
      // and writes neither the audit row nor the delete when every draft is fully backed. An
      // unchanged, fully-backed order therefore still writes NOTHING — no accounting reset, no
      // allocation churn, no reservation movement, no audit noise — which is what the 15-minute
      // sweep needed. The cost is at most two extra indexed reads on an order that has drafts.
      //
      // The cause is worded for what actually happened: this run changed nothing, so whatever
      // unbacked the draft came before it.
      pendingShipmentReconciliation = await reconcilePendingShipments(tx, orderId, {
        cause: 'an earlier allocation change (this re-allocation computed the same set)',
        userId: input.userId ?? null,
      })

      // o3d-4kfh r7 (Codex finding 3): AND IT RE-STAMPS.
      //
      // `allocationSetsMatch` compares scope and quantity, nothing else — deliberately, because
      // that is the question o3d-i5it asks ("would a rewrite move anything?"). But a recipe change
      // can leave the expanded set NUMERICALLY IDENTICAL: components reordered, an equivalent
      // rewrite, a sub-kit inlined at the same factors, or simply a rescale the order has no stock
      // to follow. The stamp still moved, so every later confirmation and shipment transition
      // refused the order — and the refusal's advice is "re-allocate this order", which took this
      // branch and wrote nothing. An advertised exit that silently no-ops is the same defect class
      // as telling an operator to dispatch a cancelled order's shipment: the message names an
      // action that cannot clear what it is offered for.
      //
      // WHY RE-STAMPING IS SOUND HERE, and is not "blessing rows nobody checked". This branch is
      // reached only because the allocator has just recomputed the whole set FROM THE CURRENT
      // GRAPH (`graph`, expanded into `nextAllocationRows` a few dozen lines above) and the result
      // equals what is persisted. The rows therefore ARE the current graph's expansion of current
      // demand; the stamp was simply the only part of them still describing the old one. A set the
      // current recipe does NOT reproduce cannot get here — it takes the rewrite branch, which
      // stamps at creation.
      //
      // NOT CHURN, and this is load-bearing for o3d-i5it. The update is issued only for lines whose
      // stamp actually differs, so the ordinary unchanged run — the 15-minute sweep over permanent
      // partial backorders — still performs no write at all: no accounting reset, no delete /
      // recreate, no reservation movement, no storefront sync, no audit row. `syncProductIds` stays
      // empty because nothing about the stock position moved; only the row's account of which
      // recipe it came from did.
      const restampByLine = new Map<string, number>()
      for (const row of existingAllocs) {
        const expected = graphVersionByLine.get(row.lineId) ?? 0
        if ((row.fulfillmentGraphVersion ?? 0) === expected) continue
        restampByLine.set(row.lineId, expected)
      }
      for (const [lineId, graphVersion] of restampByLine) {
        await tx.orderAllocation.updateMany({
          // Scoped to the line, and to the rows that are actually behind — an updateMany that
          // rewrote already-current rows would be a write on an unchanged order.
          where: { orderId, lineId, fulfillmentGraphVersion: { not: graphVersion } },
          data: { fulfillmentGraphVersion: graphVersion },
        })
      }
    }

    // Promote to ALLOCATED only off the UNDER-LOCK status. Deciding on the stale pre-lock so.status
    // is how a concurrent PROCESSING→ON_HOLD (or →CANCELLED) got resumed to ALLOCATED off a value
    // that was no longer true (o3d-2s8, Codex review of #496). ON_HOLD/CANCELLED are not in the set,
    // so a held or cancelled order keeps its status; it is simply not un-paused by allocation.
    // An UNPAID SHOP order keeps the status it has: its stock is reserved, but ALLOCATED reads "ready to ship". It advances when payment arrives (the next allocation run, or the status sync, finds paidAt set).
    const promotes = nextAllocations.length > 0 && ['PENDING_PAYMENT', 'PROCESSING'].includes(lockedStatus) && !awaitingShopPayment
    if (promotes) {
      const transition = validateSalesOrderStatusTransition(lockedStatus, 'ALLOCATED')
      if (!transition.success) throw new Error(transition.error)
      await tx.salesOrder.update({ where: { id: orderId }, data: { status: 'ALLOCATED' } })
    }

    // The order holds a reservation again: the unpaid-reservation release's marker (state, not history) is cleared, so the reallocation sweep stops retrying it.
    if (nextAllocations.length > 0) {
      // Raw and only when the marker is set (read under the lock above): no `updatedAt` bump, no write at all on the ordinary path.
      if (locked?.unpaidReservationReleasedAt) {
        const { clearUnpaidReservationReleased } = await import('./unpaid-reservation-markers')
        await clearUnpaidReservationReleased(tx, orderId)
      }
    }

    const report = buildBackorderReport({
      // Demand is net of refunds here too, so refunded units aren't reported as
      // unallocated/backordered (which would otherwise mark the result unsuccessful).
      //
      // zeroDemand short-circuits to 0 (o3d-754w). CANCELLED and refundStatus=FULL are
      // UNCONDITIONALLY zero demand — that is why `lines` above is emptied for them — but the
      // per-line netting here only subtracts QUANTITY-linked refund lines. A cancelled order, or
      // a FULL refund that is monetary-only, therefore kept its original demand in the report
      // after a perfectly successful DEALLOCATION: every line read as unallocated, and for
      // non-oversell products canLeaveUnallocated then made the whole call return
      // success:false / 'No stock available for allocation'. Misleading failure activity on a
      // correct deallocation, and callers branching on success took the wrong path.
      lines: so.lines.map((line) => ({
        id: line.id,
        orderId: line.orderId,
        productId: line.productId,
        sku: line.sku,
        description: line.description,
        qty: zeroDemand
          ? 0
          : Prisma.Decimal.max(
            new Prisma.Decimal(0),
            toDecimal(line.qty).sub(refundedByLine.get(line.id) ?? new Prisma.Decimal(0)),
          ).toNumber(),
        product: line.product,
      })),
      allocations: nextAllocations.map((allocation) => ({
        lineId: allocation.lineId,
        productId: allocation.productId,
        qty: allocation.qty.toNumber(),
      })),
      shipmentLines: activeShipmentLines,
      requirementsByLine: new Map([...requirementsByLine].map(([lineId, requirements]) => [
        lineId,
        requirements.map((requirement) => ({
          productId: requirement.productId,
          factor: requirement.factor.toNumber(),
        })),
      ])),
    })

    // o3d-67y (Codex r11): resolve the durable release backstop atomically with the reservation mutations, so a
    // crash between this commit and a separate resolve cannot leave the row pending for a redundant re-allocation.
    // NOTE: the storefront stock-sync (enqueueStockSync in autoAllocateOrder) still runs POST-commit and remains
    // best-effort — a crash after commit can lose it. That is a pre-existing, cross-cutting stock-sync durability
    // gap (all allocation flows, non-Woo connectors), tracked separately in o3d-jhq, not resolved here.
    // SO-to-PO pegging: settle this order's pegs against the allocation just written, ending those that are done or void.
    await evaluateOrderPegsInTx(tx, orderId)

    await input.onReconciledInTx?.(tx)

    return {
      nextAllocations,
      // Nothing moved on an unchanged run, so nothing to push to the storefront. Emitting these
      // unconditionally is what produced the endless redundant syncs (o3d-i5it).
      syncProductIds: unchanged ? [] : [...new Set([
        ...existingAllocs.map((alloc) => alloc.productId),
        ...persistedAllocations.map((alloc) => alloc.productId),
      ])],
      unallocatedLines: report.lines
        .filter((line) => line.unallocatedQty > ALLOCATION_EPSILON)
        .map((line) => {
          const sourceLine = so.lines.find((candidate) => candidate.id === line.lineId)
          return {
            lineId: line.lineId,
            productId: line.productId,
            sku: line.sku,
            description: line.description,
            orderedQty: line.orderedQty,
            committedShipmentQty: line.committedShipmentQty,
            allocatedQty: line.allocatedQty,
            unallocatedQty: line.unallocatedQty,
            backorderEligible: line.backorderEligible,
            reason: line.reason,
            componentBlockers: sourceLine?.product?.type === 'KIT' && sourceLine.productId
              ? collectNonOversellLeafComponents(sourceLine.productId, graph)
              : [],
          }
        }),
      unallocatedQty: report.summary.unallocatedQty,
      backorderLineCount: report.lines.filter((line) => line.unallocatedQty > ALLOCATION_EPSILON && line.backorderEligible).length,
      retiredPendingShipments: pendingShipmentReconciliation.retired,
      refused: false as const,
      skippedStatus: null,
      unchangedRun: unchanged && !promotes,
    }
  }

  // `runInCallerTransaction`: the client IS the caller's open interactive transaction. An interactive transaction client still exposes `$transaction` (Prisma nests it
  // as a savepoint on a stack shared by the whole client), and nesting there left the stack holding the finished transaction, so the NEXT transaction on the client
  // tried to start inside a committed one. The allocation joins the caller's transaction instead: no nesting, one commit.
  const allocationResult = canRunTransaction(client) && !input.runInCallerTransaction
    ? await client.$transaction(runAllocation, ALLOCATION_TX_OPTIONS)
    : await runAllocation(client as Prisma.TransactionClient)

  // o3d-6ab: the under-lock status no longer satisfied requireStatusUnderLock. Nothing was written and
  // the transaction is a no-op, so this is neither a success nor a failure — `error` stays undefined so
  // batch callers don't record it as an allocation failure, and logAttempt stays false so it isn't
  // written to the activity log as an attempt that never happened.
  if (allocationResult.skippedStatus) {
    return {
      success: false,
      // Only a DRAFT carries a message: a stale-status skip of a batch caller is deliberately silent (o3d-6ab), but an operator
      // who asked to allocate a draft must be told why nothing happened.
      ...(allocationResult.skippedStatus === 'DRAFT' ? { error: 'A draft order is not allocated. Finalise the order (move it out of Draft) and stock is allocated and the invoice queued then.' } : {}),
      syncProductIds: [],
      allocationCount: 0,
      unallocatedLines: [],
      unallocatedQty: 0,
      backorderLineCount: 0,
      orderRef,
      isShoppingOrder,
      shipFromWarehouseId: so.shipFromWarehouseId,
      skipped: true,
      skippedStatus: allocationResult.skippedStatus,
    }
  }

  if ('heldForMovedStock' in allocationResult) {
    return {
      success: false,
      error: MOVED_STOCK_HOLD_REFUSAL,
      syncProductIds: [],
      allocationCount: 0,
      unallocatedLines: [],
      unallocatedQty: 0,
      backorderLineCount: 0,
      orderRef,
      isShoppingOrder,
      shipFromWarehouseId: so.shipFromWarehouseId,
      skipped: true,
    }
  }

  if ('waitingForRefund' in allocationResult) {
    return {
      success: false,
      error: WAITING_REFUND_RESERVATIONS_REFUSAL,
      syncProductIds: [],
      allocationCount: 0,
      unallocatedLines: [],
      unallocatedQty: 0,
      backorderLineCount: 0,
      orderRef,
      isShoppingOrder,
      shipFromWarehouseId: so.shipFromWarehouseId,
      waitingForRefund: true,
    }
  }

  if (allocationResult.refused) {
    return {
      success: false,
      error: 'Order has existing shipments; reallocation refused',
      syncProductIds: [],
      allocationCount: 0,
      unallocatedLines: [],
      unallocatedQty: 0,
      backorderLineCount: 0,
      orderRef,
      isShoppingOrder,
      shipFromWarehouseId: so.shipFromWarehouseId,
      refused: true,
    }
  }

  const allocationCount = allocationResult.nextAllocations.length
  const canLeaveUnallocated = allocationResult.unallocatedLines.every((line) => line.backorderEligible)
  const success = canLeaveUnallocated
  return {
    success,
    error: success
      ? undefined
      : allocationCount > 0
        ? 'Some lines could not be fully allocated and are not oversell-eligible'
        : 'No stock available for allocation',
    syncProductIds: allocationResult.syncProductIds,
    allocationCount,
    unallocatedLines: allocationResult.unallocatedLines,
    unallocatedQty: allocationResult.unallocatedQty,
    backorderLineCount: allocationResult.backorderLineCount,
    retiredPendingShipments: allocationResult.retiredPendingShipments,
    orderRef,
    isShoppingOrder,
    shipFromWarehouseId: so.shipFromWarehouseId,
    ...('unchangedRun' in allocationResult && allocationResult.unchangedRun ? { unchanged: true } : {}),
    logAttempt: true,
  }
}
