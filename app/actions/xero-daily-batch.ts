'use server'

import { Prisma } from '@/app/generated/prisma/client'
import {
  NO_SHIPMENT_RELEASABLE_ORDER_WHERE,
  NO_SHIPMENT_RELEASE_ORDER_WHERE,
  NO_SHIPMENT_RELEASE_SELECTION_ORDER,
} from '@/lib/domain/accounting/no-shipment-release'
import { revenueDeferralAmount } from '@/lib/domain/accounting/daily-batch-discount-fence'
import { loadConfirmedJournalIds } from '@/lib/domain/accounting/asserted-journal-confirmation'
import { describeLedgerStanding } from '@/lib/domain/accounting/ledger-standing-display'
import { db } from '@/lib/db'
import { readInvoiceBasisDeferralSwitch, readUnpaidInvoiceBasisPreviewOrders } from '@/lib/domain/accounting/invoice-basis-deferral'
import { requirePermission } from '@/lib/auth/server'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { parseCostLayerSnapshot, sumCostLayerSnapshot } from '@/lib/cost-layer-snapshots'
import { calculateCoverageByLine } from '@/lib/products/fulfillment-coverage'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'
import { lineFulfillmentRequirements } from '@/lib/products/fulfillment-requirement-snapshot'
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
import { LEDGER_STANDING_SELECT } from '@/lib/domain/accounting/ledger-standing'
import { ALLOCATED_OPENING_REFERENCE_PREFIX } from '@/lib/domain/accounting/allocated-opening-journal'
import { getXeroSettings } from '@/lib/connectors/xero/settings'
import {
  takeDailyBatchWindow,
  resolveXeroDailyBatchLimit,
  A1_PAID_ORDER_WHERE,
  A1_PAID_ORDER_SELECTION_ORDER,
  A2_ELIGIBLE_ORDER,
  A2_ORDER_SELECTION_ORDER,
} from '@/lib/connectors/xero/daily-sync'
import {
  addMoney,
  multiplyMoney,
  roundQuantity,
  subtractMoney,
  toDecimal,
  type Decimal,
  type DecimalInput,
} from '@/lib/domain/math/decimal'
import { businessDateYmd } from '@/lib/business-date'
import { findDurableShadowRecords } from '@/lib/domain/outbound-shadow/durable-evidence'

/**
 * Preview & history for the Xero daily batch sub-ledger.
 *
 * The daily batch (lib/connectors/xero/daily-sync.ts) runs once per day and
 * posts three aggregated Manual Journals to Xero (A1 revenue deferral, A2
 * inventory reclassification, B shipment revenue + COGS). This module lets
 * operators see what is currently queued to post at the *next* batch run
 * without waiting for it — and review what every prior run contained.
 *
 * Preview is expensive (FIFO cost-layer scan for A2 + B), so results are
 * memoised in-process for 60 seconds. The cache lives on the Node process;
 * in this single-instance deployment that's sufficient.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DailyBatchPreviewOrder = {
  id: string
  displayOrderNumber: string
  amount: number
}

export type DailyBatchPreviewShipment = {
  id: string
  orderId: string
  displayOrderNumber: string
  revenue: number
  cogs: number
}

export type DailyBatchPreview = {
  generatedAt: string
  cachedFor: number // seconds remaining in cache, 0 if fresh
  /**
   * o3d-3la07 (M6, D3: report-only): one sentence per order whose deferred-revenue netting rests on
   * UNEARNED_REV_REVERSAL rows that are not ledger facts (an operator-asserted row counted, or a
   * cancelled row that may have posted left out). The figures in this preview are unchanged by them.
   */
  warnings?: string[]
  groupA1: {
    orderCount: number
    totalRevenue: number
    /** Set only when the unpaid-invoice deferrals could not be read for this preview; the paid orders listed are unaffected. */
    invoiceBasisError?: string | null
    orders: DailyBatchPreviewOrder[]
  }
  groupA2: {
    orderCount: number
    totalCost: number
    orders: DailyBatchPreviewOrder[]
  }
  groupB: {
    shipmentCount: number
    totalRevenue: number
    totalCogs: number
    shipments: DailyBatchPreviewShipment[]
  }
}

export type DailyBatchHistoryDay = {
  date: string
  a1: DailyBatchHistoryEntry | null
  a2: DailyBatchHistoryEntry | null
  b: DailyBatchHistoryEntry | null
}

