import type { Prisma } from '@/app/generated/prisma/client'
import { provesNoRemoteWmsCall } from '@/lib/domain/wms/order-push-sweep'
import {
  EMPTY_WAREHOUSE_SUMMARY, defaultSystemVerdicts, identityFreeOrderToken,
  type ErasureExternalSystem, type ErasureSystemVerdict, type StorefrontVerdict, type ErasureTrigger, type ErasureWarehouseSummary,
} from './erasure-record'

/**
 * THE WAREHOUSE'S COPY OF AN ERASED ORDER, enumerated at erasure (IMS only: nothing is written to the warehouse).
 *
 * The warehouse exposes no erase endpoint, and the only way to change an order is a whole-order replace that IMS refuses unless the order is still new. An erasure
 * therefore never becomes an outbound write (the push guard in lib/domain/wms/order-push-sweep.ts refuses an erased order, create and amend alike). What IMS can
 * do is be honest about what remains: for each of the subject's orders with a warehouse link it records whether the order is
 *   - despatched (the order is SHIPPED, COMPLETED or DELIVERED, which IMS reaches only when everything has gone): the warehouse has the person's data and cannot be made to erase it;
 *   - open (pushed, not wholly despatched, not cancelled: a pending shipment or a partial dispatch is still open): the person's name and address are still on a live warehouse order. NOT propagated by owner ruling (no write
 *     to the live warehouse): an operator handles each by hand, so each is listed and the operator is told at once;
 *   - ambiguous (no warehouse order id, but a create was attempted): the order may exist in the warehouse; listed for the operator to verify;
 *   - cancelled and CONFIRMED by the warehouse (the cancel's audit row says CANCELLED), or provably never sent (the push code's own no-remote-call proof): nothing to hand-handle.
 *   A cancelled link without that confirmation (the warehouse answered NOT_FOUND, or no evidence is kept) is ambiguous too.
 * A link parked MERGED means the warehouse merged the order into another and the data lives on under the combined order; it is counted as well.
 */
/** One listed order: the warehouse order number only if it is a plain identity-free token (see identityFreeOrderToken); otherwise it is withheld. */
function listed(orderId: string, number: string | null | undefined): { orderId: string; warehouseOrderNumber: string | null; numberWithheld?: boolean } {
  if (number === null || number === undefined || number === '') return { orderId, warehouseOrderNumber: null }
  const token = identityFreeOrderToken(number)
  return token ? { orderId, warehouseOrderNumber: token } : { orderId, warehouseOrderNumber: null, numberWithheld: true }
}

const DESPATCHED_ORDER_STATUSES = new Set(['SHIPPED', 'COMPLETED', 'DELIVERED'])

export async function summariseWarehouseOrdersInTx(
  tx: Pick<Prisma.TransactionClient, 'wmsOrderPushLink' | 'salesOrder' | 'wmsMutationEvent' | 'wmsOrderDiscrepancy'>,
  orderIds: string[],
): Promise<ErasureWarehouseSummary> {
  const out: ErasureWarehouseSummary = { ...EMPTY_WAREHOUSE_SUMMARY, openOrders: [], ambiguousOrders: [] }
  if (orderIds.length === 0) return out
  const links = await tx.wmsOrderPushLink.findMany({
    where: { orderId: { in: orderIds } },
    select: { orderId: true, state: true, externalOrderId: true, externalOrderNumber: true, dispatchedCallFloor: true, pushedAt: true },
    orderBy: { orderId: 'asc' },
  })
  if (links.length === 0) return out
  const orders = await tx.salesOrder.findMany({ where: { id: { in: links.map((l) => l.orderId) } }, select: { id: true, status: true } })
  const byId = new Map(orders.map((o) => [o.id, o]))
  const cancelledIds = links.filter((l) => l.state === 'CANCELLED' && l.externalOrderId).map((l) => l.orderId)
  const confirmedCancels = new Set<string>()
  if (cancelledIds.length > 0) {
    const events = await tx.wmsMutationEvent.findMany({ where: { entityType: 'SALES_ORDER', entityId: { in: cancelledIds }, action: 'order_cancel', outcome: 'SUCCEEDED' }, select: { entityId: true, after: true } })
    // A later reconcile can find the cancelled order STILL ACTIVE in the warehouse (a split part included): an open ACTIVE_AFTER_CANCEL discrepancy overrides an
    // earlier successful cancellation, which is then not proof of anything. (NOT_PUSHED and MISSING_IN_WMS say the order is not there, not that it is still live.)
    const active = new Set((await tx.wmsOrderDiscrepancy.findMany({ where: { orderId: { in: cancelledIds }, category: 'ACTIVE_AFTER_CANCEL', status: { not: 'RESOLVED' } }, select: { orderId: true } })).map((d) => d.orderId))
    for (const e of events) {
      if (e.entityId && active.has(e.entityId)) continue
      const after = e.after as { wmsCancelStatus?: unknown } | null
      if (e.entityId && after && typeof after === 'object' && after.wmsCancelStatus === 'CANCELLED') confirmedCancels.add(e.entityId)
    }
  }
  for (const link of links) {
    if (!link.externalOrderId) {
      // No warehouse order id is recorded. That is NOT proof nothing is held there: a create is claimed immediately before the remote call, and a call that succeeded
      // but whose answer was lost leaves a warehouse order with no id here; a replay clears the attempt columns and old links have no claim history. The ONLY proof
      // IMS accepts is the push code's own no-remote-call predicate (the one its hard-delete guard uses); every other link without an id is ambiguous.
      if (provesNoRemoteWmsCall({ state: link.state, dispatchedCallFloor: link.dispatchedCallFloor, pushedAt: link.pushedAt, externalOrderId: link.externalOrderId })) out.notPushed += 1
      else { out.ambiguous += 1; out.ambiguousOrders.push(listed(link.orderId, null)) }
      continue
    }
    out.linkedOrders += 1
    if (link.state === 'MERGED') out.merged += 1
    const order = byId.get(link.orderId)
    if (link.state === 'CANCELLED') {
      // CANCELLED is set both when the warehouse CONFIRMS the cancellation and when it merely answers NOT_FOUND (a lookup result, not a fact about the order), and the
      // link keeps `cancelledAt` for both. The only retained evidence is the audit row the cancel wrote (wmsCancelStatus). Confirmed -> closed; anything else, or no
      // evidence, is ambiguous and listed for verification.
      if (confirmedCancels.has(link.orderId)) { out.cancelled += 1; continue }
      out.ambiguous += 1; out.ambiguousOrders.push(listed(link.orderId, link.externalOrderNumber))
      continue
    }
    // DESPATCHED means the whole order has gone: the order status reaches SHIPPED only when every shipment has (a partial dispatch leaves the order before SHIPPED),
    // so a pending, picking or packed shipment, and a partly shipped order, are still OPEN: the undespatched part is a live warehouse order holding the details.
    if (order && DESPATCHED_ORDER_STATUSES.has(order.status)) { out.despatched += 1; continue }
    out.open += 1
    out.openOrders.push(listed(link.orderId, link.externalOrderNumber))
  }
  return out
}

