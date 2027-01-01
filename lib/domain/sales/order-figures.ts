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

/** What `isDeletedProductLine` reads. Every field is required: without them a fee line cannot be told from goods. */
export type UnlinkedLineCandidate = {
  productId: string | null
  sku: string | null
  externalLineItemId: number | null
  wclcFeeKind: string | null
  giftCard: boolean | null
}

/**
 * Goods IMS has no product for: a shop product that no longer exists (the import's made-up `wc-<id>` SKU), or a shop line whose SKU matches no
 * product. Both are sales and read "Deleted product". Duty and fee lines are not goods; an unlinked gift card line keeps its own label.
 */
export function isDeletedProductLine(line: UnlinkedLineCandidate): boolean {
  if (line.productId) return false
  return /^wc-\d+$/.test(line.sku ?? '') || (!isFeeLine(line) && !isGiftCardLine(line))
}

export const DELETED_PRODUCT_PREFIX = 'Deleted product: '

/** The SKU and name a report shows for a line: the made-up SKU of a deleted shop product is never shown. */
export function lineLabel(line: UnlinkedLineCandidate & { description: string }): { sku: string; name: string } {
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

function storeCreditBase(order: StoreCreditFacts & { fxRateToBase?: DecimalInput | null }): Decimal {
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

/** One part of an order as stored: its value excluding VAT and the VAT on it. */
type ValueAndVat = { net: Decimal; vat: Decimal }

/** Two VAT amounts this close are one rate: stored line VAT is rounded, and converted at the order's rate. */
const SAME_VAT = new Prisma.Decimal('0.02')
/** What converting every line by its own rate may miss the order total by, and still be rounding. */
const ROUNDING = new Prisma.Decimal('0.05')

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

/**
 * The order facts a refund conversion reads. `totalBase` is what the order sold INCLUDING the counted store credit. `lineVat` (by order line id,
 * gift cards apart) and `shippingVat` give a part's OWN VAT rate; without them a refund of several lines of the whole order cannot be shared out.
 */
export type RefundOrderFacts = {
  totalBase: DecimalInput
  taxBase: DecimalInput
  feeLineIds?: ReadonlySet<string>
  giftCardOnly?: boolean
  lineVat?: ReadonlyMap<string, ValueAndVat>
  shippingVat?: ValueAndVat
} & GiftCardRefundFacts

/** The order's gift card lines, and the products it sold only as a gift card: what `isGiftCardRefundLine` reads. */
export function giftCardRefundFacts(lines: Array<FeeLineCandidate & { id: string; giftCard: boolean | null }>) {
  const products = (card: boolean) => new Set(lines.flatMap((line) => (line.productId && !isFeeLine(line) && isGiftCardLine(line) === card ? [line.productId] : [])))
  const goodsProducts = products(false)
  return {
    giftCardLineIds: new Set(lines.filter(isGiftCardLine).map((line) => line.id)),
    giftCardProductIds: new Set([...products(true)].filter((id) => !goodsProducts.has(id))),
  }
}

/**
 * The facts of an order as its refunds are split: its value (store credit that counts is part of it), its duty, fee and gift card lines, and the
 * VAT of each line and of the shipping. The store credit, shipping and line VAT fields are required: a query that does not select them does not
 * type-check.
 */
export function refundOrderFacts(order: StoreCreditFacts & {
  totalBase: DecimalInput
  taxBase: DecimalInput
  fxRateToBase: DecimalInput | null | undefined
  shippingBase: DecimalInput | null
  lines?: Array<FeeLineCandidate & { id: string; giftCard: boolean | null; totalBase: DecimalInput; taxBase: DecimalInput | null }>
}) {
  const lines = order.lines ?? []
  // The VAT of each part, where every line's is stored: what the lines do not carry of the order's VAT is the shipping's.
  const known = lines.every((line) => line.totalBase != null && line.taxBase != null)
  const lineVat = new Map(known ? lines.filter((line) => !isGiftCardLine(line)).map((line) => [line.id, { net: toDecimal(line.totalBase), vat: toDecimal(line.taxBase!) }]) : [])
  const shippingVat = known && lines.length > 0
    ? { net: toDecimal(order.shippingBase ?? 0), vat: lines.reduce((left, line) => left.sub(toDecimal(line.taxBase!)), toDecimal(order.taxBase)) }
    : undefined
  return {
    lineVat,
    shippingVat,
    totalBase: toDecimal(order.totalBase).add(storeCreditBase(order)),
    taxBase: order.taxBase,
    feeLineIds: new Set(lines.filter((line) => isFeeLine(line)).map((line) => line.id)),
    ...giftCardRefundFacts(lines),
    giftCardOnly: isGiftCardOnlyOrder({ lines }),
  }
}

/** One refund line (or the money on no line) as converted: `amount` is on the asked basis, `unconverted` stays on the recorded one. One of the two is zero. */
export type RefundShare = { part: RefundPart; amount: Decimal; unconverted: Decimal }

/** Whether the whole order, shipping included, is at one VAT rate: its refund is then shared out by value. False where that is not stored. */
function hasOneVatRate(order: RefundOrderFacts): boolean {
  if (!order.shippingVat) return false
  const parts = [...(order.lineVat?.values() ?? []), order.shippingVat]
  const net = parts.reduce((sum, part) => sum.add(part.net), ZERO())
  const vat = parts.reduce((sum, part) => sum.add(part.vat), ZERO())
  if (net.isZero()) return false
  return parts.every((part) => part.vat.sub(part.net.mul(vat).div(net)).abs().lte(SAME_VAT))
}

type WholeOrderShares = {
  /** Per refund line on the asked basis; null where its share is not known. */
  factors: Array<Decimal | null>
  complete: boolean
  /** The target less every known share. */
  remainder: Decimal
}

/**
 * A refund of the whole order, of mixed VAT rates (or rates that are not stored): each line's share from ITS OWN VAT - stored on the refund line,
 * else the rate of the order line (or of the shipping) it gives back. Where exactly one amount is still open (a line, or the money on no line) it
 * is what is left of the order. Any other open line stays unknown: it is never given a share of another line's VAT.
 */
function shareWholeOrder(
  lines: FigureRefundLine[],
  order: RefundOrderFacts,
  { basis, to, target, byLineVat, gap }: { basis: 'NET' | 'GROSS'; to: 'NET' | 'GROSS'; target: Decimal; byLineVat: Array<Decimal | null>; gap: Decimal },
): WholeOrderShares {
  const convert = (amount: Decimal, own: ValueAndVat | undefined) => {
    if (!own || own.net.lte(0) || own.vat.lt(0)) return null
    const gross = own.net.add(own.vat)
    return basis === 'GROSS' && to === 'NET' ? amount.mul(own.net).div(gross) : amount.mul(gross).div(own.net)
  }
  const byOwnRate = lines.map((line, i) => {
    if (byLineVat[i] !== null) return byLineVat[i]!
    const own = line.salesOrderLineId ? order.lineVat?.get(line.salesOrderLineId) : line.lineKind === 'shipping' ? order.shippingVat : undefined
    return convert(toDecimal(line.totalBase), own)
  })
  const hasGap = gap.abs().gt(SAME_AMOUNT)
  const left = (factors: Array<Decimal | null>) => factors.reduce<Decimal>((sum, v) => (v === null ? sum : sum.sub(v)), target)
  const openIn = (factors: Array<Decimal | null>) => factors.filter((v) => v === null).length + (hasGap ? 1 : 0)
  let factors = byOwnRate
  // Rates that do not add back to the order are not the ones it was charged at: only VAT stored on the refund itself is then used.
  if (openIn(factors) === 0 && left(factors).abs().gt(ROUNDING)) factors = byLineVat
  const open = openIn(factors)
  let remainder = left(factors)
  if (open === 1) {
    factors = factors.map((v) => (v === null ? remainder : v))
    return { factors, complete: true, remainder }
  }
  if (open === 0 && factors.length > 0) {
    // Rounding goes to the largest line, not to a row of its own.
    const largest = factors.reduce<number>((best, v, i) => (v!.abs().gt(factors[best]!.abs()) ? i : best), 0)
    factors = factors.map((v, i) => (i === largest ? v!.add(remainder) : v))
    remainder = ZERO()
  }
  return { factors, complete: open === 0, remainder }
}

/**
 * A WHOLE refund's amounts EXCLUDING VAT (`to: 'NET'`) or INCLUDING it (`to: 'GROSS'`), line by line: `lines` is in `refund.lines` order and `rest`
 * is the money no line carries (a credit against the goods). A report that attributes a refund to products converts the whole refund here first
 * and then reads its lines; a refund line must never be converted on its own, or a refund of the whole order cannot be recognised.
 * A gift card carries no VAT, so its amount is the same on both bases.
 *
 * Converted only from stored figures, in this order: already on that basis; the order carries no VAT (both bases are one number); the VAT stored on
 * every refund line (stated by the shop, else the rate frozen when the refund was made); the refund is the whole order (its total on the other basis
 * is the order's own, and `shareWholeOrder` says how much of it is each line's). Otherwise each line with VAT stored on it is converted, and
 * everything else is `unconverted`.
 *
 * `together` is set only on a refund of the whole order whose lines could not all be given their share: what the unconverted ones come to between
 * them, which is exact. `splitRefund` uses it; a report that attributes refunds to products must not.
 */
export function allocateRefund(refund: FigureRefund, order: RefundOrderFacts, to: 'NET' | 'GROSS' = 'NET'): { lines: RefundShare[]; rest: RefundShare; together?: { part: RefundPart; amount: Decimal } } {
  const feeLineIds = order.feeLineIds ?? new Set<string>()
  const header = toDecimal(refund.totalBase)
  const lines = refund.lines ?? []
  const basis = refund.totalsBasis === 'NET' || refund.totalsBasis === 'GROSS' ? refund.totalsBasis : null
  const orderVat = toDecimal(order.taxBase)
  const same = basis === to || orderVat.isZero() || header.isZero()

  const card = lines.map((line) => isGiftCardRefundLine(line, order))
  const base = lines.map((line) => toDecimal(line.totalBase))
  const linesBase = base.reduce((sum, v) => sum.add(v), ZERO())
  const cardBase = base.reduce((sum, v, i) => (card[i] ? sum.add(v) : sum), ZERO())
  const sign = to === 'GROSS' ? 1 : -1
  // Null where the line's VAT is not stored.
  const byLineVat = lines.map((line, i) => {
    if (same || card[i]) return base[i]!
    const vat = basis ? refundLineVatBase(line, basis) : null
    return vat === null ? null : base[i]!.add(vat.mul(sign))
  })

  let factors: Array<Decimal | null> = byLineVat
  let total: Decimal | null = same ? header : null
  /** Set when a whole-order refund's lines cannot each be given their share. */
  let shared: WholeOrderShares | null = null
  if (!same && basis) {
    // A header amount no line carries has no stored VAT of its own.
    if (lines.length > 0 && byLineVat.every((v) => v !== null) && header.sub(linesBase).abs().lte(SAME_AMOUNT)) {
      total = (byLineVat as Decimal[]).reduce((sum, v) => sum.add(v), ZERO())
    } else {
      const orderGross = toDecimal(order.totalBase)
      const from = basis === 'GROSS' ? orderGross : orderGross.sub(orderVat)
      const target = to === 'GROSS' ? orderGross : orderGross.sub(orderVat)
      if (!from.isZero() && header.sub(from).abs().lte(SAME_AMOUNT)) {
        const left = from.sub(cardBase)
        const proportional = base.map((v, i) => (card[i] || left.isZero() ? v : v.mul(target.sub(cardBase)).div(left)))
        if (order.giftCardOnly || hasOneVatRate(order)) {
          total = target
          factors = proportional
        } else {
          shared = shareWholeOrder(lines, order, { basis, to, target, byLineVat, gap: header.sub(linesBase) })
          factors = shared.factors
          if (shared.complete) total = target
        }
      }
    }
  }

  const converted = total !== null
  const shares: RefundShare[] = lines.map((line, i) => {
    const part = refundLinePart(line, feeLineIds, order)
    // There are no goods on an order of gift cards only.
    if (order.giftCardOnly) {
      if (!converted) return { part: 'giftCards', amount: base[i]!, unconverted: ZERO() }
      return { part: part === 'goods' ? 'giftCards' : part, amount: factors[i]!, unconverted: ZERO() }
    }
    const amount = factors[i]
    return amount === null || amount === undefined ? { part, amount: ZERO(), unconverted: base[i]! } : { part, amount, unconverted: ZERO() }
  })
  // Money with no line (or a rounding remainder) is a credit against the goods.
  const restPart: RefundPart = order.giftCardOnly ? 'giftCards' : 'goods'
  const rest: RefundShare = converted
    ? { part: restPart, amount: shares.reduce((left, share) => left.sub(share.amount), total!), unconverted: ZERO() }
    : order.giftCardOnly
      ? { part: restPart, amount: header.sub(linesBase), unconverted: ZERO() }
      : { part: restPart, amount: ZERO(), unconverted: header.sub(linesBase) }
  if (converted || !shared) return { lines: shares, rest }
  // Of the lines left unconverted and the money on no line: exact as one sum, where all of it is the same part of the order.
  const open = [...shares.filter((share) => !share.unconverted.isZero()), ...(rest.unconverted.abs().lte(SAME_AMOUNT) ? [] : [rest])]
  const part = open[0]?.part
  if (!part || open.some((share) => share.part !== part)) return { lines: shares, rest }
  return { lines: shares, rest, together: { part, amount: shared.remainder } }
}

/** Refunded money that no line carries: `value` excludes VAT when `converted`, else it is on the refund's recorded basis. */
export type UnattributedRefund = { value: Decimal; converted: boolean }

/**
 * `allocateRefund`'s `rest` as a report that attributes refunds to products has to account for it; null where there is none (or it is rounding).
 * Such a report MUST state it and must not call a figure it could belong to exact: dropping it understates the credit.
 */
export function unattributedRefund(rest: RefundShare): UnattributedRefund | null {
  if (rest.part !== 'goods') return null
  const converted = rest.unconverted.isZero()
  const value = converted ? rest.amount : rest.unconverted
  return value.abs().lte(SAME_AMOUNT) ? null : { value, converted }
}

/**
 * Which rows unattributed refund money could belong to: EVERY goods product of the order, not only those the refund's lines name. `keys` is the row
 * key (`keyOf`) of each such line that is in `scope` (a report's product filter; null when there is none). `counted` is false when the filter
 * provably excludes the whole order, and the report then leaves the money out altogether. A goods line with no key cannot be proved out, so it
 * keeps the money in, as does an order whose goods lines are not known.
 */
export function unattributedRefundReach<L extends FeeLineCandidate & { giftCard: boolean | null }>(
  orderLines: L[],
  keyOf: (line: L) => string | null,
  scope: ReadonlySet<string> | null = null,
): { counted: boolean; keys: string[] } {
  const ofOrder = orderLines.filter((line) => !isFeeLine(line) && !isGiftCardLine(line)).map(keyOf)
  const keys = [...new Set(ofOrder.flatMap((key) => (key != null && (!scope || scope.has(key)) ? [key] : [])))]
  return { counted: !scope || ofOrder.length === 0 || keys.length > 0 || ofOrder.includes(null), keys }
}

/** `allocateRefund`, summed into goods, shipping, fees and gift cards. */
export function splitRefund(refund: FigureRefund, order: RefundOrderFacts, to: 'NET' | 'GROSS' = 'NET'): RefundSplit {
  const { lines, rest, together } = allocateRefund(refund, order, to)
  const out: RefundSplit = { goods: ZERO(), shipping: ZERO(), fees: ZERO(), giftCards: ZERO(), unconverted: ZERO() }
  for (const share of [...lines, rest]) {
    out[share.part] = out[share.part].add(share.amount)
    if (!together) out.unconverted = out.unconverted.add(share.unconverted)
  }
  // The order's figure is exact even where the lines' shares of it are not.
  if (together) out[together.part] = out[together.part].add(together.amount)
  return out
}

/** A refund line loaded by its own query (a period's credit), with its refund's header and order. */
export type PeriodRefundLineRow = FigureRefundLine & {
  refundId: string
  salesOrderLine?: (FeeLineCandidate & { productId?: string | null }) | null
  refund: PeriodRefundHeader
}

export type PeriodRefundHeader = {
  totalsBasis: string | null
  totalBase: DecimalInput
  totalForeign?: DecimalInput | null
  orderId?: string
  order?: Parameters<typeof refundOrderFacts>[0] | null
}

type PeriodOrderLine = NonNullable<NonNullable<PeriodRefundHeader['order']>['lines']>[number] & { description?: string | null }

/** A period's `UnattributedRefund`, with the lines of its order for `unattributedRefundReach`. */
export type PeriodUnattributedRefund = UnattributedRefund & { refundId: string; orderId: string; totalsBasis: string | null; orderLines: PeriodOrderLine[] }

/**
 * Period refunds converted as `allocateRefund` converts them, each as a whole: `lines` in the order given, and in `unattributed` the money no line
 * carries. `withoutLines` is the period's refunds that have no line at all. The line query MUST return every line of a refund it returns (filter on
 * the refund, never on the line), or a refund of the whole order is not recognised.
 */
export function allocateRefundRows<R extends PeriodRefundLineRow>(
  rows: R[],
  withoutLines: Array<PeriodRefundHeader & { id: string }> = [],
  to: 'NET' | 'GROSS' = 'NET',
): { lines: Array<{ row: R; share: RefundShare }>; unattributed: PeriodUnattributedRefund[] } {
  const byRefund = new Map<string, { refund: PeriodRefundHeader; group: R[] }>()
  for (const row of rows) {
    const entry = byRefund.get(row.refundId)
    if (entry) entry.group.push(row)
    else byRefund.set(row.refundId, { refund: row.refund, group: [row] })
  }
  for (const refund of withoutLines) byRefund.set(refund.id, { refund, group: [] })
  const shares = new Map<R, RefundShare>()
  const unattributed: PeriodUnattributedRefund[] = []
  for (const [refundId, { refund, group }] of byRefund) {
    // With no order to read, nothing is converted.
    const facts: RefundOrderFacts = refund.order ? refundOrderFacts(refund.order) : { totalBase: 0, taxBase: 1 }
    const feeLineIds = new Set(facts.feeLineIds)
    for (const row of group) {
      if (row.salesOrderLineId && row.salesOrderLine && isFeeLine(row.salesOrderLine)) feeLineIds.add(row.salesOrderLineId)
    }
    const allocation = allocateRefund({ totalBase: refund.totalBase, totalForeign: refund.totalForeign, totalsBasis: refund.totalsBasis, lines: group }, { ...facts, feeLineIds }, to)
    group.forEach((row, index) => shares.set(row, allocation.lines[index]!))
    const rest = unattributedRefund(allocation.rest)
    if (!rest) continue
    unattributed.push({ ...rest, refundId, orderId: refund.orderId ?? '', totalsBasis: refund.totalsBasis, orderLines: refund.order?.lines ?? [] })
  }
  return { lines: rows.map((row) => ({ row, share: shares.get(row)! })), unattributed }
}
