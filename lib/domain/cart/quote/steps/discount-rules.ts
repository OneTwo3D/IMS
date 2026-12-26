import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import type { Adjustment, DiscountRule, RuleCondition, RuleFilter } from '../../rules/types'
import { requireDecimal, toExact } from '../money'
import { sharePercentCoupon } from '../percent-coupon'
import type { ProductFact, QuoteFacts, QuoteInput, QuoteLine, QuoteState, QuoteStep, QuoteTraceEntry } from '../types'

/**
 * Step 2: discount rules, as Woo Discount Rules 2.6.18 does it with the shop's settings (calculate_discount_from = regular_price,
 * apply_product_discount_to = biggest_discount, disable_coupon_when_rule_applied = disable_rules, apply_cart_discount_as = coupon).
 * Read on 2026-12-24 in the source of the version the shop runs. Below, WDR is woo-discount-rules/v2/App and PRO is woo-discount-rules-pro/App.
 *
 * 1. An accepted ordinary coupon switches every rule off (WDR/Controllers/ManageDiscount.php 1255, 1374). Loyalty coupons and store credit do
 *    not: a mu-plugin of the shop keeps the rules on for those.
 * 2. Filters (WDR/Helpers/Filter.php 65, 184, 341, 368): an including filter that matches lets the product in, every excluding filter must
 *    pass, excluding filters alone match nothing, and a rule without filters matches every product. A product filter that names a parent takes
 *    its variants; so does a SKU filter with the parent's SKU (found only when the parent is among the product facts). Categories are the
 *    product's OWN, no parents (`categoryIds`; WDR/Helpers/Woocommerce.php 286-303), here and for buy X get Y (PRO/Rules/Cheapest.php 323).
 * 3. Per unit, from the regular price, not rounded (WDR/Helpers/Rule.php 993): percentage, at most 100; flat, at most the price; fixed price,
 *    the price less the smaller of value and price. A negative value gives nothing.
 * 4. One rule per line, the biggest discount, no stacking (WDR/Controllers/DiscountCalculator.php 1149). A tie goes to the lowest priority
 *    number (rules are read in that order, WDR/Models/DBTable.php 193), then the lowest id (the shop leaves that to the database).
 * 5. Exclusive (DiscountCalculator.php 448): the lines are searched in basket order, and the first exclusive rule that gives one of them a
 *    discount becomes the only rule for the whole basket. For sale items see below.
 * 6. Bulk (Rule.php 871, 947): 'filter_set' adds up the lines that pass the filters; ranges are inclusive; outside them there is nothing.
 * 7. 'price' (DiscountCalculator.php 837, ManageDiscount.php 1428): the item price becomes the regular price less the discount. In the shop also
 *    on a sale item, where it can end above the sale price (see SALE ITEMS below).
 * 8. 'cart_coupon' (ManageDiscount.php 920, 1138, 1153, 1428): the winning line's item price is ALSO set, to the price the rule was worked from,
 *    the regular one, so in the shop a sale item loses its sale price (see SALE ITEMS below). The coupon is D (discount per unit x quantity over the rule's lines) as a percentage
 *    of the current price of all lines whose parent product is among the rule's lines, then shared and rounded as a percent coupon
 *    (percent-coupon.ts). Each such coupon works on the price before the others.
 * 9. Buy X get Y (PRO/Rules/CheapestCommon.php calculateDiscountForAnItemIndividual and calculateDiscountForCartItems; Cheapest.php 218, 365;
 *    BuyXGetY.php 231, 463). countBy 'filter_set': the lines that pass the filters are counted together and the units are given once. countBy 'line':
 *    with the cheapest in categories, EVERY filtered line whose own quantity is in the range gives its units, on the cheapest units not yet given;
 *    with named products the shop gives them once, for the first such line. 'recursive' gives the units once for every full `buy.quantity` counted
 *    and ignores `maxQuantity`; a `buy.quantity` below 1 gives nothing. The cheapest product is found by the price it sells at (a tie takes the
 *    earlier line), takes what it has units for and passes the rest on. With named products, each one gets the units. The discount is from the
 *    regular price and, averaged over the line's quantity, competes with the other rules on that line. The shop only changes prices for these; the
 *    rule's own `applyAs` is followed here.
 *
 * SALE ITEMS differ from the shop on purpose (owner's decision): a product on sale sells at the LOWER of its sale price and the rule's price. A rule's
 * offer on a sale line counts only where it is greater than what the sale saves on the whole line ((regular - sale) x quantity); else it wins nothing.
 * The exclusive rule is chosen as the shop chooses it, from the offers before that test; one whose offers ALL lost is passed over (and told in the
 * trace). A line that kept its sale price against a rule in play is no target of a cart-coupon rule shared over its parent product. Filters,
 * conditions and quantities are judged as before. `facts.saleAgainstRule: 'shop'` gives the shop's behaviour, for the comparison with past shop
 * orders only.
 *
 * Not verified on the shop, because no live rule is of that kind: the role condition, buy X get Y with named products, recursive, exclusive,
 * flat and fixed-price adjustments. Confirmed from code only: points 7 and 8 on a sale item.
 *
 * Where named-product buy X get Y and exclusive named-product rules differ from the shop: a `free_product` rule adds an extra item to the basket there
 * and a missing named product is added automatically (here only what is in the basket is discounted); products are matched as named, variants under
 * their parent, not through the shop's variant choice; and an exclusive named-product rule counts once its range is met in the shop, even with no
 * named product in the basket, while here it counts only when it gives a line a discount.
 *
 * Anything rules/types.ts cannot express is unsupported and is reported by the importer (rules/parse-woo-rules.ts): among others rule languages,
 * a maximum discount sum, bulk or buy X get Y counted per variable product, conditions joined by "or", and two cart-coupon rules with one label
 * (the shop collapses them into one coupon). A rule whose usage limit is reached is left out.
 */

