import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { WooCatalogueRead } from '@/lib/connectors/woocommerce/cart-reference'
import { emptyState } from '@/lib/domain/cart/quote/compute-quote'
import { applyCoupons, resolveCoupons } from '@/lib/domain/cart/quote/steps/coupons'
import { applyDiscountRules } from '@/lib/domain/cart/quote/steps/discount-rules'
import { applyLines } from '@/lib/domain/cart/quote/steps/lines'
import type { CouponFact, ProductFact, QuoteFacts, QuoteInput, QuoteState } from '@/lib/domain/cart/quote/types'
import { buildWooCatalogue, wooTermsOf, type WooCatalogue } from '@/lib/domain/cart/providers/woo-catalogue'
import { parseWooRules } from '@/lib/domain/cart/rules/parse-woo-rules'
import type { DiscountRule } from '@/lib/domain/cart/rules/types'
import type { WooGetPort, WooPage } from '@/lib/reconciliation-pack/woo-source'

const productQueries: unknown[] = []
let dbDown = false
mock.module('@/lib/db', {
  namedExports: {
    db: {
      product: {
        findMany: async (args: unknown) => {
          productQueries.push(args)
          if (dbDown) throw new Error('database down')
          return [{ id: 'ims-a', externalProductId: BigInt(11) }]
        },
      },
    },
  },
})

type ReadProduct = WooCatalogueRead['products'][number]
type ReadTerm = WooCatalogueRead['categories'][number]
const product = (id: string, over: Partial<ReadProduct> = {}): ReadProduct => ({ id, parentId: null, variation: over.parentId !== undefined, sku: null, group: null, sellable: true, categoryIds: [], brandIds: [], ...over })
const category = (id: string, over: Partial<ReadTerm> = {}): ReadTerm => ({ id, parentId: null, group: null, ...over })
const read = (over: Partial<WooCatalogueRead> = {}): WooCatalogueRead => ({ defaultLanguage: 'en', products: [], categories: [], brands: [], ...over })
const link = (productId: string, externalProductId: string) => ({ productId, externalProductId })
const sorted = (map: Map<string, string>) => Object.fromEntries([...map].sort())

// --- The maps ---

const copies = (over: Partial<ReadProduct> = {}) => ['11', '12', '13', '14'].map((id) => product(id, { group: '11', ...over }))

test('every language copy of a product maps to the one IMS product, also when the link is on a copy that is not English', () => {
  for (const linked of ['11', '13']) {
    assert.deepEqual(sorted(buildWooCatalogue(read({ products: copies() }), [link('a', linked)]).maps.productIdByExternal), { 11: 'a', 12: 'a', 13: 'a', 14: 'a' }, linked)
  }
})

test('two links in one group: each keeps its own, and the unlinked copies stay unmapped', () => {
  assert.deepEqual(sorted(buildWooCatalogue(read({ products: copies() }), [link('a', '11'), link('b', '12')]).maps.productIdByExternal), { 11: 'a', 12: 'b' })
})

test('a product without a group maps only by its own link, and nothing is matched by SKU', () => {
  const catalogue = buildWooCatalogue(read({ products: [product('1', { sku: 'S' }), product('2', { sku: 'S' })] }), [link('a', '1')])
  assert.deepEqual(sorted(catalogue.maps.productIdByExternal), { 1: 'a' })
  assert.deepEqual([...catalogue.maps.sellableProductIds].sort(), ['1', '2'])
})

const TERMS = read({
  products: [
    product('1', { categoryIds: ['310', '900'], brandIds: ['70', '71'] }),
    product('2', { parentId: '1' }),
    product('3', { sellable: false }),
  ],
  categories: [
    // 100 > 200 (German copy 210) > 300 (German copy 310); 400 and 410 are a group with no English member; 900 and 901 are each other's parent.
    category('100'), category('200', { parentId: '100', group: '200' }), category('210', { parentId: '100', group: '200' }),
    category('300', { parentId: '200', group: '300' }), category('310', { parentId: '210', group: '300' }),
    category('400', { group: '400' }), category('410', { group: '400' }), category('900', { parentId: '901' }), category('901', { parentId: '900' }),
  ],
  brands: [{ id: '70', group: '71' }, { id: '71', group: '71' }],
})

