import { ORDER_STATUSES_NOT_READY_TO_DISPATCH } from '@/lib/domain/workflows/sales-order-state'
import type { ShipmentServiceClient } from '@/lib/domain/sales/shipment-service'
import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { logActivity, logActivityPersisted } from '@/lib/activity-log'
import { roundQuantity, toDecimal } from '@/lib/domain/math/decimal'
import { isStockTrackedProductType } from '@/lib/domain/inventory/backorder-policy'
import { loadProvenReturnedUnitsByRefund } from '@/lib/domain/sales/in-transit-returned-units'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'
import { calculateCoverageByLine } from '@/lib/products/fulfillment-coverage'
import {
  lineFulfillmentRequirementQuantities,
  lineFulfillmentRequirements,
  refundLineResolvableLine,
} from '@/lib/products/fulfillment-requirement-snapshot'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'
import type { ShoppingConnectorId } from '@/lib/connectors/shopping-registry'
import type { WmsConnectorId } from '@/lib/connectors/wms/types'
import { isShoppingConnectorId, shoppingOrderLookupSkipReason } from '@/lib/fulfillment/shopping-order-lookup'
import { isWmsConnectorId, resolveWmsOrderLookupConnector } from '@/lib/connectors/wms/order-lookup'
import { isMixedWarehousePushEnabled } from '@/lib/domain/wms/mixed-scope-flag'
import { loadMixedScopeForOrder } from '@/lib/domain/wms/mixed-scope-loader'
import { sameScopeLines, warehouseShipmentsMatchAllocations } from '@/lib/domain/wms/scoped-despatch-checks'
import { describeDespatchQuantityExit, describeDespatchQuantityMismatch, despatchQuantityMismatchKey, despatchReportedNoMoreThanBooked, findDespatchQuantityMismatch, type DespatchQuantity, type DespatchQuantityMismatch } from '@/lib/fulfillment/despatch-quantity-check'
import { SNAPSHOT_RUNNING_MARK } from '@/lib/domain/sales/despatch-instant'

// A fulfillment update originates from either a storefront (shopping) connector
// that owns the order's ShoppingOrderLink, or a WMS/3PL connector that
// references a storefront order. Derived from the connector registries so a new
// connector is included without editing this core flow.
export type ExternalFulfillmentSource = ShoppingConnectorId | WmsConnectorId
export type ExternalShipmentStatus = 'PENDING' | 'PICKING' | 'PACKED' | 'SHIPPED'

export type ExternalFulfillmentLookup =
  | { orderId: string }
  | { externalOrderId: number }
  | { externalOrderNumber: string }
  | { orderNumber: string }

export type ExternalFulfillmentUpdate = {
  source: ExternalFulfillmentSource
  lookup: ExternalFulfillmentLookup
  targetShipmentStatus: ExternalShipmentStatus
  tracking?: Array<{ trackingNumber: string; shippingService?: string | null }>
  /**
   * The storefront order is ALREADY completed (a fresh read-only look at it, at verification time, showed it `completed` after
   * the latest despatch). THE CONTRACT: this path writes NO ORDER-LEVEL storefront data - no `order.complete` job, no tracking,
   * no order note, no status - because each would be a write to an order that is already complete. Its ONLY storefront effect
   * is IMS's ordinary stock-level sync for the stock the shipment consumed: after cutover IMS is the stock master and that push
   * sets an absolute level, so it duplicates nothing the earlier writer did (owner ruling). Set only when EVERY despatched part
   * was verified; a mixed order completes normally.
   */
  storefrontAlreadyCompleted?: boolean
  /**
   * With `storefrontAlreadyCompleted`: re-checked inside the transaction that ships the order, under the order lock. A non-null answer
   * refuses the dispatch (what the verification proved no longer holds), so nothing is shipped on a stale proof.
   */
  shipFence?: (tx: ShipmentServiceClient) => Promise<string | null>
  /**
   * WMS source only: when the warehouse says the goods left. The shipment, its stock movement and the order flip are booked at this instant
   * (bounded; see lib/domain/sales/despatch-instant.ts) instead of the moment this runs. Absent: booked now. The caller sends it only when it
   * is an exact instant (never a date-only or ambiguous value) and only while `wms_despatch_date_enabled` is on.
   */
  despatchedAt?: Date | null
  /**
   * WMS source only: the units the warehouse despatched, per SKU, in the warehouse's own line terms. When present, they are compared with the
   * units IMS books before anything is shipped, and a difference refuses the despatch (`despatch_quantity_mismatch`). Absent: no comparison.
   * The caller sends it only while `wms_despatch_quantity_check_enabled` is on. See lib/fulfillment/despatch-quantity-check.ts.
   */
  despatchedQuantities?: ReadonlyArray<DespatchQuantity>
  /**
   * WMS source only: the same figures, sent whatever that switch says. They never hold a despatch; they only decide whether
   * a person is asked to check units cancelled before they were sent (see warnCancelledUnitsMayHaveLeft).
   */
  reportedQuantities?: ReadonlyArray<DespatchQuantity>
  /**
   * WMS source only: the warehouse order (the link's `externalOrderId` as the caller read it) whose despatch this is. The despatch record against the push link
   * is stamped with THIS id, and nothing is recorded when the link has since moved to another warehouse order (a re-push while the despatch was applied) or when
   * the caller did not say (fail closed: the close keeps refusing until a poll that knows writes it).
   */
  despatchExternalOrderId?: string | null
}

/**
 * WHY THE FAILURE HAS A SHAPE AND NOT JUST A STRING (o3d-xnwu).
 *
 * `applyExternalFulfillmentUpdate` refuses for two quite different kinds of reason, and a caller
 * that only sees `{ success: false, error }` cannot tell them apart:
 *
 *   - A BUSINESS REFUSAL. The order, as IMS holds it, may not be promoted to SHIPPED — the
 *     shipment lines under-cover ordered-net-of-refunds demand (o3d-okbd), or the order is on
 *     backorder so there is no physical stock to consume. Nothing about the request is wrong and
 *     nothing failed; the answer is "no".
 *   - A FAILURE. Auto-allocation, shipment creation or a shipment status transition returned an
 *     error, or the order could not be resolved at all.
 *
 * The distinction matters at the WooCommerce webhook boundary, where `permanent` decides between
 * acknowledging the delivery (o3d-bx9) and answering 5xx so it is redelivered (o3d-i0y).
 */
export type ExternalFulfillmentRefusal =
  | 'order_not_found'
  /** The order could not be looked up: the warehouse connection (or the order links) names a storefront this build does not ship. A configuration fault; retryable once the connection is corrected. */
  | 'order_lookup_connector_unsupported'
  /** A storefront completion of an order that has no lines in IMS: nothing to allocate or ship. Permanent; refused before anything is allocated. */
  | 'order_has_no_lines'
  | 'auto_allocation_failed'
  | 'insufficient_physical_stock'
  | 'shipment_creation_failed'
  | 'coverage_shortfall'
  | 'order_not_ready_to_ship'
  | 'shipment_status_transition_failed'
  | 'despatch_review_not_recorded'
  | 'wms_other_warehouse_shipments'
  /** Mixed-warehouse scope: the part the warehouse was sent no longer matches what IMS holds for it (or the warehouse's shipments do not match it). Retryable; not a connector failure. */
  | 'wms_scope_mismatch'
  /** Mixed-warehouse scope: the store reported the order completed while the warehouse's part is still open. Ignored (nothing is shipped); permanent, so the delivery is acknowledged and an exception is raised. */
  | 'wms_part_open'
  /** The units the warehouse despatched differ (over or under) from the units IMS books. Nothing is shipped; retryable; raised for a person, not counted as a connector failure. */
  | 'despatch_quantity_mismatch'
  /** The daily inventory snapshot holds the floor lock, so a warehouse-dated despatch was not attempted (it never waits for the lock). Nothing changed; retryable; not a failure of the link. */
  | 'snapshot_in_progress'

export type ExternalFulfillmentOutcome =
  | {
      success: true
      /**
       * Set when the warehouse's despatch was RECORDED against an order that is DRAFT / ON_HOLD / PENDING_PAYMENT: the
       * shipment, stock and COGS are booked, but the order was left as it was and no storefront completion was queued.
       */
      despatchedWhileNotReady?: string
      /** The despatch was already applied (mixed-warehouse scope, settled link): nothing was done and nothing is to be recorded again. */
      noop?: true
    }
  | {
      success: false
      error: string
      refusal: ExternalFulfillmentRefusal
      /**
       * `true` when re-running this identical request would reach the identical answer, so a
       * caller should record it and move on rather than retry.
       *
       * See PERMANENT_EXTERNAL_FULFILLMENT_REFUSALS. `coverage_shortfall`, for one, is computed entirely from committed IMS state —
       * the order's own lines, its refunds and its shipment lines — so a redelivery of the same
       * storefront event re-reads the same rows and refuses again.
       *
       * THAT IS TRUE ONLY ONCE THE ORDER'S REFUNDS ARE IN, and it is the CALLER'S job to know
       * whether they are (o3d-xnwu r2, Codex HIGH). Committed state is not the same as settled
       * state: the WooCommerce order webhook runs this via the status sync and sweeps the order's
       * refunds AFTERWARDS, so a completion reaching here mid-delivery is answered from a state
       * that is committed and STALE. Eight shipped of ten ordered with two refunded in the same
       * delivery is a complete dispatch, and it is refused — and recorded as permanent, which
       * buries it — moments before the refunds that would have netted the demand arrive. So this
       * flag says what it has always said, and `externalFulfillmentRefusalAwaitsRefunds` below
       * says which refusals a caller must not ACT on until it has finished reading refunds.
       *
       * `insufficient_physical_stock` is deliberately NOT permanent, on the same reasoning that
       * keeps a P2002 on `sku` transient in product-sync-errors.ts: it is a statement about IMS
       * stock at this instant, not about the request, and it clears the moment a receipt lands —
       * so the retry is not merely safe, it is the fix.
       */
      permanent: boolean
      /** Only for `despatch_quantity_mismatch`: each SKU whose despatched quantity differs, with both quantities (SKUs and numbers only). */
      quantityMismatches?: DespatchQuantityMismatch[]
      /** Only for `despatch_quantity_mismatch`: the warehouse's despatched units per SKU, stored on the standing row so a later read with no items can re-check against them. */
      despatchedQuantities?: DespatchQuantity[]
    }

/** The refusals a retry can never resolve. Everything unlisted stays retryable, which is the safe direction. */
const PERMANENT_EXTERNAL_FULFILLMENT_REFUSALS: ReadonlySet<ExternalFulfillmentRefusal> = new Set([
  'coverage_shortfall',
  // Every redelivery of the completion finds the same empty order; it is listed on Sync > Exceptions until the order has lines and is fulfilled.
  'order_has_no_lines',
  // A storefront completion echo for a mixed order whose warehouse part is still open is ignored for good: the warehouse's own despatch is the evidence that completes it.
  'wms_part_open',
])

/**
 * The refusals whose answer a refund that has not been read yet can still change (o3d-xnwu r2).
 *
 * `coverage_shortfall` is computed against ordered-net-of-refunds demand, so every refund the store
 * holds and IMS has not yet applied moves the line it is compared against — DOWNWARDS, i.e. towards
 * the shipment covering it. A caller that reaches this refusal while it still has refunds to sweep
 * has not been told "no"; it has been told "not with what you have read so far", and must re-ask
 * once the sweep is complete rather than record a permanent refusal.
 *
 * The set is separate from PERMANENT_EXTERNAL_FULFILLMENT_REFUSALS rather than replacing it, and
 * `coverage_shortfall` is deliberately in BOTH: once the refunds ARE in, the original reasoning
 * holds exactly as it did and the refusal is permanent. Demoting it to transient instead would
 * restore the endless-retry behaviour this branch exists to remove.
 */
const REFUSALS_AWAITING_REFUNDS: ReadonlySet<ExternalFulfillmentRefusal> = new Set([
  'coverage_shortfall',
])

/**
 * Would reading the order's outstanding refunds change this refusal? Asked by callers that sync
 * refunds AFTER fulfilment, so they can hold the verdict instead of recording a stale one.
 */
export function externalFulfillmentRefusalAwaitsRefunds(
  refusal: ExternalFulfillmentRefusal | undefined,
): boolean {
  return refusal !== undefined && REFUSALS_AWAITING_REFUNDS.has(refusal)
}

/** Marks that the operator review event for a recorded despatch on an unreleased order has been raised. */
const NOT_READY_DESPATCH_ACTION = 'external_despatch_recorded_order_not_ready'

