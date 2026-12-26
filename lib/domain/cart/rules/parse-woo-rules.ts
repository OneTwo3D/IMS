import type { Adjustment, DiscountRule, RuleCondition, RuleFilter, RulesFact } from './types'

/**
 * THE SHOP'S DISCOUNT RULE ROWS AS THE ENGINE'S RULES. Woo Discount Rules 2.6.18 (WDR: woo-discount-rules/v2/App, PRO: woo-discount-rules-pro/App). Pure.
 *
 * Whatever rules/types.ts cannot express is refused, never approximated, and ONE refusal refuses the whole set. `why` is one of the words
 * written here; no text of the shop reaches it. One exception: a rule that was already over at the pricing instant is left out instead of
 * refusing for anything in its content, provided both its dates can be read. A row with a bad id or an unreadable usage flag is not read at all,
 * so it refuses even when over. A rule the engine can express stays in the set, over or not, and the engine judges it by the quote's instant. A
 * rule not yet started is not left out.
 *
 * DATES AND CHANGE TIMES. The shop saves a date as strtotime() of the site's wall clock (WDR/Helpers/Rule.php 1310-1313, WordPress runs PHP in
 * UTC) and compares it with current_time('timestamp'), the wall clock of now counted as if it were UTC (WDR/Models/DBTable.php 191-194). So
 * the stored number is London wall clock, and it is turned into the real instant here. Both ends count; the shop's clock has whole seconds, so
 * the end includes the whole of its second. `modified_on` is the same wall clock as text (Rule.php 1430).
 *
 * IDS. The maps come from the shop's own lists (providers/woo-catalogue.ts). Category and brand ids are the canonical shop term ids, the same
 * ids ProductFact carries (the IMS holds neither). A named id the IMS cannot resolve:
 *  - a product the shop does not list, or cannot sell (not published, or a variation of one that is not), can be in no basket: it is left out;
 *  - a sellable one means the IMS is missing a link, and leaving it out would misprice: `unknown_product`;
 *  - a category or brand in no term list matches nothing in the shop: it is left out.
 * A list emptied this way stays the list it was: "in list" matches nothing, "not in list" excludes nothing, a condition is never met and
 * cheapest-in-categories gives nothing.
 *
 * WHICH SECTIONS COUNT. The shop works out every adjustment section of a rule, whatever its discount type (WDR/Helpers/Rule.php 610-640, and
 * the PRO classes hook in the same way), so a rule with an active section beside its own is refused.
 *
 * CART-COUPON LABELS. The shop makes one coupon of the rules that share a label (WDR/Controllers/ManageDiscount.php 922: the label through
 * the filter `woocommerce_coupon_code`, then lower case). A label PHP finds empty ('' or '0') is replaced by the rule's title
 * (WDR/Helpers/Helper.php 237-253), which the plugin does not send. That filter runs WooCommerce's coupon-code sanitiser, which is not
 * reproduced here, so a label with `&`, `<` or a backslash cannot be compared either. Both are refused when there is more than one cart-coupon rule.
 */

export type WooIdMaps = {
  productIdByExternal: Map<string, string> // every language copy of a product to the one IMS product
  categoryIdByExternal: Map<string, string>
  brandIdByExternal: Map<string, string> // see IDS above
  sellableProductIds: ReadonlySet<string> // the shop ids of every product and variation it can sell, and of every language copy of one
}

export type RuleRefusal =
  | 'row' | 'rule_language' | 'max_discount_sum' | 'type unknown' | `type ${(typeof KNOWN_TYPES)[number]}`
  | 'filter' | 'condition' | 'condition_relationship' | 'unknown_product'
  | 'adjustment' | 'extra_adjustment' | 'apply_as_cart_rule' | 'operator' | 'range' | 'buy_x_get_y'
  | 'exclusive_products' | 'same_cart_label' | 'date' | 'rules_unreadable' | 'maps_unreadable' | 'product_terms_unknown'

const KNOWN_TYPES = [
  'wdr_simple_discount', 'wdr_bulk_discount', 'wdr_buy_x_get_y_discount', 'wdr_buy_x_get_x_discount', 'wdr_set_discount', 'wdr_cart_discount', 'wdr_free_shipping',
] as const

class Refused extends Error {
  override readonly name = 'Refused'
  constructor(readonly why: RuleRefusal) { super(why) }
}
function refuse(why: RuleRefusal): never { throw new Refused(why) }

type Obj = Record<string, unknown>
const isObject = (value: unknown): value is Obj => value !== null && typeof value === 'object' && !Array.isArray(value)