test('every existing term maps to the one id of its group, and a variation takes the terms of its parent', () => {
  const { maps, termsByProductId } = buildWooCatalogue(TERMS, [link('parent', '1'), link('variant', '2')])
  assert.deepEqual(sorted(maps.categoryIdByExternal), { 100: '100', 200: '200', 210: '200', 300: '300', 310: '300', 400: '400', 410: '400', 900: '900', 901: '901' })
  assert.deepEqual(sorted(maps.brandIdByExternal), { 70: '71', 71: '71' })
  const terms = { categoryIds: ['300', '900'], categoryIdsWithAncestors: ['300', '200', '100', '900', '901'], brandIds: ['71'], originCodes: null, shippingClass: null, virtual: null }
  assert.deepEqual(termsByProductId.get('parent'), terms)
  assert.deepEqual(termsByProductId.get('variant'), terms)
})

test('a product whose terms are not known is missing, never given empty lists', () => {
  const catalogue = buildWooCatalogue(
    read({ products: [product('1'), product('5', { parentId: '4', sellable: false }), product('6', { variation: true, sellable: false })] }),
    [link('known', '1'), link('gone', '99'), link('orphan', '5'), link('parentless', '6')],
  )
  assert.deepEqual(wooTermsOf(catalogue, 'known'), { categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], originCodes: null, shippingClass: null, virtual: null })
  for (const id of ['gone', 'orphan', 'parentless', 'never-linked']) assert.equal(wooTermsOf(catalogue, id), null, id)
})

test('parents are those of the canonical category, not of the linked copy', () => {
  const { termsByProductId } = buildWooCatalogue(
    read({ products: [product('1', { categoryIds: ['210'] })], categories: [category('100'), category('200', { parentId: '100', group: '200' }), category('210', { group: '200' })] }),
    [link('german', '1')],
  )
  assert.deepEqual(termsByProductId.get('german'), { categoryIds: ['200'], categoryIdsWithAncestors: ['200', '100'], brandIds: [], originCodes: null, shippingClass: null, virtual: null })
})

test('a parent that is not the canonical copy is taken as its canonical category', () => {
  // '200' is canonical and hangs under '105', the German copy of '100'.
  const { termsByProductId } = buildWooCatalogue(
    read({ products: [product('1', { categoryIds: ['200'] })], categories: [category('100', { group: '100' }), category('105', { group: '100' }), category('200', { parentId: '105' })] }),
    [link('held', '1')],
  )
  assert.deepEqual(termsByProductId.get('held')!.categoryIdsWithAncestors, ['200', '100'])
})

test('a copy that cannot be sold itself is refused, not ignored, when another copy of it can', () => {
  // '11' is a draft, '12' is sellable and neither is linked; '21' and '22' are the same but both drafts.
  const { maps } = buildWooCatalogue(read({ products: [product('11', { group: '11', sellable: false }), product('12', { group: '11' }), product('21', { group: '21', sellable: false }), product('22', { group: '21', sellable: false })] }), [])
  assert.deepEqual([...maps.sellableProductIds].sort(), ['11', '12'])
  const named = (id: string) => parseWooRules([{ ...LIVE, id: '1', priority: '1', discount_type: 'wdr_simple_discount', product_adjustments: '{"type":"percentage","value":"10"}', filters: `{"1":{"type":"products","method":"in_list","value":["${id}"]}}` }], maps, AT)
  assert.deepEqual(named('11'), { ok: false, unsupported: [{ ruleId: '1', why: 'unknown_product' }] })
  assert.equal(named('21').ok, true)
})

test('only sellable shop products are listed as such', () => {
  assert.deepEqual([...buildWooCatalogue(TERMS, []).maps.sellableProductIds].sort(), ['1', '2'])
})

// --- The source ---

