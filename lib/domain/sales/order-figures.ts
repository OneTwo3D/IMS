/**
 * WHAT OF AN ORDER, AND OF A REFUND, IS SALES: the one split every sales report and the front page use.
 *
 * NET REVENUE is goods sales, excluding VAT, after discounts, less refunds of goods excluding VAT. Shipping is not in it. Customer-paid duty and
 * fees are not sales and are not in it. So, for an order:
 *
 *   goods + shipping + duty and fees + VAT + gift cards = order total (plus the store credit that counts as a payment of it, `countedStoreCredit`)
 *
 * SELLING A GIFT CARD IS NOT A SALE: it is money owed to the customer until the card is used, and the order later paid with it counts in full. A
 * gift card line (`giftCard`, recorded on the order line; null is an ordinary line, and a card is never recognised by name or SKU) is in no goods,
 * quantity, cost or refund-of-goods figure. An order of gift cards only is not a sales order.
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

/** `giftCard` is required: a query that does not select it does not type-check. */
export function isGiftCardLine(line: { giftCard: boolean | null }): boolean {
  return line.giftCard === true
}

/** Gift cards and nothing else (duty and fee lines apart): not a sales order in any sales figure. */
export function isGiftCardOnlyOrder(order: { lines: Array<FeeLineCandidate & { giftCard: boolean | null }> }): boolean {
  return order.lines.some(isGiftCardLine) && order.lines.every((line) => isGiftCardLine(line) || isFeeLine(line))
}

/** The order without its gift card lines, for what reads lines as goods (cost estimates). */
export function withoutGiftCardLines<L extends { giftCard: boolean | null }, O extends { lines: L[] }>(order: O): O {
  return order.lines.some(isGiftCardLine) ? { ...order, lines: order.lines.filter((line) => !isGiftCardLine(line)) } : order
}

/** The notice every report that leaves gift cards out states. */
export const GIFT_CARD_NOTICE = 'Selling a gift card is not a sale: it is money owed to the customer until the card is used, and the order paid with it counts in full. Gift cards are not in revenue, quantities, margin or refunds of goods, and an order of gift cards only is not counted as an order.'

export type FigureOrderLine = FeeLineCandidate & { totalBase: DecimalInput; giftCard: boolean | null }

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
  /** Gift cards sold on the order, excluding VAT: not sales. */
  giftCards: Decimal
  /** See `isGiftCardOnlyOrder`. */
  giftCardOnly: boolean
  /** Per line, in `lines` order: the line's share of `goods` (zero for a fee or gift card line). Sums to `goods` when the order has a goods line with a value. */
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
  const goodsFlags = order.lines.map((line, i) => !feeFlags[i] && !isGiftCardLine(line))
  const sum = (include: (i: number) => boolean) => order.lines.reduce((acc, line, i) => (include(i) ? acc.add(toDecimal(line.totalBase)) : acc), ZERO())
  const fees = sum((i) => feeFlags[i]!)
  const storedGoods = sum((i) => goodsFlags[i]!)
  const giftCardOnly = isGiftCardOnlyOrder(order)
  const rest = total.sub(vat).sub(shipping).sub(fees)
  // On an order of cards only, everything left is what was paid for the cards. Otherwise an order-level discount is borne by the goods.
  const giftCards = giftCardOnly ? rest : sum((i) => !feeFlags[i] && !goodsFlags[i])
  const goods = rest.sub(giftCards)
  const orderDiscount = storedGoods.sub(goods)
  const lastGoods = order.lines.reduce((last, line, i) => (goodsFlags[i] && !toDecimal(line.totalBase).isZero() ? i : last), -1)
  let allocated = ZERO()
  const lineGoods = order.lines.map((line, i) => {
    if (!goodsFlags[i] || storedGoods.isZero()) return ZERO()
    const stored = toDecimal(line.totalBase)
    const share = i === lastGoods ? goods.sub(allocated) : stored.sub(orderDiscount.mul(stored).div(storedGoods)).toDecimalPlaces(4)
    allocated = allocated.add(share)
    return share
  })
  return { total, vat, shipping, fees, goods, giftCards, giftCardOnly, lineGoods, orderDiscount }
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

export type RefundPart = 'goods' | 'shipping' | 'fees' | 'giftCards'

