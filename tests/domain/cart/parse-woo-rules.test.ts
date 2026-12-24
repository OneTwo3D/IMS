import assert from 'node:assert/strict'
import test from 'node:test'

import { parseWooRules, type WooIdMaps } from '@/lib/domain/cart/rules/parse-woo-rules'
import type { DiscountRule, RulesFact } from '@/lib/domain/cart/rules/types'

/** External ids used below, each mapped to an IMS id. */
const identity = (prefix: string, ids: string[]) => new Map(ids.map((id) => [id, `${prefix}${id}`]))
const PRODUCTS = ['142849', '171047', '171048', '171049', '125480', '125481', '125482', '130104', '146338', '153551', '153555', '157609', '172100', '157607', '172091', '157611', '172092', '125276', '170471', '7269', '7270', '158748', '172115', '172116', '172117', '158742', '172112', '172113', '172114', '158755', '172118', '172119', '172120', '172094', '172097']
const CATEGORIES = ['233', '32384', '32386', '32388']
const BRANDS = ['284', '6159', '6173', '6187']
const maps: WooIdMaps = { productIdByExternal: identity('p', PRODUCTS), categoryIdByExternal: identity('c', CATEGORIES), brandIdByExternal: identity('', BRANDS), sellableProductIds: new Set(['999']) }

/** A row in the shape the plugin sends (the table's columns plus usage_limit_reached), JSON columns as text. */
function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: '1', enabled: '1', deleted: '0', exclusive: '0', priority: '1', apply_to: null, filters: '{"1":{"type":"all_products"}}', conditions: '[]',
    product_adjustments: '{"type":"percentage","value":"10","cart_label":"Sale"}', cart_adjustments: '[]', buy_x_get_x_adjustments: '[]', buy_x_get_y_adjustments: '[]',
    bulk_adjustments: '{"cart_label":""}', set_adjustments: '{"cart_label":""}', other_discounts: null, date_from: null, date_to: null, usage_limits: '0',
    rule_language: '[]', additional: '{"condition_relationship":"and"}', max_discount_sum: null, discount_type: 'wdr_simple_discount', modified_on: null, usage_limit_reached: false,
    ...overrides,
  }
}

const bulk = (ranges: Record<string, unknown>, extra: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) =>
  row({
    discount_type: 'wdr_bulk_discount', product_adjustments: '{"cart_label":""}',
    bulk_adjustments: JSON.stringify({ operator: 'product_cumulative', ranges, cart_label: 'Multi-Buy', ...extra }), ...overrides,
  })

const range = (from: string, to: string, value: string) => ({ from, to, type: 'percentage', value, label: '' })

const BXGY = {
  type: 'bxgy_category', operator: 'product', mode: 'cheapest',
  ranges: { 1: { from: '1', to: '1', products: ['125276', '170471'], categories: CATEGORIES, free_qty: '1', free_type: 'percentage', free_value: '10', product_varients: [], product_variants_for_sale_badge: [] } },
}
const bxgy = (adjustments: unknown = BXGY, overrides: Record<string, unknown> = {}) =>
  row({
    discount_type: 'wdr_buy_x_get_y_discount', product_adjustments: '{"cart_label":""}', buy_x_get_y_adjustments: JSON.stringify(adjustments),
    filters: '{"1":{"type":"product_sku","method":"in_list","value":["71796153980-01","71796153980-02"],"product_variants":[]}}', ...overrides,
  })

const AT = new Date('2026-12-24T10:00:00Z')

function parsed(rows: unknown[], useMaps = maps, at = AT): DiscountRule[] {
  const fact = parseWooRules(rows, useMaps, at)
  assert.ok(fact.ok, JSON.stringify(fact))
  return fact.rules
}
const refused = (rows: unknown[], useMaps = maps, at = AT) => {
  const fact: RulesFact = parseWooRules(rows, useMaps, at)
  assert.equal(fact.ok, false, JSON.stringify(fact))
  return fact.ok ? [] : fact.unsupported
}
const why = (one: Record<string, unknown>) => refused([one]).map((u) => u.why)