const settings = { url: 'https://shop.example.com', secret: 'secret' }
const answer = (body: unknown, status = 200) => ({ settings, fetchImpl: (async () => new Response(JSON.stringify(body), { status })) as never })
const BODY = {
  ok: true, default_language: 'en', products: [{ id: '11', parent_id: null, variation: false, sku: null, group: null, sellable: true, category_ids: [], brand_ids: [] }],
  categories: [{ id: '100', parent_id: null, group: null }], brands: [],
}

test('the source joins the shop read with the shop ids the IMS products hold, and a failure is never an empty catalogue', async () => {
  const { wooCatalogueSource } = await import('@/lib/domain/cart/providers/woo-catalogue')
  const got = await wooCatalogueSource({ read: answer(BODY) })()
  assert.ok(got.ok)
  assert.deepEqual(sorted(got.value.maps.productIdByExternal), { 11: 'ims-a' })
  assert.deepEqual(productQueries, [{ where: { externalProductId: { not: null } }, select: { id: true, externalProductId: true } }])
  assert.deepEqual(await wooCatalogueSource({ read: answer({}, 404) })(), { ok: false, code: 'helper_too_old' })
  dbDown = true
  assert.deepEqual(await wooCatalogueSource({ read: answer(BODY) })(), { ok: false, code: 'unreadable', ours: true })
  dbDown = false
})

// --- The shop's live rules (read on 2026-12-24) ---

