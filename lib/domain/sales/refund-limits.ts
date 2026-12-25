import { addMoney, toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { refundWouldExceedOrderTotal } from '@/lib/domain/sales/o2c-guards'
import { isFullRefundAmount } from '@/lib/domain/sales/refund-thresholds'

/**
 * WHAT CAN STILL BE REFUNDED ON AN ORDER, AND WHEN IT IS FULLY REFUNDED: one definition for the refund service, the delete rules and the settlement
 * of a waiting refund. The order's ceiling is its NET total (total less tax, never below 0), and every refund passed counts, a waiting one included.
 * A total is only meaningful when every refund is on the NET basis (`allNet`); the caller decides what to do when it is not.
 */
export function refundLimits(
  order: { totalBase: DecimalInput; taxBase: DecimalInput | null | undefined },
  refunds: ReadonlyArray<{ totalBase: DecimalInput; totalsBasis?: string | null }>,
) {
  const net = toDecimal(order.totalBase).sub(toDecimal(order.taxBase ?? 0))
  const netOrderTotal = net.lt(0) ? 0 : net.toNumber()
  const refunded = refunds.reduce((sum, refund) => addMoney(sum, refund.totalBase), toDecimal(0)).toNumber()
  return {
    netOrderTotal,
    refunded,
    stillRefundable: Math.max(0, toDecimal(netOrderTotal).sub(refunded).toNumber()),
    allNet: refunds.every((refund) => refund.totalsBasis === 'NET'),
    /** Whether `amountBase` on top of the refunds would go past the order total (cumulative, within the rounding epsilon). */
    wouldExceed: (amountBase: number) => refundWouldExceedOrderTotal(amountBase, refunded, netOrderTotal),
    /** Whether the refunds, with `amountBase` more, cover the order. `addedNetBase` raises the total (an exchange's replacement lines). */
    wouldBeFull: (amountBase = 0, addedNetBase = 0) => isFullRefundAmount(toDecimal(refunded).add(amountBase), toDecimal(netOrderTotal).add(addedNetBase)),
  }
}
