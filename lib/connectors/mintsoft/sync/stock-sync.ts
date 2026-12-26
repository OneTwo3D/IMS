import { receiveCompletedFreightForGoodsOrders } from '@/lib/domain/purchasing/linked-freight-receipt'
import { asnHasReceiptEvidence, readAlignUpReceiptEvidenceEnabled } from '@/lib/connectors/mintsoft/settings/align-up-receipt-evidence'
import { reconcileLandedFloorCogsForWmsTx, reportLandedFloorCogsResults, type LandedFloorCogsResult } from '@/lib/domain/purchasing/landed-floor-cogs'
import { alignmentThresholdsKey } from '@/lib/domain/wms/alignment-dry-run'
import { createHash, randomUUID } from 'crypto'
import { resolveCronMaxGap } from '@/lib/cron-rate-limit'
import { getAllCronJobs } from '@/lib/cron-registry'
import { resolveCronEnablement } from '@/lib/domain/settings/cron-enablement'
import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { describeInFlightHolds, describeUnlinkedHolds, loadInFlightDispatch, orderIdsStillUnlinked } from '@/lib/connectors/mintsoft/sync/in-flight-dispatch'
import { recordWmsMutationEvent } from '@/lib/domain/wms/mutation-audit'
import { classifyUnresolvedWmsSku } from '@/lib/domain/wms/stock-sync-helpers'
import { createCostLayer } from '@/lib/cost-layers'
import { recreateTransferCostLayersFromSnapshotSlice } from '@/lib/domain/inventory/transfer-cost-layer-recreation'
import { notify } from '@/lib/notifications'
import { recordStockDifferencesAndAlert, type StockDifference } from '@/lib/connectors/mintsoft/sync/stock-alerts'
import { getWmsConnector } from '@/lib/connectors/wms/registry'
import {
  alignDownEvidenceWindowMinutes,
  collectMissingInWmsCandidates,
  consolidateMintsoftStockLines,
  hasMintsoftThresholdBreach,
  mintsoftAlignDownReasonState,
  evaluateAlignDownBreaker,
  resolveAlignDownBreakerLimits,
  resolveAlignDownDailyCap,
  evaluateAlignDownDailyCap,
  ALIGN_DOWN_DAILY_CAP_WINDOW_MS,
  longUnlinkedHolds,
  describeLongUnlinkedBlock,
  type AlignDownBreakerVerdict,
  mintsoftAlignDownIdempotencyToken,
  adjustmentPostingWouldBeRefused,
  planMintsoftAlignDown,
  planMintsoftAlignmentAllocations,
  parseMintsoftThresholds,
} from './stock-sync-helpers'
import { applyStockAdjustment } from '@/lib/domain/inventory/stock-adjustment-apply'
import { recordRefusedAction, resolveRefusedActions, REFUSED_ACTION_ENTITY_SALES_ORDER } from '@/lib/domain/refused-actions'
import {
  isTransferUsableForWmsReceipt,
  remainingCostableSnapshotQty,
  sliceTransferSnapshotForReceipt,
  WMS_RECEIPT_QTY_EPSILON,
  WMS_RECEIPT_USABLE_TRANSFER_STATUSES,
} from '@/lib/domain/wms/asn-reconciliation'
import {
  loadTransferLineLandedQty,
  requireLandedQty,
  resolveTransferLineResidualQty,
  resolveWmsAsnLineResidualQty,
  transferLineOutstandingQty,
  type TransferLineResidualQty,
  type WmsAsnLineResidualQty,
} from '@/lib/domain/inventory/transfer-landed-quantity'
import { validatePurchaseOrderStatusTransition } from '@/lib/domain/workflows/action-guards'
import {
  derivePurchaseOrderReceiptStatus,
  purchaseOrderOrderedGoodsIn,
  isPurchaseOrderUsableForWmsReceipt,
  loadPurchaseOrderLineLandedQty,
  loadPurchaseOrderLineOutstandingQty,
  requirePoLineLandedQty,
  requirePoLineOutstandingQty,
  purchaseOrderLineRemainder,
  type PurchaseOrderLineRemainder,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import {
  buildStockMovementValueFields,
  buildStockMovementValueFieldsFromTotal,
} from '@/lib/domain/inventory/stock-movement-value'
import {
  lockPurchaseOrdersWithCostRows,
  lockStockTransfers,
  lockWmsAsnLineMaps,
  lockWmsAsnMaps,
} from '@/lib/domain/wms/transfer-asn-lock-order'
import { addMoney, multiplyMoney, roundQuantity, toDecimal } from '@/lib/domain/math/decimal'
import { enqueueStockSync } from '@/lib/shopping'
// o3d-6nd55: the align-up path credits PO-backed stock and lays a FIFO cost layer, so it is a
// RECEIPT writer and owes the same journal, the same transit subledger row and — above all — the
// same COST DEFINITION as the other two (the manual receipt in app/actions/purchase-orders.ts and
// the WMS book-in in lib/connectors/mintsoft/sync/booked-in-service.ts).
import { classifyStockEnqueueFailure, type StockEnqueueOutcome } from '@/lib/domain/integrations/stock-enqueue-failure'
import {
  getAccountingSettings,
  accountingPostingVerdictForChart,
  getAccountingSettingsFor,
  getActiveAccountingConnectorId,
  queueAccountingSyncTx,
  readStockReceiptAccountsTx,
  type StockReceiptAccounts,
} from '@/lib/accounting'
import { accountingPayloadKey } from '@/lib/accounting/payload-key'
import { recordTransitSubledgerMovement } from '@/lib/domain/accounting/transit-subledger-movement'
import { recordGrirReceipt } from '@/lib/domain/accounting/grir-subledger-movement'
import { purchaseFxOrderHasHistory, reconcilePurchaseBillFx, reportPurchaseFxVarianceNotQueued, type PurchaseBillFxReconcileResult } from '@/lib/domain/purchasing/purchase-bill-fx'
import {
  NO_PREPAYMENT_CHECKS, isPurchaseFxRefusalError, markPurchaseFxLockUsed, preparePurchaseReceiptFx, purchaseFxLayerFields, reportPurchaseFxFallback,
  resolveReceiptFxValuation, newPurchaseFxSweepMemo,
  type PrepaymentChecks, type PurchaseFxSweepMemo, type ReceiptFxValuation,
} from '@/lib/domain/purchasing/purchase-receipt-fx'
import { isPurchaseEventFxEnabled } from '@/lib/domain/purchasing/purchase-event-fx-settings'
import { isMissingFxRateError } from '@/lib/currencies/fx-lookup'
import {
  CONTRIBUTING_LANDED_COST_LINK_WHERE,
  computeLandedCostForPendingLines,
} from '@/lib/domain/purchasing/landed-cost-service'
import { headerDiscountFactorForPo, unabsorbedBaseForQty, type LandedAllocationFloor } from '@/lib/domain/purchasing/landed-cost-allocation'
import { logFlooredLandedCredit } from '@/lib/domain/purchasing/landed-cost-floor-activity'
import type { FlooredLandedCreditEntry } from '@/lib/domain/purchasing/landed-cost-floor-text'
import { businessDateYmd } from '@/lib/business-date'
import { lockAccountingMappingSelection } from '@/lib/integration-plugin-selection-lock'
import { mintsoftAsnCreateShadowNotice } from '@/lib/connectors/mintsoft/producer-seam'

/**
 * Codex P2 (6oyu.1): an applied alignment changes IMS on-hand, so the storefront
 * sync must be enqueued like every other stock mutation — otherwise WooCommerce
 * keeps advertising the pre-alignment quantity until an unrelated event syncs it
 * (for align-down that re-opens the oversell window the correction just closed).
 * Best-effort post-commit: a failure is surfaced as a WARNING, never thrown.
 */
async function enqueueAlignmentStockSync(binding: SyncBinding, productId: string, sku: string): Promise<StockEnqueueOutcome> {
  // SO-to-PO pegging: units the alignment just landed on a purchase-order line go to the order pegged to it first. Best-effort,
  // IMS-internal; a no-op for a product nothing is pegged on.
  const { allocatePeggedOrdersForProducts } = await import('@/lib/fulfillment/peg-allocator')
  const pegPass = await allocatePeggedOrdersForProducts([productId], { source: 'wms_alignment', referenceId: binding.id, referenceLabel: 'WMS stock alignment' })
  if (pegPass.errors > 0) console.error(`[peg-pass] ${pegPass.errors} pegged order(s) failed to allocate after the WMS alignment (each is in the activity log; the reallocation sweep retries)`)
  try {
    await enqueueStockSync([productId], 'IMS_CHANGE')
    return 'ok'
  } catch (error) {
    console.error(error)
    try {
      await logActivity({
        entityType: 'SYNC',
        entityId: binding.id,
        tag: 'sync',
        action: 'mintsoft_alignment_stock_sync_enqueue_failed',
        description: `Storefront stock sync enqueue failed after Mintsoft alignment for ${sku}; store stock may be stale until the next sync: ${error instanceof Error ? error.message : String(error)}`,
        level: 'WARNING',
        resolveUser: false,
      })
    } catch (logError) {
      console.error(logError)
    }
    // Counted by the caller into the sweep's result (`stockEnqueueFailures`): the store may keep advertising the pre-alignment quantity.
    return classifyStockEnqueueFailure(error)
  }
}

type SyncBinding = {
  id: string
  connector: string
  active: boolean
  externalWarehouseId: string
  connectionId: string
  stockSyncMode: 'DISABLED' | 'NOTIFICATION_ONLY' | 'ALIGN_TO_WMS'
  syncFrequencyMinutes: number
  discrepancyThresholds: Prisma.JsonValue | null
  reportRecipients: string[]
  alignmentConfirmedAt: Date | null
  alignDownReasonId: string | null
  warehouseId: string
  lastStockSyncAt: Date | null
  connection: {
    active: boolean
  }
  warehouse: {
    id: string
    code: string
    name: string
  }
}

type SyncSummary = {
  externalWarehouseId: string
  /** Stamped so dry-run evidence can be matched to the connection it ran against. */
  connectionId: string
  /** Stamped so dry-run evidence can be matched to the write-off thresholds it ran under (alignmentThresholdsKey). */
  thresholdsKey?: string
  thresholdBreaches: number
  notifiedUsers: number
  dryRun?: boolean
  alignmentCorrections?: number
  alignmentPreviews?: number
  /** PRESENT ONLY WHEN THE RUN RE-ARMED ALIGN-DOWN FOR A SCHEDULE REASON (previous run too old, or the cron schedule unreadable): why. */
  alignDownRearm?: { reason: string; scheduleUnreadable?: true }
  /** PRESENT ONLY WHEN THE PER-RUN ALIGN-DOWN CIRCUIT BREAKER TRIPPED: every align-down of the run was held. */
  alignDownBreaker?: { tripped: true; candidateCount: number; totalValue: number; reason: string; candidateKey: string; limitsKey: string }
}

const STALE_RUNNING_STOCK_SYNC_MS = 3 * 60 * 1000
const STOCK_SYNC_HEARTBEAT_INTERVAL = 30 * 1000

type RunningStockSyncSummary = {
  externalWarehouseId: string
  bindingId: string
  leaseToken: string
  heartbeatAt: string
}

export type MintsoftStockSyncResult = {
  bindingId: string
  warehouseId: string
  warehouseCode: string
  jobId: string | null
  status: 'SKIPPED' | 'SUCCEEDED' | 'PARTIAL' | 'FAILED'
  totalChecked: number
  matched: number
  mismatched: number
  corrected: number
  skipped: number
  errors: number
  notifiedUsers: number
  dryRun?: boolean
  alignmentPreviews?: number
  /** PRESENT ONLY WHEN NON-ZERO: storefront stock enqueues that failed after an applied alignment (the store may keep advertising the old quantity). */
  stockEnqueueFailures?: number
  /** PRESENT ONLY WHEN NON-ZERO: those the outbound-write hold refused. */
  stockEnqueueHeld?: number
  skippedReason?: string
}

/**
 * o3d-jwa8m F5: the value a FIFO removal of `qty` would book, read WITHOUT consuming (same order as consumeFifoLayers: receivedAt, id).
 * Used only to tell whether the removal is worth zero to the penny (then applyStockAdjustment would not refuse for a missing inventory account).
 */
async function estimateFifoRemovalValue(client: Pick<typeof db, 'costLayer'>, productId: string, warehouseId: string, qty: number) {
  const layers = await client.costLayer.findMany({
    where: { productId, warehouseId, remainingQty: { gt: 0 } },
    orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
    select: { remainingQty: true, unitCostBase: true },
  })
  let remaining = toDecimal(qty)
  let total = toDecimal(0)
  for (const layer of layers) {
    if (remaining.lte(0)) break
    const layerRemaining = toDecimal(layer.remainingQty)
    const take = layerRemaining.lt(remaining) ? layerRemaining : remaining
    total = addMoney(total, multiplyMoney(take, toDecimal(layer.unitCostBase)))
    remaining = remaining.minus(take)
  }
  return total
}

function formatQuantity(value: number): string {
  const rounded = value.toFixed(4)
  return rounded.replace(/\.?0+$/, '')
}

function buildDiscrepancyWhere(binding: SyncBinding, category: string, productId: string | null, sku: string) {
  return {
    connector: 'mintsoft',
    warehouseId: binding.warehouseId,
    category: category as never,
    status: 'OPEN' as const,
    ...(productId ? { productId } : { productId: null, sku }),
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
}

async function getSyncBinding(bindingId: string): Promise<SyncBinding | null> {
  return db.externalWmsBinding.findFirst({
    where: {
      id: bindingId,
      connector: 'mintsoft',
    },
    select: {
      id: true,
      connector: true,
      active: true,
      externalWarehouseId: true,
      connectionId: true,
      stockSyncMode: true,
      syncFrequencyMinutes: true,
      discrepancyThresholds: true,
      reportRecipients: true,
      alignmentConfirmedAt: true,
      alignDownReasonId: true,
      warehouseId: true,
      lastStockSyncAt: true,
      connection: {
        select: {
          active: true,
        },
      },
      warehouse: {
        select: {
          id: true,
          code: true,
          name: true,
        },
      },
    },
  }) as Promise<SyncBinding | null>
}

type StockSyncReservation =
  | {
    binding: null
    jobId: null
    skippedReason: string
  }
  | {
    binding: SyncBinding
    jobId: string | null
    leaseToken?: string
    /** When the reserved job started (set with `leaseToken`). */
    startedAt?: Date
    skippedReason?: string
  }

function parseRunningHeartbeat(summary: Prisma.JsonValue | null | undefined): Date | null {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null
  const value = summary.heartbeatAt
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed : null
}

function parseRunningLeaseToken(summary: Prisma.JsonValue | null | undefined): string | null {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null
  const value = summary.leaseToken
  return typeof value === 'string' && value.trim() ? value : null
}

function buildRunningStockSyncSummary(binding: SyncBinding, leaseToken: string, heartbeatAt: Date): RunningStockSyncSummary {
  return {
    externalWarehouseId: binding.externalWarehouseId,
    bindingId: binding.id,
    leaseToken,
    heartbeatAt: heartbeatAt.toISOString(),
  }
}

async function heartbeatStockSyncJob(jobId: string, binding: SyncBinding, leaseToken: string): Promise<boolean> {
  const heartbeatAt = new Date()
  const updated = await db.wmsSyncJob.updateMany({
    where: {
      id: jobId,
      status: 'RUNNING',
      AND: [
        { summary: { path: ['leaseToken'], equals: leaseToken } },
      ],
    },
    data: {
      summary: buildRunningStockSyncSummary(binding, leaseToken, heartbeatAt) as Prisma.InputJsonValue,
    },
  })

  return updated.count === 1
}

/**
 * A stock sync that is running for this IMS warehouse RIGHT NOW: RUNNING and still heartbeating (a job
 * whose heartbeat is older than the reclaim window is dead and does not count — the reservation reclaims
 * it the same way). Used to refuse re-pointing a binding underneath a run that keeps its start-time
 * snapshot of the pairing and the dry-run flag.
 */
export async function findLiveStockSyncForWarehouse(
  client: { wmsSyncJob: { findFirst: typeof db.wmsSyncJob.findFirst } },
  warehouseId: string,
): Promise<{ id: string } | null> {
  const running = await client.wmsSyncJob.findFirst({
    where: { connector: 'mintsoft', type: 'STOCK_SYNC', warehouseId, status: 'RUNNING' },
    select: { id: true, startedAt: true, summary: true },
    orderBy: { startedAt: 'desc' },
  })
  if (!running) return null
  const lastHeartbeatAt = parseRunningHeartbeat(running.summary) ?? running.startedAt
  return lastHeartbeatAt < new Date(Date.now() - STALE_RUNNING_STOCK_SYNC_MS) ? null : { id: running.id }
}

async function reserveStockSyncJob(
  bindingId: string,
  triggeredBy: string,
): Promise<StockSyncReservation> {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM external_wms_bindings WHERE id = ${bindingId} FOR UPDATE`

    const binding = await tx.externalWmsBinding.findFirst({
      where: {
        id: bindingId,
        connector: 'mintsoft',
      },
      select: {
        id: true,
        connector: true,
        active: true,
        externalWarehouseId: true,
        connectionId: true,
        stockSyncMode: true,
        syncFrequencyMinutes: true,
        discrepancyThresholds: true,
        reportRecipients: true,
        alignmentConfirmedAt: true,
        alignDownReasonId: true,
        warehouseId: true,
        lastStockSyncAt: true,
        connection: {
          select: {
            active: true,
          },
        },
        warehouse: {
          select: {
            id: true,
            code: true,
            name: true,
          },
        },
      },
    }) as SyncBinding | null

    if (!binding) {
      return {
        binding: null,
        jobId: null,
        skippedReason: 'Binding not found',
      } satisfies StockSyncReservation
    }

    if (!binding.active || !binding.connection.active || binding.stockSyncMode === 'DISABLED') {
      return {
        binding,
        jobId: null,
        skippedReason: !binding.active
          ? 'Binding inactive'
          : !binding.connection.active
            ? 'Connection inactive'
            : 'Stock sync disabled',
      } satisfies StockSyncReservation
    }

    const runningJob = await tx.wmsSyncJob.findFirst({
      where: {
        connector: 'mintsoft',
        type: 'STOCK_SYNC',
        warehouseId: binding.warehouseId,
        status: 'RUNNING',
      },
      select: {
        id: true,
        startedAt: true,
        summary: true,
      },
      orderBy: { startedAt: 'desc' },
    })

    if (runningJob) {
      const observedHeartbeatAt = parseRunningHeartbeat(runningJob.summary)
      const lastHeartbeatAt = observedHeartbeatAt ?? runningJob.startedAt
      const observedLeaseToken = parseRunningLeaseToken(runningJob.summary)
      const staleBefore = new Date(Date.now() - STALE_RUNNING_STOCK_SYNC_MS)
      if (lastHeartbeatAt < staleBefore) {
        if (!observedLeaseToken || !observedHeartbeatAt) {
          return {
            binding,
            jobId: runningJob.id,
            skippedReason: 'Stock sync already running for this binding; legacy lease metadata prevents safe reclaim',
          } satisfies StockSyncReservation
        }

        const fenceAnd: Prisma.WmsSyncJobWhereInput[] = []
        fenceAnd.push({ summary: { path: ['leaseToken'], equals: observedLeaseToken } })
        fenceAnd.push({ summary: { path: ['heartbeatAt'], equals: observedHeartbeatAt.toISOString() } })
        const reclaimed = await tx.wmsSyncJob.updateMany({
          where: {
            id: runningJob.id,
            status: 'RUNNING',
            AND: fenceAnd,
          },
          data: {
            status: 'FAILED',
            finishedAt: new Date(),
            errors: 1,
            summary: {
              externalWarehouseId: binding.externalWarehouseId,
              bindingId: binding.id,
              staleRecoveredAt: new Date().toISOString(),
              staleStartedAt: runningJob.startedAt.toISOString(),
              staleHeartbeatAt: lastHeartbeatAt.toISOString(),
              staleLeaseToken: observedLeaseToken,
            } satisfies Prisma.InputJsonObject,
          },
        })

        if (reclaimed.count === 0) {
          return {
            binding,
            jobId: runningJob.id,
            skippedReason: 'Stock sync already running for this binding',
          } satisfies StockSyncReservation
        }
      } else {
        return {
          binding,
          jobId: runningJob.id,
          skippedReason: 'Stock sync already running for this binding',
        } satisfies StockSyncReservation
      }
    }

    const leaseToken = randomUUID()
    const heartbeatAt = new Date()
    const job = await tx.wmsSyncJob.create({
      data: {
        connector: 'mintsoft',
        type: 'STOCK_SYNC',
        status: 'RUNNING',
        warehouseId: binding.warehouseId,
        startedAt: heartbeatAt,
        triggeredBy,
        summary: buildRunningStockSyncSummary(binding, leaseToken, heartbeatAt) as Prisma.InputJsonValue,
      },
      select: { id: true },
    })

    return {
      binding,
      jobId: job.id,
      leaseToken,
      startedAt: heartbeatAt,
    } satisfies StockSyncReservation
  })
}

async function upsertDiscrepancy(params: {
  binding: SyncBinding
  category: 'MISSING_IN_WMS' | 'MISSING_IN_IMS' | 'UNMAPPED_SKU' | 'QTY_MISMATCH' | 'RECEIPT_TIMING_CONFLICT'
  productId: string | null
  sku: string
  imsValue: string | null
  wmsValue: string | null
  delta: number | null
  message: string | null
}) {
  const where = buildDiscrepancyWhere(params.binding, params.category, params.productId, params.sku)
  const now = new Date()

  const updated = await db.wmsStockDiscrepancy.updateMany({
    where,
    data: {
      imsValue: params.imsValue,
      wmsValue: params.wmsValue,
      delta: params.delta,
      message: params.message,
      lastSeenAt: now,
      detectionCount: {
        increment: 1,
      },
      resolvedAt: null,
      resolvedBy: null,
      resolvedNote: null,
    },
  })
  if (updated.count > 0) {
    return
  }

  try {
    await db.wmsStockDiscrepancy.create({
      data: {
        connector: 'mintsoft',
        warehouseId: params.binding.warehouseId,
        productId: params.productId,
        sku: params.sku,
        category: params.category,
        status: 'OPEN',
        imsValue: params.imsValue,
        wmsValue: params.wmsValue,
        delta: params.delta,
        message: params.message,
        firstSeenAt: now,
        lastSeenAt: now,
      },
    })
    return
  } catch (error) {
    if (!isUniqueConstraintError(error)) {
      throw error
    }
  }

  await db.wmsStockDiscrepancy.updateMany({
    where,
    data: {
      imsValue: params.imsValue,
      wmsValue: params.wmsValue,
      delta: params.delta,
      message: params.message,
      lastSeenAt: now,
      detectionCount: {
        increment: 1,
      },
      resolvedAt: null,
      resolvedBy: null,
      resolvedNote: null,
    },
  })
}

/** A shortfall fully covered by units Mintsoft has despatched and IMS has not yet recorded as shipped is timing, not missing stock. */
async function describeDespatchInFlight(binding: SyncBinding, productId: string, delta: number, runStartedAt: Date): Promise<string | null> {
  if (delta >= 0) return null
  // Only a reason to hold the alert back: a failed lookup must not fail the line or the run.
  try {
    const { holds } = await loadInFlightDispatch(db, { productId, warehouseId: binding.warehouseId, now: new Date(), runStartedAt })
    const despatched = holds.filter((hold) => hold.reason === 'despatched_at_wms')
    const units = despatched.reduce((sum, hold) => sum + hold.qty, 0)
    return units >= -delta ? `Despatched at Mintsoft and not yet shipped in IMS: ${describeInFlightHolds(despatched)}` : null
  } catch (error) {
    console.error(error)
    return null
  }
}

/** Why a row is not compared; written on the open discrepancy rows it closes. */
const NOT_COMPARED_NOTES = {
  BUNDLE_NOT_COMPARED: 'Closed by Mintsoft stock sync: a Mintsoft bundle is not compared, its quantity is derived from its components.',
  NON_INVENTORY_NOT_COMPARED: 'Closed by Mintsoft stock sync: a non-inventory product is not compared.',
  UNKNOWN_SKU_WITHOUT_STOCK: 'Closed by Mintsoft stock sync: the SKU is not in IMS and Mintsoft holds none of it.',
} as const

async function resolveOpenDiscrepancies(binding: SyncBinding, productId: string | null, sku: string, note = 'Resolved by Mintsoft stock sync') {
  const now = new Date()

  await db.wmsStockDiscrepancy.updateMany({
    where: {
      connector: 'mintsoft',
      warehouseId: binding.warehouseId,
      status: 'OPEN',
      OR: [
        ...(productId ? [{ productId }] : []),
        { sku },
      ],
      category: {
        in: ['MISSING_IN_WMS', 'MISSING_IN_IMS', 'UNMAPPED_SKU', 'QTY_MISMATCH', 'RECEIPT_TIMING_CONFLICT'],
      },
    },
    data: {
      status: 'RESOLVED',
      resolvedAt: now,
      resolvedNote: note,
    },
  })
}

/** OUTSTANDING on a PO line is `qty - LANDED` (alignment lands units without writing qtyReceived); an order that expects nothing more (CANCELLED, CLOSED) has none. */
async function outstandingPurchaseLineQty(lineId: string): Promise<number> {
  const poLine = await db.purchaseOrderLine.findUnique({
    where: { id: lineId },
    select: { id: true, qty: true, qtyReceived: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true, po: { select: { status: true } } },
  })
  if (!poLine) return 0
  return requirePoLineOutstandingQty(
    await loadPurchaseOrderLineOutstandingQty(db, [{ id: poLine.id, qty: poLine.qty, qtyReopened: poLine.qtyReopened, qtyReplaced: poLine.qtyReplaced, qtyClosedShort: poLine.qtyClosedShort, qtyClosedBilled: poLine.qtyClosedBilled, qtyReceived: poLine.qtyReceived, poStatus: poLine.po.status }]),
    poLine.id,
  ).ordinary.toNumber()
}

/** OUTSTANDING on a transfer line, on the same rules: `qty - LANDED`, and none unless the transfer is one an ASN receipt may still be booked against. */
async function outstandingTransferLineQty(lineId: string): Promise<number> {
  const line = await db.stockTransferLine.findUnique({
    where: { id: lineId },
    select: { id: true, qty: true, qtyReceived: true, transfer: { select: { status: true } } },
  })
  if (!line || !isTransferUsableForWmsReceipt(line.transfer.status)) return 0
  const landed = requireLandedQty(await loadTransferLineLandedQty(db, [line]), line.id)
  return transferLineOutstandingQty(line.qty, landed).toNumber()
}

// Exported for tests/concurrency/po-landed-quantity.concurrent.test.ts (o3d-papk A8): it is the align-down
// receipt-timing guard and is otherwise reachable only through a sweep that calls the live Mintsoft API.
export async function detectReceiptTimingConflict(
  binding: SyncBinding,
  productId: string,
  delta: number,
): Promise<string | null> {
  if (delta <= 0) return null

  const candidates = await db.wmsAsnLineMap.findMany({
    where: {
      productId,
      asn: {
        connector: 'mintsoft',
        warehouseId: binding.warehouseId,
        closedAt: null,
      },
    },
    select: {
      sourceType: true,
      sourceLineId: true,
      expectedQty: true,
      lastProcessedReceivedQty: true,
      asn: {
        select: {
          externalAsnId: true,
        },
      },
    },
    take: 10,
  })

  for (const candidate of candidates) {
    // A transfer ASN is receipt timing exactly as a PO ASN is: the warehouse books the units in before IMS receives them. (The align-down side,
    // getOpenAsnPendingQty, already counts both.)
    const outstandingReceipt = candidate.sourceType === 'STOCK_TRANSFER_LINE'
      ? await outstandingTransferLineQty(candidate.sourceLineId)
      : await outstandingPurchaseLineQty(candidate.sourceLineId)
    // A transfer line can receive no more than it still has outstanding, whatever the ASN's own figure says.
    const asnRemaining = Number(candidate.expectedQty) - Number(candidate.lastProcessedReceivedQty)
    const remainingExpected = candidate.sourceType === 'STOCK_TRANSFER_LINE' ? Math.min(asnRemaining, outstandingReceipt) : asnRemaining
    if (outstandingReceipt > 0 && remainingExpected > 0 && delta <= remainingExpected) {
      return `Open ASN ${candidate.asn.externalAsnId} still has ${formatQuantity(remainingExpected)} pending receipt`
    }
  }

  return null
}

type AlignmentCandidateLine = {
  id: string
  sourceType: 'PURCHASE_ORDER_LINE' | 'STOCK_TRANSFER_LINE'
  sourceLineId: string
  productId: string
  sku: string
  /**
   * ASN SCOPE: how much room THIS ASN row itself still has (6oyu.19 Codex r7 HIGH-2).
   * Separately branded from the line-scope residue below so the two cannot be
   * swapped — round 6 subtracted the line-wide figure from each ASN row and
   * under-allocated every ASN after the first on a multi-ASN transfer line.
   */
  asnResidualQty: WmsAsnLineResidualQty
  /** Parent transfer id for a STOCK_TRANSFER_LINE candidate; null for a PO line. */
  transferId: string | null
  /**
   * Parent purchase-order id for a PURCHASE_ORDER_LINE candidate; null for a transfer line
   * (o3d-6nd55 r2). Carried on the candidate so the cost read can be taken under a lock on that
   * order's cost rows instead of discovering the parent from inside the allocation loop, which is
   * after every lock has been taken and too late to add one.
   */
  purchaseOrderId: string | null
  asn: {
    externalAsnId: string
    createdAt: Date
  }
}

/** An ASN row that exists but must NOT be aligned against, and why. */
type RefusedAlignmentCandidate = {
  asnLineMapId: string
  externalAsnId: string
  reason: string
  /**
   * Which kind of parent an `unusable` refusal is about, so the operator-facing status sentence names the
   * right one (o3d-papk). Absent means a transfer.
   */
  parent?: 'purchase_order'
  /**
   * `unusable` — the ASN line cannot be used at all (its transfer is gone or is not
   * in a status that may bring units to rest).
   * `capped` — it is usable, but for less than its outstanding quantity, because the
   * dispatch snapshot cannot cost the rest (Codex round-8 HIGH-1). The distinction
   * matters to the operator-facing reason: only the first is about transfer status.
   * `raced` — the row (or its parent) was committed after this transaction took its
   * locks, so nothing this pass could read about it is covered by a lock. Nothing is
   * wrong with it; it simply belongs to the next sweep (Codex round-10 HIGH-1).
   */
  kind: 'unusable' | 'capped' | 'raced'
}

/**
 * The rows this transaction actually HOLDS, handed to the re-read so it can refuse
 * everything else (6oyu.19, Codex round-10 HIGH-1).
 *
 * WHY THE RE-READ NEEDS THIS AT ALL. Locking is done from a discovery read, so the
 * lock set is a set of ids chosen before the locks existed. The re-read that follows
 * runs at READ COMMITTED against the whole table and therefore sees rows committed
 * in between — for which this transaction holds nothing. Acting on one is acting on
 * an unlocked row: a concurrent book-in can move its counters between this read and
 * the stock write below, and the same units get booked twice.
 */
type AlignmentLockSet = {
  /** `stock_transfers` rows held FOR UPDATE (step 2a of the global order). */
  transferIds: ReadonlySet<string>
  /**
   * `purchase_orders` rows held FOR UPDATE (step 2b), together with their
   * `purchase_order_lines` and `freight_cost_lines` (steps 2c/2d) — o3d-6nd55 r2.
   *
   * A PO-backed candidate whose parent is absent here is refused as `raced`, exactly as a
   * transfer-backed candidate whose parent transfer is absent is. The reason is the same and it is not
   * about status: the cost this path is about to turn into a cost layer and a journal is read from
   * that order's rows, so an order this transaction does not hold is an order whose costs are still
   * moving. Round 1 of this issue read them with no lock at all.
   */
  purchaseOrderIds: ReadonlySet<string>
  /**
   * `wms_asn_line_maps` rows held FOR UPDATE (step 4 of the global order).
   *
   * THIS IS DISCOVERY'S WHOLE ROW SET, NOT THE USABLE SLICE OF IT (6oyu.19, Codex
   * round-13 MEDIUM-1). The caller locks every row the discovery read RETURNED —
   * candidates and refused rows alike — so membership here answers one question and
   * only one: *did this row exist when the plan was discovered?* That is a fact about
   * row identity, it cannot change under this transaction, and it is exactly the
   * moved-versus-unusable distinction the `raced` refusal needs.
   *
   * WHY IT USED TO BE THE CANDIDATES ONLY, AND WHY THAT WAS A BUG. Rounds 10-12
   * locked `discovery.candidates`, so a row discovery had already REFUSED — almost
   * always a cancelled parent — was absent from this set for a reason that had
   * nothing to do with racing. The re-read then relabelled it `raced`, and round 11's
   * terminal guard rejected the whole plan on the strength of it. Nothing closes a
   * cancelled transfer's ASN, so that row never goes away: one cancelled transfer
   * beside a healthy candidate for the same SKU turned "defer this sweep" into
   * "defer for ever". Locking the refused rows too carries discovery's own refusal
   * forward — the row comes back through the re-read and is refused again, under a
   * lock, by the same stable predicate — instead of re-deriving a different answer
   * from its absence.
   */
  asnLineMapIds: ReadonlySet<string>
}

type AlignmentCandidateSet = {
  candidates: AlignmentCandidateLine[]
  /**
   * LINE SCOPE: residue of every transfer line the usable candidates draw from,
   * keyed by transfer-line id. The planner applies this as a second cap, shared
   * across the line's open ASN rows.
   */
  transferLineResiduals: Map<string, TransferLineResidualQty>
  /**
   * LINE SCOPE for purchase orders (o3d-papk): residue of every PO line the usable PO candidates draw from,
   * keyed by PO-line id; the planner's second cap for them, shared across the line's open ASN rows.
   */
  purchaseLineResiduals: Map<string, PurchaseOrderLineRemainder>
  /**
   * Every parent transfer of every transfer-backed ASN row seen — INCLUDING the
   * refused ones — so the caller knows which `stock_transfers` rows to lock at step
   * 2. Refused ones are in deliberately: a status read before the lock is exactly
   * the fact the lock is being taken to settle, so filtering by it first would
   * choose the lock set from the answer the lock is meant to produce.
   */
  parentTransferIds: string[]
  /**
   * Every parent purchase order of every PO-backed ASN row seen — INCLUDING the refused ones, for the
   * same reason `parentTransferIds` includes them — so the caller can take steps 2b-2d before it
   * re-reads (o3d-6nd55 r2).
   */
  parentPurchaseOrderIds: string[]
  /**
   * Every FREIGHT purchase order linked to one of those parents, so steps 2c/2d cover the freight
   * cost lines too (o3d-6nd55 r2). A freight order's `freight_cost_lines` hang off the FREIGHT order,
   * so locking only the primary would leave half of `computeGrossUnitCostBaseByLine`'s inputs
   * unlocked.
   *
   * Collected through `CONTRIBUTING_LANDED_COST_LINK_WHERE`, the same predicate the cost read uses, so
   * the set of orders locked and the set of orders read are one decision. A CANCELLED freight order
   * contributes nothing, so it is neither read nor locked; what stops it being cancelled *after* this
   * read is the lock on the PRIMARY order's row, which cancellation updates.
   */
  linkedFreightPurchaseOrderIds: string[]
  /**
   * Every `wms_asn_maps` header the discovered rows sit on, so the caller can take
   * step 3 of the global lock order before it re-reads (6oyu.19, Codex round-11
   * MEDIUM-1). The `closedAt: null` predicate below is a fact about THIS row, and
   * three paths move it — see the header note above `getAlignmentCandidateLines`.
   * Refused rows are in for the same reason `parentTransferIds` includes them: a
   * status or a `closedAt` read BEFORE the lock is exactly what the lock settles.
   */
  asnMapIds: string[]
  /**
   * EVERY `wms_asn_line_maps` row this read returned — candidates AND refused rows —
   * in the order the query produced them, so the caller's step-4 lock can cover
   * discovery's whole row set (6oyu.19, Codex round-13 MEDIUM-1). See
   * `AlignmentLockSet.asnLineMapIds` for why the usable slice was the wrong set to
   * lock. Refused rows are in for the same reason `parentTransferIds` and
   * `asnMapIds` include them: the facts that refused them were read BEFORE the lock,
   * and re-reading them under one is the whole point of the second pass.
   */
  discoveredLineIds: string[]
  refused: RefusedAlignmentCandidate[]
}

/**
 * An ASN header that EXISTS at the warehouse, as far as this system can know: not a placeholder that was never
 * sent. A `CREATE_PENDING` row with `remoteCreateAttemptedAt` still null is an unclaimed local reservation (a
 * failed or never-attempted push leaves one): no request was ever made, so Mintsoft has no such ASN and a rise
 * in its stock cannot be that ASN arriving. Crediting it would put units against an ASN the warehouse has never
 * heard of. A `CREATE_PENDING` row that WAS claimed before stays in, because the creator demotes a stale
 * `CREATE_IN_FLIGHT` row back to `CREATE_PENDING` when its push may have been accepted but not verified (the
 * same reading lib/domain/wms/po-receipt-asn-guard.ts applies), and `CREATE_IN_FLIGHT` stays in for the same
 * reason. Evaluated in the candidate query, i.e. after the step-3 header lock on the re-read, so a claim that
 * lands between discovery and the lock is seen.
 */
const ASN_SENT_TO_WAREHOUSE_WHERE = {
  NOT: { status: 'CREATE_PENDING', remoteCreateAttemptedAt: null },
} satisfies Prisma.WmsAsnMapWhereInput

/**
 * The open ASN lines that may absorb a positive Mintsoft delta for this product.
 *
 * PARENT STATUS IS PART OF USABILITY (6oyu.19, Codex round-7 HIGH-1). Cancelling a
 * dispatch restores the whole line and its cost layers to the SOURCE and leaves the
 * transfer's ASN OPEN — nothing closes it. Without this check a later automatic
 * align-up used the cancelled line, added stock at the DESTINATION and created a
 * second replacement layer linked to the same source layer, so one later landed-cost
 * revaluation propagated into both live layers and double-posted the inventory
 * reclassification. The predicate is the one the WMS webhook book-in has always
 * applied, shared from lib/domain/wms/asn-reconciliation so the two agree.
 *
 * `locks`, when supplied, is what this transaction HOLDS, and the read becomes a
 * re-read: it may return only rows this transaction can still be sure of.
 *
 *   · `asnLineMapIds` — the `wms_asn_line_maps` rows held FOR UPDATE. A row outside
 *     that set is refused however innocent it looks. It was committed after the
 *     locks were taken, so its counters are unlocked and a book-in may be moving
 *     them right now; planning against them books the same units twice (6oyu.19,
 *     Codex round-10 HIGH-1 — and round-8 HIGH-2, which said the same thing and was
 *     dropped when round 8 withdrew the whole locking layer instead of fixing it).
 *     This is the general form: it refuses a raced PURCHASE_ORDER-backed row, whose
 *     parent PO this path never locks, as readily as a transfer-backed one, and it
 *     needs no new lock to do it, so the global lock order is untouched.
 *   · `transferIds` — the `stock_transfers` rows held FOR UPDATE. A transfer-backed
 *     candidate whose parent is not in it is refused: its status could be changing
 *     underneath this read, and a cancellation that interleaves with an alignment is
 *     exactly the concurrent form of the same defect.
 *
 *     DEFENCE IN DEPTH, WITH NO CLAIM OF INDEPENDENT NECESSITY (6oyu.19, Codex
 *     round-11 LOW-1). Round 10's comment justified keeping this alongside the
 *     row-id check by saying a locked row `can be repointed by
 *     `createMintsoftTransferAsn` between the two reads`. THAT PATH DOES NOT EXIST.
 *     `createMintsoftTransferAsn` (app/actions/mintsoft-sync.ts:3900-3924) updates
 *     an existing `wms_asn_line_maps` row's `productId`, `sku` and `expectedQty`
 *     ONLY; lines that drop out are DELETED and replacements are CREATED with fresh
 *     cuids, which the row-id refusal above already catches. Verified, not recalled:
 *       $ grep -rn 'wmsAsnLineMap\.\(update\|updateMany\|upsert\)' --include=*.ts app lib
 *       → 9 sites (mintsoft-sync 2976/3299/3904/4227, stock-sync 1215,
 *         transfer-landed-quantity 280, booked-in-service 914/1158/1213); NOT ONE
 *         has `asnMapId` or `sourceLineId` in its `data:` payload, and there is no
 *         raw `UPDATE wms_asn_line_maps` anywhere. Both columns are write-once.
 *       $ grep -rn 'stockTransferLine\.\(update\|updateMany\|upsert\)' …
 *       → 4 sites (transfers 577/867/1062, booked-in-service 1137); none writes
 *         `transferId`. So a locked row's parent transfer is write-once too.
 *     What is left for this check is the one shape the id check cannot see: an ASN
 *     row whose `sourceLineId` did not RESOLVE at discovery (refused `unusable`, so
 *     its parent never entered the lock set) but resolves at the re-read. No current
 *     path creates a transfer line after the ASN row that references it, so this is
 *     a tripwire for a future one — kept because it costs a set lookup, NOT because
 *     anything today reaches it.
 *
 * WHY NOT LOCK THE MISSING PARENTS INSTEAD (the other half of the round-10 finding).
 * Locking `purchase_orders` here would be in-order and legal, but it would not close
 * this: a parent that does not exist at step 2 cannot be locked at step 2, so a row
 * created afterwards still arrives unlocked and the re-read still has to refuse it.
 * The refusal is therefore the whole fix for the RACED row and the parent lock would
 * be decoration — and every extra lock is contention plus a new pair to keep ordered.
 *
 * `wms_asn_maps` IS NOW LOCKED, AND ROUND 10'S REASON FOR NOT LOCKING IT WAS FALSE
 * (6oyu.19, Codex round-11 MEDIUM-1). That comment said `nothing in this codebase
 * ever sets closedAt, so the closedAt: null filter above cannot change under this
 * transaction`. It was asserted from memory and it was wrong the day it was written:
 *       $ grep -rn 'closedAt' --include=*.ts app lib | grep -v generated
 *       → THREE writers — lib/connectors/mintsoft/sync/booked-in-service.ts:1208 (the webhook
 *         book-in closes the header once every line is fully processed), and both
 *         ASN finalizers, app/actions/mintsoft-sync.ts:3294 and :4222 (a Mintsoft
 *         ASN that comes back already BOOKED_IN is stamped closed on creation).
 * So the `closedAt: null` predicate IS mutable while this transaction runs, and the
 * candidate set was resting on an unlocked row. The header is therefore taken at
 * step 3 of the global order (`lockWmsAsnMaps`, between the step-2 parents and the
 * step-4 line rows) before the re-read, which is where the predicate is evaluated.
 * The three writers all take the header before the line rows too, so the added lock
 * introduces no new pair: booked-in-service locks 2→3→4→5, and both finalizers
 * `SELECT id FROM wms_asn_maps … FOR UPDATE` (3255, 4183) before updating their line
 * rows.
 *
 * NO HEADER CHECK ACCOMPANIES THE HEADER LOCK, and that is deliberate rather than an
 * oversight. `asnMapId` is write-once (the grep above), so a row that survives the
 * row-id refusal necessarily still points at the header this transaction locked — a
 * `locks.asnMapIds.has(line.asnMapId)` test could not fail, and a guard that cannot
 * fail proves nothing. The LOCK is the fix; a check would be scenery.
 */
async function getAlignmentCandidateLines(
  tx: Prisma.TransactionClient,
  binding: SyncBinding,
  productId: string,
  locks?: AlignmentLockSet,
): Promise<AlignmentCandidateSet> {
  const lines = await tx.wmsAsnLineMap.findMany({
    where: {
      productId,
      asn: {
        connector: 'mintsoft',
        warehouseId: binding.warehouseId,
        closedAt: null,
        ...ASN_SENT_TO_WAREHOUSE_WHERE,
      },
      sourceType: {
        in: ['PURCHASE_ORDER_LINE', 'STOCK_TRANSFER_LINE'],
      },
    },
    select: {
      id: true,
      // The step-3 lock target (6oyu.19, Codex round-11 MEDIUM-1).
      asnMapId: true,
      sourceType: true,
      sourceLineId: true,
      productId: true,
      sku: true,
      expectedQty: true,
      qtyAccountedViaSnapshot: true,
      lastProcessedReceivedQty: true,
      asn: {
        select: {
          externalAsnId: true,
          createdAt: true,
          status: true,
          lastCallbackAt: true,
        },
      },
    },
    orderBy: [
      { asn: { createdAt: 'asc' } },
      { createdAt: 'asc' },
    ],
  })

  const transferLineIds = [...new Set(lines
    .filter((line) => line.sourceType === 'STOCK_TRANSFER_LINE')
    .map((line) => line.sourceLineId))]
  const transferLines = transferLineIds.length === 0
    ? []
    : await tx.stockTransferLine.findMany({
      where: { id: { in: transferLineIds } },
      select: {
        id: true,
        qty: true,
        qtyReceived: true,
        transferId: true,
        // The dispatch snapshot, because "outstanding on the line" is not the same
        // quantity as "still costable from the snapshot" and the plan must be capped
        // by BOTH (6oyu.19, Codex round-8 HIGH-1).
        costLayerSnapshot: true,
        transfer: { select: { reference: true, status: true } },
      },
    })
  const transferLineById = new Map(transferLines.map((line) => [line.id, line]))

  // o3d-6nd55 r2: THE PO-BACKED PARENTS, resolved HERE because the caller has to lock them at step 2b
  // and this is the only read that happens before step 2. One query for the whole candidate set, the
  // mirror of the transfer query above. `linkedFreightPurchaseOrderIds` uses the SAME predicate the
  // cost read uses (CONTRIBUTING_LANDED_COST_LINK_WHERE), so the orders locked and the orders read are
  // one decision rather than two.
  const purchaseLineIds = [...new Set(lines
    .filter((line) => line.sourceType === 'PURCHASE_ORDER_LINE')
    .map((line) => line.sourceLineId))]
  const purchaseLines = purchaseLineIds.length === 0
    ? []
    : await tx.purchaseOrderLine.findMany({
      where: { id: { in: purchaseLineIds } },
      select: {
        id: true,
        poId: true,
        qty: true,
        qtyReceived: true,
        qtyReopened: true,
        qtyReplaced: true,
        qtyClosedShort: true,
        qtyClosedBilled: true,
        po: {
          select: {
            reference: true,
            status: true,
            landedCostLinks: {
              where: { ...CONTRIBUTING_LANDED_COST_LINK_WHERE },
              select: { freightPoId: true },
            },
          },
        },
      },
    })
  const purchaseOrderIdByLineId = new Map(purchaseLines.map((line) => [line.id, line.poId]))
  const parentPurchaseOrderIds = new Set<string>()
  const linkedFreightPurchaseOrderIds = new Set<string>()
  // o3d-6nd55 r6 (Codex round-6 HIGH): PER LINE, not just as one global set. The global set is what the
  // caller LOCKS; this map is what the re-read CHECKS against the locked set, and the two are different
  // questions. Discovery runs before the locks, so a freight order linked in between contributes cost
  // lines that no lock covers — and only a per-line answer can name which candidate to refuse.
  const contributingFreightByLineId = new Map<string, string[]>()
  for (const line of purchaseLines) {
    parentPurchaseOrderIds.add(line.poId)
    const freightIds = line.po.landedCostLinks.map((link) => link.freightPoId)
    contributingFreightByLineId.set(line.id, freightIds)
    for (const freightPoId of freightIds) linkedFreightPurchaseOrderIds.add(freightPoId)
  }
  // 6oyu.19 (Codex r6): capacity must count what has LANDED on the transfer line by
  // ANY route — a manual receipt moves stock_transfer_lines.qtyReceived and touches
  // neither ASN column. One query for the whole candidate set.
  const landedByTransferLineId = await loadTransferLineLandedQty(
    tx,
    transferLines.map((line) => ({ id: line.id, qtyReceived: line.qtyReceived })),
  )
  // o3d-papk: the same for PO lines. `qty - qtyReceived` is not the room a PO line has left, because the
  // alignment lands units without writing qtyReceived. Read on `tx`, in the re-read that runs under the
  // step-2b purchase_orders locks; EVERY ASN row of the line counts, closed ones included.
  const landedByPurchaseLineId = await loadPurchaseOrderLineLandedQty(
    tx,
    purchaseLines.map((line) => ({ id: line.id, qtyReceived: line.qtyReceived })),
  )
  const purchaseLineById = new Map(purchaseLines.map((line) => [line.id, line]))

  const candidates: AlignmentCandidateLine[] = []
  const transferLineResiduals = new Map<string, TransferLineResidualQty>()
  const purchaseLineResiduals = new Map<string, PurchaseOrderLineRemainder>()
  const refused: RefusedAlignmentCandidate[] = []
  const parentTransferIds = new Set<string>()
  const asnMapIds = new Set<string>(lines.map((line) => line.asnMapId))
  // o3d-hqvrp.121: with the switch on, an ASN the warehouse has not reported anything against cannot absorb a rise in stock.
  const requireReceiptEvidence = await readAlignUpReceiptEvidenceEnabled(tx as unknown as Parameters<typeof readAlignUpReceiptEvidenceEnabled>[0])

  for (const line of lines) {
    // FIRST, BEFORE ANY FACT ABOUT THIS ROW IS READ. Under the locks, a row this
    // transaction does not hold is a row whose every column is still moving. It is
    // refused whatever its source type, which is what makes a raced PURCHASE_ORDER
    // line — the case round 10 found, and the one no parent lock on this path would
    // have covered — refused by the same statement as a raced transfer line.
    //
    // AND IT NOW MEANS ONLY ONE THING (6oyu.19, Codex round-13 MEDIUM-1). The lock
    // set is discovery's ENTIRE row set, so this test is `!discovered(line)` — the
    // row was committed between the discovery read and the step-4 lock. It no longer
    // fires for a row discovery saw and refused; that row is locked, comes back
    // through this loop, and is refused below by the predicate that refused it the
    // first time, now evaluated under a lock. `raced` therefore means MOVED, and
    // `unusable` means UNUSABLE, which is what makes the terminal guard on `raced`
    // in `applyMintsoftAlignmentForProduct` a one-sweep deferral rather than a
    // permanent block.
    if (locks && !locks.asnLineMapIds.has(line.id)) {
      refused.push({
        asnLineMapId: line.id,
        externalAsnId: line.asn.externalAsnId,
        reason: 'the ASN line was created after this run took its row locks',
        kind: 'raced',
      })
      continue
    }

    if (requireReceiptEvidence && !asnHasReceiptEvidence(line.asn)) {
      refused.push({
        asnLineMapId: line.id,
        externalAsnId: line.asn.externalAsnId,
        reason: `the warehouse has reported nothing booked in against this ASN (status ${line.asn.status}, no callback), so a rise in Mintsoft stock is not treated as its receipt (a return, stock-take or mis-booking raises stock too)`,
        kind: 'unusable',
      })
      continue
    }

    const asnResidualQty = resolveWmsAsnLineResidualQty({
      asnLineMapId: line.id,
      expectedQty: line.expectedQty,
      qtyAccountedViaSnapshot: line.qtyAccountedViaSnapshot,
      lastProcessedReceivedQty: line.lastProcessedReceivedQty,
    })

    if (line.sourceType !== 'STOCK_TRANSFER_LINE') {
      // o3d-6nd55 r2: THE PO-BACKED MIRROR OF THE TRANSFER PARENT CHECK BELOW. A candidate whose
      // parent order this transaction does not hold is refused as `raced` rather than planned against,
      // because the cost that is about to become a cost layer and a STOCK_RECEIPT journal is read from
      // that order's rows. Locking it now would invert the global order (step 2 is behind us by the
      // time the re-read runs), so it waits for the next sweep — the same one-sweep deferral a raced
      // transfer gets.
      const purchaseOrderId = purchaseOrderIdByLineId.get(line.sourceLineId)
      if (!purchaseOrderId) {
        refused.push({
          asnLineMapId: line.id,
          externalAsnId: line.asn.externalAsnId,
          reason: `purchase order line ${line.sourceLineId} no longer exists`,
          kind: 'unusable',
        })
        continue
      }
      if (locks && !locks.purchaseOrderIds.has(purchaseOrderId)) {
        refused.push({
          asnLineMapId: line.id,
          externalAsnId: line.asn.externalAsnId,
          reason: 'its purchase order appeared after this run took its cost-row locks',
          kind: 'raced',
        })
        continue
      }
      // o3d-papk: A CANCELLED OR CLOSED ORDER EXPECTS NOTHING MORE, so units can no more be brought to rest
      // against it than against a cancelled transfer. Refused as `unusable` and NEVER as `raced`: nothing
      // closes a cancelled order's ASN, so a `raced` refusal (terminal for the whole plan) would block
      // align-up for every SKU on it for ever, which is the round-13 lesson transfers already carry. The
      // order is held (checked above), so its status is read under the lock.
      const purchaseLine = purchaseLineById.get(line.sourceLineId)
      if (purchaseLine && !isPurchaseOrderUsableForWmsReceipt(purchaseLine.po.status)) {
        refused.push({
          asnLineMapId: line.id,
          externalAsnId: line.asn.externalAsnId,
          reason: `purchase order ${purchaseLine.po.reference} is ${purchaseLine.po.status}`,
          kind: 'unusable',
          parent: 'purchase_order',
        })
        continue
      }
      // ─── EVERY CONTRIBUTING FREIGHT ORDER MUST BE HELD TOO (o3d-6nd55 r6, Codex round-6 HIGH) ───
      //
      // THE HOLE THIS CLOSES. Round 2 discovered the linked freight orders BEFORE the locks and locked
      // that set, and this re-read then checked only the PRIMARY order and the ASN rows against what was
      // locked. A freight order LINKED in the window between discovery and the parent lock therefore
      // contributed its cost lines to the valuation while neither its parent row nor its cost rows were
      // held — so an fx rebase of that freight order could commit while the alignment posted, leaving the
      // cost layer and the STOCK_RECEIPT journal valued at a cost that had already changed.
      //
      // REFUSE, DO NOT LOCK ON DEMAND. Acquiring a parent discovered at THIS point means taking a lock
      // after others are already held, which is how a lock order gets taken backwards — the defect rounds
      // 3 to 5 were entirely about. The candidate is refused as `raced`, the terminal guard in
      // `applyMintsoftAlignmentForProduct` ends the plan, and the next sweep discovers the freight order
      // up front and locks it with the rest. One sweep of deferral, no unlocked valuation.
      //
      // IT IS CHECKED HERE, BEFORE ANY COST IS READ OR ANYTHING IS POSTED: this re-read builds the
      // candidate set the plan is made from, and the cost pass runs after the plan.
      const contributingFreightPoIds = contributingFreightByLineId.get(line.sourceLineId) ?? []
      const unheldFreightPoIds = locks
        ? contributingFreightPoIds.filter((freightPoId) => !locks.purchaseOrderIds.has(freightPoId))
        : []
      if (unheldFreightPoIds.length > 0) {
        refused.push({
          asnLineMapId: line.id,
          externalAsnId: line.asn.externalAsnId,
          reason: `a freight order contributing to its cost (${unheldFreightPoIds.join(', ')}) was linked `
            + 'after this run took its cost-row locks',
          kind: 'raced',
        })
        continue
      }
      // o3d-papk: the LINE-scope cap, from the same landed reading the manual receipt uses. A line the
      // alignment or a receipt has already brought in offers no capacity however open its ASN rows look.
      // `purchaseLine` exists: `purchaseOrderIdByLineId` found it above.
      purchaseLineResiduals.set(
        line.sourceLineId,
        purchaseOrderLineRemainder(purchaseLine!, requirePoLineLandedQty(landedByPurchaseLineId, line.sourceLineId).qty),
      )
      candidates.push({
        id: line.id,
        sourceType: 'PURCHASE_ORDER_LINE',
        sourceLineId: line.sourceLineId,
        productId: line.productId,
        sku: line.sku,
        asnResidualQty,
        transferId: null,
        purchaseOrderId,
        asn: line.asn,
      })
      continue
    }

    const transferLine = transferLineById.get(line.sourceLineId)
    if (!transferLine) {
      refused.push({
        asnLineMapId: line.id,
        externalAsnId: line.asn.externalAsnId,
        reason: `transfer line ${line.sourceLineId} no longer exists`,
        kind: 'unusable',
      })
      continue
    }
    parentTransferIds.add(transferLine.transferId)

    // Refused BEFORE the status is consulted, because an unlocked status is the one
    // thing this pass may not rely on. A row whose parent appeared after the step-2
    // locks were taken cannot be locked now without inverting the global order
    // (lib/domain/wms/transfer-asn-lock-order.ts), so it waits for the next sweep.
    if (locks && !locks.transferIds.has(transferLine.transferId)) {
      refused.push({
        asnLineMapId: line.id,
        externalAsnId: line.asn.externalAsnId,
        reason: `transfer ${transferLine.transfer.reference} appeared after this run took its transfer locks`,
        kind: 'raced',
      })
      continue
    }

    if (!isTransferUsableForWmsReceipt(transferLine.transfer.status)) {
      refused.push({
        asnLineMapId: line.id,
        externalAsnId: line.asn.externalAsnId,
        reason: `transfer ${transferLine.transfer.reference} is ${transferLine.transfer.status}`,
        kind: 'unusable',
      })
      continue
    }

    // BOTH caps, built from the same landed reading: what has not landed on the
    // line, and what the dispatch snapshot can still cost. Capping only by the first
    // is Codex round-8 HIGH-1 — the plan books ten units against a six-unit
    // remaining snapshot, stock goes up by ten and the layers cover six.
    const alignmentLanded = requireLandedQty(landedByTransferLineId, transferLine.id)
    const costableRemainingQty = remainingCostableSnapshotQty({
      snapshot: transferLine.costLayerSnapshot,
      alreadyLanded: alignmentLanded,
    })
    const lineResidual = resolveTransferLineResidualQty({
      lineQty: transferLine.qty,
      landed: alignmentLanded,
      costableRemainingQty,
    })
    const outstandingQty = transferLineOutstandingQty(transferLine.qty, alignmentLanded).toNumber()
    if (costableRemainingQty < outstandingQty - WMS_RECEIPT_QTY_EPSILON) {
      // Not a refusal of this candidate — it can still absorb what the snapshot can
      // cost — but the operator has to be able to tell a snapshot shortfall from a
      // threshold problem when the delta comes back only partly explained.
      refused.push({
        asnLineMapId: line.id,
        externalAsnId: line.asn.externalAsnId,
        reason: `transfer ${transferLine.transfer.reference} has ${formatQuantity(outstandingQty)} outstanding but its `
          + `dispatch snapshot can only cost ${formatQuantity(costableRemainingQty)} more unit`
          + `${costableRemainingQty === 1 ? '' : 's'}`,
        kind: 'capped',
      })
    }
    transferLineResiduals.set(transferLine.id, lineResidual)
    candidates.push({
      id: line.id,
      sourceType: 'STOCK_TRANSFER_LINE',
      sourceLineId: line.sourceLineId,
      productId: line.productId,
      sku: line.sku,
      asnResidualQty,
      transferId: transferLine.transferId,
      purchaseOrderId: null,
      asn: line.asn,
    })
  }

  return {
    candidates,
    transferLineResiduals,
    purchaseLineResiduals,
    parentTransferIds: [...parentTransferIds],
    parentPurchaseOrderIds: [...parentPurchaseOrderIds],
    linkedFreightPurchaseOrderIds: [...linkedFreightPurchaseOrderIds],
    asnMapIds: [...asnMapIds],
    discoveredLineIds: lines.map((line) => line.id),
    refused,
  }
}

/**
 * Why no ASN line could take the delta, naming the refused ones. A cancelled parent
 * transfer is the answer an operator most needs to see, and a silent "no capacity"
 * would read as a threshold problem.
 */
function describeRefusedAlignmentCandidates(refused: ReadonlyArray<RefusedAlignmentCandidate>): string {
  if (refused.length === 0) return ''
  const listed = refused
    .slice(0, 3)
    .map((entry) => `ASN ${entry.externalAsnId} (${entry.reason})`)
    .join('; ')
  const more = refused.length > 3 ? ` and ${refused.length - 3} more` : ''
  // The status sentence is only true of the `unusable` ones. Appending it to a
  // snapshot cap would tell an operator to go and look at a transfer status that is
  // perfectly fine (Codex round-8 HIGH-1).
  const transferStatusNote = refused.some((entry) => entry.kind === 'unusable' && entry.parent !== 'purchase_order')
    ? ` Alignment only uses an ASN whose transfer is ${WMS_RECEIPT_USABLE_TRANSFER_STATUSES.join(' or ')}.`
    : ''
  const purchaseStatusNote = refused.some((entry) => entry.kind === 'unusable' && entry.parent === 'purchase_order')
    ? ' Alignment does not use an ASN whose purchase order is CANCELLED or CLOSED.'
    : ''
  const statusNote = `${transferStatusNote}${purchaseStatusNote}`
  // And a raced row is not a problem to go and look at — it is work deferred by one
  // sweep. Saying so keeps it out of the operator's defect pile (Codex round-10).
  const racedNote = refused.some((entry) => entry.kind === 'raced')
    ? ' Rows created after this run took its locks are left to the next sync rather than acted on unlocked.'
    : ''
  return ` Open ASN line${refused.length === 1 ? '' : 's'} skipped or capped: ${listed}${more}.${statusNote}${racedNote}`
}

async function lockStockLevelForAlignment(
  tx: Prisma.TransactionClient,
  productId: string,
  warehouseId: string,
): Promise<{ reservedQty: number; quantity: number }> {
  await tx.stockLevel.upsert({
    where: {
      productId_warehouseId: {
        productId,
        warehouseId,
      },
    },
    create: {
      productId,
      warehouseId,
      quantity: 0,
      reservedQty: 0,
    },
    update: {
      quantity: { increment: 0 },
    },
  })

  await tx.$queryRaw`
    SELECT id
    FROM stock_levels
    WHERE "productId" = ${productId} AND "warehouseId" = ${warehouseId}
    FOR UPDATE
  `

  const stockLevel = await tx.stockLevel.findUnique({
    where: {
      productId_warehouseId: {
        productId,
        warehouseId,
      },
    },
    select: {
      quantity: true,
      reservedQty: true,
    },
  })

  return {
    reservedQty: Number(stockLevel?.reservedQty ?? 0),
    quantity: Number(stockLevel?.quantity ?? 0),
  }
}

/**
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * o3d-6nd55: WHAT DID THESE UNITS COST — ONE DEFINITION, SHARED WITH THE OTHER TWO RECEIPTS.
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 *
 * THE DEFECT THIS REPLACES was `Number(poLine.landedUnitCostBase ?? poLine.unitCostBase)`, read
 * inline in the align-up loop. `landedUnitCostBase` is `Decimal @db.Decimal(18, 6) @default(0)`
 * and NOT NULL (prisma/schema.prisma:1319), and `createPurchaseOrder` never writes it — so the
 * `??` could NEVER fall through. An ordinary purchase order aligned up at a unit cost of ZERO: a
 * zero-cost FIFO layer and a zero-value stock movement for goods that cost real money. That is a
 * live inventory-value defect on its own, independent of any journal: a wrong cost layer is wrong
 * stock value, and no journal repairs it. It also bears on the switchover, where the `[firstload]`
 * reconciliation compares IMS inventory valuation against Qoblex within ±£1 per warehouse — a
 * zero-cost layer fails that in a way that reads as a migration error rather than a product
 * defect.
 *
 * WHY THE GROSS COST, AND WHY THE SHARED HELPER. `computeGrossUnitCostBaseByLine` is what the
 * MANUAL receipt uses (app/actions/purchase-orders.ts:1881) and what the WMS book-in was changed
 * to use (o3d-8f0p6): goods `unitCostBase` plus this line's share of the PO's own and its linked
 * freight POs' cost lines. It does not read `landedUnitCostBase` at all. Routing the third writer
 * through it means all three answer this question with ONE definition rather than three, and it is
 * never worse than the old expression — once landed cost HAS been allocated the recalc writes
 * `landedUnitCostBase = grossUnitCostBase` (landed-cost-service.ts:1159, :1514) so the two
 * coincide, and before allocation the old expression was simply 0.
 *
 * SO THERE IS NO NULL-VS-ZERO QUESTION AND NO MIGRATION. The column keeps its NOT NULL zero
 * default, because receipt time stops reading it. A GENUINELY free line — a free-of-charge sample,
 * a warranty replacement — has `unitCostBase` 0 and no freight share, so the gross cost is 0, no
 * value enters inventory and nothing is posted. That is correct, and it is distinguishable from
 * the defect, which had a POSITIVE goods cost and still produced 0.
 *
 * WHY THE WHOLE PURCHASE ORDER IS LOADED for one line: freight distribution is a property of the
 * ORDER (`BY_VALUE`, `BY_QTY`, `BY_WEIGHT` all divide one amount across every eligible line), so a
 * line's share cannot be computed from the line alone. The align-up loop had the PO LINE in hand
 * and not the PO, which is why it could not have used this helper without this widening.
 *
 * WHAT MAKES THE CACHE SAFE, AND IT IS NOT THE TRANSACTION (o3d-6nd55 r2, Codex round-2 HIGH-2).
 * Round 1's version of this paragraph said the inputs "cannot move — everything is inside the
 * transaction". That was wrong, and it is the exact shape of error this repository keeps recording: a
 * transaction gives a caller ISOLATION from uncommitted work, not exclusion of committed work, so
 * under READ COMMITTED a landed-cost change committing mid-loop was visible to the next read and the
 * first allocation's cached cost and the second allocation's fresh cost could differ inside one
 * alignment. What makes it safe is the LOCK: `applyMintsoftAlignmentForProduct` takes
 * `lockPurchaseOrders` then `lockPurchaseOrderCostRows` over the primary and linked freight orders at
 * step 2, BEFORE this function runs, so the rows this reads cannot be updated until the alignment
 * commits. The cache is then a saved query, not a correctness claim — and every cost is read in ONE
 * up-front pass before any movement, layer, journal or stock row is written, so there is no window
 * between "what these units cost" and "what was posted for them" even to reason about.
 */
type AlignmentPurchaseLineCost = {
  poId: string
  poReference: string
  productId: string
  /** Goods `unitCostBase` alone, kept only so the fallback below can be seen to be a fallback. */
  goodsUnitCostBase: number
  /** THE value: goods plus this line's freight share, floored at zero. Movement, layer and journal all use it. */
  grossUnitCostBase: Prisma.Decimal
  /** Set when a negative landed cost was larger than the goods cost and the floor held this line at zero. */
  floor: LandedAllocationFloor | null
  /** Per-event FX: the order's goods valuation at its locked rate (o3d-hqvrp.51 step 2), or null (switch off, a base-currency order: as before). */
  fxValuation: ReceiptFxValuation | null
}

/**
 * THE ONE CASE THE RE-READ CANNOT SETTLE (o3d-6nd55 r2), mirroring `assertParentsWereLocked` in
 * lib/domain/wms/transfer-asn-lock-order.ts.
 *
 * `getAlignmentCandidateLines` refuses a PO-backed candidate whose parent order is not in the locked
 * set, so by the time a candidate reaches the cost pass its parent IS held. This asserts that rather
 * than assuming it: if the two ever drift apart, the failure mode without this line is a cost read
 * from an unlocked order — silently the exact defect round 2 found — instead of a loud abort before
 * any stock moves.
 */
function assertPurchaseOrderWasLocked(
  candidate: AlignmentCandidateLine,
  lockedPurchaseOrderIds: ReadonlySet<string>,
): void {
  if (!candidate.purchaseOrderId || !lockedPurchaseOrderIds.has(candidate.purchaseOrderId)) {
    throw new Error(
      `Alignment reached the cost read for ASN line ${candidate.id} without holding its purchase order `
      + `(${candidate.purchaseOrderId ?? 'unknown'}). Refusing rather than reading a cost this `
      + 'transaction does not hold (o3d-6nd55).',
    )
  }
}

async function loadAlignmentPurchaseLineCost(
  tx: Prisma.TransactionClient,
  poLineId: string,
  cache: Map<string, AlignmentPurchaseLineCost>,
  purchaseFx: { checks: PrepaymentChecks; at: Date },
): Promise<AlignmentPurchaseLineCost> {
  const cached = cache.get(poLineId)
  if (cached) return cached

  const poLine = await tx.purchaseOrderLine.findUnique({
    where: { id: poLineId },
    select: {
      id: true,
      productId: true,
      unitCostBase: true,
      po: {
        select: {
          id: true,
          reference: true,
          subtotalBase: true,
          lines: {
            select: {
              id: true,
              productId: true,
              qty: true,
              qtyClosedShort: true,
              unitCostBase: true,
              totalBase: true,
              landedUnitCostBase: true,
              product: { select: { weight: true } },
            },
          },
          freightCostLines: {
            select: { id: true, amountBase: true, distributionMethod: true },
          },
          landedCostLinks: {
            // o3d-6nd55 r2 (Codex round-2 HIGH-1): a CANCELLED freight order must NOT contribute.
            // Round 1 selected every link, so cancelling a freight order — which leaves the link row
            // in place, marks the freight order CANCELLED and the link unallocated — still fed its
            // cost lines into this layer, this movement and this journal, overstating inventory by
            // freight the business had cancelled and disagreeing with what landed-cost recalculation
            // computes for the very same units. The predicate is not written out here: it is
            // CONTRIBUTING_LANDED_COST_LINK_WHERE, the one both recalc paths use
            // (landed-cost-service.ts audit-C3 and audit-izrf), so a fourth reader cannot invent a
            // fourth answer.
            where: { ...CONTRIBUTING_LANDED_COST_LINK_WHERE },
            select: {
              freightPO: {
                select: {
                  freightCostLines: {
                    select: { id: true, amountBase: true, distributionMethod: true },
                  },
                },
              },
            },
          },
        },
      },
    },
  })
  if (!poLine) {
    throw new Error(`Purchase order line ${poLineId} is missing for alignment.`)
  }

  // Per-event FX: once per order (every line of it is cached below), under the step-2 order lock.
  const fxValuation = await resolveReceiptFxValuation(tx, { poId: poLine.po.id, at: purchaseFx.at, checks: purchaseFx.checks })
  const headerDiscountFactor = headerDiscountFactorForPo(poLine.po)
  const landedAllocation = computeLandedCostForPendingLines({
    lines: poLine.po.lines.map((line) => ({
      id: line.id,
      qty: line.qty,
      qtyClosedShort: line.qtyClosedShort,
      unitCostBase: line.unitCostBase,
      totalBase: line.totalBase,
      landedUnitCostBase: line.landedUnitCostBase,
      weight: line.product?.weight ?? null,
      headerDiscountFactor,
      goodsUnitCostBase: fxValuation?.goodsUnitCostBaseByLine.get(line.id) ?? null,
    })),
    directCostLines: poLine.po.freightCostLines.map((costLine) => ({
      id: costLine.id,
      amountBase: costLine.amountBase,
      distributionMethod: costLine.distributionMethod,
    })),
    linkedCostLines: poLine.po.landedCostLinks.flatMap((link) => (
      link.freightPO.freightCostLines.map((costLine) => ({
        id: costLine.id,
        amountBase: costLine.amountBase,
        distributionMethod: costLine.distributionMethod,
      }))
    )),
  })
  const grossByLine = landedAllocation.grossUnitCostBaseByLine
  const floorByLine = new Map(landedAllocation.floors.map((floor) => [floor.lineId, floor]))

  // Every line of the order is cached, not just the one asked for: the helper computed them all,
  // and a sibling allocation in this same sweep would otherwise re-read the order to get a number
  // that is already in hand.
  let requested: AlignmentPurchaseLineCost | null = null
  for (const line of poLine.po.lines) {
    const entry: AlignmentPurchaseLineCost = {
      poId: poLine.po.id,
      poReference: poLine.po.reference,
      productId: line.productId,
      goodsUnitCostBase: Number(line.unitCostBase),
      // The fallback is the GOODS cost, reached only when the helper declined the line — it skips a
      // line whose `qty` is not greater than zero, and such a line cannot be the subject of an
      // alignment allocation of positive quantity. It is deliberately NOT `landedUnitCostBase`.
      grossUnitCostBase: grossByLine.get(line.id) ?? new Prisma.Decimal(line.unitCostBase),
      floor: floorByLine.get(line.id) ?? null,
      fxValuation,
    }
    cache.set(line.id, entry)
    if (line.id === poLine.id) requested = entry
  }
  if (!requested) {
    throw new Error(`Purchase order line ${poLineId} is not a line of its own purchase order ${poLine.po.id}.`)
  }
  return requested
}

/**
 * Per-event FX: the purchase orders this product's open Mintsoft ASN lines in this warehouse could ABSORB a rise into, read before the transaction. An
 * unlocked SUPERSET of the candidates the locked re-read will keep, but only orders with capacity left (MED-2): an ASN line with nothing left to expect,
 * a closed/cancelled order, or a PO line already fully received offers none, so asking Xero about it would spend the request budget shared with the
 * other integrations for an order no unit can land on.
 */
export async function alignmentPurchaseOrderIds(
  binding: Pick<SyncBinding, 'warehouseId'>,
  productId: string,
  reader: Pick<typeof db, 'wmsAsnLineMap' | 'purchaseOrderLine'> = db,
): Promise<string[]> {
  const maps = await reader.wmsAsnLineMap.findMany({
    // Deliberately NOT filtered by ASN_SENT_TO_WAREHOUSE_WHERE: this read is unlocked, so an ASN claimed for a remote create AFTER it but BEFORE the locked
    // candidate discovery (where that filter does apply) is a real candidate. Filtering here would leave its order out of the FX checks and refuse a valid
    // alignment. Membership here is only "price this order's prepayment", never eligibility; eligibility comes from the locked discovery.
    where: { productId, sourceType: 'PURCHASE_ORDER_LINE', asn: { connector: 'mintsoft', warehouseId: binding.warehouseId, closedAt: null } },
    select: { sourceLineId: true, expectedQty: true, qtyAccountedViaSnapshot: true, lastProcessedReceivedQty: true },
  })
  const withRoom = maps.filter((map) => resolveWmsAsnLineResidualQty({ asnLineMapId: '', ...map }).qty.gt(0))
  if (withRoom.length === 0) return []
  const lines = await reader.purchaseOrderLine.findMany({
    where: { id: { in: [...new Set(withRoom.map((map) => map.sourceLineId))] } },
    select: { poId: true, qty: true, qtyReceived: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true, po: { select: { status: true } } },
  })
  // `qty - qtyReceived` over-states the room (the alignment lands units without writing qtyReceived), which is the safe direction for a superset.
  return lines
    .filter((line) => isPurchaseOrderUsableForWmsReceipt(line.po.status) && purchaseOrderLineRemainder(line, line.qtyReceived).ordinarySigned.gt(0))
    .map((line) => line.poId)
}

/**
 * Apply a positive Mintsoft delta by absorbing it into open ASN lines.
 *
 * EXPORTED FOR THE DB-BACKED PROOFS in
 * tests/concurrency/mintsoft-alignment-cancelled-transfer.concurrent.test.ts
 * (6oyu.19, Codex round-7 HIGH-1). Everything above this function reaches the LIVE
 * Mintsoft API, so this is the deepest seam a test can drive without going to the
 * wire; the alignment's own writes — candidate selection, locking, layer creation —
 * are all below it. Production's only caller is the sweep in this file.
 */
export async function applyMintsoftAlignmentForProduct(params: {
  binding: SyncBinding
  jobId: string
  productId: string
  sku: string
  delta: number
  /**
   * The IMS on-hand quantity `delta` was computed FROM — `stock_levels.quantity`
   * for this product and the binding's warehouse, as the sweep read it before this
   * call (6oyu.19, Codex round-12 HIGH-1).
   *
   * REQUIRED, and deliberately not defaulted. `delta` alone cannot be checked for
   * staleness: it is a difference, and a difference does not say what it was a
   * difference FROM. A caller that cannot name the basis cannot be told whether its
   * delta still holds, so it may not use this function. `applyMintsoftAlignDownForProduct`
   * has taken the same pair since it was written.
   */
  imsQty: number
  dryRun: boolean
  /** Per-event FX (MED-B): the sweep's memo of Xero prepayment answers, shared across its products. Absent = this call's own. */
  purchaseFxMemo?: PurchaseFxSweepMemo
}): Promise<{
  applied: boolean
  dryRun: boolean
  stockEnqueue?: Exclude<StockEnqueueOutcome, 'ok'>
  correctedQty: number
  reason: string
}> {
  if (params.delta <= 0) {
    return {
      applied: false,
      dryRun: params.dryRun,
      correctedQty: 0,
      reason: 'Align To WMS only auto-corrects when Mintsoft is higher than IMS; align-down remains manual.',
    }
  }
  // o3d-6nd55: WHICH LEDGER a PO-backed allocation would post to, and whether it posts at all.
  // Resolved ONCE, here, and carried into the transaction as a PIN — `queueAccountingSyncTx` re-asks
  // under the plugin-selection lock and refuses outright if this connector stopped being the
  // serviced one, so a row can never be written against a ledger this decision was not about.
  //
  // THE ACCOUNT CODES ARE DELIBERATELY NOT TAKEN FROM HERE: they are read inside the transaction and
  // asserted again after the enqueue, for the reason spelled out at the enqueue. `syncEnabled` is
  // read here because it only decides whether to do any of this at all, and a flip of THAT is
  // answered by the enqueue's own fence.
  //
  // A DRY RUN pays these two pooled reads and uses neither. That is the cost of resolving the pin
  // before the transaction opens, which is what o3d-8f0p6 established for the book-in; a dry run is
  // an operator-triggered preview, not a sweep hot path.
  const accountingConnector = await getActiveAccountingConnectorId()
  const accountingSettings = await getAccountingSettingsFor(accountingConnector)

  // Per-event FX (o3d-hqvrp.51 step 2): the Xero supplier prepayment of every order this product's open ASN lines can absorb into, read at most once
  // per order and BEFORE the transaction (an unlocked superset; the valuation inside re-reads under the order lock). Not for a dry run, which returns
  // before any cost is read. A refusal leaves stock unchanged and is reported as this alignment's reason, like any other refusal here.
  let purchaseFxChecks: PrepaymentChecks = NO_PREPAYMENT_CHECKS
  if (!params.dryRun && await isPurchaseEventFxEnabled(db)) {
    // MED-3: refusals are recorded PER ORDER (collectRefusals). One order's ambiguous prepayment or failed read refuses the alignment only if that order
    // is really a candidate the plan allocates to (the cost pass below throws it then); an order the plan never reaches costs the others nothing.
    purchaseFxChecks = await preparePurchaseReceiptFx(await alignmentPurchaseOrderIds(params.binding, params.productId), { collectRefusals: true, memo: params.purchaseFxMemo })
  }
  // The valuations this alignment laid goods at, reported after the commit (MED-5).
  const purchaseFxValuations = new Map<string, ReceiptFxValuation>()
  const purchaseBillFxResults: Array<{ poId: string; poReference: string; result: PurchaseBillFxReconcileResult }> = []
  const floorCogsResults: LandedFloorCogsResult[] = []
  // MED-3: every order this alignment laid goods for, so an order whose bills the switch manages still reconciles after a switch-off rollback.
  const purchaseFxReceivedOrders = new Map<string, string>()

  const outcome = await db.$transaction(async (tx) => {
    // THE LOCKS, IN THE GLOBAL ORDER (6oyu.19, Codex round-9 HIGH-1).
    //
    // Round 7 added them ASN-rows-then-transfers and claimed no cycle existed; round
    // 8 found the cycle — the Mintsoft ASN-creation path takes `stock_transfers`
    // first and then rewrites that transfer's `wms_asn_line_maps` rows — and
    // withdrew the locks entirely, leaving the CONCURRENT route of o3d-2y5u open on
    // the grounds that `development` has no guard at all so nothing regressed.
    //
    // Both rounds were reasoning about which order THIS function should take. The
    // answer was that the codebase needed ONE order and did not have one: three of
    // the four paths already took TRANSFER→ASN and only booked-in reconciliation
    // took ASN→TRANSFER. That is now fixed globally
    // (lib/domain/wms/transfer-asn-lock-order.ts), so alignment takes the same
    // order as everything else and the cycle round 8 withdrew for does not exist.
    //
    // WHAT THE LOCK BUYS. `cancelDispatchedTransfer` restores the FULL line quantity
    // and a second set of replacement cost layers at the SOURCE, then marks the
    // transfer CANCELLED. Without the transfer lock it could commit between this
    // function's status read and its writes, so both copies stayed live and a later
    // landed-cost revaluation posted the inventory reclassification twice — the
    // exact double-count this branch exists to close, one route over. The status
    // guard alone closes only the SEQUENTIAL form of that. The re-read below is what
    // makes the lock worth taking: taking a lock and then acting on the read from
    // before it would settle nothing.
    const discovery = await getAlignmentCandidateLines(tx, params.binding, params.productId)
    if (discovery.candidates.length === 0) {
      return {
        kind: 'unavailable' as const,
        correctedQty: 0,
        reason: `No open ASN line is available to absorb this WMS delta.${describeRefusedAlignmentCandidates(discovery.refused)}`,
      }
    }

    // STEP 2, then STEP 3, then STEP 4 — never any other way about.
    //
    // STEP 3 IS HERE BECAUSE ROUND 10'S REASON FOR SKIPPING IT WAS FALSE (6oyu.19,
    // Codex round-11 MEDIUM-1). The candidate query selects on `asn.closedAt IS
    // NULL`; round 10 left the header unlocked on the written claim that nothing in
    // the codebase ever sets `closedAt`. Three paths do — booked-in-service.ts:1208
    // and the two ASN finalizers at mintsoft-sync.ts:3294 and :4222 — so the
    // predicate the plan rests on was a fact about a row this transaction did not
    // hold. It holds it now, from before the re-read that evaluates the predicate
    // until commit.
    const lockedTransferIds = new Set(await lockStockTransfers(tx, discovery.parentTransferIds))
    // STEPS 2b, 2c AND 2d — the PO-backed parents and their COST ROWS (o3d-6nd55 r2, Codex round-2
    // HIGH-2). Round 1 read `purchase_order_lines` and `freight_cost_lines` inside the allocation
    // loop with no lock at all, and cached the result for the rest of the transaction: a landed-cost
    // change committing while the loop ran left later allocations on the older cost, and the
    // concurrent recalculation could not revalue layers this transaction had not committed yet. The
    // rows locked here are exactly `computeGrossUnitCostBaseByLine`'s inputs, the primary orders' and
    // the linked freight orders' alike, in the sub-order
    // app/actions/purchase-orders.ts:2919-2921 already uses.
    // ONE call, so the parent-then-children order is not this caller's to get right (o3d-6nd55 r3).
    const lockedPurchaseOrderIds = new Set(await lockPurchaseOrdersWithCostRows(tx, [
      ...discovery.parentPurchaseOrderIds,
      ...discovery.linkedFreightPurchaseOrderIds,
    ]))
    await lockWmsAsnMaps(tx, discovery.asnMapIds)
    // STEP 4 COVERS EVERY ROW DISCOVERY SAW, NOT JUST THE USABLE ONES (6oyu.19,
    // Codex round-13 MEDIUM-1). Rounds 10-12 locked `discovery.candidates`, and the
    // re-read below reads `!locks.asnLineMapIds.has(id)` as "this row raced in".
    // Those two statements only agree if the unlocked rows are the new ones — and
    // they were not: a row discovery REFUSED, chiefly for a cancelled parent, was
    // also absent, so the re-read relabelled a stable refusal as a race and round
    // 11's terminal guard threw the whole plan away. Nothing closes a cancelled
    // transfer's ASN (proved in
    // tests/concurrency/mintsoft-alignment-cancelled-transfer.concurrent.test.ts),
    // so that row is there again next sweep and every sweep after: one cancelled
    // transfer permanently blocked align-up for its SKU.
    //
    // Locking discovery's whole row set is the smallest change that makes the two
    // statements agree, and it is in-order: same table, same step, more ids, taken
    // ascending by `lockWmsAsnLineMaps`, and every transfer-backed row's parent is
    // already in `parentTransferIds` (which has always included the refused ones) so
    // step 2 already covered them.
    const lockedAsnLineMapIds = new Set(
      await lockWmsAsnLineMaps(tx, discovery.discoveredLineIds),
    )

    // Read again UNDER the locks, AND ONLY WITHIN THEM. Every fact the plan rests on
    // — each parent transfer's status, each ASN row's counters — is now covered by a
    // lock this transaction holds until it commits, because a row the locks do not
    // cover is refused rather than planned against.
    //
    // ROUND 8 FOUND THIS AND ROUND 8 LOST IT. Its HIGH-2 said this re-read was not
    // restricted to the locked ids; the response was to withdraw the entire locking
    // layer for an unrelated deadlock cycle, and when round 9 fixed the cycle and put
    // the locks back, the unrestricted re-read came back with them. A withdrawn layer
    // takes its open findings with it — this is the one that had to travel.
    const candidateSet = await getAlignmentCandidateLines(tx, params.binding, params.productId, {
      transferIds: lockedTransferIds,
      purchaseOrderIds: lockedPurchaseOrderIds,
      asnLineMapIds: lockedAsnLineMapIds,
    })
    const candidates = candidateSet.candidates

    if (candidates.length === 0) {
      return {
        kind: 'unavailable' as const,
        correctedQty: 0,
        reason: `No open ASN line is available to absorb this WMS delta.${describeRefusedAlignmentCandidates(candidateSet.refused)}`,
      }
    }

    // A RACED ROW ENDS THIS PLAN (6oyu.19, Codex round-10 HIGH-1; demoted to defence
    // in depth at round 12, and PARTLY RESTORED at round 13 — see the two paragraphs
    // headed WHY THE REFUSAL STAYS ANYWAY and WHAT MUTATION D ACTUALLY ESTABLISHED,
    // which correct round 12's claim that the stock comparison below covers
    // everything this does).
    //
    // WHAT THIS CHECK WAS FOR, AND WHY THAT REASON IS NO LONGER ITS OWN. Round 10
    // built the refusal and consulted it on one branch only — to EXPLAIN an
    // incomplete plan — so a raced row was dropped without a word whenever the locked
    // rows happened to cover the whole delta. Round 11 made it terminal and argued
    // for it like this: `params.delta` is `wmsQty - imsQty` computed from a stock
    // read taken before this transaction began, a raced ASN row means an inbound
    // receipt committed after that read, and a receipt raises
    // `stock_levels.quantity` as it lands — so the delta is stale and must not be
    // applied.
    //
    // That argument is about THE STOCK MOVING. A new ASN row is one way to notice it.
    // It is not the only way, and this check only ever saw that one: a receipt against
    // an ASN line that already existed moves the stock while every candidate stays
    // locked and no `raced` entry is produced. The general form of round 11's own
    // argument is the comparison under the stock lock further down — locked quantity
    // against `params.imsQty` — which catches BOTH shapes and over a wider window.
    // That check is now the one carrying the stale-delta claim.
    //
    // HOW FAR THE SUBSUMPTION GOES, MEASURED RATHER THAN ASSERTED. Disabling this
    // refusal (`if (false && racedRefusals.length > 0)`) and running
    // tests/concurrency/transfer-asn-lock-order.concurrent.test.ts leaves BOTH raced
    // proofs still refusing and still posting ten units and £50 — the r10 arm passes
    // outright, and the r11 full-capacity arm fails on its refusal WORDING alone
    // (`/measured before an ASN line committed under this run/` against `IMS stock
    // moved during the sync run (0 → 10)…`). On THOSE TWO ROUTES the stock comparison
    // is what makes them safe and this check owns only the sentence. Read no further
    // than that: both are races that also move stock, so the measurement says nothing
    // about a race that does not — and one of those exists, immediately below.
    //
    // WHY THE REFUSAL STAYS ANYWAY — AND THE ROUND-12 VERSION OF THIS PARAGRAPH WAS
    // WRONG ABOUT WHY (6oyu.19, Codex round-13 LOW-1). It said the one shape the
    // stock comparison cannot see is a raced row that arrived WITHOUT moving
    // destination stock, and then that "no path reaches that today". A PATH REACHES
    // IT. ASN creation commits new `wms_asn_line_maps` rows and moves no stock while
    // doing it — grepped this round rather than recalled, because that claim was the
    // fourth premise on this branch asserted from memory:
    //       $ grep -n 'wmsAsnLineMap\.\(create\|createMany\|upsert\)' app/actions/mintsoft-sync.ts
    //       → 2985 (PO ASN) and 3913 (transfer ASN), the per-line creates on the
    //         reconcile-pending path; the first ASN of each kind is created with its
    //         lines nested inside `wmsAsnMap.create` at 3073 and 4001.
    //       $ grep -c 'stockLevel' app/actions/mintsoft-sync.ts
    //       → 0. The whole file never touches a `stock_levels` row, so neither
    //         creation transaction can move the quantity the comparison below reads.
    // So a raced row that moves no stock is reachable, the stock comparison cannot
    // see it, and this check is the only thing that does.
    //
    // WHAT MUTATION D ACTUALLY ESTABLISHED, stated no wider than the measurement.
    // Disabling this refusal left both raced proofs refusing, which says: ON THE
    // ROUTES THOSE TWO PROOFS STAGE, the stock comparison is what refuses. It does
    // NOT say those are the only routes — both proofs stage a race that also moves
    // stock, so they could not have exercised the shape above even if it were open.
    // The subsumption is over the staged routes, not over the space of races.
    //
    // So this check is kept on its own merits, not as scenery: it fires before the
    // planner, it names the ASN rows for the operator, and it covers a race the
    // quantity comparison is blind to. If it is ever removed, the stock comparison
    // below is what must not be — and the reverse now holds too.
    //
    // TERMINAL COSTS ONE SWEEP, AND ONLY BECAUSE `raced` NOW MEANS MOVED (6oyu.19,
    // Codex round-13 MEDIUM-1). Round 11 made this rejection terminal on the
    // argument that a raced row means the world moved. It did — but the set it
    // rejected on was not only moved rows. The step-4 lock covered
    // `discovery.candidates`, so a row discovery had REFUSED for a stable reason —
    // a cancelled parent, overwhelmingly — was unlocked too, and the re-read
    // relabelled it `raced`. Nothing closes a cancelled transfer's ASN, so the
    // deferral had no next sweep to be deferred to: one cancelled transfer beside a
    // healthy candidate for the same SKU blocked align-up for that SKU for ever.
    // The lock now covers discovery's whole row set (see the step-4 call above), so
    // a refused row is re-refused as `unusable` and this guard sees only rows that
    // genuinely arrived in the window. Both halves are proved in
    // tests/concurrency/mintsoft-alignment-cancelled-transfer.concurrent.test.ts —
    // the mixed world aligns and keeps aligning, and a genuinely raced row is still
    // terminal in
    // tests/concurrency/transfer-asn-lock-order.concurrent.test.ts.
    //
    // REFUSE, RATHER THAN RE-PLAN UNDER THE LOCKS. Re-planning would fix the
    // candidate set and not the input: the delta itself is the stale number, and it
    // cannot be recomputed here without re-reading Mintsoft, which is above this
    // seam and outside the transaction. Locking the raced row instead is also not
    // open — its parent may sit at step 2 while this transaction is already past it,
    // which is the inversion the global order exists to prevent. The next sweep
    // recomputes the delta from the settled stock level and the work is not lost; it
    // is deferred by one pass, which is what `kind: 'raced'` has always meant.
    const racedRefusals = candidateSet.refused.filter((entry) => entry.kind === 'raced')
    if (racedRefusals.length > 0) {
      return {
        kind: 'unavailable' as const,
        correctedQty: 0,
        reason: `This product's WMS delta was measured before ${racedRefusals.length === 1 ? 'an ASN line' : `${racedRefusals.length} ASN lines`} `
          + 'committed under this run, so the delta may already have been settled by a receipt this run cannot see; '
          + `leaving stock unchanged.${describeRefusedAlignmentCandidates(candidateSet.refused)}`,
      }
    }

    const plan = planMintsoftAlignmentAllocations({
      delta: params.delta,
      candidates: candidates.map((candidate) => ({
        asnLineMapId: candidate.id,
        asnResidualQty: candidate.asnResidualQty,
        transferLineId: candidate.sourceType === 'STOCK_TRANSFER_LINE' ? candidate.sourceLineId : null,
        purchaseLineId: candidate.sourceType === 'PURCHASE_ORDER_LINE' ? candidate.sourceLineId : null,
        sortAt: candidate.asn.createdAt,
        sortId: candidate.id,
      })),
      transferLineResiduals: candidateSet.transferLineResiduals,
      purchaseLineResiduals: candidateSet.purchaseLineResiduals,
    })

    if (plan.allocations.length === 0 || plan.unallocatedQty > 0.0001) {
      const coveredQty = params.delta - plan.unallocatedQty
      const refusedNote = describeRefusedAlignmentCandidates(candidateSet.refused)
      return {
        kind: 'unavailable' as const,
        correctedQty: 0,
        reason: coveredQty > 0
          ? `Open ASN lines only explain ${formatQuantity(coveredQty)} of the ${formatQuantity(params.delta)} delta; leaving stock unchanged.${refusedNote}`
          : `No open ASN line has remaining capacity for this WMS delta.${refusedNote}`,
      }
    }

    if (params.dryRun) {
      return {
        kind: 'dryRun' as const,
        correctedQty: params.delta,
        allocationCount: plan.allocations.length,
        reason: `Dry run: ${plan.allocations.length} ASN line${plan.allocations.length === 1 ? '' : 's'} would absorb ${formatQuantity(params.delta)}.`,
      }
    }

    const candidateById = new Map(candidates.map((candidate) => [candidate.id, candidate]))
    const stockLevel = await lockStockLevelForAlignment(tx, params.productId, params.binding.warehouseId)

    // THE DELTA IS ONLY GOOD WHILE THE QUANTITY IT WAS MEASURED FROM STILL STANDS
    // (6oyu.19, Codex round-12 HIGH-1).
    //
    // `params.delta` is `wmsQty - imsQty`, and `params.imsQty` is the IMS side of
    // that subtraction, read by `runStockSyncForBinding` below before this
    // transaction existed. Everything between that read and this line is outside every lock this
    // function takes, and a receipt landing in that window raises
    // `stock_levels.quantity` — so the shortfall the delta describes has already been
    // closed, in part or in whole, by units this plan cannot see. Applying it anyway
    // lays a second set of layers for the same units.
    //
    // WHY THE RACED-ROW REFUSAL BELOW IS NOT THIS CHECK, though round 11 wrote it as
    // if it were. Its argument was about the STOCK MOVING — "a receipt raises
    // stock_levels.quantity as it lands" — but its trigger is a new ASN LINE
    // appearing. A new line is one way a receipt announces itself and it is not the
    // only one: a receipt against an ASN line that ALREADY EXISTED, and which this
    // transaction therefore discovered and locked, moves the stock and leaves the
    // candidate set untouched. Every row is locked, no `raced` entry exists, and the
    // plan proceeds on the stale delta. Round 11 reached half of its own conclusion.
    //
    // THE GENERAL FORM IS THE QUANTITY ITSELF, and it is already in hand: the stock
    // row is locked here, the locked read returns the current quantity, and comparing
    // it with the basis costs one comparison. It subsumes the raced-row case (a raced
    // row that mattered moved the stock) and the case Codex found (stock moved with no
    // raced row), and its window is the WIDER one — from the sweep's read to this
    // lock, rather than from discovery to the locks.
    //
    // REFUSE, DO NOT RE-DERIVE. The delta cannot be recomputed here: `wmsQty` comes
    // from the Mintsoft API, above this seam and outside the transaction. The next
    // sweep measures both sides afresh and the work is deferred by one pass, not lost.
    //
    // `applyMintsoftAlignDownForProduct` has made exactly this check since it was
    // written (see its transaction below). Align-up simply never did.
    //
    // THE DRY RUN RETURNS ABOVE THIS AND IS NOT CHECKED, deliberately. It writes
    // nothing, so there is nothing to double-count; its preview can be stale by the
    // same window and an operator reading a preview is not committing to it. Taking a
    // `FOR UPDATE` on the stock row to sharpen a report would put lock contention on
    // a read-only path. Align-down's dry run returns before its transaction for the
    // same reason.
    if (stockLevel.quantity !== params.imsQty) {
      return {
        kind: 'unavailable' as const,
        correctedQty: 0,
        reason: `IMS stock moved during the sync run (${formatQuantity(params.imsQty)} → ${formatQuantity(stockLevel.quantity)}), `
          + `so the ${formatQuantity(params.delta)} delta measured against it may already have been settled; `
          + 'leaving stock unchanged.',
      }
    }

    // o3d-6nd55: ONE clock for the whole alignment. The journal date must not drift between two
    // allocations of one sweep — they are one unit of work and belong to one GL day.
    const now = new Date()

    // ─── EVERY COST, READ UP FRONT, UNDER THE STEP-2 LOCKS, BEFORE ANYTHING IS WRITTEN ───
    //
    // o3d-6nd55 r2 (Codex round-2 HIGH-2). Round 1 read each allocation's cost inside the loop below,
    // interleaved with the movement, layer and stock writes it fed. Two things were wrong with that,
    // and the lock fixes one while this pass fixes the other:
    //   · the rows were unlocked, so a landed-cost change could commit mid-loop — closed by
    //     `lockPurchaseOrders` + `lockPurchaseOrderCostRows` at step 2;
    //   · even locked, reading interleaved with writing leaves the ORDER of the two as the thing a
    //     reader has to verify. Reading every cost first makes "the cost that was posted is the cost
    //     that was read" true by construction rather than by inspection, and it is the shape the
    //     manual receipt already has (app/actions/purchase-orders.ts computes
    //     `grossUnitCostBaseByLine` for the whole order before its receipt loop).
    // It also fails EARLY: a missing purchase-order line aborts before any stock has been credited.
    const purchaseLineCostCache = new Map<string, AlignmentPurchaseLineCost>()
    // Per PO line, what the zero floor could not absorb over the units this alignment layers.
    const creditFloorByPoLine = new Map<string, { poId: string; poReference: string; entry: FlooredLandedCreditEntry }>()
    const costByAsnLineMapId = new Map<string, AlignmentPurchaseLineCost>()
    for (const allocation of plan.allocations) {
      const candidate = candidateById.get(allocation.asnLineMapId)
      if (!candidate) {
        throw new Error(`Missing ASN line ${allocation.asnLineMapId} during alignment.`)
      }
      if (candidate.sourceType !== 'PURCHASE_ORDER_LINE') continue
      // The parent is in the locked set — `getAlignmentCandidateLines` refused the candidate
      // otherwise — so this read is covered by steps 2b-2d for the rest of this transaction.
      assertPurchaseOrderWasLocked(candidate, lockedPurchaseOrderIds)
      costByAsnLineMapId.set(
        candidate.id,
        await loadAlignmentPurchaseLineCost(tx, candidate.sourceLineId, purchaseLineCostCache, { checks: purchaseFxChecks, at: now }),
      )
    }

    // ─── THE ACCOUNT MAPPING, LOCKED ONCE FOR THE WHOLE ALIGNMENT (o3d-6nd55 r2) ───
    //
    // ADOPTED FROM o3d-8f0p6 r4, NOT REINVENTED, and the key names are not copied: they live once in
    // `ACCOUNTING_MAPPING_SETTING_KEYS` inside the lock module, which `readStockReceiptAccountsTx`
    // derives from, because a lock that names different rows from its reader is not a lock.
    //
    // WHAT ROUND 1 GOT WRONG HERE (Codex round-2 HIGH-3). It read the codes inside the transaction and
    // re-read them after the enqueue, refusing on a difference. That re-read holds NOTHING: under READ
    // COMMITTED it sees a remap that had already committed, but a remap committing AFTER it — while
    // this transaction walks on through the remaining allocations, the stock-level updates and the ASN
    // updates — still ends with a journal committed on stale codes. Refusal was the wrong instrument;
    // the fix is a lock held to COMMIT, and it is the SAME advisory key `queueAccountingSyncTx`
    // already takes through `pinnedLedgerIsServicedUnderLock`, with the two mapping rows added to its
    // row set. One lock, one order, and the enqueue's later acquisition is a no-op re-entry.
    //
    // MEMOISED, so an alignment spanning several purchase orders cannot straddle a remap and put
    // earlier orders on the old mapping and later ones on the new one: whichever allocation first
    // needs the codes takes the lock and reads them, and every later one reuses that answer. LAZY, so
    // an alignment that posts nothing — a transfer-only plan, or a genuinely free line — takes no
    // accounting lock at all.
    let lockedAccounts: StockReceiptAccounts | null = null
    const accountsForPosting = async (connector: NonNullable<typeof accountingConnector>) => {
      if (!lockedAccounts) {
        await lockAccountingMappingSelection(tx, connector)
        lockedAccounts = await readStockReceiptAccountsTx(tx, connector)
      }
      return lockedAccounts
    }

    for (const allocation of plan.allocations) {
      const candidate = candidateById.get(allocation.asnLineMapId)
      if (!candidate) {
        throw new Error(`Missing ASN line ${allocation.asnLineMapId} during alignment.`)
      }

      const movement = await tx.stockMovement.create({
        data: {
          type: 'WMS_RECEIPT_RECONCILIATION',
          productId: params.productId,
          toWarehouseId: params.binding.warehouseId,
          qty: allocation.qty,
          note: `Mintsoft alignment snapshot against ASN ${candidate.asn.externalAsnId}`,
          referenceType: 'WmsAsnLineMap',
          referenceId: candidate.id,
        },
        select: {
          id: true,
        },
      })

      if (candidate.sourceType === 'PURCHASE_ORDER_LINE') {
        // o3d-6nd55: ONE value, read once, used by all three consumers below — the movement's value
        // fields, the cost layer's `unitCostBase` and the journal's amount. Three consumers
        // disagreeing about the cost of the same units would be a worse defect than the missing
        // journal. See `loadAlignmentPurchaseLineCost` for why this is the gross cost and why the
        // `landedUnitCostBase ?? unitCostBase` expression it replaces could never be anything but 0.
        // Read in the up-front pass above, under the step-2 cost-row locks, before anything was
        // written — NOT here. See that pass for why the order of the two matters.
        const purchaseCost = costByAsnLineMapId.get(candidate.id)
        if (!purchaseCost) {
          throw new Error(
            `Alignment has no pre-read cost for ASN line ${candidate.id}. The cost pass and the `
            + 'allocation loop must walk the same plan (o3d-6nd55).',
          )
        }
        const unitCostBase = purchaseCost.grossUnitCostBase
        if (purchaseCost.floor) {
          // The floor held this line at zero: what it could not absorb over THIS allocation's units. Reported
          // after the commit (see the end of this function), never from inside the transaction.
          const previous = creditFloorByPoLine.get(candidate.sourceLineId)
          const unabsorbedBase = unabsorbedBaseForQty(purchaseCost.floor.unflooredGrossUnitCostBase, allocation.qty)
          creditFloorByPoLine.set(candidate.sourceLineId, {
            poId: purchaseCost.poId,
            poReference: purchaseCost.poReference,
            entry: {
              label: params.sku,
              unabsorbedBase: previous ? previous.entry.unabsorbedBase.add(unabsorbedBase) : unabsorbedBase,
              unflooredGrossUnitCostBase: purchaseCost.floor.unflooredGrossUnitCostBase,
            },
          })
        }
        await tx.stockMovement.update({
          where: { id: movement.id },
          data: buildStockMovementValueFields({ qty: allocation.qty, unitCostBase }),
        })

        await createCostLayer(tx, {
          productId: purchaseCost.productId,
          warehouseId: params.binding.warehouseId,
          qty: allocation.qty,
          unitCostBase,
          poLineId: candidate.sourceLineId,
          adjustmentMovementId: movement.id,
          ...purchaseFxLayerFields(purchaseCost.fxValuation, candidate.sourceLineId),
        })
        // Per-event FX: the lock is used once goods are laid at its rate (LOW-11).
        await markPurchaseFxLockUsed(tx, purchaseCost.fxValuation, now)
        if (purchaseCost.fxValuation) purchaseFxValuations.set(purchaseCost.fxValuation.poId, purchaseCost.fxValuation)
        purchaseFxReceivedOrders.set(purchaseCost.poId, purchaseCost.poReference)

        // ─── o3d-6nd55: THE RECEIPT JOURNAL, IN THE SAME TRANSACTION AS THE STOCK ───
        //
        // THE DEFECT THIS CLOSES. This path is the THIRD writer of inventory value from a purchase
        // order, and it queued NOTHING: no STOCK_RECEIPT journal and no transit subledger row.
        // `grep -n 'queueAccountingSync|STOCK_RECEIPT|recordTransitSubledger'` over this file
        // returned nothing at all. The manual receipt (app/actions/purchase-orders.ts:2064-2095) and
        // — since o3d-8f0p6 — the WMS book-in (lib/connectors/mintsoft/sync/booked-in-service.ts) both post, so
        // the same physical arrival produced different books depending on the route it took. On the
        // live 3PL route this is not an edge: alignment snapshot credits are how an upward
        // Mintsoft/IMS delta is absorbed into an open ASN line (docs/mintsoft.md), i.e. a normal way
        // for purchased units to arrive.
        //
        // WHY NOTHING PICKS IT UP LATER, established for o3d-8f0p6 and unchanged here: the Xero
        // daily batch does not read `stock_movements` at all; its inventory reconciliation posts
        // Inventory ↔ Rounding difference and ONLY for an `action === 'sweep'` gap
        // (account-gl-reconciliation.ts:102 returns null otherwise, and the limit is 1 unit so a
        // receipt-sized gap is `flag` — surfaced, never posted); and the transit reconciliation
        // aggregates `transit_subledger_movements`, which are written AT POST TIME, so a posting
        // that never happened is absent from BOTH sides and the window TIES OUT EXACTLY. That last
        // point is why shipping o3d-8f0p6 alone did not make the transit account auditable: the
        // reconciliation that should have caught this hid it (the trap written down at
        // lib/domain/inventory/movement-cogs-relevance.ts:291-295).
        //
        // AND WHY INSIDE THE TRANSACTION. Stock and layers commit here; a journal queued after the
        // commit, or best-effort around it, is the same defect in a new costume — inventory value
        // raised with the ledger not told. Both live or neither.
        //
        // NO DOUBLE-POST AGAINST THE BOOK-IN, IN EITHER DIRECTION, and this is the exclusion that
        // makes the two fixes compose:
        //   · THIS path journals `allocation.qty` and, in this same transaction, increments
        //     `wms_asn_line_maps.qtyAccountedViaSnapshot` by it. A later book-in journals
        //     `stockQtyToAdd`, which is `qtyReceived − coveredBySnapshotQty`, and
        //     `coveredBySnapshotQty` is derived from exactly that column
        //     (asn-reconciliation.ts:203-205). So the units this path posts are the units the
        //     book-in deliberately excludes — pinned by arm 6 of
        //     tests/concurrency/wms-purchase-receipt-journal.concurrent.test.ts on the o3d-8f0p6
        //     branch, and from this side by the composition arms of
        //     tests/concurrency/mintsoft-align-up-stock-receipt-journal.concurrent.test.ts.
        //   · THE REVERSE is `resolveWmsAsnLineResidualQty`, which caps this path's allocation at
        //     `expectedQty − max(qtyAccountedViaSnapshot, lastProcessedReceivedQty)`. Units a
        //     book-in already landed raised `lastProcessedReceivedQty`, so they are outside every
        //     allocation this path can make and cannot be journalled here a second time.
        // The key carries the ASN LINE and this MOVEMENT, so it can collide with neither
        // `wms-purchase-receipt:<poId>:<eventId>` nor `purchase-receipt:<poId>:<receiptRef>`; and
        // because the movement id is fresh per allocation, one sweep crediting two ASN lines of one
        // order posts two journals for two disjoint quantities rather than one merged amount.
        // GR/IR accrual: the same units the layer above carries, at the PO goods unit cost, keyed on this allocation's movement so a replay records
        // nothing. In this transaction, whether or not Xero posting is on.
        await recordGrirReceipt(tx, {
          poId: purchaseCost.poId,
          sourceRef: purchaseCost.poId,
          keyBase: `wms-align-up:${candidate.id}:${movement.id}`,
          at: now,
          lines: [{ poLineId: candidate.sourceLineId, qty: allocation.qty }],
          ...(purchaseCost.fxValuation ? { goodsUnitCostByLine: purchaseCost.fxValuation.goodsUnitCostBaseByLine } : {}),
        })
        const receiptValueBase = multiplyMoney(toDecimal(allocation.qty), toDecimal(unitCostBase))
        if (accountingConnector && accountingSettings.syncEnabled && receiptValueBase.gt(0)) {
          const amount = roundQuantity(receiptValueBase, 2).toNumber()
          // THE ACCOUNT CODES COME FROM THIS TRANSACTION, pinned to the SAME connector the enqueue
          // is pinned to (o3d-8f0p6 r2's round-1 HIGH 2, copied deliberately rather than reinvented).
          // A code read over the POOL before this transaction opened is a code an operator can remap
          // before it commits, and the enqueue's own fence does not cover it:
          // `pinnedLedgerIsServicedUnderLock` locks the `plugin_*` rows only
          // (lib/integration-plugin-selection-lock.ts:66-78), which is a different question from
          // "are these still the right account codes".
          const accounts = await accountsForPosting(accountingConnector)
          const payload = {
            date: businessDateYmd(now),
            reference: `Receipt: ${purchaseCost.poReference}`,
            narration: `Stock receipt for PO ${purchaseCost.poReference} via Mintsoft alignment against ASN `
              + `${candidate.asn.externalAsnId}${purchaseCost.fxValuation ? `; ${purchaseCost.fxValuation.narration}` : ''}`,
            lines: [
              {
                accountCode: accounts.inventoryAccount,
                description: `Stock receipt: ${purchaseCost.poReference}`,
                debit: amount,
              },
              {
                accountCode: accounts.transitAccount,
                description: `Stock receipt: ${purchaseCost.poReference}`,
                credit: amount,
              },
            ],
          }
          const receiptIdempotencyKey = accountingPayloadKey(
            `wms-align-up:${candidate.id}:${movement.id}`,
            payload,
          )
          const queued = await queueAccountingSyncTx(tx, {
            type: 'STOCK_RECEIPT',
            referenceType: 'PurchaseOrder',
            referenceId: purchaseCost.poId,
            payload,
            idempotencyKey: receiptIdempotencyKey,
            // PIN THE LEDGER: the enqueue re-asks under the plugin-selection lock and refuses rather
            // than writing this row against a connector other than the one whose accounts are in the
            // payload above.
            connector: accountingConnector,
            // o3d-6nd55 r6 (merge with o3d-j625 #700) — THE CHART THE CODES ABOVE CAME FROM.
            //
            // o3d-j625 made `chartConnector` REQUIRED on every enqueue, so this call site has to name it
            // now that the two branches have met. It is `accountingConnector` because that is literally
            // the argument `accountsForPosting()` was given when this payload's account codes were read
            // — not a second resolution taken here, which is the divergence the requirement exists to
            // close. The merged WMS book-in names it the same way for the same reason.
            chartConnector: accountingConnector,
          })
          // NO POST-ENQUEUE RE-READ, and the reason is measured rather than argued (o3d-6nd55 r2,
          // following o3d-8f0p6 r4 to the same conclusion on the same evidence). Round 1 put one here
          // and refused on a difference. Codex round 2 showed refusal was the wrong instrument — it
          // sees only a remap that ALREADY committed — and the lock above replaced it. The re-read was
          // then re-run as a mutation: DELETING it turned no arm red, while deleting the LOCK is caught
          // by the mapping arm on its own. A check that cannot fail is not a guarantee, so it is gone
          // rather than believed. The lock is the guarantee.
          // 6oyu.4 (khdw): a receipt CREDITS the transit clearing account, draining goods-in-transit
          // into inventory, so the signed subledger delta is −amount. Recorded on the QUEUE'S OWN
          // decision (bcz9.4) rather than a second settings read, so the two can never disagree: a
          // journal that was not queued must not be mirrored, or the transit reconciliation would
          // report a GL/subledger gap that is really an artefact of this line.
          if (queued) {
            await recordTransitSubledgerMovement(tx, {
              sourceType: 'STOCK_RECEIPT',
              sourceRef: purchaseCost.poId,
              idempotencyKey: receiptIdempotencyKey,
              baseDelta: -amount,
              journalDate: payload.date,
            })
          }
        }
      } else {
        // TRANSFER-BACKED ALLOCATIONS GET NO JOURNAL, DELIBERATELY (o3d-6nd55). A transfer moves
        // units the business already owns between its own warehouses: their value never left
        // inventory and never entered PURCHASE goods-in-transit, whose sources are listed at
        // lib/domain/accounting/transit-subledger-movement.ts:20-35 and include no transfer. The
        // manual transfer receipt agrees — app/actions/transfers.ts queues no accounting sync at all
        // — and so does the WMS book-in's transfer loop, so posting nothing here is parity rather
        // than a second hole. The layers recreated below carry the DISPATCH snapshot's costs, which
        // are the costs inventory already holds.
        const transferLine = await tx.stockTransferLine.findUnique({
          where: { id: candidate.sourceLineId },
          select: {
            id: true,
            productId: true,
            qtyReceived: true,
            costLayerSnapshot: true,
          },
        })
        if (!transferLine) {
          throw new Error(`Transfer line ${candidate.sourceLineId} is missing for alignment.`)
        }

        // 6oyu.19 (Codex round-6 HIGH-1): the offset used to be this ASN line's
        // `qtyAccountedViaSnapshot` alone, which ignores every unit a MANUAL receipt
        // or a webhook book-in already landed and layered — slicing from too low an
        // offset re-lays those layers. It now comes from the one definition of
        // "already landed", which counts both columns, so this path and the three in
        // app/actions/transfers.ts cannot disagree about where the snapshot resumes.
        const alreadyLanded = requireLandedQty(
          await loadTransferLineLandedQty(tx, [transferLine]),
          transferLine.id,
        )
        const snapshotSlice = sliceTransferSnapshotForReceipt({
          snapshot: transferLine.costLayerSnapshot,
          alreadyLanded,
          qtyReceived: allocation.qty,
        })

        if (snapshotSlice.length === 0 && allocation.qty > 0) {
          throw new Error(`Transfer line ${candidate.sourceLineId} has no FIFO snapshot left for alignment.`)
        }
        await tx.stockMovement.update({
          where: { id: movement.id },
          data: buildStockMovementValueFieldsFromTotal({
            qty: allocation.qty,
            totalValueBase: snapshotSlice.reduce(
              (sum, entry) => addMoney(sum, multiplyMoney(entry.qty, entry.unitCostBase)),
              toDecimal(0),
            ),
          }),
        })

        // 6oyu.19: same omission as the WMS webhook receipt path — the created
        // layer had no costLayerSourceLine whenever the source was a plain
        // PO-derived layer, stranding the landed-cost delta. Routed through the
        // shared helper so the link is guaranteed, not remembered — and so is the
        // quantity: stock is incremented for this allocation below, and an entry the
        // helper declined would leave it unlayered (Codex round-4 HIGH).
        //
        // It REFUSES a snapshot entry whose unit cost is negative (Codex round-5
        // HIGH, o3d-gd2f), creating nothing and aborting this transaction rather
        // than let the allocation's stock increment commit alone. Do NOT wrap this
        // call in a try or a savepoint.
        //
        // Note this alignment does NOT change the transfer's status, so a transfer
        // can be IN_TRANSIT with these units fully layered and propagatable. A
        // revaluation that landed while units were in transit capitalised their share
        // itself at revaluation time (DR Inventory / CR Transit, o3d-nrl4 PR B:
        // capitaliseInTransitResidue, measured past this credit as LANDED quantity),
        // so nothing is owed here and this posts nothing.
        //
        // `bookedQty` is `allocation.qty`, the stock increment made below, and the
        // helper's coverage postcondition is measured against IT (Codex round-8
        // HIGH-1). The old postcondition compared the created layers with the SLICE,
        // and the slice is only as long as the snapshot allowed — a ten-unit
        // allocation over a six-unit remaining snapshot compared six with six and
        // passed, then incremented stock by ten.
        //
        // `REFUSE` rather than `BALANCE_AT_ZERO_COST`, and it is a backstop rather
        // than a route: the plan above is already capped by
        // `remainingCostableSnapshotQty`, so a shortfall here means the cap and the
        // slicer have come to disagree. Alignment is an OPTIONAL auto-correction of
        // a WMS/IMS discrepancy — unlike the three receipt paths, nothing is
        // physically waiting to be booked — so inventing £0 units to push an
        // optional correction through would be strictly worse than leaving the
        // discrepancy where an operator can see it.
        await recreateTransferCostLayersFromSnapshotSlice(
          tx,
          {
            productId: transferLine.productId,
            warehouseId: params.binding.warehouseId,
            transferLineId: transferLine.id,
            adjustmentMovementId: movement.id,
            contextLabel: `transfer line ${transferLine.id} WMS stock-sync alignment`,
            bookedQty: allocation.qty,
            uncostedShortfall: 'REFUSE',
          },
          snapshotSlice,
        )
      }

      await tx.stockLevel.update({
        where: {
          productId_warehouseId: {
            productId: params.productId,
            warehouseId: params.binding.warehouseId,
          },
        },
        data: {
          quantity: { increment: allocation.qty },
        },
      })

      await tx.wmsAsnLineMap.update({
        where: { id: candidate.id },
        data: {
          qtyAccountedViaSnapshot: { increment: allocation.qty },
          note: null,
        },
      })
    }

    // ─── THE ORDER'S STATUS FOLLOWS WHAT HAS LANDED (o3d-papk C3, Codex MEDIUM) ───
    //
    // The alignment lands units without writing `qtyReceived`, so a purchase order stocked entirely by alignment
    // stayed PO_SENT / SHIPPED with `receivedAt` unset: no manual receipt is outstanding to run the derivation
    // that the receipt and the book-in carry, so nothing ever would. The same derivation
    // (`derivePurchaseOrderReceiptStatus`) runs here, over the landed quantity read on `tx`, under the
    // `purchase_orders` row lock taken at step 2b (held to commit): NO new lock. It only ever moves an order
    // FORWARD along the purchase-order workflow (`validatePurchaseOrderStatusTransition` refuses anything else),
    // so a RECEIVED, INVOICED, returned or closed order is left as it is.
    const alignedPurchaseOrderIds = [...new Set(plan.allocations.flatMap((allocation) => {
      const purchaseCost = costByAsnLineMapId.get(allocation.asnLineMapId)
      return purchaseCost ? [purchaseCost.poId] : []
    }))].sort()
    for (const poId of alignedPurchaseOrderIds) {
      const order = await tx.purchaseOrder.findUniqueOrThrow({
        where: { id: poId },
        select: { id: true, status: true, receivedAt: true, lines: { select: { id: true, qty: true, qtyReceived: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true } } },
      })
      const landedByLineId = await loadPurchaseOrderLineLandedQty(tx, order.lines)
      const receiptFacts = order.lines.map((line) => ({
        qty: line.qty,
        qtyReopened: line.qtyReopened,
        qtyReplaced: line.qtyReplaced,
        qtyClosedShort: line.qtyClosedShort,
        qtyClosedBilled: line.qtyClosedBilled,
        landed: requirePoLineLandedQty(landedByLineId, line.id),
      }))
      const nextStatus = derivePurchaseOrderReceiptStatus(receiptFacts)
      const statusChanges = nextStatus !== order.status
      if (statusChanges && !validatePurchaseOrderStatusTransition(order.status, nextStatus).success) continue
      // As the manual receipt: the date the ordered goods were in (which may leave the status as it is), and the first such date stays.
      const received = !order.receivedAt && ((statusChanges && nextStatus === 'RECEIVED') || purchaseOrderOrderedGoodsIn(receiptFacts))
      if (!statusChanges && !received) continue
      await tx.purchaseOrder.update({
        where: { id: order.id },
        data: { status: nextStatus, ...(received ? { receivedAt: now } : {}) },
      })
    }

    await receiveCompletedFreightForGoodsOrders(tx, alignedPurchaseOrderIds)

    // Switch landed_cost_floor_cogs_enabled: the floored supplier credit's journal follows the new layers (target-state; see landed-floor-cogs.ts),
    // reconciled ONCE per order after every allocation is laid (one journal for the alignment, not one per allocation). Never refuses an
    // alignment: a refusal is reported after the commit.
    for (const [poId, poReference] of [...purchaseFxReceivedOrders].sort(([a], [b]) => (a < b ? -1 : 1))) {
      floorCogsResults.push(await reconcileLandedFloorCogsForWmsTx(tx, { poId, poReference, at: now, chart: accountingSettings }))
    }

    // Per-event FX (step 3): goods that arrive after the order's bill settle that bill's FX difference against them (per receipt), here, under
    // the order row locks this alignment holds.
    // MED-3: and so does an order valued before a switch-off rollback, whose bills the switch still manages.
    for (const [poId, poReference] of [...purchaseFxReceivedOrders].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (!purchaseFxValuations.has(poId) && !(await purchaseFxOrderHasHistory(tx, poId))) continue
      purchaseBillFxResults.push({
        poId,
        poReference,
        result: await reconcilePurchaseBillFx(tx, { poId, connector: accountingConnector, syncEnabled: accountingSettings.syncEnabled, at: now }),
      })
    }

    return {
      kind: 'applied' as const,
      creditFloorReports: [...creditFloorByPoLine.values()],
      correctedQty: params.delta,
      allocationCount: plan.allocations.length,
      reason: `Aligned ${formatQuantity(params.delta)} from Mintsoft to ${plan.allocations.length} open ASN line${plan.allocations.length === 1 ? '' : 's'}.`,
      reservedQty: stockLevel.reservedQty,
      quantityBefore: stockLevel.quantity,
      quantityAfter: stockLevel.quantity + params.delta,
      allocations: plan.allocations.map((allocation) => {
        const candidate = candidateById.get(allocation.asnLineMapId)
        if (!candidate) {
          throw new Error(`Missing ASN line ${allocation.asnLineMapId} during alignment result mapping.`)
        }
        return {
          asnLineMapId: candidate.id,
          externalAsnId: candidate.asn.externalAsnId,
          sourceType: candidate.sourceType,
          sourceLineId: candidate.sourceLineId,
          qty: allocation.qty,
        }
      }),
    }
  }, { maxWait: 5000, timeout: 30000 }).catch((error: unknown) => {
    // A per-event FX refusal inside the transaction (a missing fx_rates rate, an unmapped variance account, a prepayment not read) rolled it back:
    // nothing was written. Reported as this alignment's reason; anything else is thrown as before.
    if (isPurchaseFxRefusalError(error) || isMissingFxRateError(error)) {
      return { kind: 'unavailable' as const, correctedQty: 0, reason: `Per-event FX refused the alignment, stock unchanged: ${error.message}` }
    }
    throw error
  })

  let alignEnqueue: StockEnqueueOutcome = 'ok'
  if (outcome.kind === 'applied') {
    // MED-5: an order whose goods were laid at the table rate while Xero sync is on and Xero holds no prepayment with its reference.
    for (const valuation of purchaseFxValuations.values()) await reportPurchaseFxFallback(valuation, 'Mintsoft alignment')
    for (const entry of purchaseBillFxResults) await reportPurchaseFxVarianceNotQueued(entry.poId, entry.poReference, entry.result)
    await reportLandedFloorCogsResults(floorCogsResults)
    // A negative landed cost larger than the goods cost was held at zero for some of these layers: the
    // durable WARNING is written now, AFTER the commit, one entry per purchase order.
    const floorReportsByPo = new Map<string, { poReference: string; entries: FlooredLandedCreditEntry[] }>()
    for (const report of outcome.creditFloorReports) {
      const group = floorReportsByPo.get(report.poId) ?? { poReference: report.poReference, entries: [] }
      group.entries.push(report.entry)
      floorReportsByPo.set(report.poId, group)
    }
    for (const [poId, group] of floorReportsByPo) {
      await logFlooredLandedCredit({
        purchaseOrderId: poId,
        context: `PO ${group.poReference} Mintsoft alignment for ${params.sku}`,
        entries: group.entries,
      })
    }
    const reservedExceedsAvailable = outcome.reservedQty > outcome.quantityAfter
    await logActivity({
      entityType: 'SYNC',
      entityId: params.binding.id,
      tag: 'sync',
      action: 'mintsoft_alignment_applied',
      description: reservedExceedsAvailable
        ? `Applied Mintsoft alignment for ${params.sku} in ${params.binding.warehouse.code} — reservations exceed aligned quantity`
        : `Applied Mintsoft alignment for ${params.sku} in ${params.binding.warehouse.code}`,
      metadata: {
        warehouseId: params.binding.warehouseId,
        productId: params.productId,
        sku: params.sku,
        delta: params.delta,
        reservedQty: outcome.reservedQty,
        quantityBefore: outcome.quantityBefore,
        quantityAfter: outcome.quantityAfter,
        reservedExceedsAvailable,
        allocations: outcome.allocations,
      },
      level: reservedExceedsAvailable ? 'WARNING' : undefined,
      resolveUser: false,
    })
    await recordWmsMutationEvent({
      connector: 'mintsoft', direction: 'INBOUND', action: 'align_up', outcome: 'SUCCEEDED',
      entityType: 'STOCK_LEVEL', entityId: params.productId, jobId: params.jobId,
      summary: `Align-up: ${params.sku} in ${params.binding.warehouse.code} raised to match Mintsoft (+${params.delta})`,
      before: { sku: params.sku, warehouseId: params.binding.warehouseId, quantity: outcome.quantityBefore, reservedQty: outcome.reservedQty },
      after: { sku: params.sku, warehouseId: params.binding.warehouseId, quantity: outcome.quantityAfter, delta: params.delta, allocations: outcome.allocations },
      triggeredBy: 'stock-sync',
    })
    alignEnqueue = await enqueueAlignmentStockSync(params.binding, params.productId, params.sku)
  }

  return {
    applied: outcome.kind === 'applied',
    ...(alignEnqueue !== 'ok' ? { stockEnqueue: alignEnqueue } : {}),
    dryRun: outcome.kind === 'dryRun',
    correctedQty: outcome.correctedQty,
    reason: outcome.reason,
  }
}