const LIVE = {
  enabled: '1', deleted: '0', exclusive: '0', apply_to: null, conditions: '[]', cart_adjustments: '[]', buy_x_get_x_adjustments: '[]', buy_x_get_y_adjustments: '[]',
  product_adjustments: '{"cart_label":""}', bulk_adjustments: '{"cart_label":""}', set_adjustments: '{"cart_label":""}', other_discounts: null, date_from: null, date_to: null,
  usage_limits: '0', rule_language: '[]', additional: '{"condition_relationship":"and"}', max_discount_sum: null, modified_on: null, usage_limit_reached: false,
}
const LIVE_RULES: Record<string, unknown>[] = [
  { id: '8', priority: '1', filters: '{"1": {"type": "product_on_sale", "method": "not_in_list"}, "2": {"type": "products", "method": "not_in_list", "value": ["142849", "171047", "171048", "171049"], "product_variants": [], "product_variants_for_sale_badge": []}, "3": {"type": "all_products"}}', product_adjustments: '{"type":"percentage","value":"10","apply_as_cart_rule":"1","cart_label":"Black Friday Discount"}', date_from: '1795737660', date_to: '1796083140', discount_type: 'wdr_simple_discount' },
  { id: '12', priority: '2', filters: '{"1":{"type":"products","method":"in_list","value":["125480"],"product_variants":[125482,125481],"product_variants_for_sale_badge":[]}}', bulk_adjustments: '{"operator":"product_cumulative","ranges":{"1":{"from":"4","to":"6","type":"percentage","value":"10","label":""},"2":{"from":"7","to":"15","type":"percentage","value":"15","label":""},"3":{"from":"16","to":"","type":"percentage","value":"20","label":""}},"apply_as_cart_rule":"1","cart_label":"Gates Multi-Buy"}', discount_type: 'wdr_bulk_discount' },
  { id: '13', priority: '3', filters: '{"1":{"type":"products","method":"in_list","value":["7269","167927","167930","167933"],"product_variants":[7270,167928,167931,167934,7271,167929,167932,167935],"product_variants_for_sale_badge":[]}}', bulk_adjustments: '{"operator":"product_cumulative","ranges":{"1":{"from":"3","to":"","type":"percentage","value":"15","label":""}},"apply_as_cart_rule":"1","cart_label":"Heluflon Multi-Buy"}', discount_type: 'wdr_bulk_discount' },
  { id: '14', priority: '4', filters: '{"1":{"type":"products","method":"in_list","value":["130104","170630","170649","170668","142504","170984","170986","170988","130109","170687","170692","170697","142521","170990","170994","170998"],"product_variants":[146338,170631,170650,170669,146339,170634,170653,170672,142497,170639,170658,170677,142498,170641,170660,170679,142499,170642,170661,170680,142500,170643,170662,170681,142501,170644,170663,170682,142502,170640,170659,170678,130105,170645,170664,170683,130106,170646,170665,170684,130107,170647,170666,170685,130108,170648,170667,170686,142513,170985,170987,170989,130110,170688,170693,170698,130111,170689,170694,170699,130112,170690,170695,170700,130113,170691,170696,170701,142522,170991,170995,170999,142523,170993,170997,171001],"product_variants_for_sale_badge":[]}}', bulk_adjustments: '{"operator":"product_cumulative","ranges":{"1":{"from":"3","to":"10","type":"percentage","value":"10","label":""},"2":{"from":"11","to":"","type":"percentage","value":"15","label":""}},"cart_label":"Filament Multi-Buy"}', discount_type: 'wdr_bulk_discount' },
  { id: '17', priority: '13', filters: '{"1":{"type":"product_sku","method":"in_list","value":["71796153980-01","71796153980-02"],"product_variants":[]}}', buy_x_get_y_adjustments: '{"type":"bxgy_category","operator":"product","mode":"cheapest","ranges":{"1":{"from":"1","to":"1","products":["125276","170471","170472","170473"],"categories":["233","32384","32386","32388"],"free_qty":"1","free_type":"percentage","free_value":"10","product_varients":[],"product_variants_for_sale_badge":[]}}}', discount_type: 'wdr_buy_x_get_y_discount' },
  { id: '18', priority: '14', filters: '{"1":{"type":"products","method":"in_list","value":["153551","171695","171717","171739"],"product_variants":[153555,171696,171718,171740,153556,171697,171719,171741,153557,171698,171720,171742,153558,171699,171721,171743,153559,171700,171722,171744,153560,171701,171723,171745,153561,171702,171724,171746,153562,171703,171725,171747,153563,171704,171726,171748,153564,171705,171727,171749,153565,171706,171728,171750,153566,171707,171729,171751,153567,171708,171730,171752,153568,171709,171731,171753,153569,171710,171732,171754,153570,171711,171733,171755,153571,171712,171734,171756,153572,171713,171735,171757,153573,171714,171736,171758,153574,171715,171737,171759,153575,171716,171738,171760],"product_variants_for_sale_badge":[]}}', bulk_adjustments: '{"operator":"product_cumulative","ranges":{"1":{"from":"3","to":"10","type":"percentage","value":"5","label":""},"2":{"from":"11","to":"","type":"percentage","value":"10","label":""}},"cart_label":"Filament Multi-Buy"}', discount_type: 'wdr_bulk_discount' },
  { id: '19', priority: '15', filters: '{"1":{"type":"products","method":"in_list","value":["157609","172100","172101","172102"],"product_variants":[],"product_variants_for_sale_badge":[]}}', conditions: '{"2":{"type":"cart_item_products","options":{"operator":"in_list","value":["157607","172091","172094","172097"],"cartqty":"greater_than_or_equal","qty":"1","product_variants":[157611,172092,172095,172098,157612,172093,172096,172099]}}}', product_adjustments: '{"type":"percentage","value":"10","apply_as_cart_rule":"1","cart_label":"Monolith Discount"}', discount_type: 'wdr_simple_discount' },
  { id: '20', priority: '16', filters: '{"1":{"type":"products","method":"in_list","value":["158748","172115","172116","172117","158742","172112","172113","172114","158755","172118","172119","172120"],"product_variants":[],"product_variants_for_sale_badge":[]}}', bulk_adjustments: '{"operator":"product_cumulative","ranges":{"1":{"from":"2","to":"5","type":"percentage","value":"5","label":"5% off"},"2":{"from":"6","to":"10","type":"percentage","value":"10","label":"10% off"}},"apply_as_cart_rule":"1","cart_label":"Air Filtration Multi-buy"}', discount_type: 'wdr_bulk_discount' },
  { id: '22', priority: '18', filters: '{"1":{"type":"product_on_sale","method":"not_in_list"},"2":{"type":"products","method":"not_in_list","value":["142849","171047","171048","171049"],"product_variants":[],"product_variants_for_sale_badge":[]},"3":{"type":"pwb-brand","method":"in_list","value":["284","6159","6173","6187"],"product_variants":[]}}', product_adjustments: '{"type": "percentage", "value": "20", "apply_as_cart_rule": "1", "cart_label": "Black Friday LDO Discount"}', date_from: '1795737660', date_to: '1796083140', discount_type: 'wdr_simple_discount' },
].map((row) => ({ ...LIVE, ...row }))

