/**
 * WHAT THE ORDER PAGE OFFERS TO REFUND BEYOND THE UNITS: the shipping charge no refund has given back, and, on an order marked fully
 * refunded, the amount still left beyond the rounding allowance (orders marked so by an earlier, looser rule). Both figures are NET, in
 * the order currency; nothing is stored or changed. What is left of the order is `refundLimits`, the server's own rule, and the server
 * refuses whatever goes past it or past the shipping charge.
 */
import { toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { refundLimits } from '@/lib/domain/sales/refund-limits'
import { refundableShippingNet } from '@/lib/domain/sales/sales-order-money-view'

export function refundLeftToOffer(
  order: Parameters<typeof refundLimits>[0] & { taxBase: DecimalInput | null; refundStatus: string; shippingForeign: DecimalInput; fxRateToBase: DecimalInput },
  refunds: ReadonlyArray<Parameters<typeof refundLimits>[1][number] & { lines: ReadonlyArray<{ lineKind?: string | null; totalForeign: DecimalInput }> }>,
): { shipping: number; amountLeft: number } {
  const limits = refundLimits(order, refunds)
  // An earlier refund on an unknown amount basis: the server takes no further one, so there is nothing to offer.
  if (!limits.allNet) return { shipping: 0, amountLeft: 0 }
  const fx = toDecimal(order.fxRateToBase).toNumber() || 1
  const leftForeign = toDecimal(limits.stillRefundable).mul(fx).toDecimalPlaces(4).toNumber()
  const priorLines = refunds.flatMap((refund) => refund.lines).map((line) => ({ lineKind: line.lineKind, totalForeign: toDecimal(line.totalForeign).toNumber() }))
  let shipping = refundableShippingNet(toDecimal(order.shippingForeign).toNumber(), priorLines)
  // Money already given back against no charge leaves less of the order than of the shipping.
  if (limits.wouldExceed(toDecimal(shipping).div(fx).toDecimalPlaces(4).toNumber())) shipping = Math.min(shipping, leftForeign)
  return {
    // Under half a penny there is nothing to show or send.
    shipping: shipping < 0.005 ? 0 : shipping,
    amountLeft: order.refundStatus === 'FULL' && !limits.wouldBeFull() ? leftForeign : 0,
  }
}