/**
 * 6oyu.1: outstanding inbound quantity for a product across OPEN Mintsoft ASNs.
 * Covers both receipts still expected (Mintsoft has not booked them in) and
 * unreconciled alignment snapshot credits (booked-in webhook not yet processed).
 * Either being positive means a lower Mintsoft balance can be receipt timing,
 * so align-down must hold.
 */
async function getOpenAsnPendingQty(binding: SyncBinding, productId: string): Promise<number> {
  const lines = await db.wmsAsnLineMap.findMany({
    where: {
      productId,
      asn: {
        connector: 'mintsoft',
        warehouseId: binding.warehouseId,
        closedAt: null,
      },
    },
    select: {
      expectedQty: true,
      qtyAccountedViaSnapshot: true,
      lastProcessedReceivedQty: true,
    },
  })

  return lines.reduce((sum, line) => {
    const expected = Number(line.expectedQty)
    const snapshot = Number(line.qtyAccountedViaSnapshot)
    const received = Number(line.lastProcessedReceivedQty)
    const pendingReceipt = Math.max(0, expected - Math.max(snapshot, received))
    const unreconciledCredit = Math.max(0, snapshot - received)
    return sum + pendingReceipt + unreconciledCredit
  }, 0)
}

/**
 * How far back an IMS-side receipt still counts as "recent" for the ASN-creation hold (days). Conservative: it covers the window in which the
 * warehouse's own book-in for a hand-made ASN can still lag an operator's receipt in IMS (the receipt-timing gap align-down must not write off).
 */
