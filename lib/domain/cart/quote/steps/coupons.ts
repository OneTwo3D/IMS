import { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { displayedSubtotalExact, subtotalRateUnknown } from '../displayed-subtotal'
import { requireDecimal, sumExact, sumMoney, toExact, toMoney } from '../money'
import { sharePercentCoupon } from '../percent-coupon'
import { toQuoteCurrency, usableRate } from '../shop-rate'
import type { CouponFact, CouponRejection, Money, ProductFact, QuoteFacts, QuoteInput, QuoteLine, QuoteState, QuoteStep, QuoteTraceEntry, UnsupportedCouponWhy } from '../types'
import { applyDiscountRules } from './discount-rules'

/**
 * Step 3: coupons, as WooCommerce 11.3.2 does it (read on 2026-12-24; below, `discounts` is includes/class-wc-discounts.php, `totals` is
 * includes/class-wc-cart-totals.php, `cart` is includes/class-wc-cart.php and `coupon` is includes/class-wc-coupon.php). All in whole pennies.
 *
 * 1. Order: fixed product, then percent, then fixed basket coupons; the same type smallest amount first (totals 369-438; the shop breaks a tie by
 *    the newest coupon, which is not known here, so the order of the codes decides). Lines are taken by unit price, highest first (discounts
 *    93, 294). Not sequential: a percent or product coupon works on the price before other coupons (discounts 380, 443), capped at what is left.
 * 2. Percent: per line floor(line x percent), capped at what is left of it; the coupon's total is the sum of the line amounts x percent, rounded
 *    half DOWN, and the missing pennies go out one at a time (discounts 362-417, 564-592; percent-coupon.ts).
 * 3. Fixed product: the amount for each unit, capped at what is left of the line (discounts 428-468).
 * 4. Fixed basket: floor(amount / number of units) for each unit, repeated while a penny per unit fits, then penny by penny (discounts 479-509).
 *    It goes over every line with something left, also lines its product restrictions name no part of (discounts 332).
 * 5. Validity, in this order (discounts 1265-1278): usage limit, expiry (refused after the instant), minimum and maximum spend, then the products.
 *    Minimum and maximum spend compare with the displayed subtotal, including VAT (discounts 754-810, 1222; cart 1121). A coupon needs one line of
 *    its products and one of its categories (discounts 820, 869); a percent or product coupon needs one line it applies to (978, 1021-1061 in
 *    coupon) and leaves excluded and sale lines out; a basket coupon or store credit is refused by one excluded or sale line (1028-1170).
 * 6. Individual use: it removes the coupons applied before it, and a coupon after it is refused (cart 2127-2190). Loyalty coupons and store credit
 *    combine with everything (a mu-plugin of the shop).
 * 7. Amount, minimum and maximum come from the coupon's own value for the quote currency where it has one, else the GBP value converted
 *    (shop-rate.ts). A percentage is never converted.
 *
 * Unlike the shop, a used-up coupon and one bound to an e-mail address make the quote incomplete (usage counts and addresses are not judged here);
 * store credit bound to an address is taken and noted.
 *
 * Beside a cart-coupon rule (a loyalty coupon keeps the rules on) the rules' amounts are already on the lines: a coupon takes at most what they
 * left. The shop sorts the rules' percent coupons in among the real ones; each line ends at the same total, but where a line is used up, how it is
 * split between rule and coupon can differ.
 */

export type { CouponFact }

type FoundCoupon = Extract<CouponFact, { state: 'found' }>
type AcceptedCoupon = { index: number; coupon: FoundCoupon }

// Store credit is payment, not a discount, and has no place in the order.
const RANK: Record<Exclude<FoundCoupon['kind'], 'store_credit'>, number> = { fixed_product: 1, percent: 2, fixed_cart: 3 }

// A Record, so a new word does not compile until it is listed.
const UNSUPPORTED_WHY: Record<UnsupportedCouponWhy, true> = { discount_type: true, item_limit: true, per_user_limit: true, other: true, not_readable: true }

/** The facts come from an adapter: anything but a listed word is 'other', never copied into the trace. */
const knownWhy = (why: string): UnsupportedCouponWhy => (Object.hasOwn(UNSUPPORTED_WHY, why) ? (why as UnsupportedCouponWhy) : 'other')

const positive = (value: Money | null): Money | null => (value !== null && requireDecimal(value).gt(0) ? value : null)

const isBase = (input: QuoteInput, facts: QuoteFacts) => input.currency === facts.baseCurrency

/** The amount and spend limits of a coupon in the quote currency; a percentage stays as it is. Needs a usable rate outside the base currency. */
export function couponAmounts(coupon: FoundCoupon, input: QuoteInput, facts: QuoteFacts): { amount: string; minimumSpend: Money | null; maximumSpend: Money | null } {
  const own = coupon.perCurrency[input.currency]
  const convert = (value: string) => {
    if (isBase(input, facts)) return toMoney(value)
    const fx = usableRate(facts)
    if (!fx) throw new TypeError('No exchange rate for a coupon amount')
    return toQuoteCurrency(value, fx)
  }
  const limit = (key: 'minimumSpend' | 'maximumSpend') => {
    const base = coupon[key]
    return positive(own?.[key] != null ? toMoney(own[key]) : base === null ? null : convert(base))
  }
  const amount = coupon.kind === 'percent' ? coupon.amount : own?.amount != null ? toMoney(own.amount) : convert(coupon.amount)
  return { amount, minimumSpend: limit('minimumSpend'), maximumSpend: limit('maximumSpend') }
}

type Products = Map<string, ProductFact>

/** The product itself or its variable parent is named. */
function isNamed(products: Products, line: QuoteLine, productIds: string[]): boolean {
  const parent = products.get(line.productId)?.parentProductId
  return productIds.includes(line.productId) || (parent != null && productIds.includes(parent))
}

/** WooCommerce compares a product's categories and all their parents (wc_get_product_cat_ids, discounts 878, 1116). */
const inCategories = (line: QuoteLine, categoryIds: string[]) => line.categoryIdsWithAncestors.some((id) => categoryIds.includes(id))

const isProductCoupon = (coupon: FoundCoupon) => coupon.kind === 'percent' || coupon.kind === 'fixed_product'

/** Whether a percent or product coupon applies to the line. */
function takesLine(products: Products, coupon: FoundCoupon, line: QuoteLine): boolean {
  const { productIds, categoryIds } = coupon
  const listed =
    (productIds.length === 0 && categoryIds.length === 0) || isNamed(products, line, productIds) || inCategories(line, categoryIds)
  return listed && !isNamed(products, line, coupon.excludedProductIds) && !inCategories(line, coupon.excludedCategoryIds) && !(coupon.excludeSaleItems && line.onSale)
}

/** The coupon has a spend limit, and the subtotal it is compared with lacks a VAT rate. */
function spendNotJudged(state: QuoteState, input: QuoteInput, facts: QuoteFacts, coupon: FoundCoupon): boolean {
  const { minimumSpend, maximumSpend } = couponAmounts(coupon, input, facts)
  return (minimumSpend !== null || maximumSpend !== null) && subtotalRateUnknown(state, input, facts)
}

/** The `why` words of a coupon that cannot be judged. */
export type CouponWhy = UnsupportedCouponWhy | 'not gathered' | 'usage limit reached' | 'unreadable date' | 'email restricted'

/** Why the basket refuses the coupon, or null. */
function refusal(state: QuoteState, input: QuoteInput, facts: QuoteFacts, coupon: FoundCoupon): CouponRejection | null {
  if (coupon.expiresAt !== null && Date.parse(input.pricedAt) > Date.parse(coupon.expiresAt)) return 'expired'
  if (!spendNotJudged(state, input, facts, coupon)) {
    const { minimumSpend, maximumSpend } = couponAmounts(coupon, input, facts)
    const subtotal = displayedSubtotalExact(state, input, facts)
    if (minimumSpend !== null && requireDecimal(minimumSpend).gt(subtotal)) return 'minimum_spend'
    if (maximumSpend !== null && requireDecimal(maximumSpend).lt(subtotal)) return 'maximum_spend'
  }

  const products: Products = new Map((facts.products ?? []).map((p) => [p.productId, p]))
  const { lines } = state
  const none = (test: (line: QuoteLine) => boolean) => !lines.some(test)
  if (coupon.productIds.length > 0 && none((line) => isNamed(products, line, coupon.productIds))) return 'not_applicable'
  if (coupon.categoryIds.length > 0 && none((line) => !(coupon.excludeSaleItems && line.onSale) && inCategories(line, coupon.categoryIds))) return 'not_applicable'
  if (isProductCoupon(coupon)) return none((line) => takesLine(products, coupon, line)) ? 'not_applicable' : null
  const excluded = lines.some(
    (line) => (coupon.excludeSaleItems && line.onSale) || isNamed(products, line, coupon.excludedProductIds) || inCategories(line, coupon.excludedCategoryIds),
  )
  return excluded ? 'not_applicable' : null
}

/** Whether the coupon's dates can be read. */
const readable = (coupon: FoundCoupon, input: QuoteInput) =>
  coupon.expiresAt === null || (!Number.isNaN(Date.parse(coupon.expiresAt)) && !Number.isNaN(Date.parse(input.pricedAt)))

const isOrdinary = (coupon: FoundCoupon) => coupon.origin === 'ordinary' && coupon.kind !== 'store_credit'

/** Codes are compared as the shop compares them, without case; they are never stored. */
const sameCode = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * Decides which codes are accepted. Runs before the discount rules, because an accepted ordinary coupon switches them off: ordinary coupons are
 * judged on the basket without rules, then loyalty coupons and store credit on the basket as it will then be.
 */
export const resolveCoupons: QuoteStep = (state, input, facts) => {
  if (input.codes.length === 0) return state
  // A code that does not exist needs no rate to be refused; nothing else can be judged without one.
  if (!isBase(input, facts) && !usableRate(facts)) {
    const missing = input.codes.flatMap((_, index) =>
      facts.coupons?.find((c) => c.index === index)?.state === 'not_found' ? [{ index, reason: 'not_found' as const }] : [],
    )
    return {
      ...state,
      rejectedCodes: [...state.rejectedCodes, ...missing],
      reasons: [...state.reasons, 'no_exchange_rate'],
      trace: [...state.trace, { step: 3, code: 'coupon_no_rate', detail: {} }],
    }
  }

  const rejected: QuoteState['rejectedCodes'] = []
  const trace: QuoteTraceEntry[] = []
  let accepted: AcceptedCoupon[] = []
  let unsupported = false
  let notJudged = false
  const details: QuoteState['details'] = []
  const incomplete = (index: number, why: CouponWhy) => {
    unsupported = true
    details.push({ reason: 'unsupported_coupon', code: index, why })
    trace.push({ step: 3, code: 'coupon_unsupported', detail: { index, why } })
  }

  const found: AcceptedCoupon[] = []
  input.codes.forEach((_, index) => {
    const fact = facts.coupons?.find((c) => c.index === index)
    if (!fact) return incomplete(index, 'not gathered')
    if (fact.state === 'not_found') return rejected.push({ index, reason: 'not_found' })
    if (fact.state === 'unsupported') return incomplete(index, knownWhy(fact.why))
    found.push({ index, coupon: fact })
  })

  const judge = ({ index, coupon }: AcceptedCoupon, basket: QuoteState) => {
    if (coupon.usageLimitReached) return incomplete(index, 'usage limit reached')
    if (!readable(coupon, input)) return incomplete(index, 'unreadable date')
    const reason = refusal(basket, input, facts, coupon)
    if (reason !== null) return rejected.push({ index, reason })
    if (coupon.emailRestricted && coupon.kind !== 'store_credit') return incomplete(index, 'email restricted')
    if (accepted.some((other) => sameCode(input.codes[other.index], input.codes[index]))) return rejected.push({ index, reason: 'already_applied' })
    if (isOrdinary(coupon)) {
      if (coupon.individualUse) {
        rejected.push(...accepted.filter((other) => isOrdinary(other.coupon)).map((other) => ({ index: other.index, reason: 'individual_use' as const })))
        accepted = accepted.filter((other) => !isOrdinary(other.coupon))
      } else if (accepted.some((other) => isOrdinary(other.coupon) && other.coupon.individualUse)) {
        return rejected.push({ index, reason: 'individual_use' })
      }
    }
    if (coupon.emailRestricted) trace.push({ step: 3, code: 'credit_email_restricted', detail: { index } })
    if (spendNotJudged(basket, input, facts, coupon)) {
      notJudged = true
      trace.push({ step: 3, code: 'coupon_spend_not_judged', detail: { index } })
    }
    accepted.push({ index, coupon })
  }

  for (const entry of found.filter((e) => isOrdinary(e.coupon))) judge(entry, state)
  const ordinaryCouponAccepted = accepted.length > 0
  const basket = ordinaryCouponAccepted ? state : applyDiscountRules(state, input, facts)
  for (const entry of found.filter((e) => !isOrdinary(e.coupon))) judge(entry, basket)

  return {
    ...state,
    ordinaryCouponAccepted,
    freeShippingByCoupon: accepted.some((a) => a.coupon.freeShipping),
    acceptedCoupons: accepted.map((a) => a.index).sort((a, b) => a - b),
    rejectedCodes: [...state.rejectedCodes, ...rejected].sort((a, b) => a.index - b.index),
    spendNotJudged: notJudged,
    details: [...state.details, ...details],
    // A limit that could not be judged must never let the quote be complete.
    reasons: [...state.reasons, ...(unsupported ? ['unsupported_coupon' as const] : []), ...(notJudged ? ['tax_rate_missing' as const] : [])],
    trace: [...state.trace, ...trace],
  }
}

const pennies = (value: Decimal) => value.mul(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP)
const fromPennies = (value: Decimal) => value.div(100).toFixed(2)

/** A line in whole pennies: the item's price, and what rules and earlier coupons have taken off it. */
type Work = { line: QuoteLine; price: Decimal; taken: Decimal; coupons: Decimal }

const total = (amounts: Decimal[]) => amounts.reduce((sum, amount) => sum.add(amount), toDecimal(0))
const couponTotal = (lines: Work[]) => total(lines.map((work) => work.coupons))

const left = (work: Work) => (work.price.gt(work.taken) ? work.price.sub(work.taken) : toDecimal(0))

function take(work: Work, amount: Decimal): Decimal {
  const rest = left(work)
  const part = amount.lt(rest) ? amount : rest
  work.taken = work.taken.add(part)
  work.coupons = work.coupons.add(part)
  return part
}

/** The amount for each unit of each line, as far as the line has it. Returns what was taken. */
const perUnit = (lines: Work[], amount: Decimal) => total(lines.map((work) => take(work, amount.mul(work.line.quantity))))

function fixedBasket(lines: Work[], amount: Decimal): void {
  const open = lines.filter((work) => left(work).gt(0))
  const units = open.reduce((sum, work) => sum + work.line.quantity, 0)
  if (units === 0 || amount.lte(0)) return
  const each = amount.div(units).toDecimalPlaces(0, Prisma.Decimal.ROUND_FLOOR)
  if (each.gt(0)) {
    const taken = perUnit(open, each)
    if (taken.gt(0) && taken.lt(amount)) fixedBasket(open, amount.sub(taken))
    return
  }
  let missing = amount
  for (const work of open) {
    for (let unit = 0; unit < work.line.quantity && missing.gt(0); unit++) missing = missing.sub(take(work, toDecimal(1)))
  }
}

/** The line amounts of a past order (`facts.recordedLines`) in place of computed discounts. A line the order does not tell is unjudged. */
function recordedDiscounts(state: QuoteState, recorded: NonNullable<QuoteFacts['recordedLines']>): QuoteState {
  let missing = false
  const lines = state.lines.map((line) => {
    const amounts = recorded.find((entry) => entry.productId === line.productId)
    if (!amounts) {
      missing = true
      return line
    }
    const gross = requireDecimal(line.unitPrice).mul(line.quantity)
    const priceChange = gross.sub(requireDecimal(amounts.subtotal))
    const couponDiscount = requireDecimal(amounts.subtotal).sub(requireDecimal(amounts.total))
    return { ...line, rulePriceChange: toExact(priceChange), ruleDiscount: toExact(priceChange), couponDiscount: toMoney(couponDiscount), net: toExact(requireDecimal(amounts.total)) }
  })
  return {
    ...state,
    lines,
    reasons: missing ? [...state.reasons, 'unsupported_coupon'] : state.reasons,
    totals: lineTotals(state, lines),
    trace: [...state.trace, { step: 3, code: missing ? 'recorded_discounts_missing' : 'recorded_discounts', detail: {} }],
  }
}

const lineTotals = (state: QuoteState, lines: QuoteLine[]): QuoteState['totals'] => ({
  ...state.totals,
  goodsSubtotal: toMoney(sumExact(lines.map((l) => toExact(requireDecimal(l.unitPrice).mul(l.quantity))))),
  ruleDiscountTotal: toMoney(sumExact(lines.map((l) => l.ruleDiscount))),
  couponDiscountTotal: sumMoney(lines.map((l) => l.couponDiscount)),
  goodsNet: toMoney(sumExact(lines.map((l) => l.net))),
})

export const applyCoupons: QuoteStep = (state, input, facts) => {
  if (state.lines.length === 0) return state
  if (facts.recordedLines) return recordedDiscounts(state, facts.recordedLines)
  const products: Products = new Map((facts.products ?? []).map((p) => [p.productId, p]))
  const itemPrice = (line: QuoteLine) => requireDecimal(line.unitPrice).mul(line.quantity).sub(requireDecimal(line.rulePriceChange))
  const lines: Work[] = state.lines.map((line) => ({
    line,
    price: pennies(itemPrice(line)),
    taken: pennies(requireDecimal(line.ruleDiscount).sub(requireDecimal(line.rulePriceChange))),
    coupons: toDecimal(0),
  }))
  // Highest unit price first; the sort is stable, so equal prices keep the basket order.
  const dearestFirst = [...lines].sort((a, b) => itemPrice(b.line).mul(a.line.quantity).comparedTo(itemPrice(a.line).mul(b.line.quantity)))

  const coupons = state.acceptedCoupons
    .flatMap((index) => {
      const fact = facts.coupons?.find((c) => c.index === index)
      if (fact?.state !== 'found') return []
      const { kind } = fact
      if (kind === 'store_credit') return []
      return [{ index, coupon: fact, kind, amount: requireDecimal(couponAmounts(fact, input, facts).amount) }]
    })
    .sort((a, b) => RANK[a.kind] - RANK[b.kind] || a.amount.comparedTo(b.amount) || a.index - b.index)

  const trace: QuoteTraceEntry[] = []
  for (const { index, coupon, amount: signed } of coupons) {
    const amount = signed.lt(0) ? toDecimal(0) : signed
    const before = couponTotal(lines)
    const targets = dearestFirst.filter((work) => left(work).gt(0) && takesLine(products, coupon, work.line))
    if (coupon.kind === 'fixed_cart') {
      fixedBasket(dearestFirst, pennies(amount))
    } else if (coupon.kind === 'fixed_product') {
      perUnit(targets, pennies(amount))
    } else {
      // Kept in basket order: sharePercentCoupon orders them itself.
      const shared = lines.filter((work) => targets.includes(work))
      const shares = sharePercentCoupon(
        shared.map((work) => ({ amount: toExact(itemPrice(work.line)), quantity: work.line.quantity, taken: fromPennies(work.taken) })),
        { part: toExact(amount), of: '100' },
      )
      shared.forEach((work, i) => take(work, pennies(requireDecimal(shares[i]))))
    }
    trace.push({ step: 3, code: 'coupon_applied', detail: { index, amount: fromPennies(couponTotal(lines).sub(before)) } })
  }

  const applied = lines.map(({ line, coupons: taken }) => {
    const couponDiscount = taken.div(100)
    const net = requireDecimal(line.unitPrice).mul(line.quantity).sub(requireDecimal(line.ruleDiscount)).sub(couponDiscount)
    // A penny rounded up on a price with a fraction of a penny leaves nothing, not less than nothing.
    return { ...line, couponDiscount: couponDiscount.toFixed(2), net: toExact(net.lt(0) ? toDecimal(0) : net) }
  })
  return {
    ...state,
    lines: applied,
    totals: lineTotals(state, applied),
    trace: [...state.trace, ...trace],
  }
}