const GUEST_ROLE = 'woo_discount_rules_guest'

type Basket = { lines: QuoteLine[]; products: Map<string, ProductFact>; input: QuoteInput; facts: QuoteFacts }

const parentKey = (basket: Basket, line: QuoteLine) => basket.products.get(line.productId)?.parentProductId ?? line.productId

/** The product itself or its variable parent is named. */
const isNamed = (basket: Basket, line: QuoteLine, productIds: string[]) =>
  productIds.includes(line.productId) || productIds.includes(parentKey(basket, line))

const shares = (a: string[], b: string[]) => a.some((value) => b.includes(value))

function isListed(basket: Basket, line: QuoteLine, filter: RuleFilter): boolean {
  switch (filter.kind) {
    case 'all_products': return true
    case 'products': return isNamed(basket, line, filter.productIds)
    case 'categories': return shares(line.categoryIds, filter.categoryIds)
    case 'brands': return shares(basket.products.get(line.productId)?.brandIds ?? [], filter.brandIds)
    case 'skus': {
      const parentSku = basket.products.get(parentKey(basket, line))?.sku
      return filter.skus.includes(line.sku) || (parentSku !== undefined && filter.skus.includes(parentSku))
    }
    case 'on_sale': return line.onSale
  }
}

const excludes = (filter: RuleFilter) => filter.kind !== 'all_products' && filter.method === 'not_in_list'

function passesFilters(basket: Basket, line: QuoteLine, filters: RuleFilter[]): boolean {
  if (filters.length === 0) return true
  return filters.some((f) => !excludes(f) && isListed(basket, line, f)) && filters.every((f) => !excludes(f) || !isListed(basket, line, f))
}

const totalQuantity = (lines: QuoteLine[]) => lines.reduce((sum, line) => sum + line.quantity, 0)

function holds(basket: Basket, condition: RuleCondition): boolean {
  if (condition.kind === 'cart_products') {
    return totalQuantity(basket.lines.filter((line) => isNamed(basket, line, condition.productIds))) >= condition.minQuantity
  }
  const roles = basket.input.customer.kind === 'guest' ? [GUEST_ROLE] : basket.facts.customerRoles
  if (!roles) return false // not known: neither "has" nor "has not" is met
  return shares(roles, condition.roles) === (condition.method === 'in_list')
}

/** A date of the rule cannot be read, or the rule has a date and the quote's instant cannot be read. */
function unreadableDate(rule: DiscountRule, pricedAt: string): boolean {
  const dates = [rule.dateFrom, rule.dateTo].filter((date) => date !== null)
  return dates.length > 0 && [pricedAt, ...dates].some((date) => Number.isNaN(Date.parse(date)))
}

/** Dates are compared with the quote's instant; both ends count. The gathering asks it too: a rule out of date needs no shop terms. */
export function inDate(rule: DiscountRule, pricedAt: string): boolean {
  const at = Date.parse(pricedAt)
  return (rule.dateFrom === null || Date.parse(rule.dateFrom) <= at) && (rule.dateTo === null || at <= Date.parse(rule.dateTo))
}