test('parses a simple, a bulk and a buy X get Y rule', () => {
  const rules = parsed([
    row({ id: '8' }),
    bulk({ 1: range('4', '6', '10'), 2: range('7', '', '15') }, {}, { id: '12', priority: '2' }),
    bxgy(BXGY, { id: '17', priority: '3' }),
  ])
  assert.deepEqual(rules[0], {
    id: '8', priority: 1, exclusive: false, filters: [{ kind: 'all_products' }], conditions: [], applyAs: 'price', dateFrom: null, dateTo: null, modifiedAt: null,
    type: 'simple', adjustment: { type: 'percentage', value: '10' },
  })
  assert.deepEqual(rules[1], {
    id: '12', priority: 2, exclusive: false, filters: [{ kind: 'all_products' }], conditions: [], applyAs: 'price', dateFrom: null, dateTo: null, modifiedAt: null,
    type: 'bulk', countBy: 'filter_set',
    ranges: [{ from: 4, to: 6, adjustment: { type: 'percentage', value: '10' } }, { from: 7, to: null, adjustment: { type: 'percentage', value: '15' } }],
  })
  // Rule 17 of the shop is of the category type and also carries a products list. The shop ignores the list for that type: the category class
  // passes only categories on (woo-discount-rules-pro/App/Rules/BuyXGetYCheapestFromCategories.php:42-45) and the item test for that type reads
  // only categories (woo-discount-rules-pro/App/Rules/Cheapest.php:322-330).
  assert.deepEqual(rules[2], {
    id: '17', priority: 3, exclusive: false, filters: [{ kind: 'skus', method: 'in_list', skus: ['71796153980-01', '71796153980-02'] }], conditions: [],
    applyAs: 'price', dateFrom: null, dateTo: null, modifiedAt: null,
    type: 'buy_x_get_y', countBy: 'line', buy: { quantity: 1, maxQuantity: 1 }, recursive: false,
    get: { from: { kind: 'cheapest_in_categories', categoryIds: ['c233', 'c32384', 'c32386', 'c32388'] }, quantity: 1, adjustment: { type: 'percentage', value: '10' } },
  })
})

const onSaleAndProducts = '{"1": {"type": "product_on_sale", "method": "not_in_list"}, "2": {"type": "products", "method": "not_in_list", "value": ["142849", "171047", "171048", "171049"], "product_variants": [], "product_variants_for_sale_badge": []}, "3": {"type": "all_products"}}'
const productsIn = (value: string[], variants: number[] = []) => JSON.stringify({ 1: { type: 'products', method: 'in_list', value, product_variants: variants, product_variants_for_sale_badge: [] } })
const cartRule = (label: string, value = '10') => JSON.stringify({ type: 'percentage', value, apply_as_cart_rule: '1', cart_label: label })

