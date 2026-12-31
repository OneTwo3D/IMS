/**
 * Fill `SalesOrderRefund.shopRefundedAt` for refunds imported before the column existed, from the shop's `date_created_gmt`.
 * Writes that one column, only where it is still empty, and only with `apply`. The shop is only read.
 */
import { db } from '@/lib/db'
import { wcFetch } from '@/lib/connectors/woocommerce/api'
import { shopRefundInstant } from '@/lib/connectors/woocommerce/sync/refund-sync'

export type RefundShopDateRow = {
  refundId: string
  externalRefundId: number
  externalOrderId: string
  refundedAt: Date
  shopRefundedAt: Date | null
  /** Why no date could be read; null when one was. */
  problem: string | null
}

export type RefundShopDateFetch = (path: string) => Promise<{ data: unknown; error?: string }>

export async function backfillRefundShopDates(options: { apply: boolean; fetch?: RefundShopDateFetch; refundIds?: string[] }): Promise<{ rows: RefundShopDateRow[]; written: number }> {
  const read: RefundShopDateFetch = options.fetch ?? ((path) => wcFetch(path, {}))
  const refunds = await db.salesOrderRefund.findMany({
    where: { externalRefundId: { not: null }, shopRefundedAt: null, ...(options.refundIds ? { id: { in: options.refundIds } } : {}) },
    select: {
      id: true, externalRefundId: true, refundedAt: true,
      order: { select: { shoppingLinks: { where: { connector: 'woocommerce', handLinked: false }, select: { externalOrderId: true }, take: 1 } } },
    },
    orderBy: [{ refundedAt: 'asc' }, { id: 'asc' }],
  })
  const rows: RefundShopDateRow[] = []
  let written = 0
  for (const refund of refunds) {
    const externalOrderId = refund.order.shoppingLinks[0]?.externalOrderId ?? ''
    const row: RefundShopDateRow = { refundId: refund.id, externalRefundId: refund.externalRefundId!, externalOrderId, refundedAt: refund.refundedAt, shopRefundedAt: null, problem: null }
    rows.push(row)
    if (!externalOrderId) { row.problem = 'the order has no shop link'; continue }
    const { data, error } = await read(`/orders/${encodeURIComponent(externalOrderId)}/refunds/${refund.externalRefundId}`)
    const shop = data as { id?: unknown; date_created_gmt?: string } | null
    if (error || !shop || shop.id !== refund.externalRefundId) { row.problem = error ?? 'the shop did not return this refund'; continue }
    row.shopRefundedAt = shopRefundInstant({ date_created_gmt: shop.date_created_gmt ?? '' })
    if (!row.shopRefundedAt) { row.problem = 'the shop gives no refund date'; continue }
    if (!options.apply) continue
    const updated = await db.salesOrderRefund.updateMany({ where: { id: refund.id, shopRefundedAt: null }, data: { shopRefundedAt: row.shopRefundedAt } })
    written += updated.count
  }
  return { rows, written }
}