/** The verdict of each external system, from what the erasure found. */
export function decideSystemVerdicts(input: { trigger: ErasureTrigger; warehouse: ErasureWarehouseSummary; accountingTraces: boolean; storefrontVerdict?: StorefrontVerdict }): Record<ErasureExternalSystem, ErasureSystemVerdict> {
  const base = defaultSystemVerdicts(input.trigger)
  // The storefront step proved it completed every request IMS made for this record in THIS erasure request: it is DONE, not "not attempted". A storefront that
  // erased first and was mirrored keeps 'erased-at-source'.
  if (input.storefrontVerdict && base.storefront === 'not-attempted') base.storefront = input.storefrontVerdict
  const w = input.warehouse
  return {
    ...base,
    // The Xero contact (name and email) and documents are KEPT under a legal obligation (owner ruling 2026-12-12; UK GDPR Art 17(3)(b), accounting records six years):
    // the name shows on every historical invoice. A final verdict, with a retain-until date in the record's `retention` block. Xero is never written.
    accounting: input.accountingTraces ? 'retained-legal-obligation' : 'not-applicable',
    // An ambiguous link is never read as "nothing held": the order may be live in the warehouse, so it is the same verdict as an open one (not written; verify by hand).
    warehouse: (w.open > 0 || w.ambiguous > 0) ? 'refused' : (w.despatched > 0 || w.cancelled > 0) ? 'not-technically-possible' : 'not-applicable',
  }
}

export const OPEN_WAREHOUSE_ERASURE_NOTICE_TITLE = 'Personal data remains in the warehouse'

/** The operator-readable sentence for a count. Identity-free by construction: it carries a number and a request id. */
export function openWarehouseOrdersWarning(open: number, ambiguous = 0): string {
  const parts: string[] = []
  if (open > 0) parts.push(`${open} open warehouse order${open === 1 ? '' : 's'} still hold${open === 1 ? 's' : ''} the erased person's name and address`)
  if (ambiguous > 0) parts.push(`${ambiguous} warehouse order${ambiguous === 1 ? '' : 's'} may exist there (IMS cannot prove it is gone: a create whose outcome was never recorded, or a cancellation the warehouse did not confirm) and must be checked`)
  return `${parts.join(', and ')}. IMS does not write to the live warehouse, so each needs handling by hand in the warehouse system (see Settings > Erasure records).`
}

/**
 * The operator notice, written INSIDE the erasure transaction with the transaction's own client: it commits with the erasure record or not at all, so a background
 * mirrored erasure can never leave open or ambiguous warehouse orders without an alert (a post-commit notify() swallows an insert failure and the erasure would have
 * committed silently). A broadcast row (no user) is visible to every user. A failure to write it fails the erasure, which rolls back and is retried or reported.
 * Identity-free: a count, a request id and a link to the records page, filtered to what still needs handling.
 */
export async function recordOpenWarehouseOrdersNoticeInTx(tx: Pick<Prisma.TransactionClient, 'notification'>, summary: ErasureWarehouseSummary, requestId: string): Promise<boolean> {
  if (summary.open === 0 && summary.ambiguous === 0) return false
  await tx.notification.create({
    data: {
      userId: null,
      type: 'warning',
      title: OPEN_WAREHOUSE_ERASURE_NOTICE_TITLE,
      message: `${openWarehouseOrdersWarning(summary.open, summary.ambiguous)} Request ${requestId}.`,
      // The list opens filtered to the records that still need handling by hand.
      actionUrl: '/settings/erasure?filter=obligations',
    },
  })
  return true
}
