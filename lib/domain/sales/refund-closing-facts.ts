/**
 * WHAT `closingGross` NEEDS ABOUT AN ORDER AND ITS EARLIER REFUNDS. The refund writer calls it under the order lock, the order page for the dialog.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import type { DecimalInput } from '@/lib/domain/math/decimal'
import { closingFactsOf, type NetShortfallOrder, type RefundClosingFacts } from '@/lib/domain/sales/refund-remaining'
import { readStandingRefunds, SHOP_REFUND_CONNECTOR } from '@/lib/domain/sales/shop-refund-tasks'

export { refundLineRates } from '@/lib/domain/sales/refund-remaining'

/**
 * Null where nothing may be absorbed: the order is a shop order (its "Refund in WooCommerce" task asks for each refund's own figure, so the
 * dialog must ask for that one too), or as `closingFactsOf` says. Each earlier live refund counts at the gross it states, else at what was
 * paid for it, else at a return case refund's own figure or its lines' rounding (`readStandingRefunds`).
 */
export async function readRefundClosingFacts(
  client: Pick<Prisma.TransactionClient, 'salesOrderRefund' | 'shoppingOrderLink' | 'wmsOperatorTask'>,
  orderId: string,
  order: NetShortfallOrder & { fxRateToBase: DecimalInput },
): Promise<RefundClosingFacts | null> {
  // Any link to the shop, as the writer decides when it raises that task.
  if (await client.shoppingOrderLink.count({ where: { orderId, connector: SHOP_REFUND_CONNECTOR } }) > 0) return null
  return closingFactsOf(order, await readStandingRefunds(client, orderId))
}