type GiftCardRefundFacts = { giftCardLineIds?: ReadonlySet<string>; giftCardProductIds?: ReadonlySet<string> }

/** A refund line of a gift card: against a card line, or (with no order line) a product the order sold only as a card. */
export function isGiftCardRefundLine(line: Pick<FigureRefundLine, 'salesOrderLineId' | 'productId'>, facts: GiftCardRefundFacts): boolean {
  if (line.salesOrderLineId) return facts.giftCardLineIds?.has(line.salesOrderLineId) ?? false
  return Boolean(line.productId && facts.giftCardProductIds?.has(line.productId))
}

/** What a refund line gives back. `feeLineIds` are the order's duty and fee lines. */
export function refundLinePart(line: FigureRefundLine, feeLineIds: ReadonlySet<string>, giftCards: GiftCardRefundFacts = {}): RefundPart {
  if (isGiftCardRefundLine(line, giftCards)) return 'giftCards'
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
  /** Given back for gift cards: not a refund of goods. */
  giftCards: Decimal
  /** Recorded on a basis that stored figures cannot convert: NOT in the four parts above. */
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
export type RefundOrderFacts = { totalBase: DecimalInput; taxBase: DecimalInput; feeLineIds?: ReadonlySet<string>; giftCardOnly?: boolean } & GiftCardRefundFacts

/** The facts of an order as its refunds are split: its duty, fee and gift card lines. `lines` needs `id`, `productId` and `giftCard`. */
export function refundOrderFacts(order: { totalBase: DecimalInput; taxBase: DecimalInput; lines?: Array<FeeLineCandidate & { id: string; giftCard: boolean | null }> }) {
  const lines = order.lines ?? []
  const products = (card: boolean) => new Set(lines.flatMap((line) => (line.productId && !isFeeLine(line) && isGiftCardLine(line) === card ? [line.productId] : [])))
  const goodsProducts = products(false)
  return {
    totalBase: order.totalBase,
    taxBase: order.taxBase,
    feeLineIds: new Set(lines.filter((line) => isFeeLine(line)).map((line) => line.id)),
    giftCardLineIds: new Set(lines.filter(isGiftCardLine).map((line) => line.id)),
    giftCardProductIds: new Set([...products(true)].filter((id) => !goodsProducts.has(id))),
    giftCardOnly: isGiftCardOnlyOrder({ lines }),
  }
}

/**
 * A refund's amounts EXCLUDING VAT (`to: 'NET'`) or INCLUDING it (`to: 'GROSS'`), split into goods, shipping, fees and gift cards. A gift card carries no VAT, so its amount is the same on both bases.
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

  const card = lines.map((line) => isGiftCardRefundLine(line, order))
  const cardBase = lines.reduce((sum, line, i) => (card[i] ? sum.add(toDecimal(line.totalBase)) : sum), ZERO())

  let factors: Array<Decimal | null> = lines.map((line) => toDecimal(line.totalBase))
  let total: Decimal | null = header
  if (!same) {
    const vats = basis ? lines.map((line, i) => (card[i] ? ZERO() : refundLineVatBase(line, basis))) : []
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
        const rest = from.sub(cardBase)
        factors = lines.map((line, i) => (card[i] || rest.isZero() ? toDecimal(line.totalBase) : toDecimal(line.totalBase).mul(target.sub(cardBase)).div(rest)))
      } else total = null
    }
  }
  if (total === null) {
    const giftCards = order.giftCardOnly ? header : cardBase
    return { goods: ZERO(), shipping: ZERO(), fees: ZERO(), giftCards, unconverted: header.sub(giftCards) }
  }
  const out: RefundSplit = { goods: ZERO(), shipping: ZERO(), fees: ZERO(), giftCards: ZERO(), unconverted: ZERO() }
  let placed = ZERO()
  lines.forEach((line, i) => {
    const amount = factors[i]!
    const part = refundLinePart(line, feeLineIds, order)
    out[part] = out[part].add(amount)
    placed = placed.add(amount)
  })
  // Money with no line (or a rounding remainder) is a credit against the goods.
  out.goods = out.goods.add(total.sub(placed))
  // There are no goods on an order of gift cards only.
  if (order.giftCardOnly) {
    out.giftCards = out.giftCards.add(out.goods)
    out.goods = ZERO()
  }
  return out
}