export const ASN_SHADOW_RECENT_RECEIPT_DAYS = 14

/**
 * While ASN creation is shadowed, IMS cannot see the ASNs made by hand. The only way IMS on-hand runs ahead of the warehouse through receipt timing is
 * an IMS-side receipt (purchase order or transfer) into this warehouse that the warehouse has not booked in: a purchase-order line PART received
 * (0 < received < ordered, order not cancelled or closed) with a receipt line booked into this warehouse (the receipt line's warehouse, not the order's destination), a transfer line in transit to it with something received, or a receipt movement
 * into it within ASN_SHADOW_RECENT_RECEIPT_DAYS. Returns the shadow notice for such a product and null otherwise (including when ASN creation is live),
 * so every other product aligns down exactly as it does without the hold.
 */
export async function asnShadowNoticeForProduct(warehouseId: string, productId: string, now = new Date()): Promise<string | null> {
  const notice = mintsoftAsnCreateShadowNotice()
  if (!notice) return null
  const since = new Date(now.getTime() - ASN_SHADOW_RECENT_RECEIPT_DAYS * 24 * 60 * 60 * 1000)
  const [openPoReceipt, transferLine, recent, replacedReceipts] = await Promise.all([
    // Receipts land in the warehouse chosen on each receipt line (the PO header's destination is only the fallback for a line with none), so key on those.
    // Filtered in SQL to a PART-received PO line (0 < received < ordered) of an order still outstanding, so one row is all that is needed and no cap can hide it.
    db.purchaseReceiptLine.findFirst({
      where: {
        qtyReceived: { gt: 0 },
        OR: [{ warehouseId }, { warehouseId: null, receipt: { po: { destinationWarehouseId: warehouseId } } }],
        poLine: {
          productId,
          qtyReceived: { gt: 0, lt: db.purchaseOrderLine.fields.qty },
          po: { status: { in: ['PO_SENT', 'SHIPPED', 'PARTIALLY_RECEIVED', 'PARTIALLY_RETURNED'] } },
        },
      },
      orderBy: { id: 'asc' },
      select: { id: true },
    }),
    db.stockTransferLine.findFirst({
      where: { productId, qtyReceived: { gt: 0 }, transfer: { toWarehouseId: warehouseId, status: 'IN_TRANSIT' } },
      select: { id: true },
    }),
    db.stockMovement.findFirst({
      where: { productId, toWarehouseId: warehouseId, type: { in: ['PURCHASE_RECEIPT', 'TRANSFER_IN'] }, createdAt: { gte: since } },
      select: { id: true },
    }),
    // A line with supplier replacements can be received up to its ordered quantity and still have ordered units to
    // come, which the filter on the first query cannot express. Only such lines are read, and judged by the module.
    db.purchaseReceiptLine.findMany({
      where: {
        qtyReceived: { gt: 0 },
        OR: [{ warehouseId }, { warehouseId: null, receipt: { po: { destinationWarehouseId: warehouseId } } }],
        poLine: {
          productId,
          qtyReplaced: { gt: 0 },
          po: { status: { in: ['PO_SENT', 'SHIPPED', 'PARTIALLY_RECEIVED', 'PARTIALLY_RETURNED'] } },
        },
      },
      select: { poLine: { select: { qty: true, qtyReceived: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true } } },
      distinct: ['poLineId'],
    }),
  ])
  const partReceivedWithReplacements = replacedReceipts.some(({ poLine }) => purchaseOrderLineRemainder(poLine, poLine.qtyReceived).ordinarySigned.gt(0))
  return openPoReceipt || partReceivedWithReplacements || transferLine || recent ? notice : null
}