function refuseExternalFulfillment(
  refusal: ExternalFulfillmentRefusal,
  error: string,
): ExternalFulfillmentOutcome {
  return { success: false, error, refusal, permanent: PERMANENT_EXTERNAL_FULFILLMENT_REFUSALS.has(refusal) }
}

type ResolvedOrder = {
  id: string
  orderNumber: string | null
  externalOrderNumber: string | null
  status: string
}

/**
 * o3d-r5uk (Codex round 2 HIGH 2) — A WAREHOUSE POINTED AT AN ARCHIVED STOREFRONT FAILS CLOSED HERE,
 * AND SAYS SO ONCE PER EVENT.
 *
 * `WmsConnection.orderLookupConnector` is a plain String and can still name a retired storefront. No
 * connector is guessed: the unsupported case is logged with the offending value, and
 * `applyExternalFulfillmentUpdate` refuses with `order_lookup_connector_unsupported` rather than
 * `order_not_found`, which would be a false thing to tell an operator about a misconfiguration.
 */
type UnsupportedOrderLookup = { unsupportedReason: string }

async function resolveShoppingConnectorForSource(
  source: ExternalFulfillmentSource,
): Promise<ShoppingConnectorId | UnsupportedOrderLookup | null> {
  if (isShoppingConnectorId(source)) return source
  if (isWmsConnectorId(source)) {
    const resolution = await resolveWmsOrderLookupConnector(source)
    if (resolution.kind === 'one') return resolution.connector
    if (resolution.kind === 'unsupported') {
      const reason = shoppingOrderLookupSkipReason(resolution)
      await logActivity({
        entityType: 'SYNC',
        action: 'external_fulfillment_order_lookup_unsupported',
        tag: 'sync',
        level: 'WARNING',
        description: `${source} fulfilment could not resolve a storefront to look the order up in: ${reason}`,
        metadata: { source, connectors: [...resolution.connectors], from: resolution.from },
        resolveUser: false,
      })
      return { unsupportedReason: reason }
    }
    return null
  }
  return null
}

/** The order an external event refers to, `null` when there is none, or why no lookup could be made at all. */
async function lookUpExternalFulfillmentOrder(
  source: ExternalFulfillmentSource,
  lookup: ExternalFulfillmentLookup,
): Promise<ResolvedOrder | UnsupportedOrderLookup | null> {
  if ('orderId' in lookup) {
    return db.salesOrder.findUnique({
      where: { id: lookup.orderId },
      select: { id: true, orderNumber: true, externalOrderNumber: true, status: true },
    })
  }

  if ('externalOrderId' in lookup) {
    if (isWmsConnectorId(source)) {
      // WMS order IDs are the WMS's own internal identifiers, not the storefront
      // order IDs stored on shopping_order_links, so this lookup form is N/A.
      return null
    }

    const connector = await resolveShoppingConnectorForSource(source)
    if (!connector || typeof connector !== 'string') return connector

    const link = await db.shoppingOrderLink.findUnique({
      where: {
        connector_externalOrderId: {
          connector,
          externalOrderId: String(lookup.externalOrderId),
        },
      },
      select: {
        order: {
          select: { id: true, orderNumber: true, externalOrderNumber: true, status: true },
        },
      },
    })
    return link?.order ?? null
  }

  if ('externalOrderNumber' in lookup) {
    const connector = await resolveShoppingConnectorForSource(source)
    if (!connector || typeof connector !== 'string') return connector

    const link = await db.shoppingOrderLink.findFirst({
      where: {
        connector,
        externalOrderNumber: lookup.externalOrderNumber,
      },
      select: {
        order: {
          select: { id: true, orderNumber: true, externalOrderNumber: true, status: true },
        },
      },
    })
    return link?.order ?? null
  }

  return db.salesOrder.findFirst({
    where: { orderNumber: lookup.orderNumber },
    select: { id: true, orderNumber: true, externalOrderNumber: true, status: true },
  })
}

export async function resolveOrderForExternalFulfillment(
  source: ExternalFulfillmentSource,
  lookup: ExternalFulfillmentLookup,
): Promise<ResolvedOrder | null> {
  const found = await lookUpExternalFulfillmentOrder(source, lookup)
  return found && 'unsupportedReason' in found ? null : found
}

/**
 * Whether every line of the order is something that never ships: a NON_INVENTORY product, or a mirrored storefront fee line. A goods line with no product
 * (not matched in IMS) may be physical, so it does not count, and neither does an order with no lines.
 */
async function hasNoPhysicalLines(orderId: string): Promise<boolean> {
  const lines = await db.salesOrderLine.findMany({
    where: { orderId },
    select: { productId: true, externalFeeItemId: true, product: { select: { type: true } } },
  })
  return lines.length > 0 && lines.every((line) => (line.productId ? line.product?.type === 'NON_INVENTORY' : line.externalFeeItemId !== null))
}

function statusesToApply(
  currentStatus: ExternalShipmentStatus,
  targetStatus: ExternalShipmentStatus,
): ExternalShipmentStatus[] {
  const flow: ExternalShipmentStatus[] = ['PENDING', 'PICKING', 'PACKED', 'SHIPPED']
  const start = flow.indexOf(currentStatus)
  const end = flow.indexOf(targetStatus)
  if (start === -1 || end === -1 || end <= start) return []
  return flow.slice(start + 1, end + 1)
}

/**
 * Whether to push the storefront status forward (→ "completed" for WooCommerce) after a
 * fulfilment update. Only for a WMS-sourced dispatch that just brought the order to
 * SHIPPED — a storefront-sourced update already has the storefront as the source of truth
 * (pushing back would echo), and a partial dispatch leaves the order pre-SHIPPED. This is
 * what makes the storefront fire its customer despatch email (e.g. AST on →completed).
 *
 * Restricted to SHIPPED (not COMPLETED/DELIVERED): those later states have no WC status
 * mapping (IMS_TO_WC) so a push would silently no-op — and a SHIPPED order has already
 * driven the WC completion, so there's nothing more to push.
 */
export function shouldPushStorefrontCompletion(
  source: ExternalFulfillmentSource,
  targetShipmentStatus: ExternalShipmentStatus,
  orderStatus: string,
): boolean {
  return targetShipmentStatus === 'SHIPPED'
    && isWmsConnectorId(source)
    && orderStatus === 'SHIPPED'
}

export type ExternalFulfillmentShortfall = {
  lineId: string
  productId: string
  label: string
  /** Ordered minus refunded, in leaf (component) units. */
  demandQty: string
  /** What the order's shipment lines actually cover, in the same units. */
  shipmentQty: string
  outstandingQty: string
}

/**
 * Quantity ULP tolerance, matching the Decimal(12,4) boundary shipment rows persist at
 * (o3d-odu). Rounded AFTER the whole subtraction, never per term, so half-ulp errors on a
 * fractional kit component cannot compound into a phantom shortfall.
 */
const EXTERNAL_FULFILLMENT_QTY_EPSILON = new Prisma.Decimal('0.000001')

/**
 * Does the order's SHIPMENT plan actually cover what was ordered? (o3d-okbd)
 *
 * On the external path this is not the same question the operator flow asks. An operator
 * shipping short is a real workflow — you send what you have and the rest stays outstanding.
 * A 3PL dispatch is a REPORT that goods have already gone. If IMS only ever allocated 4 of
 * 10 units, marking the order shipped books four units of stock movement, four units of COGS
 * and a full deferred-revenue true-up for a dispatch of ten. The remaining six sit on hand in
 * IMS forever, and the discrepancy surfaces at a stocktake months later with no trail back.
 *
 * `applyExternalFulfillmentUpdate` could reach that state two ways, and neither was checked:
 * `autoAllocateOrder` is only run (and only refused) when the order has NO allocations at
 * all, so a PARTIAL auto-allocation passed, and an order that already held partial
 * allocations skipped the allocator — and therefore the refusal — entirely.
 *
 * BASIS. Ordered minus refunded, in LEAF (component) units keyed (orderLineId, productId) —
 * the same basis `validateActiveShipmentTotalsWithinOrder` caps dispatches against, so "may
 * this ship?" and "has everything shipped?" cannot disagree.
 *
 * A FULL refund is NOT a short-circuit here, and that is the one place this deliberately parts
 * company with `selectOrdersNeedingAllocation` and `allocateSalesOrder`. Those ask a
 * PROSPECTIVE question — what still needs allocating or shipping — and for that a fully
 * refunded order is dead: zero demand is right, and skipping it is also what stops the o3d-jby
 * rewrite loop. This asks a RETROSPECTIVE one. The 3PL has already dispatched; a refund is a
 * monetary event and cannot un-ship goods that left the warehouse.
 *
 * `refundStatus` reaches FULL on a monetary-only refund — store credit, a shipping-only
 * refund, an unlinked external refund — with no quantity returned on any line. Treating that
 * as zero demand skipped the coverage check on precisely the orders that DID dispatch, which
 * is the under-booking this function exists to catch.
 *
 * A refund that genuinely cancels goods — one whose line quantities describe goods that never
 * moved — still nets to zero, one leaf at a time, through the per-line subtraction below: that
 * is what quantity-bearing refund lines are for. A refund that returned no quantities leaves
 * demand standing, and so do the units whose own record says the goods already left — a restock
 * measured by its RETURN_INBOUND movements, or a chargeback (see `refundEvidencesGoodsLeft` and
 * `refundGoodsLeftIsUnmeasured`, which are the same retrospective reasoning applied per PRODUCT
 * rather than per refund). Either way the shipment lines have to cover the demand or the
 * dispatch is refused. Nothing loops on that refusal — this gate runs once, on an inbound
 * dispatch, not on a rotating selector.
 *
 * WHICH LINES COUNT. Only stock-tracked lines with a product. A description-only line has no
 * product to ship (the same exclusion `validateActiveShipmentTotalsWithinOrder` makes), and
 * NON_INVENTORY / VARIABLE lines can never receive shipment coverage at all — including
 * either would refuse every external dispatch, forever, on any order carrying one.
 */
/**
 * Does this refund itself say the goods have already left the warehouse? (o3d-okbd round 3)
 *
 * Round 2 stopped a FULL refund short-circuiting the coverage check, on the ground that a
 * refund is a monetary event and cannot un-ship goods, and that a refund which genuinely
 * cancels goods nets to zero one leaf at a time through the per-line subtraction. The second
 * half of that was only true for refunds that cancel goods which never moved. It was not
 * carried to the PARTIAL, quantity-bearing refunds that RETURN goods, and those are the same
 * retrospective question the full case was:
 *
 *   Order 10. IMS only ever allocated 6, so shipment A covers 6 and dispatches. The customer
 *   sends those 6 back and the refund restocks them. The 3PL then reports the remaining 4
 *   dispatched, and IMS builds shipment B with nothing allocated to put on it. Netting the
 *   refund gives demand 10 - 6 = 4 against coverage 6, no shortfall, and the order is promoted
 *   SHIPPED having booked four units of stock movement it never made.
 *
 * A restock is POSITIVE evidence in the other direction. Goods can only be received back if
 * they went out: `buildRefundFallbackReturnRows` refuses to restock a line with no SHIPPED
 * shipment behind it, and the return books an INBOUND movement for those units. Netting them
 * out of demand lets the matching OUTBOUND be skipped, so stock rises by the returned quantity
 * with nothing to account for it — the mirror image of the under-booking this check exists to
 * catch, and it lands on the same orders.
 *
 * A chargeback is the same fact stated the other way round: scjz.70 suppresses restock and
 * COGS reversal precisely because the customer KEEPS the goods. They left too.
 *
 * What still nets, and must: a quantity-bearing refund with neither mark. That is the ordinary
 * cancellation of a line that never shipped — no return warehouse because there is nothing to
 * receive back — and it is what round 2's "nets to zero, one leaf at a time" was describing.
 *
 * ROUND 5: A REFUND-LEVEL MARK CANNOT ANSWER A LINE-LEVEL QUESTION.
 *
 * `returnWarehouseId` is a column on the REFUND, and one refund routinely mixes goods that went out
 * with goods that never did: the customer returns the two units that shipped and cancels the three
 * that were still on back-order, on one WooCommerce "Refund" press. Reading the mark per refund
 * classified all five the same way, and in this direction the error is not a missed under-booking
 * but a PERMANENT REFUSAL — the three cancelled units stay in demand, no shipment line can ever
 * cover them, and every redelivery of the 3PL dispatch is refused for goods nobody ever shipped.
 *
 * `buildRefundFallbackReturnRows` already draws the line this needs, and it draws it PER PRODUCT: it
 * refuses to restock a line with no SHIPPED shipment behind it, caps the rest at what was dispatched
 * less what earlier refunds took back, and `applyReturnInboundStockTx` books a RETURN_INBOUND
 * movement for exactly the units that survived. Those movements are the record of WHICH GOODS CAME
 * BACK, at the granularity the question is asked — so they, not the column, are what a restocking
 * refund is measured by here. Units of such a refund BEYOND its return movements were never
 * received back, so they are the ordinary cancellation above and net as one.
 *
 * TWO CASES DELIBERATELY STAY REFUND-LEVEL, because for them the mark IS the line-level fact:
 *
 *   • A CHARGEBACK. scjz.70 suppresses restock precisely because the customer keeps the goods, so
 *     there is no return movement to measure and none is expected. The units that had been sent are
 *     goods that left; the ones that had not (`bookedUnshippedQty` on the refund line) are not sent
 *     any more and net as cancelled.
 *   • A RESTOCK WHOSE RETURN IS STILL OWED (`accountingRetryRequired`). The movement is written in a
 *     later transaction when accounting staging failed first (refund-service.ts), so an empty
 *     measurement there means "not yet", not "nothing came back". Treating the mark as covering the
 *     whole refund holds demand up and refuses — which is the recoverable direction, and clears
 *     itself when the retry writes the movements.
 */