/** Every product id the rows name, as the shop stores them: the products filters and the cart-products conditions. */
const listed = (json: unknown, type: string) =>
  Object.values(JSON.parse(json as string) as Record<string, { type: string; value?: unknown[]; product_variants?: unknown[]; options?: { value?: unknown[]; product_variants?: unknown[] } }>)
    .filter((entry) => entry.type === type)
    .flatMap((entry) => [...(entry.options ?? entry).value ?? [], ...(entry.options ?? entry).product_variants ?? []].map(String))
const NAMED = [...new Set(LIVE_RULES.flatMap((row) => [...listed(row.filters, 'products'), ...listed(row.conditions, 'cart_item_products')]))]
const DRAFTS = ['125480', '125481', '125482']
const CATEGORY_IDS = ['233', '32384', '32386', '32388']
const BRAND_IDS = ['284', '6159', '6173', '6187']

/** A shop holding every named product and term; the three of rule 12 are drafts the IMS does not hold, unless `sellable` names one. */
function liveCatalogue(sellable: string[] = []): WooCatalogue {
  const products = NAMED.map((id) => product(id, { sellable: !DRAFTS.includes(id) || sellable.includes(id) }))
  const links = NAMED.filter((id) => !DRAFTS.includes(id)).map((id) => link(`p${id}`, id))
  return buildWooCatalogue(read({ products, categories: CATEGORY_IDS.map((id) => category(id)), brands: BRAND_IDS.map((id) => ({ id, group: null })) }), links)
}
const AT = new Date('2026-12-24T10:00:00Z')

const imsProduct = (productId: string, price: string, over: Partial<ProductFact> = {}): ProductFact => ({
  productId, sku: productId, name: productId, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true, salesPriceBase: price, salePriceBase: null, salesPriceTaxInclusive: false,
  taxCategory: 'STANDARD', parentProductId: null, categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], hsCodes: [], countryOfOrigin: null, weightKg: null,
  oversellAllowed: false, soldFree: false, lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: null, isBackorder: false, virtual: null, ...over,
})
function quote(products: ProductFact[], facts: Partial<QuoteFacts>, codes: string[] = []): { state: QuoteState; input: QuoteInput; all: QuoteFacts } {
  const input: QuoteInput = {
    lines: products.map((p) => ({ productId: p.productId, quantity: 20 })), customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null,
    shipTo: { country: 'GB' }, billTo: null, currency: 'GBP', codes, shippingOptionId: null, pricedAt: AT.toISOString(),
  }
  const all: QuoteFacts = {
    baseCurrency: 'GBP', products, rules: { ok: true, rules: [] }, coupons: [],
    taxRates: [{ id: 'gb', name: 'GB', rate: 0.2, accountingTaxType: null, countryCode: 'GB', taxCategory: 'STANDARD', usedFor: 'SALES', isCompound: false, reverseCharge: false, reportingCategory: null, components: [] }],
    ...facts,
  }
  return { state: applyLines(emptyState(), input, all), input, all }
}

