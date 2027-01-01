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

/** The order facts a refund conversion reads. `totalBase` is what the order sold INCLUDING the counted store credit. */
export type RefundOrderFacts = { totalBase: DecimalInput; taxBase: DecimalInput; feeLineIds?: ReadonlySet<string>; giftCardOnly?: boolean } & GiftCardRefundFacts

/**
 * The facts of an order as its refunds are split: its value (store credit that counts is part of it), its duty, fee and gift card lines.
 * `lines` needs `id`, `productId` and `giftCard`. The store credit fields are required: a query that does not select them does not type-check.
 */
export function refundOrderFacts(order: StoreCreditFacts & {
  totalBase: DecimalInput
  taxBase: DecimalInput
  fxRateToBase: DecimalInput | null | undefined
  lines?: Array<FeeLineCandidate & { id: string; giftCard: boolean | null }>
}) {
  const lines = order.lines ?? []
  const products = (card: boolean) => new Set(lines.flatMap((line) => (line.productId && !isFeeLine(line) && isGiftCardLine(line) === card ? [line.productId] : [])))
  const goodsProducts = products(false)
  return {
    totalBase: toDecimal(order.totalBase).add(storeCreditBase(order)),
    taxBase: order.taxBase,
    feeLineIds: new Set(lines.filter((line) => isFeeLine(line)).map((line) => line.id)),
    giftCardLineIds: new Set(lines.filter(isGiftCardLine).map((line) => line.id)),
    giftCardProductIds: new Set([...products(true)].filter((id) => !goodsProducts.has(id))),
    giftCardOnly: isGiftCardOnlyOrder({ lines }),
  }
}

/** One refund line (or the money on no line) as converted: `amount` is on the asked basis, `unconverted` stays on the recorded one. One of the two is zero. */
export type RefundShare = { part: RefundPart; amount: Decimal; unconverted: Decimal }

/**
 * A WHOLE refund's amounts EXCLUDING VAT (`to: 'NET'`) or INCLUDING it (`to: 'GROSS'`), line by line: `lines` is in `refund.lines` order and `rest`
 * is the money no line carries (a credit against the goods). A report that attributes a refund to products converts the whole refund here first
 * and then reads its lines; a refund line must never be converted on its own, or a refund of the whole order cannot be recognised.
 * A gift card carries no VAT, so its amount is the same on both bases.
 *
 * Converted only from stored figures, in this order: already on that basis; the order carries no VAT (both bases are one number); the VAT stored on
 * every refund line (stated by the shop, else the rate frozen when the refund was made); the refund is the whole order (its total on the other basis
 * is the order's own). Otherwise each line with VAT stored on it is converted, and everything else is `unconverted`.
 */
export function allocateRefund(refund: FigureRefund, order: RefundOrderFacts, to: 'NET' | 'GROSS' = 'NET'): { lines: RefundShare[]; rest: RefundShare } {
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
  if (!same && basis) {
    // A header amount no line carries has no stored VAT of its own.
    if (lines.length > 0 && byLineVat.every((v) => v !== null) && header.sub(linesBase).abs().lte(SAME_AMOUNT)) {
      total = (byLineVat as Decimal[]).reduce((sum, v) => sum.add(v), ZERO())
    } else {
      const orderGross = toDecimal(order.totalBase)
      const from = basis === 'GROSS' ? orderGross : orderGross.sub(orderVat)
      const target = to === 'GROSS' ? orderGross : orderGross.sub(orderVat)
      if (!from.isZero() && header.sub(from).abs().lte(SAME_AMOUNT)) {
        total = target
        const left = from.sub(cardBase)
        factors = base.map((v, i) => (card[i] || left.isZero() ? v : v.mul(target.sub(cardBase)).div(left)))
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
  return { lines: shares, rest }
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
  const { lines, rest } = allocateRefund(refund, order, to)
  const out: RefundSplit = { goods: ZERO(), shipping: ZERO(), fees: ZERO(), giftCards: ZERO(), unconverted: ZERO() }
  for (const share of [...lines, rest]) {
    out[share.part] = out[share.part].add(share.amount)
    out.unconverted = out.unconverted.add(share.unconverted)
  }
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