type RefundGoodsLeftMarks = {
  returnWarehouseId: string | null
  chargeback: boolean
  accountingRetryRequired: boolean
  /** Routed in transit: books no movement, so its returned units are the physically proven ones (in-transit-returned-units.ts). */
  returnInTransit?: boolean
  /** Returns-inbox units this refund adopted: they came back, although it keeps no return warehouse and books no movement. */
  inboxAdoptions?: ReadonlyArray<{ qty: Prisma.Decimal; inbox: { productId: string | null } }>
}

/** Does this refund's OWN record say goods left, before any per-product measurement? */
function refundEvidencesGoodsLeft(refund: RefundGoodsLeftMarks | null): boolean {
  if (!refund) return false
  return refund.returnWarehouseId !== null || refund.chargeback || Boolean(refund.inboxAdoptions?.length)
}

/**
 * Is the mark the whole answer for this refund, or only the beginning of one?
 *
 * True means every refunded unit is goods that left (chargeback, or a restock whose movements have
 * not been written yet). False means the units that left are exactly the ones with a RETURN_INBOUND
 * movement behind them, and the remainder is a cancellation.
 */
function refundGoodsLeftIsUnmeasured(refund: RefundGoodsLeftMarks): boolean {
  // An in-transit refund never owes a movement: `accountingRetryRequired` there is not "the return is still to be written".
  return refund.chargeback || (refund.accountingRetryRequired && !refund.returnInTransit && !refund.inboxAdoptions?.length)
}

export async function findExternalFulfillmentShortfall(
  orderId: string,
): Promise<ExternalFulfillmentShortfall[]> {
  const [orderLines, shipmentLines, refundLines] = await Promise.all([
    db.salesOrderLine.findMany({
      where: { orderId },
      select: {
        id: true,
        productId: true,
        qty: true,
        sku: true,
        description: true,
        // o3d-4gw0: the pin. The shortfall is judged against the recipe the order was allocated and
        // will be dispatched from (shipment-service reads the same column), never the current graph.
        fulfillmentRequirements: true,
        product: { select: { type: true } },
      },
    }),
    // Every shipment on the order counts, whatever stage it is at: this update is about to
    // drive all of them to SHIPPED, and already-SHIPPED rows are coverage that was banked on
    // an earlier dispatch. Restricting to one status would report a second partial dispatch
    // as short by the amount the first one already sent.
    db.shipmentLine.findMany({
      where: { shipment: { orderId } },
      select: { lineId: true, productId: true, qty: true },
    }),
    db.salesOrderRefundLine.findMany({
      where: { refund: { orderId } },
      // Round 5: a RETURN_INBOUND movement names a product, not a refund LINE, so when one refund
      // refunds the same product on two order lines they share one measured budget and the order it
      // is drawn down in decides which line is credited with the return. A stable order at least
      // makes that decision REPRODUCIBLE — the total netted quantity is the same either way, and
      // the only way to get it wrong is to hold demand up on the wrong line, which refuses a
      // dispatch (recoverable) rather than under-booking one (not).
      orderBy: { id: 'asc' },
      select: {
        salesOrderLineId: true,
        productId: true,
        qty: true,
        // Of a chargeback: the units that had not been sent when the money was taken back (they never will be).
        bookedUnshippedQty: true,
        // Which refund this line belongs to, so its return movements can be found (round 5).
        refundId: true,
        // What the refund itself says about where the goods are (o3d-okbd round 3). Set by the
        // refund writer at creation, never by a caller, so this is a lookup rather than a
        // reconstruction — the same reason `totalsBasis` is persisted.
        refund: {
          select: {
            returnWarehouseId: true,
            chargeback: true,
            // Round 5: true while the return movements are still owed to a later transaction.
            accountingRetryRequired: true,
            // Routed in transit: measured by the physical-return proof, not by movements.
            returnInTransit: true,
            inboxAdoptions: { select: { qty: true, inbox: { select: { productId: true } } } },
          },
        },
      },
    }),
  ])

  // WHICH GOODS ACTUALLY CAME BACK, per refund and per product (round 5). Only asked for refunds
  // that claim a restock AND have finished writing it — a chargeback books no return movement by
  // design, and a refund still owing one would read as zero and be mistaken for a cancellation.
  const measurableRestockRefundIds = [...new Set(
    refundLines
      .filter((line) => line.refund
        && !refundGoodsLeftIsUnmeasured(line.refund)
        && refundEvidencesGoodsLeft(line.refund))
      .map((line) => line.refundId),
  )]
  const returnedMovements = measurableRestockRefundIds.length > 0
    ? await db.stockMovement.findMany({
      where: {
        type: 'RETURN_INBOUND',
        referenceType: 'SalesOrderRefund',
        referenceId: { in: measurableRestockRefundIds },
      },
      select: { referenceId: true, productId: true, qty: true },
    })
    : []

  const shippableLines = orderLines.filter(
    (line): line is typeof line & { productId: string } =>
      !!line.productId && isStockTrackedProductType(line.product?.type),
  )
  if (shippableLines.length === 0) return []

  const productIds = [...new Set([
    ...shippableLines.map((line) => line.productId),
    ...refundLines.map((line) => line.productId).filter((id): id is string => !!id),
  ])]
  const graph = await loadFulfillmentProductGraph(db, productIds)

  const key = (lineId: string, productId: string) => `${lineId}|${productId}`
  const orderLineById = new Map(orderLines.map((line) => [line.id, line]))

  const demandByLeaf = new Map<string, Prisma.Decimal>()
  const labelByLine = new Map<string, string>()
  for (const line of shippableLines) {
    labelByLine.set(line.id, line.sku ?? line.description ?? line.id)
    for (const [componentId, componentQty] of lineFulfillmentRequirementQuantities(line, toDecimal(line.qty), graph)) {
      const leafKey = key(line.id, componentId)
      demandByLeaf.set(leafKey, (demandByLeaf.get(leafKey) ?? new Prisma.Decimal(0)).add(componentQty))
    }
  }

  // Units a MEASURED restocking refund is still entitled to claim as goods that left, keyed by
  // refund and product and drawn down as its lines are read. Movements are aggregated per
  // (refund, product) — `applyReturnInboundStockTx` writes them per refund LINE but the row itself
  // carries no line id — so several refund lines for one product share this budget, which is right:
  // between them they can only have returned what came back.
  const returnedBudget = new Map<string, Prisma.Decimal>()
  for (const movement of returnedMovements) {
    const budgetKey = key(movement.referenceId ?? '', movement.productId)
    returnedBudget.set(budgetKey, (returnedBudget.get(budgetKey) ?? new Prisma.Decimal(0)).add(toDecimal(movement.qty)))
  }
  // In-transit refunds book no movement: the units proven physically back (quarantine / RESTOCK-type booking, or a logged WMS return) are their goods that left and came back.
  const inTransitRefundIds = [...new Set(refundLines.filter((line) => line.refund?.returnInTransit && line.refund.returnWarehouseId !== null && !line.refund.chargeback).map((line) => line.refundId))]
  for (const [provenKey, units] of await loadProvenReturnedUnitsByRefund(db, inTransitRefundIds)) {
    const [refundId, productId] = provenKey.split('\u0000')
    const budgetKey = key(refundId, productId)
    returnedBudget.set(budgetKey, (returnedBudget.get(budgetKey) ?? new Prisma.Decimal(0)).add(units))
  }

  // Adopted returns-inbox units, once per refund: its lines share one refund record.
  const adoptedRefunds = new Set<string>()
  for (const line of refundLines) {
    if (adoptedRefunds.has(line.refundId)) continue
    adoptedRefunds.add(line.refundId)
    for (const adoption of line.refund?.inboxAdoptions ?? []) {
      if (!adoption.inbox.productId) continue
      const budgetKey = key(line.refundId, adoption.inbox.productId)
      returnedBudget.set(budgetKey, (returnedBudget.get(budgetKey) ?? new Prisma.Decimal(0)).add(toDecimal(adoption.qty)))
    }
  }

  for (const refundLine of refundLines) {
    // An unmatched external refund (no order line, or no product) cannot be attributed to a
    // leaf. Netting it against an arbitrary line would understate demand and hide a real
    // shortfall, so it nets nothing.
    if (!refundLine.salesOrderLineId || !refundLine.productId) continue
    const marked = refundEvidencesGoodsLeft(refundLine.refund)
    // A chargeback, or a restock whose movements are still owed: the mark stands for the whole
    // refund, so none of it nets (round 3's rule, kept where it is still the best evidence).
    // EXCEPT a chargeback's UNSENT units, which the refund records (`bookedUnshippedQty`): sending stopped for them, so
    // they cancel demand like any other refunded unsent unit. NULL (recorded before the column) keeps the whole mark.
    const unsentChargedBack = refundLine.refund?.chargeback && refundLine.bookedUnshippedQty != null
      ? toDecimal(refundLine.bookedUnshippedQty)
      : null
    if (marked && unsentChargedBack == null && refundLine.refund && refundGoodsLeftIsUnmeasured(refundLine.refund)) continue
    // o3d-4gw0: through the line the refund names, so it nets against the SAME pinned recipe the
    // demand above was built from (see `refundLineResolvableLine`).
    const refundedResolvable = refundLineResolvableLine(
      { salesOrderLineId: refundLine.salesOrderLineId, productId: refundLine.productId },
      orderLineById,
    )
    for (const [componentId, componentQty] of lineFulfillmentRequirementQuantities(refundedResolvable, unsentChargedBack ?? toDecimal(refundLine.qty), graph)) {
      const leafKey = key(refundLine.salesOrderLineId, componentId)
      const current = demandByLeaf.get(leafKey)
      if (current === undefined) continue
      let netQty = componentQty
      if (marked && unsentChargedBack == null) {
        // Only the units with a return movement behind them are goods that left. The rest of this
        // line was cancelled before it ever shipped, and still nets — that is the whole of round 5.
        const budgetKey = key(refundLine.refundId, componentId)
        const budget = returnedBudget.get(budgetKey) ?? new Prisma.Decimal(0)
        const cameBack = componentQty.gt(0) && budget.gt(0)
          ? (budget.gte(componentQty) ? componentQty : budget)
          : new Prisma.Decimal(0)
        returnedBudget.set(budgetKey, budget.sub(cameBack))
        netQty = componentQty.sub(cameBack)
      }
      demandByLeaf.set(leafKey, current.sub(netQty))
    }
  }

  const coverageByLeaf = new Map<string, Prisma.Decimal>()
  for (const shipmentLine of shipmentLines) {
    const leafKey = key(shipmentLine.lineId, shipmentLine.productId)
    coverageByLeaf.set(leafKey, (coverageByLeaf.get(leafKey) ?? new Prisma.Decimal(0)).add(toDecimal(shipmentLine.qty)))
  }

  const shortfalls: ExternalFulfillmentShortfall[] = []
  for (const [leafKey, rawDemand] of demandByLeaf) {
    const [lineId, productId] = leafKey.split('|')
    // Over-refunding a line is zero demand, never negative demand.
    let demand = roundQuantity(rawDemand, 4)
    if (demand.lt(0)) demand = new Prisma.Decimal(0)
    const covered = coverageByLeaf.get(leafKey) ?? new Prisma.Decimal(0)
    const outstanding = roundQuantity(demand.sub(covered), 4)
    if (outstanding.gt(EXTERNAL_FULFILLMENT_QTY_EPSILON)) {
      shortfalls.push({
        lineId,
        productId,
        label: labelByLine.get(lineId) ?? lineId,
        demandQty: demand.toString(),
        shipmentQty: covered.toString(),
        outstandingQty: outstanding.toString(),
      })
    }
  }

  return shortfalls
}