test('the nine live rules are accepted with the drafts of rule 12 unlinked, and rule 12 then matches nothing', () => {
  assert.equal(LIVE_RULES.length, 9)
  for (const id of [...DRAFTS, '157607', '153575']) assert.ok(NAMED.includes(id), id)
  const fact = parseWooRules(LIVE_RULES, liveCatalogue().maps, AT)
  assert.ok(fact.ok, JSON.stringify(fact))
  assert.equal(fact.rules.length, 9)
  const twelve = fact.rules.find((rule) => rule.id === '12')!
  assert.deepEqual(twelve.filters, [{ kind: 'products', method: 'in_list', productIds: [] }])
  const { state, input, all } = quote([imsProduct('anything', '10.00')], { rules: { ok: true, rules: [twelve] } })
  assert.equal(applyDiscountRules(state, input, all).lines[0]!.ruleDiscount, '0.00')
  // Control: the same rule and basket with the product in the rule's list do give a discount.
  const held: DiscountRule = { ...twelve, filters: [{ kind: 'products', method: 'in_list', productIds: ['anything'] }] }
  assert.notEqual(applyDiscountRules(state, input, { ...all, rules: { ok: true, rules: [held] } }).lines[0]!.ruleDiscount, '0.00')
})

test('the same rules with 125480 sellable and unlinked are refused', () => {
  assert.deepEqual(parseWooRules(LIVE_RULES, liveCatalogue(['125480']).maps, AT), { ok: false, unsupported: [{ ruleId: '12', why: 'unknown_product' }] })
})

test('a list emptied by ignoring keeps its meaning', () => {
  const gone = liveCatalogue().maps
  const rule = (over: Record<string, unknown>) => {
    const fact = parseWooRules([{ ...LIVE, id: '1', priority: '1', discount_type: 'wdr_simple_discount', product_adjustments: '{"type":"percentage","value":"10"}', filters: '{"1":{"type":"all_products"}}', ...over }], gone, AT)
    assert.ok(fact.ok, JSON.stringify(fact))
    return fact.rules[0]!
  }
  const discountOf = (parsed: DiscountRule, productId = 'x') => {
    const { state, input, all } = quote([imsProduct(productId, '10.00', { categoryIds: ['233'], brandIds: ['284'] })], { rules: { ok: true, rules: [parsed] } })
    return applyDiscountRules(state, input, all).lines[0]!.ruleDiscount
  }
  for (const [type, id] of [['products', '125480'], ['product_category', '999999'], ['pwb-brand', '999999']]) {
    assert.equal(discountOf(rule({ filters: JSON.stringify({ 1: { type, method: 'in_list', value: [id] } }) })), '0.00', `${type} in_list`)
    assert.equal(discountOf(rule({ filters: JSON.stringify({ 1: { type: 'all_products' }, 2: { type, method: 'not_in_list', value: [id] } }) })), '20.00', `${type} not_in_list`)
  }
  // Control for the in-list cases above: the same filters with a live id do discount.
  for (const [type, id, productId] of [['products', '157607', 'p157607'], ['product_category', '233', 'x'], ['pwb-brand', '284', 'x']]) {
    assert.equal(discountOf(rule({ filters: JSON.stringify({ 1: { type, method: 'in_list', value: [id] } }) }), productId), '20.00', `${type} in_list, live id`)
  }
  // A condition on products that are gone is never met; the same condition on a live product in the basket is.
  const holding = (id: string) => rule({ conditions: `[{"type":"cart_item_products","options":{"operator":"in_list","value":["${id}"],"cartqty":"greater_than_or_equal","qty":"1"}}]` })
  assert.equal(discountOf(holding('125480'), 'p157607'), '0.00')
  assert.equal(discountOf(holding('157607'), 'p157607'), '20.00')
  // Cheapest in categories that are gone gives nothing.
  const cheapest = (category: string) => rule({
    discount_type: 'wdr_buy_x_get_y_discount', product_adjustments: '{"cart_label":""}',
    buy_x_get_y_adjustments: `{"type":"bxgy_category","operator":"product","mode":"cheapest","ranges":{"1":{"from":"1","to":"","categories":["${category}"],"free_qty":"1","free_type":"percentage","free_value":"10"}}}`,
  })
  assert.equal(discountOf(cheapest('999999')), '0.00')
  assert.equal(discountOf(cheapest('233')), '1.00')
})

// --- Coupons ---