const atMost = (value: Decimal, limit: Decimal) => (value.gt(limit) ? limit : value)

function perUnit(adjustment: Adjustment | 'free', regular: Decimal): Decimal {
  if (adjustment === 'free') return regular
  const value = requireDecimal(adjustment.value)
  if (value.lt(0)) return toDecimal(0)
  if (adjustment.type === 'percentage') return regular.mul(atMost(value, toDecimal(100))).div(100)
  return adjustment.type === 'flat' ? atMost(value, regular) : regular.sub(atMost(value, regular))
}

const regularPrice = (line: QuoteLine) => requireDecimal(line.regularUnitPrice)

/** How many units a buy X get Y rule gives for this many bought. */
function earnedUnits(rule: Extract<DiscountRule, { type: 'buy_x_get_y' }>, counted: number): number {
  const { quantity, maxQuantity } = rule.buy
  if (quantity < 1 || counted < quantity) return 0
  if (rule.recursive) return Math.floor(counted / quantity) * rule.get.quantity
  return maxQuantity === null || counted <= maxQuantity ? rule.get.quantity : 0
}

/** Units of the product a buy X get Y rule gives, by line position. `passing` marks the lines that pass the rule's filters. */
function freeUnits(basket: Basket, rule: Extract<DiscountRule, { type: 'buy_x_get_y' }>, passing: boolean[]): Map<number, number> {
  const filtered = basket.lines.filter((_, i) => passing[i])
  const earned = (rule.countBy === 'filter_set' ? [totalQuantity(filtered)] : filtered.map((line) => line.quantity))
    .map((counted) => earnedUnits(rule, counted))
    .filter((units) => units > 0)

  const given = new Map<number, number>()
  /** Hands out units in the order of the lines, never more than a line still has. */
  const hand = (indexes: number[], units: number) => {
    let left = units
    for (const index of indexes) {
      const have = given.get(index) ?? 0
      const take = Math.min(left, basket.lines[index].quantity - have)
      if (take > 0) given.set(index, have + take)
      left -= take
    }
  }
  const positions = basket.lines.map((_, index) => index)
  const from = rule.get.from
  if (from.kind === 'products') {
    if (earned.length === 0) return given
    for (const productId of new Set(from.productIds)) hand(positions.filter((i) => isNamed(basket, basket.lines[i], [productId]) && !given.has(i)), earned[0])
  } else {
    const price = (i: number) => requireDecimal(basket.lines[i].unitPrice)
    const cheapest = positions.filter((i) => shares(basket.lines[i].categoryIds, from.categoryIds)).sort((a, b) => price(a).comparedTo(price(b)))
    for (const units of earned) hand(cheapest, units)
  }
  return given
}

/** Whether the rule's discount on the whole line leaves it dearer than, or as dear as, its sale price. */
function lostToSale(basket: Basket, line: QuoteLine, discount: Decimal): boolean {
  if (!line.onSale || basket.facts.saleAgainstRule === 'shop') return false
  return discount.lte(regularPrice(line).sub(requireDecimal(line.unitPrice)).mul(line.quantity))
}

/** `lines`: the discount a rule gives each line it gives one, on the whole line. `lost`: the sale lines whose offer does not beat the sale price. */
type Offered = { rule: DiscountRule; lines: Map<number, Decimal>; lost: number[] }

function offers(basket: Basket, rule: DiscountRule): Offered {
  const passing = basket.lines.map((line) => passesFilters(basket, line, rule.filters))
  const counted = totalQuantity(basket.lines.filter((_, i) => passing[i]))
  const result = new Map<number, Decimal>()
  const lost: number[] = []
  const offer = (index: number, adjustment: Adjustment | 'free', units: number) => {
    const total = perUnit(adjustment, regularPrice(basket.lines[index])).mul(units)
    if (!total.gt(0)) return
    if (lostToSale(basket, basket.lines[index], total)) lost.push(index)
    else result.set(index, total)
  }

  if (rule.type === 'buy_x_get_y') {
    for (const [index, units] of freeUnits(basket, rule, passing)) offer(index, rule.get.adjustment, units)
    return { rule, lines: result, lost }
  }
  basket.lines.forEach((line, index) => {
    if (!passing[index]) return
    if (rule.type === 'simple') return offer(index, rule.adjustment, line.quantity)
    const quantity = rule.countBy === 'line' ? line.quantity : counted
    const range = rule.ranges.find((r) => quantity >= r.from && (r.to === null || quantity <= r.to))
    if (range) offer(index, range.adjustment, line.quantity)
  })
  return { rule, lines: result, lost }
}

