import {
  loadPurchaseOrderLineLandedQty,
  purchaseOrderOrderedGoodsIn,
  requirePoLineLandedQty,
  type PoLineQty,
  type PurchaseOrderLandedQtyClient,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import { PurchaseOrderStatus } from '@/app/generated/prisma/client'
import { assertSourceLimit } from '@/lib/security/source-scan-error'

const SOURCE_ROW_LIMIT = 50000

type CandidateOrder = {
  id: string
  status: PurchaseOrderStatus
  receivedAt: Date | null
  lines: Array<{ id: string; qty: PoLineQty; qtyReceived: PoLineQty; qtyReopened: PoLineQty; qtyReplaced: PoLineQty; qtyClosedShort: PoLineQty; qtyClosedBilled: PoLineQty }>
}

export type ReplacementWaitOrdersClient = PurchaseOrderLandedQtyClient & {
  purchaseOrder: { findMany(args?: unknown): Promise<unknown[]> }
}

/**
 * The orders that show PARTIALLY_RECEIVED only because a supplier replacement is awaited: every ordered unit is in
 * (`purchaseOrderOrderedGoodsIn`, and the received date the order was given then). A report of received orders counts them;
 * the status alone cannot tell them from an order whose ordered goods are still due, which this leaves out.
 */
export async function loadReplacementWaitOrderIds(client: ReplacementWaitOrdersClient): Promise<string[]> {
  const orders = await client.purchaseOrder.findMany({
    where: {
      status: PurchaseOrderStatus.PARTIALLY_RECEIVED,
      receivedAt: { not: null },
      lines: { some: { qtyReopened: { gt: 0 } } },
    },
    select: {
      id: true,
      status: true,
      receivedAt: true,
      lines: { select: { id: true, qty: true, qtyReceived: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true } },
    },
    take: SOURCE_ROW_LIMIT + 1,
  }) as CandidateOrder[]
  assertSourceLimit(orders.length, SOURCE_ROW_LIMIT, 'Replacement-awaiting purchase order source rows')
  const candidates = orders.filter((order) => order.status === PurchaseOrderStatus.PARTIALLY_RECEIVED && order.receivedAt)
  const landed = await loadPurchaseOrderLineLandedQty(client, candidates.flatMap((order) => order.lines))
  return candidates
    .filter((order) => purchaseOrderOrderedGoodsIn(order.lines.map((line) => ({ ...line, landed: requirePoLineLandedQty(landed, line.id) }))))
    .map((order) => order.id)
}
