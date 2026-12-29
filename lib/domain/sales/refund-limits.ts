import { addMoney, toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { refundWouldExceedOrderTotal } from '@/lib/domain/sales/o2c-guards'
import { countedStoreCredit, NET_SHORTFALL_ORDER_SELECT, netRoundingShortfall, orderRefundTotals, type NetShortfallOrder, type StoreCreditFacts } from '@/lib/domain/sales/refund-remaining'
import { isFullRefundAmount } from '@/lib/domain/sales/refund-thresholds'

/**
 * WHAT CAN STILL BE REFUNDED ON AN ORDER, AND WHEN IT IS FULLY REFUNDED: one definition for the refund service, the delete rules and the settlement
 * of a waiting refund. The order's ceiling is its NET total (total plus counted store credit less tax, never below 0, `orderRefundTotals`), and
 * every refund passed counts, a waiting one included.
 * A total is only meaningful when every refund is on the NET basis (`allNet`); the caller decides what to do when it is not.
 */
export function refundLimits(
  /** `fxRateToBase` turns the store credit (order currency) into base currency; without a usable rate the credit is not counted. */
  order: { totalBase: DecimalInput; taxBase: DecimalInput | null | undefined; fxRateToBase: unknown; /** `netRoundingShortfall`, order currency: raises the "too much" ceiling only. */ netShortfallForeign?: DecimalInput } & StoreCreditFacts,
  refunds: ReadonlyArray<{ totalBase: DecimalInput; totalsBasis?: string | null }>,
) {
  const rate = toDecimal((order.fxRateToBase ?? 0) as DecimalInput)
  const storeCredit = rate.gt(0) ? countedStoreCredit(order).div(rate).toDecimalPlaces(4) : toDecimal(0)
  const totals = orderRefundTotals({ total: order.totalBase, tax: order.taxBase, storeCredit })
  const netOrderTotal = totals.net.toNumber()
  const ceiling = rate.gt(0) ? toDecimal(netOrderTotal).plus(toDecimal(order.netShortfallForeign ?? 0).div(rate).toDecimalPlaces(4)).toNumber() : netOrderTotal
  const refunded = refunds.reduce((sum, refund) => addMoney(sum, refund.totalBase), toDecimal(0)).toNumber()
  return {
    netOrderTotal,
    /** With VAT: the total plus the counted store credit. */
    grossOrderTotal: totals.gross.toNumber(),
    refunded,
    stillRefundable: Math.max(0, toDecimal(netOrderTotal).sub(refunded).toNumber()),
    /** The order's net total, with the rounding shortfall of its parts where one was passed: the ceiling `wouldExceed` holds refunds to. */
    netCeiling: ceiling,
    /** What can still be refunded under that ceiling. */
    stillRefundableToCeiling: Math.max(0, toDecimal(ceiling).sub(refunded).toNumber()),
    allNet: refunds.every((refund) => refund.totalsBasis === 'NET'),
    /** Whether `amountBase` on top of the refunds would go past the order total (cumulative, within the rounding epsilon). */
    wouldExceed: (amountBase: number) => refundWouldExceedOrderTotal(amountBase, refunded, ceiling),
    /** Whether the refunds, with `amountBase` more, cover the order. `addedNetBase` raises the total (an exchange's replacement lines). */
    wouldBeFull: (amountBase = 0, addedNetBase = 0) => isFullRefundAmount(toDecimal(refunded).add(amountBase), toDecimal(netOrderTotal).add(addedNetBase)),
  }
}

/** What `refundLimitsOfOrder` reads of an order. */
export const REFUND_ROOM_ORDER_SELECT = { ...NET_SHORTFALL_ORDER_SELECT, totalBase: true, taxBase: true, fxRateToBase: true } as const

/** `refundLimits` with the ceiling the refund writer holds the order to (`netRoundingShortfall`): what return cases size their refunds by. */
export function refundLimitsOfOrder(
  order: NetShortfallOrder & { totalBase: DecimalInput; taxBase: DecimalInput | null | undefined; fxRateToBase: unknown },
  refunds: Parameters<typeof refundLimits>[1],
) {
  return refundLimits({ ...order, netShortfallForeign: netRoundingShortfall(order) }, refunds)
}