/** Lowest priority number first, then lowest id (numbers as numbers). */
const byPriority = (a: DiscountRule, b: DiscountRule) =>
  a.priority - b.priority || a.id.length - b.id.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

type Winner = { rule: DiscountRule; amount: Decimal }

/**
 * The only rule of the basket, where an exclusive rule is in it: the first one, line by line and then by priority, that offers a line something,
 * before the sale prices are looked at. One with no offer left after them is passed over.
 */
function exclusiveRule(basket: Basket, offered: Offered[]): { only: Offered | undefined; passedOver: Offered[] } {
  const passedOver = new Set<Offered>()
  for (let index = 0; index < basket.lines.length; index++) {
    for (const o of offered) {
      if (!o.rule.exclusive || !(o.lines.has(index) || o.lost.includes(index))) continue
      if (o.lines.size > 0) return { only: o, passedOver: [...passedOver] }
      passedOver.add(o)
    }
  }
  return { only: undefined, passedOver: [...passedOver] }
}

/**
 * The winning rule of each line; for each sale line that kept its sale price the rules in play that lost to it, by priority; and the exclusive
 * rules passed over because all their offers lost. A rule that the exclusive rule switches off is not in play.
 */
function winners(basket: Basket, rules: DiscountRule[]): { won: (Winner | undefined)[]; keptSale: (string[] | undefined)[]; passedOver: string[] } {
  const offered = rules
    .filter((rule) => inDate(rule, basket.input.pricedAt) && rule.conditions.every((c) => holds(basket, c)))
    .sort(byPriority)
    .map((rule) => offers(basket, rule))
  const { only, passedOver } = exclusiveRule(basket, offered)
  const inPlay = only ? offered.filter((o) => o === only || passedOver.includes(o)) : offered

  const won = basket.lines.map((_, index) => {
    let best: Winner | undefined
    for (const { rule, lines } of inPlay) {
      const amount = lines.get(index)
      if (amount && (!best || amount.gt(best.amount))) best = { rule, amount }
    }
    return best
  })
  const keptSale = basket.lines.map((_, index) => {
    const ids = won[index] ? [] : inPlay.filter((o) => o.lost.includes(index)).map((o) => o.rule.id)
    return ids.length > 0 ? ids : undefined
  })
  return { won, keptSale, passedOver: passedOver.map((o) => o.rule.id) }
}

/** The lines with the winning rules applied. */
function discounted(basket: Basket, won: (Winner | undefined)[], keptSale: (string[] | undefined)[]): QuoteLine[] {
  const { lines } = basket
  const listTotal = lines.map((line) => requireDecimal(line.unitPrice).mul(line.quantity))

  // What the item price itself changes by: down to the discounted price for a 'price' rule, to the regular price for a cart-coupon rule.
  const priceChange = lines.map((line, i) => {
    const winner = won[i]
    if (!winner) return toDecimal(0)
    const regularTotal = regularPrice(line).mul(line.quantity)
    return listTotal[i].sub(winner.rule.applyAs === 'price' ? regularTotal.sub(winner.amount) : regularTotal)
  })
  const current = lines.map((_, i) => listTotal[i].sub(priceChange[i]))

  const couponRules = new Map<string, { rule: DiscountRule; amount: Decimal; parents: Set<string> }>()
  won.forEach((winner, i) => {
    if (!winner || winner.rule.applyAs !== 'cart_coupon') return
    const entry = couponRules.get(winner.rule.id) ?? { rule: winner.rule, amount: toDecimal(0), parents: new Set<string>() }
    entry.amount = entry.amount.add(winner.amount)
    entry.parents.add(parentKey(basket, lines[i]))
    couponRules.set(winner.rule.id, entry)
  })

  const coupons = [...couponRules.values()].map((entry) => {
    const targets = lines.map((_, i) => i).filter((i) => !keptSale[i] && entry.parents.has(parentKey(basket, lines[i])))
    const base = targets.reduce((sum, i) => sum.add(current[i]), toDecimal(0))
    return { ...entry, targets, base }
  })
  // The shop applies percent coupons with the smallest percentage first.
  coupons.sort((a, b) => a.amount.mul(b.base).comparedTo(b.amount.mul(a.base)) || byPriority(a.rule, b.rule))

  const taken = lines.map(() => toDecimal(0))
  for (const { amount, targets, base } of coupons) {
    const result = sharePercentCoupon(
      targets.map((i) => ({ amount: toExact(current[i]), quantity: lines[i].quantity, taken: taken[i].toFixed(2) })),
      { part: toExact(amount), of: toExact(base) },
    )
    targets.forEach((i, position) => { taken[i] = taken[i].add(result[position]) })
  }

  return lines.map((line, i) => {
    // A penny rounded up on a price with a fraction of a penny may not take the line below nothing.
    const ruleDiscount = priceChange[i].add(atMost(taken[i], current[i]))
    return {
      ...line,
      ruleDiscount: toExact(ruleDiscount),
      rulePriceChange: toExact(priceChange[i]),
      net: toExact(listTotal[i].sub(ruleDiscount).sub(line.couponDiscount)),
    }
  })
}

