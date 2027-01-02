'use server'

import { Prisma } from '@/app/generated/prisma/client'
import {
  findNeverReleasableOrderIds,
  findNothingToShipOrderIds,
  NO_SHIPMENT_RELEASABLE_ORDER_WHERE,
  NO_SHIPMENT_RELEASE_ORDER_WHERE,
  NO_SHIPMENT_RELEASE_SELECTION_ORDER,
} from '@/lib/domain/accounting/no-shipment-release'
import { chunkOrderIds, revenueBearingLines, revenueDeferralAmount } from '@/lib/domain/accounting/daily-batch-discount-fence'
import { lockBlocksRun, parseBatchDay } from '@/lib/domain/accounting/daily-batch-event-date'
import { isDeferralMarkCleared } from '@/lib/domain/accounting/revenue-deferral-state'
import { loadConfirmedJournalIds } from '@/lib/domain/accounting/asserted-journal-confirmation'
import { describeLedgerStanding } from '@/lib/domain/accounting/ledger-standing-display'
import { db } from '@/lib/db'
import { readInvoiceBasisDeferralSwitch, readUnpaidInvoiceBasisPreviewOrders } from '@/lib/domain/accounting/invoice-basis-deferral'
import { requirePermission } from '@/lib/auth/server'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { parseCostLayerSnapshot, sumCostLayerSnapshot, type CostLayerSnapshotEntry } from '@/lib/cost-layer-snapshots'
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
import { groupBShipmentBelongsToPass, groupBShipmentWhere, groupBShipmentWhereAfterStamps, loadFullOrdersWithUnrecordedReturns } from '@/lib/domain/accounting/daily-batch-group-b-lock'
import { ALLOCATED_OPENING_REFERENCE_PREFIX } from '@/lib/domain/accounting/allocated-opening-journal'
import { getXeroSettings } from '@/lib/connectors/xero/settings'
import {
  takeDailyBatchWindow,
  A1_ORDER_SELECT,
  DAILY_BATCH_MAX_EXCLUDED_IDS,
  DAILY_BATCH_MAX_GROUP_B_PASSES,
  a1AwaitsDirectCost,
  a1DeferralFor,
  buildAllocationAvailability,
  refundedUnshippedRows,
  type TrueUpRefundLine,
  takeLegacyShipmentCost,
  precomputedShipmentCost,
  assertPrecomputedShipmentCostPostable,
  NegativeCostBasisRefusal,
  ShipmentCostRecordRefusal,
  makeLayerKey,
  negativeBasisEntries,
  planA2Reclassification,
  returnSnapshotLayers,
  valueA2Order,
  type LayerSnapshot,
  resolveXeroDailyBatchLimit,
  A1_PAID_ORDER_WHERE,
  A1_PAID_ORDER_SELECTION_ORDER,
  A2_ELIGIBLE_ORDER,
  A2_ORDER_SELECTION_ORDER,
} from '@/lib/connectors/xero/daily-sync'
import {
  addMoney,
  roundQuantity,
  toDecimal,
  type Decimal,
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
  /** Set when the next run posts nothing at all (sync off, or the books locked past today). The figures are then what waits. */
  runBlocked?: string[]
  /** One sentence per order the next run will refuse, which is therefore left out of the figures. */
  refusals?: string[]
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
      giftCard: true,
      // o3d-kouj: the recipe this line was allocated from — see lib/connectors/xero/daily-sync.ts.
      fulfillmentRequirements: true,
      taxRate: { select: { rate: true } },
    },
  },
  // What an order not yet deferred is sized from (the direct cost pass records its shipments' revenue share).
  revenueDeferredDate: true,
  paidAt: true,
  fxRateToBase: true,
  subtotalBase: true,
  shippingBase: true,
  discountAmount: true,
  pricesIncludeVat: true,
  taxRatePercent: true,
  shoppingLinks: { select: { connector: true, handLinked: true } },
  refunds: { where: { deletedAt: null }, select: { id: true, totalBase: true, totalsBasis: true, refundedAt: true, lines: { select: { totalBase: true, lineKind: true, salesOrderLine: { select: { giftCard: true } } } } } },
  shipments: {
    select: {
      id: true,
      status: true,
      shipmentJournalDate: true,
      revenueRecognizedAmount: true,
    },
  },
} satisfies Prisma.SalesOrderSelect