test('parses every shape the live rules use', () => {
  const rows = [
    row({ id: '8', filters: onSaleAndProducts, product_adjustments: cartRule('Black Friday Discount'), date_from: '1795737660', date_to: '1796083140' }),
    bulk({ 1: range('4', '6', '10'), 2: range('7', '15', '15'), 3: range('16', '', '20') }, { apply_as_cart_rule: '1', cart_label: 'Gates Multi-Buy' }, { id: '12', priority: '2', filters: productsIn(['125480'], [125482, 125481]) }),
    bulk({ 1: range('3', '', '15') }, { apply_as_cart_rule: '1', cart_label: 'Heluflon Multi-Buy' }, { id: '13', filters: productsIn(['7269'], [7270]) }),
    bulk({ 1: range('3', '10', '10'), 2: range('11', '', '15') }, { cart_label: 'Filament Multi-Buy' }, { id: '14', filters: productsIn(['130104'], [146338]) }),
    bxgy(BXGY, { id: '17' }),
    bulk({ 1: range('3', '10', '5'), 2: range('11', '', '10') }, { cart_label: 'Filament Multi-Buy' }, { id: '18', filters: productsIn(['153551'], [153555]) }),
    row({
      id: '19', filters: productsIn(['157609', '172100']), product_adjustments: cartRule('Monolith Discount'),
      conditions: '{"2":{"type":"cart_item_products","options":{"operator":"in_list","value":["157607","172091"],"cartqty":"greater_than_or_equal","qty":"1","product_variants":[157611,172092]}}}',
    }),
    bulk({ 1: { ...range('2', '5', '5'), label: '5% off' } }, { apply_as_cart_rule: '1', cart_label: 'Air Filtration Multi-buy' }, { id: '20', filters: productsIn(['158748', '172115']) }),
    row({
      id: '22', product_adjustments: cartRule('Black Friday LDO Discount', '20'), date_from: '1795737660', date_to: '1796083140',
      filters: '{"1":{"type":"product_on_sale","method":"not_in_list"},"2":{"type":"products","method":"not_in_list","value":["142849"],"product_variants":[],"product_variants_for_sale_badge":[]},"3":{"type":"pwb-brand","method":"in_list","value":["284","6159","6173","6187"],"product_variants":[]}}',
    }),
  ]
  const rules = parsed(rows)
  const byId = new Map(rules.map((r) => [r.id, r]))
  assert.equal(rules.length, 9)
  assert.deepEqual(rules.map((r) => r.applyAs), ['cart_coupon', 'cart_coupon', 'cart_coupon', 'price', 'price', 'price', 'cart_coupon', 'cart_coupon', 'cart_coupon'])
  assert.deepEqual(byId.get('8')!.filters, [
    { kind: 'on_sale', method: 'not_in_list' },
    { kind: 'products', method: 'not_in_list', productIds: ['p142849', 'p171047', 'p171048', 'p171049'] },
    { kind: 'all_products' },
  ])
  assert.deepEqual(byId.get('12')!.filters, [{ kind: 'products', method: 'in_list', productIds: ['p125480', 'p125482', 'p125481'] }])
  assert.deepEqual(byId.get('19')!.conditions, [{ kind: 'cart_products', productIds: ['p157607', 'p172091', 'p157611', 'p172092'], minQuantity: 1 }])
  assert.deepEqual(byId.get('22')!.filters.at(-1), { kind: 'brands', method: 'in_list', brandIds: BRANDS })
  assert.equal((byId.get('12') as { countBy: string }).countBy, 'filter_set')
  assert.equal((byId.get('17') as { countBy: string }).countBy, 'line')
})

test('a rule outside its dates is parsed, not refused', () => {
  // The shop stores the site's wall clock as if it were UTC. A winter date is the same instant; a summer date is one hour earlier in UTC.
  const winter = parsed([row({ date_from: '1795737660', date_to: '1796083140' })])[0]!
  assert.equal(winter.dateFrom, new Date(1795737660_000).toISOString())
  assert.equal(winter.dateTo, new Date(1796083140_999).toISOString())
  const summer = parsed([row({ date_from: String(Date.UTC(2026, 6, 1) / 1000), date_to: Date.UTC(2026, 6, 31, 23, 59) / 1000 })])[0]!
  assert.equal(summer.dateFrom, '2026-06-30T23:00:00.000Z')
  assert.equal(summer.dateTo, '2026-07-31T22:59:00.999Z')
  // Long over: still parsed; the step decides by the quote's instant.
  assert.equal(parsed([row({ date_from: '946684800', date_to: '946771200' })]).length, 1)
})

test('the clock changes: a skipped hour starts at the change, a repeated hour is taken whole', () => {
  const at = (utcWall: number, key: 'date_from' | 'date_to') => parsed([row({ [key]: utcWall / 1000 })])[0]![key === 'date_from' ? 'dateFrom' : 'dateTo']
  // 2026-03-29 01:30 does not exist in London; the clock goes from 01:00 GMT to 02:00 BST at 01:00Z.
  assert.equal(at(Date.UTC(2026, 2, 29, 1, 30), 'date_from'), '2026-03-29T01:00:00.000Z')
  assert.equal(at(Date.UTC(2026, 2, 29, 1, 30), 'date_to'), '2026-03-29T00:59:59.999Z')
  // 2026-10-25 01:30 happens twice: 00:30Z and 01:30Z.
  assert.equal(at(Date.UTC(2026, 9, 25, 1, 30), 'date_from'), '2026-10-25T00:30:00.000Z')
  assert.equal(at(Date.UTC(2026, 9, 25, 1, 30), 'date_to'), '2026-10-25T01:30:00.999Z')
})

