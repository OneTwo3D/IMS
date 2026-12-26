/**
 * WHEN A LINKED FREIGHT ORDER IS RECEIVED: once every goods order it is linked to has nothing outstanding. One rule for every way an
 * order gets there: a receipt, a warehouse book-in, a stock alignment, a replacement turned into a credit, closing a goods order, and
 * sending a freight order whose goods are already all in. It writes the status and the received date of the freight order and nothing
 * else: no money, no cost, no journal. A cancelled or closed freight order is never touched.
 *
 * LOCKS. The caller takes its goods orders' rows together with the linked freight orders', in one statement and ascending id order
 * (`linkedFreightOrderIds`), the order the landed-cost revaluation locks them in. Two goods orders sharing a freight order therefore
 * queue on it, and the second sees what the first committed.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import {
  loadPurchaseOrderLineLandedQty,
  PO_LANDED_QTY_EPSILON,
  purchaseOrderLineRemainder,
  requirePoLineLandedQty,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import { CONTRIBUTING_LANDED_COST_LINK_WHERE } from '@/lib/domain/purchasing/landed-cost-service'
import { lockPurchaseOrders } from '@/lib/domain/wms/transfer-asn-lock-order'
import { validateLinkedFreightReceiptStatus, validatePurchaseOrderStatusTransition } from '@/lib/domain/workflows/action-guards'

/** The freight orders (not cancelled) linked to any of these goods orders. */
export async function linkedFreightOrderIds(
  tx: Pick<Prisma.TransactionClient, 'landedCostLink'>,
  goodsPoIds: ReadonlyArray<string>,
): Promise<string[]> {
  const links = await tx.landedCostLink.findMany({
    where: { primaryPoId: { in: [...goodsPoIds] }, ...CONTRIBUTING_LANDED_COST_LINK_WHERE },
    select: { freightPoId: true },
  })
  return [...new Set(links.map((link) => link.freightPoId))].sort()
}

/** Marks as received whichever of these freight orders has no goods order left waiting. Returns the ones it changed. */
export async function receiveCompletedFreightOrders(
  tx: Prisma.TransactionClient,
  freightPoIds: ReadonlyArray<string>,
): Promise<string[]> {
  const changed: string[] = []
  for (const freightPoId of await lockPurchaseOrders(tx, freightPoIds)) {
    const freight = await tx.purchaseOrder.findUnique({
      where: { id: freightPoId },
      select: {
        status: true,
        type: true,
        asFreightFor: {
          select: {
            primaryPO: {
              select: { status: true, lines: { select: { id: true, qty: true, qtyReceived: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true } } },
            },
          },
        },
      },
    })
    if (!freight) continue
    // Already received, billed or closed; or cancelled; or not yet placed: left as it is.
    const allowed = freight.type === 'FREIGHT'
      ? validateLinkedFreightReceiptStatus(freight.status)
      : validatePurchaseOrderStatusTransition(freight.status, 'RECEIVED')
    if (!allowed.success || freight.status === 'RECEIVED') continue

    let waiting = false
    let anyLanded = false
    for (const { primaryPO: goods } of freight.asFreightFor) {
      // A cancelled order expects nothing and brought nothing.
      if (goods.status === 'CANCELLED') continue
      const landed = await loadPurchaseOrderLineLandedQty(tx, goods.lines)
      const facts = goods.lines.map((line) => ({ line, landed: requirePoLineLandedQty(landed, line.id).qty }))
      if (facts.some((f) => f.landed.gt(PO_LANDED_QTY_EPSILON)) || goods.status === 'RECEIVED' || goods.status === 'INVOICED') anyLanded = true
      if (goods.status === 'RECEIVED' || goods.status === 'INVOICED' || goods.status === 'CLOSED') continue
      if (['DRAFT', 'RFQ_SENT', 'QUOTE_RECEIVED'].includes(goods.status)
        || facts.some((f) => purchaseOrderLineRemainder(f.line, f.landed).total.gt(PO_LANDED_QTY_EPSILON))) {
        waiting = true
        break
      }
    }
    if (waiting || !anyLanded) continue
    await tx.purchaseOrder.update({ where: { id: freightPoId }, data: { status: 'RECEIVED', receivedAt: new Date() } })
    changed.push(freightPoId)
  }
  return changed
}

/** `receiveCompletedFreightOrders` for the freight linked to these goods orders. */
export async function receiveCompletedFreightForGoodsOrders(
  tx: Prisma.TransactionClient,
  goodsPoIds: ReadonlyArray<string>,
): Promise<string[]> {
  return receiveCompletedFreightOrders(tx, await linkedFreightOrderIds(tx, goodsPoIds))
}