export function describeExternalFulfillmentShortfall(
  shortfalls: ExternalFulfillmentShortfall[],
): string {
  const detail = shortfalls
    .map((entry) => `${entry.label} (${entry.outstandingQty} of ${entry.demandQty} uncovered)`)
    .join(', ')
  return 'External fulfillment would mark this order shipped without covering everything ordered: '
    + `${detail}. The goods have already left the warehouse, so recording the smaller quantity would `
    + 'under-book stock movement and COGS permanently. Allocate and add the missing units to a '
    + 'shipment, or refund the units that will not be sent (Refund is offered on a partly shipped order that is Allocated, Picking or Packing).'
}

/**
 * o3d-hqvrp.78: A WMS DISPATCH IS EVIDENCE ABOUT THE WMS WAREHOUSE ONLY. Allocation can place part (or all) of an order in a warehouse the
 * WMS never served, and driving that shipment to SHIPPED would take stock out of a warehouse the goods never left. A shipment IMS holds in a
 * different warehouse is therefore never driven by the WMS: the dispatch is refused (retryable, visible on the sync exceptions inbox) until
 * an operator reallocates the order to the WMS warehouse or ships the other warehouse by hand.
 *
 * The WMS warehouse is the one the WMS order was PUSHED for (the push link's `pushWarehouseId`), so a later change of the order's ship-from
 * warehouse cannot turn the real WMS shipments into "foreign" ones. A link with none (created before the column) falls back to the order's
 * current ship-from warehouse; with neither, nothing is refused.
 */
async function refuseWmsForeignWarehouseShipments(
  update: ExternalFulfillmentUpdate,
  orderId: string,
  orderRef: string,
  shipments: Array<{ id: string; warehouseId: string | null }>,
): Promise<ExternalFulfillmentOutcome | null> {
  if (update.targetShipmentStatus !== 'SHIPPED' || !isWmsConnectorId(update.source)) return null
  const [link, wmsOrder] = await Promise.all([
    db.wmsOrderPushLink.findUnique({ where: { orderId }, select: { pushWarehouseId: true } }),
    db.salesOrder.findUnique({ where: { id: orderId }, select: { shipFromWarehouseId: true } }),
  ])
  const wmsWarehouseId = link?.pushWarehouseId ?? wmsOrder?.shipFromWarehouseId ?? null
  const foreign = wmsWarehouseId
    ? shipments.filter((shipment) => shipment.warehouseId && shipment.warehouseId !== wmsWarehouseId)
    : []
  if (foreign.length === 0) return null
  const error = `${update.source} despatched order ${orderRef}, but IMS holds ${foreign.length} unshipped shipment(s) in a warehouse other than the one `
    + `${update.source} serves, so the despatch was not applied to them (the goods did not leave that warehouse). Reallocate the order to the `
    + 'WMS warehouse or ship the other warehouse by hand, then replay the despatch.'
  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: orderId,
    action: 'external_fulfillment_other_warehouse_shipments',
    tag: 'sync',
    level: 'WARNING',
    description: error,
    metadata: { source: update.source, wmsWarehouseId, shipmentIds: foreign.map((shipment) => shipment.id), warehouseIds: [...new Set(foreign.map((shipment) => shipment.warehouseId))] },
    resolveUser: false,
  })
  return refuseExternalFulfillment('wms_other_warehouse_shipments', error)
}


/**
 * o3d-hqvrp.115: THE UNITS THE WAREHOUSE DESPATCHED MUST BE THE UNITS IMS BOOKS (lib/fulfillment/despatch-quantity-check.ts for the rule).
 * Run once the shipments exist and cover demand, and BEFORE anything is shipped. A difference holds the despatch: nothing is applied, a
 * WARNING is logged on the order with both quantities per SKU, and the caller records a standing refused action. Null: apply as usual
 * (no quantities were supplied, they match, or they are not comparable).
 */
async function refuseOnDespatchQuantityMismatch(
  update: ExternalFulfillmentUpdate,
  orderId: string,
  orderRef: string,
  wmsWarehouseId: string | null,
): Promise<ExternalFulfillmentOutcome | null> {
  if (update.targetShipmentStatus !== 'SHIPPED' || !isWmsConnectorId(update.source) || update.despatchedQuantities === undefined) return null
  const verdict = await findDespatchQuantityMismatch({ orderId, wmsWarehouseId, wmsQuantities: update.despatchedQuantities })
  if (verdict.status !== 'MISMATCH') return null
  const error = quantityMismatchMessage(update.source, orderRef, verdict.mismatches)
  await logQuantityMismatchIfChanged(update.source, orderId, error, verdict.mismatches)
  return quantityMismatchOutcome(error, verdict.mismatches, update.despatchedQuantities)
}

/** The refusal text: what differs, why nothing was shipped, and (per direction) what an operator does about it. */
function quantityMismatchMessage(source: string, orderRef: string, mismatches: DespatchQuantityMismatch[]): string {
  return `${source} despatched order ${orderRef}, but the units differ from what IMS books (${describeDespatchQuantityMismatch(mismatches)}). Nothing was shipped, because applying it would leave stock on hand wrong. `
    + `${describeDespatchQuantityExit(mismatches)} The despatch is retried on every pass.`
}

function quantityMismatchOutcome(error: string, mismatches: DespatchQuantityMismatch[], despatchedQuantities?: ReadonlyArray<DespatchQuantity>): ExternalFulfillmentOutcome {
  return { ...(refuseExternalFulfillment('despatch_quantity_mismatch', error) as Extract<ExternalFulfillmentOutcome, { success: false }>), quantityMismatches: mismatches, ...(despatchedQuantities ? { despatchedQuantities: [...despatchedQuantities] } : {}) }
}

/**
 * ONE WARNING PER CHANGE, NOT ONE PER PASS. A held order is retried on every pass (about 96 a day), and each pass used to log the same WARNING. It is logged
 * when the standing refusal is first seen or its mismatches change; an unchanged standing row (the sweep records one per refusal) means it was logged already.
 * A failed read of the row logs (noise beats silence).
 */
async function logQuantityMismatchIfChanged(source: string, orderId: string, error: string, mismatches: DespatchQuantityMismatch[]): Promise<void> {
  let standingRowUnreadable = false
  try {
    const standing = await db.refusedAction.findFirst({
      where: { entityType: 'SALES_ORDER', entityId: orderId, action: 'WMS_DESPATCH_QUANTITY', resolvedAt: null },
      select: { intent: true },
    })
    const stored = (standing?.intent as { mismatches?: Array<{ sku?: unknown; wmsQty?: unknown; imsQty?: unknown }> } | null)?.mismatches
    if (Array.isArray(stored) && despatchQuantityMismatchKey(stored.map((entry) => ({ sku: String(entry.sku), wmsQty: Number(entry.wmsQty), imsQty: Number(entry.imsQty) }))) === despatchQuantityMismatchKey(mismatches)) return
  } catch {
    standingRowUnreadable = true
  }
  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: orderId,
    action: 'external_fulfillment_quantity_mismatch',
    tag: 'sync',
    level: 'WARNING',
    description: error,
    metadata: { source, mismatches, ...(standingRowUnreadable ? { standingRowUnreadable: true } : {}) },
    resolveUser: false,
  })
}

/**
 * THE SAME CHECK, READ-ONLY, FOR THE SWEEP: before it pushes any partial shipment of a split order, it asks whether the despatch will be held. Logs nothing,
 * changes nothing. Null: not held (no mismatch, or not comparable).
 */
export async function previewDespatchQuantityMismatch(
  source: string,
  orderId: string,
  quantities: ReadonlyArray<DespatchQuantity>,
): Promise<{ error: string; mismatches: DespatchQuantityMismatch[] } | null> {
  if (!isWmsConnectorId(source)) return null
  const order = await db.salesOrder.findUnique({ where: { id: orderId }, select: { externalOrderNumber: true, orderNumber: true } })
  const verdict = await findDespatchQuantityMismatch({ orderId, wmsWarehouseId: await wmsDespatchWarehouseId(orderId), wmsQuantities: quantities })
  if (verdict.status !== 'MISMATCH') return null
  return { error: quantityMismatchMessage(source, order?.externalOrderNumber ?? order?.orderNumber ?? orderId, verdict.mismatches), mismatches: verdict.mismatches }
}

/**
 * THE CHECK UNDER THE ORDER LOCK. Handed to the dispatch transaction as (part of) its fence, so the comparison is made on the shipment rows the transaction
 * itself will ship (an operator edit between the pre-check and the shipping is seen) and BEFORE any stock movement is written. `captured` receives the
 * mismatches so the caller can turn the refusal back into `despatch_quantity_mismatch`.
 */
const QUANTITY_FENCE_MARK = 'DESPATCH_QUANTITY_MISMATCH:'
function withQuantityFence(
  update: ExternalFulfillmentUpdate,
  orderId: string,
  wmsWarehouseId: string | null,
  captured: { mismatches: DespatchQuantityMismatch[] | null },
): ((tx: ShipmentServiceClient) => Promise<string | null>) | undefined {
  const inherited = update.storefrontAlreadyCompleted === true ? update.shipFence : undefined
  if (update.targetShipmentStatus !== 'SHIPPED' || !isWmsConnectorId(update.source) || update.despatchedQuantities === undefined) return inherited
  const quantities = update.despatchedQuantities
  return async (tx) => {
    const verdict = await findDespatchQuantityMismatch({ orderId, wmsWarehouseId, wmsQuantities: quantities }, tx as unknown as Pick<typeof db, 'shipment' | 'salesOrderLine'>)
    if (verdict.status === 'MISMATCH') {
      captured.mismatches = verdict.mismatches
      return `${QUANTITY_FENCE_MARK}${describeDespatchQuantityMismatch(verdict.mismatches)}`
    }
    return inherited ? inherited(tx) : null
  }
}

/** The warehouse a WMS despatch is evidence about: the one the warehouse order was pushed for, else the order's ship-from warehouse; null when neither is known. */
async function wmsDespatchWarehouseId(orderId: string): Promise<string | null> {
  const [link, order] = await Promise.all([
    db.wmsOrderPushLink.findUnique({ where: { orderId }, select: { pushWarehouseId: true } }),
    db.salesOrder.findUnique({ where: { id: orderId }, select: { shipFromWarehouseId: true } }),
  ])
  return link?.pushWarehouseId ?? order?.shipFromWarehouseId ?? null
}

/** The order's push link as a despatch needs it (scope mode, version, the warehouse pushed for, whether the part is settled or frozen). Null when there is none. */
type DespatchLink = { id: string; scopeMode: 'FULL' | 'MIXED' | null; scopeVersion: number; pushWarehouseId: string | null; despatchSettledAt: Date | null; scopeFrozenAt: Date | null; state: string }
type MixedDespatchLink = DespatchLink

async function readDespatchLink(orderId: string): Promise<DespatchLink | null> {
  const link = await db.wmsOrderPushLink.findUnique({
    where: { orderId },
    select: { id: true, scopeMode: true, scopeVersion: true, pushWarehouseId: true, despatchSettledAt: true, scopeFrozenAt: true, state: true },
  })
  return link ?? null
}

/**
 * A storefront (WooCommerce) 'completed' echo for a MIXED order whose warehouse part is still open (owner answer Q6). The warehouse's own despatch completes the
 * order; the storefront cannot, because applying it would ship the OTHER warehouse's shipments on the word of a status. It is ignored: nothing is shipped, the
 * refusal is permanent (the delivery is acknowledged) and the caller raises the exception row on Sync > Exceptions, cleared when the order is fulfilled.
 */
async function refuseCompletionEchoOnOpenMixedPart(update: ExternalFulfillmentUpdate, orderId: string, orderRef: string): Promise<ExternalFulfillmentOutcome> {
  const error = `${update.source} reported order ${orderRef} completed, but the order is split across warehouses and the warehouse's part has not been applied in IMS yet (it has not despatched, or its despatch is held on a mismatch that is listed under Exceptions), `
    + 'so the completion was ignored and no shipment was marked shipped. The warehouse despatch completes its part (a held one is cleared by shipping the warehouse\'s shipment in IMS by hand); ship the other warehouse\'s part in IMS when it leaves.'
  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: orderId,
    action: 'external_fulfillment_completion_echo_ignored',
    tag: 'sync',
    level: 'WARNING',
    description: error,
    metadata: { source: update.source },
    resolveUser: false,
  })
  return refuseExternalFulfillment('wms_part_open', error)
}