export type DailyBatchHistoryEntry = {
  id: string
  status: string
  narration: string
  lineCount: number
  totalDebit: number
  createdAt: string
  syncedAt: string | null
  externalTransactionId: string | null
  errorMessage: string | null
  retryCount: number
  /**
   * Codex round 6: the row's STANDING, so a SYNCED row an operator settled is not shown as if the ledger confirmed it.
   * `standingLabel` is null for a confirmed or queued row (the status says it all); `standingDetail` is the tooltip.
   */
  standingLabel?: string | null
  standingDetail?: string
  /**
   * o3d-e2mz: the attempt this row is on, so the panel's per-row retry can name the attempt it was
   * requested about. Optional because connectors whose processor stamps none report none.
   */
  attemptRevision?: number
  lines: Array<{ accountCode: string; description: string; debit: number; credit: number }>
}

// ---------------------------------------------------------------------------
// In-process 60s cache
// ---------------------------------------------------------------------------

const PREVIEW_TTL_MS = 60_000

type CachedPreview = { builtAt: number; value: DailyBatchPreview }
let previewCache: CachedPreview | null = null

function invalidatePreviewCache() {
  previewCache = null
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

export async function getXeroDailyBatchPreview(
  opts?: { force?: boolean },
): Promise<DailyBatchPreview> {
  await requirePermission('sync')

  const now = Date.now()
  if (!opts?.force && previewCache && now - previewCache.builtAt < PREVIEW_TTL_MS) {
    return {
      ...previewCache.value,
      cachedFor: Math.max(
        0,
        Math.round((PREVIEW_TTL_MS - (now - previewCache.builtAt)) / 1000),
      ),
    }
  }

  const value = await computePreview()
  previewCache = { builtAt: Date.now(), value }
  return { ...value, cachedFor: Math.round(PREVIEW_TTL_MS / 1000) }
}

/** The order fields Group B reads. */
const PREVIEW_B_ORDER_SELECT = {
  orderNumber: true,
  externalOrderNumber: true,
  status: true,
  refundStatus: true,
  totalBase: true,
  unearnedRevenueAmount: true,
  revenueDeferralUnwoundAmount: true,
  lines: {
    select: {
      id: true,
      productId: true,
      qty: true,
      totalBase: true,
      // o3d-kouj: the recipe this line was allocated from — see lib/connectors/xero/daily-sync.ts.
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
} satisfies Prisma.SalesOrderSelect

async function computePreview(): Promise<DailyBatchPreview> {
  // --- A1: paid orders awaiting revenue deferral ---
  const a1Orders = await db.salesOrder.findMany({
    where: A1_PAID_ORDER_WHERE,
    select: {
      id: true,
      orderNumber: true,
      externalOrderNumber: true,
      totalBase: true,
      taxBase: true,
    },
    orderBy: A1_PAID_ORDER_SELECTION_ORDER,
  })
  // The orders this run's A1 takes: the paid window first, then unpaid-invoice orders in the slots left over.
  const batchLimit = resolveXeroDailyBatchLimit()
  const a1RunIds = a1Orders.slice(0, batchLimit).map((order) => order.id)
  // unpaid-invoice deferral: with `xero_defer_unpaid_invoiced_revenue_enabled` on, unpaid orders whose AUTHORISED invoice was posted after
  // switch-on are deferred too; listed after the paid ones. Off, nothing is added.
  let invoiceBasisError: string | null = null
  const invoiceBasisSwitch = await readInvoiceBasisDeferralSwitch(db)
  if (invoiceBasisSwitch.on) {
    // o3d-04dyj R2-4: every proven order (chunked, never sliced), and isolated: a failure is shown, the paid orders are unaffected.
    const unpaid = await readUnpaidInvoiceBasisPreviewOrders(db, invoiceBasisSwitch.since)
    invoiceBasisError = unpaid.error
    a1Orders.push(...unpaid.rows)
    a1RunIds.push(...unpaid.orderedIds.filter((id) => !a1RunIds.includes(id)).slice(0, batchLimit - a1RunIds.length))
  }

  const a1 = {
    orderCount: a1Orders.length,
    totalRevenue: round2(a1Orders.reduce((s, o) => s + (Number(o.totalBase) - Number(o.taxBase)), 0)),
    // Set only when the unpaid-invoice deferrals could not be read; the paid orders listed are unaffected.
    invoiceBasisError,
    orders: a1Orders.slice(0, 200).map((o) => ({
      id: o.id,
      displayOrderNumber: getSalesOrderReference(o),
      amount: round2(Number(o.totalBase)),
    })),
  }

  // --- A2: orders with deferred revenue, now allocated, awaiting
  //     inventory reclassification ---
  const a2OrdersRaw = await db.salesOrder.findMany({
    where: {
      revenueDeferredDate: { not: null },
      inventoryAllocatedDate: null,
      status: { in: ['ALLOCATED', 'PICKING', 'PACKING', 'SHIPPED', 'COMPLETED', 'DELIVERED'] },
      refundStatus: { not: 'FULL' },
    },
    select: {
      id: true,
      orderNumber: true,
      externalOrderNumber: true,
      status: true,
      allocations: {
        select: { productId: true, warehouseId: true, qty: true },
      },
      shipments: {
        where: { status: 'SHIPPED' },
        select: {
          lines: {
            select: {
              qty: true,
              costLayerSnapshot: true,
            },
          },
        },
      },
    },
  })

  const a2OrdersComputed: DailyBatchPreviewOrder[] = []
  let a2Total = toDecimal(0)
  const a2Snapshot = await buildPreviewLayerSnapshot(
    a2OrdersRaw.flatMap((order) =>
      order.shipments.length > 0
        ? []
        : order.allocations.map((alloc) => ({
            productId: alloc.productId,
            warehouseId: alloc.warehouseId,
          })),
    ),
  )
  for (const order of a2OrdersRaw) {
    const cost = order.shipments.length > 0
      ? order.shipments.reduce((sum, shipment) => (
          addMoney(sum, shipment.lines.reduce((lineSum, line) => {
            if (Number(line.qty) <= 0) return lineSum
            return addMoney(lineSum, sumCostLayerSnapshot(parseCostLayerSnapshot(line.costLayerSnapshot)))
          }, toDecimal(0)))
        ), toDecimal(0))
      : computeFifoCostFromSnapshot(a2Snapshot, order.allocations)
    a2Total = addMoney(a2Total, cost)
    a2OrdersComputed.push({
      id: order.id,
      displayOrderNumber: getSalesOrderReference(order),
      amount: roundQuantity(cost, 2).toNumber(),
    })
  }

  const a2 = {
    orderCount: a2OrdersRaw.length,
    totalCost: roundQuantity(a2Total, 2).toNumber(),
    orders: a2OrdersComputed.slice(0, 200),
  }

  // --- B: shipped shipments whose order has completed A1+A2 but that
  //     haven't had revenue recognised yet ---
  // Apply the SAME batch window the live cron uses (take: batchLimit + 1 →
  // takeDailyBatchWindow). Otherwise the preview, seeing every unjournaled
  // shipment, would mark an order's true-up as final while live Xero splits its
  // shipments across XERO_DAILY_BATCH_LIMIT runs and defers it — overstating the
  // next batch's revenue (scjz.68/.69 parity).
  const bBatchLimit = batchLimit
  const bWindow = takeDailyBatchWindow(await db.shipment.findMany({
    where: {
      status: 'SHIPPED',
      shipmentJournalDate: null,
      order: {
        refundStatus: { not: 'FULL' },
        revenueDeferredDate: { not: null },
        inventoryAllocatedDate: { not: null },
      },
    },
    select: {
      id: true,
      orderId: true,
      warehouseId: true,
      cogsBatchAmount: true,
      releaseOnly: true,
      lines: {
        select: {
          lineId: true,
          productId: true,
          qty: true,
          costLayerSnapshot: true,
          line: { select: { id: true, qty: true, totalBase: true } },
        },
      },
      order: { select: PREVIEW_B_ORDER_SELECT },
    },
    orderBy: { createdAt: 'asc' },
    take: bBatchLimit + 1,
  }), bBatchLimit).rows
  // The release records the run itself makes for orders with nothing to ship (recordNoShipmentReleases) do not exist yet.
  const bReleaseOrders = await previewNoShipmentReleaseOrders(a1RunIds, bBatchLimit)
  const bShipments = [
    ...bWindow,
    ...bReleaseOrders.map(({ id, ...order }) => (
      { id: `release:${id}`, orderId: id, warehouseId: '', cogsBatchAmount: null, releaseOnly: true, lines: [] as (typeof bWindow)[number]['lines'], order }
    )),
  ].slice(0, bBatchLimit)

  // Mirror the cron daily-sync's grouped revenue recognition so the preview
  // matches what actually posts (cogs-audit scjz.69). The naive per-shipment
  // proportional formula never trued up, so the preview under-reported B
  // revenue: the cron groups a batch's shipments by order and, on the final
  // shipment of a fully-shipped terminal order, recognizes the *remaining*
  // deferred revenue (remainingDeferred - runningRevenue) instead of the
  // rounded proportional slice, and otherwise caps the slice at the remaining
  // deferred. Use the same BOM-aware coverage-by-line so KIT/BOM shipment
  // values match too.
  const bGraph = await loadFulfillmentProductGraph(
    db,
    Array.from(new Set(
      bShipments.flatMap((shipment) => (
        shipment.order.lines.map((line) => line.productId).filter((value): value is string => !!value)
      )),
    )),
  )

  const bShipmentsByOrder = new Map<string, typeof bShipments>()
  for (const shipment of bShipments) {
    const existing = bShipmentsByOrder.get(shipment.orderId) ?? []
    existing.push(shipment)
    bShipmentsByOrder.set(shipment.orderId, existing)
  }

  // scjz.68 (mirror of the cron's reversal-aware true-up so the preview matches
  // what posts — scjz.69): subtract deferred revenue a refund credit note already
  // reversed out of the unearned account, and only true up a PARTIALLY_REFUNDED
  // order once it is fully shipped net of refunds.
  const bOrderIds = Array.from(new Set(bShipments.map((shipment) => shipment.orderId)))
  const bSettings = await getXeroSettings()
  const bPartialOrderIds = new Set(
    bShipments.filter((shipment) => shipment.order.refundStatus === 'PARTIAL').map((shipment) => shipment.orderId),
  )
  const bReversalSyncsByOrder = new Map<string, Array<{ payload: unknown; payloadAccountNets?: unknown; refundId?: string | null }>>()
  const bRefundsByOrder = new Map<string, Array<{ id: string; unearnedReversedAmount: unknown; accountingRetryRequired?: boolean | null; shadowed?: boolean }>>()
  const bReversalStandingRowsByOrder = new Map<string, UnearnedReversalSyncRow[]>()
  const bShadowedRefundIds = new Set<string>()
  const unearnedReversalWarnings: string[] = []
  const bShippedRowsByOrder = new Map<string, Array<{ lineId: string; productId: string; qty: number }>>()
  const bRefundedUnshippedRowsByOrder = new Map<string, Array<{ lineId: string; productId: string; qty: number }>>()
  if (bOrderIds.length > 0) {
    // soft-delete exception (ledger cascade): includes soft-deleted refunds on purpose, their credit-note and reversal rows are still in the ledger and must be netted.
    const bRefunds = await db.salesOrderRefund.findMany({
      where: { orderId: { in: bOrderIds } },
      select: { id: true, orderId: true, unearnedReversedAmount: true, accountingRetryRequired: true },
    })
    for (const record of bRefunds.length === 0 ? [] : await findDurableShadowRecords(db, 'xero', [{ subjectType: 'SalesOrderRefund', exactIds: bRefunds.map((refund) => refund.id), operations: ['inventory.journals'] }])) bShadowedRefundIds.add(record.subjectId)
    for (const refund of bRefunds) bRefundsByOrder.set(refund.orderId, [...(bRefundsByOrder.get(refund.orderId) ?? []), { ...refund, shadowed: bShadowedRefundIds.has(refund.id) }])
    const bRefundIdToOrderId = new Map(bRefunds.map((refund) => [refund.id, refund.orderId]))
    // o3d-3la07 (M6, D3: REPORT-ONLY): the same read width and the same counted set as the cron's
    // netting (see runDailyBatchSync), so the preview matches what posts AND says what the cron says.
    const bReversalSyncs = await db.accountingSyncLog.findMany({
      where: {
        AND: [
          { connector: 'xero', type: 'UNEARNED_REV_REVERSAL' },
          UNEARNED_REVERSAL_NETTING_WHERE,
          {
            OR: [
              { referenceType: 'SalesOrder', referenceId: { in: bOrderIds } },
              { referenceType: 'SalesOrderRefund', referenceId: { in: bRefunds.map((refund) => refund.id) } },
            ],
          },
        ],
      },
      select: { id: true, referenceType: true, referenceId: true, payload: true, payloadAccountNets: true, ...LEDGER_STANDING_SELECT },
    })
    for (const sync of bReversalSyncs) {
      const targetOrderId = sync.referenceType === 'SalesOrder' ? sync.referenceId : bRefundIdToOrderId.get(sync.referenceId)
      if (!targetOrderId) continue
      const allRows = bReversalStandingRowsByOrder.get(targetOrderId) ?? []
      allRows.push(sync)
      bReversalStandingRowsByOrder.set(targetOrderId, allRows)
    }
    for (const [targetOrderId, allRows] of bReversalStandingRowsByOrder) {
      bReversalSyncsByOrder.set(
        targetOrderId,
        countedUnearnedReversalRows(allRows).map((sync) => ({
          payload: sync.payload,
          payloadAccountNets: sync.payloadAccountNets,
          refundId: sync.referenceType === 'SalesOrderRefund' ? sync.referenceId : null,
        })),
      )
    }
    if (bPartialOrderIds.size > 0) {
      const [bAllocations, bDispatchedLines, bRefundLines] = await Promise.all([
        db.orderAllocation.findMany({
          where: { orderId: { in: [...bPartialOrderIds] } },
          select: { id: true, orderId: true, lineId: true, productId: true },
        }),
        db.shipmentLine.findMany({
          where: { shipment: { orderId: { in: [...bPartialOrderIds] }, status: 'SHIPPED' } },
          select: { lineId: true, productId: true, qty: true, shipment: { select: { orderId: true } } },
        }),
        db.salesOrderRefundLine.findMany({
          where: { refund: { orderId: { in: [...bPartialOrderIds] } } },
          select: { costLayerSnapshot: true },
        }),
      ])
      const bAllocationById = new Map(bAllocations.map((allocation) => [allocation.id, allocation]))
      for (const line of bDispatchedLines) {
        if (!line.productId) continue
        const rows = bShippedRowsByOrder.get(line.shipment.orderId) ?? []
        rows.push({ lineId: line.lineId, productId: line.productId, qty: Number(line.qty) })
        bShippedRowsByOrder.set(line.shipment.orderId, rows)
      }
      for (const refundLine of bRefundLines) {
        for (const entry of parseCostLayerSnapshot(refundLine.costLayerSnapshot)) {
          if (entry.source !== 'allocation' || !entry.orderAllocationId) continue
          const allocation = bAllocationById.get(entry.orderAllocationId)
          if (!allocation?.productId || !bPartialOrderIds.has(allocation.orderId)) continue
          const rows = bRefundedUnshippedRowsByOrder.get(allocation.orderId) ?? []
          rows.push({ lineId: allocation.lineId, productId: allocation.productId, qty: toDecimal(entry.qty).toNumber() })
          bRefundedUnshippedRowsByOrder.set(allocation.orderId, rows)
        }
      }
    }
  }

  // Compute per-shipment results grouped by order, then emit in the original
  // (createdAt asc) order so the displayed list and the 200-cap are stable.
  const bShipmentResults = new Map<string, { revenue: number; cogs: Decimal }>()
  for (const [orderId, orderShipments] of bShipmentsByOrder) {
    const firstShipment = orderShipments[0]
    const order = firstShipment.order
    const deferredBase = Number(order.unearnedRevenueAmount ?? order.totalBase)
    const orderLineTotal = order.lines.reduce((sum, line) => sum + Number(line.totalBase), 0)
    const requirementsByLine = new Map(
      order.lines
        .filter((line) => !!line.productId)
        .map((line) => [
          line.id,
          lineFulfillmentRequirements(line, bGraph).map((requirement) => ({
            productId: requirement.productId,
            factor: requirement.factor.toNumber(),
          })),
        ]),
    )
    const orderLineById = new Map(order.lines.map((line) => [line.id, line]))
    const recognizedPreviously = order.shipments.reduce((sum, shipment) => (
      shipment.shipmentJournalDate ? sum + Number(shipment.revenueRecognizedAmount ?? 0) : sum
    ), 0)
    // o3d-fk9py: mirrors the cron - the durable per-refund figure tops up rows retention has erased.
    const postedUnearnedReversal = round2(
      sumPostedUnearnedReversal(bReversalSyncsByOrder.get(orderId) ?? [], bSettings.xero_unearned_revenue_account)
      + durableUnearnedReversalTopUp(bReversalSyncsByOrder.get(orderId) ?? [], bRefundsByOrder.get(orderId) ?? [], bSettings.xero_unearned_revenue_account),
    )
    const unearnedReport = describeUnearnedReversalReport(
      getSalesOrderReference({ id: orderId, ...order }),
      unearnedReversalStandingReport(bReversalStandingRowsByOrder.get(orderId) ?? [], bShadowedRefundIds),
    )
    if (unearnedReport) unearnedReversalWarnings.push(unearnedReport)
    // o3d-oyur (Codex r2 HIGH): same as the sync - the order's shipments are not journaled while a counted reversal is unreadable, so none is previewed.
    const unreadableUnearnedReversals = unreadableUnearnedReversalRows(bReversalSyncsByOrder.get(orderId) ?? [])
    if (unreadableUnearnedReversals.length > 0) {
      unearnedReversalWarnings.push(`Order ${getSalesOrderReference({ id: orderId, ...order })}: ${unreadableUnearnedReversals.length} UNEARNED_REV_REVERSAL row(s) have no readable lines and no preserved account summary, so the run will not journal this order's shipments (they are retried once the reversal is readable).`)
      continue
    }
    // Owner decision C: mirrors the cron - an order whose netting counts an operator-asserted reversal nobody has confirmed is held out.
    const bStandingRows = bReversalStandingRowsByOrder.get(orderId) ?? []
    const bHeldOutAsserted = heldOutAssertedUnearnedRows(
      bStandingRows,
      await loadConfirmedJournalIds(db, unearnedReversalStandingReport(bStandingRows, bShadowedRefundIds).assertedCounted),
      bSettings.xero_unearned_revenue_account,
    )
    if (bHeldOutAsserted.length > 0) {
      unearnedReversalWarnings.push(describeHeldOutAssertedUnearned(getSalesOrderReference({ id: orderId, ...order }), bHeldOutAsserted))
      continue
    }
    const remainingDeferred = round2(Math.max(0, deferredBase - recognizedPreviously - postedUnearnedReversal - Number(order.revenueDeferralUnwoundAmount ?? 0)))
    let runningRevenue = 0

    let isTrueUpEligible = isFullyShippedTerminalStatus(order.status) && order.refundStatus !== 'PARTIAL'
    if (!isTrueUpEligible && order.refundStatus === 'PARTIAL') {
      const combinedCoverageByLine = calculateCoverageByLine(requirementsByLine, [
        ...(bShippedRowsByOrder.get(orderId) ?? []),
        ...(bRefundedUnshippedRowsByOrder.get(orderId) ?? []),
      ])
      isTrueUpEligible = isFullyShippedNetOfRefunds(
        order.lines
          .filter((line) => !!line.productId)
          .map((line) => ({
            orderedQty: Number(line.qty),
            coveredQty: combinedCoverageByLine.get(line.id) ?? 0,
          })),
      )
    }
    if (isTrueUpEligible) {
      isTrueUpEligible = batchContainsFinalUnjournaledShipment(
        order.shipments.filter((shipment) => shipment.status === 'SHIPPED'),
        new Set(orderShipments.map((shipment) => shipment.id)),
      )
    }
    // Mirrors the cron: an order with nothing to ship releases all it still holds.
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
        if (!line || lineQty <= 0 || coveredQty <= 0) return sum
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
      runningRevenue += revenueProportion

      const snapshotCogs = shipment.lines.reduce((sum, line) => (
        addMoney(sum, sumCostLayerSnapshot(parseCostLayerSnapshot(line.costLayerSnapshot)))
      ), toDecimal(0))
      const cogs = snapshotCogs.gt(0) ? snapshotCogs : toDecimal(shipment.cogsBatchAmount ?? 0)

      bShipmentResults.set(shipment.id, { revenue: revenueProportion, cogs })
    }
  }

  const bShipmentsComputed: DailyBatchPreviewShipment[] = []
  let bRevenue = 0
  let bCogs = toDecimal(0)
  for (const shipment of bShipments) {
    const result = bShipmentResults.get(shipment.id) ?? { revenue: 0, cogs: toDecimal(0) }
    bRevenue += result.revenue
    bCogs = addMoney(bCogs, result.cogs)
    bShipmentsComputed.push({
      id: shipment.id,
      orderId: shipment.orderId,
      displayOrderNumber: getSalesOrderReference({ id: shipment.orderId, ...shipment.order }),
      revenue: result.revenue,
      cogs: roundQuantity(result.cogs, 2).toNumber(),
    })
  }

  const b = {
    shipmentCount: bShipments.length,
    totalRevenue: round2(bRevenue),
    totalCogs: roundQuantity(bCogs, 2).toNumber(),
    shipments: bShipmentsComputed.slice(0, 200),
  }

  return {
    generatedAt: new Date().toISOString(),
    cachedFor: 0,
    ...(unearnedReversalWarnings.length > 0 ? { warnings: unearnedReversalWarnings } : {}),
    groupA1: a1,
    groupA2: a2,
    groupB: b,
  }
}

/**
 * The orders the next run records a release for: those already through A1 and A2, plus those the same run takes
 * through them first (`a1RunIds` are deferred by its A1, and A2 then stamps them and any older deferred backlog, up to
 * its own limit). For the latter the amount released is the one A1 is about to store.
 */
async function previewNoShipmentReleaseOrders(a1RunIds: string[], limit: number) {
  const a2Backlog = (await db.salesOrder.findMany({
    where: A2_ELIGIBLE_ORDER,
    select: { id: true },
    orderBy: A2_ORDER_SELECTION_ORDER,
    take: limit,
  })).map((order) => order.id)
  // Orders A1 defers on this run join the back of A2's queue.
  const newlyStamped = a2Backlog.length < limit && a1RunIds.length > 0
    ? (await db.salesOrder.findMany({
        where: { id: { in: a1RunIds }, status: A2_ELIGIBLE_ORDER.status, refundStatus: A2_ELIGIBLE_ORDER.refundStatus },
        select: { id: true },
        orderBy: { id: 'asc' },
        take: limit - a2Backlog.length,
      })).map((order) => order.id)
    : []
  const toDefer = newlyStamped.length > 0
    ? await db.salesOrder.findMany({
        where: { ...NO_SHIPMENT_RELEASABLE_ORDER_WHERE, id: { in: newlyStamped } },
        select: {
          id: true,
          fxRateToBase: true,
          subtotalBase: true,
          shippingBase: true,
          discountAmount: true,
          pricesIncludeVat: true,
          taxRatePercent: true,
          shoppingLinks: { select: { connector: true, handLinked: true } },
          refunds: { where: { deletedAt: null }, select: { id: true, totalBase: true, totalsBasis: true, refundedAt: true } },
          lines: { select: { totalBase: true, taxRate: { select: { rate: true } } } },
        },
      })
    : []
  const newDeferrals = new Map(toDefer
    .map((order) => [order.id, revenueDeferralAmount(order)] as const)
    .filter(([, amount]) => amount > 0))

  // One read, so the run's own selection order and limit apply across all three kinds.
  const orders = await db.salesOrder.findMany({
    where: {
      OR: [
        NO_SHIPMENT_RELEASE_ORDER_WHERE,
        { ...NO_SHIPMENT_RELEASABLE_ORDER_WHERE, id: { in: a2Backlog }, unearnedRevenueAmount: { gt: 0 } },
        { ...NO_SHIPMENT_RELEASABLE_ORDER_WHERE, id: { in: [...newDeferrals.keys()] } },
      ],
    },
    select: { ...PREVIEW_B_ORDER_SELECT, id: true },
    orderBy: NO_SHIPMENT_RELEASE_SELECTION_ORDER,
    take: limit,
  })
  return orders.map((order) => {
    const deferral = newDeferrals.get(order.id)
    return deferral === undefined ? order : { ...order, unearnedRevenueAmount: new Prisma.Decimal(deferral) }
  })
}

/**
 * Sum FIFO cost for a set of allocation-like rows. Reads cost layers but
 * never mutates them — this is a preview helper only.
 */
type PreviewLayerSnapshot = Map<string, Array<{ remainingQty: Decimal; unitCostBase: Decimal }>>

async function buildPreviewLayerSnapshot(
  rows: Array<{ productId: string; warehouseId: string }>,
): Promise<PreviewLayerSnapshot> {
  const snapshot: PreviewLayerSnapshot = new Map()
  const keys = new Set(rows.map((row) => `${row.productId}|${row.warehouseId}`))

  for (const key of keys) {
    const [productId, warehouseId] = key.split('|')
    const layers = await db.costLayer.findMany({
      where: {
        productId,
        warehouseId,
        remainingQty: { gt: 0 },
      },
      orderBy: { receivedAt: 'asc' },
      select: { remainingQty: true, unitCostBase: true },
    })
    snapshot.set(
      key,
      layers.map((layer) => ({
        remainingQty: toDecimal(layer.remainingQty),
        unitCostBase: toDecimal(layer.unitCostBase),
      })),
    )
  }

  return snapshot
}

function computeFifoCostFromSnapshot(
  snapshot: PreviewLayerSnapshot,
  rows: Array<{ productId: string; warehouseId: string; qty: number | { toString(): string } }>,
): Decimal {
  let total = toDecimal(0)

  for (const row of rows) {
    const layers = snapshot.get(`${row.productId}|${row.warehouseId}`) ?? []
    const rowQty: DecimalInput = typeof row.qty === 'number' ? row.qty : row.qty.toString()
    let remaining = toDecimal(rowQty)
    for (const layer of layers) {
      if (remaining.lte(0)) break
      const take = remaining.lte(layer.remainingQty) ? remaining : layer.remainingQty
      total = addMoney(total, multiplyMoney(take, layer.unitCostBase))
      layer.remainingQty = subtractMoney(layer.remainingQty, take)
      remaining = subtractMoney(remaining, take)
    }
  }

  return total
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export async function getXeroDailyBatchHistory(
  days = 30,
): Promise<DailyBatchHistoryDay[]> {
  await requirePermission('sync')

  const since = new Date()
  since.setDate(since.getDate() - days)

  const rows = await db.accountingSyncLog.findMany({
    where: {
      connector: 'xero',
      type: {
        in: [
          'DAILY_BATCH_REVENUE_DEFERRAL',
          'DAILY_BATCH_INVENTORY_ALLOC',
          'DAILY_BATCH_GROUP_B',
        ],
      },
      createdAt: { gte: since },
      // The Allocated Inventory opening journal (switch day) is not a day's A2 batch: it would replace the real A2 entry of its date.
      NOT: { referenceId: { startsWith: `${ALLOCATED_OPENING_REFERENCE_PREFIX}-` } },
    },
    orderBy: { createdAt: 'desc' },
  })

  const byDate = new Map<string, DailyBatchHistoryDay>()

  for (const row of rows) {
    const payload = (row.payload ?? {}) as {
      date?: string
      narration?: string
      lines?: Array<{
        accountCode?: string
        description?: string
        debit?: number
        credit?: number
      }>
    }
    const date = typeof payload.date === 'string' && payload.date
      ? payload.date.slice(0, 10)
      : businessDateYmd(row.createdAt)
    let day = byDate.get(date)
    if (!day) {
      day = { date, a1: null, a2: null, b: null }
      byDate.set(date, day)
    }

    const lines = Array.isArray(payload.lines)
      ? payload.lines.map((l) => ({
          accountCode: l.accountCode ?? '',
          description: l.description ?? '',
          debit: Number(l.debit ?? 0),
          credit: Number(l.credit ?? 0),
        }))
      : []
    const totalDebit = round2(lines.reduce((s, l) => s + l.debit, 0))

    const entry: DailyBatchHistoryEntry = {
      id: row.id,
      status: row.status,
      narration: payload.narration ?? '',
      lineCount: lines.length,
      totalDebit,
      createdAt: row.createdAt.toISOString(),
      syncedAt: row.syncedAt?.toISOString() ?? null,
      externalTransactionId: row.externalTransactionId,
      errorMessage: row.errorMessage,
      retryCount: row.retryCount,
      attemptRevision: row.attemptRevision,
      standingLabel: describeLedgerStanding(row).label,
      standingDetail: describeLedgerStanding(row).detail,
      lines,
    }

    if (row.type === 'DAILY_BATCH_REVENUE_DEFERRAL') day.a1 = entry
    else if (row.type === 'DAILY_BATCH_INVENTORY_ALLOC') day.a2 = entry
    else if (row.type === 'DAILY_BATCH_GROUP_B') day.b = entry
  }

  return [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date))
}

// ---------------------------------------------------------------------------
// Manual refresh (UI button)
// ---------------------------------------------------------------------------

export async function refreshXeroDailyBatchPreview(): Promise<DailyBatchPreview> {
  await requirePermission('sync')
  invalidatePreviewCache()
  return getXeroDailyBatchPreview({ force: true })
}