export const applyDiscountRules: QuoteStep = (state: QuoteState, input, facts) => {
  if (state.ordinaryCouponAccepted) {
    return { ...state, trace: [...state.trace, { step: 2, code: 'rules_off_by_coupon', detail: {} }] }
  }
  if (!facts.rules && state.lines.length === 0) return state
  // Rules that were not gathered, or that hold one the engine does not understand, are never read as "no rules".
  if (!facts.rules?.ok) {
    const refused: QuoteTraceEntry[] = (facts.rules?.unsupported ?? []).map(({ ruleId, why }) => ({ step: 2, code: 'rule_unsupported', detail: { ruleId, why } }))
    const trace: QuoteTraceEntry[] = refused.length > 0 ? refused : [{ step: 2, code: 'rules_unusable', detail: { why: facts.rules ? 'no_rule_named' : 'not_gathered' } }]
    return { ...state, reasons: [...state.reasons, 'unsupported_rule'], trace: [...state.trace, ...trace] }
  }

  // A date that cannot be read is a rule the engine does not understand, not a rule that is out of date.
  const unreadable = facts.rules.rules.filter((rule) => unreadableDate(rule, input.pricedAt))
  if (unreadable.length > 0) {
    const trace: QuoteTraceEntry[] = unreadable.map((rule) => ({ step: 2, code: 'rule_unsupported', detail: { ruleId: rule.id, why: 'unreadable date' } }))
    return { ...state, reasons: [...state.reasons, 'unsupported_rule'], trace: [...state.trace, ...trace] }
  }

  // A role condition cannot be judged for a customer whose roles are not known: neither "has" nor "has not".
  if (input.customer.kind === 'customer' && !facts.customerRoles) {
    const asking = facts.rules.rules.filter((rule) => inDate(rule, input.pricedAt) && rule.conditions.some((c) => c.kind === 'customer_role'))
    if (asking.length > 0) {
      const trace: QuoteTraceEntry[] = asking.map((rule) => ({ step: 2, code: 'rule_unsupported', detail: { ruleId: rule.id, why: 'customer_roles_unknown' } }))
      return { ...state, reasons: [...state.reasons, 'unsupported_rule'], trace: [...state.trace, ...trace] }
    }
  }

  const basket: Basket = { lines: state.lines, products: new Map((facts.products ?? []).map((p) => [p.productId, p])), input, facts }
  const { won, keptSale, passedOver } = winners(basket, facts.rules.rules)
  const trace: QuoteTraceEntry[] = won.flatMap((winner, i) =>
    winner
      ? [{ step: 2 as const, code: 'rule_applied', detail: { ruleId: winner.rule.id, productId: state.lines[i].productId, amount: toExact(winner.amount) } }]
      : [],
  )
  const kept: QuoteTraceEntry[] = keptSale.flatMap((ids, i) =>
    ids ? [{ step: 2 as const, code: 'sale_price_kept', detail: { productId: state.lines[i].productId, ruleIds: ids.join(',') } }] : [])
  const passed: QuoteTraceEntry[] = passedOver.map((ruleId) => ({ step: 2, code: 'exclusive_rule_passed_over', detail: { ruleId } }))
  return { ...state, lines: discounted(basket, won, keptSale), trace: [...state.trace, ...trace, ...kept, ...passed] }
}