/**
 * THE SCOPED WAREHOUSE DESPATCH (mixed-warehouse scope, flag on, link MIXED). The warehouse despatched the part IMS sent it; only the warehouse's OWN shipments
 * are shipped and the other warehouses' are left exactly as they are.
 *
 *  - APPLIED ONCE PER SCOPE VERSION: an application row keyed by (link, scope version) is written in the same transaction that stamps the link settled, so a
 *    replayed despatch finds it and ships nothing, and a crash between the shipments and the row simply repeats (a shipped shipment is not shipped again).
 *  - EXACT MATCH OR NOTHING: the scope IMS would send now must carry the units that were sent, and the warehouse's open shipments must hold exactly the
 *    allocations in the warehouse. Otherwise the despatch is refused as `wms_scope_mismatch` (retryable, raised for a person, never counted as a connector
 *    failure): shipping a different set of goods than the warehouse picked would book the wrong stock and cost.
 *  - ALL OR NOTHING: the scope check is re-run under the order lock in the SAME transaction that ships every shipment of the part (see
 *    updateShipmentStatusesAtomically), so an allocation edit cannot land between the check and a shipment and a failure part-way ships nothing.
 *  - The order is promoted (and the storefront completed) only when EVERY shipment has shipped, exactly as for any partial despatch.
 */
async function applyScopedWmsDespatch(
  update: ExternalFulfillmentUpdate,
  order: ResolvedOrder,
  orderRef: string,
  link: MixedDespatchLink,
): Promise<ExternalFulfillmentOutcome> {
  const idempotencyKey = `${link.id}:${link.scopeVersion}`
  const alreadyApplied = !!link.despatchSettledAt
    || (await db.wmsDespatchApplication.findUnique({ where: { idempotencyKey }, select: { id: true } })) !== null
  if (alreadyApplied) return { success: true, noop: true }

  const mismatch = (why: string) => scopeMismatchRefusal(update, order.id, orderRef, why, link.scopeVersion)

  const wmsWarehouseId = link.pushWarehouseId
  if (!wmsWarehouseId) return mismatch('the warehouse order records no IMS warehouse')
  const { confirmAllocations, updateShipmentStatusesAtomically } = await import('@/app/actions/allocation')
  const checkPart = (client: unknown) => checkScopedPart(client as typeof db, order.id, link, wmsWarehouseId)

  // THE EARLY CHECK, outside any lock: it spares the lock (and the work below) for a part that is plainly wrong, and it is the only place shipments are created
  // when the order holds none yet. It decides NOTHING that matters: the same check is run again, under the order lock, in the transaction that ships.
  let early = await checkPart(db)
  if (early.kind === 'no_shipments') {
    const created = await confirmAllocations(order.id, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    if (!created.success) return refuseExternalFulfillment('shipment_creation_failed', created.error ?? 'Shipment creation failed')
    early = await checkPart(db)
  }
  // THE WAY OUT OF A MISMATCH: every shipment the warehouse holds in IMS is already shipped (by hand). There is nothing left to ship, so nothing can be
  // shipped twice; the despatch is recorded as applied and the link settles.
  if (early.kind === 'settled') return recordScopedApplication(db, link, idempotencyKey, [], update, order, orderRef)
  if (early.kind === 'mismatch') return mismatch(early.why)
  if (early.kind === 'no_shipments') return mismatch('the order holds no shipment for the warehouse')

  const shortfalls = await findExternalFulfillmentShortfall(order.id)
  if (shortfalls.length > 0) {
    const error = describeExternalFulfillmentShortfall(shortfalls)
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: order.id,
      action: 'external_fulfillment_short',
      tag: 'sync',
      level: 'WARNING',
      description: `${update.source} dispatch for order ${orderRef} was refused: the IMS shipment lines do not cover everything ordered`,
      metadata: { source: update.source, shortfalls },
      resolveUser: false,
    })
    return refuseExternalFulfillment('coverage_shortfall', error)
  }

  const quantityRefusal = await refuseOnDespatchQuantityMismatch(update, order.id, orderRef, wmsWarehouseId)
  if (quantityRefusal) return quantityRefusal

  // The units are compared AGAIN inside the dispatch transaction, under the order lock and before any stock movement (the pre-check above is not enough: an operator
  // edit between it and the shipping must be seen). The same fence as the unscoped path; it also carries the inherited verification fence.
  const quantityCaptured: { mismatches: DespatchQuantityMismatch[] | null } = { mismatches: null }
  const scopedFence = withQuantityFence(update, order.id, wmsWarehouseId, quantityCaptured)

  // ONE TRANSACTION for the scope check and EVERY shipment of the part (see updateShipmentStatusesAtomically): an allocation edit can no longer land between the
  // check and a shipment, and a failure at any shipment rolls the whole part back instead of leaving some of it shipped.
  const outcome = await updateShipmentStatusesAtomically(
    {
      orderId: order.id,
      warehouseId: wmsWarehouseId,
      prepare: async (tx) => {
        const check = await checkPart(tx)
        if (check.kind === 'mismatch') return { refusal: check.why }
        if (check.kind === 'no_shipments') return { refusal: 'the order holds no shipment for the warehouse any more' }
        if (check.kind === 'settled') return { steps: [] }
        return {
          steps: check.open.map((shipment, index) => {
            const tracking = update.tracking?.[index] ?? (update.tracking?.length === 1 ? update.tracking[0] : undefined)
            return {
              shipmentId: shipment.id,
              targets: statusesToApply(shipment.status as ExternalShipmentStatus, 'SHIPPED') as string[],
              ...(tracking ? { extra: { trackingNumber: tracking.trackingNumber, shippingService: tracking.shippingService ?? undefined } } : {}),
            }
          }),
        }
      },
      options: {
        completionAuthority: 'EXTERNAL',
        allowRecordWhenNotReady: true,
        // The completion job is enqueued WITH the order flip, which happens only when every shipment has shipped (see promoteOrderIfFulfilledInTx).
        storefrontCompletion: update.storefrontAlreadyCompleted !== true,
        skipStorefrontPush: update.storefrontAlreadyCompleted === true,
        ...(scopedFence ? { shipFence: scopedFence } : {}),
        deferStorefrontPartialEmail: true,
        ...(isWmsConnectorId(update.source) && update.despatchedAt ? { despatchedAt: update.despatchedAt } : {}),
      },
    },
    { internalBypassToken: INTERNAL_ACTION_BYPASS },
  )

  if (!outcome.success && outcome.stage === 'refused') return mismatch(outcome.reason)
  if (!outcome.success) {
    // The batch was rolled back as a whole: nothing was shipped, no stock moved, no e-mail judged.
    if (quantityCaptured.mismatches && outcome.error.startsWith(QUANTITY_FENCE_MARK)) {
      const error = quantityMismatchMessage(update.source, order.externalOrderNumber ?? order.orderNumber ?? order.id, quantityCaptured.mismatches)
      await logQuantityMismatchIfChanged(update.source, order.id, error, quantityCaptured.mismatches)
      return quantityMismatchOutcome(error, quantityCaptured.mismatches, update.despatchedQuantities)
    }
    // The snapshot holds the floor lock: not a failure, nothing to log; the next pass applies the whole part.
    if (outcome.error.startsWith(SNAPSHOT_RUNNING_MARK)) return refuseExternalFulfillment('snapshot_in_progress', outcome.error)
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: order.id,
      action: 'external_fulfillment_failed',
      tag: 'sync',
      level: 'WARNING',
      description: `${update.source} fulfillment update failed at ${outcome.target ?? 'SHIPPED'} for order ${orderRef}; nothing was shipped`,
      metadata: { source: update.source, shipmentId: outcome.shipmentId, target: outcome.target, error: outcome.error },
      resolveUser: false,
    })
    return refuseExternalFulfillment('shipment_status_transition_failed', outcome.error)
  }
  if (outcome.tailFailure) {
    // The part IS shipped (one transaction); only post-commit work failed (the fence refusing the order flip after the last shipment, a storefront push ...). The
    // retry finds every shipment shipped, settles the link and records the application. A failed batch judges NO partial e-mail (the order may still be PROCESSING
    // while the store / WMS reported it despatched; the dispatched e-mail follows the flip).
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: order.id,
      action: 'external_fulfillment_failed',
      tag: 'sync',
      level: 'WARNING',
      description: `${update.source} fulfillment update failed at ${outcome.tailFailure.target} for order ${orderRef}`,
      metadata: { source: update.source, shipmentId: outcome.tailFailure.shipmentId, target: outcome.tailFailure.target, error: outcome.tailFailure.error },
      resolveUser: false,
    })
    return refuseExternalFulfillment('shipment_status_transition_failed', outcome.tailFailure.error)
  }

  // The partial-shipment e-mail (storefront switch) is judged ONCE, after the whole batch is applied, never shipment by shipment (see queueStorefrontPartialShipmentEmailsAfterBatch).
  if (outcome.shipmentIds.length > 0) {
    const { queueStorefrontPartialShipmentEmailsAfterBatch } = await import('@/lib/storefront-customer-email')
    await queueStorefrontPartialShipmentEmailsAfterBatch(outcome.shipmentIds)
  }
  return recordScopedApplication(db, link, idempotencyKey, outcome.shipmentIds, update, order, orderRef)
}

type ScopedPartCheck =
  | { kind: 'mismatch'; why: string }
  | { kind: 'settled' }
  | { kind: 'no_shipments' }
  | { kind: 'ready'; open: Array<{ id: string; status: string }> }

/**
 * The scope checks of a scoped despatch, over whatever client it is given: the plain client for the early (lock-free) look, the dispatch transaction's client
 * for the one that counts. Reads only.
 */
async function checkScopedPart(client: typeof db, orderId: string, link: MixedDespatchLink, wmsWarehouseId: string): Promise<ScopedPartCheck> {
  const shipments = await client.shipment.findMany({
    where: { orderId },
    select: { id: true, status: true, warehouseId: true, lines: { select: { lineId: true, productId: true, qty: true } } },
    orderBy: { createdAt: 'asc' },
  })
  const wmsShipments = shipments.filter((shipment) => shipment.warehouseId === wmsWarehouseId)
  if (wmsShipments.length > 0 && wmsShipments.every((shipment) => shipment.status === 'SHIPPED')) return { kind: 'settled' }

  const [current, sentLines] = await Promise.all([
    loadMixedScopeForOrder(client, orderId, wmsWarehouseId),
    client.wmsOrderPushScopeLine.findMany({ where: { linkId: link.id, scopeVersion: link.scopeVersion }, select: { orderLineId: true, quantity: true } }),
  ])
  if (!current || current.mode !== 'MIXED') return { kind: 'mismatch', why: 'the order is no longer split the way it was when it was sent to the warehouse' }
  if (!sameScopeLines(sentLines.map((line) => ({ lineId: line.orderLineId, quantity: line.quantity.toString() })), current.lines.map((line) => ({ lineId: line.lineId, quantity: line.quantity })))) {
    return { kind: 'mismatch', why: 'the units IMS holds for the warehouse differ from the units it was sent' }
  }
  if (shipments.length === 0) return { kind: 'no_shipments' }

  const wmsAllocations = await client.orderAllocation.findMany({ where: { orderId, warehouseId: wmsWarehouseId }, select: { lineId: true, productId: true, qty: true } })
  const difference = warehouseShipmentsMatchAllocations(
    wmsShipments.flatMap((shipment) => shipment.lines.map((row) => ({ lineId: row.lineId, productId: row.productId, qty: row.qty.toString() }))),
    wmsAllocations.map((row) => ({ lineId: row.lineId, productId: row.productId, qty: row.qty.toString() })),
  )
  if (difference) return { kind: 'mismatch', why: difference }
  return { kind: 'ready', open: wmsShipments.filter((shipment) => shipment.status !== 'SHIPPED').map((shipment) => ({ id: shipment.id, status: String(shipment.status) })) }
}