const blank = (value: unknown) => value === undefined || value === null || value === ''

/** A JSON column that holds an object or a list; nothing stored and an empty list are an empty object. */
function json(value: unknown, why: RuleRefusal): Obj {
  if (blank(value)) return {}
  if (typeof value !== 'string') refuse(why)
  let parsed: unknown
  try { parsed = JSON.parse(value as string) } catch { refuse(why) }
  if (Array.isArray(parsed)) return Object.fromEntries(parsed.map((entry, i) => [String(i), entry]))
  return isObject(parsed) ? parsed : refuse(why)
}

/** The entries of a list or a keyed object, as PHP iterates either. */
function entries(value: unknown, why: RuleRefusal): unknown[] {
  if (blank(value)) return []
  if (Array.isArray(value)) return value
  return isObject(value) ? Object.values(value) : refuse(why)
}

function integer(value: unknown, why: RuleRefusal): number {
  const text = typeof value === 'number' ? String(value) : value
  if (typeof text !== 'string' || !/^\d{1,9}$/.test(text)) refuse(why)
  return Number(text)
}

function amount(value: unknown, why: RuleRefusal): string {
  const text = typeof value === 'number' ? String(value) : value
  if (typeof text !== 'string' || !/^\d+(\.\d+)?$/.test(text)) refuse(why)
  return text as string
}

function adjustment(type: unknown, value: unknown, why: RuleRefusal = 'adjustment'): Adjustment {
  if (type !== 'percentage' && type !== 'flat' && type !== 'fixed_price') refuse(why)
  return { type: type as Adjustment['type'], value: amount(value, why) }
}

const POST_ID_RE = /^[1-9]\d{0,17}$/

/** A list of external ids as the shop stores them; anything that is no id refuses. */
function externalIds(list: unknown, why: RuleRefusal): string[] {
  return entries(list, why).map((raw) => {
    const external = typeof raw === 'number' ? String(raw) : raw
    return typeof external === 'string' && POST_ID_RE.test(external) ? external : refuse(why)
  })
}

/** The IMS products of a list of external ids, each once. See IDS above for one the IMS does not hold. */
function productsOf(list: unknown[], maps: WooIdMaps, why: RuleRefusal): string[] {
  const out = new Set<string>()
  for (const external of externalIds(list, why)) {
    const id = maps.productIdByExternal.get(external)
    if (id !== undefined) out.add(id)
    else if (maps.sellableProductIds.has(external)) refuse('unknown_product')
  }
  return [...out]
}

/** The canonical term ids of a list of external ids, each once. */
const termsOf = (list: unknown, map: Map<string, string>, why: RuleRefusal): string[] =>
  [...new Set(externalIds(list, why).flatMap((external) => map.get(external) ?? []))]

const method = (value: unknown, why: RuleRefusal): 'in_list' | 'not_in_list' => {
  if (blank(value) || value === 'in_list') return 'in_list'
  return value === 'not_in_list' ? 'not_in_list' : refuse(why)
}

function filterOf(raw: unknown, maps: WooIdMaps): RuleFilter {
  if (!isObject(raw)) refuse('filter')
  const filter = raw as Obj
  // The shop drops every product when an all-products filter says "not in list" (WDR/Helpers/Filter.php 160); no engine filter does that.
  if (filter.type === 'all_products') return filter.method === 'not_in_list' ? refuse('filter') : { kind: 'all_products' }
  const how = method(filter.method, 'filter')
  switch (filter.type) {
    case 'products': {
      // The variants the shop stored with the filter are added to the named products (Filter.php 104-106).
      const listed = [...entries(filter.value, 'filter'), ...entries(filter.product_variants, 'filter')]
      return { kind: 'products', method: how, productIds: productsOf(listed, maps, 'filter') }
    }
    case 'product_category': return { kind: 'categories', method: how, categoryIds: termsOf(filter.value, maps.categoryIdByExternal, 'filter') }
    case 'pwb-brand': return { kind: 'brands', method: how, brandIds: termsOf(filter.value, maps.brandIdByExternal, 'filter') }
    case 'product_sku': {
      const skus = entries(filter.value, 'filter')
      if (!skus.every((sku): sku is string => typeof sku === 'string' && sku !== '')) refuse('filter')
      return { kind: 'skus', method: how, skus: skus as string[] }
    }
    case 'product_on_sale': return { kind: 'on_sale', method: how }
    default: return refuse('filter')
  }
}

