import { Prisma } from '@/app/generated/prisma/client'
import { FINISH_WITHDRAWAL_REFUSAL } from '@/lib/domain/sales/fulfilment-summary'
import { awaitingShopPaymentRefusal } from '@/lib/domain/sales/awaiting-payment'
import { mintDocumentNumber } from '@/lib/domain/numbering/mint'
import { markWmsScopeDirtyInTx } from '@/lib/domain/wms/scope-dirty'
import type { db } from '@/lib/db'
import { cogsEntryDataFromConsumed, consumeFifoLayersStrict, refreshSalesOrderLineCogs } from '@/lib/cost-layers'
import { serializeCostLayerSnapshot } from '@/lib/cost-layer-snapshots'
import { addMoney, roundQuantity, toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import {
  validateSalesOrderStatusTransition,
  validateShipmentStatusTransition,
} from '@/lib/domain/workflows/action-guards'
import {
  ORDER_STATUSES_NOT_READY_TO_DISPATCH,
  orderNotReadyToDispatchMessage,
  resolveShippedPromotion,
} from '@/lib/domain/workflows/sales-order-state'
import type { SalesOrderStatus } from '@/lib/domain/workflows/status-types'
import {
  lockSalesOrder,
  lockStockLevels,
  validateAllocationIntegrity,
  validateCommittedShipmentCoverage,
  trimUnshippedAllocationsForRefundTx,
} from '@/lib/domain/sales/allocation-service'
import { applyDispatchToReturnCases } from '@/lib/domain/returns/return-dispatch'
import {
  isStockMovementIdempotencyConflict,
  saleDispatchMovementKey,
} from '@/lib/domain/inventory/stock-movement-idempotency'
import { buildStockMovementValueFieldsFromConsumed } from '@/lib/domain/inventory/stock-movement-value'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'
import { lineFulfillmentRequirementQuantities, refundLineResolvableLine } from '@/lib/products/fulfillment-requirement-snapshot'
import {
  dispatchForeclosesRepackRecovery,
  shipmentIsUnreopenableCommitment,
  summariseRepackBlockers,
} from '@/lib/domain/sales/repack-recovery-affordance'
import {
  countUnfinishedRefundReservationReleases,
  describeUnknownReleaseStatuses,
  listUnknownReleaseStatuses,
  type OutstandingReleaseReadClient,
} from '@/lib/domain/sales/refund-reservation-release-outbox'
import { loadNettedRefundLines } from '@/lib/domain/sales/refund-demand-netting'
import { compareRowsToReduce } from '@/lib/domain/sales/refund-unshipped-trim-plan'
import { UNCOMMITTED_SHIPMENT_STATUS } from '@/lib/domain/inventory/reservation-residual'
import { withSavepoint } from '@/lib/db/savepoint'
import { loadDespatchInstantFloors, resolveDespatchInstant, SNAPSHOT_RUNNING_MARK, tryLockInventorySnapshotFloorShared, type DespatchInstantResolution } from '@/lib/domain/sales/despatch-instant'
import { isStockTrackedProductType } from '@/lib/domain/inventory/backorder-policy'

export const SHIPMENT_TX_OPTIONS = { maxWait: 5000, timeout: 20000 }
const SHIPMENT_QTY_EPSILON_DECIMAL = new Prisma.Decimal('0.000001')

/**
 * Deliberate call-site boundary for this number-shaped shipment service contract.
 * Do not treat this as Decimal-internal arithmetic.
 */
function shipmentBoundaryNumber(value: DecimalInput): number {
  return toDecimal(value).toNumber()
}

export type ShipmentServiceClient = Prisma.TransactionClient | typeof db

export type ConfirmShipmentsResult = {
  orderNumber: string | null
  shipmentCount: number
  deletedPendingCount: number
  createdShipments: Array<{ id: string; warehouseId: string; lineCount: number; totalQty: number }>
}

export type ShipmentTransitionContext = {
  id: string
  orderId: string
  warehouseId: string
  status: string
  warehouse: { code: string }
  order: { id: string; orderNumber: string | null; externalOrderNumber: string | null; status: string }
  lines: Array<{
    id: string
    lineId: string
    productId: string
    qty: DecimalInput
    product: { sku: string }
  }>
}

export type ShipmentTransitionResult =
  | { success: false; error: string }
  | {
      success: true
      transitioned: boolean
      dispatched: boolean
      shipment: ShipmentTransitionContext
      targetStatus: string
      previousStatus: string
      stockSyncProductIds: string[]
      /** Present only for a dispatch asked to promote the order in its own transaction (`input.completion`). */
      reconciliation?: ShipmentReconciliationResult
      /** The order status found under the lock when a warehouse-reported dispatch was recorded against an unreleased order. */
      despatchedWhileNotReady?: string
      /** Present on a dispatch: the instant it was booked at, the instant the warehouse reported (when it did), and why they differ. */
      despatchInstant?: DespatchInstantResolution
    }

/**
 * WHO DECIDES that the ORDER — not this one shipment — is fulfilled (o3d-0i5y r2).
 *
 * There are exactly two fulfilment paths in this system and they answer that question from
 * different evidence, so the answer has to be declared by the caller rather than guessed at here:
 *
 *  - `IMS` — the warehouse works the order inside IMS and dispatches shipment by shipment. The
 *    shipment rows ARE the fulfilment record, so "is the order done?" is derived from them:
 *    `findOrderShipmentShortfall` compares shipped leaf units against ordered-minus-refunded, and
 *    an order that shipped short is held open. This is the default, and the only path that has
 *    the evidence to make that comparison mean anything.
 *
 *  - `EXTERNAL` — a storefront or WMS/3PL fulfilled the order and is telling us so after the fact
 *    (`applyExternalFulfillmentUpdate`). THAT system owns completion and has already decided it:
 *    the WooCommerce completion flow treats Woo as "the dispatch authority for external storefront
 *    orders", and the WMS dispatch sweep reaches its own verdict per WMS part in
 *    `reconcileSplitOrder`, only applying a dispatch once EVERY part has despatched. IMS shipment
 *    rows on such an order are a back-filled projection of a decision taken elsewhere — auto-
 *    allocated and confirmed on the spot by `applyExternalFulfillmentUpdate`, and capped by
 *    whatever IMS stock happened to be on hand — so they routinely under-cover the ordered qty for
 *    reasons that say nothing about what the 3PL actually shipped.
 *
 * Re-deriving completion from those rows would therefore CONTRADICT the owner: it would hold the
 * order open, suppress the storefront completion push (and with it the customer despatch email),
 * and log a `shipped_short` WARNING on every external dispatch — training operators to ignore the
 * one signal that means something. So the shortfall check does not run when the caller declares
 * `EXTERNAL`; it is not that WMS is a special case of the check, it is that the check is IMS's
 * answer to a question already answered.
 */
export type OrderCompletionAuthority = 'IMS' | 'EXTERNAL'

export type ShipmentReconciliationResult = {
  shouldGenerateInvoice: boolean
  orderId: string
  /**
   * o3d-0i5y: present only when every shipment on the order has SHIPPED but the order still owes
   * quantity, in which case the order was deliberately NOT promoted to SHIPPED. Absent on the
   * ordinary path, so a caller that ignores it is unchanged.
   *
   * NEVER present under `EXTERNAL` completion authority — the shortfall is not evaluated there at
   * all, because a different mechanism has already decided the order is complete.
   */
  shortfall?: OrderShipmentShortfallLine[]
  /**
   * Present only when a `fence` was given and it refused: the order was NOT promoted (nothing changed on the order), because what the
   * storefront verification proved no longer holds. The shipments that shipped stay shipped (the goods left); the next sweep
   * verifies again and completes the order then.
   */
  fenceRefused?: string
  /**
   * o3d-zvec.15: present (and `true`) ONLY when THIS call moved the order to SHIPPED — the flip
   * happened under the order lock in this very reconciliation. It is the single "the order has just
   * been completed" signal the post-commit side effects key on (the WooCommerce completion push), so
   * that they fire exactly once per completion: absent for a partial shipment, for a shortfall-held
   * order, for an order some other path had already promoted, and for a retry that finds it done.
   */
  orderReachedShipped?: true
  /**
   * Present only when the flip had to go through ALLOCATED because the order was ON_HOLD, PROCESSING,
   * DRAFT or PENDING_PAYMENT when its last shipment left. Carries the status it was promoted from.
   */
  promotedFromStatus?: string
  /**
   * o3d-zvec.15: the idempotency key of the durable WooCommerce completion job enqueued IN the flip's own
   * transaction — present only when the call flipped the order, asked for `storefrontCompletion`, and the
   * order has a storefront link. The caller makes the immediate post-commit attempt with it.
   */
  storefrontCompletionKey?: string
}

function canRunTransaction(
  client: ShipmentServiceClient,
): client is typeof db {
  return typeof (client as typeof db).$transaction === 'function'
}

async function runInTransaction<T>(
  client: ShipmentServiceClient,
  callback: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return canRunTransaction(client)
    ? client.$transaction(callback, SHIPMENT_TX_OPTIONS)
    : callback(client)
}

async function loadShipmentTransitionContext(
  client: ShipmentServiceClient,
  shipmentId: string,
): Promise<ShipmentTransitionContext | null> {
  return client.shipment.findUnique({
    where: { id: shipmentId },
    include: {
      order: { select: { id: true, orderNumber: true, externalOrderNumber: true, status: true } },
      lines: { select: { id: true, lineId: true, productId: true, qty: true, product: { select: { sku: true } } } },
      warehouse: { select: { code: true } },
    },
  }) as Promise<ShipmentTransitionContext | null>
}

function shipmentLineDispatchFingerprint(line: ShipmentTransitionContext['lines'][number]): string {
  return [
    line.id,
    line.lineId,
    line.productId,
    shipmentBoundaryNumber(line.qty),
  ].join('|')
}

function hasSameShipmentLines(
  currentLines: ShipmentTransitionContext['lines'],
  lockedLines: ShipmentTransitionContext['lines'],
): boolean {
  if (currentLines.length !== lockedLines.length) return false
  const currentFingerprints = currentLines.map(shipmentLineDispatchFingerprint).sort()
  const lockedFingerprints = lockedLines.map(shipmentLineDispatchFingerprint).sort()
  return currentFingerprints.every((fingerprint, index) => fingerprint === lockedFingerprints[index])
}

/**
 * The order's quantities resolved to LEAF (component) units and keyed `${orderLineId}|${productId}`,
 * which is the only basis on which shipment rows, ordered qty and refunded qty are comparable.
 *
 * Extracted so the dispatch cap (`validateActiveShipmentTotalsWithinOrder`, "may this shipment go
 * out?") and the completion check (`findOrderShipmentShortfall`, "has everything gone out?") read
 * the SAME numbers from the SAME statements. They are two halves of one question and previously only
 * the first existed; computing the second independently is how the two would come to disagree about
 * what a kit line or a refund means (o3d-0i5y).
 */
type OrderLeafQuantities = {
  /** Order line id -> the SKU/description an operator will recognise. */
  lineLabelById: Map<string, string>
  lineProductById: Map<string, string | null>
  /**
   * Order lines whose product is not stock-tracked (a service, a fee, a delivery charge). They can
   * never be allocated or put on a shipment, so they are never "outstanding" for completion.
   */
  untrackedLineIds: Set<string>
  orderedByLeaf: Map<string, Prisma.Decimal>
  refundedByLeaf: Map<string, Prisma.Decimal>
  /** Leaf qty on SHIPPED shipments — historical, and the only thing that counts as fulfilled. */
  shippedByLeaf: Map<string, Prisma.Decimal>
  /** Leaf qty on PICKING/PACKED shipments — committed, but not yet out of the door. */
  plannedByLeaf: Map<string, { lineId: string; plannedQty: Prisma.Decimal }>
}

async function loadOrderLeafQuantities(
  client: ShipmentServiceClient,
  orderId: string,
  withoutRefundId?: string,
): Promise<OrderLeafQuantities> {
  // Non-PENDING shipment lines are already committed to the order's fulfilment
  // plan, so this check intentionally includes PICKING/PACKED rows as well as
  // SHIPPED rows. That makes concurrent dispatches race-safe for total-qty
  // validation: both transactions see the same active planned shipment set.
  const [orderLines, activeShipmentLines] = await Promise.all([
    client.salesOrderLine.findMany({
      where: { orderId },
      // o3d-kouj: `fulfillmentRequirements` is the line's PINNED recipe — see the note below on
      // which graph this cap is judged against.
      select: {
        id: true,
        productId: true,
        qty: true,
        sku: true,
        description: true,
        fulfillmentRequirements: true,
        product: { select: { type: true } },
      },
    }),
    client.shipmentLine.findMany({
      where: { shipment: { orderId, status: { not: 'PENDING' } } },
      select: { lineId: true, productId: true, qty: true, shipment: { select: { status: true } } },
    }),
    // o3d-339: refunded units must never be dispatched. A PENDING shipment built BEFORE a refund lands
    // is not rebuilt on refund — releaseReservationsAfterRefund refuses the reservation release while a
    // shipment exists (post-refund-release.ts) and defers — so without netting refunds here that stale,
    // now-PACKED shipment could ship goods the customer was refunded for. confirmSalesOrderShipments
    // already nets refunds at BUILD time; this is the dispatch-time backstop for a shipment that
    // predates the refund. Runs under the order lock (transitionShipmentStatus), so a concurrent refund
    // is serialized.
  ])
  // o3d-hqvrp.77: units a refund RETURNED from already-shipped goods are not a cancellation, so they
  // must not net out of what is still to ship.
  const refundLines = await loadNettedRefundLines(client, { refund: { orderId }, ...(withoutRefundId ? { refundId: { not: withoutRefundId } } : {}) })

  // Shipment lines are LEAF-product rows: a kit order line expands to its component products, so a kit
  // line can have several shipment lines (one per component) under the same lineId. All quantities must
  // therefore be compared in leaf-product units keyed by (orderLineId, productId) — expand each order
  // line's ordered qty AND each refund's refunded qty through the kit/BOM graph, exactly as
  // confirmSalesOrderShipments nets refunds at build time. Comparing component shipment qty against
  // parent-kit ordered/refunded qty would let a fractional-component kit slip refunded units past the
  // cap (e.g. two kits needing 0.1 of a component ship 0.2, but a per-kit cap of 1 would pass it).
  //
  // o3d-kouj: THE CAP IS NOW JUDGED AGAINST THE RECIPE THE ORDER WAS ALLOCATED FROM, not the
  // current one. `lineFulfillmentRequirementQuantities` returns the line's pinned per-unit
  // requirement set scaled by the quantity asked about, and falls back to expanding the current
  // graph only for a line that has never been allocated — which is the pre-snapshot behaviour, and
  // for such a line there is nothing in flight for a graph edit to drift.
  //
  // What that removes is the drift this comment used to describe: a kit re-composed BETWEEN packing
  // and dispatch changed what `orderedByLeaf` said the customer had bought, so a packed set could
  // become over- or under-shipped without anyone touching the order. The two bounded mitigations
  // that stood in for it remain and are still doing their own jobs — the component-graph edit guard
  // (`findComponentGraphEditBlockers`) stops the edit reaching an order mid-pick at all, and
  // `validateCommittedShipmentCoverage` still demands a COMPLETE PROPORTIONAL component set at every
  // transition including the dispatch below, which this per-leaf cap cannot see on its own
  // (A=2/B=1 against a 2xA+2xB kit exceeds neither leaf).
  //
  // Refund lines are expanded through THE ORDER LINE they refund, not through their own product:
  // refunding N units of a line reverses N times what that LINE requires, and the line is the thing
  // carrying the pinned recipe. A refund line whose product disagrees with the line it names is a
  // data anomaly with no pinned answer, so it falls back to expanding its own product.
  const productIds = [...new Set([
    ...orderLines.map((line) => line.productId).filter((id): id is string => !!id),
    ...refundLines.map((refundLine) => refundLine.productId).filter((id): id is string => !!id),
  ])]
  const graph = productIds.length > 0 ? await loadFulfillmentProductGraph(client, productIds) : new Map()

  const orderLineById = new Map(orderLines.map((line) => [line.id, line]))
  const lineLabelById = new Map<string, string>()
  const untrackedLineIds = new Set<string>()
  const orderedByLeaf = new Map<string, Prisma.Decimal>()
  for (const line of orderLines) {
    lineLabelById.set(line.id, line.sku ?? line.description ?? line.id)
    if (!line.productId) continue
    // An unreadable type is treated as tracked: the safe direction is to hold an order open, not to complete it.
    if (line.product?.type && !isStockTrackedProductType(line.product.type)) untrackedLineIds.add(line.id) // a description-only line has no product to ship
    for (const [componentId, componentQty] of lineFulfillmentRequirementQuantities(line, toDecimal(line.qty), graph)) {
      const key = `${line.id}|${componentId}`
      orderedByLeaf.set(key, (orderedByLeaf.get(key) ?? new Prisma.Decimal(0)).add(componentQty))
    }
  }

  const refundedByLeaf = new Map<string, Prisma.Decimal>()
  for (const refundLine of refundLines) {
    // An unmatched external refund (no order line / no product) can't be attributed to a leaf — skip it.
    if (!refundLine.salesOrderLineId || !refundLine.productId) continue
    const refundedResolvable = refundLineResolvableLine(
      { salesOrderLineId: refundLine.salesOrderLineId, productId: refundLine.productId },
      orderLineById,
    )
    for (const [componentId, componentQty] of lineFulfillmentRequirementQuantities(refundedResolvable, toDecimal(refundLine.qty), graph)) {
      const key = `${refundLine.salesOrderLineId}|${componentId}`
      refundedByLeaf.set(key, (refundedByLeaf.get(key) ?? new Prisma.Decimal(0)).add(componentQty))
    }
  }

  // Split active leaf qty into ALREADY-SHIPPED (historical, cannot be un-shipped) and STILL-PLANNED
  // (PICKING/PACKED — what a dispatch is about to send). A POST-shipment refund (a return) legitimately
  // pushes already-shipped qty above ordered-minus-refunded; counting SHIPPED rows in the dispatch cap
  // would then wedge every future dispatch on the order (line A shipped-then-refunded fails the recheck,
  // blocking an unrelated PACKED line B). So only the still-planned qty is capped, against what remains
  // to ship after refunds AND after what already shipped (o3d-339).
  const shippedByLeaf = new Map<string, Prisma.Decimal>()
  const plannedByLeaf = new Map<string, { lineId: string; plannedQty: Prisma.Decimal }>()
  for (const shipmentLine of activeShipmentLines) {
    const key = `${shipmentLine.lineId}|${shipmentLine.productId}`
    if (shipmentLine.shipment.status === 'SHIPPED') {
      shippedByLeaf.set(key, (shippedByLeaf.get(key) ?? new Prisma.Decimal(0)).add(toDecimal(shipmentLine.qty)))
    } else {
      const entry = plannedByLeaf.get(key) ?? { lineId: shipmentLine.lineId, plannedQty: new Prisma.Decimal(0) }
      entry.plannedQty = entry.plannedQty.add(toDecimal(shipmentLine.qty))
      plannedByLeaf.set(key, entry)
    }
  }

  const lineProductById = new Map(orderLines.map((line) => [line.id, line.productId]))
  return { lineLabelById, lineProductById, untrackedLineIds, orderedByLeaf, refundedByLeaf, shippedByLeaf, plannedByLeaf }
}

/**
 * What of one (order line, leaf product) may still be on shipments that have not left: ordered − netted refunded −
 * already shipped, never below zero. The ONE calculation of the dispatch cap and the shipment build.
 *
 * Quantised to the Decimal(12,4) boundary the shipment rows persist at (o3d-odu), so a single fractional component
 * (0.5 kit x 0.3333 = 0.16665, persisted 0.1667) isn't rejected by a rounding ulp — the false-reject that made every
 * fractional kit dispatch fail. Rounded AFTER the whole subtraction, not per term: rounding three terms separately lets
 * half-ulp errors compound. Kept exact (epsilon-only) beyond that, so nothing can be over-shipped.
 */
function shippableLeafQty(
  quantities: Pick<OrderLeafQuantities, 'orderedByLeaf' | 'refundedByLeaf' | 'shippedByLeaf'>,
  key: string,
): Prisma.Decimal {
  const orderedQty = quantities.orderedByLeaf.get(key) ?? new Prisma.Decimal(0)
  const refundedQty = quantities.refundedByLeaf.get(key) ?? new Prisma.Decimal(0)
  const shippedQty = quantities.shippedByLeaf.get(key) ?? new Prisma.Decimal(0)
  return Prisma.Decimal.max(new Prisma.Decimal(0), roundQuantity(orderedQty.sub(refundedQty).sub(shippedQty), 4))
}

async function validateActiveShipmentTotalsWithinOrder(
  client: ShipmentServiceClient,
  orderId: string,
): Promise<string | null> {
  const quantities = await loadOrderLeafQuantities(client, orderId)
  const { lineLabelById, refundedByLeaf, plannedByLeaf } = quantities

  for (const [key, { lineId, plannedQty }] of plannedByLeaf) {
    const label = lineLabelById.get(lineId)
    if (!label) {
      return `Shipment line ${lineId} no longer belongs to this order. Reload and retry.`
    }
    const refundedQty = refundedByLeaf.get(key) ?? new Prisma.Decimal(0)
    // Only the not-yet-shipped planned quantity is capped, so a historical post-ship refund doesn't fail the order.
    const shippableQty = shippableLeafQty(quantities, key)
    if (plannedQty.gt(shippableQty.add(SHIPMENT_QTY_EPSILON_DECIMAL))) {
      if (refundedQty.gt(0)) {
        // o3d-2k5: the remedy is now a control that exists, and the message names the three steps in
        // the order they must happen. Before this it said "unpack or cancel this shipment" and neither
        // was buildable: confirmSalesOrderShipments only replaces PENDING shipments, the transition map
        // is forward-only, and a per-shipment delete demanded a CANCELLED order. `reopenShipmentForRepack`
        // is the way back; the physical un-pack is the operator's own step in between, which is why it is
        // stated rather than implied.
        return `Shipment for line ${label} would ship more than remains after refunds — it was packed before the refund landed. `
          + 'Use "Reopen for repack" on this shipment (Sales → the order → Shipments), physically remove the refunded units from the parcel, '
          + 'then "Create Shipments" in the Stock Allocation panel to rebuild it to what remains.'
      }
      return `Shipment quantity for line ${label} exceeds ordered quantity. Reload and retry.`
    }
  }

  return null
}

/**
 * The picked or packed shipments that hold units a refund has since removed: with the other committed shipments they carry more of
 * a line than may still ship. Drafts are not counted: "Create Shipments" replaces them.
 */
export async function findShipmentsHoldingMoreThanRemains(client: ShipmentServiceClient, orderId: string): Promise<Set<string>> {
  const quantities = await loadOrderLeafQuantities(client, orderId)
  const committed = await client.shipmentLine.findMany({
    where: { shipment: { orderId, status: { in: ['PICKING', 'PACKED'] } } },
    select: { shipmentId: true, lineId: true, productId: true, qty: true },
  })
  const planned = new Map<string, Prisma.Decimal>()
  for (const line of committed) {
    const key = `${line.lineId}|${line.productId}`
    planned.set(key, (planned.get(key) ?? new Prisma.Decimal(0)).add(toDecimal(line.qty)))
  }
  return new Set(committed.filter((line) => {
    const key = `${line.lineId}|${line.productId}`
    return (quantities.refundedByLeaf.get(key)?.gt(0) ?? false)
      && planned.get(key)!.gt(shippableLeafQty(quantities, key).add(SHIPMENT_QTY_EPSILON_DECIMAL))
  }).map((line) => line.shipmentId))
}

/** One order line that has shipped less than it was ordered, net of refunds. */
export type OrderShipmentShortfallLine = {
  lineId: string
  /** SKU (or description) of the ORDER line, so the operator can find it on the order. */
  label: string
  /** The LEAF product actually short — for a kit line this is a component, not the kit. */
  productId: string
  orderedQty: number
  refundedQty: number
  shippedQty: number
  outstandingQty: number
  /** The short product is a component of the line's kit, so `outstandingQty` counts components, not kits. */
  isKitPart: boolean
}

/**
 * o3d-0i5y — "every shipment we raised has shipped" is NOT "the order is complete".
 *
 * Partial fulfilment is a deliberate workflow here: PICKING needs only that SOME allocation exists,
 * "Create Shipments" is offered whenever an ALLOCATED order has any allocation, and
 * `confirmSalesOrderShipments` emits lines only for the allocations that exist. The stated intent is
 * that you ship what you have and the rest stays outstanding. It did not: `reconcileOrderAfterShipment`
 * promoted the order to SHIPPED as soon as every EXISTING shipment reached SHIPPED, and SHIPPED only
 * goes on to COMPLETED/DELIVERED — so the unshipped remainder was declared complete and never revisited.
 *
 * Returns the lines still owed, or null when the order has shipped everything it owes.
 *
 * THE BASIS IS ORDERED MINUS REFUNDED, matching `selectOrdersNeedingAllocation` (o3d-jby) and the
 * dispatch cap above, because those are what decide whether anything more will ever be allocated or
 * dispatched. Comparing against GROSS ordered qty would make a partly-refunded order read as
 * permanently short and never close — the exact mistake o3d-jby fixed in the coverage selector.
 *
 * A FULL refund is UNCONDITIONAL zero demand, short-circuited on `refundStatus` rather than netted,
 * for the same reason `selectOrdersNeedingAllocation` does it: a monetary-only or shipping-only
 * refund line nets nothing per-line, so a fully refunded order would otherwise read as short forever.
 *
 * Only SHIPPED quantity counts as fulfilled. A PICKING/PACKED shipment is committed but has not left,
 * so it is still outstanding — which is the answer this function must give, since it exists to decide
 * whether the order is DONE.
 */
export async function findOrderShipmentShortfall(
  client: ShipmentServiceClient,
  orderId: string,
  /** Answer as the order would stand with one refund gone (what deleting it would leave), with the refund status it would then have. */
  without?: { refundId: string; refundStatus: string },
): Promise<OrderShipmentShortfallLine[] | null> {
  const refundStatus = without?.refundStatus ?? (await client.salesOrder.findUnique({
    where: { id: orderId },
    select: { refundStatus: true },
  }))?.refundStatus
  if (refundStatus === 'FULL') return null

  const { lineLabelById, lineProductById, untrackedLineIds, orderedByLeaf, refundedByLeaf, shippedByLeaf } =
    await loadOrderLeafQuantities(client, orderId, without?.refundId)

  const shortfall: OrderShipmentShortfallLine[] = []
  for (const [key, orderedQty] of orderedByLeaf) {
    const separator = key.lastIndexOf('|')
    const lineId = key.slice(0, separator)
    const productId = key.slice(separator + 1)
    // A service / fee / delivery line is never stock-tracked, never allocated and never on a
    // shipment, so it is not something a dispatch can leave outstanding. The external-fulfilment
    // check and the backorder report exclude the same lines; without this exclusion an order with a
    // delivery charge was held short for ever after its last in-app dispatch.
    if (untrackedLineIds.has(lineId)) continue
    const refundedQty = refundedByLeaf.get(key) ?? new Prisma.Decimal(0)
    const shippedQty = shippedByLeaf.get(key) ?? new Prisma.Decimal(0)
    // Quantised to the Decimal(12,4) boundary the shipment rows persist at, and rounded AFTER the
    // whole subtraction, exactly as the dispatch cap does (o3d-odu) — otherwise a fractional kit
    // component reads as short by a rounding ulp on every order it appears on, and no such order
    // could ever be completed automatically.
    const outstandingQty = roundQuantity(orderedQty.sub(refundedQty).sub(shippedQty), 4)
    if (outstandingQty.lte(SHIPMENT_QTY_EPSILON_DECIMAL)) continue
    shortfall.push({
      lineId,
      label: lineLabelById.get(lineId) ?? lineId,
      productId,
      orderedQty: shipmentBoundaryNumber(orderedQty),
      refundedQty: shipmentBoundaryNumber(refundedQty),
      shippedQty: shipmentBoundaryNumber(shippedQty),
      outstandingQty: shipmentBoundaryNumber(outstandingQty),
      isKitPart: lineProductById.get(lineId) !== productId,
    })
  }
  return shortfall.length > 0 ? shortfall : null
}

/**
 * Order statuses that already stand AT OR BEYOND `ALLOCATED` in the fulfilment progression.
 *
 * The status write at the end of `confirmSalesOrderShipments` is a FLOOR — "shipments exist for this
 * order, so it is at least allocated" — not a move. Applied to an order that is already further
 * along it is a DEMOTION, and `SALES_ORDER_TRANSITIONS` rightly has no PICKING/PACKING -> ALLOCATED
 * edge, so the guard threw and took the whole confirm down with it.
 *
 * o3d-0i5y r3 — THAT REFUSAL HAD NO REMEDY BEHIND IT. Since r1 an order that ships short is no
 * longer promoted to SHIPPED; it is deliberately left in whatever pre-shipment status it already
 * holds, and the operator is told to "allocate and ship the remainder". That advice worked from
 * ALLOCATED and from nowhere else: from PICKING or PACKING the residual allocation could be built,
 * but the confirm that turns it into shipments died on this line, so the order was stranded with no
 * route forward and no way back (PICKING/PACKING cannot return to ALLOCATED either). A refusal
 * without a remedy is the defect r1 set out to avoid, so the floor is now a floor.
 *
 * SHIPPED / COMPLETED / DELIVERED are deliberately NOT in the set. The r1 hold can never leave an
 * order in one of them — the promotion it declines is the only thing that writes them here — so
 * they are outside this fix, and they keep today's behaviour (the transition guard below refuses
 * them). Confirming fresh shipments onto an order the business already calls shipped is a separate
 * question with a separate blast radius; it is flagged, not smuggled in.
 */
const ORDER_STATUSES_AT_OR_BEYOND_ALLOCATED: ReadonlySet<string> = new Set<SalesOrderStatus>([
  'ALLOCATED',
  'PICKING',
  'PACKING',
])

export async function confirmSalesOrderShipments(
  client: ShipmentServiceClient,
  orderId: string,
  /** `refuseAwaitingPayment`: an OPERATOR'S action (the Create Shipments button): an imported shop order with no payment recorded is refused. The system callers (the external-fulfilment replay) leave it off. */
  options?: { refuseAwaitingPayment?: boolean },
): Promise<ConfirmShipmentsResult> {
  return runInTransaction(client, async (tx) => {
    await lockSalesOrder(tx, orderId)
    const so = await tx.salesOrder.findUnique({
      where: { id: orderId },
      select: { orderNumber: true, externalOrderNumber: true, status: true },
    })
    if (!so) throw new Error('Order not found')

    // Refused HERE, in words, and BEFORE the first write — not as a side effect of the status floor
    // below failing its transition check. A cancelled sale must never grow new shipments: they would
    // be picked, dispatched and their COGS recognised against an order that will not be invoiced,
    // which is the same irreversible harm `SHIPMENT_TRANSITION_REFUSING_ORDER_STATUSES` refuses for
    // the shipments already on it. Making the floor a floor (o3d-0i5y r3) removed the accidental cover this used to
    // get from `CANCELLED -> ALLOCATED` being an illegal transition, so it is now stated outright.
    if (so.status === 'CANCELLED') {
      throw new Error(
        'Cannot create shipments for a cancelled order. Discard the shipments still on it, or raise a new order if the goods are still to go out.',
      )
    }

    // o3d-hqvrp.76: a hold stops fulfilment. Building shipments raised an ON_HOLD order to ALLOCATED
    // (ON_HOLD -> ALLOCATED is a legal edge), silently lifting the hold, and for a withdrawal hold left
    // withdrawalHoldAt set on an order that no longer showed as held. Refused before the first write.
    if (so.status === 'ON_HOLD') {
      throw new Error(
        'This order is on hold, so shipments cannot be created for it. Release the hold first, then create the shipments.',
      )
    }

    // An imported shop order that has not been paid is not ready to fulfil, however it got its allocation.
    if (options?.refuseAwaitingPayment) {
      const awaitingPayment = await awaitingShopPaymentRefusal(tx, orderId)
      if (awaitingPayment) throw new Error(awaitingPayment)
    }

    const allocs = await tx.orderAllocation.findMany({
      where: { orderId },
      select: { lineId: true, productId: true, warehouseId: true, qty: true },
    })
    if (!allocs.length) throw new Error('No allocations to confirm')

    const activeShipmentLines = await tx.shipmentLine.findMany({
      where: {
        shipment: { orderId, status: { not: 'PENDING' } },
      },
      select: { lineId: true, productId: true, shipment: { select: { warehouseId: true } }, qty: true },
    })
    const committedByAllocationKey = new Map<string, number>()
    for (const shipmentLine of activeShipmentLines) {
      const key = `${shipmentLine.lineId}|${shipmentLine.shipment.warehouseId}|${shipmentLine.productId}`
      committedByAllocationKey.set(
        key,
        (committedByAllocationKey.get(key) ?? 0) + shipmentBoundaryNumber(shipmentLine.qty),
      )
    }

    const allocAfterShipments = allocs.map((alloc) => {
      const key = `${alloc.lineId}|${alloc.warehouseId}|${alloc.productId}`
      const committed = committedByAllocationKey.get(key) ?? 0
      // To the column's 4 places BEFORE the > 0 filter: a float remainder (0.33330000000000004) would be stored as a 0 line.
      const effectiveQty = Math.max(0, shipmentBoundaryNumber(roundQuantity(shipmentBoundaryNumber(alloc.qty) - committed, 4)))
      return { ...alloc, qty: effectiveQty }
    }).filter((alloc) => alloc.qty > 0)

    // Refunded units must not ship, even where the allocation rows still hold them (the release after the refund was
    // refused, failed or has not run). Usually it HAS run and the rows are already smaller, so the refunded quantity is
    // never taken off the rows as such: only what they hold ABOVE what is still owed comes off. A line that holds less
    // than it is owed keeps all of it. What is owed is the dispatch cap's own calculation, less what is already on
    // committed shipments, so this build and that check agree unit for unit. Lines with no netted refund are untouched.
    const quantities = await loadOrderLeafQuantities(tx, orderId)
    for (const [key, refundedQty] of quantities.refundedByLeaf) {
      if (refundedQty.lte(0)) continue
      const owedQty = shippableLeafQty(quantities, key).sub(quantities.plannedByLeaf.get(key)?.plannedQty ?? 0)
      // The same row order as the release's trim, so these drafts are still backed after a pending release runs.
      const openRows = allocAfterShipments
        .filter((alloc) => `${alloc.lineId}|${alloc.productId}` === key)
        .sort((a, b) => compareRowsToReduce(
          { warehouseId: a.warehouseId, room: toDecimal(a.qty) },
          { warehouseId: b.warehouseId, room: toDecimal(b.qty) },
        ))
      const openQty = openRows.reduce((sum, alloc) => sum.add(toDecimal(alloc.qty)), new Prisma.Decimal(0))
      let excess = roundQuantity(openQty.sub(Prisma.Decimal.max(new Prisma.Decimal(0), owedQty)), 4)
      for (const alloc of openRows) {
        if (excess.lte(0)) break
        const take = Prisma.Decimal.min(excess, roundQuantity(alloc.qty, 4))
        alloc.qty = shipmentBoundaryNumber(roundQuantity(toDecimal(alloc.qty).sub(take), 4))
        excess = excess.sub(take)
      }
    }
    const effectiveAllocs = allocAfterShipments.filter((alloc) => alloc.qty > 0)

    if (!effectiveAllocs.length) {
      throw new Error('All allocated lines are already covered by active shipments or refunds')
    }

    const integrityError = await validateAllocationIntegrity(tx, orderId)
    if (integrityError) throw new Error(integrityError)

    const pendingShipmentMetadata = await tx.shipment.findMany({
      where: { orderId, status: 'PENDING' },
      select: { warehouseId: true, trackingNumber: true, shippingService: true },
    })
    const pendingMetadataByWarehouse = new Map(
      pendingShipmentMetadata.map((shipment) => [shipment.warehouseId, shipment]),
    )

    const deletedPending = await tx.shipment.deleteMany({ where: { orderId, status: 'PENDING' } })

    const byWarehouse = new Map<string, typeof effectiveAllocs>()
    for (const allocation of effectiveAllocs) {
      const group = byWarehouse.get(allocation.warehouseId) ?? []
      group.push(allocation)
      byWarehouse.set(allocation.warehouseId, group)
    }

    const createdShipments: ConfirmShipmentsResult['createdShipments'] = []
    for (const [warehouseId, whAllocs] of byWarehouse) {
      const pendingMetadata = pendingMetadataByWarehouse.get(warehouseId)
      // A shipment carries a reference only when an operator has set a shipment pattern (Settings → Company → Numbering); until then this is null and the row is written exactly as before.
      const reference = await mintDocumentNumber(tx, 'shipment')
      const created = await tx.shipment.create({
        data: {
          orderId,
          warehouseId,
          ...(reference !== null ? { reference } : {}),
          status: 'PENDING',
          trackingNumber: pendingMetadata?.trackingNumber ?? null,
          shippingService: pendingMetadata?.shippingService ?? null,
          lines: {
            create: whAllocs.map((allocation) => ({
              lineId: allocation.lineId,
              productId: allocation.productId,
              qty: allocation.qty,
            })),
          },
        },
        select: { id: true },
      })
      createdShipments.push({
        id: created.id,
        warehouseId,
        lineCount: whAllocs.length,
        totalQty: whAllocs.reduce((sum, allocation) => sum + shipmentBoundaryNumber(allocation.qty), 0),
      })
    }

    // The shipments (and their lines) just changed: the warehouse's part of the order must be re-derived.
    await markWmsScopeDirtyInTx(tx, orderId)

    // A FLOOR, not a move — see ORDER_STATUSES_AT_OR_BEYOND_ALLOCATED. An order already at or past
    // ALLOCATED keeps the status it has, so the residual shipments an order held short at PICKING or
    // PACKING needs can actually be created; only an order BEHIND the floor is raised to it.
    if (!ORDER_STATUSES_AT_OR_BEYOND_ALLOCATED.has(so.status)) {
      const transition = validateSalesOrderStatusTransition(so.status, 'ALLOCATED')
      if (!transition.success) throw new Error(transition.error)
      await tx.salesOrder.update({
        where: { id: orderId },
        data: { status: 'ALLOCATED' },
      })
    }

    return {
      orderNumber: so.orderNumber ?? so.externalOrderNumber,
      shipmentCount: byWarehouse.size,
      deletedPendingCount: deletedPending.count,
      createdShipments,
    }
  })
}

/**
 * Order statuses from which NO shipment may move any further (o3d-4kfh r6, Codex finding 4).
 *
 * CANCELLED only, and deliberately so. A cancelled order is a sale that will not happen; letting a
 * shipment on it advance — up to and including dispatch — ships goods for it and recognises the
 * COGS, which no later act reverses. `cancelSalesOrderFulfillmentState` deletes the order's
 * PENDING/PICKING/PACKED shipments in the same transaction as the cancel, so this only bites when a
 * shipment reached a cancelled order by some other route; but "should not be reachable" is not a
 * guard, and the harm if it is reached is irreversible.
 *
 * SHIPPED / COMPLETED / DELIVERED are NOT included. They mean the sale happened, and an order can
 * legitimately carry one straggling PACKED shipment while its status has already moved on (the
 * status is written by the storefront status mapping as well as by IMS). Refusing there would
 * strand real goods with no repair path — which is precisely the r4 mistake this round is undoing,
 * not one to repeat in the other direction.
 */
const SHIPMENT_TRANSITION_REFUSING_ORDER_STATUSES = new Set(['CANCELLED'])

function terminalOrderTransitionError(orderStatus: string): string {
  return `This order is ${orderStatus} — its shipments cannot be advanced or dispatched. `
    + 'Dispatching would ship goods for a cancelled sale and recognise COGS that nothing reverses. '
    + 'Use "Discard shipments" on the order to delete its remaining non-dispatched shipments '
    + '(already-dispatched ones are kept — reverse those with a refund instead).'
}

export type DiscardedCancelledShipment = {
  id: string
  status: string
  warehouseId: string
  trackingNumber: string | null
  shippingService: string | null
  lineCount: number
}

/**
 * THE REPAIR PATH for a cancelled order that still carries non-dispatched shipments (o3d-4kfh r6,
 * Codex finding 4).
 *
 * r5 advertised dispatch as the exit for a PICKING/PACKED shipment blocking a component-graph edit,
 * and its test explicitly relied on dispatch not requiring an open order. On a CANCELLED order that
 * advice was to ship goods for a cancelled sale — worse than the block it resolved — and the
 * alternative it named (cancel the order) is not a transition CANCELLED has, so there was no exit
 * at all. This is the exit: it removes the shipments instead of fulfilling them.
 *
 * PROPERTIES:
 *   - refuses unless the order really is CANCELLED (this is not a general per-shipment cancel;
 *     o3d-q8r6 remains open);
 *   - NEVER touches a SHIPPED shipment. Those are dispatch evidence the accounting sub-ledger and
 *     any refund reversal resolve through; the remedy for one of those is a refund;
 *   - IDEMPOTENT. A cancelled order with nothing left to discard writes nothing at all and returns
 *     an empty list, so a retry, a double-click or a re-run of the same repair is a no-op;
 *   - moves NO reservation. `reservedQty` is decremented only on the transition to SHIPPED, so a
 *     PENDING/PICKING/PACKED shipment holds none of its own; the cancel that produced this state
 *     already released the order's allocations.
 *   - writes its audit row through the SAME client, BEFORE the delete, carrying each shipment's
 *     tracking number — same reasoning as `reconcilePendingShipments`: a purchased label that IMS
 *     no longer references has to stay correlatable.
 *
 * The caller MUST already hold the order's row lock (`lockSalesOrder`).
 */
export async function discardCancelledOrderShipmentsInTx(
  tx: Prisma.TransactionClient,
  orderId: string,
  audit: { userId?: string | null } = {},
): Promise<{ discarded: DiscardedCancelledShipment[] }> {
  const order = await tx.salesOrder.findUnique({
    where: { id: orderId },
    select: { status: true, orderNumber: true, externalOrderNumber: true },
  })
  if (!order) throw new Error('Order not found')
  if (!SHIPMENT_TRANSITION_REFUSING_ORDER_STATUSES.has(String(order.status))) {
    throw new Error(
      `Only a cancelled order's shipments can be discarded; this order is ${order.status}. `
      + 'Cancel the order instead — that deletes its pending, picking and packed shipments in one '
      + 'transaction with the reservation release.',
    )
  }

  return deleteNonDispatchedShipmentsInTx(tx, orderId, order, audit, {
    statuses: ['PENDING', 'PICKING', 'PACKED'],
    action: 'cancelled_order_shipments_discarded',
    orderKind: 'cancelled order',
    reason: null,
  })
}

/**
 * The shared delete-with-audit core of the two discard paths (a cancelled order's leftovers, a completed order's undispatched drafts).
 * Never touches a SHIPPED shipment. Idempotent: nothing matching writes nothing. The audit row is written through the same client BEFORE the
 * delete and carries each shipment's tracking number. The caller MUST already hold the order's row lock.
 */
export async function deleteNonDispatchedShipmentsInTx(
  tx: Prisma.TransactionClient,
  orderId: string,
  order: { orderNumber: string | null; externalOrderNumber: string | null },
  audit: { userId?: string | null },
  opts: { statuses: Array<'PENDING' | 'PICKING' | 'PACKED'>; action: string; orderKind: string; reason: string | null; markWmsDirty?: boolean },
): Promise<{ discarded: DiscardedCancelledShipment[] }> {
  const doomed = await tx.shipment.findMany({
    where: { orderId, status: { in: opts.statuses } },
    select: {
      id: true,
      status: true,
      warehouseId: true,
      trackingNumber: true,
      shippingService: true,
      lines: { select: { id: true } },
    },
  })
  if (doomed.length === 0) return { discarded: [] }

  const discarded: DiscardedCancelledShipment[] = doomed.map((shipment) => ({
    id: shipment.id,
    status: String(shipment.status),
    warehouseId: shipment.warehouseId,
    trackingNumber: shipment.trackingNumber ?? null,
    shippingService: shipment.shippingService ?? null,
    lineCount: shipment.lines.length,
  }))
  const orderRef = order.orderNumber ?? order.externalOrderNumber ?? orderId.slice(0, 8)
  const carryingLabels = discarded.filter((row) => row.trackingNumber).length

  await tx.activityLog.create({
    data: {
      userId: audit.userId ?? null,
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: opts.action,
      tag: 'sales',
      level: 'WARNING',
      description: `Discarded ${discarded.length} non-dispatched shipment(s) left on ${opts.orderKind} ${orderRef}`
        + (opts.reason ? ` (reason: ${opts.reason})` : '')
        + (carryingLabels > 0
          ? ` — ${carryingLabels} carried a tracking number that IMS no longer references, cancel the label(s) with the carrier if unused`
          : ''),
      metadata: {
        // Only when one was given: the cancelled-order discard never carried this key.
        ...(opts.reason ? { reason: opts.reason } : {}),
        discardedShipmentCount: discarded.length,
        discardedShipments: discarded,
        discardedTrackingNumbers: discarded
          .map((row) => row.trackingNumber)
          .filter((value): value is string => !!value),
      },
    },
  })
  await tx.shipment.deleteMany({ where: { id: { in: discarded.map((row) => row.id) } } })
  if (opts.markWmsDirty !== false) await markWmsScopeDirtyInTx(tx, orderId)
  return { discarded }
}

export type ReopenShipmentForRepackResult =
  | {
      success: false
      error: string
      /**
       * o3d-2k5r r3: WHICH refusal, for the one caller that can act on the distinction.
       *
       * `ALREADY_PENDING` is not really a refusal of the recovery — it is "the reverting half is
       * already done". The action treats it as a RESUME point (re-net the order and resolve the
       * refund backstop against the existing draft) rather than a dead end, which is what makes
       * the recovery re-runnable after an allocation refusal left it half-open. It carries the
       * order identifiers because the caller needs them and cannot get them from an error string.
       */
      code?: 'ALREADY_PENDING' | 'UNREOPENABLE_SIBLING'
      orderId?: string
      orderRef?: string
    }
  | {
      success: true
      orderId: string
      orderRef: string
      previousStatus: string
      trackingNumber: string | null
      shippingService: string | null
      lineCount: number
      /**
       * Set when the order already has a dispatched shipment: the cancelled units' reservation was released in this same
       * transaction, so the caller must NOT re-allocate (it would be refused). "Create Shipments" rebuilds what is still owed.
       */
      released?: { syncProductIds: string[]; retiredTrackingNumbers: string[] }
    }

/**
 * o3d-2k5 — THE WAY BACK FROM A COMMITTED SHIPMENT THAT MAY NO LONGER SHIP.
 *
 * `validateActiveShipmentTotalsWithinOrder` refuses to dispatch a PACKED shipment that would ship
 * more than remains after a refund (o3d-339). That refusal is the money fix and is not weakened
 * here. What it did not have was an exit: `confirmSalesOrderShipments` only ever REPLACES PENDING
 * shipments, `SHIPMENT_TRANSITIONS` is forward-only, and the only deletes of a non-PENDING shipment
 * demand a CANCELLED order (`discardCancelledOrderShipmentsInTx`) or take the whole order down
 * (`cancelSalesOrderFulfillmentState`). So the refusal named "unpack or cancel this shipment" and
 * neither control existed. This is that control.
 *
 * WHY REVERT RATHER THAN DELETE. `confirmSalesOrderShipments` already knows how to replace a
 * PENDING draft, and `reconcilePendingShipments` already knows how to retire one the allocation
 * rows no longer back, reporting the tracking number it was carrying. Reverting therefore reuses
 * the entire rebuild path with no new write protocol, and PRESERVES `trackingNumber` /
 * `shippingService` — a purchased label with a real carrier record behind it — which a delete
 * destroys. The hard sub-question, what happens to a JOURNALLED shipment, does not arise: the
 * daily Group B batch stages `status: 'SHIPPED'` (lib/connectors/xero/daily-sync.ts), so a PICKING
 * or PACKED shipment can never carry a journal date, and nothing in scope has been posted.
 *
 * WHY NOTHING IS RE-RESERVED HERE. `reservedQty` is decremented EXCLUSIVELY on the transition to
 * SHIPPED, and the OrderAllocation row is RETAINED through pick and pack — so a PACKED shipment has
 * released nothing and there is nothing to put back. What the revert moves is the DEMAND NETTING:
 * `allocateSalesOrder` nets non-PENDING shipments out of demand and re-adds them to the persisted
 * row, so the reverted quantity simply moves from the committed half of that claim to the
 * outstanding half and the row total is unchanged by construction. Any version of this that touched
 * `reservedQty` would double-count. That is also why the reallocation is the CALLER's step
 * (app/actions/allocation.ts) rather than this function's: `allocateSalesOrder` takes the same
 * order lock, so it cannot run inside this transaction.
 *
 * WHY NOT A REVERSE EDGE IN `SHIPMENT_TRANSITIONS`. A PACKED -> PENDING edge in that map is
 * reachable from `updateShipmentStatus`, which would let a caller revert a shipment WITHOUT the
 * reallocation and outbox resolution that make the revert mean anything — leaving the order with a
 * draft nothing has re-netted and a refund backstop row still deferred. The map stays forward-only
 * and this is the only door, so the three steps cannot be performed one-third of the way. It also
 * leaves `state-machines.test.ts`'s key-set assertion and the generated workflow docs describing a
 * lifecycle that is still, for every generic caller, forward-only.
 *
 * PHYSICAL, NOT ONLY DATA. A PACKED shipment has been picked and packed in the warehouse. This
 * reverts the RECORD; the units still have to come out of the box. The activity-log row below is
 * deliberately WARNING level and says so, because it is the only durable trace that a human owes
 * the warehouse an action.
 */
export async function reopenShipmentForRepack(
  client: ShipmentServiceClient,
  shipmentId: string,
  audit: { userId?: string | null } = {},
): Promise<ReopenShipmentForRepackResult> {
  // The order id is needed to take the lock, and it can only come from an unlocked read. Everything
  // decided on is re-read INSIDE the lock below; this read decides nothing.
  const located = await client.shipment.findUnique({
    where: { id: shipmentId },
    select: { orderId: true },
  })
  if (!located) return { success: false, error: 'Shipment not found' }

  return runInTransaction(client, async (tx) => {
    await lockSalesOrder(tx, located.orderId)
    const shipment = await tx.shipment.findUnique({
      where: { id: shipmentId },
      select: {
        id: true,
        orderId: true,
        status: true,
        trackingNumber: true,
        shippingService: true,
        lines: { select: { id: true } },
        order: { select: { status: true, orderNumber: true, externalOrderNumber: true } },
      },
    })
    if (!shipment) return { success: false as const, error: 'Shipment not found' }
    // The shipment moved to a different order between the two reads — the lock we hold is the wrong
    // one, so decide nothing.
    if (shipment.orderId !== located.orderId) {
      return { success: false as const, error: 'This shipment moved to another order. Reload and retry.' }
    }
    // SHIPPED is terminal, and deliberately so: the goods have gone, stock movements and COGS have
    // been written against them, and a dispatch is reversed by a refund or a return — which relieve
    // cost basis through the very rows a rollback would delete.
    if (shipment.status === 'SHIPPED') {
      return {
        success: false as const,
        error: 'This shipment has already been dispatched, so it cannot be reopened. '
          + 'Reverse a dispatch with a refund or a return, which relieve the cost of the goods that actually left.',
      }
    }
    if (shipment.status === UNCOMMITTED_SHIPMENT_STATUS) {
      return {
        success: false as const,
        code: 'ALREADY_PENDING' as const,
        orderId: shipment.orderId,
        orderRef: shipment.order.orderNumber ?? shipment.order.externalOrderNumber ?? shipment.orderId.slice(0, 8),
        error: 'This shipment is already a pending draft — nothing has been committed to it. '
          + 'Use "Create Shipments" in the Stock Allocation panel to rebuild it against what remains on the order.',
      }
    }
    // A cancelled order has its own repair, which DELETES rather than reopens: reopening would leave
    // a draft on an order that will never be invoiced, and confirmSalesOrderShipments refuses to
    // build shipments for a cancelled order anyway — so the rebuild step would dead-end.
    if (SHIPMENT_TRANSITION_REFUSING_ORDER_STATUSES.has(String(shipment.order.status))) {
      return { success: false as const, error: terminalOrderTransitionError(String(shipment.order.status)) }
    }

    const orderRef = shipment.order.orderNumber ?? shipment.order.externalOrderNumber ?? shipment.orderId.slice(0, 8)

    // o3d-2k5r r6 / o3d-flxt — THE RECHECK UNDER THE LOCK, BEFORE THE REVERT.
    //
    // The order's OTHER shipments decide whether reverting this one can lead anywhere. The caller's
    // re-allocation is refused while ANY of them is non-PENDING; that refusal deliberately KEEPS
    // this revert, and it may, because two PICKING/PACKED shipments refuse each other and only a
    // partial commit breaks that deadlock — the operator reopens the other one and THAT call nets
    // the order.
    //
    // A DISPATCHED sibling is not a deadlock. It can never be reopened, so the refusal will stand
    // forever; reverting here would turn a shipment that can still go out into a draft no control
    // can finish, on an order whose stale reservation then has to be reconciled by hand. Refusing
    // is the only outcome that leaves the order somewhere it can still be worked from.
    //
    // Read INSIDE the lock, after the read that decided this shipment's own status, because the
    // affordance that hides the button reads outside it — a sibling can be dispatched between the
    // page render and the click, and that race is exactly how an order reaches the dead end without
    // anyone pressing a button they should not have.
    const siblings = await tx.shipment.findMany({
      where: { orderId: shipment.orderId, id: { not: shipmentId } },
      select: { id: true, status: true },
    })
    const unreopenable = siblings.filter((sibling) => shipmentIsUnreopenableCommitment(String(sibling.status)))
    // A parcel that holds cancelled units can neither be dispatched nor re-allocated beside a dispatched one. It goes back to a
    // draft and the cancelled units are released here, in place of the re-allocation.
    const releaseInstead = unreopenable.length > 0 && (await findShipmentsHoldingMoreThanRemains(tx, shipment.orderId)).has(shipmentId)
    if (unreopenable.length > 0 && !releaseInstead) {
      return {
        success: false as const,
        code: 'UNREOPENABLE_SIBLING' as const,
        orderId: shipment.orderId,
        orderRef,
        error: `Order ${orderRef} has ${unreopenable.length} dispatched shipment(s), which cannot be reopened. `
          + 'This one holds nothing that a refund removed, so it can be dispatched as it is. Nothing was changed.',
      }
    }

    // The release below re-files the posted allocation records. A refund that has not finished its accounting still has to read
    // them, so it must finish first.
    if (releaseInstead && await tx.salesOrderRefund.count({ where: { orderId: shipment.orderId, deletedAt: null, accountingRetryRequired: true } }) > 0) {
      return {
        success: false as const,
        error: `A refund on order ${orderRef} still has accounting to finish. Use "Retry Accounting" on the order (this needs the permission to refund), then reopen this parcel. Nothing was changed.`,
      }
    }

    const previousStatus = String(shipment.status)
    await markWmsScopeDirtyInTx(tx, shipment.orderId)
    await tx.shipment.update({
      where: { id: shipmentId },
      // Status ONLY. trackingNumber and shippingService are deliberately untouched — see the note
      // above on why a revert beats a delete — and shippedAt is null on any non-SHIPPED shipment,
      // so there is nothing to clear.
      data: { status: UNCOMMITTED_SHIPMENT_STATUS },
    })
    await tx.activityLog.create({
      data: {
        userId: audit.userId ?? null,
        entityType: 'SALES_ORDER',
        entityId: shipment.orderId,
        action: 'shipment_reopened_for_repack',
        tag: 'sales',
        level: 'WARNING',
        description: `Reopened a ${previousStatus} shipment on order ${orderRef} so it can be rebuilt to what remains`
          + ` — the goods for this shipment are physically picked/packed and must be unpacked in the warehouse`
          + (shipment.trackingNumber
            ? `. It carries tracking number ${shipment.trackingNumber}, which is kept on the draft; cancel the label with the carrier if the rebuild does not use it`
            : ''),
        metadata: {
          shipmentId,
          orderRef,
          previousStatus,
          trackingNumber: shipment.trackingNumber ?? null,
          shippingService: shipment.shippingService ?? null,
          lineCount: shipment.lines.length,
        },
      },
    })
    let released: { syncProductIds: string[]; retiredTrackingNumbers: string[] } | undefined
    if (releaseInstead) {
      const trimmed = await trimUnshippedAllocationsForRefundTx(tx, {
        orderId: shipment.orderId,
        noDemand: false,
        userId: audit.userId ?? null,
        cause: 'reopening a parcel that holds refunded units',
        refileRecords: true,
      })
      released = {
        syncProductIds: trimmed.syncProductIds,
        retiredTrackingNumbers: trimmed.retiredPendingShipments.flatMap((row) => (row.trackingNumber ? [row.trackingNumber] : [])),
      }
    }
    return {
      success: true as const,
      ...(released ? { released } : {}),
      orderId: shipment.orderId,
      orderRef,
      previousStatus,
      trackingNumber: shipment.trackingNumber ?? null,
      shippingService: shipment.shippingService ?? null,
      lineCount: shipment.lines.length,
    }
  })
}

/**
 * THE DISPATCH FENCE FOR AN OUTSTANDING REPACK RECOVERY (o3d-2k5r r7, Codex).
 *
 * `dispatchForeclosesRepackRecovery` carries the reasoning; this is the read that feeds it, and
 * WHERE it is read is the whole point. The affordance layer answers the same question for the page,
 * outside any lock, from data that is already stale by the time the operator clicks — and a WMS
 * despatch feed never renders a page at all. Called from inside the dispatch transaction, after
 * `lockSalesOrder`, this read is the authoritative one: a repack recovery committing between it and
 * the dispatch is impossible, because the recovery takes the same lock.
 *
 * Both facts are re-read here rather than passed in. The caller's `lockedShipment` is one shipment;
 * the question is about the ORDER, and the sibling that matters is the one nobody looked at.
 *
 * AND IT IS A DIFFERENT READ FROM THE ONE THAT RENDERS THE BUTTON (o3d-2k5r r8, Codex).
 *
 * r7 reused the affordance's read (now `countResumableRefundReservationReleases`) on the reasonable
 * principle that two surfaces answering one question differently is the defect this whole branch
 * exists to fix. But these two are not one question. That read excludes PROCESSING — correctly, for
 * a control: while the drain owns the row the operator has nothing to press. A fence needs the
 * opposite, because a worker OWNING the row is exactly when a dispatch must not proceed:
 * `claimIntegrationOutboxWork` writes PROCESSING before the drain calls allocation and WITHOUT
 * taking this order lock, so a dispatch landing in that window would have counted zero, committed
 * SHIPPED, and left the worker to discover the wall a moment later with the row already claimed.
 * The order lock cannot serialize a claim that never took it — so the fence counts the claim.
 *
 * `countUnfinishedRefundReservationReleases` therefore counts every non-SUCCEEDED release state.
 * What it deliberately does NOT count is SUCCEEDED: the release has happened, the order owes
 * nothing, and that is every ordinary dispatch in the system.
 *
 * AND IT ASKS THAT NEGATIVELY (o3d-2k5r r9, Codex). "Every non-SUCCEEDED state" as a derived
 * allowlist is only as complete as the enum THIS binary compiled against, while `status` is an
 * unconstrained string written at run time — a rolling deploy or a rollback puts a status here that
 * this process has never heard of, and an `IN (...)` fence would count it zero and open. The query
 * excludes the one value that means finished instead of listing the ones that mean unfinished, so a
 * state this binary cannot name fences by construction rather than by keeping a list up to date.
 */
export async function validateDispatchPreservesRepackRecovery(
  client: ShipmentServiceClient,
  orderId: string,
): Promise<string | null> {
  const outstanding = await countUnfinishedRefundReservationReleases(orderId, {
    client: client as unknown as OutstandingReleaseReadClient,
  })
  const shipments = await client.shipment.findMany({
    where: { orderId },
    select: { status: true },
  })
  const { orderHasUnreopenableCommitment } = summariseRepackBlockers(
    shipments.map((shipment) => String(shipment.status)),
  )
  if (!dispatchForeclosesRepackRecovery({
    recoveryOutstanding: outstanding > 0,
    orderHasUnreopenableCommitment,
  })) return null

  const unknownStatuses = await listUnknownReleaseStatuses(orderId, {
    client: client as unknown as OutstandingReleaseReadClient,
  })

  return 'This order still owes a repack recovery, so its shipments cannot be dispatched yet. '
    + 'A refund on this order reduced what it is owed, and releasing the refunded units\u2019 stock '
    + 'reservation was deferred because the order already had a shipment \u2014 the release re-runs '
    + 'allocation, and allocation is refused while any shipment on the order is not a draft. '
    + 'Dispatching now would make that permanent: a dispatched shipment can never be reopened, so '
    + 'the re-allocation would be refused for ever and the reservation would have to be reconciled '
    + 'by hand. Reopen the order\u2019s committed shipments for repack, run \u201CFinish repack '
    + 'recovery\u201D on the order, then rebuild with \u201CCreate Shipments\u201D and dispatch that.'
    + describeUnknownReleaseStatuses(unknownStatuses)
}

export async function transitionShipmentStatus(
  client: ShipmentServiceClient,
  input: {
    shipmentId: string
    targetStatus: string
    extra?: { trackingNumber?: string; shippingService?: string }
    /** Run under the order lock inside the SHIPPED transaction: a non-null answer refuses the transition with that reason. */
    fence?: (tx: ShipmentServiceClient) => Promise<string | null>
    /**
     * SHP-H1: promote the ORDER inside the dispatch transaction, so the stock decrement, FIFO/COGS and the
     * order flip (with its outbox row) commit together or roll back together. Without it the caller is
     * left to run `reconcileOrderAfterShipment` afterwards, in a separate transaction that can fail alone.
     */
    completion?: OrderPromotionOptions
    /**
     * A WAREHOUSE-reported dispatch (the goods have already physically left): when, UNDER THE ORDER LOCK, the order is
     * found DRAFT / ON_HOLD / PENDING_PAYMENT, record the dispatch but leave the order exactly as it is (no promotion,
     * and `despatchedWhileNotReady` is returned for the caller's review event). Any other status promotes normally via
     * `completion`. Never set by an in-app dispatch, which refuses those statuses.
     */
    allowRecordWhenNotReady?: boolean
    /** An OPERATOR'S pick / pack / dispatch (the shipment buttons): an imported shop order with no payment recorded is refused, under the order lock. System callers (the warehouse and storefront completion paths) leave it off. */
    refuseAwaitingPayment?: boolean
    /**
     * A WAREHOUSE-reported dispatch: when the goods left, as the warehouse said. The dispatch is booked at this instant (bounded: see
     * resolveDespatchInstant) instead of the moment this runs, on the shipment, the stock movement, its COGS entries and the order flip alike.
     * Absent: booked now, as for every in-app dispatch.
     */
    despatchedAt?: Date | null
  },
): Promise<ShipmentTransitionResult> {
  const { shipmentId, targetStatus, extra } = input
  const shipment = await loadShipmentTransitionContext(client, shipmentId)
  if (!shipment) return { success: false, error: 'Shipment not found' }

  const stockSyncProductIds = [...new Set(shipment.lines.map((line) => line.productId))]
  if (shipment.status === targetStatus) {
    return {
      success: true,
      transitioned: false,
      dispatched: false,
      shipment,
      targetStatus,
      previousStatus: shipment.status,
      stockSyncProductIds,
    }
  }

  const transition = validateShipmentStatusTransition(shipment.status, targetStatus)
  if (!transition.success) {
    return { success: false, error: transition.error }
  }

  const data: Record<string, unknown> = { status: targetStatus }
  if (extra?.trackingNumber) data.trackingNumber = extra.trackingNumber
  if (extra?.shippingService) data.shippingService = extra.shippingService

  if (targetStatus === 'SHIPPED') {
    // Only a warehouse-reported despatch time changes how the dispatch is dated. Without one (every in-app dispatch, and a warehouse despatch
    // while the dating switch is off) the dates are taken exactly as they always were: shippedAt before the transaction, the movement and COGS
    // createdAt from the column default, the order flip's own clock.
    const datedByDespatch = Boolean(input.despatchedAt)
    if (!datedByDespatch) data.shippedAt = new Date()

    const dispatchResult = await runInTransaction(client, async (tx) => {
      await lockSalesOrder(tx, shipment.orderId)
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM "shipments" WHERE id = ${shipmentId} FOR UPDATE`,
      )
      if (input.fence) {
        const refused = await input.fence(tx)
        if (refused !== null) return { success: false as const, error: refused }
      }

      // o3d-e1yb [wdraw]: the LAST line of defence for an approved EU
      // withdrawal, and the only one that is atomic with the irreversible act.
      //
      // Guards further up (the status transition, the WooCommerce completion
      // flow) are all check-then-act across separate transactions: an approval
      // committing after their read and before this dispatch would still
      // consume stock, and the approval retry would then see dispatch evidence
      // and permanently convert the withdrawal into a return. Checking HERE,
      // under the order lock the approval also takes, is what makes them
      // mutually exclusive. It covers the manual shipment paths too.
      const withdrawn = await tx.salesOrder.findUnique({
        where: { id: shipment.orderId },
        select: { withdrawalApprovedAt: true, withdrawalHoldAt: true, status: true },
      })
      if (withdrawn?.withdrawalApprovedAt) {
        throw new Error(
          'This order\u2019s EU withdrawal request was approved; its shipments cannot be dispatched.',
        )
      }
      // o3d-rbyg round 2, Codex finding 5: THE SIXTH FULFILMENT PATH \u2014 a SUBMITTED withdrawal.
      //
      // Only the APPROVED marker was checked here, so every manual dispatch (the shipment screen,
      // the label-purchase flow, any repair that walks a shipment to SHIPPED) went straight through
      // a hold that is still being decided. The WMS paths never hit it because a hold pulls the
      // order back out of the warehouse \u2014 but the manual paths do not go through the warehouse at
      // all, and this transaction is the only place that sees them.
      //
      // A submitted withdrawal means the customer has asked for the goods NOT to go, and the whole
      // point of the hold is that they stay put until a person decides. That is exactly the same
      // reason the approval is refused above; the difference is only that this one is reversible \u2014
      // so it is REFUSED rather than thrown, and the refusal names the remedy: an operator releases
      // the hold on the order (Sales -> the order -> Release withdrawal hold) and dispatches again.
      // Read under the order lock, like the approval, so a hold committing between the caller's
      // read and this dispatch is still honoured rather than raced past.
      if (withdrawn?.withdrawalHoldAt) {
        return {
          success: false as const,
          error: 'This order is under an EU right-of-withdrawal hold, so its shipments cannot be dispatched. '
            + 'Release the withdrawal hold on the order once the request has been decided, then dispatch again.',
        }
      }
      // o3d-4kfh r6 (Codex finding 4): NOT ON A CANCELLED ORDER. Read under the same order lock the
      // cancel takes, so a cancel committing between the caller's read and this dispatch is honoured.
      // Returned rather than thrown so a WMS-driven dispatch gets a clean, actionable failure that
      // names the repair path instead of an exception.
      if (withdrawn && SHIPMENT_TRANSITION_REFUSING_ORDER_STATUSES.has(String(withdrawn.status))) {
        return {
          success: false as const,
          error: terminalOrderTransitionError(String(withdrawn.status)),
        }
      }

      // An IN-APP dispatch of an order that is not ready to ship is refused here, under the order lock and before
      // any stock, FIFO or COGS work: it would otherwise silently finalise a draft, clear a hold or bypass payment.
      const lockedNotReady = !!withdrawn && ORDER_STATUSES_NOT_READY_TO_DISPATCH.has(String(withdrawn.status))
      if (withdrawn && lockedNotReady && !input.allowRecordWhenNotReady) {
        return {
          success: false as const,
          error: orderNotReadyToDispatchMessage(String(withdrawn.status)),
        }
      }

      // An operator's dispatch of an imported shop order that has not been paid is refused as well (a warehouse-reported dispatch is the goods' physical state and is recorded).
      if (input.refuseAwaitingPayment && !input.allowRecordWhenNotReady) {
        const awaitingPayment = await awaitingShopPaymentRefusal(tx, shipment.orderId)
        if (awaitingPayment) return { success: false as const, error: awaitingPayment }
      }

      const lockedShipment = await loadShipmentTransitionContext(tx, shipmentId)
      if (!lockedShipment) throw new Error('Shipment not found')
      if (lockedShipment.status !== shipment.status) {
        return {
          success: false as const,
          error: `Shipment status changed from ${shipment.status} to ${lockedShipment.status}. Reload and retry.`,
        }
      }
      if (!hasSameShipmentLines(shipment.lines, lockedShipment.lines)) {
        return {
          success: false as const,
          error: 'Shipment lines changed. Reload and retry.',
        }
      }

      const lockedTransition = validateShipmentStatusTransition(lockedShipment.status, targetStatus)
      if (!lockedTransition.success) throw new Error(lockedTransition.error)

      if (lockedShipment.lines.length === 0) {
        return {
          success: false as const,
          error: 'Shipment has no lines to dispatch',
        }
      }
      const shipmentTotalError = await validateActiveShipmentTotalsWithinOrder(tx, lockedShipment.orderId)
      if (shipmentTotalError) {
        return {
          success: false as const,
          error: shipmentTotalError,
        }
      }

      // o3d-4kfh r4: THE GRAPH-AWARE COMMITTED-COVERAGE CHECK RUNS AT DISPATCH TOO.
      //
      // In r3 this check ran ONLY at the PENDING -> PICKING seam, which is not reachable from the
      // mutation that creates the corruption. A KIT requiring 2xA + 1xB, allocated and PICKING with
      // A=2/B=1, re-composed to 2xA + 2xB by the component editor, crosses no PENDING seam ever
      // again: PICKING -> PACKED skipped the check entirely, and the per-leaf cap in
      // `validateActiveShipmentTotalsWithinOrder` above accepts A=2/B=1 because neither leaf
      // EXCEEDS its (now larger) demand. An incomplete kit shipped, and because
      // `calculateDecimalCoverageByLine` credits whole kits, the census reported nothing.
      //
      // `findUncoveredCommittedShipment` is the only check that expands the fulfilment graph and
      // asks whether the committed components are a COMPLETE, PROPORTIONAL set. Running it here,
      // under the order lock and immediately before the irreversible act, is what makes the
      // proportional half reachable from every route into dispatch — including a WMS-driven one.
      // Scoped to this shipment's own sales lines so an unrelated pre-existing problem elsewhere on
      // the order cannot wedge a correct dispatch.
      const dispatchCoverageError = await validateCommittedShipmentCoverage(
        tx,
        lockedShipment.orderId,
        [...new Set(lockedShipment.lines.map((line) => line.lineId))],
      )
      if (dispatchCoverageError) {
        return {
          success: false as const,
          error: dispatchCoverageError,
        }
      }

      // o3d-2k5r r7 (Codex): THE LAST FENCE BEFORE THE WALL.
      //
      // r6 stopped the repack recovery from CREATING a dead end. It could not stop one being
      // created immediately after it: the narrowing that lets a refused re-allocation keep its
      // reopen is only checked at the moment that transaction commits, and the very next thing to
      // take this order lock can dispatch the packed sibling it was checking. Same order, same
      // unrecoverable state, one step later — and reachable with no reopen at all by packing two
      // shipments, refunding, and dispatching one.
      //
      // Refusing rather than throwing, for the same reason the cancelled-order and withdrawal-hold
      // checks above refuse: a WMS-driven dispatch gets a clean, actionable failure on the sync
      // exception path instead of an exception, and the message names the sequence that clears it.
      const repackRecoveryError = await validateDispatchPreservesRepackRecovery(tx, lockedShipment.orderId)
      if (repackRecoveryError) {
        return {
          success: false as const,
          error: repackRecoveryError,
        }
      }

      const lockedProductIds = [...new Set(lockedShipment.lines.map((line) => line.productId))]

      // The instant this dispatch is booked at, read under the order lock: ONE instant for the shipment, the stock movement, its COGS entries and
      // the order flip (see lib/domain/sales/despatch-instant.ts). With no warehouse-reported time it is simply now, as it always was.
      // The snapshot floor lock (shared) is TRIED first, before the stock-level row locks, and never waited for: this transaction already holds the ORDER lock and a
      // pool connection, and a snapshot can run for minutes, so waiting would block every in-app action on the order and then fail with a transaction timeout. A
      // refusal is retryable (nothing has been changed yet); the sweep sees it again on its next pass. Then the stock levels are locked, so the FIFO layers read for
      // the receipt floor are the ones the dispatch below consumes (the same order of locks as before: order, then stock levels).
      if (input.despatchedAt) {
        if (!(await tryLockInventorySnapshotFloorShared(tx))) {
          return {
            success: false as const,
            error: `${SNAPSHOT_RUNNING_MARK}this despatch is dated by the warehouse and is applied again on the next pass, once the snapshot has finished.`,
          }
        }
        await lockStockLevels(tx, lockedProductIds, [lockedShipment.warehouseId])
      }
      const despatchNow = new Date()
      const despatchInstant = resolveDespatchInstant({
        requested: input.despatchedAt ?? null,
        now: despatchNow,
        floors: input.despatchedAt
          ? await loadDespatchInstantFloors(tx, {
            orderId: lockedShipment.orderId,
            lineIds: [...new Set(lockedShipment.lines.map((line) => line.lineId))],
            layerNeeds: lockedShipment.lines.map((line) => ({ productId: line.productId, warehouseId: lockedShipment.warehouseId, qty: shipmentBoundaryNumber(line.qty) })),
            now: despatchNow,
          })
          : undefined,
      })
      if (datedByDespatch) data.shippedAt = despatchInstant.instant

      await markWmsScopeDirtyInTx(tx, lockedShipment.orderId)
      await tx.shipment.update({ where: { id: shipmentId }, data })
      const updatedShipment = await loadShipmentTransitionContext(tx, shipmentId)
      if (!updatedShipment) throw new Error('Shipment not found')

      await lockStockLevels(tx, lockedProductIds, [lockedShipment.warehouseId])
      let totalShipmentCogs = toDecimal(0)
      for (const line of lockedShipment.lines) {
        const qty = shipmentBoundaryNumber(line.qty)
        const qtyForDb = String(line.qty ?? 0)
        const idempotencyKey = saleDispatchMovementKey(line.id)
        let movement: { id: string } | null = null
        try {
          // o3d-slrn: the catch below falls through to tx.stockMovement.findUnique on the SAME
          // client, so the failing insert must be savepointed or that recovery hits a 25P02.
          movement = await withSavepoint(tx, () => tx.stockMovement.create({
            data: {
              type: 'SALE_DISPATCH',
              productId: line.productId,
              fromWarehouseId: lockedShipment.warehouseId,
              qty,
              note: `Dispatched for order — shipment from ${lockedShipment.warehouse.code}`,
              referenceType: 'SalesOrder',
              referenceId: lockedShipment.orderId,
              shipmentLineId: line.id,
              idempotencyKey,
              // Booked at the despatch instant, so every ledger, as-of valuation and snapshot replay windows it with the shipment.
              ...(datedByDespatch ? { createdAt: despatchInstant.instant } : {}),
            },
            select: { id: true },
          }))
        } catch (error) {
          if (!isStockMovementIdempotencyConflict(error)) throw error
        }
        if (!movement) {
          movement = await tx.stockMovement.findUnique({
            where: { idempotencyKey },
            select: { id: true },
          })
          if (!movement) throw new Error('Dispatched stock movement was not persisted')
          continue
        }

        const updatedStock = await tx.stockLevel.updateMany({
          where: {
            productId: line.productId,
            warehouseId: lockedShipment.warehouseId,
            quantity: { gte: qtyForDb },
            reservedQty: { gte: qtyForDb },
          },
          data: {
            quantity: { decrement: qtyForDb },
            reservedQty: { decrement: qtyForDb },
          },
        })
        if (updatedStock.count !== 1) {
          throw new Error(`Insufficient physical or reserved stock to dispatch ${line.product.sku}`)
        }

        const { consumed, totalCost } = await consumeFifoLayersStrict(
          tx, line.productId, lockedShipment.warehouseId, qty,
        )
        totalShipmentCogs = addMoney(totalShipmentCogs, totalCost)
        await tx.stockMovement.update({
          where: { id: movement.id },
          data: buildStockMovementValueFieldsFromConsumed(consumed, qty),
        })
        if (consumed.length > 0) {
          await tx.cogsEntry.createMany({
            data: consumed.map((entry) => ({ ...cogsEntryDataFromConsumed(movement.id, entry), ...(datedByDespatch ? { createdAt: despatchInstant.instant } : {}) })),
          })
          // Decorate the dispatch snapshot with its order allocation (one per
          // line+warehouse+product) so the Group B daily batch can relieve the
          // Allocated-Inventory contra for the shipped units (cogs-audit scjz.18).
          // The contra is relieved by QTY against the allocation's pinned layers
          // (scjz.21), so this works even though dispatch consumed FIFO-oldest
          // layers that may differ from the allocation's pinned ones.
          const allocation = await tx.orderAllocation.findUnique({
            where: {
              lineId_warehouseId_productId: {
                lineId: line.lineId,
                warehouseId: lockedShipment.warehouseId,
                productId: line.productId,
              },
            },
            select: { id: true },
          })
          const allocationId = allocation?.id
          await tx.shipmentLine.update({
            where: { id: line.id },
            data: {
              costLayerSnapshot: serializeCostLayerSnapshot(consumed.map((entry) => ({
                costLayerId: entry.costLayerId,
                qty: entry.qty,
                unitCostBase: entry.unitCostBase,
                shipmentLineId: line.id,
                ...(allocationId ? { orderAllocationId: allocationId, source: 'shipment' as const } : {}),
              }))),
            },
          })
        }
      }

      if (totalShipmentCogs.gt(0)) {
        await tx.shipment.update({
          where: { id: shipmentId },
          data: { cogsBatchAmount: roundQuantity(totalShipmentCogs, 2).toNumber() },
        })
      }

      await refreshSalesOrderLineCogs(
        tx,
        lockedShipment.lines.map((line) => line.lineId),
      )

      // SHP-H1: the order promotion is part of THIS transaction. Everything that can refuse it (an unfixable
      // status) throws, which rolls the stock movement, FIFO and COGS back with it, so a committed
      // dispatch always leaves a valid order. Run after the COGS refresh so the shortfall read sees the
      // shipment as SHIPPED. Invoice trigger setting is read on the same client.
      // Units a return case wanted stopped may be on this parcel. Where that frees the order from the case's hold, the
      // promotion below runs as it would have: it looks at the status again itself.
      const freedFromCaseHold = await applyDispatchToReturnCases(tx as never, lockedShipment.orderId)

      let reconciliation: ShipmentReconciliationResult | undefined
      if (input.completion && (!lockedNotReady || freedFromCaseHold)) {
        const outcome = await promoteOrderIfFulfilledInTx(
          tx, lockedShipment.orderId, extra, datedByDespatch ? { ...input.completion, shippedAt: despatchInstant.instant } : input.completion,
        )
        reconciliation = await reconciliationResultFor(tx, lockedShipment.orderId, outcome)
      }

      return {
        success: true as const,
        shipment: updatedShipment,
        stockSyncProductIds: lockedProductIds,
        reconciliation,
        despatchedWhileNotReady: lockedNotReady && !freedFromCaseHold && withdrawn ? String(withdrawn.status) : undefined,
        ...(datedByDespatch ? { despatchInstant } : {}),
      }
    })

    if (!dispatchResult.success) {
      return dispatchResult
    }

    return {
      success: true,
      transitioned: true,
      dispatched: true,
      shipment: dispatchResult.shipment,
      targetStatus,
      previousStatus: shipment.status,
      stockSyncProductIds: dispatchResult.stockSyncProductIds,
      ...(dispatchResult.reconciliation ? { reconciliation: dispatchResult.reconciliation } : {}),
      ...(dispatchResult.despatchedWhileNotReady ? { despatchedWhileNotReady: dispatchResult.despatchedWhileNotReady } : {}),
      ...(dispatchResult.despatchInstant ? { despatchInstant: dispatchResult.despatchInstant } : {}),
    }
  }

  const transitioned = await runInTransaction(client, async (tx) => {
    // o3d-4kfh r3: THE ORDER LOCK, taken before the shipment row lock so this path acquires locks
    // in the SAME order as the dispatch branch above.
    //
    // PENDING -> PICKING is a COMMITMENT: from that moment the shipment counts against
    // `OrderAllocation.qty` in every consumer (the residual, confirmSalesOrderShipments, the
    // accounting sub-ledger) and can no longer be rewritten or deleted by any path IMS has. It used
    // to lock nothing but the shipment row, so it could commit concurrently with the deallocation,
    // re-allocation or manual edit that removed the very rows meant to back it — and, because a
    // PENDING shipment is deliberately NOT a commitment, those paths were all entitled to ignore it
    // while it was still pending.
    await lockSalesOrder(tx, shipment.orderId)
    // o3d-4kfh r6 (Codex finding 4): a cancelled order's shipments do not advance either. Blocking
    // only the dispatch would leave PENDING -> PICKING -> PACKED free to run on a cancelled sale,
    // which is how a PICKING shipment ends up on a CANCELLED order in the first place — the state
    // the component-graph guard then blocks on with no non-harmful exit.
    const lockedOrder = await tx.salesOrder.findUnique({
      where: { id: shipment.orderId },
      select: { status: true },
    })
    if (lockedOrder && SHIPMENT_TRANSITION_REFUSING_ORDER_STATUSES.has(String(lockedOrder.status))) {
      throw new Error(terminalOrderTransitionError(String(lockedOrder.status)))
    }
    // o3d-hqvrp.76: an ON_HOLD order's shipments do not advance (the dispatch branch already refuses
    // it). A warehouse progress report (allowRecordWhenNotReady) is the goods' physical state, so it
    // is still recorded, as the warehouse dispatch is.
    if (lockedOrder?.status === 'ON_HOLD' && !input.allowRecordWhenNotReady) {
      throw new Error('This order is on hold, so its shipments cannot be advanced. Release the hold, then continue picking and packing.')
    }
    if (input.refuseAwaitingPayment && !input.allowRecordWhenNotReady) {
      const awaitingPayment = await awaitingShopPaymentRefusal(tx, shipment.orderId)
      if (awaitingPayment) throw new Error(awaitingPayment)
    }
    await tx.$queryRaw`SELECT id FROM shipments WHERE id = ${shipmentId} FOR UPDATE`
    const locked = await tx.shipment.findUnique({
      where: { id: shipmentId },
      select: { status: true, orderId: true },
    })
    if (!locked) throw new Error('Shipment not found')
    if (locked.status === targetStatus) return false
    const lockedTransition = validateShipmentStatusTransition(locked.status, targetStatus)
    if (!lockedTransition.success) throw new Error(lockedTransition.error)
    await markWmsScopeDirtyInTx(tx, locked.orderId)
    await tx.shipment.update({ where: { id: shipmentId }, data })

    // Verified AFTER the update on purpose: the check reads the non-PENDING set from the
    // database, so updating first is what makes THIS shipment part of the commitment being
    // validated. Scoped to the shipment's own sales lines so an unrelated pre-existing problem
    // elsewhere on the order cannot block the warehouse from starting a pick.
    //
    // o3d-4kfh r4: EVERY transition, not just the PENDING -> PICKING one. Gating on
    // `locked.status === PENDING` meant a shipment that was ALREADY committed could never be
    // re-checked, so a KIT re-composed by the component editor while a shipment sat in PICKING
    // sailed through PICKING -> PACKED and on to dispatch without the proportionality half ever
    // running. The check is idempotent and reads only committed rows, so re-running it on a
    // healthy order is free.
    const lockedLines = await tx.shipmentLine.findMany({
      where: { shipmentId },
      select: { lineId: true },
    })
    const coverageError = await validateCommittedShipmentCoverage(
      tx,
      locked.orderId,
      [...new Set(lockedLines.map((line) => line.lineId))],
    )
    // THROWN, not returned: a `return { success: false }` out of a transaction callback commits
    // whatever it has already written, and this one has already flipped the status.
    if (coverageError) throw new Error(coverageError)
    return true
  })

  return {
    success: true,
    transitioned,
    dispatched: false,
    shipment,
    targetStatus,
    previousStatus: shipment.status,
    stockSyncProductIds,
  }
}

type OrderPromotionOutcome = {
  shortfall: OrderShipmentShortfallLine[] | null
  fenceRefused: string | null
  orderReachedShipped: boolean
  storefrontCompletionKey: string | null
  /** Set when the order was promoted past a status with no direct ->SHIPPED edge (ON_HOLD, PROCESSING, DRAFT, PENDING_PAYMENT). */
  promotedFromStatus: string | null
  /** True when the order's shipments are not all SHIPPED (checked under the lock): nothing was decided. */
  notAllShipped: boolean
  /** Set (the order's number) when a shop order with an approved EU withdrawal was flipped: nothing was asked of the shop. */
  shopStatusToCheck: string | null
}

type OrderPromotionOptions = {
  completionAuthority?: OrderCompletionAuthority
  storefrontCompletion?: boolean
  fence?: (tx: ShipmentServiceClient) => Promise<string | null>
  /** The instant the order is flipped to SHIPPED at (the dispatch's own instant); absent: now. */
  shippedAt?: Date
}

/**
 * The locked body of the order promotion, runnable on ANY transaction client: `reconcileOrderAfterShipment`
 * runs it in its own transaction (retries, the external path), and `transitionShipmentStatus` runs it
 * inside the dispatch transaction itself, so the stock decrement and the order flip commit together or
 * not at all (SHP-H1).
 */
export async function promoteOrderIfFulfilledInTx(
  tx: ShipmentServiceClient,
  orderId: string,
  extra: { trackingNumber?: string } | undefined,
  options: OrderPromotionOptions | undefined,
): Promise<OrderPromotionOutcome> {
  const completionAuthority: OrderCompletionAuthority = options?.completionAuthority ?? 'IMS'
  let orderReachedShipped = false
  let storefrontCompletionKey: string | null = null
  let fenceRefused: string | null = null
  let promotedFromStatus: string | null = null
  let notAllShipped = false
  let shopStatusToCheck: string | null = null
  const shortfall = await (async (): Promise<OrderShipmentShortfallLine[] | null> => {
    await lockSalesOrder(tx, orderId)
    const currentOrder = await tx.salesOrder.findUnique({
      where: { id: orderId },
      select: { status: true, withdrawalHoldAt: true, withdrawalApprovedAt: true, orderNumber: true, externalOrderNumber: true, shoppingLinks: { select: { id: true }, take: 1 } },
    })
    if (!currentOrder) return null
    if (['SHIPPED', 'COMPLETED', 'DELIVERED', 'CANCELLED'].includes(currentOrder.status)) return null
    // A draft, a held order or one awaiting payment is never promoted by a dispatch: that would finalise it,
    // clear the hold or stand in for the payment. (A warehouse-reported dispatch on such an order is recorded
    // without promotion; an in-app dispatch is refused before it gets here.)
    if (ORDER_STATUSES_NOT_READY_TO_DISPATCH.has(currentOrder.status)) return null

    // Re-derived UNDER the order lock: a caller's earlier unlocked read can be stale, and when this
    // runs inside the dispatch transaction the shipment just marked SHIPPED is only visible here.
    const lockedShipments = await tx.shipment.findMany({
      where: { orderId },
      select: { id: true, status: true },
    })
    if (!lockedShipments.every((row) => row.status === 'SHIPPED')) {
      notAllShipped = true
      return null
    }
    const shippedShipments = await tx.shipment.findMany({
      where: { orderId },
      select: { trackingNumber: true },
    })
    const trackingNumbers = shippedShipments
      .map((row) => row.trackingNumber)
      .filter(Boolean)
      .join(', ')

    // o3d-0i5y: DO NOT let "all known shipments shipped" silently mean "order complete".
    //
    // Read under the order lock, alongside the status, so a shipment or refund committing between a
    // caller's earlier read and this promotion is honoured — the same reason the status is re-read here.
    //
    // The order is deliberately left in whatever pre-shipment status it already holds (ALLOCATED /
    // PICKING / PACKING) rather than moved to a new PARTIALLY_SHIPPED status or marked with a flag:
    //
    //  - those statuses already mean "in fulfilment, not out of the door", which is the truth, and they
    //    are what the fulfilment queues already select on;
    //  - a denormalised flag would be a second copy of a fact that is fully derivable from the shipment
    //    and refund rows, so it could go stale against them. `findOrderShipmentShortfall` is derived,
    //    so it cannot;
    //  - and the schema deliberately RETIRED composite lifecycle statuses (see the note on
    //    SalesOrderStatus where PARTIALLY_REFUNDED was replaced by the orthogonal refundStatus).
    //    Reintroducing one would reopen that, and it would have to be threaded through every status
    //    map, badge, filter, storefront mapping and state-machine table in the codebase.
    //
    // Nobody can close the order short, by status either: updateSalesOrderStatus refuses SHIPPED while
    // units are owed, because the accounting of the unshipped units would stay open. The operator ships the
    // rest, or refunds the units that will not be sent and then marks the order as shipped.
    //
    // NOTE the practical consequence, because it is the reason this is reported rather than merely
    // skipped: nothing re-allocates such an order on its own. `selectOrdersNeedingAllocation`'s callers
    // both pre-exclude orders that hold shipments (the sweep excludes ANY shipment, the backorder
    // allocator any committed one), precisely because rebuilding allocations under a live ShipmentLine
    // is unsafe. So a shipped-short order waits for a human, and the caller logs a WARNING saying so.
    //
    // ...but only where IMS is the one deciding. Under `EXTERNAL` authority the storefront/WMS has
    // already completed this order by its own reckoning, and these shipment rows are a projection of
    // that decision rather than the evidence for it, so re-deriving completion from them would
    // second-guess the owner and report a correctly-fulfilled order as short. See
    // `OrderCompletionAuthority`.
    const outstanding = completionAuthority === 'IMS'
      ? await findOrderShipmentShortfall(tx, orderId)
      : null
    if (outstanding) return outstanding

    // An EU withdrawal request that is not decided holds the order: a parcel recorded again, or a retried warehouse
    // despatch, does not ship it. (The dispatch of a parcel is refused before it gets here.) "Record despatch" releases
    // the hold first. An approved request keeps the hold marker and does not stop this.
    if (currentOrder.withdrawalHoldAt && !currentOrder.withdrawalApprovedAt) {
      fenceRefused = FINISH_WITHDRAWAL_REFUSAL
      return null
    }

    // The storefront verification this completion rests on is re-checked HERE, under the order lock, before the flip (the shipment
    // transaction checked it too, but this is a separate transaction and the link, binding or lines can change between the two).
    if (options?.fence) {
      const refused = await options.fence(tx)
      if (refused !== null) { fenceRefused = refused; return null }
    }

    // Every shipment has left, so the order IS shipped whatever it was parked as. The state table has no
    // direct ->SHIPPED edge from ON_HOLD / PROCESSING / DRAFT / PENDING_PAYMENT (the manual route goes via
    // ALLOCATED), and throwing here rolled back or — before this ran in the dispatch transaction —
    // stranded a dispatch that had already happened (SHP-H1). Walk the same legal edges instead.
    const promotion = resolveShippedPromotion(currentOrder.status as SalesOrderStatus)
    if (!promotion.success) throw new Error(promotion.error)
    if (promotion.viaAllocated) promotedFromStatus = currentOrder.status
    const shippedAt = options?.shippedAt ?? new Date()
    await tx.salesOrder.update({
      where: { id: orderId },
      data: {
        status: 'SHIPPED',
        shippedAt,
        trackingNumber: trackingNumbers || (extra?.trackingNumber ?? null),
      },
    })
    // o3d-zvec.15: the durable storefront-completion intent commits WITH the flip or not at all. It is one
    // INSERT into integration_outbox on this transaction's client, taken AFTER the order lock above — the
    // order row is the parent and is already held, and the outbox row is a leaf nothing else locks first
    // (see the lock-order note on the PR). No WooCommerce I/O here: the push happens after the commit.
    // Not after an approved withdrawal: the shop order then keeps the status the approval gave it.
    if (currentOrder.withdrawalApprovedAt) {
      if (currentOrder.shoppingLinks?.length) shopStatusToCheck = currentOrder.orderNumber ?? currentOrder.externalOrderNumber ?? orderId
    } else if (options?.storefrontCompletion) {
      const { scheduleShoppingOrderCompletion } = await import('@/lib/shopping')
      storefrontCompletionKey = await scheduleShoppingOrderCompletion(tx as never, { orderId, shippedAt })
    }
    orderReachedShipped = true
    return null
  })()
  return { shortfall, fenceRefused, orderReachedShipped, storefrontCompletionKey, promotedFromStatus, notAllShipped, shopStatusToCheck }
}

export async function reconcileOrderAfterShipment(
  client: ShipmentServiceClient,
  shipment: { orderId: string },
  extra?: { trackingNumber?: string },
  options?: {
    /**
     * Who owns the "is this order fulfilled?" decision — see `OrderCompletionAuthority`.
     * Defaults to `IMS`, which is the path every in-app dispatch takes; only
     * `applyExternalFulfillmentUpdate` declares `EXTERNAL`.
     */
    completionAuthority?: OrderCompletionAuthority
    /**
     * o3d-zvec.15: also enqueue the durable storefront-completion job inside the flip's transaction.
     * Default false: only a caller that owns the storefront status asks for it.
     */
    storefrontCompletion?: boolean
    /** Re-checked under the order lock, immediately before the order flip; a non-null answer leaves the order unflipped. */
    fence?: (tx: ShipmentServiceClient) => Promise<string | null>
    /** The shop reported this despatch itself: nothing is sent back to it. */
    skipStorefrontPush?: boolean
  },
): Promise<ShipmentReconciliationResult> {
  const allShipments = await client.shipment.findMany({
    where: { orderId: shipment.orderId },
    select: { id: true, status: true },
  })
  const allShipped = allShipments.every((row) => row.status === 'SHIPPED')
  if (!allShipped) {
    return { shouldGenerateInvoice: false, orderId: shipment.orderId }
  }

  // Set only inside the committed callback below; read only after `runInTransaction` returned, i.e. after
  // the commit (a rollback throws past the read). A retried callback overwrites it wholesale.
  const outcome = await runInTransaction(client, (tx) =>
    promoteOrderIfFulfilledInTx(tx, shipment.orderId, extra, options))

  if (outcome.shopStatusToCheck) {
    const { warnShopStatusAfterApprovedWithdrawal } = await import('@/lib/domain/sales/withdrawal-shop-warning')
    await warnShopStatusAfterApprovedWithdrawal(shipment.orderId, outcome.shopStatusToCheck)
    // No completion is queued for this order, and its callers move no shipment, so nothing else sends the tracking numbers. Tracking only: the
    // shop order's status is not written. A dispatch that moves a shipment never comes here (it is refused for an approved withdrawal).
    if (options?.skipStorefrontPush !== true) {
      const { pushShipmentCompletionToShopping } = await import('@/lib/fulfillment/shipment-completion-push')
      await pushShipmentCompletionToShopping({ orderId: shipment.orderId, completionKey: null, reportTrackingFailure: true })
    }
  }

  return reconciliationResultFor(client, shipment.orderId, outcome)
}

async function reconciliationResultFor(
  client: ShipmentServiceClient,
  orderId: string,
  outcome: OrderPromotionOutcome,
): Promise<ShipmentReconciliationResult> {
  const { shortfall, fenceRefused, orderReachedShipped, storefrontCompletionKey, promotedFromStatus, notAllShipped } = outcome
  if (notAllShipped) return { shouldGenerateInvoice: false, orderId }
  const trigger = await client.setting.findUnique({ where: { key: 'invoice_trigger' } })
  return {
    // An order held short is not shipped, so the on_shipped invoice trigger must not fire for it:
    // invoicing it would bill the customer for units that have not left and are still owed.
    shouldGenerateInvoice: !shortfall && !fenceRefused && trigger?.value === 'on_shipped',
    orderId,
    ...(shortfall ? { shortfall } : {}),
    ...(fenceRefused ? { fenceRefused } : {}),
    ...(orderReachedShipped ? { orderReachedShipped: true as const } : {}),
    ...(promotedFromStatus ? { promotedFromStatus } : {}),
    ...(orderReachedShipped && storefrontCompletionKey ? { storefrontCompletionKey } : {}),
  }
}