/** Write the application row and settle the link in ONE transaction. A concurrent apply that wrote the row first is the outcome wanted (P2002 is a success). */
async function recordScopedApplication(
  client: typeof db,
  link: DespatchLink,
  idempotencyKey: string,
  shipmentIds: string[],
  update: ExternalFulfillmentUpdate,
  order: ResolvedOrder,
  orderRef: string,
): Promise<ExternalFulfillmentOutcome> {
  try {
    await client.$transaction(async (tx) => {
      await tx.wmsDespatchApplication.create({ data: { linkId: link.id, scopeVersion: link.scopeVersion, idempotencyKey, shipmentIds } })
      await tx.wmsOrderPushLink.update({ where: { id: link.id }, data: { despatchSettledAt: new Date() } })
    })
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== 'P2002') {
      return refuseExternalFulfillment('shipment_status_transition_failed', `The warehouse's part was shipped but the despatch could not be recorded; it will be retried: ${error instanceof Error ? error.message : 'unknown error'}`)
    }
  }
  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: order.id,
    action: 'external_fulfillment_applied',
    tag: 'sync',
    level: 'INFO',
    description: `Applied ${update.source} fulfillment update to SHIPPED for the warehouse's part of order ${orderRef} (${shipmentIds.length} shipment(s); other warehouses' shipments left open)`,
    metadata: { source: update.source, targetShipmentStatus: 'SHIPPED', shipmentsProcessed: shipmentIds.length, scoped: true, scopeVersion: link.scopeVersion },
    resolveUser: false,
  })
  return { success: true }
}

/** A scope mismatch: nothing is shipped, a person is told what actually clears it, and the despatch is retried. */
async function scopeMismatchRefusal(update: ExternalFulfillmentUpdate, orderId: string, orderRef: string, why: string, scopeVersion: number): Promise<ExternalFulfillmentOutcome> {
  const error = `${update.source} despatched order ${orderRef}, but ${why}. Nothing was shipped. To clear this, ship the warehouse's shipment(s) for the order in IMS by hand (the despatch then records itself), `
    + 'or reallocate the order so it matches what was sent to the warehouse; it is retried on every pass.'
  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: orderId,
    action: 'external_fulfillment_scope_mismatch',
    tag: 'sync',
    level: 'WARNING',
    description: error,
    metadata: { source: update.source, scopeVersion },
    resolveUser: false,
  })
  return refuseExternalFulfillment('wms_scope_mismatch', error)
}

/**
 * A warehouse despatch for a link that was NOT pushed as a part (single-warehouse, FULL or unscoped), flag on: it is refused while the link is frozen (a scope
 * change the warehouse could not take) or the order is now split, and a shipment of the warehouse is still open, because the warehouse was sent a different set of
 * goods than IMS now holds for it and shipping the rest would count units twice. Null: the ordinary path runs.
 */
async function guardUnscopedDespatch(update: ExternalFulfillmentUpdate, order: ResolvedOrder, orderRef: string, link: DespatchLink): Promise<ExternalFulfillmentOutcome | null> {
  const [shipments, orderRow] = await Promise.all([
    db.shipment.findMany({ where: { orderId: order.id }, select: { id: true, status: true, warehouseId: true } }),
    db.salesOrder.findUnique({ where: { id: order.id }, select: { shipFromWarehouseId: true } }),
  ])
  const wmsWarehouseId = link.pushWarehouseId ?? orderRow?.shipFromWarehouseId ?? null
  if (!wmsWarehouseId) return null
  const open = shipments.filter((shipment) => shipment.warehouseId === wmsWarehouseId && shipment.status !== 'SHIPPED')
  if (open.length === 0) return null
  const current = link.scopeFrozenAt ? null : await loadMixedScopeForOrder(db, order.id, wmsWarehouseId)
  if (!link.scopeFrozenAt && current?.mode === 'FULL') return null
  return scopeMismatchRefusal(update, order.id, orderRef, link.scopeFrozenAt ? 'a change to the order after it was sent could not be applied in the warehouse (it was already past New)' : 'the order is now split across warehouses although the warehouse was sent the whole order', link.scopeVersion)
}

/** Actions that say a parcel the warehouse may already have been told about was taken back from the order. */
const WITHDRAWN_DRAFT_ACTIONS = ['pending_shipments_retired', 'shipment_reopened_for_repack']

/**
 * A despatch that was ACCEPTED for an order with units cancelled before they were sent (a chargeback, a full refund without
 * a return, a full shop refund, which may return some units and cancel the rest, or any refund once a draft or parcel of the order was withdrawn). IMS booked no stock or cost for those units, so unless the warehouse's quantities show that only booked units
 * went, a person is asked to check. It never changes the outcome. Logged once per order.
 */
async function warnCancelledUnitsMayHaveLeft(update: ExternalFulfillmentUpdate): Promise<void> {
  const action = 'external_fulfillment_cancelled_units_check'
  const order = await lookUpExternalFulfillmentOrder(update.source, update.lookup)
  if (!order || 'unsupportedReason' in order) return
  // After a draft or parcel was withdrawn, a partial refund counts too: the warehouse may have sent what the old one held.
  const withdrawn = await db.activityLog.findFirst({ where: { entityType: 'SALES_ORDER', entityId: order.id, action: { in: WITHDRAWN_DRAFT_ACTIONS } }, select: { id: true } })
  const cancelled = await db.salesOrderRefundLine.findMany({
    where: {
      bookedUnshippedQty: { gt: 0 },
      refund: {
        orderId: order.id,
        deletedAt: null,
        OR: withdrawn ? undefined : [{ chargeback: true }, { returnWarehouseId: null, order: { refundStatus: 'FULL' } }, { externalRefundId: { not: null }, order: { refundStatus: 'FULL' } }],
      },
    },
    select: { salesOrderLineId: true, bookedUnshippedQty: true },
  })
  if (cancelled.length === 0) return
  const [lines, shipped] = await Promise.all([
    db.salesOrderLine.findMany({ where: { orderId: order.id }, select: { id: true, productId: true, sku: true, description: true, qty: true, fulfillmentRequirements: true, product: { select: { sku: true, name: true } } } }),
    db.shipmentLine.findMany({ where: { shipment: { orderId: order.id, status: 'SHIPPED' } }, select: { lineId: true, productId: true, qty: true } }),
  ])
  const graph = await loadFulfillmentProductGraph(db, lines.map((line) => line.productId).filter((id): id is string => !!id))
  const coverage = calculateCoverageByLine(
    new Map(lines.filter((line) => line.productId).map((line) => [line.id, lineFulfillmentRequirements(line, graph)
      .map((requirement) => ({ productId: requirement.productId, factor: requirement.factor.toNumber() }))])),
    shipped.map((row) => ({ lineId: row.lineId, productId: row.productId, qty: Number(row.qty) })),
  )
  const unbooked = lines.flatMap((line) => {
    const units = cancelled.filter((row) => row.salesOrderLineId === line.id).reduce((sum, row) => sum + Number(row.bookedUnshippedQty), 0)
    const qty = Math.min(units, Number(line.qty) - (coverage.get(line.id) ?? 0))
    return qty > 1e-6 ? [{ sku: line.sku || line.product?.sku || line.product?.name || line.description, qty: Math.round(qty * 10000) / 10000 }] : []
  })
  if (unbooked.length === 0) return
  // Proven only when the warehouse reports no more of anything than IMS booked from its warehouse.
  if (update.reportedQuantities?.length && await despatchReportedNoMoreThanBooked({ orderId: order.id, wmsWarehouseId: await wmsDespatchWarehouseId(order.id), wmsQuantities: update.reportedQuantities })) return
  if (await db.activityLog.findFirst({ where: { entityType: 'SALES_ORDER', entityId: order.id, action }, select: { id: true } })) return
  const units = unbooked.map((entry) => `${entry.qty} x ${entry.sku}`).join(', ')
  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: order.id,
    action,
    tag: 'sync',
    level: 'WARNING',
    description: `${update.source} reported order ${order.externalOrderNumber ?? order.orderNumber ?? order.id} despatched, but ${units} had been cancelled by a refund or chargeback before being sent, `
      + 'so IMS booked no stock movement or cost of goods sold for them. Check with the warehouse: did these units leave? If they did, correct the stock with a stock adjustment that removes them. If they did not, nothing needs doing.',
    metadata: { source: update.source, units: unbooked },
    resolveUser: false,
  })
}

export async function applyExternalFulfillmentUpdate(
  update: ExternalFulfillmentUpdate,
): Promise<ExternalFulfillmentOutcome> {
  const outcome = await applyExternalFulfillment(update)
  if (outcome.success && !('noop' in outcome && outcome.noop) && update.targetShipmentStatus === 'SHIPPED' && isWmsConnectorId(update.source)) {
    // The despatch is already applied: a failed check must not report it as refused.
    await warnCancelledUnitsMayHaveLeft(update).catch((error) => {
      console.error('[external-fulfillment] could not check the cancelled units of a despatched order', error)
    })
  }
  return outcome
}

