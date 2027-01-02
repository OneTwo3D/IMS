import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { REFUND_TOTAL_EPSILON } from '@/lib/domain/sales/o2c-guards'
import { currencyMinorUnits } from '@/lib/domain/math/decimal'
import { partsRoundingBound, type RefundClosingFacts } from '@/lib/domain/sales/refund-closing'
import { parseDiscountTaxSplit } from '@/lib/domain/sales/discount-tax-split-plan'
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

/** An order as the two checks below read it, in its own currency. */
export type NetShortfallOrder = StoreCreditFacts & {
  currency: string
  totalForeign: DecimalInput
  taxForeign: DecimalInput | null | undefined
  shippingForeign: DecimalInput | null | undefined
  discountAmount: DecimalInput | null | undefined
  /** The stored `SalesOrder.discountTaxSplit`, where the order has one: its figures are the discount's net and VAT. */
  discountTaxSplit: unknown
  taxRatePercent: DecimalInput | null | undefined
  pricesIncludeVat: boolean | null | undefined
  shoppingLinks?: ReadonlyArray<ShoppingLinkBasis> | null
  lines: ReadonlyArray<{ totalForeign?: DecimalInput; taxForeign?: DecimalInput }>
}

/** What `netRoundingShortfall` and `grossRoundingShortfall` read of an order. */
export const NET_SHORTFALL_ORDER_SELECT = {
  currency: true, totalForeign: true, taxForeign: true, shippingForeign: true, discountAmount: true, discountTaxSplit: true,
  taxRatePercent: true, pricesIncludeVat: true, storeCreditForeign: true, storeCreditAssessment: true,
  shoppingLinks: { select: { connector: true, handLinked: true } },
  lines: { select: { totalForeign: true, taxForeign: true } },
} satisfies Prisma.SalesOrderSelect

/** The order's parts, net and VAT, as stored; the discount at its stored split, else at the order's default rate. */
function orderParts(order: NetShortfallOrder) {
  const zero = toDecimal(0)
  const sum = (values: ReadonlyArray<DecimalInput>) => values.reduce<Decimal>((total, value) => total.plus(toDecimal(value)), zero)
  const rate = toDecimal(order.taxRatePercent ?? 0)
  const lineNet = sum(order.lines.map((line) => line.totalForeign ?? 0))
  const lineTax = sum(order.lines.map((line) => line.taxForeign ?? 0))
  const shipping = toDecimal(order.shippingForeign ?? 0)
  const split = parseDiscountTaxSplit(order.discountTaxSplit)
  let discountNet = zero
  let discountTax = zero
  if (split) {
    discountNet = sum(split.map((entry) => entry.netForeign))
    discountTax = sum(split.map((entry) => entry.taxForeign))
  } else {
    const amount = toDecimal(order.discountAmount ?? 0)
    if (amount.gt(0)) {
      discountNet = storedAmountsIncludeVat(order) ? amount.div(rate.plus(1)) : amount
      discountTax = storedAmountsIncludeVat(order) ? amount.minus(discountNet) : amount.mul(rate)
    }
  }
  const count = order.lines.length + (shipping.gt(0) ? 1 : 0) + (discountNet.gt(0) ? 1 : 0)
  const minorUnits = currencyMinorUnits(order.currency)
  return { lineNet, lineTax, shipping, rate, discountNet, discountTax, minorUnits, bound: partsRoundingBound(count, minorUnits) }
}

/** The order's total and what of it is without VAT, or null where store credit that is not counted makes them say nothing about the parts. */
function headerTotals(order: NetShortfallOrder) {
  if (uncountedStoreCreditReason(order, order.currency) !== null) return null
  return orderRefundTotals({ total: order.totalForeign, tax: order.taxForeign, storeCredit: countedStoreCredit(order) })
}

const withinRounding = (short: Decimal, bound: number): Decimal => (short.gt(0) && short.lte(bound) ? short : toDecimal(0))

/**
 * HOW FAR AN ORDER'S NET TOTAL FALLS SHORT OF ITS OWN PARTS THROUGH ROUNDING, in the order currency. An imported order's total is the shop's, its
 * line nets and VAT are rounded one by one, so total less VAT can be a penny below the lines and shipping (less the discount), and a refund of
 * every part was then refused. The net refund ceilings are raised by exactly that shortfall, and only where it is within a minor unit for each part
 * (`partsRoundingBound`); a larger difference is not rounding and raises nothing. Nor does an order with store credit that is not counted: its
 * total is short of its parts by money, not by rounding.
 */
export function netRoundingShortfall(order: NetShortfallOrder): Decimal {
  const header = headerTotals(order)
  if (!header) return toDecimal(0)
  const parts = orderParts(order)
  return withinRounding(parts.lineNet.plus(parts.shipping).minus(parts.discountNet).minus(header.net).toDecimalPlaces(4), parts.bound)
}

/**
 * The other direction of `netRoundingShortfall`: how far the order's total less VAT stands ABOVE its own parts through rounding (the penny an
 * invoice posts on its rounding line). Zero where it is more than rounding.
 */
