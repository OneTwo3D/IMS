/**
 * WHAT `closingGross` NEEDS ABOUT AN ORDER AND ITS EARLIER REFUNDS. The refund writer calls it under the order lock, the order page for the dialog.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { currencyMinorUnits, toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { countedStoreCredit, fullRefundAllowance, netRoundingShortfall, orderRefundTotals, ownRoundingGross, type NetShortfallOrder, type RefundClosingFacts } from '@/lib/domain/sales/refund-remaining'
import { SHOP_REFUND_CONNECTOR } from '@/lib/domain/sales/shop-refund-tasks'

type RefundLineFacts = { totalForeign: DecimalInput; reverseCharge: boolean | null; postedTaxRate: DecimalInput | null }

/** A refund's lines as the rounding reads them, or null where a line with money has no rate that can be told. */
export function refundLineRates(lines: ReadonlyArray<RefundLineFacts>): { net: number; rate: number }[] | null {
  const out: { net: number; rate: number }[] = []
  for (const line of lines) {
    const net = toDecimal(line.totalForeign).toNumber()
    if (line.reverseCharge !== true && line.postedTaxRate === null && net !== 0) return null
    out.push({ net, rate: line.reverseCharge === true ? 0 : toDecimal(line.postedTaxRate ?? 0).toNumber() })
  }
  return out
}

/**
 * Null where nothing may be absorbed: the order is a shop order (its "Refund in WooCommerce" task asks for each refund's own figure, so the
 * dialog must ask for that one too), a refund of the order was made under the EU one-stop-shop scheme (it states its own figure), or is on an
 * unknown amount basis. `priorGross` is null where one of them cannot be priced. Each earlier live refund counts at the gross it states, else at
 * what was paid for it, else at its own lines' rounding. On an order with counted store credit the paid figure is the MONEY alone, so it is not used.
 */
export async function readRefundClosingFacts(
  client: Pick<Prisma.TransactionClient, 'salesOrderRefund' | 'shoppingOrderLink'>,
  orderId: string,
  order: NetShortfallOrder & { fxRateToBase: DecimalInput },
): Promise<RefundClosingFacts | null> {
  // Any link to the shop, as the writer decides when it raises that task.
  if (await client.shoppingOrderLink.count({ where: { orderId, connector: SHOP_REFUND_CONNECTOR } }) > 0) return null
  const refunds = await client.salesOrderRefund.findMany({
    where: { orderId, deletedAt: null },
    select: { totalForeign: true, totalsBasis: true, statedGrossForeign: true, paidGrossForeign: true, schemeTreatedAt: true, lines: { select: { totalForeign: true, reverseCharge: true, postedTaxRate: true } } },
  })
  if (refunds.some((refund) => refund.schemeTreatedAt != null || refund.totalsBasis !== 'NET')) return null
  const credit = countedStoreCredit(order)
  const totals = orderRefundTotals({ total: order.totalForeign, tax: order.taxForeign, storeCredit: credit })
  const minorUnits = currencyMinorUnits(order.currency)
  let priorNet = toDecimal(0)
  let priorGross: number | null = 0
  let priorParts = 0
  for (const refund of refunds) {
    priorNet = priorNet.plus(toDecimal(refund.totalForeign))
    priorParts += refund.lines.length
    const recorded = refund.statedGrossForeign ?? (credit.gt(0) ? null : refund.paidGrossForeign)
    const rates = recorded === null ? refundLineRates(refund.lines) : null
    const gross = recorded !== null ? toDecimal(recorded).toNumber() : rates === null ? null : ownRoundingGross(rates, minorUnits)
    priorGross = gross === null || priorGross === null ? null : toDecimal(priorGross).plus(gross).toNumber()
  }
  // The allowance the order's FULL mark uses is set on the base total: the same one, in the order currency.
  const fx = toDecimal(order.fxRateToBase).toNumber() || 1
  return {
    orderGross: totals.gross.toNumber(),
    orderNet: totals.net.toNumber(),
    netAllowance: fullRefundAllowance(totals.net.div(fx)).mul(fx).toDecimalPlaces(4).toNumber(),
    netShortfall: netRoundingShortfall(order).toNumber(),
    priorNet: priorNet.toNumber(),
    priorGross,
    priorParts,
  }
}
