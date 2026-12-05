import type { Prisma } from '@/app/generated/prisma/client'
import { findOrderWarehouseShadowRecords, warehouseCreateObligationUnrecorded } from '@/lib/connectors/wms/producer-seam'
import { planUnshippedTrimForOrder, wmsSentScopeDespatched } from '@/lib/domain/sales/allocation-service'
import { assessWarehouseOrderFinished } from '@/lib/domain/sales/no-refund-close'
import { planCompletedOrderLeftovers, type CompletedOrderLeftoverPlan } from '@/lib/domain/sales/completed-order-leftovers'

const THEN_DO = 'try again here'

/** Exported for the tests and the help text: the one message for a warehouse link that carries no record of the lines it was sent. */
export const NO_SENT_RECORD_REFUSAL = 'The warehouse could still pick goods for this order, so nothing was changed. IMS has no record of which lines were sent to the warehouse for this order '
  + '(its warehouse link was created before IMS kept that record, or the record was cleared), so it cannot show that everything sent was despatched, and there is no override for this here. '
  + 'Check in the warehouse system: if its order for this one is cancelled, cancel the warehouse push on this order (so the link shows Cancelled) and try again here; if it is fully despatched, '
  + 'ask an engineer to record the lines that were sent on the link (or re-push the order), then try again. Do not discard the draft or release the allocation by hand while the warehouse may still pick.'

export type WarehouseMayStillPick = { refusal: string; acknowledgeable: boolean }

/**
 * "Could the warehouse still pick goods for this order?" ONE predicate for the whole completed-order release (drafts AND allocation); the order is
 * COMPLETED. Null = no: there is no warehouse order and no create was ever dispatched, or the warehouse order is proven finished.
 *
 * FINISHED (this action's own rule; `assessWarehouseOrderFinished` is shared with the no-refund close, whose behaviour is unchanged): CANCELLED there,
 * a push that provably created nothing, or SYNCED / MERGED with everything that was sent despatched and applied (`wmsSentScopeDespatched`) and nothing
 * pending for the link. `scopeDirtyAt` is IGNORED for a non-mixed link: every shipment writer (a despatch included) sets it, only the amend pass clears
 * it, and that pass never selects a non-mixed link once the order is out of PROCESSING / ALLOCATED, so on a completed order it is permanently set
 * and means nothing. It is NOT ignored for a MIXED link, which the amend pass still examines after the order has shipped. "Pending" is: an amend
 * lease still live (an amend or push is in flight), a line snapshot marked unsafe (an amend whose outcome is not known), or a frozen scope (a change
 * the warehouse refused, escalated to a person).
 *
 * No link at all: a shadow record or an unrecorded create obligation while warehouse writes are held means another writer may have created the
 * warehouse order. That refusal alone can be acknowledged by an operator who has checked the warehouse system (`acknowledgeable`); a refusal that
 * rests on an IMS link state never can.
 */
export async function warehouseMayStillPickRefusal(client: Prisma.TransactionClient, orderId: string, now: Date = new Date()): Promise<WarehouseMayStillPick | null> {
  const link = await client.wmsOrderPushLink.findUnique({
    where: { orderId },
    select: {
      id: true, state: true, externalOrderId: true, dispatchedCallFloor: true, pushedAt: true, despatchSettledAt: true, sentLineSkus: true,
      scopeMode: true, scopeVersion: true, pushWarehouseId: true, scopeDirtyAt: true, scopeFrozenAt: true,
      amendLeaseOwner: true, amendLeaseExpiresAt: true, lineSnapshotUnsafeAt: true,
      scopeLines: { select: { scopeVersion: true, orderLineId: true, quantity: true } },
    },
  })
  if (!link) {
    const shadows = await findOrderWarehouseShadowRecords(client, orderId)
    if (shadows.length > 0 || await warehouseCreateObligationUnrecorded(client as never, orderId)) {
      return {
        acknowledgeable: true,
        refusal: 'IMS holds no warehouse push record for this order, but warehouse writes are held on this installation, so another writer (the store plugin) may have created a warehouse order for it that IMS cannot see. '
          + 'Check the warehouse system. If its order for this one is fully despatched or cancelled, confirm that below to go ahead; otherwise nothing is changed.',
      }
    }
    return null
  }
  const sentScopeDespatched = await wmsSentScopeDespatched(client, link, orderId)
  const mixed = link.scopeMode === 'MIXED'
  // A whole-order link bound to a warehouse order with NO record of what was sent (made before IMS recorded it, adopted by hand, or its record cleared): nothing can show
  // that everything sent was despatched, so it can never pass the finished test and has no acknowledgement. Say so plainly instead of the generic refusal.
  const recordedLines = link.sentLineSkus && typeof link.sentLineSkus === 'object' ? Object.keys(link.sentLineSkus as Record<string, unknown>).length : 0
  if (!mixed && (link.state === 'SYNCED' || link.state === 'MERGED') && link.externalOrderId && recordedLines === 0) return { acknowledgeable: false, refusal: NO_SENT_RECORD_REFUSAL }
  const amendPending = (link.amendLeaseOwner !== null && link.amendLeaseExpiresAt !== null && link.amendLeaseExpiresAt > now)
    || link.lineSnapshotUnsafeAt !== null
    || link.scopeFrozenAt !== null
  const verdict = assessWarehouseOrderFinished({
    state: link.state,
    externalOrderId: link.externalOrderId,
    dispatchedCallFloor: link.dispatchedCallFloor,
    pushedAt: link.pushedAt,
    despatchSettledAt: link.despatchSettledAt,
    scopeOpen: amendPending || (mixed && link.scopeDirtyAt !== null),
    sentScopeDespatched,
  }, THEN_DO)
  return verdict.eligible ? null : { acknowledgeable: false, refusal: `The warehouse could still pick goods for this order, so nothing was changed. ${verdict.reason}` }
}

/** Reads the order's rows and plans. Run inside the order-locked transaction (the action) or a transaction of its own (the preview). */
export async function loadCompletedOrderLeftoverPlan(client: Prisma.TransactionClient, orderId: string): Promise<CompletedOrderLeftoverPlan> {
  const [allocations, shipments] = await Promise.all([
    client.orderAllocation.findMany({ where: { orderId }, orderBy: { id: 'asc' }, select: { id: true, lineId: true, productId: true, warehouseId: true, qty: true } }),
    client.shipment.findMany({
      where: { orderId },
      orderBy: { id: 'asc' },
      select: { id: true, status: true, warehouseId: true, trackingNumber: true, shippingService: true, lines: { select: { lineId: true, productId: true, qty: true } } },
    }),
  ])
  const { steps: trimSteps } = await planUnshippedTrimForOrder(client, orderId, true, true)
  const plan = planCompletedOrderLeftovers({
    allocations,
    trimSteps,
    shipments: shipments.map((shipment) => ({ ...shipment, status: String(shipment.status) })),
    warehouseRefusal: null,
  })
  // Asked only when there is something to change: an order with nothing left stays a no-op whatever the warehouse says.
  if (plan.drafts.length === 0 && plan.releases.length === 0) return plan
  const warehouse = await warehouseMayStillPickRefusal(client, orderId)
  return { ...plan, warehouseRefusal: warehouse?.refusal ?? null, warehouseAcknowledgeable: Boolean(warehouse?.acknowledgeable) }
}