test('the change time is read as the site clock, and is null where it cannot be read', () => {
  assert.equal(parsed([row({ modified_on: '2026-07-01 12:00:00' })])[0]!.modifiedAt, '2026-07-01T11:00:00.000Z')
  assert.equal(parsed([row({ modified_on: '0000-00-00 00:00:00' })])[0]!.modifiedAt, null)
})

test('a rule whose usage limit is reached is left out', () => {
  assert.deepEqual(parsed([row({ id: '1', usage_limit_reached: true, discount_type: 'wdr_set_discount' }), row({ id: '2' })]).map((r) => r.id), ['2'])
  assert.deepEqual(parsed([row({ enabled: '0' }), row({ deleted: '1' })]), [])
})

test('refuses any other discount type', () => {
  assert.deepEqual(parseWooRules([row({ id: '1' }), row({ id: '9', discount_type: 'wdr_set_discount' })], maps, AT), { ok: false, unsupported: [{ ruleId: '9', why: 'type wdr_set_discount' }] })
  for (const type of ['wdr_cart_discount', 'wdr_free_shipping', 'wdr_buy_x_get_x_discount']) assert.deepEqual(why(row({ discount_type: type })), [`type ${type}`])
  // Text from the shop is never copied into the reason.
  for (const type of ['my secret type', null, 7]) assert.deepEqual(why(row({ discount_type: type })), ['type unknown'])
})

test('refuses an unknown filter, an unknown condition and a date-limited rule whose dates cannot be read', () => {
  assert.deepEqual(why(row({ filters: '{"1":{"type":"product_tags","method":"in_list","value":["1"]}}' })), ['filter'])
  assert.deepEqual(why(row({ filters: '{"1":{"type":"product_on_sale","method":"any"}}' })), ['filter'])
  assert.deepEqual(why(row({ filters: '{"1":{"type":"all_products","method":"not_in_list"}}' })), ['filter'])
  assert.deepEqual(why(row({ filters: '{"1":' })), ['filter'])
  assert.deepEqual(why(row({ conditions: '{"1":{"type":"cart_coupon"}}' })), ['condition'])
  assert.deepEqual(why(row({ date_from: 'next week' })), ['date'])
  assert.deepEqual(why(row({ date_to: '0' })), ['date'])
})

test('refuses what the rule types cannot express', () => {
  assert.deepEqual(why(row({ rule_language: '["de"]' })), ['rule_language'])
  for (const sum of ['5', '0.00', '0.0', 0.5]) assert.deepEqual(why(row({ max_discount_sum: sum })), ['max_discount_sum'], String(sum))
  for (const sum of [null, '', '0', 0]) assert.equal(parsed([row({ max_discount_sum: sum })]).length, 1, String(sum))
  const two = '{"1":{"type":"user_role","options":{"operator":"in_list","value":["customer"]}},"2":{"type":"user_role","options":{"operator":"in_list","value":["wholesale"]}}}'
  assert.deepEqual(why(row({ conditions: two, additional: '{"condition_relationship":"or"}' })), ['condition_relationship'])
  assert.equal(parsed([row({ conditions: two })])[0]!.conditions.length, 2)
  assert.deepEqual(why(row({ product_adjustments: '{"type":"percentage","value":""}' })), ['adjustment'])
  assert.deepEqual(why(row({ product_adjustments: '{"type":"fixed_set_price","value":"1"}' })), ['adjustment'])
  assert.deepEqual(why(row({ product_adjustments: '{"type":"percentage","value":"10","apply_as_cart_rule":"yes"}' })), ['apply_as_cart_rule'])
  // Sections of another discount kind that the shop would also work out.
  assert.deepEqual(why(row({ bulk_adjustments: JSON.stringify({ operator: 'product', ranges: { 1: range('2', '', '5') } }) })), ['extra_adjustment'])
  assert.deepEqual(why(row({ cart_adjustments: '{"type":"flat","value":"1"}' })), ['extra_adjustment'])
  assert.equal(parsed([row({ set_adjustments: '{"discount_type":"fixed_set_price","ranges":false}' })]).length, 1)
  assert.deepEqual(why(row({ buy_x_get_y_adjustments: JSON.stringify(BXGY) })), ['extra_adjustment'])
  assert.deepEqual(why(bulk({ 1: range('2', '', '5') }, {}, { product_adjustments: '{"type":"percentage","value":"10"}' })), ['extra_adjustment'])
  assert.deepEqual(why(bulk({ 1: range('2', '', '5') }, { operator: 'variation' })), ['operator'])
  assert.deepEqual(why(bulk({ 1: range('2', '5', '5'), 2: range('5', '', '10') })), ['range'])
  assert.deepEqual(why(bulk({ 1: range('2.5', '', '5') })), ['range'])
  assert.deepEqual(why(row({ exclusive: '1', filters: productsIn(['125480']) })), ['exclusive_products'])
  assert.equal(parsed([row({ exclusive: '1' })])[0]!.exclusive, true)
})