async function applyExternalFulfillment(
  update: ExternalFulfillmentUpdate,
): Promise<ExternalFulfillmentOutcome> {
  const order = await lookUpExternalFulfillmentOrder(update.source, update.lookup)
  if (order && 'unsupportedReason' in order) {
    return refuseExternalFulfillment('order_lookup_connector_unsupported', order.unsupportedReason)
  }
  if (!order) {
    return refuseExternalFulfillment('order_not_found', 'Order not found for external fulfillment update')
  }

  // A STOREFRONT COMPLETION OF AN ORDER WITH NO LINES AT ALL. There is nothing to allocate or ship, and `hasNoPhysicalLines` leaves empty orders out on purpose
  // (an empty order must never become SHIPPED by itself), so it is refused here, before anything is allocated. A warehouse despatch is not refused here: it
  // keeps its ordinary path, where the failure is counted against the warehouse order and ends on Sync > Exceptions.
  if (update.targetShipmentStatus === 'SHIPPED' && !isWmsConnectorId(update.source)
    && (await db.salesOrderLine.count({ where: { orderId: order.id } })) === 0) {
    return refuseExternalFulfillment(
      'order_has_no_lines',
      `Order ${order.externalOrderNumber ?? order.orderNumber ?? order.id} has no lines in IMS, so there is nothing to ship and it was not marked shipped. `
      + 'Add the lines with Edit order on the order page, then update the order in the store to send the completion again (or fulfil it in IMS). '
      + 'If the order should not exist, cancel it.',
    )
  }

  const { autoAllocateOrder, confirmAllocations, updateShipmentStatus } = await import('@/app/actions/allocation')

  // A WAREHOUSE DESPATCH FOR AN ORDER IMS HAS NOT RELEASED (DRAFT / ON_HOLD / PENDING_PAYMENT). The goods have physically
  // left, so a despatch that can be recorded exactly is recorded (shipment, stock, FIFO, COGS) - but the order is left
  // as it is: not promoted, hold not cleared, no storefront completion. Allocating or creating shipments here would
  // finalise a draft or lift the hold as a side effect, so when the order has no shipment yet there is nothing IMS can
  // record without doing that, and the despatch is refused as an unreconciled despatch for an operator (the ordinary
  // stuck-despatch path: retried, then dead-lettered into the exception inbox with a bell notice).
  const orderNotReady = update.targetShipmentStatus === 'SHIPPED' && ORDER_STATUSES_NOT_READY_TO_DISPATCH.has(String(order.status))
  const orderRef = order.externalOrderNumber ?? order.orderNumber ?? order.id
  if (orderNotReady) {
    const existingShipments = await db.shipment.count({ where: { orderId: order.id } })
    if (order.status === 'DRAFT' || existingShipments === 0) {
      const error = `${update.source} despatched order ${orderRef} but IMS has not released it (${String(order.status)})`
        + ' and holds no shipment for it, so the despatch was not recorded. It is listed under Sync > Exceptions: finalise or release the order'
        + ' there first, then replay the despatch.'
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: order.id,
        action: 'external_fulfillment_order_not_ready',
        tag: 'sync',
        level: 'WARNING',
        description: error,
        metadata: { source: update.source, orderStatus: order.status, shipments: existingShipments },
        resolveUser: false,
      })
      return refuseExternalFulfillment('order_not_ready_to_ship', error)
    }
  }

  // MIXED-WAREHOUSE SCOPE. Driven by the link's own data (a link pushed as a part stays scoped even if the flag is later turned off); the flag only adds the
  // guard for links that were not pushed as a part. A link with no scope data (every link while the feature has never been on) reads nothing here.
  if (update.targetShipmentStatus === 'SHIPPED') {
    const despatchLink = await readDespatchLink(order.id)
    if (despatchLink) {
      const mixed = despatchLink.scopeMode === 'MIXED'
      if (isWmsConnectorId(update.source)) {
        // The warehouse's part was already applied (whatever the flag says): nothing to do, and nothing to record again.
        if (despatchLink.despatchSettledAt) return { success: true, noop: true }
        if (mixed) {
          if (orderNotReady) {
            // Fail closed: the scoped checks run on a released order only.
            return refuseExternalFulfillment('order_not_ready_to_ship', `${update.source} despatched order ${orderRef}, which is split across warehouses and is held in IMS (${String(order.status)}). Release the order, then the despatch is applied.`)
          }
          return applyScopedWmsDespatch(update, order, orderRef, despatchLink)
        }
        if (!orderNotReady && (await isMixedWarehousePushEnabled())) {
          const guarded = await guardUnscopedDespatch(update, order, orderRef, despatchLink)
          if (guarded) return guarded
        }
      } else if (mixed && !despatchLink.despatchSettledAt && (despatchLink.state === 'SYNCED' || despatchLink.state === 'MERGED')) {
        // Only while the warehouse still holds a live part: a held or cancelled warehouse order has no open part, so the storefront completion is the ordinary one.
        return refuseCompletionEchoOnOpenMixedPart(update, order.id, orderRef)
      }
    }
  }

  // o3d-hqvrp.78: the refusal comes BEFORE any side effect (allocation, shipment creation) for shipments that already exist.
  if (update.targetShipmentStatus === 'SHIPPED' && isWmsConnectorId(update.source)) {
    const existing = await db.shipment.findMany({ where: { orderId: order.id, status: { not: update.targetShipmentStatus } }, select: { id: true, warehouseId: true } })
    const refusedEarly = await refuseWmsForeignWarehouseShipments(update, order.id, orderRef, existing)
    if (refusedEarly) return refusedEarly
  }

  // The units are compared BEFORE any side effect too (auto-allocation, shipment creation): a standing mismatch is retried on every pass, and a retry must
  // change nothing. With no shipment yet there is nothing to compare (not comparable), and the later check runs once the shipments exist.
  if (update.targetShipmentStatus === 'SHIPPED' && update.despatchedQuantities !== undefined && isWmsConnectorId(update.source) && !orderNotReady) {
    const refusedBeforeSideEffects = await refuseOnDespatchQuantityMismatch(update, order.id, orderRef, await wmsDespatchWarehouseId(order.id))
    if (refusedBeforeSideEffects) return refusedBeforeSideEffects
  }

  const allocationCount = await db.orderAllocation.count({ where: { orderId: order.id } })
  // A storefront completion of an order with nothing physical on it (gift cards, services, fees): there is nothing to allocate or put in a shipment, so it goes
  // straight to the no-open-shipment reconciliation below, which moves the order to SHIPPED under the order lock.
  const nothingToShip = update.targetShipmentStatus === 'SHIPPED' && !orderNotReady && !isWmsConnectorId(update.source)
    && allocationCount === 0 && (await hasNoPhysicalLines(order.id))
  if (allocationCount === 0 && !orderNotReady && !nothingToShip) {
    const result = await autoAllocateOrder(order.id, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    if (!result.success) {
      return refuseExternalFulfillment('auto_allocation_failed', result.error ?? 'Auto-allocation failed')
    }
    if ((result.allocationCount ?? 0) === 0 && (result.unallocatedQty ?? 0) > 0) {
      // o3d-xnwu: this refusal produced literally no record until now — the WooCommerce caller
      // discarded the result and nothing was logged here either, so an order the store had marked
      // completed simply never became an IMS shipment and no surface said so.
      const error = `External fulfillment requires physical stock — order has ${result.unallocatedQty} unit(s) on backorder`
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: order.id,
        action: 'external_fulfillment_backordered',
        tag: 'sync',
        level: 'WARNING',
        description: `${update.source} dispatch for order ${order.externalOrderNumber ?? order.orderNumber ?? order.id} `
          + `was refused: IMS has no physical stock to consume for ${result.unallocatedQty} unit(s), so the `
          + 'order cannot be promoted to SHIPPED. It clears by itself once the stock is received.',
        metadata: { source: update.source, unallocatedQty: result.unallocatedQty },
        resolveUser: false,
      })
      return refuseExternalFulfillment('insufficient_physical_stock', error)
    }
  }

  const shipmentCount = await db.shipment.count({ where: { orderId: order.id } })
  if (shipmentCount === 0 && !orderNotReady && !nothingToShip) {
    const result = await confirmAllocations(order.id, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    if (!result.success) {
      return refuseExternalFulfillment('shipment_creation_failed', result.error ?? 'Shipment creation failed')
    }
  }

  // o3d-okbd: the shipments now exist (built above, or already present). Before driving them
  // to SHIPPED — the irreversible step that books stock movement and COGS and promotes the
  // order — check that they actually cover what was ordered. Refusing is the right answer
  // here rather than shipping short: the 3PL has already sent the goods, so there is no
  // outstanding remainder for a later shipment to carry, and a refused external update is
  // visible on the WMS exception path whereas a silent short promotion is visible nowhere.
  //
  // Only for SHIPPED. A PICKING/PACKED update is a progress report on an unfinished
  // dispatch; withholding it would just stall the order short of the check that matters.
  if (update.targetShipmentStatus === 'SHIPPED') {
    const shortfalls = await findExternalFulfillmentShortfall(order.id)
    if (shortfalls.length > 0) {
      const error = describeExternalFulfillmentShortfall(shortfalls)
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: order.id,
        action: 'external_fulfillment_short',
        tag: 'sync',
        level: 'WARNING',
        description: `${update.source} dispatch for order ${order.externalOrderNumber ?? order.orderNumber ?? order.id} `
          + 'was refused: the IMS shipment lines do not cover everything ordered, so accepting it '
          + 'would book less stock movement than left the warehouse',
        metadata: { source: update.source, shortfalls },
        resolveUser: false,
      })
      return refuseExternalFulfillment('coverage_shortfall', error)
    }
    if (update.despatchedQuantities !== undefined && isWmsConnectorId(update.source)) {
      const quantityRefusal = await refuseOnDespatchQuantityMismatch(update, order.id, orderRef, await wmsDespatchWarehouseId(order.id))
      if (quantityRefusal) return quantityRefusal
    }
  }

  const shipments = await db.shipment.findMany({
    where: { orderId: order.id, status: { not: update.targetShipmentStatus } },
    select: { id: true, status: true, warehouseId: true },
    orderBy: { createdAt: 'asc' },
  })
  // The units are compared AGAIN inside each dispatch transaction, under the order lock and before any stock movement (see withQuantityFence).
  const quantityCaptured: { mismatches: DespatchQuantityMismatch[] | null } = { mismatches: null }
  const quantityFence = update.targetShipmentStatus === 'SHIPPED' && update.despatchedQuantities !== undefined && isWmsConnectorId(update.source)
    ? withQuantityFence(update, order.id, await wmsDespatchWarehouseId(order.id), quantityCaptured)
    : (update.storefrontAlreadyCompleted === true ? update.shipFence : undefined)

  // o3d-hqvrp.78: re-checked here as well, because the allocation above may just have created shipments in another warehouse.
  const refusedForeign = await refuseWmsForeignWarehouseShipments(update, order.id, orderRef, shipments)
  if (refusedForeign) return refusedForeign

  // The unreleased status the dispatch transaction itself found under the order lock (set only when it recorded without promoting).
  let lockedNotReadyStatus: string | null = null
  // The partial-shipment e-mail (storefront switch) is judged ONCE, after the whole batch is applied, never shipment by shipment (see queueStorefrontPartialShipmentEmailsAfterBatch).
  const shippedInBatch: string[] = []
  const flushPartialEmails = async (): Promise<void> => {
    const { queueStorefrontPartialShipmentEmailsAfterBatch } = await import('@/lib/storefront-customer-email')
    await queueStorefrontPartialShipmentEmailsAfterBatch(shippedInBatch)
  }
  const discardPartialEmails = (): void => { shippedInBatch.length = 0 }
  for (let index = 0; index < shipments.length; index++) {
    const shipment = shipments[index]
    const transitions = statusesToApply(shipment.status as ExternalShipmentStatus, update.targetShipmentStatus)
    // Use matched tracking entry for this shipment; only fall back to the
    // first entry when the array has exactly one element (single tracking
    // number for all shipments). When there are multiple tracking entries
    // but fewer than shipments, leave unmatched shipments without tracking
    // rather than silently reusing an arbitrary entry.
    const tracking = update.tracking?.[index]
      ?? (update.tracking?.length === 1 ? update.tracking[0] : undefined)

    for (const target of transitions) {
      const result = await updateShipmentStatus(
        shipment.id,
        target,
        target === 'SHIPPED' && tracking
          ? {
              trackingNumber: tracking.trackingNumber,
              shippingService: tracking.shippingService ?? undefined,
            }
          : undefined,
        {
          internalBypassToken: INTERNAL_ACTION_BYPASS,
          // o3d-0i5y r2: THE EXTERNAL SYSTEM OWNS COMPLETION on this path, so IMS must not
          // re-derive it. Everything that reaches here has already decided the order is fulfilled
          // and is reporting it: the WooCommerce completion flow only runs on a WC order that went
          // to "completed" ("WooCommerce is treated as the dispatch authority for external
          // storefront orders"), and the WMS dispatch sweep only applies a dispatch once the WMS
          // says the order — or, for a split order, every one of its parts — has despatched
          // (`reconcileSplitOrder`).
          //
          // The shipment rows this function drives to SHIPPED are a projection of that decision,
          // not the evidence for it: they were auto-allocated and confirmed a few lines above from
          // whatever IMS stock happened to be on hand, so they can under-cover the ordered qty
          // while the 3PL shipped the lot. Letting the IMS shortfall check run over them would
          // hold the order out of SHIPPED, suppress the storefront completion push below (and the
          // customer despatch email it exists to fire), and raise a `shipped_short` WARNING on
          // every external dispatch. See `OrderCompletionAuthority`.
          completionAuthority: 'EXTERNAL',
          // The goods have already left: if the order is found unreleased UNDER THE ORDER LOCK the dispatch is recorded
          // without promotion (and reported back); if it was released meanwhile it promotes normally. The pre-read above
          // only decides whether IMS may allocate / create shipments, never whether the order is promoted.
          allowRecordWhenNotReady: true,
          // o3d-zvec.15: a WMS dispatch is the thing that completes the storefront order, so the
          // durable completion job is enqueued WITH the flip (tracking first, then the status; retried
          // by the cron; held for orders WooCommerce no longer has in flight). A storefront-sourced
          // completion must never push back, as it would only echo.
          storefrontCompletion: isWmsConnectorId(update.source) && update.storefrontAlreadyCompleted !== true,
          skipStorefrontPush: update.storefrontAlreadyCompleted === true,
          ...(quantityFence ? { shipFence: quantityFence } : {}),
          deferStorefrontPartialEmail: true,
          ...(isWmsConnectorId(update.source) && update.despatchedAt ? { despatchedAt: update.despatchedAt } : {}),
        },
      )

      if (!result.success && quantityCaptured.mismatches && result.error?.startsWith(QUANTITY_FENCE_MARK)) {
        // Caught under the order lock, before anything moved for this shipment: the same hold as the pre-check (an operator edit landed in between). ACCEPTED NARROW RACE: each shipment is its own transaction, so an edit landing between shipment 1's commit and shipment 2's fence leaves shipment 1 shipped and the order part-despatched (the hold is still reported); the pre-check above already covered every shipment of the order.
        discardPartialEmails()
        const error = quantityMismatchMessage(update.source, order.externalOrderNumber ?? order.orderNumber ?? order.id, quantityCaptured.mismatches)
        await logQuantityMismatchIfChanged(update.source, order.id, error, quantityCaptured.mismatches)
        return quantityMismatchOutcome(error, quantityCaptured.mismatches, update.despatchedQuantities)
      }
      if (!result.success && result.error?.startsWith(SNAPSHOT_RUNNING_MARK)) {
        // Refused before anything moved (the snapshot holds the floor lock): not a failure, nothing to log; the next pass applies it.
        discardPartialEmails()
        return refuseExternalFulfillment('snapshot_in_progress', result.error)
      }
      if (result.success && result.despatchedWhileNotReady) lockedNotReadyStatus = result.despatchedWhileNotReady
      if (result.success && target === 'SHIPPED') shippedInBatch.push(shipment.id)

      if (!result.success) {
        // A failed batch judges NO partial e-mail (see the first loop: accepted limit, a lost partial is safer than a false one).
        discardPartialEmails()
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: order.id,
          action: 'external_fulfillment_failed',
          tag: 'sync',
          level: 'WARNING',
          description: `${update.source} fulfillment update failed at ${target} for order ${order.externalOrderNumber ?? order.orderNumber ?? order.id}`,
          metadata: { source: update.source, shipmentId: shipment.id, target, error: result.error },
          resolveUser: false,
        })
        return refuseExternalFulfillment(
          'shipment_status_transition_failed',
          result.error ?? `Failed to update shipment to ${target}`,
        )
      }
    }
  }

  // The shipments this warehouse despatch accounts for are recorded against the link (one application per shipment), so that "what the warehouse was sent has
  // been despatched" can later be proven from the warehouse's own despatches and not from any shipment that happens to sit in the same IMS warehouse. Additive and
  // best effort: a failed write never fails the despatch (the close of an order then simply keeps refusing), and a re-poll repairs a record that is missing.
  if (update.targetShipmentStatus === 'SHIPPED' && isWmsConnectorId(update.source)) {
    await recordWholeOrderDespatchApplications(db, order.id, [...shippedInBatch], update.despatchExternalOrderId ?? null)
  }

  // The whole batch is applied: only now is "the order still owes more" a fact (an order that reached SHIPPED in the batch gets the dispatched e-mail, not a partial one).
  await flushPartialEmails()

  // RETRY OF A COMPLETION THAT LEFT THE ORDER UNFLIPPED. Every shipment may already be SHIPPED while the order itself was not
  // promoted: a verification fence refused at the order flip after the shipment committed, or (SHP-H1) the promotion failed or
  // was interrupted after the dispatch had committed. No shipment is left to transition, so `updateShipmentStatus` (the only
  // other place the order is reconciled) is never reached: reconcile the order here instead, under the order lock and with the
  // FRESH fence when there is one, with no shipment transition and no stock work. Success is reported only once the order is
  // flipped or already complete; a refusal is an apply error and the next sweep tries again. This applies to the unfenced WMS
  // path too: it used to log success on every tick for an order that never reached SHIPPED.
  if (update.targetShipmentStatus === 'SHIPPED' && shipments.length === 0 && !orderNotReady) {
    const { reconcileOrderAfterShipment } = await import('@/lib/domain/sales/shipment-service')
    const fencedRetry = update.storefrontAlreadyCompleted === true && !!update.shipFence
    const reconciliation = await reconcileOrderAfterShipment(db, { orderId: order.id }, undefined, {
      completionAuthority: 'EXTERNAL',
      // The durable storefront-completion job is enqueued WITH the flip, exactly as the first dispatch would have done.
      storefrontCompletion: !fencedRetry && isWmsConnectorId(update.source) && update.storefrontAlreadyCompleted !== true,
      ...(fencedRetry && update.shipFence ? { fence: update.shipFence } : {}),
      skipStorefrontPush: update.storefrontAlreadyCompleted === true,
    })
    if (reconciliation.fenceRefused) {
      return refuseExternalFulfillment('shipment_status_transition_failed', reconciliation.fenceRefused)
    }
    if (reconciliation.orderReachedShipped !== true) {
      // Not flipped by this call: it must already BE shipped or complete. An order that became CANCELLED (or any other status that cannot
      // be shipped) between selection and this retry is a mismatch to surface, never a recorded success.
      const current = await db.salesOrder.findUnique({ where: { id: order.id }, select: { status: true } })
      if (!current || !['SHIPPED', 'COMPLETED', 'DELIVERED'].includes(String(current.status))) {
        return refuseExternalFulfillment(
          'shipment_status_transition_failed',
          `The order could not be completed after verification: it is ${current ? String(current.status) : 'missing'}, not shipped`,
        )
      }
    }
  }

  // Which status to review: the one the dispatch transaction found under the lock, else (a retry with nothing left to
  // transition) the pre-read one.
  const reviewStatus = lockedNotReadyStatus ?? (orderNotReady && shipments.length === 0 ? String(order.status) : null)
  if (reviewStatus) {
    // The review event is ENSURED, not just written: this runs after the despatch committed, so a crash between the
    // commit and the notice would otherwise leave the retry (no open shipment left) reporting a quiet success with
    // nobody told. The marker is the activity row, written LAST and ONLY once every notice has persisted; the retry
    // raises the event again unless the row exists.
    const alreadyRaised = lockedNotReadyStatus === null
      ? await db.activityLog.findFirst({
        where: { entityType: 'SALES_ORDER', entityId: order.id, action: NOT_READY_DESPATCH_ACTION },
        select: { id: true },
      })
      : null
    if (!alreadyRaised) {
      const notice = `${update.source} despatched order ${orderRef} while IMS holds it as ${reviewStatus}. The despatch, stock and`
        + ' cost have been recorded, but the order has NOT been marked shipped, its status is unchanged and no completion was sent to the'
        + ' storefront. Review the order: finalise or release it, then set it to Shipped if it should be closed.'
      let noticesPersisted = false
      try {
        const { notifyPersisted } = await import('@/lib/notifications')
        const admins = await db.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } })
        const persisted = await Promise.all(admins.map((admin) => notifyPersisted({
          userId: admin.id,
          type: 'error',
          title: 'Despatch on an order that is not ready to ship',
          message: notice,
          actionUrl: `/sales/${order.id}`,
        })))
        // With no active admin there is nobody to tell: `[].every(Boolean)` is true, so require at least one persisted notice.
        noticesPersisted = persisted.length > 0 && persisted.every(Boolean)
      } catch (noticeError) {
        console.error('[external-fulfillment] not-ready despatch notice failed:', noticeError)
      }
      const markerPersisted = noticesPersisted && await logActivityPersisted({
        entityType: 'SALES_ORDER',
        entityId: order.id,
        action: NOT_READY_DESPATCH_ACTION,
        tag: 'sync',
        level: 'WARNING',
        description: notice,
        metadata: { source: update.source, orderStatus: reviewStatus, shipmentsProcessed: shipments.length },
        resolveUser: false,
      })
      if (!markerPersisted) {
        // The despatch itself is recorded; only the review event is not. Retryable: the next tick finds nothing left to ship
        // and raises the event again (no marker exists).
        return refuseExternalFulfillment(
          'despatch_review_not_recorded',
          'The despatch was recorded but the review notice for the not-ready order could not be saved (no active admin, or a notice/marker write failed); it will be retried',
        )
      }
    }
    return { success: true, despatchedWhileNotReady: reviewStatus }
  }

  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: order.id,
    action: 'external_fulfillment_applied',
    tag: 'sync',
    level: 'INFO',
    description: `Applied ${update.source} fulfillment update to ${update.targetShipmentStatus} for order ${order.externalOrderNumber ?? order.orderNumber ?? order.id}`,
    metadata: { source: update.source, targetShipmentStatus: update.targetShipmentStatus, shipmentsProcessed: shipments.length },
    resolveUser: false,
  })

  // The storefront completion for a WMS dispatch (SHIPPED -> WooCommerce "completed", which fires the
  // customer despatch email) is no longer pushed from here. It is a durable `woocommerce/order.complete`
  // job enqueued inside the transaction that flips the order (storefrontCompletion above), so a failed
  // push is retried instead of being lost for good (o3d-zvec.15).

  return { success: true }
}