/** Null where the shop's condition is met by any basket. */
function conditionOf(raw: unknown, maps: WooIdMaps): RuleCondition | null {
  const condition = isObject(raw) ? raw : refuse('condition')
  const options = isObject(condition.options) ? condition.options : refuse('condition')
  if (condition.type === 'user_role') {
    // The two operators of the admin form (PRO/Views/Admin/Conditions/Customer/user-role.php 14-15); a guest's role is woo_discount_rules_guest (PRO/Conditions/UserRole.php).
    const { operator, value } = options
    const roles = entries(value, 'condition')
    if ((operator !== 'in_list' && operator !== 'not_in_list') || roles.length === 0 || !roles.every((r): r is string => typeof r === 'string' && r !== '')) refuse('condition')
    return { kind: 'customer_role', method: operator as 'in_list' | 'not_in_list', roles: roles as string[] }
  }
  if (condition.type === 'cart_item_products') {
    // WDR/Conditions/Base.php doCartItemsCheck: without a comparison it is "at most", which the engine cannot express.
    if (method(options.operator, 'condition') !== 'in_list') refuse('condition')
    if (options.cartqty !== 'greater_than_or_equal' && options.cartqty !== 'greater_than') refuse('condition')
    const quantity = integer(options.qty, 'condition')
    if (quantity < 1) refuse('condition')
    const listed = [...entries(options.value, 'condition'), ...entries(options.product_variants, 'condition')]
    // A list emptied of products that can be in no basket is a condition that is never met; a list that named none cannot be judged.
    if (listed.length === 0) refuse('condition')
    const productIds = productsOf(listed, maps, 'condition')
    return { kind: 'cart_products', productIds, minQuantity: options.cartqty === 'greater_than' ? quantity + 1 : quantity }
  }
  return refuse('condition')
}

/** A section holds a range with anything in it. The plugin's empty default writes `ranges: false`. */
const hasRanges = (section: Obj) =>
  entries(section.ranges === false ? [] : section.ranges, 'extra_adjustment').some((range) => !isObject(range) || ['from', 'to', 'value', 'free_qty'].some((key) => !blank(range[key])))

/** `apply_as_cart_rule` is on when PHP does not find it empty (WDR/Controllers/DiscountCalculator.php 655, 695). */
function cartRule(value: unknown): 'price' | 'cart_coupon' {
  if (blank(value) || value === '0' || value === 0 || value === false) return 'price'
  return value === '1' || value === 1 || value === true ? 'cart_coupon' : refuse('apply_as_cart_rule')
}

type CountBy = 'line' | 'filter_set'
const countBy = (operator: unknown): CountBy => (operator === 'product' ? 'line' : operator === 'product_cumulative' ? 'filter_set' : refuse('operator'))

type Shape =
  | { type: 'simple'; adjustment: Adjustment }
  | { type: 'bulk'; countBy: CountBy; ranges: Extract<DiscountRule, { type: 'bulk' }>['ranges'] }
  | Pick<Extract<DiscountRule, { type: 'buy_x_get_y' }>, 'type' | 'countBy' | 'buy' | 'get' | 'recursive'>

function bulkRanges(section: Obj): Extract<DiscountRule, { type: 'bulk' }>['ranges'] {
  const ranges = entries(section.ranges, 'range').flatMap((raw) => {
    const range = isObject(raw) ? raw : refuse('range')
    const from = blank(range.from) ? 0 : integer(range.from, 'range')
    const to = blank(range.to) ? 0 : integer(range.to, 'range')
    // A range with neither end is skipped by the shop (Rule.php 953).
    if (from === 0 && to === 0) return []
    return [{ from, to: to === 0 ? null : to, adjustment: adjustment(range.type, range.value) }]
  })
  // The shop takes the first range that fits in the order stored, which JSON.parse does not keep for numeric keys.
  const overlap = ranges.some((a, i) => ranges.some((b, j) => i < j && a.from <= (b.to ?? Infinity) && b.from <= (a.to ?? Infinity)))
  return overlap ? refuse('range') : ranges
}