export function netRoundingExcess(order: NetShortfallOrder): Decimal {
  const header = headerTotals(order)
  if (!header) return toDecimal(0)
  const parts = orderParts(order)
  return withinRounding(header.net.minus(parts.lineNet.plus(parts.shipping).minus(parts.discountNet)).toDecimalPlaces(4), parts.bound)
}

/**
 * The same for the total WITH VAT, against the parts with their VAT, for the VAT-inclusive ceiling. The net figure above is not it: an order can be
 * short without VAT and exact with it. It is never more than the net figure: where the net parts do not exceed the net total, the per-part VAT
 * allowance already covers what rounding can do, and more room would let a credit note pass what was paid. An order stores no VAT for shipping, so shipping is taken as taxed at the order's rate unless the order's
 * VAT holds less than that, beyond a minor unit, once the lines' and the discount's are out of it.
 */
export function grossRoundingShortfall(order: NetShortfallOrder): Decimal {
  const header = headerTotals(order)
  if (!header) return toDecimal(0)
  const parts = orderParts(order)
  const atRate = parts.shipping.mul(parts.rate).toDecimalPlaces(parts.minorUnits)
  const held = toDecimal(order.taxForeign ?? 0).minus(parts.lineTax).plus(parts.discountTax)
  const shippingTax = held.plus(10 ** -parts.minorUnits).gte(atRate) ? atRate : held.gt(0) ? held : toDecimal(0)
  const gross = parts.lineNet.plus(parts.lineTax).plus(parts.shipping).plus(shippingTax).minus(parts.discountNet).minus(parts.discountTax)
  const short = withinRounding(gross.minus(header.gross).toDecimalPlaces(4), parts.bound)
  const net = netRoundingShortfall(order)
  return short.lt(net) ? short : net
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

/** An earlier live refund of an order, with what it came to with VAT; `gross` null where that cannot be told. */
export type PriorRefund = { totalForeign: DecimalInput; totalsBasis: string | null; schemeTreatedAt: Date | null; gross: DecimalInput | null; parts: number }

/**
 * The figure with VAT an earlier refund STATES or was PAID at; null where neither is recorded. On an order with counted store credit the paid
 * figure is the MONEY alone, so it is not used.
 */
export function recordedRefundGross(order: StoreCreditFacts, refund: { statedGrossForeign: DecimalInput | null; paidGrossForeign: DecimalInput | null } & TypedRefundFacts): DecimalInput | null {
  return refund.statedGrossForeign ?? (countedStoreCredit(order).gt(0) ? null : typedRefundGross(refund) ?? refund.paidGrossForeign)
}

export type TypedRefundFacts = { storefrontAmountForeign: DecimalInput | null; easFeeGapForeign: DecimalInput | null }

/**
 * The figure with VAT a shop refund was TYPED as: the storefront amount, where the VAT was worked out of it (`storefrontAmountForeign` without a
 * fee gap; with one, the storefront paid less than the credit note credits and the amount is not the refund's figure).
 */
export function typedRefundGross(refund: TypedRefundFacts): DecimalInput | null {
  return refund.easFeeGapForeign != null && toDecimal(refund.easFeeGapForeign).gt(0) ? null : refund.storefrontAmountForeign
}

/**
 * WHAT `closingGross` NEEDS ABOUT AN ORDER AND ITS EARLIER REFUNDS, for every route. Null where nothing may be absorbed: an earlier refund was
 * made under the EU one-stop-shop scheme (it states its own figure) or is on an unknown amount basis. `priorGross` is null where one of them
 * cannot be priced.
 */
export function closingFactsOf(order: NetShortfallOrder & { fxRateToBase: DecimalInput }, priors: ReadonlyArray<PriorRefund>): RefundClosingFacts | null {
  if (priors.some((refund) => refund.schemeTreatedAt != null || refund.totalsBasis !== 'NET')) return null
  const totals = orderRefundTotals({ total: order.totalForeign, tax: order.taxForeign, storeCredit: countedStoreCredit(order) })
  let priorNet = toDecimal(0)
  let priorGross: Decimal | null = toDecimal(0)
  let priorParts = 0
  for (const refund of priors) {
    priorNet = priorNet.plus(toDecimal(refund.totalForeign))
    priorParts += refund.parts
    priorGross = refund.gross === null || priorGross === null ? null : priorGross.plus(toDecimal(refund.gross))
  }
  // The allowance the order's FULL mark uses is set on the base total: the same one, in the order currency.
  const fx = toDecimal(order.fxRateToBase).toNumber() || 1
  return {
    orderGross: totals.gross.toNumber(),
    orderNet: totals.net.toNumber(),
    netAllowance: fullRefundAllowance(totals.net.div(fx)).mul(fx).toDecimalPlaces(4).toNumber(),
    netShortfall: netRoundingShortfall(order).toNumber(),
    priorNet: priorNet.toNumber(),
    priorGross: priorGross === null ? null : priorGross.toNumber(),
    priorParts,
  }
}
