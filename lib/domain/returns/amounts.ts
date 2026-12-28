/**
 * WHAT THE CUSTOMER WOULD GET BACK for a return case, VAT included: a figure to show. The refund that pays it is worked out
 * by the refund service when it is made.
 *
 * Items: the agreed amount, else the line's own total for the units, at the line's VAT. Shipping: at the VAT the order
 * charged on shipping. A fee: at its fee line's VAT. Goodwill: at the order's average VAT.
 */
import { currencyMinorUnits, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { countedStoreCredit, orderRefundTotals } from '@/lib/domain/sales/refund-remaining'

export type MoneyLine = {
  /** Units that count: approved, or asked for while undecided (never more than the line has). */
  units: DecimalInput
  agreedNet: DecimalInput | null
  /** A single part of a kit: without an agreed amount it has no price. */
  isPart?: boolean
  orderLine: { qty: DecimalInput; totalForeign: DecimalInput; taxForeign: DecimalInput }
  /** The line's share of the order discount (case-refund-money.ts `lineDiscountShares`): an item at its own price pays its units' part of it less. */
  discountShare?: number
}

export type MoneyAmount = {
  kind: 'SHIPPING' | 'FEE' | 'GOODWILL'
  agreedNet: DecimalInput
  feeLine?: { totalForeign: DecimalInput; taxForeign: DecimalInput } | null
}

export type MoneyOrder = {
  totalForeign: DecimalInput
  storeCreditForeign: unknown
  storeCreditAssessment: unknown
  taxForeign: DecimalInput
  shippingForeign: DecimalInput
  taxRatePercent: DecimalInput | null
  /** The VAT on all the order's lines, to find the VAT charged on shipping. */
  linesTaxForeign: DecimalInput
  /** The order-level discount. Its VAT is inside `taxForeign`, so with one the rest after the lines is not shipping VAT. */
  discountAmount: DecimalInput
  currency: string
}

export type CaseMoney = { lines: Decimal[]; amounts: Decimal[]; total: Decimal }

const ZERO = toDecimal(0)
const rateOf = (tax: DecimalInput, net: DecimalInput): Decimal => {
  const base = toDecimal(net)
  return base.gt(0) ? toDecimal(tax).div(base) : ZERO
}

export function lineUnitsThatCount(line: { approvedQty: DecimalInput | null; requestedQty: DecimalInput }, orderedQty: DecimalInput, decided: boolean): Decimal {
  if (decided) return toDecimal(line.approvedQty ?? 0)
  const asked = toDecimal(line.requestedQty)
  const ordered = toDecimal(orderedQty)
  return asked.gt(ordered) ? ordered : asked
}

export function returnCaseMoney(lines: readonly MoneyLine[], amounts: readonly MoneyAmount[], order: MoneyOrder): CaseMoney {
  const digits = currencyMinorUnits(order.currency)
  const gross = (net: Decimal, rate: Decimal): Decimal => net.mul(rate.add(1)).toDecimalPlaces(digits)
  const itemGross = lines.map((line) => {
    const qty = toDecimal(line.orderLine.qty)
    const units = toDecimal(line.units)
    if (units.isZero()) return ZERO
    const ofUnits = (value: DecimalInput) => (qty.gt(0) ? toDecimal(value).mul(units).div(qty) : ZERO)
    const listed = ofUnits(line.orderLine.totalForeign)
    // Rounded as the refund rounds its row and the discount taken off it.
    const own = line.discountShare ? listed.toDecimalPlaces(digits).sub(ofUnits(line.discountShare).toDecimalPlaces(digits)) : listed
    const net = line.agreedNet !== null ? toDecimal(line.agreedNet) : line.isPart ? ZERO : own
    return gross(net, rateOf(line.orderLine.taxForeign, line.orderLine.totalForeign))
  })
  const shipping = toDecimal(order.shippingForeign)
  const shippingTax = toDecimal(order.taxForeign).sub(toDecimal(order.linesTaxForeign))
  const readable = toDecimal(order.discountAmount).isZero() && shipping.gt(0) && shippingTax.gte(0) && shippingTax.lte(shipping)
  // Otherwise the order's own rate, which is what shipping is charged at; an order without VAT has none on shipping either.
  const shippingRate = readable ? shippingTax.div(shipping)
    : toDecimal(order.taxForeign).isZero() ? ZERO : toDecimal(order.taxRatePercent ?? 0)
  const amountGross = amounts.map((amount) => {
    const rate = amount.kind === 'SHIPPING' ? shippingRate
      : amount.kind === 'FEE' && amount.feeLine ? rateOf(amount.feeLine.taxForeign, amount.feeLine.totalForeign)
        : rateOf(order.taxForeign, orderRefundTotals({ total: order.totalForeign, tax: order.taxForeign, storeCredit: countedStoreCredit(order) }).net)
    return gross(toDecimal(amount.agreedNet), rate)
  })
  const total = [...itemGross, ...amountGross].reduce((sum, value) => sum.add(value), ZERO)
  return { lines: itemGross, amounts: amountGross, total }
}

/**
 * The money a screen may show for a case. An open case: what the request comes to. A closed one has nothing left to pay,
 * whatever it was closed as: it shows what its refunds paid, or nothing. `amount` is null where no figure can be shown
 * (nothing to pay, or a refund whose sum with VAT is not recorded).
 */
export type CaseAmountShown = { kind: 'due' | 'refunded' | 'nothing'; amount: Decimal | null }

export function caseAmountShown(closed: boolean, requestTotal: Decimal, refundsPaid: ReadonlyArray<Decimal | null>): CaseAmountShown {
  if (!closed) return { kind: 'due', amount: requestTotal.isZero() ? null : requestTotal }
  if (refundsPaid.length === 0) return { kind: 'nothing', amount: null }
  return { kind: 'refunded', amount: refundsPaid.reduce<Decimal | null>((sum, paid) => (sum === null || paid === null ? null : sum.add(paid)), ZERO) }
}