test('refuses buy X get Y with named or free products and the forms it cannot express', () => {
  const one = BXGY.ranges[1]
  for (const adjustments of [
    { ...BXGY, type: 'bxgy_product' }, { ...BXGY, type: 'bxgy_all' }, { ...BXGY, mode: 'highest' },
    { ...BXGY, ranges: { 1: { ...one, free_type: 'free_product' } } },
    { ...BXGY, ranges: { 1: one, 2: one } }, { ...BXGY, ranges: { 2: one } }, { ...BXGY, ranges: { 1: { ...one, from: '' } } },
  ]) assert.deepEqual(why(bxgy(adjustments)), ['buy_x_get_y'], JSON.stringify(adjustments))
  assert.deepEqual(why(bxgy({ ...BXGY, operator: 'variation' })), ['operator'])
  const together = parsed([bxgy({ ...BXGY, operator: 'product_cumulative', ranges: { 1: { ...one, to: '', recursive: '1' } } })])[0]!
  assert.deepEqual(together.type === 'buy_x_get_y' && [together.countBy, together.buy, together.recursive, together.applyAs], ['filter_set', { quantity: 1, maxQuantity: null }, true, 'price'])
})

test('two cart-coupon rules with one label are refused; the same label without a cart coupon is not', () => {
  const two = [row({ id: '1', product_adjustments: cartRule('Sale') }), row({ id: '2', product_adjustments: cartRule(' sale ') })]
  assert.deepEqual(refused(two), [{ ruleId: '1', why: 'same_cart_label' }, { ruleId: '2', why: 'same_cart_label' }])
  assert.equal(parsed([row({ id: '1' }), row({ id: '2' })]).length, 2)
})

test('user_role maps to the customer_role condition', () => {
  const condition = (options: unknown) => row({ conditions: JSON.stringify({ 1: { type: 'user_role', options } }) })
  assert.deepEqual(parsed([condition({ operator: 'not_in_list', value: ['woo_discount_rules_guest'] })])[0]!.conditions, [{ kind: 'customer_role', method: 'not_in_list', roles: ['woo_discount_rules_guest'] }])
  for (const options of [{ operator: 'equal_to', value: ['a'] }, { value: ['a'] }, { operator: 'in_list', value: [] }, { operator: 'in_list' }]) assert.deepEqual(why(condition(options)), ['condition'])
})

test('cart_item_products: greater than is one more; other comparisons and not_in_list are refused', () => {
  const condition = (options: Record<string, unknown>) =>
    row({ conditions: JSON.stringify([{ type: 'cart_item_products', options: { operator: 'in_list', value: ['157607'], cartqty: 'greater_than_or_equal', qty: '2', ...options } }]) })
  assert.deepEqual(parsed([condition({ cartqty: 'greater_than' })])[0]!.conditions, [{ kind: 'cart_products', productIds: ['p157607'], minQuantity: 3 }])
  for (const options of [{ cartqty: 'less_than' }, { cartqty: undefined }, { operator: 'not_in_list' }, { qty: '' }, { qty: '1.5' }, { value: [] }]) assert.deepEqual(why(condition(options)), ['condition'])
})