function buyXGetY(section: Obj, maps: WooIdMaps): Shape {
  // Only the cheapest in categories: named and free products behave differently in the shop (see the header of quote/steps/discount-rules.ts).
  if (section.type !== 'bxgy_category' || section.mode !== 'cheapest') refuse('buy_x_get_y')
  const by = countBy(section.operator)
  const ranges = isObject(section.ranges) ? section.ranges : refuse('buy_x_get_y')
  // The shop does nothing without a range under the key 1 (PRO/Rules/CheapestCommon.php), and the engine takes one range.
  const range = Object.keys(ranges).join() === '1' && isObject(ranges['1']) ? ranges['1'] : refuse('buy_x_get_y')
  if (range.free_type !== 'percentage' && range.free_type !== 'flat') refuse('buy_x_get_y')
  const recursive = !blank(range.recursive) && String(range.recursive) !== '0' && range.recursive !== false
  if (recursive && String(range.recursive) !== '1' && range.recursive !== true) refuse('buy_x_get_y')
  return {
    type: 'buy_x_get_y',
    countBy: by,
    buy: { quantity: integer(range.from, 'buy_x_get_y'), maxQuantity: blank(range.to) || String(range.to) === '0' ? null : integer(range.to, 'buy_x_get_y') },
    get: {
      // The range's `products` list is not read for this type (PRO/Rules/BuyXGetYCheapestFromCategories.php 42-45, Cheapest.php 322-330).
      from: { kind: 'cheapest_in_categories', categoryIds: termsOf(range.categories, maps.categoryIdByExternal, 'buy_x_get_y') },
      quantity: integer(range.free_qty, 'buy_x_get_y'),
      adjustment: adjustment(range.free_type, range.free_value, 'buy_x_get_y'),
    },
    recursive,
  }
}

/** The adjustment of the rule's own type, how it is applied, and the label of its cart coupon. */
function shapeOf(row: Obj, type: (typeof KNOWN_TYPES)[number], maps: WooIdMaps): { shape: Shape; applyAs: DiscountRule['applyAs']; label: string | null } {
  const [product, cart, bulk, set, getX, getY] = [
    'product_adjustments', 'cart_adjustments', 'bulk_adjustments', 'set_adjustments', 'buy_x_get_x_adjustments', 'buy_x_get_y_adjustments',
  ].map((column) => json(row[column], 'adjustment'))
  const own = { wdr_simple_discount: product, wdr_bulk_discount: bulk, wdr_buy_x_get_y_discount: getY }
  if (!Object.hasOwn(own, type)) refuse(`type ${type}`)
  // Any cart adjustment, even a bare label, makes the shop return before the other discounts (Rule.php 622-624).
  if (Object.keys(cart).length > 0 || hasRanges(set) || hasRanges(getX)) refuse('extra_adjustment')
  if (type !== 'wdr_simple_discount' && !blank(product.type) && !blank(product.value)) refuse('extra_adjustment')
  if (type !== 'wdr_bulk_discount' && hasRanges(bulk)) refuse('extra_adjustment')
  if (type !== 'wdr_buy_x_get_y_discount' && !blank(getY.type) && hasRanges(getY)) refuse('extra_adjustment')

  if (type === 'wdr_buy_x_get_y_discount') return { shape: buyXGetY(getY, maps), applyAs: 'price', label: null }
  const section = type === 'wdr_simple_discount' ? product : bulk
  const shape: Shape = type === 'wdr_simple_discount'
    ? { type: 'simple', adjustment: adjustment(product.type, product.value) }
    : { type: 'bulk', countBy: countBy(bulk.operator), ranges: bulkRanges(bulk) }
  return { shape, applyAs: cartRule(section.apply_as_cart_rule), label: labelOf(section.cart_label) }
}

/** The cart coupon's label as far as it can be compared; null where the shop names the coupon by the rule's title instead. */
function labelOf(value: unknown): string | null {
  const text = typeof value === 'string' || typeof value === 'number' ? String(value).trim().toLowerCase() : ''
  return text === '' || text === '0' ? null : text
}

/** How far London's clock is ahead of UTC at an instant, in milliseconds. */
function londonOffset(instant: number): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(instant)
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value)
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - Math.floor(instant / 1000) * 1000
}

const HOUR = 3_600_000

/**
 * The instant at which London's clock reads `wall` (milliseconds, the wall clock counted as UTC). A start takes the first such instant and an
 * end the last whole second of the last one; a time the spring change skips is the change itself.
 *
 * The autumn change repeats an hour, and in it the shop's own clock can leave a range and enter it again; here a rule simply runs from the
 * first pass of its start to the last pass of its end.
 */
function londonInstant(wall: number, edge: 'start' | 'end'): number {
  const at = [wall - HOUR, wall].filter((instant) => instant + londonOffset(instant) === wall)
  if (at.length === 0) return wall - (wall % HOUR) - (edge === 'end' ? 1 : 0)
  return edge === 'start' ? Math.min(...at) : Math.max(...at) + 999
}