const port = (coupon: Record<string, unknown>): WooGetPort => ({
  get: async (_collection, params): Promise<WooPage> => ({
    ok: true, status: 200, total: null, totalPages: null,
    body: [{
      code: params.code, discount_type: 'percent', amount: '10.00', date_expires_gmt: null, minimum_amount: '0.00', maximum_amount: '', product_ids: [], excluded_product_ids: [],
      product_categories: [], excluded_product_categories: [], exclude_sale_items: false, individual_use: false, free_shipping: false, usage_limit: null, usage_count: 0,
      usage_limit_per_user: null, limit_usage_to_x_items: null, email_restrictions: [], meta_data: [], date_modified_gmt: '2026-01-02T03:04:05', ...coupon,
    }],
  }),
})
async function couponFact(coupon: Record<string, unknown>, catalogue: WooCatalogue): Promise<CouponFact> {
  const { wooCouponsSource } = await import('@/lib/domain/cart/providers/woo-reference')
  return (await wooCouponsSource(port(coupon), async () => catalogue.maps)(['CODE']))[0]!
}

// A shop with a parent category 100 and a child 110; '1' is in the child, '2' in neither, '3' is a draft, '4' is sellable and not linked.
const SHOP = read({
  products: [product('1', { categoryIds: ['110'] }), product('2'), product('3', { sellable: false }), product('4')],
  categories: [category('100'), category('110', { parentId: '100' })],
})

test('a coupon restricted to a parent category catches a product in the child category; a discount rule on the parent does not', async () => {
  const catalogue = buildWooCatalogue(SHOP, [link('child', '1'), link('other', '2')])
  const products = ['child', 'other'].map((id) => imsProduct(id, '10.00', wooTermsOf(catalogue, id)!))
  const rules = parseWooRules([{ ...LIVE, id: '1', priority: '1', discount_type: 'wdr_simple_discount', product_adjustments: '{"type":"percentage","value":"10"}', filters: '{"1":{"type":"product_category","method":"in_list","value":["100"]}}' }], catalogue.maps, AT)
  assert.ok(rules.ok)
  const ruled = quote(products, { rules })
  assert.deepEqual(applyDiscountRules(ruled.state, ruled.input, ruled.all).lines.map((l) => l.ruleDiscount), ['0.00', '0.00'])
  // Control: the same rule for the child category does discount the product in it.
  const childRule: DiscountRule = { ...rules.rules[0]!, filters: [{ kind: 'categories', method: 'in_list', categoryIds: ['110'] }] }
  assert.deepEqual(applyDiscountRules(ruled.state, ruled.input, { ...ruled.all, rules: { ok: true, rules: [childRule] } }).lines.map((l) => l.ruleDiscount), ['20.00', '0.00'])

  // Buy X get Y picks its cheapest among the product's own categories only.
  const cheapest = (id: string) => {
    const bxgy: DiscountRule = {
      id: '1', priority: 1, exclusive: false, filters: [], conditions: [], modifiedAt: null, applyAs: 'price', dateFrom: null, dateTo: null,
      type: 'buy_x_get_y', countBy: 'filter_set', buy: { quantity: 1, maxQuantity: null }, recursive: false,
      get: { from: { kind: 'cheapest_in_categories', categoryIds: [id] }, quantity: 1, adjustment: { type: 'percentage', value: '10' } },
    }
    return applyDiscountRules(ruled.state, ruled.input, { ...ruled.all, rules: { ok: true, rules: [bxgy] } }).lines.map((l) => l.ruleDiscount)
  }
  assert.deepEqual(cheapest('100'), ['0.00', '0.00'])
  assert.deepEqual(cheapest('110'), ['1.00', '0.00'])

  const discounts = async (restriction: Record<string, unknown>) => {
    const { state, input, all } = quote(products, { coupons: [await couponFact(restriction, catalogue)] }, ['CODE'])
    return applyCoupons(resolveCoupons(state, input, all), input, all).lines.map((l) => l.couponDiscount)
  }
  assert.deepEqual(await discounts({ product_categories: [100] }), ['20.00', '0.00'])
  assert.deepEqual(await discounts({ excluded_product_categories: [100] }), ['0.00', '20.00'])
})