test('folds Polylang copies to one product', () => {
  const copies = { ...maps, productIdByExternal: new Map([['1', 'a'], ['2', 'a'], ['3', 'a']]) }
  assert.deepEqual(parsed([row({ filters: productsIn(['1', '2', '3']) })], copies)[0]!.filters, [{ kind: 'products', method: 'in_list', productIds: ['a'] }])
})

test('a filter naming a product the IMS does not hold is refused', () => {
  assert.deepEqual(refused([row({ id: '4', filters: productsIn(['125480', '999']) })]), [{ ruleId: '4', why: 'unknown_product' }])
  assert.deepEqual(why(row({ filters: productsIn(['125480'], [999]) })), ['unknown_product'])
  // 999 is sellable in the shop; 998 is not in its list, or cannot be sold: it can be in no basket and is left out.
  assert.deepEqual(parsed([row({ filters: productsIn(['125480', '998']) })])[0]!.filters, [{ kind: 'products', method: 'in_list', productIds: ['p125480'] }])
  // A category or brand in no term list matches nothing in the shop.
  assert.deepEqual(parsed([row({ filters: '{"1":{"type":"product_category","method":"not_in_list","value":["999","233"]}}' })])[0]!.filters, [{ kind: 'categories', method: 'not_in_list', categoryIds: ['c233'] }])
  assert.deepEqual(parsed([row({ filters: '{"1":{"type":"pwb-brand","method":"in_list","value":["999"]}}' })])[0]!.filters, [{ kind: 'brands', method: 'in_list', brandIds: [] }])
  const gone = parsed([bxgy({ ...BXGY, ranges: { 1: { ...BXGY.ranges[1], categories: ['999'] } } })])[0]!
  assert.deepEqual(gone.type === 'buy_x_get_y' && gone.get.from, { kind: 'cheapest_in_categories', categoryIds: [] })
  assert.deepEqual(parsed([row({ filters: '{"1":{"type":"product_category","method":"in_list","value":["233"]}}' })])[0]!.filters, [{ kind: 'categories', method: 'in_list', categoryIds: ['c233'] }])
})

test('a row that is not a row refuses the set', () => {
  for (const bad of [null, 'x', row({ id: 'abc' }), row({ priority: null }), row({ exclusive: '2' }), row({ usage_limit_reached: undefined })]) assert.deepEqual(refused([bad]).map((u) => u.why), ['row'])
})

test('a cart-coupon rule the shop names by its title is refused beside any other cart-coupon rule', () => {
  const coupon = (id: string, label: unknown) => row({ id, product_adjustments: JSON.stringify({ type: 'percentage', value: '10', apply_as_cart_rule: '1', cart_label: label }) })
  for (const label of ['', '0', ' ', 0, undefined]) {
    assert.deepEqual(refused([coupon('1', label), coupon('2', 'Sale')]), [{ ruleId: '1', why: 'same_cart_label' }, { ruleId: '2', why: 'same_cart_label' }], String(label))
    assert.equal(parsed([coupon('1', label), row({ id: '2' })]).length, 2, String(label))
  }
  assert.equal(parsed([coupon('1', 'Sale'), coupon('2', 'Other'), coupon('3', '00')]).length, 3)
})

test('a label the shop may rewrite is refused beside another cart-coupon rule', () => {
  for (const label of ['Nuts & Bolts', 'Under <5', 'Nuts \\ Bolts']) {
    const one = row({ id: '1', product_adjustments: cartRule(label) })
    assert.deepEqual(refused([one, row({ id: '2', product_adjustments: cartRule('Other') })]).map((u) => u.why), ['same_cart_label', 'same_cart_label'], label)
    assert.equal(parsed([one, row({ id: '2' })]).length, 2, label)
  }
})

// 2026-01-01 00:00 to 2026-01-31 23:59, London wall clock.
const JANUARY = { date_from: String(Date.UTC(2026, 0, 1) / 1000), date_to: String(Date.UTC(2026, 0, 31, 23, 59) / 1000) }