/**
 * Record, against the order's whole-order push link, the shipments a warehouse despatch accounts for: the ones this call drove to SHIPPED (`drivenShipmentIds`)
 * and the ones already SHIPPED in the warehouse's own IMS warehouse since THIS warehouse order was created (a re-poll, or a crash after the shipment committed
 * but before its record was written, must repair a missing record). Every record carries the warehouse order whose despatch is being applied (`despatchExternalOrderId`, which must still be the link's current one): a re-push,
 * replay or adoption gives the link a new warehouse order, and the earlier one's records never count for it (see wmsSentScopeDespatched). The repair is bounded
 * by the last applied read-back of the current warehouse order's lines (WmsOrderPushItem, recreated on every applied amendment), not by when the link was claimed: a shipment from before the warehouse order
 * existed (hand-shipped, or the earlier warehouse order's), one in another warehouse, or one without a shipped time is not recorded; with no warehouse to scope
 * by, or no read-back of the order's lines, nothing is repaired (only the driven shipments are recorded). One idempotent upsert per shipment, each in its own
 * try/catch so one failure never skips the rest or fails the despatch (a concurrent writer's unique violation is the outcome wanted); a failure writes ONE
 * warning to the activity log. Nothing is recorded for an order with no link or a split (MIXED) link, whose scoped despatch writes its own application.
 */
export async function recordWholeOrderDespatchApplications(
  client: Pick<typeof db, 'wmsOrderPushLink' | 'shipment' | 'salesOrder' | 'wmsDespatchApplication' | 'wmsOrderPushItem'>,
  orderId: string,
  drivenShipmentIds: readonly string[],
  despatchExternalOrderId: string | null,
): Promise<void> {
  let link: { id: string; scopeVersion: number; externalOrderId: string }
  let already: string[] = []
  let failures = 0
  let firstError: unknown = null
  try {
    const row = await client.wmsOrderPushLink.findUnique({ where: { orderId }, select: { id: true, scopeVersion: true, scopeMode: true, externalOrderId: true, pushWarehouseId: true } })
    // No warehouse order on the link = no episode to record against.
    if (!row || row.scopeMode === 'MIXED' || !row.externalOrderId) return
    // The despatch being applied belongs to the warehouse order the caller read. If the link has moved on (re-push, replay, adoption) or the caller cannot say,
    // its shipments are NOT evidence for the link's current warehouse order: record nothing, and say so.
    if (!despatchExternalOrderId || despatchExternalOrderId !== row.externalOrderId) {
      await warnDespatchRecordFailed(orderId, 1, new Error(despatchExternalOrderId ? 'the push link moved to another warehouse order while the despatch was applied' : 'the despatch did not say which warehouse order it came from'))
      return
    }
    link = { id: row.id, scopeVersion: row.scopeVersion, externalOrderId: despatchExternalOrderId }
    try {
      const orderRow = await client.salesOrder.findUnique({ where: { id: orderId }, select: { shipFromWarehouseId: true } })
      const warehouseId = row.pushWarehouseId ?? orderRow?.shipFromWarehouseId ?? null
      const episode = await client.wmsOrderPushItem.aggregate({ where: { linkId: row.id, externalOrderId: row.externalOrderId }, _min: { createdAt: true } })
      const episodeStart = episode._min.createdAt ?? null
      if (warehouseId && episodeStart) {
        const rows = await client.shipment.findMany({
          where: { orderId, status: 'SHIPPED', id: { notIn: [...drivenShipmentIds] }, shippedAt: { gte: episodeStart }, warehouseId },
          select: { id: true },
        })
        already = rows.map((shipment) => shipment.id)
      }
    } catch (readError) {
      console.error('[external-fulfillment] could not read the already-shipped shipments to record against the link:', readError)
      failures += 1
      firstError ??= readError
    }
  } catch (readError) {
    console.error('[external-fulfillment] could not read the push link to record the warehouse despatch against:', readError)
    await warnDespatchRecordFailed(orderId, 1, readError)
    return
  }
  const candidates = [...new Set([...drivenShipmentIds, ...already])]
  for (const shipmentId of candidates) {
    const idempotencyKey = `${link.id}:shipment:${shipmentId}`
    try {
      await client.wmsDespatchApplication.upsert({
        where: { idempotencyKey },
        create: { linkId: link.id, scopeVersion: link.scopeVersion, idempotencyKey, shipmentIds: [shipmentId], externalOrderId: link.externalOrderId },
        // A re-record re-stamps the row (a pre-column row, or one the earlier warehouse order wrote for a shipment this despatch now accounts for); a pre-column row with no read-back items to bound the repair is never re-recorded.
        update: { externalOrderId: link.externalOrderId },
      })
    } catch (recordError) {
      if ((recordError as { code?: string } | null)?.code === 'P2002') continue
      console.error('[external-fulfillment] could not record the warehouse despatch of a shipment against its link:', recordError)
      failures += 1
      firstError ??= recordError
    }
  }
  if (failures > 0) await warnDespatchRecordFailed(orderId, failures, firstError)
}

/** One WARNING per despatch whose record could not be written in full: the order's no-refund close keeps refusing until a later poll writes it, and the operator should know why. */
async function warnDespatchRecordFailed(orderId: string, failures: number, error: unknown): Promise<void> {
  try {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'wms_despatch_record_failed',
      tag: 'sync',
      level: 'WARNING',
      description: `The warehouse despatch was applied but ${failures} part(s) of its record against the push link could not be written; closing the order without a refund keeps refusing until the next poll of the warehouse writes it`,
      metadata: { failures, error: error instanceof Error ? error.message : 'unknown error' },
      resolveUser: false,
    })
  } catch (logError) {
    console.error('[external-fulfillment] could not log the failed despatch record:', logError)
  }
}