/** The shipment fields Group B reads. */
const PREVIEW_B_SHIPMENT_SELECT = {
  id: true,
  orderId: true,
  warehouseId: true,
  createdAt: true,
  shippedAt: true,
  cogsBatchAmount: true,
  releaseOnly: true,
  lines: {
    select: {
      id: true,
      lineId: true,
      productId: true,
      qty: true,
      costLayerSnapshot: true,
      line: { select: { id: true, qty: true, totalBase: true } },
    },
  },
  order: { select: PREVIEW_B_ORDER_SELECT },
} satisfies Prisma.ShipmentSelect

type PreviewShipmentRow = Prisma.ShipmentGetPayload<{ select: typeof PREVIEW_B_SHIPMENT_SELECT }>
type PreviewBResult = { revenue: number; cogs: Decimal }

async function computePreview(): Promise<DailyBatchPreview> {
  // --- A1: paid orders awaiting revenue deferral ---
  const neverReleasable = await findNeverReleasableOrderIds(db, A1_PAID_ORDER_WHERE)
  const a1Orders = await db.salesOrder.findMany({
    where: neverReleasable.length > 0 ? { ...A1_PAID_ORDER_WHERE, id: { notIn: neverReleasable } } : A1_PAID_ORDER_WHERE,
    select: {
      id: true,
      orderNumber: true,
      externalOrderNumber: true,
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

  // Everything below walks the run's own steps in its own order, so that an order or shipment one step hands to the
  // next is listed: the direct cost pass of Group B, A1, A2, the release records, then the ordinary Group B pass.
  const bBatchLimit = batchLimit
  const bSettings = await getXeroSettings()

  // ACC-H12: shipments of orders not deferred yet that left before payment are costed first, straight out of Inventory.
  const direct = await previewDirectCostPass(bBatchLimit, bSettings)

  // What A1 does with each order listed: the amount it defers, or held back until its pre-payment shipment is costed.
  const a1Plan = await previewA1Deferrals(a1Orders.map((order) => order.id), direct.journaled)
  const a1Deferred = a1Orders.filter((order) => a1Plan.deferrals.has(order.id))
  const deferrals = new Map(a1RunIds.flatMap((id) => {
    const deferral = a1Plan.deferrals.get(id)
    return deferral ? [[id, deferral.storedAmount] as const] : []
  }))
  const a1Refusals = a1Orders.filter((order) => a1Plan.held.has(order.id)).map((order) => (
    `Order ${getSalesOrderReference(order)}: a shipment that left before payment has no journaled cost yet, so the run will not defer this order's revenue until it has.`
  ))

  const a1 = {
    orderCount: a1Deferred.length,
    // What the run's revenue deferral journal moves: net of tax and gift cards, less what already shipped before payment.
    totalRevenue: round2(a1Deferred.reduce((sum, order) => sum + a1Plan.deferrals.get(order.id)!.grossAmount, 0)),
    // Set only when the unpaid-invoice deferrals could not be read; the paid orders listed are unaffected.
    invoiceBasisError,
    orders: a1Deferred.slice(0, 200).map((order) => ({
      id: order.id,
      displayOrderNumber: getSalesOrderReference(order),
      amount: round2(a1Plan.deferrals.get(order.id)!.grossAmount),
    })),
  }

  // --- A2: orders with deferred revenue, now allocated, awaiting
  //     inventory reclassification ---
  const a2Run = await previewGroupA2([...deferrals.keys()], direct.journaled, batchLimit)
  const a2 = {
    orderCount: a2Run.orders.length,
    totalCost: roundQuantity(a2Run.total, 2).toNumber(),
    orders: a2Run.orders.slice(0, 200),
  }

  // --- B: shipped shipments whose order has completed A1+A2 (before this run or during it) but that
  //     haven't had revenue recognised yet ---
  // Apply the SAME batch window the live cron uses (take: batchLimit + 1 →
  // takeDailyBatchWindow). Otherwise the preview, seeing every unjournaled
  // shipment, would mark an order's true-up as final while live Xero splits its
  // shipments across XERO_DAILY_BATCH_LIMIT runs and defers it — overstating the
  // next batch's revenue (scjz.68/.69 parity).
  const stampedByThisRun = a2Run.acceptedIds
  const paidWhere = stampedByThisRun.length > 0
    ? { OR: [groupBShipmentWhere('paid'), groupBShipmentWhereAfterStamps(stampedByThisRun)] }
    : groupBShipmentWhere('paid')
  // The release records the run itself makes for orders with nothing to ship (recordNoShipmentReleases) do not exist yet.
  // They are newer than anything waiting, so they queue behind the shipments already there.
  const bReleases = (await previewNoShipmentReleaseOrders(stampedByThisRun, deferrals, bBatchLimit))
    .map(({ id, ...order }): PreviewShipmentRow => (
      { id: `release:${id}`, orderId: id, warehouseId: '', createdAt: new Date(), shippedAt: null, cogsBatchAmount: null, releaseOnly: true, lines: [], order }
    ))
  const paid = await previewGroupBPasses({
    mode: 'paid',
    limit: bBatchLimit,
    settings: bSettings,
    where: direct.journaled.size > 0 ? { AND: [paidWhere, { id: { notIn: [...direct.journaled.keys()] } }] } : paidWhere,
    queued: bReleases,
    journaledBefore: direct.journaled,
    prepare: (shipment) => withRunDeferral(shipment, deferrals),
  })

  const bShipmentsComputed: DailyBatchPreviewShipment[] = []
  let bRevenue = 0
  let bCogs = toDecimal(0)
  // A direct-cost shipment posts its COGS only: its revenue stays in Sales, where the invoice put it.
  // A shipment named as not included is not also listed.
  const bShipments = [...direct.shipments, ...paid.shipments]
  for (const shipment of bShipments) {
    const cost = direct.results.get(shipment.id)
    const result = cost ? { revenue: 0, cogs: cost.cogs } : paid.results.get(shipment.id)!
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

  // An order whose shipments fall in two passes is warned about once.
  const warnings = [...new Set([...direct.warnings, ...paid.warnings])]
  const refusals = [...direct.refusals, ...a1Refusals, ...a2Run.refusals, ...paid.refusals]
  const runBlocked = describeRunBlocks(bSettings)
  return {
    generatedAt: new Date().toISOString(),
    cachedFor: 0,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(refusals.length > 0 ? { refusals } : {}),
    ...(runBlocked.length > 0 ? { runBlocked } : {}),
    groupA1: a1,
    groupA2: a2,
    groupB: b,
  }
}

/**
 * Why the next run would post nothing at all. Read from the stored settings only: the run first re-reads the books lock
 * date from Xero, which the preview never calls, so a lock moved since the last run is not seen here.
 */
function describeRunBlocks(settings: Awaited<ReturnType<typeof getXeroSettings>>): string[] {
  const blocks: string[] = []
  if (settings.xero_sync_enabled !== 'true') blocks.push('Xero sync is switched off.')
  const lockDate = parseBatchDay(settings.xero_books_lock_date)
  if (lockBlocksRun({ today: businessDateYmd(new Date()), lockDate })) {
    blocks.push(`The Xero books were locked up to ${lockDate} when last read, which is today or later.`)
  }
  return blocks
}

/**
 * The direct cost pass the run makes before A1: shipments of invoiced, not yet deferred orders that left before payment.
 * `journaled` maps each shipment it will cost to the revenue share it records on it.
 */
async function previewDirectCostPass(limit: number, settings: Awaited<ReturnType<typeof getXeroSettings>>) {
  const unrecorded = (await loadFullOrdersWithUnrecordedReturns(db)).map((order) => order.orderId)
  const where = unrecorded.length > 0 ? { AND: [groupBShipmentWhere('direct'), { orderId: { notIn: unrecorded } }] } : groupBShipmentWhere('direct')
  const direct = await previewGroupBPasses({ mode: 'direct', limit, settings, where })
  const journaled = new Map([...direct.results].map(([id, result]) => [id, result.revenue] as const))
  return { ...direct, journaled }
}

/**
 * One Group B mode as the run walks it: a window of the oldest waiting shipments, and while one of them could not be
 * journaled and more wait behind, a further pass over the slots left, without the skipped shipments or their orders.
 * The same pass bound and exclusion cap as the run (`runDailyBatchSync`, `runGroupB`).
 */
async function previewGroupBPasses(input: {
  mode: 'direct' | 'paid'
  limit: number
  settings: Awaited<ReturnType<typeof getXeroSettings>>
  where: Prisma.ShipmentWhereInput
  /** Rows the run would have written by now; they queue behind the ones read. */
  queued?: PreviewShipmentRow[]
  /** Revenue shares recorded earlier in the same run. */
  journaledBefore?: Map<string, number>
  prepare?: (shipment: PreviewShipmentRow) => PreviewShipmentRow
}) {
  const { mode, limit, settings, where, queued = [], prepare = (shipment) => shipment } = input
  const shipments: PreviewShipmentRow[] = []
  const results = new Map<string, PreviewBResult>()
  const warnings: string[] = []
  const refusals: string[] = []
  // What later passes leave out: the run finds its accepted shipments stamped; the preview has to exclude them itself.
  const seen = new Set<string>()
  const skippedIds = new Set<string>()
  // As the run: an order that could not be journaled is skipped as a unit, so no later shipment of it is either.
  const skippedOrderIds = new Set<string>()
  // What the run would have stamped by the next pass, which that pass nets.
  const journaled = new Map(input.journaledBefore)
  const legacyCostLines: Array<{ costLayerSnapshot: unknown }> = []

  for (let pass = 0; pass < DAILY_BATCH_MAX_GROUP_B_PASSES && shipments.length < limit; pass++) {
    const passLimit = limit - shipments.length
    const rows = await db.shipment.findMany({
      where: seen.size > 0 ? { AND: [where, { id: { notIn: [...seen] } }, { orderId: { notIn: [...skippedOrderIds] } }] } : where,
      select: PREVIEW_B_SHIPMENT_SELECT,
      orderBy: { createdAt: 'asc' },
      take: passLimit + 1,
    })
    const waiting = queued.filter((row) => !seen.has(row.id) && !skippedOrderIds.has(row.orderId))
    const window = takeDailyBatchWindow([...rows, ...waiting], passLimit)
    const own = window.rows
      .filter((row) => mode === 'paid' || groupBShipmentBelongsToPass(mode, row))
      .map(prepare)
    if (own.length > 0) {
      const computed = await previewGroupBPass(own, settings, mode, journaled, legacyCostLines)
      warnings.push(...computed.warnings)
      refusals.push(...computed.refusals)
      // The run's direct-cost shipments are left out of what later allocation costing nets; its paid ones are not.
      if (mode === 'paid') legacyCostLines.push(...computed.legacyCostLines)
      for (const shipment of own) {
        const result = computed.results.get(shipment.id)
        if (!result) {
          skippedOrderIds.add(shipment.orderId)
          continue
        }
        shipments.push(shipment)
        results.set(shipment.id, result)
        journaled.set(shipment.id, result.revenue)
      }
    }
    const skipped = window.rows.filter((row) => !results.has(row.id))
    for (const row of window.rows) seen.add(row.id)
    for (const row of skipped) skippedIds.add(row.id)
    if (skipped.length === 0 || !window.hasMore || skippedIds.size + skippedOrderIds.size >= DAILY_BATCH_MAX_EXCLUDED_IDS) break
  }
  return { shipments, results, warnings, refusals }
}

/** What A1 does with each of these orders: the figures it defers, or held back (the run's own tests, in its order). */
async function previewA1Deferrals(ids: string[], journaled: Map<string, number>) {
  const deferrals = new Map<string, { storedAmount: number; grossAmount: number }>()
  const held = new Set<string>()
  for (const chunk of chunkOrderIds(ids)) {
    for (const row of await db.salesOrder.findMany({ where: { id: { in: chunk } }, select: A1_ORDER_SELECT })) {
      const order = {
        ...row,
        shipments: row.shipments.map((shipment) => (
          journaled.has(shipment.id)
            ? { ...shipment, cogsRelievedFromInventoryAt: new Date(), revenueRecognizedAmount: new Prisma.Decimal(journaled.get(shipment.id)!) }
            : shipment
        )),
      }
      // Held back until its pre-payment shipment is costed. An unpaid order is here only for the invoice basis.
      if (a1AwaitsDirectCost(order, !order.paidAt)) held.add(order.id)
      else deferrals.set(order.id, a1DeferralFor(order))
    }
  }
  return { deferrals, held }
}

/**
 * Group A2 as the run walks it: the deferred backlog, then the orders A1 defers on this run; the same per-order plan
 * and valuation; a refused order gives its slot to the next one on a further pass.
 */
async function previewGroupA2(newlyDeferredIds: string[], journaled: Map<string, number>, limit: number) {
  const orders: DailyBatchPreviewOrder[] = []
  const acceptedIds: string[] = []
  const refusals: string[] = []
  const refused = new Set<string>()
  let total = toDecimal(0)
  const select = {
    id: true,
    orderNumber: true,
    externalOrderNumber: true,
    allocations: { select: { id: true, lineId: true, productId: true, warehouseId: true, qty: true, costLayerSnapshot: true } },
    refunds: { where: { deletedAt: null }, select: { lines: { select: { costLayerSnapshot: true } } } },
    shipments: {
      where: { status: 'SHIPPED' },
      select: {
        id: true,
        warehouseId: true,
        cogsRelievedFromInventoryAt: true,
        lines: { select: { id: true, lineId: true, productId: true, qty: true, costLayerSnapshot: true } },
      },
    },
  } satisfies Prisma.SalesOrderSelect

  while (acceptedIds.length < limit) {
    const passLimit = limit - acceptedIds.length
    const taken = [...acceptedIds, ...refused]
    const backlog = await db.salesOrder.findMany({
      where: taken.length > 0 ? { ...A2_ELIGIBLE_ORDER, id: { notIn: taken } } : A2_ELIGIBLE_ORDER,
      select,
      orderBy: A2_ORDER_SELECTION_ORDER,
      take: passLimit + 1,
    })
    // Orders A1 defers on this run join the back of A2's queue.
    const waiting = newlyDeferredIds.filter((id) => !refused.has(id) && !acceptedIds.includes(id))
    const fresh = backlog.length <= passLimit && waiting.length > 0
      ? await db.salesOrder.findMany({
          // The run has stamped their deferral date by then; the preview cannot, so that one test is left out.
          where: { ...A2_ELIGIBLE_ORDER, revenueDeferredDate: undefined, id: { in: waiting } },
          select,
        })
      : []
    fresh.sort((a, b) => waiting.indexOf(a.id) - waiting.indexOf(b.id))
    const window = takeDailyBatchWindow([...backlog, ...fresh], passLimit)
    if (window.rows.length === 0) break

    const planned = window.rows.map((row) => {
      const order = {
        ...row,
        shipments: row.shipments.map((shipment) => (
          journaled.has(shipment.id) ? { ...shipment, cogsRelievedFromInventoryAt: new Date() } : shipment
        )),
      }
      return { order, plan: planA2Reclassification(order) }
    })
    // A fresh read of the layers per pass, as the run does.
    const snapshot = await readPreviewLayerSnapshot(planned.flatMap(({ order, plan }) => (
      order.allocations.filter((alloc) => plan.outstandingByAllocation.has(alloc.id))
    )))
    const passAccepted: DailyBatchPreviewOrder[] = []
    let passRefused = 0
    try {
      for (const { order, plan } of planned) {
        const valued = valueA2Order(order, plan, snapshot)
        if (valued.negative.length > 0) {
          for (const { productId, warehouseId, consumed } of valued.orderConsumption) returnSnapshotLayers(snapshot, productId, warehouseId, consumed)
          refused.add(order.id)
          passRefused++
          refusals.push(`Order ${getSalesOrderReference(order)}: a negative cost basis, so the run will not reclassify it and its shipments wait until the basis is corrected.`)
          continue
        }
        passAccepted.push({ id: order.id, displayOrderNumber: getSalesOrderReference(order), amount: valued.orderCostValue.toNumber() })
      }
    } catch (error) {
      // The run's pass fails as a whole on this, so none of its orders is listed.
      refusals.push(`The run will stop Group A2 with an error, so the orders it could not reclassify are not listed: ${error instanceof Error ? error.message : String(error)}`)
      break
    }
    for (const entry of passAccepted) {
      orders.push(entry)
      acceptedIds.push(entry.id)
      total = addMoney(total, entry.amount)
    }
    if (passRefused === 0 || !window.hasMore || refused.size >= DAILY_BATCH_MAX_EXCLUDED_IDS) break
  }

  return { orders, acceptedIds, total, refusals }
}

/** The order as Group B will read it after A1 has stored its deferral. */
function withRunDeferral(shipment: PreviewShipmentRow, deferrals: Map<string, number>): PreviewShipmentRow {
  const deferral = deferrals.get(shipment.orderId)
  return deferral === undefined
    ? shipment
    : { ...shipment, order: { ...shipment.order, unearnedRevenueAmount: new Prisma.Decimal(deferral) } }
}

/**
 * The orders the next run records a release for: those already through A1 and A2, plus those the same run takes through
 * them first (`stampedIds` are the orders its A2 reclassifies, `deferrals` what its A1 stores for the new ones).
 */
async function previewNoShipmentReleaseOrders(stampedIds: string[], deferrals: Map<string, number>, limit: number) {
  const backlogStamped = stampedIds.filter((id) => !deferrals.has(id))
  const newlyStamped = stampedIds.filter((id) => (deferrals.get(id) ?? 0) > 0)

  // One read, so the run's own selection order and limit apply across all three kinds.
  const ids = await findNothingToShipOrderIds(db, {
    OR: [
      NO_SHIPMENT_RELEASE_ORDER_WHERE,
      { ...NO_SHIPMENT_RELEASABLE_ORDER_WHERE, id: { in: backlogStamped }, unearnedRevenueAmount: { gt: 0 } },
      { ...NO_SHIPMENT_RELEASABLE_ORDER_WHERE, id: { in: newlyStamped } },
    ],
  }, limit)
  return db.salesOrder.findMany({
    where: { id: { in: ids } },
    select: { ...PREVIEW_B_ORDER_SELECT, id: true },
    orderBy: NO_SHIPMENT_RELEASE_SELECTION_ORDER,
  })
}

/** One Group B pass over `bShipments`, as the run computes it; a held-out order has no result. */
async function previewGroupBPass(
  bShipments: PreviewShipmentRow[],
  bSettings: Awaited<ReturnType<typeof getXeroSettings>>,
  mode: 'direct' | 'paid',
  /** Revenue shares this run records before this pass: those shipments count as journaled. */
  earlierRevenue: Map<string, number> = new Map(),
  /** Allocation-costed lines of earlier passes, which the run would read back as journaled. */
  earlierCostLines: Array<{ costLayerSnapshot: unknown }> = [],
): Promise<{ results: Map<string, PreviewBResult>; warnings: string[]; refusals: string[]; legacyCostLines: Array<{ costLayerSnapshot: unknown }> }> {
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
  const bPartialOrderIds = new Set(
    bShipments.filter((shipment) => shipment.order.refundStatus === 'PARTIAL').map((shipment) => shipment.orderId),
  )
  const bReversalSyncsByOrder = new Map<string, Array<{ payload: unknown; payloadAccountNets?: unknown; refundId?: string | null }>>()
  const bRefundsByOrder = new Map<string, Array<{ id: string; unearnedReversedAmount: unknown; accountingRetryRequired?: boolean | null; shadowed?: boolean }>>()
  const bReversalStandingRowsByOrder = new Map<string, UnearnedReversalSyncRow[]>()
  const bShadowedRefundIds = new Set<string>()
  const warnings: string[] = []
  const refusals: string[] = []
  const legacyCostLines: Array<{ costLayerSnapshot: unknown }> = []
  const bShippedRowsByOrder = new Map<string, Array<{ lineId: string; productId: string; qty: number }>>()
  let bRefundLines: TrueUpRefundLine[] = []
  let bAllocationById = new Map<string, { orderId: string; lineId: string; productId: string | null }>()
  if (bOrderIds.length > 0) {
    // soft-delete exception (ledger cascade): includes soft-deleted refunds on purpose, their credit-note and reversal rows are still in the ledger and must be netted.
    const bRefunds = await db.salesOrderRefund.findMany({
      where: { orderId: { in: bOrderIds } },
      select: { id: true, orderId: true, unearnedReversedAmount: true, accountingRetryRequired: true, reversalStagingState: true, deletedAt: true },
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
      const [bAllocations, bDispatchedLines, loadedRefundLines] = await Promise.all([
        db.orderAllocation.findMany({
          where: { orderId: { in: [...bPartialOrderIds] } },
          select: { id: true, orderId: true, lineId: true, productId: true },
        }),
        db.shipmentLine.findMany({
          where: { shipment: { orderId: { in: [...bPartialOrderIds] }, status: 'SHIPPED' } },
          select: { lineId: true, productId: true, qty: true, shipment: { select: { orderId: true } } },
        }),
        db.salesOrderRefundLine.findMany({
          where: { refund: { orderId: { in: [...bPartialOrderIds] }, deletedAt: null } },
          select: { costLayerSnapshot: true, bookedUnshippedQty: true, salesOrderLineId: true, productId: true, refund: { select: { orderId: true } } },
        }),
      ])
      bAllocationById = new Map(bAllocations.map((allocation) => [allocation.id, allocation]))
      bRefundLines = loadedRefundLines
      for (const line of bDispatchedLines) {
        if (!line.productId) continue
        const rows = bShippedRowsByOrder.get(line.shipment.orderId) ?? []
        rows.push({ lineId: line.lineId, productId: line.productId, qty: Number(line.qty) })
        bShippedRowsByOrder.set(line.shipment.orderId, rows)
      }
    }
  }

  const legacy = await readLegacyCostInputs(bShipments.filter(needsLegacyCost), earlierCostLines)

  // Compute per-shipment results grouped by order, then emit in the original
  // (createdAt asc) order so the displayed list and the 200-cap are stable.
  const bShipmentResults = new Map<string, { revenue: number; cogs: Decimal }>()
  for (const [orderId, orderShipments] of bShipmentsByOrder) {
    const firstShipment = orderShipments[0]
    const order = firstShipment.order
    // ACC-H12: an order not deferred yet is sized from the figure A1 will store. As the run: one whose full refund cleared the
    // mark is never deferred again, so its base is nothing. (The preview lists every direct-cost shipment at no revenue anyway.)
    const deferredBase = mode === 'direct'
      ? (isDeferralMarkCleared(order) ? 0 : revenueDeferralAmount({ id: orderId, ...order }))
      : Number(order.unearnedRevenueAmount ?? order.totalBase)
    const bearingLines = revenueBearingLines(order.lines)
    const bearingLineIds = new Set(bearingLines.map((line) => line.id))
    const orderLineTotal = bearingLines.reduce((sum, line) => sum + Number(line.totalBase), 0)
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
      shipment.shipmentJournalDate || earlierRevenue.has(shipment.id)
        ? sum + Number(earlierRevenue.get(shipment.id) ?? shipment.revenueRecognizedAmount ?? 0)
        : sum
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
    if (unearnedReport) warnings.push(unearnedReport)
    // o3d-oyur (Codex r2 HIGH): same as the sync - the order's shipments are not journaled while a counted reversal is unreadable, so none is previewed.
    const unreadableUnearnedReversals = unreadableUnearnedReversalRows(bReversalSyncsByOrder.get(orderId) ?? [])
    if (unreadableUnearnedReversals.length > 0) {
      warnings.push(`Order ${getSalesOrderReference({ id: orderId, ...order })}: ${unreadableUnearnedReversals.length} UNEARNED_REV_REVERSAL row(s) have no readable lines and no preserved account summary, so the run will not journal this order's shipments (they are retried once the reversal is readable).`)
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
      warnings.push(describeHeldOutAssertedUnearned(getSalesOrderReference({ id: orderId, ...order }), bHeldOutAsserted))
      continue
    }
    // Each shipment's cost as the run takes it: what it carries, or the allocation rows. One refusal skips the whole order.
    const shipmentCogs = new Map<string, Decimal>()
    const costOrder = { orderId, orderRef: getSalesOrderReference({ id: orderId, ...order }) }
    try {
      for (const shipment of orderShipments) {
        const recorded = precomputedShipmentCost(shipment)
        assertPrecomputedShipmentCostPostable(costOrder, shipment, recorded)
        if (!needsLegacyCost(shipment)) {
          shipmentCogs.set(shipment.id, recorded.cogs)
          continue
        }
        const entries = takeLegacyShipmentCost(shipment, legacy.allocations, legacy.availability)
        if (negativeBasisEntries(entries).length > 0) throw new Error('its allocated cost layers have a negative cost basis')
        shipmentCogs.set(shipment.id, roundQuantity(sumCostLayerSnapshot(entries), 2))
        legacyCostLines.push({ costLayerSnapshot: entries })
      }
    } catch (error) {
      refusals.push(describeCostRefusal(costOrder.orderRef, error))
      continue
    }
    const remainingDeferred = round2(Math.max(0, deferredBase - recognizedPreviously - postedUnearnedReversal - Number(order.revenueDeferralUnwoundAmount ?? 0)))
    let runningRevenue = 0

    let isTrueUpEligible = isFullyShippedTerminalStatus(order.status) && order.refundStatus !== 'PARTIAL'
    if (!isTrueUpEligible && order.refundStatus === 'PARTIAL') {
      const combinedCoverageByLine = calculateCoverageByLine(requirementsByLine, [
        ...(bShippedRowsByOrder.get(orderId) ?? []),
        ...refundedUnshippedRows({
          orderId,
          refundLines: bRefundLines,
          orderLines: order.lines,
          requirementsByLine,
          shippedRows: bShippedRowsByOrder.get(orderId) ?? [],
          allocationById: bAllocationById,
        }),
      ])
      isTrueUpEligible = isFullyShippedNetOfRefunds(
        order.lines
          // A service or fee line never ships, so it cannot be what the true-up waits for.
          .filter((line) => !!line.productId && bGraph.get(line.productId)?.type !== 'NON_INVENTORY')
          .map((line) => ({
            orderedQty: Number(line.qty),
            coveredQty: combinedCoverageByLine.get(line.id) ?? 0,
          })),
      )
    }
    if (isTrueUpEligible) {
      isTrueUpEligible = batchContainsFinalUnjournaledShipment(
        order.shipments.filter((shipment) => shipment.status === 'SHIPPED' && !earlierRevenue.has(shipment.id)),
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
      runningRevenue += revenueProportion

      const cogs = shipmentCogs.get(shipment.id)!

      bShipmentResults.set(shipment.id, { revenue: revenueProportion, cogs })
    }
  }

  return { results: bShipmentResults, warnings, refusals, legacyCostLines }
}

/** No line snapshot and no batch amount: the run takes the cost from the order's allocation rows. */
function needsLegacyCost(shipment: PreviewShipmentRow): boolean {
  const recorded = precomputedShipmentCost(shipment)
  return !recorded.hasPrecomputedSnapshots && recorded.cogs.lte(0)
}

/** The preview's sentence for an order the run cannot cost. */
function describeCostRefusal(orderRef: string, error: unknown): string {
  if (error instanceof NegativeCostBasisRefusal) {
    return `Order ${orderRef}: a shipment has a negative cost basis, so the run will not journal this order's shipments until the basis is corrected.`
  }
  const reason = error instanceof ShipmentCostRecordRefusal
    ? (error.reason === 'incomplete'
      ? 'a shipment line has no recorded cost while other lines do'
      : 'the cost recorded on a shipment differs from the cost on its lines')
    : error instanceof Error ? error.message : String(error)
  return `Order ${orderRef}: the run cannot cost its shipments, so it will not journal them until this is corrected (${reason}).`
}

/** The allocation rows those shipments are costed from, read as the run reads them. Read only. */
async function readLegacyCostInputs(shipments: PreviewShipmentRow[], earlierCostLines: Array<{ costLayerSnapshot: unknown }>) {
  const orderIds = [...new Set(shipments.map((shipment) => shipment.orderId))]
  if (orderIds.length === 0) return { allocations: [], availability: new Map<string, CostLayerSnapshotEntry[]>() }
  const [allocations, priorShipmentLines, priorRefundLines] = await Promise.all([
    db.orderAllocation.findMany({
      where: { orderId: { in: orderIds } },
      select: { id: true, orderId: true, lineId: true, productId: true, warehouseId: true, costLayerSnapshot: true },
    }),
    db.shipmentLine.findMany({
      where: { shipment: { orderId: { in: orderIds }, shipmentJournalDate: { not: null }, cogsRelievedFromInventoryAt: null } },
      select: { costLayerSnapshot: true },
    }),
    db.salesOrderRefundLine.findMany({ where: { refund: { orderId: { in: orderIds }, deletedAt: null } }, select: { costLayerSnapshot: true } }),
  ])
  const availability = buildAllocationAvailability(allocations, [...priorShipmentLines, ...earlierCostLines], priorRefundLines)
  return { allocations, availability }
}

/**
 * The open FIFO layers A2 would pin from, in the run's order. Read only: the preview takes no lock and writes nothing.
 */
async function readPreviewLayerSnapshot(rows: Array<{ productId: string; warehouseId: string }>): Promise<LayerSnapshot> {
  const snapshot: LayerSnapshot = new Map()
  for (const { productId, warehouseId } of rows) {
    const key = makeLayerKey(productId, warehouseId)
    if (snapshot.has(key)) continue
    const layers = await db.costLayer.findMany({
      where: { productId, warehouseId, remainingQty: { gt: 0 } },
      orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
      select: { id: true, remainingQty: true, unitCostBase: true },
    })
    snapshot.set(key, layers.map((layer) => ({ id: layer.id, remainingQty: Number(layer.remainingQty), unitCostBase: Number(layer.unitCostBase) })))
  }
  return snapshot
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