test('a rule that cannot be expressed is left out when it is already over, and refuses the set otherwise', () => {
  const bad = (over: Record<string, unknown>) => row({ id: '9', discount_type: 'wdr_set_discount', ...JANUARY, ...over })
  assert.deepEqual(parsed([bad({}), row({ id: '2' })]).map((r) => r.id), ['2'])
  for (const other of [{ discount_type: 'wdr_simple_discount', filters: productsIn(['999']) }, { discount_type: 'wdr_simple_discount', priority: null }, { date_from: null }]) {
    assert.deepEqual(parsed([bad(other)]), [], JSON.stringify(other))
  }
  // The last instant still counts; the next one is over.
  const end = Date.parse('2026-01-31T23:59:00.999Z')
  assert.deepEqual(refused([bad({})], maps, new Date(end)), [{ ruleId: '9', why: 'type wdr_set_discount' }])
  assert.deepEqual(parsed([bad({})], maps, new Date(end + 1)), [])
  // Not yet started is no reason, and a date that cannot be read is never "over".
  assert.equal(refused([bad({})], maps, new Date('2025-06-01T00:00:00Z')).length, 1)
  assert.equal(refused([bad({ date_to: null })]).length, 1)
  assert.equal(refused([bad({ date_to: 'soon' })]).length, 1)
  assert.equal(refused([bad({ date_from: 'soon' })]).length, 1)
})

test('an expressible rule stays when over, and its label collides with nothing', () => {
  const coupon = (id: string, over: Record<string, unknown> = {}) => row({ id, product_adjustments: cartRule('Sale'), ...over })
  assert.deepEqual(parsed([coupon('1', JANUARY), coupon('2')]).map((r) => r.id), ['1', '2'])
  assert.equal(refused([coupon('1', JANUARY), coupon('2')], maps, new Date('2026-01-15T00:00:00Z')).length, 2)
})

test('in the same-label check a rule still counts at its last instant and not after it', () => {
  const coupon = (id: string, over: Record<string, unknown> = {}) => row({ id, product_adjustments: cartRule('Sale'), ...over })
  const rows = [coupon('1', JANUARY), coupon('2')]
  const end = Date.parse('2026-01-31T23:59:00.999Z')
  assert.deepEqual(refused(rows, maps, new Date(end)).map((u) => u.why), ['same_cart_label', 'same_cart_label'])
  assert.equal(parsed(rows, maps, new Date(end + 1)).length, 2)
})

const LIVE_ROW = {
  enabled: '1', deleted: '0', exclusive: '0', apply_to: null, conditions: '[]', cart_adjustments: '[]', buy_x_get_x_adjustments: '[]', buy_x_get_y_adjustments: '[]',
  product_adjustments: '{"cart_label":""}', bulk_adjustments: '{"cart_label":""}', set_adjustments: '{"cart_label":""}', other_discounts: null, date_from: null, date_to: null,
  usage_limits: '0', rule_language: '[]', additional: '{"condition_relationship":"and"}', max_discount_sum: null, modified_on: null, usage_limit_reached: false,
}
const percentage = (value: string) => ({ type: 'percentage', value })
const COMMON = { exclusive: false, conditions: [], modifiedAt: null, dateFrom: null, dateTo: null }
const imsIds = (...external: string[]) => external.map((id) => `p${id}`)

