/**
 * Fill `SalesOrderLine.giftCard` for lines imported before the column existed, from the shop's own line flag (`_o3d_is_voucher`), else an operator's answer.
 * Writes that one column, only where it is still empty, and only with `apply`. The shop is only read.
 */
import { db } from '@/lib/db'
import { wcFetch } from '@/lib/connectors/woocommerce/api'
import { readWcGiftCardFlag } from '@/lib/connectors/woocommerce/sync/field-mapping'
import { currentGiftCardStoreIdentity, loadGiftCardLineResolutions } from '@/lib/connectors/woocommerce/sync/gift-card-line-resolution'
import { rememberGiftCardProducts } from '@/lib/domain/sales/gift-card-product'
import type { WcLineItem } from '@/lib/connectors/woocommerce/sync/types'

export type GiftCardLineBackfillRow = {
  lineId: string
  sku: string | null
  externalOrderId: string
  externalLineItemId: number
  /** Null: nothing says, so nothing is written. */
  giftCard: boolean | null
  /** Why the shop's line could not be read; null when it was. */
  problem: string | null
}

export type GiftCardLineBackfillFetch = (path: string) => Promise<{ data: unknown; error?: string }>

export async function backfillGiftCardLines(options: { apply: boolean; fetch?: GiftCardLineBackfillFetch; sku?: string; orderIds?: string[] }): Promise<{ rows: GiftCardLineBackfillRow[]; written: number }> {
  const read: GiftCardLineBackfillFetch = options.fetch ?? ((path) => wcFetch(path, {}))
  const lines = await db.salesOrderLine.findMany({
    where: {
      giftCard: null,
      externalLineItemId: { not: null },
      ...(options.sku ? { sku: options.sku } : {}),
      order: { shoppingLinks: { some: { connector: 'woocommerce', handLinked: false } }, ...(options.orderIds ? { id: { in: options.orderIds } } : {}) },
    },
    select: { id: true, sku: true, productId: true, externalLineItemId: true, order: { select: { shoppingLinks: { where: { connector: 'woocommerce', handLinked: false }, select: { externalOrderId: true }, take: 1 } } } },
    orderBy: [{ orderId: 'asc' }, { id: 'asc' }],
  })
  const storeIdentity = await currentGiftCardStoreIdentity()
  const orders = new Map<string, Promise<{ items: WcLineItem[]; answers: Map<number, boolean>; problem: string | null }>>()
  const orderOf = async (externalOrderId: string) => {
    const { data, error } = await read(`/orders/${encodeURIComponent(externalOrderId)}`)
    const shop = data as { id?: unknown; line_items?: WcLineItem[] } | null
    if (error || !shop || String(shop.id) !== externalOrderId || !Array.isArray(shop.line_items)) return { items: [], answers: new Map<number, boolean>(), problem: error ?? 'the shop did not return this order' }
    return { items: shop.line_items, answers: await loadGiftCardLineResolutions(db, storeIdentity, externalOrderId), problem: null }
  }
  const rows: GiftCardLineBackfillRow[] = []
  let written = 0
  for (const line of lines) {
    const externalOrderId = line.order.shoppingLinks[0]!.externalOrderId
    const row: GiftCardLineBackfillRow = { lineId: line.id, sku: line.sku, externalOrderId, externalLineItemId: line.externalLineItemId!, giftCard: null, problem: null }
    rows.push(row)
    if (!orders.has(externalOrderId)) orders.set(externalOrderId, orderOf(externalOrderId))
    const shop = await orders.get(externalOrderId)!
    const item = shop.items.find((i) => i.id === line.externalLineItemId)
    if (!item) { row.problem = shop.problem ?? 'the shop order has no such line'; continue }
    row.giftCard = readWcGiftCardFlag(item) ?? shop.answers.get(item.id) ?? null
    if (row.giftCard === null || !options.apply) continue
    const updated = await db.salesOrderLine.updateMany({ where: { id: line.id, giftCard: null }, data: { giftCard: row.giftCard } })
    written += updated.count
    if (updated.count > 0 && row.giftCard) await rememberGiftCardProducts(db, [line.productId])
  }
  return { rows, written }
}