/**
 * 6oyu.1: auto-correct a NEGATIVE Mintsoft delta (IMS holds more than the WMS)
 * by posting a downward stock adjustment against the binding's align-down
 * adjustment reason. All safety gates live in planMintsoftAlignDown; the write
 * path is the same applyStockAdjustment the manual adjustment/stocktake flows
 * use (FIFO consumption, movement value fields, inventory GL journal).
 */
type AlignDownParams = {
  binding: SyncBinding
  jobId: string
  productId: string
  sku: string
  delta: number
  imsQty: number
  wmsQty: number
  dryRun: boolean
  runStartedAt: Date
  /** When the immediately previous COMPLETED run of this binding started (null = none), read once per run. See `previousRunStartedAt` on the plan input. */
  previousRunStartedAt: Date | null
  /** Set when the cron schedule is unreadable: the plan holds with this reason. */
  scheduleHoldReason?: string | null
  /** Per-run memo of the accounting reads (settings and posting verdict are the same for every SKU of a run). */
  runMemo: AlignDownRunMemo
}

type AlignDownRunMemo = {
  settings?: ReturnType<typeof getAccountingSettings>
  verdicts: Map<string, ReturnType<typeof accountingPostingVerdictForChart>>
  /** (warehouse:product) -> the ASN-creation hold's notice for it, or null: asked once per run. */
  asnExposure: Map<string, Promise<string | null>>
}