test('the live rows of rules 12, 17, 20 and 22 parse to exactly these rules', () => {
  const rows = [
    { ...LIVE_ROW, id: '12', priority: '2', discount_type: 'wdr_bulk_discount',
      filters: '{"1":{"type":"products","method":"in_list","value":["125480"],"product_variants":[125482,125481],"product_variants_for_sale_badge":[]}}',
      bulk_adjustments: '{"operator":"product_cumulative","ranges":{"1":{"from":"4","to":"6","type":"percentage","value":"10","label":""},"2":{"from":"7","to":"15","type":"percentage","value":"15","label":""},"3":{"from":"16","to":"","type":"percentage","value":"20","label":""}},"apply_as_cart_rule":"1","cart_label":"Gates Multi-Buy"}' },
    { ...LIVE_ROW, id: '17', priority: '13', discount_type: 'wdr_buy_x_get_y_discount',
      filters: '{"1":{"type":"product_sku","method":"in_list","value":["71796153980-01","71796153980-02"],"product_variants":[]}}',
      buy_x_get_y_adjustments: '{"type":"bxgy_category","operator":"product","mode":"cheapest","ranges":{"1":{"from":"1","to":"1","products":["125276","170471","170472","170473"],"categories":["233","32384","32386","32388"],"free_qty":"1","free_type":"percentage","free_value":"10","product_varients":[],"product_variants_for_sale_badge":[]}}}' },
    { ...LIVE_ROW, id: '20', priority: '16', discount_type: 'wdr_bulk_discount',
      filters: '{"1":{"type":"products","method":"in_list","value":["158748","172115","172116","172117","158742","172112","172113","172114","158755","172118","172119","172120"],"product_variants":[],"product_variants_for_sale_badge":[]}}',
      bulk_adjustments: '{"operator":"product_cumulative","ranges":{"1":{"from":"2","to":"5","type":"percentage","value":"5","label":"5% off"},"2":{"from":"6","to":"10","type":"percentage","value":"10","label":"10% off"}},"apply_as_cart_rule":"1","cart_label":"Air Filtration Multi-buy"}' },
    { ...LIVE_ROW, id: '22', priority: '18', discount_type: 'wdr_simple_discount', date_from: '1795737660', date_to: '1796083140',
      filters: '{"1":{"type":"product_on_sale","method":"not_in_list"},"2":{"type":"products","method":"not_in_list","value":["142849","171047","171048","171049"],"product_variants":[],"product_variants_for_sale_badge":[]},"3":{"type":"pwb-brand","method":"in_list","value":["284","6159","6173","6187"],"product_variants":[]}}',
      product_adjustments: '{"type": "percentage", "value": "20", "apply_as_cart_rule": "1", "cart_label": "Black Friday LDO Discount"}' },
  ]
  assert.deepEqual(parsed(rows), [
    { ...COMMON, id: '12', priority: 2, applyAs: 'cart_coupon', type: 'bulk', countBy: 'filter_set',
      filters: [{ kind: 'products', method: 'in_list', productIds: imsIds('125480', '125482', '125481') }],
      ranges: [{ from: 4, to: 6, adjustment: percentage('10') }, { from: 7, to: 15, adjustment: percentage('15') }, { from: 16, to: null, adjustment: percentage('20') }] },
    { ...COMMON, id: '17', priority: 13, applyAs: 'price', type: 'buy_x_get_y', countBy: 'line', buy: { quantity: 1, maxQuantity: 1 }, recursive: false,
      filters: [{ kind: 'skus', method: 'in_list', skus: ['71796153980-01', '71796153980-02'] }],
      get: { from: { kind: 'cheapest_in_categories', categoryIds: ['c233', 'c32384', 'c32386', 'c32388'] }, quantity: 1, adjustment: percentage('10') } },
    { ...COMMON, id: '20', priority: 16, applyAs: 'cart_coupon', type: 'bulk', countBy: 'filter_set',
      filters: [{ kind: 'products', method: 'in_list', productIds: imsIds('158748', '172115', '172116', '172117', '158742', '172112', '172113', '172114', '158755', '172118', '172119', '172120') }],
      ranges: [{ from: 2, to: 5, adjustment: percentage('5') }, { from: 6, to: 10, adjustment: percentage('10') }] },
    { ...COMMON, id: '22', priority: 18, applyAs: 'cart_coupon', type: 'simple', adjustment: percentage('20'),
      dateFrom: new Date(1795737660_000).toISOString(), dateTo: new Date(1796083140_999).toISOString(),
      filters: [
        { kind: 'on_sale', method: 'not_in_list' },
        { kind: 'products', method: 'not_in_list', productIds: imsIds('142849', '171047', '171048', '171049') },
        { kind: 'brands', method: 'in_list', brandIds: ['284', '6159', '6173', '6187'] },
      ] },
  ])
})

test('an adjustment column that is not JSON refuses a rule that applies', () => {
  for (const column of ['product_adjustments', 'cart_adjustments', 'bulk_adjustments', 'set_adjustments', 'buy_x_get_x_adjustments', 'buy_x_get_y_adjustments']) {
    assert.deepEqual(why(row({ [column]: '{"cart_label":' })), ['adjustment'], column)
  }
})
