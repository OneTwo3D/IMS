/**
 * GIVING EXISTING SHOP ORDERS their language, and their translated lines an English staff text. IMS rows only; the shop is read, never written.
 * An order whose line text is held by anything posted, parked or owed to the accounting system, or by a refund, gets its language ALONE: no
 * line of it is changed, and it is listed.
 */
import { db } from '@/lib/db'
import type { Prisma } from '@/app/generated/prisma/client'
import { isEnglishOrderLanguage, readShopOrderLanguage, staffLineName } from '@/lib/domain/sales/line-wording'
import { cleanShopName } from '@/lib/products/shop-name'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { heldSalesInvoiceQueueWhere } from './held-sales-invoice'
import type { ShopRead } from './shop-text-refresh'

export type OrderLineChange = { orderId: string; reference: string; lineId: string; from: string; to: string; customerDescription: string | null }
export type OrderPlan = { orderId: string; reference: string; language: string; lines: OrderLineChange[] }
export type OrderSkip = { orderId: string; reference: string; reason: string }

type ShopOrderText = { id: number; lang?: unknown; line_items?: Array<{ id: number; name?: string | null }> }

const ORDER_SELECT = {
  id: true, orderNumber: true, externalOrderNumber: true, language: true, updatedAt: true, accountingInvoiceId: true, salesInvoiceOwedAt: true,
  lines: {
    select: {
      id: true, externalLineItemId: true, description: true, customerDescription: true,
      product: { select: { name: true, parent: { select: { name: true } } } },
    },
  },
  shoppingLinks: { where: { connector: 'woocommerce' }, select: { externalOrderId: true } },
} satisfies Prisma.SalesOrderSelect

type OrderRow = Prisma.SalesOrderGetPayload<{ select: typeof ORDER_SELECT }>

/** Why this order's line texts must not be changed, or null. */
async function heldTextReason(client: Prisma.TransactionClient, order: OrderRow): Promise<string | null> {
  if (order.accountingInvoiceId) return 'it has an accounting invoice'
  if (order.salesInvoiceOwedAt) return 'a sales invoice is still owed to the accounting system'
  const refunds = await client.salesOrderRefund.findMany({ where: { orderId: order.id }, select: { id: true } })
  if (refunds.length > 0) return 'it has a refund'
  if (await client.accountingSyncLog.findFirst({ where: { referenceType: 'SalesOrder', referenceId: order.id }, select: { id: true } })) return 'an accounting posting was queued for it'
  if (await client.shoppingSyncLog.findFirst({ where: heldSalesInvoiceQueueWhere({ salesOrderId: order.id }), select: { id: true } })) return 'its sales invoice is held waiting for a number'
  return null
}

function planLines(order: OrderRow, shop: ShopOrderText, language: string): OrderLineChange[] {
  const reference = order.orderNumber ?? order.externalOrderNumber ?? order.id
  const changes: OrderLineChange[] = []
  for (const line of order.lines) {
    if (line.externalLineItemId === null || line.customerDescription) continue
    const item = shop.line_items?.find((i) => String(i.id) === String(line.externalLineItemId))
    const raw = item?.name ?? ''
    const cleaned = cleanShopName(raw)
    // Only the shop's own text is replaced: anything else was written in IMS.
    if (!cleaned || (line.description !== raw && line.description !== cleaned)) continue
    const translated = !isEnglishOrderLanguage(language) && line.product !== null
    const to = translated ? staffLineName(line.product!) : cleaned
    const customerDescription = translated && cleaned !== to ? cleaned : null
    if (to === line.description) continue
    changes.push({ orderId: order.id, reference, lineId: line.id, from: line.description, to, customerDescription })
  }
  return changes
}

export async function planOrderLanguageBackfill(read: ShopRead): Promise<{ plans: OrderPlan[]; skipped: OrderSkip[] }> {
  const orders = await db.salesOrder.findMany({
    where: { erasedAt: null, language: null, shoppingLinks: { some: { connector: 'woocommerce', handLinked: false } } },
    select: ORDER_SELECT,
    orderBy: { createdAt: 'asc' },
  })
  const shopOrders = new Map<string, ShopOrderText>()
  const ids = orders.flatMap((o) => o.shoppingLinks.map((l) => l.externalOrderId))
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await read('/orders', { include: ids.slice(i, i + 100).join(','), per_page: '100', status: 'any' })
    if (error || !Array.isArray(data)) throw new Error(`Could not read the orders from the shop: ${error ?? 'unreadable response'}`)
    for (const row of data as ShopOrderText[]) shopOrders.set(String(row.id), row)
  }
  const plans: OrderPlan[] = []
  const skipped: OrderSkip[] = []
  for (const order of orders) {
    const reference = order.orderNumber ?? order.externalOrderNumber ?? order.id
    const shop = shopOrders.get(order.shoppingLinks[0]?.externalOrderId ?? '')
    if (!shop) {
      skipped.push({ orderId: order.id, reference, reason: 'not found in the shop' })
      continue
    }
    const language = readShopOrderLanguage(shop.lang)
    if (!language) {
      skipped.push({ orderId: order.id, reference, reason: 'the shop states no language' })
      continue
    }
    const lines = planLines(order, shop, language)
    const held = lines.length > 0 ? await heldTextReason(db, order) : null
    if (held) skipped.push({ orderId: order.id, reference, reason: `${held}; ${lines.length} line(s) would have changed, only the language is written` })
    plans.push({ orderId: order.id, reference, language, lines: held ? [] : lines })
  }
  return { plans, skipped }
}

/** A planned line was no longer as planned: the transaction is rolled back, so nothing of the order is written and it is planned again. */
class PlannedLineMoved extends Error {}

/**
 * Writes one order at a time under its lock, asking again whether its texts are held (held by then: the language alone). Otherwise an order is
 * written whole or not at all.
 */
export async function applyOrderLanguageBackfill(plans: OrderPlan[]): Promise<{ orders: number; lines: number; skipped: OrderSkip[] }> {
  let orders = 0
  let lines = 0
  const skipped: OrderSkip[] = []
  for (const plan of plans) {
    try {
      const written = await db.$transaction(async (tx) => {
        await lockSalesOrder(tx, plan.orderId)
        const order = await tx.salesOrder.findUnique({ where: { id: plan.orderId }, select: ORDER_SELECT })
        if (!order || order.language !== null) return null
        const held = plan.lines.length > 0 ? await heldTextReason(tx, order) : null
        if (held) skipped.push({ orderId: plan.orderId, reference: plan.reference, reason: `${held}; only the language was written` })
        const changes = held ? [] : plan.lines
        for (const change of changes) {
          const { count } = await tx.salesOrderLine.updateMany({
            where: { id: change.lineId, orderId: plan.orderId, description: change.from, customerDescription: null },
            data: { description: change.to, customerDescription: change.customerDescription },
          })
          if (count === 0) throw new PlannedLineMoved()
        }
        // updatedAt is kept: nothing about the order's goods changed, so the warehouse amendment sweep and an open edit form must not see a change.
        await tx.salesOrder.update({ where: { id: plan.orderId }, data: { language: plan.language, updatedAt: order.updatedAt } })
        return changes.length
      })
      // Counted only once committed.
      if (written === null) continue
      orders += 1
      lines += written
    } catch (error) {
      if (!(error instanceof PlannedLineMoved)) throw error
      skipped.push({ orderId: plan.orderId, reference: plan.reference, reason: 'a line changed after it was planned; nothing was written, run again' })
    }
  }
  return { orders, lines, skipped }
}