function newAlignDownRunMemo(): AlignDownRunMemo {
  return { verdicts: new Map(), asnExposure: new Map() }
}

/**
 * Read every input of the align-down plan for one product and run the plan. Shared by the per-run circuit-breaker pre-pass (which asks
 * "what would apply?" for the whole run before any write) and by `applyMintsoftAlignDownForProduct`, so the two can never disagree.
 */
async function evaluateMintsoftAlignDown(params: AlignDownParams) {
  const [priorDiscrepancy, ignoredDiscrepancy, openAsnPendingQty, inFlightDispatch, stockLevel, alignDownReason] = await Promise.all([
    db.wmsStockDiscrepancy.findFirst({
      where: buildDiscrepancyWhere(params.binding, 'QTY_MISMATCH', params.productId, params.sku),
      select: { delta: true, lastSeenAt: true },
    }),
    // An IGNORED discrepancy is an operator's decision to leave this product alone: align-down must not write it off behind their back.
    db.wmsStockDiscrepancy.findFirst({
      where: { ...buildDiscrepancyWhere(params.binding, 'QTY_MISMATCH', params.productId, params.sku), status: 'IGNORED' },
      select: { id: true },
    }),
    getOpenAsnPendingQty(params.binding, params.productId),
    loadInFlightDispatch(db, { productId: params.productId, warehouseId: params.binding.warehouseId, now: new Date(), runStartedAt: new Date(params.runStartedAt) }),
    db.stockLevel.findUnique({
      where: {
        productId_warehouseId: {
          productId: params.productId,
          warehouseId: params.binding.warehouseId,
        },
      },
      select: { reservedQty: true },
    }),
    // Codex P2: the save-time active + GL-account validation can go stale (the
    // reason deactivated or its account removed after binding save). Without a
    // live account code applyStockAdjustment would silently skip the inventory
    // journal, so revalidate here — a stale reason degrades to a manual hold.
    params.binding.alignDownReasonId
      ? db.adjustmentReason.findUnique({
          where: { id: params.binding.alignDownReasonId },
          select: { active: true, accountCode: true },
        })
      : Promise.resolve(null),
  ])
  // A write-off with no inventory account mapped while an accounting connector is present posts a hand-post row per SKU (switch on: refused outright), so it
  // holds REGARDLESS of the stock_adjustment_reason_cost_required switch. As before, nothing holds where nothing would post (no connector, a verdict that
  // does not post, or a zero-value write-off).
  let inventoryAccountForPlan: string | null = null
  let adjustmentWouldBeRefused = false
  if (alignDownReason?.active && alignDownReason?.accountCode) {
    // A rejected read must not stay cached for the rest of the run: clear it so the next SKU asks again.
    if (!params.runMemo.settings) {
      const read = getAccountingSettings()
      params.runMemo.settings = read
      read.catch(() => { if (params.runMemo.settings === read) params.runMemo.settings = undefined })
    }
    const accountingSettings = await params.runMemo.settings
    inventoryAccountForPlan = accountingSettings.inventoryAccount
    if (!inventoryAccountForPlan && accountingSettings.connector && params.delta < 0) {
      let verdictRead = params.runMemo.verdicts.get(accountingSettings.connector)
      if (!verdictRead) {
        verdictRead = accountingPostingVerdictForChart(accountingSettings.connector, 'INVENTORY_ADJUSTMENT')
        const connectorKey = accountingSettings.connector
        const pending = verdictRead
        params.runMemo.verdicts.set(connectorKey, pending)
        pending.catch(() => { if (params.runMemo.verdicts.get(connectorKey) === pending) params.runMemo.verdicts.delete(connectorKey) })
      }
      const { verdict } = await verdictRead
      adjustmentWouldBeRefused = adjustmentPostingWouldBeRefused({
        connectorPresent: true,
        verdict,
        valueBase: await estimateFifoRemovalValue(db, params.productId, params.binding.warehouseId, Math.abs(params.delta)),
      })
    }
  }
  const reasonState = mintsoftAlignDownReasonState({
    reason: alignDownReason,
    reasonCostRequired: true,
    inventoryAccount: inventoryAccountForPlan,
    adjustmentWouldBeRefused,
  })

  const planInput = {
    delta: params.delta,
    imsQty: params.imsQty,
    wmsQty: params.wmsQty,
    reservedQty: Number(stockLevel?.reservedQty ?? 0),
    reasonConfigured: reasonState.reasonConfigured,
    ...(reasonState.inventoryAccountMissing ? { inventoryAccountMissing: true } : {}),
    thresholds: parseMintsoftThresholds(params.binding.discrepancyThresholds),
    openAsnPendingQty,
    inFlightDispatchQty: inFlightDispatch.qty,
    unlinkedOrderQty: inFlightDispatch.unlinkedQty,
    ignoredDiscrepancy: ignoredDiscrepancy != null,
    previousRunStartedAt: params.previousRunStartedAt,
    ...(params.scheduleHoldReason ? { scheduleHoldReason: params.scheduleHoldReason } : {}),
    priorDiscrepancy: priorDiscrepancy
      ? {
          delta: priorDiscrepancy.delta == null ? null : Number(priorDiscrepancy.delta),
          lastSeenAt: priorDiscrepancy.lastSeenAt,
        }
      : null,
    runStartedAt: params.runStartedAt,
  }
  // The ASN-creation hold's queries run only when the plan actually reaches that gate (a product an earlier gate holds costs none), and once per
  // (run, warehouse, product): the breaker pre-pass and the apply share the answer. A probe notice makes the plan stop at the gate; no exposure re-plans without it.
  const probe = mintsoftAsnCreateShadowNotice()
  let decision = planMintsoftAlignDown({ ...planInput, asnCreateShadowNotice: probe })
  if (decision.action === 'hold' && decision.gate === 'asn_shadow') {
    const key = `${params.binding.warehouseId}:${params.productId}`
    let exposure = params.runMemo.asnExposure.get(key)
    if (!exposure) {
      exposure = asnShadowNoticeForProduct(params.binding.warehouseId, params.productId)
      params.runMemo.asnExposure.set(key, exposure)
      const pending = exposure
      pending.catch(() => { if (params.runMemo.asnExposure.get(key) === pending) params.runMemo.asnExposure.delete(key) })
    }
    if (!(await exposure)) decision = planMintsoftAlignDown({ ...planInput, asnCreateShadowNotice: null })
  }
  return { decision, inFlightDispatch }
}