function dateOf(value: unknown, edge: 'start' | 'end'): string | null {
  if (value === null || value === undefined) return null
  const text = typeof value === 'number' ? String(value) : value
  const seconds = typeof text === 'string' && /^\d{1,11}$/.test(text) ? Number(text) : refuse('date')
  return seconds > 0 ? new Date(londonInstant(seconds * 1000, edge)).toISOString() : refuse('date')
}

/** A rule row's `modified_on` as an instant. Informational: null where it cannot be read. */
export function ruleChangeTime(value: unknown): string | null {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return null
  const wall = Date.parse(`${value.replace(' ', 'T')}Z`)
  return Number.isNaN(wall) ? null : new Date(londonInstant(wall, 'start')).toISOString()
}

/** Whether the rule's end had passed at `at`. A date that cannot be read is never over. */
function alreadyOver(row: Obj, at: Date): boolean {
  try {
    dateOf(row.date_from, 'start')
    const end = dateOf(row.date_to, 'end')
    return end !== null && Date.parse(end) < at.getTime()
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    return false
  }
}

type Parsed = { rule: DiscountRule; label: string | null }

function ruleOf(row: Obj, id: string, maps: WooIdMaps): Parsed {
  if (!blank(row.rule_language) && Object.keys(json(row.rule_language, 'rule_language')).length > 0) refuse('rule_language')
  if (!blank(row.max_discount_sum) && String(row.max_discount_sum) !== '0') refuse('max_discount_sum')
  const type = KNOWN_TYPES.find((known) => known === row.discount_type) ?? refuse('type unknown')
  const { shape, applyAs, label } = shapeOf(row, type, maps)

  const filters = Object.values(json(row.filters, 'filter')).map((raw) => filterOf(raw, maps))
  const rawConditions = Object.values(json(row.conditions, 'condition'))
  const relationship = json(row.additional, 'condition_relationship').condition_relationship
  if (!blank(relationship) && relationship !== 'and' && relationship !== 'or') refuse('condition_relationship')
  if (relationship === 'or' && rawConditions.length > 1) refuse('condition_relationship')
  const conditions = rawConditions.map((raw) => conditionOf(raw, maps)).filter((c) => c !== null)

  const exclusive = String(row.exclusive)
  if (exclusive !== '0' && exclusive !== '1') refuse('row')
  if (exclusive === '1' && (filters.some((f) => f.kind === 'products' || f.kind === 'skus') || conditions.some((c) => c.kind === 'cart_products'))) refuse('exclusive_products')

  return {
    label,
    rule: {
      id, priority: integer(row.priority, 'row'), exclusive: exclusive === '1', filters, conditions, applyAs,
      dateFrom: dateOf(row.date_from, 'start'), dateTo: dateOf(row.date_to, 'end'), modifiedAt: ruleChangeTime(row.modified_on), ...shape,
    },
  }
}

/** `at` is the pricing instant, which decides only what is left out as already over. */
export function parseWooRules(rows: unknown[], maps: WooIdMaps, at: Date): RulesFact {
  const unsupported: { ruleId: string; why: RuleRefusal }[] = []
  const parsed: Parsed[] = []
  for (const raw of rows) {
    const row = isObject(raw) ? raw : null
    const id = row && /^\d{1,18}$/.test(String(row.id)) ? String(row.id) : null
    if (!row || id === null || typeof row.usage_limit_reached !== 'boolean') {
      unsupported.push({ ruleId: id ?? '*', why: 'row' })
      continue
    }
    // The shop applies none of these; a rule that is used up is left out whatever it holds.
    if (row.usage_limit_reached || String(row.enabled) !== '1' || String(row.deleted) !== '0') continue
    try {
      parsed.push(ruleOf(row, id, maps))
    } catch (error) {
      if (!(error instanceof Refused)) throw error
      if (!alreadyOver(row, at)) unsupported.push({ ruleId: id, why: error.why })
    }
  }
  // The shop collapses cart coupons of one label into one. A rule already over takes part in none.
  const coupons = parsed.filter(({ rule }) => rule.applyAs === 'cart_coupon' && !(rule.dateTo !== null && Date.parse(rule.dateTo) < at.getTime()))
  // A label that cannot be compared could be any other rule's, so then every one of them is refused.
  const unknown = coupons.some(({ label }) => label === null || /[&<\\]/.test(label))
  for (const { rule, label } of coupons) {
    if (coupons.length > 1 && (unknown || coupons.some((other) => other.rule !== rule && other.label === label))) unsupported.push({ ruleId: rule.id, why: 'same_cart_label' })
  }
  return unsupported.length > 0 ? { ok: false, unsupported } : { ok: true, rules: parsed.map((p) => p.rule) }
}
