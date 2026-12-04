import type { Prisma } from '@/app/generated/prisma/client'
import { findOrderWarehouseShadowRecords, warehouseCreateObligationUnrecorded } from '@/lib/connectors/wms/producer-seam'
import { wmsSentScopeDespatched } from '@/lib/domain/sales/allocation-service'
import { assessWarehouseOrderFinished } from '@/lib/domain/sales/no-refund-close'
import { planCompletedOrderLeftovers, type CompletedOrderLeftoverPlan } from '@/lib/domain/sales/completed-order-leftovers'

const THEN_DO = 'try again here'

/**
 * "Could the warehouse still pick goods for this order?" ONE predicate for the whole completed-order release (drafts AND allocation).
 * Null = no: there is no warehouse order and no create was ever dispatched, or the warehouse order is proven finished (the repo's own rule,
 * `assessWarehouseOrderFinished`: cancelled there, a push that provably created nothing, or SYNCED / MERGED with everything sent despatched and applied).
 * Otherwise (an order still open there, a create in flight or of unknown outcome, held or dead-lettered with an order that may exist, an unfinished
 * despatch, a changed scope, or no link at all while the warehouse writes are held and a create may have been made elsewhere) a refusal text.
 */
export async function warehouseMayStillPickRefusal(client: Prisma.TransactionClient, orderId: string): Promise<string | null> {
  const link = await client.wmsOrderPushLink.findUnique({
    where: { orderId },
    select: {
      id: true, state: true, externalOrderId: true, attempts: true, pushedAt: true, despatchSettledAt: true, sentLineSkus: true,
      scopeMode: true, scopeVersion: true, pushWarehouseId: true, scopeDirtyAt: true, scopeFrozenAt: true,
      scopeLines: { select: { scopeVersion: true, orderLineId: true, quantity: true } },
    },
  })
  if (!link) {
    const shadows = await findOrderWarehouseShadowRecords(client, orderId)
    if (shadows.length > 0 || await warehouseCreateObligationUnrecorded(client as never, orderId)) {
      return 'IMS holds no warehouse push record for this order, but warehouse writes are held on this installation and a warehouse order may have been created elsewhere. Check the warehouse for it first; nothing was changed.'
    }
    return null
  }
  const sentScopeDespatched = await wmsSentScopeDespatched(client, link, orderId)
  const verdict = assessWarehouseOrderFinished({
    state: link.state,
    externalOrderId: link.externalOrderId,
    attempts: link.attempts,
    pushedAt: link.pushedAt,
    despatchSettledAt: link.despatchSettledAt,
    scopeOpen: link.scopeDirtyAt !== null || link.scopeFrozenAt !== null,
    sentScopeDespatched,
  }, THEN_DO)
  return verdict.eligible ? null : `The warehouse could still pick goods for this order, so nothing was changed. ${verdict.reason}`
}

/** Reads the order's rows and plans. Run inside the order-locked transaction (the action) or a transaction of its own (the preview). */
export async function loadCompletedOrderLeftoverPlan(client: Prisma.TransactionClient, orderId: string): Promise<CompletedOrderLeftoverPlan> {
  const [allocations, shipments] = await Promise.all([
    client.orderAllocation.findMany({ where: { orderId }, select: { id: true, lineId: true, productId: true, warehouseId: true, qty: true } }),
    client.shipment.findMany({
      where: { orderId },
      select: { id: true, status: true, warehouseId: true, trackingNumber: true, shippingService: true, lines: { select: { lineId: true, productId: true, qty: true } } },
    }),
  ])
  const plan = planCompletedOrderLeftovers({
    allocations,
    shipments: shipments.map((shipment) => ({ ...shipment, status: String(shipment.status) })),
    warehouseRefusal: null,
  })
  // Asked only when there is something to change: an order with nothing left stays a no-op whatever the warehouse says.
  if (plan.drafts.length === 0 && plan.releases.length === 0) return plan
  return { ...plan, warehouseRefusal: await warehouseMayStillPickRefusal(client, orderId) }
}