/**
 * The FIFO value (base currency) of the align-down write-offs APPLIED in this warehouse in the rolling 24 hours before `now`: the movements the
 * stock-sync jobs of the warehouse booked. Live runs only by construction (a dry run books no movement).
 */
async function sumAppliedAlignDownValue(warehouseId: string, now: Date): Promise<number> {
  const since = new Date(now.getTime() - ALIGN_DOWN_DAILY_CAP_WINDOW_MS)
  // A job starts before the movements it books, and one run is far shorter than a day: jobs from a day and a half back cover every movement in the window.
  const jobs = await db.wmsSyncJob.findMany({
    where: { connector: 'mintsoft', type: 'STOCK_SYNC', warehouseId, startedAt: { gte: new Date(since.getTime() - ALIGN_DOWN_DAILY_CAP_WINDOW_MS / 2) } },
    select: { id: true },
  })
  if (jobs.length === 0) return 0
  const total = await db.stockMovement.aggregate({
    where: { type: 'ADJUSTMENT', fromWarehouseId: warehouseId, referenceType: 'WmsSyncJob', referenceId: { in: jobs.map((job) => job.id) }, createdAt: { gte: since, lte: now } },
    _sum: { totalValueBase: true },
  })
  return toDecimal(total._sum.totalValueBase ?? 0).toNumber()
}

/**
 * PER-RUN CIRCUIT BREAKER PRE-PASS. Before any align-down of the run is applied, ask the plan which SKUs WOULD be written off (same inputs, no
 * writes) and total them. Over the binding's limits (count, share of SKUs checked, total FIFO value) ALL align-downs of the run are held.
 */
async function evaluateAlignDownRunBreaker(input: {
  binding: SyncBinding
  runStartedAt: Date
  lines: Array<{ productId: string; sku: string; imsQty: number; wmsQty: number }>
  skusChecked: number
  previousRunStartedAt: Date | null
  scheduleHoldReason?: string | null
  runMemo: AlignDownRunMemo
  /** Keeps the run's lease alive: the pre-pass reads several tables per SKU and can outlast the heartbeat interval on a large warehouse. */
  refreshLease: () => Promise<void>
}): Promise<AlignDownBreakerVerdict & { candidateCount: number; totalValue: number; candidateProductIds: Set<string>; candidateKey: string; limitsKey: string }> {
  let candidateCount = 0
  let totalValue = toDecimal(0)
  const candidateProductIds = new Set<string>()
  for (const line of input.lines) {
    await input.refreshLease()
    const delta = line.wmsQty - line.imsQty
    if (delta >= 0) continue
    const { decision } = await evaluateMintsoftAlignDown({
      binding: input.binding, jobId: '', productId: line.productId, sku: line.sku, delta, imsQty: line.imsQty, wmsQty: line.wmsQty, dryRun: true, runStartedAt: input.runStartedAt,
      previousRunStartedAt: input.previousRunStartedAt, scheduleHoldReason: input.scheduleHoldReason, runMemo: input.runMemo,
    })
    if (decision.action !== 'apply') continue
    candidateCount += 1
    candidateProductIds.add(line.productId)
    totalValue = addMoney(totalValue, await estimateFifoRemovalValue(db, line.productId, input.binding.warehouseId, Math.abs(decision.qty)))
  }
  const thresholds = parseMintsoftThresholds(input.binding.discrepancyThresholds)
  const runVerdict = evaluateAlignDownBreaker({
    candidateCount,
    totalValue: totalValue.toNumber(),
    skusChecked: input.skusChecked,
    limits: resolveAlignDownBreakerLimits(thresholds),
  })
  // The DAILY cap: what live runs already wrote off in this warehouse in the last 24 hours plus this run. Read only when the run has something to write off.
  const dailyCap = resolveAlignDownDailyCap(thresholds)
  const capVerdict = candidateCount > 0
    ? evaluateAlignDownDailyCap({ candidateCount, totalValue: totalValue.toNumber(), appliedValue: await sumAppliedAlignDownValue(input.binding.warehouseId, new Date()), cap: dailyCap })
    : ({ tripped: false } as const)
  const verdict: AlignDownBreakerVerdict = runVerdict.tripped && capVerdict.tripped
    ? { tripped: true, reason: `${runVerdict.reason} ${capVerdict.reason}` }
    : runVerdict.tripped ? runVerdict : capVerdict
  const limits = resolveAlignDownBreakerLimits(thresholds)
  // Identify the candidate SET and the limits, so a later run can tell an unchanged trip (no new notification) from a changed one.
  const candidateKey = createHash('sha1').update([...candidateProductIds].sort().join(',')).digest('hex')
  const limitsKey = `${limits.maxSkus}/${limits.maxPercent}/${limits.maxValue}/${dailyCap}`
  return { ...verdict, candidateCount, totalValue: totalValue.toNumber(), candidateProductIds, candidateKey, limitsKey }
}

const STOCK_SYNC_CRON_SLUG = 'mintsoft-stock-sync'
const STOCK_SYNC_CRON_SCHEDULE_KEY = 'cron_mintsoft_stock_sync_schedule'

/**
 * The evidence window for align-down's "previous run" (see alignDownEvidenceWindowMinutes), from the stock-sync cron schedule IN FORCE: the saved
 * Settings > System schedule, else the registry default. Fails closed: an unreadable saved schedule, or a settings read that errors, is `ok: false`.
 */
async function resolveAlignDownEvidenceWindow(syncFrequencyMinutes: number): Promise<{ ok: true; minutes: number } | { ok: false; reason: string }> {
  const job = getAllCronJobs().find((j) => j.slug === STOCK_SYNC_CRON_SLUG)
  let saved: string | null
  let enabledRow: string | null
  let legacyRow: string | null = null
  try {
    saved = (await db.setting.findUnique({ where: { key: STOCK_SYNC_CRON_SCHEDULE_KEY }, select: { value: true } }))?.value ?? null
    enabledRow = (await db.setting.findUnique({ where: { key: `cron_${job?.settingKey ?? 'mintsoft_stock_sync'}_enabled` }, select: { value: true } }))?.value ?? null
    if (job?.legacyEnabledKey) legacyRow = (await db.setting.findUnique({ where: { key: job.legacyEnabledKey }, select: { value: true } }))?.value ?? null
  } catch {
    return { ok: false, reason: 'the schedule setting could not be read' }
  }
  // A cron that is OFF (as the crontab builder resolves it) never fires: runs are manual, so the schedule says nothing about their spacing and the
  // old one-hour gap term applies.
  const cronOn = resolveCronEnablement({ canonical: enabledRow, legacy: legacyRow, hasLegacyKey: Boolean(job?.legacyEnabledKey), defaultEnabled: job?.defaultEnabled ?? false })
  if (!cronOn) return { ok: true, minutes: alignDownEvidenceWindowMinutes(syncFrequencyMinutes, 60 * 60_000)! }
  const gap = resolveCronMaxGap(STOCK_SYNC_CRON_SLUG, saved)
  if (!gap.ok) return { ok: false, reason: gap.reason }
  const minutes = alignDownEvidenceWindowMinutes(syncFrequencyMinutes, gap.maxGapMs)
  return minutes == null ? { ok: false, reason: 'the schedule has no usable interval' } : { ok: true, minutes }
}

/**
 * The run whose recorded breaker state the current run compares against: the latest LIVE COMPLETED run that started before this one. A dry run or a
 * FAILED run in between carries no notification state, so they are skipped; an `alignment-exit` handover is skipped like everywhere else.
 * Scanned in pages back to BREAKER_STATE_LOOKBACK_DAYS rather than a fixed handful of rows: an unconfirmed binding records one dry run per sync
 * interval until it is confirmed (a dry run is evidence for a week), so ten rows is only ~2.5 hours at a 15-minute frequency, after which a
 * still-tripped breaker would look new and page the recipients again. Older state than the lookback is stale and a fresh page is acceptable.
 */
const BREAKER_STATE_LOOKBACK_DAYS = 14
const BREAKER_STATE_PAGE = 100
export async function findBreakerSourceJob(warehouseId: string, currentJobId: string, jobStartedAt: Date) {
  const floor = new Date(jobStartedAt.getTime() - BREAKER_STATE_LOOKBACK_DAYS * 24 * 60 * 60_000)
  // Compound (startedAt, id) cursor: several runs can share a start time, and a cursor on startedAt alone would step past the ones that share the
  // last row of a page. `after` is the last row read: the next page is everything strictly before it in the (startedAt desc, id desc) order.
  let after: { startedAt: Date; id: string } | null = null
  for (;;) {
    const rows: Array<{ id: string; startedAt: Date; summary: Prisma.JsonValue; triggeredBy: string | null }> = await db.wmsSyncJob.findMany({
      where: {
        connector: 'mintsoft', type: 'STOCK_SYNC', warehouseId, id: { not: currentJobId }, status: { in: ['SUCCEEDED', 'PARTIAL'] },
        ...(after
          ? { OR: [{ startedAt: { lt: after.startedAt, gte: floor } }, { startedAt: after.startedAt, id: { lt: after.id } }] }
          : { startedAt: { lt: jobStartedAt, gte: floor } }),
      },
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      take: BREAKER_STATE_PAGE,
      select: { id: true, startedAt: true, summary: true, triggeredBy: true },
    })
    const found = rows.find((row) => {
      const summary = row.summary as { dryRun?: boolean; handover?: boolean } | null
      // An alignment-exit handover is NOT skipped here (unlike the previous-run choice): leaving the mode ends the breaker episode, so the first trip
      // after re-confirmation notifies again; any handover carries no breaker state.
      return summary?.dryRun !== true
    })
    if (found) return found
    if (rows.length < BREAKER_STATE_PAGE) return null
    const last = rows[rows.length - 1]!
    after = { startedAt: last.startedAt, id: last.id }
  }
}

const UNLINKED_BLOCK_GATE = 'WMS_UNLINKED_ORDER_BLOCKS_ALIGN_DOWN'

/** Close the operator rows of orders that no longer block align-down (linked, shipped, cancelled, allocation released). */
async function resolveClearedUnlinkedBlocks(): Promise<void> {
  const open = await db.refusedAction.findMany({
    where: { action: 'WMS_ALIGN_DOWN_BLOCKED', gate: UNLINKED_BLOCK_GATE, entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, resolvedAt: null },
    select: { entityId: true },
    take: 1000,
  })
  if (open.length === 0) return
  const stillBlocking = await orderIdsStillUnlinked(db, open.map((row) => row.entityId))
  for (const row of open) {
    if (stillBlocking.has(row.entityId)) continue
    await resolveRefusedActions(db, { entityType: REFUSED_ACTION_ENTITY_SALES_ORDER, entityId: row.entityId, action: 'WMS_ALIGN_DOWN_BLOCKED', gate: UNLINKED_BLOCK_GATE }, 'NO_LONGER_NEEDED')
  }
}

