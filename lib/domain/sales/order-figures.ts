/**
 * WHAT OF AN ORDER, AND OF A REFUND, IS SALES: the one split every sales report and the front page use.
 *
 * NET REVENUE is goods sales, excluding VAT, after discounts, less refunds of goods excluding VAT. Shipping is not in it. Customer-paid duty and
 * fees are not sales and are not in it. So, for an order:
 *
 *   goods + shipping + duty and fees + VAT = order total (plus the store credit that counts as a payment of it, `countedStoreCredit`)
 *
 * Every figure comes from what is stored. A refund whose basis cannot be converted with stored figures is returned as unconverted, never converted
 * by a guessed rate, and the report says in words that its figure is "at most" the one shown.
 */
import { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { countedStoreCredit, type StoreCreditFacts } from '@/lib/domain/sales/refund-remaining'
import { isMirroredFeeLine, type FeeLineCandidate } from '@/lib/domain/wms/mirrored-fee-line'

const ZERO = () => new Prisma.Decimal(0)
/** Half a penny: two stored amounts this close are the same amount. */
const SAME_AMOUNT = new Prisma.Decimal('0.005')

/**
 * A duty or fee line: no product AND the shape the shop import gives a fee line (no SKU, no shop line-item id), or the wclc fee marker. A goods line
 * whose product is gone keeps its shop line-item id and a SKU (the made-up `wc-<id>` when it had none), so it is never taken for a fee. An order made
 * in IMS cannot have a line without a product (its fees are part of `shippingBase`).
 * Select `sku`, `productId`, `externalLineItemId` and `wclcFeeKind`, or nothing is recognised.
 */
export function isFeeLine(line: FeeLineCandidate): boolean {
  return !line.productId && isMirroredFeeLine(line)
}

/** A shop product that no longer exists: no product in IMS and the import's made-up SKU. */
export function isDeletedProductLine(line: { productId?: string | null; sku?: string | null }): boolean {
  return !line.productId && /^wc-\d+$/.test(line.sku ?? '')
}

export const DELETED_PRODUCT_PREFIX = 'Deleted product: '

/** The SKU and name a report shows for a line: the made-up SKU of a deleted shop product is never shown. */
export function lineLabel(line: { productId?: string | null; sku?: string | null; description: string }): { sku: string; name: string } {
  return isDeletedProductLine(line)
    ? { sku: '', name: `${DELETED_PRODUCT_PREFIX}${line.description}` }
    : { sku: line.sku ?? '', name: line.description }
}

export type FigureOrderLine = FeeLineCandidate & { totalBase: DecimalInput }

/** `storeCreditForeign` and `storeCreditAssessment` are both required: a query that does not select them does not type-check. */
export type FigureOrder = StoreCreditFacts & {
  totalBase: DecimalInput
  taxBase: DecimalInput
  shippingBase?: DecimalInput | null
  fxRateToBase?: DecimalInput | null
  lines: FigureOrderLine[]
}

export type OrderSplit = {
  /** Order total plus counted store credit, VAT included. */
  total: Decimal
  vat: Decimal
  shipping: Decimal
  fees: Decimal
  /** Goods sales excluding VAT, after every discount. */
  goods: Decimal
  /** Per line, in `lines` order: the line's share of `goods` (zero for a fee line). Sums to `goods` when the order has a goods line with a value. */
  lineGoods: Decimal[]
  /** The order-level discount taken off the goods lines: their stored totals less `goods`. */
  orderDiscount: Decimal
}

function storeCreditBase(order: FigureOrder): Decimal {
  // The same rule as what can be refunded: credit held for review or never assessed is not an established payment.
  const credit = countedStoreCredit(order)
  const rate = toDecimal(order.fxRateToBase ?? 1)
  return credit.isZero() || rate.lte(0) ? ZERO() : credit.div(rate).toDecimalPlaces(4)
}

export function orderSplit(order: FigureOrder): OrderSplit {
  const total = toDecimal(order.totalBase).add(storeCreditBase(order))
  const vat = toDecimal(order.taxBase)
  const shipping = toDecimal(order.shippingBase ?? 0)
  const feeFlags = order.lines.map((line) => isFeeLine(line))
  const sum = (fee: boolean) => order.lines.reduce((acc, line, i) => (feeFlags[i] === fee ? acc.add(toDecimal(line.totalBase)) : acc), ZERO())
  const fees = sum(true)
  const storedGoods = sum(false)
  const goods = total.sub(vat).sub(shipping).sub(fees)
  const orderDiscount = storedGoods.sub(goods)
  const lastGoods = order.lines.reduce((last, line, i) => (!feeFlags[i] && !toDecimal(line.totalBase).isZero() ? i : last), -1)
  let allocated = ZERO()
  const lineGoods = order.lines.map((line, i) => {
    if (feeFlags[i] || storedGoods.isZero()) return ZERO()
    const stored = toDecimal(line.totalBase)
    const share = i === lastGoods ? goods.sub(allocated) : stored.sub(orderDiscount.mul(stored).div(storedGoods)).toDecimalPlaces(4)
    allocated = allocated.add(share)
    return share
  })
  return { total, vat, shipping, fees, goods, lineGoods, orderDiscount }
}

export type FigureRefundLine = {
  totalBase: DecimalInput
  totalForeign?: DecimalInput | null
  salesOrderLineId?: string | null
  productId?: string | null
  lineKind?: string | null
  chargedTaxForeign?: DecimalInput | null
  postedTaxRate?: DecimalInput | null
}

export type FigureRefund = {
  totalBase: DecimalInput
  totalForeign?: DecimalInput | null
  totalsBasis: string | null
  lines?: FigureRefundLine[]
}

export type RefundPart = 'goods' | 'shipping' | 'fees'

/** What a refund line gives back. `feeLineIds` are the order's duty and fee lines. */
export function refundLinePart(line: FigureRefundLine, feeLineIds: ReadonlySet<string>): RefundPart {
  if (line.salesOrderLineId && feeLineIds.has(line.salesOrderLineId)) return 'fees'
  if (line.lineKind === 'shipping') return 'shipping'
  // A line written before `lineKind`: money against no order line and no product is shipping (as the credit note reads it).
  if (!line.lineKind && !line.salesOrderLineId && !line.productId && toDecimal(line.totalBase).gt(0)) return 'shipping'
  return 'goods'
}

export type RefundSplit = {
  goods: Decimal
  shipping: Decimal
  fees: Decimal
  /** Recorded on a basis that stored figures cannot convert: NOT in the three parts above. */
  unconverted: Decimal
}

/** The VAT inside (or on top of) a refund line, in base currency, from the stored figures only; null when none is stored. */
function refundLineVatBase(line: FigureRefundLine, basis: 'NET' | 'GROSS'): Decimal | null {
  const base = toDecimal(line.totalBase)
  if (base.isZero()) return ZERO()
  if (line.chargedTaxForeign != null) {
    const foreign = toDecimal(line.totalForeign ?? 0)
    const tax = toDecimal(line.chargedTaxForeign)
    if (tax.isZero()) return ZERO()
    return foreign.isZero() ? null : tax.mul(base).div(foreign)
  }
  if (line.postedTaxRate == null) return null
  const rate = toDecimal(line.postedTaxRate)
  return basis === 'NET' ? base.mul(rate) : base.mul(rate).div(rate.add(1))
}

/** The order facts a refund conversion reads. */
export type RefundOrderFacts = { totalBase: DecimalInput; taxBase: DecimalInput; feeLineIds?: ReadonlySet<string> }

/**
 * A refund's amounts EXCLUDING VAT (`to: 'NET'`) or INCLUDING it (`to: 'GROSS'`), split into goods, shipping and fees.
 *
 * Converted only from stored figures, in this order: already on that basis; the order carries no VAT (both bases are one number); the VAT stored on
 * every refund line (stated by the shop, else the rate frozen when the refund was made); the refund is the whole order (its total on the other basis
 * is the order's own). Otherwise the whole refund is `unconverted`.
 */
export function splitRefund(refund: FigureRefund, order: RefundOrderFacts, to: 'NET' | 'GROSS' = 'NET'): RefundSplit {
  const feeLineIds = order.feeLineIds ?? new Set<string>()
  const header = toDecimal(refund.totalBase)
  const lines = refund.lines ?? []
  const basis = refund.totalsBasis === 'NET' || refund.totalsBasis === 'GROSS' ? refund.totalsBasis : null
  const orderVat = toDecimal(order.taxBase)
  const same = basis === to || orderVat.isZero() || header.isZero()

  let factors: Array<Decimal | null> = lines.map((line) => toDecimal(line.totalBase))
  let total: Decimal | null = header
  if (!same) {
    const vats = basis ? lines.map((line) => refundLineVatBase(line, basis)) : []
    const sign = to === 'GROSS' ? 1 : -1
    if (basis && lines.length > 0 && vats.every((vat) => vat !== null)) {
      factors = lines.map((line, i) => toDecimal(line.totalBase).add(vats[i]!.mul(sign)))
      const linesBase = lines.reduce((sum, line) => sum.add(toDecimal(line.totalBase)), ZERO())
      // A header amount no line carries has no stored VAT of its own.
      total = header.sub(linesBase).abs().lte(SAME_AMOUNT) ? (factors as Decimal[]).reduce((sum, v) => sum.add(v), ZERO()) : null
    } else {
      const orderGross = toDecimal(order.totalBase)
      const from = basis === 'GROSS' ? orderGross : orderGross.sub(orderVat)
      const target = to === 'GROSS' ? orderGross : orderGross.sub(orderVat)
      if (basis && !from.isZero() && header.sub(from).abs().lte(SAME_AMOUNT)) {
        total = target
        factors = lines.map((line) => toDecimal(line.totalBase).mul(target).div(from))
      } else total = null
    }
  }
  if (total === null) return { goods: ZERO(), shipping: ZERO(), fees: ZERO(), unconverted: header }
  const out: RefundSplit = { goods: ZERO(), shipping: ZERO(), fees: ZERO(), unconverted: ZERO() }
  let placed = ZERO()
  lines.forEach((line, i) => {
    const amount = factors[i]!
    out[refundLinePart(line, feeLineIds)] = out[refundLinePart(line, feeLineIds)].add(amount)
    placed = placed.add(amount)
  })
  // Money with no line (or a rounding remainder) is a credit against the goods.
  out.goods = out.goods.add(total.sub(placed))
  return out
}
