import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { REFUND_TOTAL_EPSILON } from '@/lib/domain/sales/o2c-guards'
import { currencyMinorUnits } from '@/lib/domain/math/decimal'
import { partsRoundingBound } from '@/lib/domain/sales/refund-closing'
import { storedAmountsIncludeVat } from '@/lib/domain/sales/sales-order-vat-basis'
import type { ShoppingLinkBasis } from '@/lib/domain/sales/imported-woo-link'
import { isMirroredFeeLine, type FeeLineCandidate } from '@/lib/domain/wms/mirrored-fee-line'

/**
 * WHAT MAY BE LEFT OF AN ORDER THAT STILL COUNTS AS FULLY REFUNDED: 0.1% of its net total, never less than the slack the "too much" check
 * has (`REFUND_TOTAL_EPSILON`) and never more than 5p, in base currency. It is there for rounding only, so a charge of more than 5p keeps
 * the order open however large the order is.
 */
export function fullRefundAllowance(orderTotal: DecimalInput): Decimal {
  const share = toDecimal(orderTotal).mul('0.001')
  if (share.lt(REFUND_TOTAL_EPSILON)) return toDecimal(REFUND_TOTAL_EPSILON)
  return share.gt(MAX_ALLOWANCE) ? toDecimal(MAX_ALLOWANCE) : share
}

const MAX_ALLOWANCE = '0.05'

/** The store credit fields of an order: `storeCreditForeign` is gross, in the order currency. */
export type StoreCreditFacts = { storeCreditForeign: unknown; storeCreditAssessment: unknown }

/**
 * THE STORE CREDIT THAT COUNTS as part of what the order sold, in its own currency. Only credit the WooCommerce import ASSESSED counts: it is the
 * only one proved to be a payment on top of `totalForeign` (order-evidence.ts). Credit held for review or never assessed counts as nothing, which
 * keeps the lower refund ceiling (`uncountedStoreCreditReason` says why).
 */
export function countedStoreCredit(order: StoreCreditFacts): Decimal {
  return order.storeCreditAssessment === 'ASSESSED' ? positiveCredit(order.storeCreditForeign) : toDecimal(0)
}

/** Why the order's store credit is not in what can be refunded, as a sentence; null where it has none or it counts. */
export function uncountedStoreCreditReason(order: StoreCreditFacts, currency?: string | null): string | null {
  const credit = positiveCredit(order.storeCreditForeign)
  if (credit.isZero() || order.storeCreditAssessment === 'ASSESSED') return null
  const why = order.storeCreditAssessment === 'REVIEW_REQUIRED' ? 'the order is held for store-credit review' : 'the import never assessed it'
  return `The order's store credit of ${credit.toFixed(2)}${currency ? ` ${currency}` : ''} is not counted in what can be refunded, because ${why}.`
}

function positiveCredit(value: unknown): Decimal {
  const credit = toDecimal((value ?? 0) as DecimalInput)
  return credit.gt(0) ? credit : toDecimal(0)
}

/**
 * WHAT AN ORDER SOLD, AND WHAT OF IT CAME AS MONEY. `total` includes VAT and is what was left to pay after store credit; `tax` is the VAT on all of
 * it; `storeCredit` is the COUNTED credit (`countedStoreCredit`) in the same currency. Refunds (credit notes) may reach `gross`, or `net` without
 * VAT; money may reach only `money`, and what is above it goes back as store credit.
 */
export function orderRefundTotals(order: { total: DecimalInput; tax: DecimalInput | null | undefined; storeCredit: DecimalInput }) {
  const money = toDecimal(order.total)
  const gross = money.plus(toDecimal(order.storeCredit))
  const net = gross.minus(toDecimal(order.tax ?? 0))
  return { net: net.lt(0) ? toDecimal(0) : net, gross, money }
}

export { closingGross, ownRoundingGross, partsRoundingBound, type RefundClosingFacts } from '@/lib/domain/sales/refund-closing'

/** An order as the check below reads it, in its own currency. */
export type NetShortfallOrder = StoreCreditFacts & {
  currency: string
  totalForeign: DecimalInput
  taxForeign: DecimalInput | null | undefined
  shippingForeign: DecimalInput | null | undefined
  discountAmount: DecimalInput | null | undefined
  taxRatePercent: DecimalInput | null | undefined
  pricesIncludeVat: boolean | null | undefined
  shoppingLinks?: ReadonlyArray<ShoppingLinkBasis> | null
  lines: ReadonlyArray<{ totalForeign?: DecimalInput }>
}

/**
 * HOW FAR AN ORDER'S NET TOTAL FALLS SHORT OF ITS OWN PARTS THROUGH ROUNDING, in the order currency. An imported order's total is the shop's, its
 * line nets and VAT are rounded one by one, so total less VAT can be a penny below the lines and shipping (less the discount), and a refund of
 * every part was then refused. The refund ceilings are raised by exactly that shortfall, and only where it is within a minor unit for each part
 * (`partsRoundingBound`); a larger difference is not rounding and raises nothing.
 */