async function applyMintsoftAlignDownForProduct(params: AlignDownParams & { breakerHoldReason?: string | null; allowedProductIds?: ReadonlySet<string> | null }): Promise<{
  applied: boolean
  dryRun: boolean
  stockEnqueue?: Exclude<StockEnqueueOutcome, 'ok'>
  reason: string
}> {
  const { decision, inFlightDispatch } = await evaluateMintsoftAlignDown(params)

  if (decision.action === 'hold') {
    // Logged only when this gate DECIDED the hold: a SKU held for an earlier reason (reservation, ASN, threshold) is not also reported as in flight.
    if (decision.gate === 'in_flight') {
      await logActivity({
        entityType: 'SYNC',
        entityId: params.binding.id,
        tag: 'sync',
        action: 'mintsoft_align_down_held_in_flight',
        description: `Held Mintsoft align-down for ${params.sku} in ${params.binding.warehouse.code}: ${describeInFlightHolds(inFlightDispatch.holds)}`,
        metadata: { productId: params.productId, sku: params.sku, warehouseId: params.binding.warehouseId, holds: inFlightDispatch.holds },
        resolveUser: false,
      })
    }
    if (decision.gate === 'unlinked') {
      await logActivity({
        entityType: 'SYNC',
        entityId: params.binding.id,
        tag: 'sync',
        action: 'mintsoft_align_down_held_unlinked_order',
        description: `Held Mintsoft align-down for ${params.sku} in ${params.binding.warehouse.code}: open orders with no IMS push link to Mintsoft (${describeUnlinkedHolds(inFlightDispatch.unlinkedHolds)})`,
        metadata: { productId: params.productId, sku: params.sku, warehouseId: params.binding.warehouseId, holds: inFlightDispatch.unlinkedHolds },
        resolveUser: false,
      })
      // An unlinked order keeps blocking however old it is, but one that has stood past the alert age is put in front of an operator: one row per order.
      const now = new Date()
      for (const hold of longUnlinkedHolds(inFlightDispatch.unlinkedHolds, now)) {
        await recordRefusedAction(db, {
          entityType: REFUSED_ACTION_ENTITY_SALES_ORDER,
          entityId: hold.orderId,
          action: 'WMS_ALIGN_DOWN_BLOCKED',
          gate: UNLINKED_BLOCK_GATE,
          permanence: 'RETRYABLE',
          severity: 'MEDIUM',
          intent: { orderNumber: hold.orderNumber, warehouseCode: params.binding.warehouse.code, units: hold.qty },
          detail: describeLongUnlinkedBlock(hold, params.binding.warehouse.code, now),
          now,
        })
      }
    }
    return { applied: false, dryRun: false, reason: decision.reason }
  }

  if (params.breakerHoldReason) {
    return { applied: false, dryRun: false, reason: params.breakerHoldReason }
  }

  // The breaker judged the pre-pass's candidate set. A SKU that became eligible between the pre-pass and now (a despatch landing, a hold clearing) was
  // not counted, so applying it would write off beyond what the breaker approved: it waits for the next run.
  if (params.allowedProductIds && !params.allowedProductIds.has(params.productId)) {
    return { applied: false, dryRun: false, reason: 'Held: this SKU became eligible after the run\'s circuit-breaker check, so it was not counted in it; align-down for it waits for the next run.' }
  }

  if (params.dryRun) {
    return {
      applied: false,
      dryRun: true,
      reason: `Dry run: would align ${params.sku} down ${formatQuantity(Math.abs(decision.qty))} (${formatQuantity(params.imsQty)} → ${formatQuantity(params.wmsQty)}).`,
    }
  }

  const outcome = await db.$transaction(async (tx) => {
    // Re-check the on-hand quantity UNDER the lock: the delta was computed from a
    // fetch made earlier in the sweep, and a dispatch/receipt landing in between
    // would make it stale — applying it anyway would overshoot the correction.
    // THIS is the double-booking guard (a write-off racing a shipment or receipt); the idempotency token only
    // makes a replay of the same job+product resolve to the same movement.
    const locked = await lockStockLevelForAlignment(tx, params.productId, params.binding.warehouseId)
    if (locked.quantity !== params.imsQty) {
      return {
        applied: false as const,
        reason: `IMS stock moved during the sync run (${formatQuantity(params.imsQty)} → ${formatQuantity(locked.quantity)}); align-down skipped this run.`,
      }
    }

    // The reservation gate re-read UNDER the lock: a reservation landing between planning and here must give a clean hold, not an
    // error out of applyStockAdjustment (which refuses to drive on-hand below reservedQty).
    if (params.wmsQty < Number(locked.reservedQty)) {
      return {
        applied: false as const,
        reason: `Aligning down to ${formatQuantity(params.wmsQty)} would drive on-hand below the ${formatQuantity(Number(locked.reservedQty))} now reserved for open orders (reserved during the sync run); align-down skipped this run.`,
      }
    }

    // Re-checked HERE, under the stock-level lock and at the moment of the write, not only at planning time:
    // a despatch or a snapshot going stale between the two must not let the write-off through (o3d-hqvrp.118).
    const inFlightNow = await loadInFlightDispatch(tx, {
      productId: params.productId,
      warehouseId: params.binding.warehouseId,
      now: new Date(),
      runStartedAt: new Date(params.runStartedAt),
    })
    if (inFlightNow.unlinkedQty > 0) {
      return {
        applied: false as const,
        reason: `${inFlightNow.unlinkedQty} unit(s) of ${params.sku} are allocated to open orders with no IMS push link to Mintsoft (${describeUnlinkedHolds(inFlightNow.unlinkedHolds)}); align-down skipped this run.`,
      }
    }
    if (inFlightNow.qty > 0) {
      return {
        applied: false as const,
        reason: `${inFlightNow.qty} unit(s) of ${params.sku} may be despatched at the WMS and not yet recorded as shipped in IMS (${describeInFlightHolds(inFlightNow.holds)}); align-down skipped this run.`,
      }
    }

    const applied = await applyStockAdjustment({
      tx,
      productId: params.productId,
      warehouseId: params.binding.warehouseId,
      qty: decision.qty,
      reasonId: params.binding.alignDownReasonId ?? undefined,
      note: `Mintsoft Align To WMS: aligned down from ${formatQuantity(params.imsQty)} to ${formatQuantity(params.wmsQty)}`,
      referenceType: 'WmsSyncJob',
      referenceId: params.jobId,
      idempotencyToken: mintsoftAlignDownIdempotencyToken(params.jobId, params.productId),
    })

    return {
      applied: true as const,
      reason: `Aligned ${params.sku} down ${formatQuantity(Math.abs(decision.qty))} to match Mintsoft (${formatQuantity(params.imsQty)} → ${formatQuantity(params.wmsQty)}).`,
      movementId: applied.movementId,
      reservedQty: locked.reservedQty,
    }
  }, { maxWait: 5000, timeout: 30000 })

  let alignEnqueue: StockEnqueueOutcome = 'ok'
  if (outcome.applied) {
    await logActivity({
      entityType: 'SYNC',
      entityId: params.binding.id,
      tag: 'sync',
      action: 'mintsoft_align_down_applied',
      description: `Applied Mintsoft align-down for ${params.sku} in ${params.binding.warehouse.code} (${formatQuantity(params.imsQty)} → ${formatQuantity(params.wmsQty)})`,
      metadata: {
        warehouseId: params.binding.warehouseId,
        productId: params.productId,
        sku: params.sku,
        delta: params.delta,
        quantityBefore: params.imsQty,
        quantityAfter: params.wmsQty,
        reservedQty: outcome.reservedQty,
        movementId: outcome.movementId,
        adjustmentReasonId: params.binding.alignDownReasonId,
      },
      level: 'WARNING',
      resolveUser: false,
    })
    await recordWmsMutationEvent({
      connector: 'mintsoft', direction: 'INBOUND', action: 'align_down', outcome: 'SUCCEEDED',
      entityType: 'STOCK_LEVEL', entityId: params.productId, jobId: params.jobId,
      summary: `Align-down: ${params.sku} in ${params.binding.warehouse.code} lowered to match Mintsoft (${params.imsQty} → ${params.wmsQty})`,
      before: { sku: params.sku, warehouseId: params.binding.warehouseId, quantity: params.imsQty, reservedQty: outcome.reservedQty },
      after: { sku: params.sku, warehouseId: params.binding.warehouseId, quantity: params.wmsQty, delta: params.delta, movementId: outcome.movementId, adjustmentReasonId: params.binding.alignDownReasonId },
      triggeredBy: 'stock-sync',
    })
    alignEnqueue = await enqueueAlignmentStockSync(params.binding, params.productId, params.sku)
  }

  return { applied: outcome.applied, dryRun: false, ...(alignEnqueue !== 'ok' ? { stockEnqueue: alignEnqueue } : {}), reason: outcome.reason }
}

/** In-app warning to the binding's report recipients (matched to IMS users by email). Returns how many users were notified. */
async function notifyBindingRecipients(binding: SyncBinding, title: string, message: string): Promise<number> {
  if (binding.reportRecipients.length === 0) return 0

  const recipients = binding.reportRecipients.map((recipient) => recipient.trim().toLowerCase()).filter(Boolean)
  if (recipients.length === 0) return 0

  const users = await db.user.findMany({
    where: {
      email: {
        in: recipients,
        mode: 'insensitive',
      },
    },
    select: {
      id: true,
      email: true,
    },
  })

  await Promise.all(users.map((user) => (
    notify({
      userId: user.id,
      type: 'warning',
      title,
      message,
      actionUrl: '/sync?connector=mintsoft',
    })
  )))

  return users.length
}

async function updateBindingSyncState(bindingId: string, status: 'SUCCEEDED' | 'PARTIAL' | 'FAILED', scheduleAnchorAt: Date) {
  await db.externalWmsBinding.update({
    where: { id: bindingId },
    data: {
      // The run's START, which the cron due rule counts from. The success anchor below stays the finish time.
      lastStockSyncAt: scheduleAnchorAt,
      lastStockSyncStatus: status,
      // Only a run that actually completed its checks heals the watchdog's
      // stale-sync alert and advances its staleness anchor (Codex r4/r5: a
      // FAILED run advancing the anchor kept a permanently failing binding
      // "fresh", so the first stale alert would never fire).
      ...(status === 'FAILED' ? {} : { staleSyncAlertedAt: null, lastStockSyncSuccessAt: new Date() }),
    },
  })
}

async function completeJob(
  jobId: string,
  status: 'SUCCEEDED' | 'PARTIAL' | 'FAILED',
  counters: Omit<MintsoftStockSyncResult, 'bindingId' | 'warehouseId' | 'warehouseCode' | 'jobId' | 'status' | 'notifiedUsers' | 'skippedReason'>,
  summary: SyncSummary,
  leaseToken?: string,
  client: Pick<typeof db, 'wmsSyncJob'> = db,
): Promise<boolean> {
  const updated = await client.wmsSyncJob.updateMany({
    where: {
      id: jobId,
      ...(leaseToken
        ? {
            status: 'RUNNING',
            AND: [{ summary: { path: ['leaseToken'], equals: leaseToken } }],
          }
        : {}),
    },
    data: {
      status,
      finishedAt: new Date(),
      totalChecked: counters.totalChecked,
      matched: counters.matched,
      mismatched: counters.mismatched,
      corrected: counters.corrected,
      skipped: counters.skipped,
      errors: counters.errors,
      summary: (
        leaseToken
          ? { ...summary, leaseToken }
          : summary
      ) as Prisma.InputJsonValue,
    },
  })

  return updated.count === 1
}

/** The run is no longer this worker's to complete: everything written with the completion rolls back. */
class StockSyncLeaseLostError extends Error {
  constructor() {
    super('Mintsoft stock sync lease was lost before completion')
  }
}

/** This worker's own committed completion of the job, or null when there is none (still RUNNING, FAILED, or unreadable). */
async function readOwnCompletion(jobId: string, leaseToken: string): Promise<{ status: 'SUCCEEDED' | 'PARTIAL'; errors: number; notifiedUsers: number } | null> {
  try {
    const job = await db.wmsSyncJob.findFirst({
      where: { id: jobId, AND: [{ summary: { path: ['leaseToken'], equals: leaseToken } }] },
      select: { status: true, errors: true, summary: true },
    })
    if (!job || (job.status !== 'SUCCEEDED' && job.status !== 'PARTIAL')) return null
    return { status: job.status, errors: job.errors, notifiedUsers: (job.summary as { notifiedUsers?: number } | null)?.notifiedUsers ?? 0 }
  } catch (error) {
    console.error(error)
    return null
  }
}

async function updateBindingSyncStateIfCurrent(
  bindingId: string,
  status: 'SUCCEEDED' | 'PARTIAL' | 'FAILED',
  jobId: string,
  leaseToken: string,
  scheduleAnchorAt: Date,
): Promise<boolean> {
  const job = await db.wmsSyncJob.findFirst({
    where: {
      id: jobId,
      AND: [{ summary: { path: ['leaseToken'], equals: leaseToken } }],
    },
    select: {
      id: true,
      status: true,
    },
  })

  if (!job || job.status !== status) {
    return false
  }

  await updateBindingSyncState(bindingId, status, scheduleAnchorAt)
  return true
}

