/**
 * WHAT THE ORDER PAGE OFFERS TO REFUND BEYOND THE UNITS: the shipping charge no refund has given back, and, on an order marked fully
 * refunded, the amount still left beyond the rounding allowance (orders marked so by an earlier, looser rule). Both figures are NET, in
 * the order currency; nothing is stored or changed. What is left of the order is `refundLimits`, the server's own rule, and the server
 * refuses whatever goes past it or past the shipping charge.
 */
import { currencyMinorUnits, toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { refundLimits } from '@/lib/domain/sales/refund-limits'
import { netRoundingShortfall, type NetShortfallOrder } from '@/lib/domain/sales/refund-remaining'
import { REFUND_TOTAL_EPSILON } from '@/lib/domain/sales/o2c-guards'
import { exceedsNetPaidForeign, findOverAllocatedRefundTarget, netPaidForeign } from '@/lib/domain/sales/refund-target-balances'
import { refundableShippingNet } from '@/lib/domain/sales/sales-order-money-view'

export function refundLeftToOffer(
  order: Parameters<typeof refundLimits>[0] & {
    taxBase: DecimalInput | null
    refundStatus: string
    currency: string
    totalForeign: DecimalInput
    taxForeign: DecimalInput
    shippingForeign: DecimalInput
    fxRateToBase: DecimalInput
  } & Partial<NetShortfallOrder>,
  refunds: ReadonlyArray<Parameters<typeof refundLimits>[1][number] & { lines: ReadonlyArray<{ lineKind?: string | null; totalForeign: DecimalInput }> }>,
): { shipping: number; amountLeft: number } {
  // As the writer: an order a rounding penny below its parts may be refunded up to them.
  const netShortfallForeign = order.lines ? netRoundingShortfall(order as NetShortfallOrder) : 0
  const limits = refundLimits({ ...order, netShortfallForeign }, refunds)
  // An earlier refund on an unknown amount basis: the server takes no further one, so there is nothing to offer.
  if (!limits.allNet) return { shipping: 0, amountLeft: 0 }
  const fx = toDecimal(order.fxRateToBase).toNumber() || 1
  const leftForeign = toDecimal(limits.stillRefundable).mul(fx).toDecimalPlaces(4).toNumber()
  return {
    shipping: shippingToOffer({ ...order, netShortfallForeign }, refunds.flatMap((refund) => refund.lines), limits, fx, leftForeign),
    amountLeft: order.refundStatus === 'FULL' && !limits.wouldBeFull() ? leftForeign : 0,
  }
}

/**
 * The most of the shipping charge left, in whole minor units of the order currency, that the refund writer takes: each candidate is put to the
 * writer's own net rules (the order ceiling in base, the net paid in the order currency, the charge itself). Its VAT-inclusive ceiling is not
 * asked: it depends on the posting tax codes, and passes wherever the order's VAT bears the rate shipping posts under.
 */
function shippingToOffer(
  order: Parameters<typeof refundLeftToOffer>[0] & { netShortfallForeign: DecimalInput },
  priorRows: ReadonlyArray<{ lineKind?: string | null; totalForeign: DecimalInput }>,
  limits: ReturnType<typeof refundLimits>,
  fx: number,
  leftForeign: number,
): number {
  const prior = priorRows.map((line) => ({ lineKind: line.lineKind, totalForeign: toDecimal(line.totalForeign).toNumber() }))
  const priorNet = prior.reduce((sum, line) => sum + line.totalForeign, 0)
  const accepted = (amount: number) =>
    // The base figure is the one the writer derives for a shipping row.
    !limits.wouldExceed(fx === 1 ? amount : Math.round((amount / fx) * 10000) / 10000)
    && !exceedsNetPaidForeign(order, priorNet, amount)
    && findOverAllocatedRefundTarget({ order: { shippingForeign: order.shippingForeign, lines: [] }, priorRefundLines: prior, allocations: [{ lineKind: 'shipping', netForeign: amount }] }) === null

  const digits = currencyMinorUnits(order.currency)
  const unit = 10 ** -digits
  const whole = (value: number) => toDecimal(value).toDecimalPlaces(digits).toNumber()
  const left = refundableShippingNet(toDecimal(order.shippingForeign).toNumber(), prior)
  // Start at the charge left, or where money already given back against no charge (or an order a penny short of its parts) leaves less.
  let amount = whole(Math.max(0, Math.min(left, leftForeign + REFUND_TOTAL_EPSILON * fx, netPaidForeign(order) + toDecimal(order.netShortfallForeign).toNumber() - priorNet)))
  while (amount > 0 && !accepted(amount)) amount = whole(amount - unit)
  return Math.max(0, amount)
}