export function netRoundingShortfall(order: NetShortfallOrder): Decimal {
  const zero = toDecimal(0)
  const lineNet = order.lines.reduce((sum, line) => sum.plus(toDecimal(line.totalForeign ?? 0)), zero)
  const shipping = toDecimal(order.shippingForeign ?? 0)
  let discount = toDecimal(order.discountAmount ?? 0)
  if (discount.gt(0) && storedAmountsIncludeVat(order)) discount = discount.div(toDecimal(order.taxRatePercent ?? 0).plus(1))
  const headerNet = orderRefundTotals({ total: order.totalForeign, tax: order.taxForeign, storeCredit: countedStoreCredit(order) }).net
  const short = lineNet.plus(shipping).minus(discount).minus(headerNet).toDecimalPlaces(4)
  const parts = order.lines.length + (shipping.gt(0) ? 1 : 0) + (discount.gt(0) ? 1 : 0)
  return short.gt(0) && short.lte(partsRoundingBound(parts, currencyMinorUnits(order.currency))) ? short : zero
}

/**
 * An order in its own currency. Lines, shipping and refund rows are without VAT; `totalForeign` includes VAT and is what was left to pay after
 * store credit, `storeCreditForeign` (gross, never negative); `refunds` holds every refund not deleted.
 */
export type AmountCoverOrder = {
  totalForeign?: unknown
  storeCreditForeign?: unknown
  taxForeign?: unknown
  shippingForeign?: unknown
  lines: ReadonlyArray<FeeLineCandidate & { id?: string; qty: unknown; totalForeign: unknown }>
  refunds?: ReadonlyArray<{ lines: ReadonlyArray<{ salesOrderLineId?: string | null; qty: unknown; lineKind?: string | null; totalForeign?: unknown }> }>
}

/**
 * DO THE AMOUNTS GIVEN BACK WITHOUT ITEMS COVER THE GOODS STILL TO BE SENT? True when some goods are neither refunded by unit nor shipped, and
 * the refund rows of kind sale with no quantity (not shipping, not a discount, not one against a fee line) add up to what was charged for them,
 * within `fullRefundAllowance`. Goods are every line but a fee line; an order discount lowers what was charged for each in proportion. The whole
 * order is judged, whichever warehouse holds which line.
 */
export function amountsCoverUnshippedGoods(order: AmountCoverOrder, shippedByLine: ReadonlyMap<string, number> = new Map()): boolean {
  const money = (value: unknown) => toDecimal((value ?? 0) as DecimalInput)
  const goods = order.lines.filter((line) => !isMirroredFeeLine(line))
  const fees = order.lines.filter((line) => isMirroredFeeLine(line))
  const feeIds = new Set(fees.map((line) => line.id))
  const refundRows = (order.refunds ?? []).flatMap((refund) => refund.lines).filter((row) => (row.lineKind ?? 'sale') === 'sale')

  let amounts = money(0)
  const unitsRefunded = new Map<string, number>()
  for (const row of refundRows) {
    const qty = Number(row.qty)
    if (qty > 0) {
      if (row.salesOrderLineId) unitsRefunded.set(row.salesOrderLineId, (unitsRefunded.get(row.salesOrderLineId) ?? 0) + qty)
    } else if (!row.salesOrderLineId || !feeIds.has(row.salesOrderLineId)) {
      amounts = amounts.plus(money(row.totalForeign))
    }
  }
  if (amounts.lte(0)) return false

  const sum = (values: Decimal[]) => values.reduce((total, value) => total.plus(value), money(0))
  const listed = sum(goods.map((line) => money(line.totalForeign)))
  // Store credit is a payment, not a discount: it is put back, or the goods would look cheaper than what was charged for them.
  const orderValue = money(order.totalForeign).plus(money(order.storeCreditForeign)).minus(money(order.taxForeign))
  const forGoods = orderValue.minus(money(order.shippingForeign)).minus(sum(fees.map((line) => money(line.totalForeign))))
  const charged = forGoods.lt(listed) ? forGoods : listed
  if (listed.lte(0) || charged.lte(0)) return false

  const stillToSend = sum(goods.map((line) => {
    const qty = Number(line.qty) || 1
    const left = Math.max(0, qty - (line.id ? (unitsRefunded.get(line.id) ?? 0) + (shippedByLine.get(line.id) ?? 0) : 0))
    return money(line.totalForeign).times(left).div(qty)
  })).times(charged).div(listed)
  return stillToSend.gt(0) && stillToSend.minus(amounts).lte(fullRefundAllowance(orderValue))
}