export async function runStockSyncForBinding(
  bindingId: string,
  triggeredBy: string,
  options: {
    /** When the scheduled run was fired. The cron runs bindings one after another, so a later binding starts after its firing. */
    firedAt?: Date
  } = {},
): Promise<MintsoftStockSyncResult> {
  const reservation = await reserveStockSyncJob(bindingId, triggeredBy)
  if (!reservation.binding) {
    return {
      bindingId,
      warehouseId: '',
      warehouseCode: '',
      jobId: null,
      status: 'FAILED',
      totalChecked: 0,
      matched: 0,
      mismatched: 0,
      corrected: 0,
      skipped: 0,
      errors: 1,
      notifiedUsers: 0,
      alignmentPreviews: 0,
      skippedReason: reservation.skippedReason,
    }
  }

  const binding = reservation.binding
  if (reservation.skippedReason) {
    return {
      bindingId: binding.id,
      warehouseId: binding.warehouseId,
      warehouseCode: binding.warehouse.code,
      jobId: reservation.jobId,
      status: 'SKIPPED',
      totalChecked: 0,
      matched: 0,
      mismatched: 0,
      corrected: 0,
      skipped: 0,
      errors: 0,
      notifiedUsers: 0,
      alignmentPreviews: 0,
      skippedReason: reservation.skippedReason,
    }
  }

  const job = { id: reservation.jobId! }
  const leaseToken = reservation.leaseToken!
  const scheduleAnchorAt = options.firedAt ?? (reservation.startedAt as Date)

  const counters = {
    totalChecked: 0,
    matched: 0,
    mismatched: 0,
    corrected: 0,
    alignmentPreviews: 0,
    skipped: 0,
    errors: 0,
  }

  let thresholdBreaches = 0
  // Align-downs actually written this run (the breaker's "cleared" notice is sent only after one).
  let alignDownApplied = 0
  // Storefront stock enqueues that failed after an applied alignment (the store may keep the old quantity, after an align-down a higher one), and those the hold refused.
  let stockEnqueueFailures = 0
  let stockEnqueueHeld = 0
  const alignmentDryRun = binding.stockSyncMode === 'ALIGN_TO_WMS' && !binding.alignmentConfirmedAt
  // 6oyu.1: align-down's persistence gate compares the prior discrepancy's
  // lastSeenAt against this run's start — a row written by THIS run must not
  // count as prior evidence.
  const runStartedAt = new Date()
  let lastHeartbeatAt = Date.now()

  try {
    const refreshLease = async (force = false) => {
      if (!force && Date.now() - lastHeartbeatAt < STOCK_SYNC_HEARTBEAT_INTERVAL) {
        return
      }

      const kept = await heartbeatStockSyncJob(job.id, binding, leaseToken)
      if (!kept) {
        throw new Error('Mintsoft stock sync lease was lost')
      }
      lastHeartbeatAt = Date.now()
    }

    const connector = getWmsConnector('mintsoft')
    // `onHand` (Mintsoft TotalStockLevel), never `available` (Level): IMS stock_levels.quantity is
    // physical on hand with reservations tracked separately, so the comparison, the snapshot's
    // externalQty and every discrepancy figure below are on-hand figures. A response that cannot
    // supply on-hand for every row throws here and fails the run (see normalizeMintsoftStockLevels).
    const fetchedLines = await connector.fetchStockLevels(binding.externalWarehouseId)
    await refreshLease(true)
    const stockLines = consolidateMintsoftStockLines(fetchedLines)
    const thresholds = parseMintsoftThresholds(binding.discrepancyThresholds)
    const skus = stockLines.map((line) => line.sku)
    const returnedSkus = new Set(skus)

    const products = skus.length > 0
      ? await db.product.findMany({
          where: { sku: { in: skus } },
          select: {
            id: true,
            sku: true,
            name: true,
            type: true,
          },
        })
      : []

    const productBySku = new Map(products.map((product) => [product.sku, product]))
    const productIds = products.map((product) => product.id)
    const stockLevels = productIds.length > 0
      ? await db.stockLevel.findMany({
          where: {
            warehouseId: binding.warehouseId,
            productId: { in: productIds },
          },
          select: {
            productId: true,
            quantity: true,
          },
        })
      : []
    const stockLevelByProductId = new Map(stockLevels.map((level) => [level.productId, level]))
    const missingSnapshotRows = await db.wmsStockSnapshot.findMany({
      where: {
        connector: 'mintsoft',
        warehouseId: binding.warehouseId,
        ...(productIds.length > 0 ? { productId: { notIn: productIds } } : {}),
      },
      select: {
        productId: true,
        externalQty: true,
        product: {
          select: {
            sku: true,
            name: true,
          },
        },
      },
    })
    const missingSnapshotProductIds = missingSnapshotRows.map((row) => row.productId)
    const excludedAdditionalStockProductIds = [...productIds, ...missingSnapshotProductIds]
    const missingSnapshotStockLevels = missingSnapshotProductIds.length > 0
      ? await db.stockLevel.findMany({
          where: {
            warehouseId: binding.warehouseId,
            productId: { in: missingSnapshotProductIds },
          },
          select: {
            productId: true,
            quantity: true,
            product: {
              select: {
                sku: true,
                name: true,
              },
            },
          },
        })
      : []
    const additionalStockLevels = await db.stockLevel.findMany({
      where: {
        warehouseId: binding.warehouseId,
        quantity: { not: 0 },
        ...(excludedAdditionalStockProductIds.length > 0
          ? { productId: { notIn: excludedAdditionalStockProductIds } }
          : {}),
      },
      select: {
        productId: true,
        quantity: true,
        product: {
          select: {
            sku: true,
            name: true,
          },
        },
      },
    })

    // Every difference this run finds, for the operator alert (sent once the run has completed its checks).
    const differences: StockDifference[] = []
    const unevaluatedSkus = new Set<string>()
    const logRows: Array<Prisma.WmsSyncLogCreateManyInput> = []
    // PER-RUN CIRCUIT BREAKER (align-down only): what WOULD the run write off, in total? Over the limits, every align-down of this run holds.
    let alignDownBreaker: (AlignDownBreakerVerdict & { candidateCount: number; totalValue: number; candidateProductIds: Set<string>; candidateKey: string; limitsKey: string }) | null = null
    // The IMMEDIATELY PREVIOUS run of this binding, read once: the persistence gate needs it to be a COMPLETED run (its start is the evidence floor) and the
    // breaker's notification compares this run against its recorded state.
    // Only runs that STARTED BEFORE this one count (a later-stamped row is never "previous"). A synthetic handover row (a SUCCEEDED job that observed
    // nothing, written when the binding is saved away from Align To WMS) is skipped ONLY for `manual:alignment-exit` (leaving the mode and coming back).
    // A `manual:disable` handover (deactivating the binding) is kept as a BARRIER: it becomes the previous run, no sighting is newer than it, so the first
    // run after reactivation re-arms instead of writing off on weeks-old evidence.
    const jobStartedAt = reservation.startedAt as Date
    const previousRows = binding.stockSyncMode === 'ALIGN_TO_WMS'
      ? (await db.wmsSyncJob.findMany({
          where: {
            connector: 'mintsoft', type: 'STOCK_SYNC', warehouseId: binding.warehouseId, id: { not: job.id },
            startedAt: { lt: jobStartedAt },
          },
          orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
          take: 10,
          select: { status: true, startedAt: true, summary: true, triggeredBy: true },
        })).filter((row) => !((row.summary as { handover?: boolean } | null)?.handover === true && row.triggeredBy === 'manual:alignment-exit'))
      : []
    const previousJob = previousRows[0] ?? null
    const previousRunCompleted = previousJob != null && (previousJob.status === 'SUCCEEDED' || previousJob.status === 'PARTIAL')
    // A previous run older than 3 sync intervals plus the LONGEST gap of the stock-sync cron schedule is not "the run before" (a binding left idle, or
    // a cron switched off): re-arm rather than treat weeks-old evidence as consecutive. The gap comes from the schedule actually in force (a 2-hourly
    // cron makes consecutive runs ~120 minutes apart); when it cannot be read the evidence's age cannot be judged, so align-down does not fire.
    const evidenceWindow = binding.stockSyncMode === 'ALIGN_TO_WMS' ? await resolveAlignDownEvidenceWindow(binding.syncFrequencyMinutes) : null
    const evidenceWindowMinutes = evidenceWindow?.ok ? evidenceWindow.minutes : null
    const previousAgeMs = previousJob != null ? jobStartedAt.getTime() - previousJob.startedAt.getTime() : 0
    const previousRunTooOld = previousJob != null && evidenceWindowMinutes != null && previousAgeMs > evidenceWindowMinutes * 60_000
    const previousRunStartedAt = previousRunCompleted && evidenceWindowMinutes != null && !previousRunTooOld ? previousJob.startedAt : null
    // Surfaced on the job summary so an operator can see WHY a run only re-armed instead of writing off.
    const alignDownRearm: { reason: string; scheduleUnreadable?: true } | null = evidenceWindow && !evidenceWindow.ok
      ? { scheduleUnreadable: true, reason: `Align-down did not act: the stock-sync cron schedule could not be read (${evidenceWindow.reason}), so the age of the previous run cannot be judged; fix the schedule in Settings > System.` }
      : previousRunTooOld && previousJob != null && evidenceWindowMinutes != null
        ? { reason: `Previous run too old: it started ${Math.round(previousAgeMs / 60_000)} minutes ago, beyond the ${evidenceWindowMinutes} minutes this binding allows (3 sync intervals plus the longest gap of the cron schedule, at most 26 hours, and never over 48 hours in all); align-down re-armed instead of acting on it.` }
        : null
    // The breaker's notification state comes from the latest LIVE COMPLETED run (a FAILED run in between, or a dry run, carries no notification state; any handover, including alignment-exit, is a barrier).
    const breakerSourceJob = binding.stockSyncMode === 'ALIGN_TO_WMS' ? await findBreakerSourceJob(binding.warehouseId, job.id, jobStartedAt) : null
    const previousBreakerState = (breakerSourceJob?.summary as { alignDownBreaker?: { tripped?: boolean; candidateKey?: string; limitsKey?: string } } | null)?.alignDownBreaker
    const alignDownRunMemo = newAlignDownRunMemo()
    if (binding.stockSyncMode === 'ALIGN_TO_WMS') {
      const breakerLines: Array<{ productId: string; sku: string; imsQty: number; wmsQty: number }> = []
      for (const line of stockLines) {
        const product = productBySku.get(line.sku)
        if (!product) continue
        breakerLines.push({ productId: product.id, sku: product.sku, imsQty: Number(stockLevelByProductId.get(product.id)?.quantity ?? 0), wmsQty: line.onHand })
      }
      // `skusChecked` is every line the run checks, resolvable or not.
      alignDownBreaker = await evaluateAlignDownRunBreaker({ binding, runStartedAt, lines: breakerLines, skusChecked: stockLines.length, previousRunStartedAt, scheduleHoldReason: alignDownRearm && evidenceWindow && !evidenceWindow.ok ? alignDownRearm.reason : null, runMemo: alignDownRunMemo, refreshLease: () => refreshLease() })
      await refreshLease(true)
    }
    // Per-event FX (MED-B): one memo for the whole sweep, so an order is asked about its Xero prepayment at most once however many products it carries.
    const purchaseFxMemo = newPurchaseFxSweepMemo()

    for (const line of stockLines) {
      await refreshLease()
      counters.totalChecked += 1

      try {
        const product = productBySku.get(line.sku)
        // NOTHING TO COMPARE: a Mintsoft bundle's quantity is derived from its components, a non-inventory product is not tracked, and a SKU
        // IMS does not know with none on hand (old, renamed or parent SKUs) is no stock at all. IMS holds no stock for any of them, so a
        // difference is noise. A row IMS DOES hold stock for is still compared.
        const holdsNoImsStock = !product || Number(stockLevelByProductId.get(product.id)?.quantity ?? 0) === 0
        const notCompared: keyof typeof NOT_COMPARED_NOTES | null = !holdsNoImsStock
          ? null
          : line.isBundle ? 'BUNDLE_NOT_COMPARED'
          : product?.type === 'NON_INVENTORY' ? 'NON_INVENTORY_NOT_COMPARED'
          : !product && line.onHand === 0 && line.sku.trim() !== '' ? 'UNKNOWN_SKU_WITHOUT_STOCK'
          : null
        if (notCompared) {
          counters.skipped += 1
          await resolveOpenDiscrepancies(binding, product?.id ?? null, line.sku, NOT_COMPARED_NOTES[notCompared])
          if (product) {
            await db.wmsStockSnapshot.deleteMany({ where: { connector: 'mintsoft', warehouseId: binding.warehouseId, productId: product.id } })
          }
          logRows.push({
            jobId: job.id,
            sku: line.sku,
            productId: product?.id ?? null,
            action: 'noop',
            wmsQty: line.onHand,
            delta: null,
            reason: notCompared,
            payload: (line.raw ?? {}) as Prisma.InputJsonValue,
          })
          continue
        }
        if (!product) {
          counters.mismatched += 1
          // productBySku is built from an unfiltered Product-by-SKU lookup, so a miss
          // on a real SKU means the product is absent from IMS entirely — distinct
          // from a line that carries no SKU to resolve at all (6oyu.17).
          const category = classifyUnresolvedWmsSku(line.sku)
          await upsertDiscrepancy({
            binding,
            category,
            productId: null,
            sku: line.sku,
            imsValue: null,
            wmsValue: formatQuantity(line.onHand),
            delta: null,
            message: category === 'MISSING_IN_IMS'
              ? `Mintsoft holds stock for SKU ${line.sku}, which has no matching IMS product. Create or import the product in IMS.`
              : 'Mintsoft returned a stock line with no SKU, so it cannot be resolved to an IMS product. Fix the product record in Mintsoft.',
          })

          if (category === 'MISSING_IN_IMS') {
            differences.push({ productId: null, sku: line.sku, name: null, imsQty: null, wmsQty: line.onHand, timing: null })
          }

          logRows.push({
            jobId: job.id,
            sku: line.sku,
            productId: null,
            action: 'discrepancy',
            wmsQty: line.onHand,
            delta: null,
            reason: category,
            payload: (line.raw ?? {}) as Prisma.InputJsonValue,
          })
          continue
        }

        const imsQty = Number(stockLevelByProductId.get(product.id)?.quantity ?? 0)
        const wmsQty = line.onHand
        const delta = wmsQty - imsQty

        await db.wmsStockSnapshot.upsert({
          where: {
            connector_warehouseId_productId: {
              connector: 'mintsoft',
              warehouseId: binding.warehouseId,
              productId: product.id,
            },
          },
          create: {
            connector: 'mintsoft',
            warehouseId: binding.warehouseId,
            productId: product.id,
            externalQty: wmsQty,
            imsQtyAtSync: imsQty,
            lastSeenAt: new Date(),
          },
          update: {
            externalQty: wmsQty,
            imsQtyAtSync: imsQty,
            lastSeenAt: new Date(),
          },
        })

        if (delta === 0) {
          counters.matched += 1
          await resolveOpenDiscrepancies(binding, product.id, product.sku)
          logRows.push({
            jobId: job.id,
            sku: product.sku,
            productId: product.id,
            action: 'noop',
            imsQtyBefore: imsQty,
            imsQtyAfter: imsQty,
            wmsQty,
            delta: 0,
            reason: 'MATCHED',
            payload: (line.raw ?? {}) as Prisma.InputJsonValue,
          })
          continue
        }

        counters.mismatched += 1

        if (binding.stockSyncMode === 'ALIGN_TO_WMS' && delta > 0) {
          const alignment = await applyMintsoftAlignmentForProduct({
            binding,
            jobId: job.id,
            productId: product.id,
            sku: product.sku,
            delta,
            // The IMS side the delta was subtracted from, so the alignment can tell
            // under its own lock whether that quantity still stands (Codex r12
            // HIGH-1). Same pair the align-down call below passes.
            imsQty,
            dryRun: alignmentDryRun,
            purchaseFxMemo,
          })

          if (alignment.stockEnqueue === 'failed') stockEnqueueFailures += 1
          else if (alignment.stockEnqueue === 'held') stockEnqueueHeld += 1
          if (alignment.applied || alignment.dryRun) {
            if (alignment.applied) {
              counters.corrected += 1
              await resolveOpenDiscrepancies(binding, product.id, product.sku)
            } else {
              counters.alignmentPreviews += 1
              // A preview changed nothing: the difference is still there for the alert, with the same receipt timing as any other surplus.
              differences.push({
                productId: product.id, sku: product.sku, name: product.name, imsQty, wmsQty,
                timing: await detectReceiptTimingConflict(binding, product.id, delta),
              })
            }
            logRows.push({
              jobId: job.id,
              sku: product.sku,
              productId: product.id,
              action: alignment.applied ? 'corrected' : 'discrepancy',
              imsQtyBefore: imsQty,
              imsQtyAfter: alignment.applied ? wmsQty : imsQty,
              wmsQty,
              delta,
              reason: alignment.applied ? alignment.reason : `DRY_RUN_PREVIEW: ${alignment.reason}`,
              payload: (line.raw ?? {}) as Prisma.InputJsonValue,
            })
            continue
          }
        }

        // 6oyu.1: align-down. A held decision falls through to the normal
        // discrepancy upsert below carrying the hold reason, which both surfaces
        // WHY it stayed manual and arms the persistence gate for the next run
        // (the gate reads the discrepancy this run writes).
        let alignDownHoldReason: string | null = null
        if (binding.stockSyncMode === 'ALIGN_TO_WMS' && delta < 0) {
          const alignDown = await applyMintsoftAlignDownForProduct({
            binding,
            jobId: job.id,
            productId: product.id,
            sku: product.sku,
            delta,
            imsQty,
            wmsQty,
            dryRun: alignmentDryRun,
            runStartedAt,
            previousRunStartedAt,
            scheduleHoldReason: alignDownRearm && evidenceWindow && !evidenceWindow.ok ? alignDownRearm.reason : null,
            runMemo: alignDownRunMemo,
            breakerHoldReason: alignDownBreaker?.tripped ? alignDownBreaker.reason : null,
            allowedProductIds: alignDownBreaker ? alignDownBreaker.candidateProductIds : null,
          })

          if (alignDown.stockEnqueue === 'failed') stockEnqueueFailures += 1
          else if (alignDown.stockEnqueue === 'held') stockEnqueueHeld += 1
          if (alignDown.applied) {
            alignDownApplied += 1
            counters.corrected += 1
            await resolveOpenDiscrepancies(binding, product.id, product.sku)
            logRows.push({
              jobId: job.id,
              sku: product.sku,
              productId: product.id,
              action: 'corrected',
              imsQtyBefore: imsQty,
              imsQtyAfter: wmsQty,
              wmsQty,
              delta,
              reason: alignDown.reason,
              payload: (line.raw ?? {}) as Prisma.InputJsonValue,
            })
            continue
          }

          if (alignDown.dryRun) {
            counters.alignmentPreviews += 1
            alignDownHoldReason = `DRY_RUN_PREVIEW: ${alignDown.reason}`
          } else {
            alignDownHoldReason = alignDown.reason
          }
        }

        const timingConflict = await detectReceiptTimingConflict(binding, product.id, delta)
        const category = timingConflict ? 'RECEIPT_TIMING_CONFLICT' : 'QTY_MISMATCH'
        const message = timingConflict
          ?? (
            alignDownHoldReason
              ? `IMS has ${formatQuantity(imsQty)} and Mintsoft has ${formatQuantity(wmsQty)} for ${product.sku}. ${alignDownHoldReason}`
              : `IMS has ${formatQuantity(imsQty)} and Mintsoft has ${formatQuantity(wmsQty)} for ${product.sku}.`
          )

        await upsertDiscrepancy({
          binding,
          category,
          productId: product.id,
          sku: product.sku,
          imsValue: formatQuantity(imsQty),
          wmsValue: formatQuantity(wmsQty),
          delta,
          message,
        })

        if (hasMintsoftThresholdBreach(imsQty, wmsQty, thresholds)) {
          thresholdBreaches += 1
        }
        differences.push({
          productId: product.id, sku: product.sku, name: product.name, imsQty, wmsQty,
          timing: timingConflict ?? await describeDespatchInFlight(binding, product.id, delta, runStartedAt),
        })

        logRows.push({
          jobId: job.id,
          sku: product.sku,
          productId: product.id,
          action: 'discrepancy',
          imsQtyBefore: imsQty,
          imsQtyAfter: imsQty,
          wmsQty,
          delta,
          reason: category,
          payload: (line.raw ?? {}) as Prisma.InputJsonValue,
        })
      } catch (error) {
        counters.errors += 1
        unevaluatedSkus.add(line.sku)
        logRows.push({
          jobId: job.id,
          sku: line.sku,
          productId: null,
          action: 'error',
          wmsQty: line.onHand,
          reason: error instanceof Error ? error.message : 'Unexpected Mintsoft stock sync error',
          payload: (line.raw ?? {}) as Prisma.InputJsonValue,
        })
      }
    }

    const missingCandidates = collectMissingInWmsCandidates({
      returnedSkus,
      snapshots: missingSnapshotRows.map((row) => ({
        productId: row.productId,
        sku: row.product.sku,
        externalQty: Number(row.externalQty),
      })),
      stockLevels: [
        ...missingSnapshotStockLevels,
        ...additionalStockLevels,
      ].map((row) => ({
        productId: row.productId,
        sku: row.product.sku,
        quantity: Number(row.quantity),
      })),
    })

    const productNames = new Map(
      [...missingSnapshotRows, ...missingSnapshotStockLevels, ...additionalStockLevels].map((row) => [row.productId, row.product.name]),
    )
    for (const candidate of missingCandidates) {
      await refreshLease()
      counters.totalChecked += 1
      counters.mismatched += 1

      await upsertDiscrepancy({
        binding,
        category: 'MISSING_IN_WMS',
        productId: candidate.productId,
        sku: candidate.sku,
        imsValue: formatQuantity(candidate.imsQty),
        wmsValue: null,
        delta: null,
        message: candidate.lastExternalQty != null
          ? `Mintsoft did not return ${candidate.sku}; last seen external qty was ${formatQuantity(candidate.lastExternalQty)}.`
          : `Mintsoft did not return ${candidate.sku} for the linked warehouse.`,
      })

      if (hasMintsoftThresholdBreach(candidate.imsQty, 0, thresholds)) {
        thresholdBreaches += 1
      }
      differences.push({
        productId: candidate.productId,
        sku: candidate.sku,
        name: productNames.get(candidate.productId) ?? null,
        imsQty: candidate.imsQty,
        wmsQty: 0,
        timing: await describeDespatchInFlight(binding, candidate.productId, -candidate.imsQty, runStartedAt),
      })

      logRows.push({
        jobId: job.id,
        sku: candidate.sku,
        productId: candidate.productId,
        action: 'discrepancy',
        imsQtyBefore: candidate.imsQty,
        imsQtyAfter: candidate.imsQty,
        wmsQty: null,
        delta: null,
        reason: 'MISSING_IN_WMS',
        payload: Prisma.JsonNull,
      })
    }

    if (logRows.length > 0) {
      await refreshLease(true)
      await db.wmsSyncLog.createMany({ data: logRows })
    }

    await refreshLease(true)
    if (binding.stockSyncMode === 'ALIGN_TO_WMS') await resolveClearedUnlinkedBlocks()
    let notifiedUsers = 0
    // Align-down is held on every run while the schedule is unreadable (the job summary carries the reason each time), but the WARNING row is written
    // once per EPISODE: when the previous run already recorded the same unreadable schedule, it is the same episode and the row would only repeat.
    const previousScheduleUnreadable = (previousJob?.summary as { alignDownRearm?: { scheduleUnreadable?: boolean } } | null)?.alignDownRearm?.scheduleUnreadable === true
    if (evidenceWindow && !evidenceWindow.ok && !previousScheduleUnreadable) {
      await logActivity({
        entityType: 'SYNC', entityId: binding.id, tag: 'sync', action: 'mintsoft_align_down_schedule_unreadable',
        description: `Mintsoft align-down held for ${binding.warehouse.code}: ${alignDownRearm?.reason ?? 'the stock-sync cron schedule could not be read'}`,
        metadata: { bindingId: binding.id, jobId: job.id, dryRun: alignmentDryRun }, level: 'WARNING', resolveUser: false,
      })
    }
    if (alignDownBreaker?.tripped) {
      await logActivity({
        entityType: 'SYNC',
        entityId: binding.id,
        tag: 'sync',
        action: 'mintsoft_align_down_breaker_tripped',
        description: `Mintsoft align-down held for ALL SKUs in ${binding.warehouse.code}: ${alignDownBreaker.reason}`,
        metadata: { bindingId: binding.id, jobId: job.id, candidateCount: alignDownBreaker.candidateCount, totalValue: alignDownBreaker.totalValue, dryRun: alignmentDryRun },
        level: 'WARNING',
        resolveUser: false,
      })
      // A dry run writes nothing, so it only records the trip; a live run tells the recipients, but only on a STATE CHANGE: a held run still refreshes the
      // discrepancies, so an unchanged bad read would otherwise page the recipients every run. The WARNING row above is kept for every run.
      // The previous trip only counts as "already notified" if that run was LIVE: a dry run records its keys but never notifies, and confirming the
      // alignment creates no job, so the first live trip would otherwise look unchanged and page nobody while every live run is held.
      const unchanged = previousBreakerState?.tripped === true && previousBreakerState.candidateKey === alignDownBreaker.candidateKey && previousBreakerState.limitsKey === alignDownBreaker.limitsKey
      if (!alignmentDryRun && !unchanged) {
        notifiedUsers += await notifyBindingRecipients(binding, 'Mintsoft align-down held by the circuit breaker', `${binding.warehouse.code}: ${alignDownBreaker.reason}`)
      }
    } else if (previousBreakerState?.tripped === true && binding.stockSyncMode === 'ALIGN_TO_WMS' && !alignmentDryRun && alignDownApplied > 0) {
      // The breaker tripped on the latest live completed run and this run has now written off (so it has really cleared): say so once, so recipients know write-offs resume (this run's summary carries no trip, so it does not repeat).
      notifiedUsers += await notifyBindingRecipients(binding, 'Mintsoft align-down circuit breaker cleared', `${binding.warehouse.code}: the circuit breaker no longer holds align-downs; write-offs that pass the other checks resume.`)
    }
    let status: 'SUCCEEDED' | 'PARTIAL' = counters.errors > 0 ? 'PARTIAL' : 'SUCCEEDED'
    const buildSummary = (): SyncSummary => ({
      externalWarehouseId: binding.externalWarehouseId,
      connectionId: binding.connectionId,
      thresholdsKey: alignmentThresholdsKey(binding.discrepancyThresholds),
      thresholdBreaches,
      notifiedUsers,
      dryRun: alignmentDryRun,
      alignmentCorrections: counters.corrected,
      alignmentPreviews: counters.alignmentPreviews,
      ...(alignDownRearm ? { alignDownRearm } : {}),
      ...(alignDownBreaker?.tripped ? { alignDownBreaker: { tripped: true, candidateCount: alignDownBreaker.candidateCount, totalValue: alignDownBreaker.totalValue, reason: alignDownBreaker.reason, candidateKey: alignDownBreaker.candidateKey, limitsKey: alignDownBreaker.limitsKey } } : {}),
    })
    const complete = async (client?: Prisma.TransactionClient) => {
      if (!(await completeJob(job.id, status, counters, buildSummary(), leaseToken, client))) throw new StockSyncLeaseLostError()
    }

    // THE LAST STEP: the alert and the run's completion commit together, so a run that ends FAILED (anything above threw, or the lease was lost)
    // records no sighting and no alert, and a completed run cannot lose one to a crash. A failed alert does not fail the run, it makes it
    // PARTIAL: nothing it wrote survives, so the next run sends it.
    const notifiedBeforeAlert = notifiedUsers
    try {
      await recordStockDifferencesAndAlert({
        warehouseId: binding.warehouseId,
        warehouseCode: binding.warehouse.code,
        reportRecipients: binding.reportRecipients,
        thresholds: binding.discrepancyThresholds,
        differences,
        unevaluatedSkus,
        completeRun: async (tx, alert) => {
          notifiedUsers = notifiedBeforeAlert + alert.notifiedUsers
          await complete(tx)
        },
      })
    } catch (alertError) {
      if (alertError instanceof StockSyncLeaseLostError) throw alertError
      // A commit can land and only its acknowledgement be lost: read the job before reporting a failure.
      const completedStatus = status
      const alertErrors = counters.errors
      let committed = await readOwnCompletion(job.id, leaseToken)
      if (!committed) {
        const notifiedByAlert = notifiedUsers
        notifiedUsers = notifiedBeforeAlert
        counters.errors += 1
        status = 'PARTIAL'
        try {
          await complete()
        } catch (completionError) {
          // Either this completion or the alert transaction's commit (in flight at the first read) did land.
          committed = await readOwnCompletion(job.id, leaseToken)
          if (!committed) throw completionError
          notifiedUsers = notifiedByAlert
        }
      }
      // The alert transaction is what committed when the job carries what it wrote rather than the fallback's one extra error.
      const alertCommitted = committed != null && committed.status === completedStatus && committed.errors === alertErrors
      if (committed) {
        status = committed.status
        counters.errors = committed.errors
        notifiedUsers = committed.notifiedUsers
      }
      if (!alertCommitted) {
        await logActivity({
          entityType: 'SYNC', entityId: binding.id, tag: 'sync', action: 'mintsoft_stock_alert_failed', level: 'ERROR',
          description: `The stock difference alert for ${binding.warehouse.code} could not be recorded and will be retried on the next run: ${alertError instanceof Error ? alertError.message : String(alertError)}`,
          metadata: { bindingId: binding.id, jobId: job.id }, resolveUser: false,
        })
      }
    }
    const summary = buildSummary()
    // The run is completed and its alert is committed: a failure from here must not report it FAILED.
    await updateBindingSyncStateIfCurrent(binding.id, status, job.id, leaseToken, scheduleAnchorAt).catch((error) => console.error(error))

    await logActivity({
      entityType: 'SYSTEM',
      tag: 'sync',
      action: 'mintsoft_stock_sync',
      description: `Mintsoft stock sync completed for ${binding.warehouse.code}: ${counters.totalChecked} checked, ${counters.mismatched} discrepancies, ${counters.errors} errors.`,
      metadata: {
        bindingId: binding.id,
        warehouseId: binding.warehouseId,
        jobId: job.id,
        ...summary,
      },
      resolveUser: false,
    })

    return {
      bindingId: binding.id,
      warehouseId: binding.warehouseId,
      warehouseCode: binding.warehouse.code,
      jobId: job.id,
      status,
      totalChecked: counters.totalChecked,
      matched: counters.matched,
      mismatched: counters.mismatched,
      corrected: counters.corrected,
      skipped: counters.skipped,
      errors: counters.errors,
      notifiedUsers,
      dryRun: alignmentDryRun,
      alignmentPreviews: counters.alignmentPreviews,
      ...(stockEnqueueFailures > 0 ? { stockEnqueueFailures } : {}),
      ...(stockEnqueueHeld > 0 ? { stockEnqueueHeld } : {}),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Mintsoft stock sync failed'

    await completeJob(job.id, 'FAILED', counters, {
      externalWarehouseId: binding.externalWarehouseId,
      connectionId: binding.connectionId,
      thresholdsKey: alignmentThresholdsKey(binding.discrepancyThresholds),
      thresholdBreaches: 0,
      notifiedUsers: 0,
      dryRun: alignmentDryRun,
      alignmentCorrections: counters.corrected,
      alignmentPreviews: counters.alignmentPreviews,
    }, leaseToken)
    await updateBindingSyncStateIfCurrent(binding.id, 'FAILED', job.id, leaseToken, scheduleAnchorAt)

    await logActivity({
      entityType: 'SYSTEM',
      tag: 'sync',
      action: 'mintsoft_stock_sync_failed',
      level: 'ERROR',
      description: `Mintsoft stock sync failed for ${binding.warehouse.code}: ${message}`,
      metadata: {
        bindingId: binding.id,
        warehouseId: binding.warehouseId,
        jobId: job.id,
      },
      resolveUser: false,
    })

    return {
      bindingId: binding.id,
      warehouseId: binding.warehouseId,
      warehouseCode: binding.warehouse.code,
      jobId: job.id,
      status: 'FAILED',
      totalChecked: counters.totalChecked,
      matched: counters.matched,
      mismatched: counters.mismatched,
      corrected: counters.corrected,
      skipped: counters.skipped,
      errors: counters.errors + 1,
      notifiedUsers: 0,
      dryRun: alignmentDryRun,
      alignmentPreviews: counters.alignmentPreviews,
      ...(stockEnqueueFailures > 0 ? { stockEnqueueFailures } : {}),
      ...(stockEnqueueHeld > 0 ? { stockEnqueueHeld } : {}),
      skippedReason: message,
    }
  }
}

type HandoverClient = Pick<Prisma.TransactionClient, 'wmsStockSnapshot' | 'wmsStockDiscrepancy' | 'wmsSyncJob' | 'externalWmsBinding'>

/**
 * Records the handover (a SUCCEEDED stock-sync job plus the binding's last-sync stamps) on `client`.
 * Callers that save the binding at the same time pass their transaction, so a refused save leaves no
 * handover behind.
 */
export async function writeMintsoftBindingHandover(
  client: HandoverClient,
  binding: { id: string; warehouseId: string },
  triggeredBy: string,
): Promise<string> {
  const [snapshotCount, discrepancyCount] = await Promise.all([
    client.wmsStockSnapshot.count({
      where: {
        connector: 'mintsoft',
        warehouseId: binding.warehouseId,
      },
    }),
    client.wmsStockDiscrepancy.count({
      where: {
        connector: 'mintsoft',
        warehouseId: binding.warehouseId,
        status: 'OPEN',
      },
    }),
  ])

  const job = await client.wmsSyncJob.create({
    data: {
      connector: 'mintsoft',
      type: 'STOCK_SYNC',
      status: 'SUCCEEDED',
      warehouseId: binding.warehouseId,
      startedAt: new Date(),
      finishedAt: new Date(),
      triggeredBy,
      summary: {
        handover: true,
        snapshotCount,
        openDiscrepancies: discrepancyCount,
      } satisfies Prisma.InputJsonObject,
    },
    select: { id: true },
  })

  await client.externalWmsBinding.update({
    where: { id: binding.id },
    data: {
      lastStockSyncAt: new Date(),
      // A handover records a successful STOCK_SYNC, so it is watchdog
      // freshness too (Codex r6): without these, leaving alignment mode kept
      // the old/null success anchor (immediate false stale alert) or carried
      // a stale stamp that suppressed later genuine breaches.
      lastStockSyncSuccessAt: new Date(),
      lastStockSyncStatus: 'SUCCEEDED',
      staleSyncAlertedAt: null,
    },
  })

  return job.id
}

export async function createMintsoftBindingHandover(
  bindingId: string,
  triggeredBy: string,
): Promise<string | null> {
  const binding = await getSyncBinding(bindingId)
  if (!binding) return null
  return writeMintsoftBindingHandover(db, binding, triggeredBy)
}

export async function clearMintsoftAlignmentCreditsForBinding(bindingId: string): Promise<{
  success: boolean
  blockedLines: number
  error?: string
}> {
  const binding = await getSyncBinding(bindingId)
  if (!binding) {
    return {
      success: true,
      blockedLines: 0,
    }
  }

  const lines = await db.wmsAsnLineMap.findMany({
    where: {
      qtyAccountedViaSnapshot: { gt: 0 },
      asn: {
        connector: 'mintsoft',
        warehouseId: binding.warehouseId,
        closedAt: null,
      },
    },
    select: {
      id: true,
      sku: true,
      qtyAccountedViaSnapshot: true,
      qtyAccountedViaReceipt: true,
      asn: {
        select: {
          externalAsnId: true,
        },
      },
    },
  })

  const blockedLines = lines.filter((line) => (
    Number(line.qtyAccountedViaSnapshot) > Number(line.qtyAccountedViaReceipt) + 0.0001
  ))

  if (blockedLines.length > 0) {
    const example = blockedLines[0]
    return {
      success: false,
      blockedLines: blockedLines.length,
      error: `Cannot leave Align To WMS while ${blockedLines.length} ASN line${blockedLines.length === 1 ? '' : 's'} still depend on unreconciled alignment credits. Example: ${example?.sku ?? 'unknown SKU'} on ASN ${example?.asn.externalAsnId ?? 'unknown'} still has snapshot stock that has not been confirmed by webhook receipts.`,
    }
  }

  return {
    success: true,
    blockedLines: 0,
  }
}