test('a coupon naming the draft copy of a sellable product is refused, like a rule', async () => {
  // '11' is a draft, '12' is sellable, neither is linked; '21' is a draft with no sellable copy.
  const catalogue = buildWooCatalogue({ ...SHOP, products: [...SHOP.products, product('11', { group: '11', sellable: false }), product('12', { group: '11' }), product('21', { sellable: false })] }, [link('child', '1'), link('other', '2')])
  for (const restriction of [{ product_ids: [1, 11] }, { excluded_product_ids: [11] }]) {
    assert.deepEqual(await couponFact(restriction, catalogue), { index: 0, state: 'unsupported', why: 'other' }, JSON.stringify(restriction))
  }
  assert.equal((await couponFact({ product_ids: [1, 21] }, catalogue)).state, 'found')
})

test('a coupon whose named products or categories are all gone is never unrestricted', async () => {
  const catalogue = buildWooCatalogue(SHOP, [link('child', '1'), link('other', '2')])
  for (const restriction of [{ product_ids: [3] }, { product_ids: [999] }, { product_categories: [999] }, { product_ids: [999], product_categories: [100] }, { product_ids: [1], product_categories: [999] }]) {
    assert.deepEqual(await couponFact(restriction, catalogue), { index: 0, state: 'unsupported', why: 'other' }, JSON.stringify(restriction))
  }
  // One that is left still restricts; what is excluded and gone excludes nothing.
  const kept = await couponFact({ product_ids: [1, 3, 999], excluded_product_ids: [3, 999], excluded_product_categories: [999] }, catalogue)
  assert.ok(kept.state === 'found')
  assert.deepEqual([kept.productIds, kept.excludedProductIds, kept.excludedCategoryIds], [['child'], [], []])
  // A sellable product without an IMS product is a missing link, in any of the lists; so is an entry that is no id.
  for (const restriction of [{ product_ids: [4] }, { product_ids: [1, 4] }, { excluded_product_ids: [4] }, { product_ids: ['x'] }, { excluded_product_categories: [null] }]) {
    assert.deepEqual(await couponFact(restriction, catalogue), { index: 0, state: 'unsupported', why: 'other' }, JSON.stringify(restriction))
  }
})

test('origins and shipping class come from the linked shop row; a read without them leaves them not known', () => {
  const shop = read({ products: [
    product('1', { originCodes: ['3PL'], shippingClass: 'large-items' }),
    product('2', { parentId: '1', originCodes: ['3PL'], shippingClass: 'small-items' }),
    product('3', { originCodes: [], shippingClass: null }),
    product('4'),
  ] })
  const { termsByProductId } = buildWooCatalogue(shop, [link('parent', '1'), link('variant', '2'), link('none', '3'), link('old', '4')])
  const of = (id: string) => [termsByProductId.get(id)!.originCodes, termsByProductId.get(id)!.shippingClass]
  assert.deepEqual(of('parent'), [['3PL'], 'large-items'])
  assert.deepEqual(of('variant'), [['3PL'], 'small-items'])
  assert.deepEqual(of('none'), [[], null])
  assert.deepEqual(of('old'), [null, null])
})

test('virtual is the row\'s own: a variation does not take its parent\'s, and an older helper leaves it not known', () => {
  const row = (id: string, over: Record<string, unknown>) => ({ id, parentId: null, variation: false, sku: null, group: null, sellable: true, categoryIds: [], brandIds: [], ...over })
  const read = { defaultLanguage: null, categories: [], brands: [], products: [row('1', { virtual: true }), row('2', { variation: true, parentId: '1', virtual: false }), row('3', {})] }
  const { termsByProductId } = buildWooCatalogue(read as never, ['1', '2', '3'].map((id) => ({ productId: id, externalProductId: id })))
  assert.deepEqual(['1', '2', '3'].map((id) => termsByProductId.get(id)!.virtual), [true, false, null])
})
