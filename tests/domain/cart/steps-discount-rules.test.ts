import assert from 'node:assert/strict'
import test from 'node:test'

import { toDecimal } from '../../../lib/domain/math/decimal'
import { computeQuote, emptyState } from '../../../lib/domain/cart/quote/compute-quote'
import { sharePercentCoupon } from '../../../lib/domain/cart/quote/percent-coupon'
import { applyDiscountRules } from '../../../lib/domain/cart/quote/steps/discount-rules'
import { applyLines } from '../../../lib/domain/cart/quote/steps/lines'
import type { ProductFact, QuoteFacts, QuoteInput } from '../../../lib/domain/cart/quote/types'
import type { Adjustment, DiscountRule, RuleCondition, RuleFilter, RulesFact } from '../../../lib/domain/cart/rules/types'

const PRICED_AT = '2026-12-24T10:00:00.000Z'

const input: QuoteInput = {
  lines: [],
  customer: { kind: 'guest' },
  customerType: 'private',
  vatNumber: null,
  eori: null,
  shipTo: { country: 'GB', postcode: 'CB1 1AA' },
  billTo: null,
  currency: 'GBP',
  codes: [],
  shippingOptionId: null,
  pricedAt: PRICED_AT,
}

const product = (productId: string, price: string, over: Partial<ProductFact> = {}): ProductFact => ({
  productId, sku: `SKU-${productId}`, name: productId, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true,
  salesPriceBase: price, salePriceBase: null, salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  parentProductId: null, categoryIds: [], categoryIdsWithAncestors: [], brandIds: [], hsCodes: [], countryOfOrigin: null, weightKg: null, oversellAllowed: false, soldFree: false,
  lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCodes: null, isBackorder: false, virtual: false, ...over,
})

type Common = Pick<DiscountRule, 'id' | 'priority' | 'exclusive' | 'filters' | 'conditions' | 'modifiedAt' | 'applyAs' | 'dateFrom' | 'dateTo'>
const common = (over: Partial<Common>): Common => ({
  id: '1', priority: 1, exclusive: false, filters: [{ kind: 'all_products' }], conditions: [], modifiedAt: null,
  applyAs: 'cart_coupon', dateFrom: null, dateTo: null, ...over,
})

const percent = (value: string): Adjustment => ({ type: 'percentage', value })
const flat = (value: string): Adjustment => ({ type: 'flat', value })
const simple = (adjustment: Adjustment, over: Partial<Common> = {}): DiscountRule => ({ ...common(over), type: 'simple', adjustment })
const bulk = (ranges: [number, number | null, string][], countBy: 'line' | 'filter_set' = 'line', over: Partial<Common> = {}): DiscountRule => ({
  ...common(over), type: 'bulk', countBy, ranges: ranges.map(([from, to, value]) => ({ from, to, adjustment: percent(value) })),
})
type BuyXGetY = Extract<DiscountRule, { type: 'buy_x_get_y' }>
type BuyXGetYSpec = Pick<BuyXGetY, 'buy' | 'get'> & { recursive?: boolean; countBy?: 'line' | 'filter_set' }
const buyXGetY = (spec: BuyXGetYSpec, over: Partial<Common> = {}): DiscountRule => ({
  ...common(over), type: 'buy_x_get_y', countBy: spec.countBy ?? 'filter_set', buy: spec.buy, get: spec.get, recursive: spec.recursive ?? false,
})
const only = (...productIds: string[]): RuleFilter[] => [{ kind: 'products', method: 'in_list', productIds }]

type Basket = {
  products: ProductFact[]
  quantities?: number[] // by position in products; 1 where not given, 0 leaves the product out of the basket
  rules?: DiscountRule[]
  facts?: Partial<QuoteFacts>
  input?: Partial<QuoteInput>
  ordinaryCoupon?: boolean
}

function run({ products, quantities = [], rules = [], facts: over, input: inputOver, ordinaryCoupon = false }: Basket) {
  const lines = products.map((p, i) => ({ productId: p.productId, quantity: quantities[i] ?? 1 })).filter((l) => l.quantity > 0)
  const quoteInput = { ...input, ...inputOver, lines }
  const facts: QuoteFacts = { baseCurrency: 'GBP', products, rules: { ok: true, rules }, ...over }
  const priced = applyLines(emptyState(), quoteInput, facts)
  return applyDiscountRules({ ...priced, ordinaryCouponAccepted: ordinaryCoupon }, quoteInput, facts)
}

const discounts = (basket: Basket) => run(basket).lines.map((l) => l.ruleDiscount)
const applied = (basket: Basket) => run(basket).trace.filter((t) => t.code === 'rule_applied').map((t) => t.detail)

test('a simple 10% rule on all products', () => {
  const [line] = run({ products: [product('A', '4.99')], quantities: [3], rules: [simple(percent('10'))] }).lines
  assert.deepEqual([line.unitPrice, line.ruleDiscount, line.net, line.rulePriceChange], ['4.99', '1.50', '13.47', '0.00'])
})

test('the same rule as a price change keeps the fractions', () => {
  const [line] = run({ products: [product('A', '4.99')], quantities: [3], rules: [simple(percent('10'), { applyAs: 'price' })] }).lines
  assert.deepEqual([line.unitPrice, line.ruleDiscount, line.rulePriceChange, line.net], ['4.99', '1.497', '1.497', '13.473'])
})

// A product on sale that also has a rule sells at the LOWER of the two prices. The shop does otherwise: it sets the item price of a line that a cart-coupon
// rule wins to the regular price, and a price-change rule replaces the sale price too. `saleAgainstRule: 'shop'` gives that, for the comparison only.
const SHOP = { saleAgainstRule: 'shop' } as const
const saleItem = (productId = 'A', over: Partial<ProductFact> = {}) => product(productId, '12.49', { salePriceBase: '9.99', ...over })
const amounts = (basket: Basket) => run(basket).lines.map((l) => [l.unitPrice, l.ruleDiscount, l.rulePriceChange, l.net])
const kept = (basket: Basket) => run(basket).trace.filter((t) => t.code === 'sale_price_kept').map((t) => t.detail)

test('a cart-coupon rule that is weaker than the sale leaves the sale price; the shop starts from the regular price', () => {
  const basket = { products: [saleItem()], rules: [simple(percent('10'))] }
  assert.deepEqual(amounts(basket), [['9.99', '0.00', '0.00', '9.99']])
  assert.deepEqual(applied(basket), [])
  assert.deepEqual(kept(basket), [{ productId: 'A', ruleIds: '1' }])
  assert.deepEqual(amounts({ ...basket, facts: SHOP }), [['9.99', '-1.25', '-2.50', '11.24']])
  assert.deepEqual(kept({ ...basket, facts: SHOP }), [])
})

test('a price-change rule that is weaker than the sale leaves the sale price; the shop replaces it', () => {
  const basket = { products: [saleItem()], rules: [simple(percent('10'), { applyAs: 'price' })] }
  assert.deepEqual(amounts(basket), [['9.99', '0.00', '0.00', '9.99']])
  assert.deepEqual(kept(basket), [{ productId: 'A', ruleIds: '1' }])
  assert.deepEqual(amounts({ ...basket, facts: SHOP }), [['9.99', '-1.251', '-1.251', '11.241']])
})

test("the owner's case: 5% from 2 units against a sale price", () => {
  const basket = { products: [saleItem()], rules: [bulk([[2, null, '5']])] }
  const one = run(basket)
  assert.deepEqual([one.lines[0].net, one.trace], ['9.99', []], 'one unit: no range, so no offer and nothing kept from one')
  const two = run({ ...basket, quantities: [2] })
  assert.equal(two.lines[0].net, '19.98')
  assert.deepEqual(two.trace, [{ step: 2, code: 'sale_price_kept', detail: { productId: 'A', ruleIds: '1' } }])
  assert.equal(run({ ...basket, quantities: [2], facts: SHOP }).lines[0].net, '23.73')
})

test('a rule that beats the sale price wins, as a coupon and as a price change', () => {
  for (const [applyAs, net] of [['cart_coupon', '8.74'], ['price', '8.743']] as const) {
    const basket = { products: [saleItem()], rules: [simple(percent('30'), { applyAs })] }
    assert.equal(run(basket).lines[0].net, net, applyAs)
    assert.deepEqual(applied(basket), [{ ruleId: '1', productId: 'A', amount: '3.747' }], applyAs)
    assert.deepEqual(kept(basket), [], applyAs)
  }
})

test('a rule that gives the same price as the sale does not count', () => {
  for (const applyAs of ['cart_coupon', 'price'] as const) {
    const basket = { products: [saleItem()], quantities: [3], rules: [simple(flat('2.50'), { applyAs })] }
    assert.deepEqual(amounts(basket), [['9.99', '0.00', '0.00', '29.97']], applyAs)
    assert.deepEqual([applied(basket), kept(basket)], [[], [{ productId: 'A', ruleIds: '1' }]], applyAs)
  }
})

test('every rule that lost on a line is named, in priority order; a line another rule wins is not named', () => {
  const rules = [simple(percent('10'), { id: '4', priority: 9 }), simple(flat('1.00'), { id: '8', priority: 2 })]
  assert.deepEqual(kept({ products: [saleItem()], rules }), [{ productId: 'A', ruleIds: '8,4' }])
  const beaten = { products: [saleItem()], rules: [...rules, simple(percent('30'), { id: '9' })] }
  assert.deepEqual([kept(beaten), applied(beaten).map((d) => d.ruleId)], [[], ['9']])
})

const variants = [saleItem('A', { parentProductId: 'P' }), product('B', '20.00', { parentProductId: 'P' })]

test('a variant that kept its sale price takes no share of a cart-coupon rule of its sibling', () => {
  const basket = { products: variants, rules: [simple(percent('10'))] }
  assert.deepEqual(amounts(basket), [['9.99', '0.00', '0.00', '9.99'], ['20.00', '2.00', '0.00', '18.00']])
  assert.deepEqual(applied(basket), [{ ruleId: '1', productId: 'B', amount: '2.00' }])
  assert.deepEqual(kept(basket), [{ productId: 'A', ruleIds: '1' }])
  // As the shop: both win, 3.249 in all over the two regular prices, the penny left over going to the dearer unit.
  assert.deepEqual(discounts({ ...basket, facts: SHOP }), ['-1.26', '2.01'])
})

test('a sale line that no rule offered anything still takes a share, as in the shop', () => {
  const basket = { products: variants, rules: [simple(percent('10'), { filters: only('B') })] }
  assert.deepEqual(discounts(basket), discounts({ ...basket, facts: SHOP }))
  assert.equal(discounts(basket)[0] === '0.00', false)
  assert.deepEqual(kept(basket), [])
})

test('an exclusive rule that only loses against sale prices does not switch the other rules off', () => {
  const basket = {
    products: [saleItem(), product('B', '20.00')],
    rules: [simple(percent('5'), { id: '1', exclusive: true, filters: only('A') }), simple(percent('10'), { id: '2', filters: only('B') })],
  }
  assert.deepEqual(discounts(basket), ['0.00', '2.00'])
  assert.deepEqual(applied(basket).map((d) => d.ruleId), ['2'])
  assert.deepEqual(kept(basket), [{ productId: 'A', ruleIds: '1' }])
  assert.deepEqual(applied({ ...basket, facts: SHOP }).map((d) => d.ruleId), ['1'])
})

test('buy X get Y on a sale item counts only where the free units are worth more than the sale saves on the line', () => {
  const rules = [buyXGetY({ buy: { quantity: 2, maxQuantity: null }, get: { from: { kind: 'products', productIds: ['A'] }, quantity: 1, adjustment: 'free' } })]
  // 3 x 12.49: one free unit is 12.49. Against 9.99 the sale saves 7.50, so the free unit wins: 37.47 - 12.49.
  const wins = { products: [saleItem()], quantities: [3], rules }
  assert.deepEqual([run(wins).lines[0].net, kept(wins)], ['24.98', []])
  // Against 5.00 the sale saves 22.47: the line stays at 15.00.
  const loses = { products: [product('A', '12.49', { salePriceBase: '5.00' })], quantities: [3], rules }
  assert.deepEqual([run(loses).lines[0].net, kept(loses)], ['15.00', [{ productId: 'A', ruleIds: '1' }]])
  assert.equal(run({ ...loses, facts: SHOP }).lines[0].net, '24.98')
})

test('a line that kept its sale price still counts towards a quantity step', () => {
  const basket = { products: [saleItem(), product('B', '20.00')], rules: [bulk([[2, null, '10']], 'filter_set')] }
  assert.deepEqual(discounts(basket), ['0.00', '2.00'])
})

test('in another currency the choice is made on the converted prices', () => {
  const fx = { ok: true as const, rate: '1.17300000', surchargePercent: '2', asOf: PRICED_AT }
  const basket = (value: string) => ({ products: [saleItem()], rules: [simple(percent(value), { applyAs: 'price' })], input: { currency: 'EUR' }, facts: { fx } })
  // 12.49 and 9.99 are 14.94 and 11.95: the sale saves 2.99.
  assert.deepEqual([run(basket('10')).lines[0].net, kept(basket('10'))], ['11.95', [{ productId: 'A', ruleIds: '1' }]])
  assert.deepEqual([run(basket('30')).lines[0].net, kept(basket('30'))], ['10.458', []])
})

test('a sale line never costs more than its sale price, nor more than the rule alone would make it', () => {
  let cases = 0
  for (const regular of ['0.99', '10.00', '12.49']) {
    for (const sale of ['0.50', '0.79', '7.50', '9.99']) {
      if (Number(sale) >= Number(regular)) continue
      for (const value of ['5', '20', '25', '30', '50']) {
        for (const quantity of [1, 2, 3, 7]) {
          for (const applyAs of ['cart_coupon', 'price'] as const) {
            const basket = { quantities: [quantity], rules: [simple(percent(value), { applyAs })] }
            const onSale = run({ ...basket, products: [product('A', regular, { salePriceBase: sale })] }).lines[0]
            const alone = run({ ...basket, products: [product('A', regular)] }).lines[0]
            const saleTotal = toDecimal(sale).mul(quantity)
            const lower = toDecimal(alone.net).lt(saleTotal) ? toDecimal(alone.net) : saleTotal
            assert.equal(toDecimal(onSale.net).toString(), lower.toString(), `${regular} ${sale} ${value}% x${quantity} ${applyAs}`)
            cases += 1
          }
        }
      }
    }
  }
  assert.ok(cases > 200, `${cases} cases`)
})

const passedOver = (basket: Basket) => run(basket).trace.filter((t) => t.code === 'exclusive_rule_passed_over').map((t) => t.detail)
const nets = (basket: Basket) => run(basket).lines.map((l) => l.net)

test('the exclusive rule is the one the shop would take, also where its first offer lost to a sale price', () => {
  const basket = {
    products: [product('A', '100.00', { salePriceBase: '80.00' }), product('B', '1000.00')],
    rules: [simple(percent('10'), { id: '1', exclusive: true }), simple(percent('30'), { id: '2', exclusive: true, filters: only('A') })],
  }
  assert.deepEqual(nets(basket), ['80.00', '900.00'])
  assert.deepEqual(kept(basket), [{ productId: 'A', ruleIds: '1' }])
  assert.deepEqual(passedOver(basket), [], 'rule 1 is the one that counts, so nothing was passed over')
})

test('an exclusive rule whose only offers lost is passed over, and the next exclusive rule counts', () => {
  const basket = {
    products: [saleItem(), product('B', '20.00')],
    rules: [
      simple(percent('5'), { id: '1', exclusive: true, filters: only('A') }),
      simple(percent('10'), { id: '2', exclusive: true, filters: only('B') }),
      simple(percent('50'), { id: '3' }),
    ],
  }
  assert.deepEqual(discounts(basket), ['0.00', '2.00'])
  assert.deepEqual(applied(basket).map((d) => d.ruleId), ['2'])
  assert.deepEqual(passedOver(basket), [{ ruleId: '1' }])
  assert.deepEqual(kept(basket), [{ productId: 'A', ruleIds: '1' }], 'rule 3 is switched off by rule 2, so its lost offer is not told')
  assert.deepEqual(passedOver({ ...basket, facts: SHOP }), [])
})

test('an offer of a rule that an exclusive rule switches off is not told as lost', () => {
  // A on sale at 80 and B at 100 are variants of one product: the exclusive 10% is on B, an ordinary 5% on A.
  const basket = {
    products: [product('A', '100.00', { parentProductId: 'P', salePriceBase: '80.00' }), product('B', '100.00', { parentProductId: 'P' })],
    rules: [simple(percent('10'), { id: '1', exclusive: true, filters: only('B') }), simple(percent('5'), { id: '2', filters: only('A') })],
  }
  assert.deepEqual(kept(basket), [])
  assert.deepEqual(discounts(basket), discounts({ ...basket, facts: SHOP }), 'A takes its share of the coupon, as in the shop')
})

test('a sale line that lost to a passed-over exclusive rule and won another rule: the trace says the rule was passed over', () => {
  const basket = {
    products: [product('A', '100.00', { salePriceBase: '80.00' })],
    rules: [simple(percent('10'), { id: '1', exclusive: true }), simple(percent('30'), { id: '2' })],
  }
  assert.deepEqual([nets(basket), kept(basket), passedOver(basket)], [['70.00'], [], [{ ruleId: '1' }]])
})

test('with up to two exclusive rules the basket never costs more than with the sale prices alone, nor than the shop way', () => {
  // A fixed seed: the same baskets every run.
  let seed = 20261225
  const next = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n }
  const pick = <T>(list: T[]) => list[next(list.length)]!
  const ids = ['A', 'B', 'C', 'D']
  let withSale = 0
  for (let c = 0; c < 4000; c++) {
    const size = 2 + next(3)
    const products = ids.slice(0, size).map((id) => {
      const regular = pick(['9.99', '10.00', '49.00', '100.00', '1000.00'])
      const sale = next(2) ? toDecimal(regular).mul(pick(['0.55', '0.75', '0.8', '0.92'])).toFixed(2) : null
      return product(id, regular, { salePriceBase: sale, parentProductId: next(2) ? 'P' : null })
    })
    let exclusives = 0
    const rules = Array.from({ length: 1 + next(3) }, (_, i) => {
      const listed = ids.slice(0, size).filter(() => next(2))
      const exclusive = exclusives < 2 && next(2) === 1
      if (exclusive) exclusives += 1
      const over = { id: String(i + 1), priority: 1 + next(3), exclusive, applyAs: pick(['price', 'cart_coupon'] as const), filters: listed.length > 0 ? only(...listed) : undefined }
      if (!over.filters) delete over.filters
      return next(3) === 0 ? bulk([[2, null, pick(['5', '10', '25'])]], pick(['line', 'filter_set'] as const), over) : simple(percent(pick(['5', '10', '20', '30', '50'])), over)
    })
    const basket = { products, quantities: products.map(() => 1 + next(3)), rules }
    const total = (b: Basket) => run(b).lines.reduce((sum, l) => sum.add(l.net), toDecimal(0))
    const ours = total(basket)
    const said = `case ${c}: ${JSON.stringify({ products: products.map((p) => [p.productId, p.salesPriceBase, p.salePriceBase, p.parentProductId]), quantities: basket.quantities, rules })}`
    assert.ok(ours.lte(total({ ...basket, rules: [] })), `dearer than the sale prices alone, ${said}`)
    assert.ok(ours.lte(total({ ...basket, facts: SHOP })), `dearer than the shop way, ${said}`)
    if (products.some((p) => p.salePriceBase !== null) && exclusives === 2) withSale += 1
  }
  assert.ok(withSale > 500, `${withSale} baskets with a sale line and two exclusive rules`)
})

test('a line gets the biggest discount only', () => {
  const basket = { products: [product('A', '10.00')], rules: [simple(percent('10'), { id: '1', priority: 1 }), simple(percent('20'), { id: '2', priority: 2 })] }
  assert.deepEqual(discounts(basket), ['2.00'])
  assert.deepEqual(applied(basket), [{ ruleId: '2', productId: 'A', amount: '2.00' }])
})

test('a tie goes to the lowest priority number, then the lowest id', () => {
  const products = [product('A', '10.00')]
  const byPriority = { products, rules: [simple(percent('10'), { id: '1', priority: 5 }), simple(flat('1.00'), { id: '2', priority: 3 })] }
  assert.deepEqual(discounts(byPriority), ['1.00'])
  assert.deepEqual(applied(byPriority).map((d) => d.ruleId), ['2'])
  assert.deepEqual(applied({ products, rules: [simple(percent('10'), { id: '12' }), simple(flat('1.00'), { id: '9' })] }).map((d) => d.ruleId), ['9'])
})

test('a flat amount is per unit and is not converted', () => {
  const basket = { products: [product('A', '4.99')], quantities: [3], rules: [simple(flat('1.00'))] }
  assert.deepEqual(discounts(basket), ['3.00'])
  const fx = { ok: true as const, rate: '1.17300000', surchargePercent: '2', asOf: PRICED_AT }
  assert.deepEqual(discounts({ ...basket, input: { currency: 'EUR' }, facts: { fx } }), ['3.00'])
})

test('a fixed price is the price less the smaller of the value and the price', () => {
  const rule = (value: string) => [simple({ type: 'fixed_price', value }, { applyAs: 'price' })]
  const products = [product('A', '10.00')]
  assert.deepEqual(discounts({ products, quantities: [2], rules: rule('7.00') }), ['6.00'])
  assert.deepEqual(discounts({ products, quantities: [2], rules: rule('12.00') }), ['0.00'])
})

test('a percentage above 100 is 100 and a negative amount gives nothing', () => {
  const products = [product('A', '10.00')]
  assert.deepEqual(discounts({ products, rules: [simple(percent('150'))] }), ['10.00'])
  assert.deepEqual(discounts({ products, rules: [simple(flat('-1.00'))] }), ['0.00'])
})

test('a cart-coupon rule is shared with another variant of the same product', () => {
  const basket = {
    products: [product('A', '10.00', { parentProductId: 'P' }), product('B', '30.00', { parentProductId: 'P' })],
    rules: [simple(percent('10'), { filters: only('A') })],
  }
  assert.deepEqual(discounts(basket), ['0.25', '0.75'])
  assert.deepEqual(applied(basket), [{ ruleId: '1', productId: 'A', amount: '1.00' }])
})

test('the coupon is shared by the prices as the price-change rules leave them', () => {
  const lines = run({
    products: [product('A', '10.00', { parentProductId: 'P' }), product('B', '30.00', { parentProductId: 'P' })],
    rules: [simple(percent('10'), { id: '1', filters: only('A') }), simple(percent('50'), { id: '2', filters: only('B'), applyAs: 'price' })],
  }).lines
  assert.deepEqual(lines.map((l) => [l.ruleDiscount, l.rulePriceChange, l.net]), [['0.40', '0.00', '9.60'], ['15.60', '15.00', '14.40']])
})

test('an ordinary coupon switches the rules off', () => {
  const state = run({ products: [product('A', '4.99')], quantities: [3], rules: [simple(percent('10'))], ordinaryCoupon: true })
  assert.deepEqual(state.lines.map((l) => [l.ruleDiscount, l.net]), [['0.00', '14.97']])
  assert.deepEqual(state.trace, [{ step: 2, code: 'rules_off_by_coupon', detail: {} }])
  assert.deepEqual(state.reasons, [])
})

test('a rule outside its dates does nothing', () => {
  const basket = (over: Partial<Common>) => ({ products: [product('A', '10.00')], rules: [simple(percent('10'), over)] })
  const before = basket({ dateTo: '2026-12-24T09:59:59.000Z' })
  assert.deepEqual(discounts(before), ['0.00'])
  assert.deepEqual(run(before).reasons, [])
  assert.deepEqual(discounts(basket({ dateTo: PRICED_AT })), ['1.00'])
  assert.deepEqual(discounts(basket({ dateFrom: PRICED_AT })), ['1.00'])
  assert.deepEqual(discounts(basket({ dateFrom: '2026-12-24T10:00:01.000Z' })), ['0.00'])
})

test('a date that cannot be read makes the quote incomplete', () => {
  for (const over of [{ dateFrom: 'soon' }, { dateTo: '' }] as Partial<Common>[]) {
    const state = run({ products: [product('A', '10.00')], rules: [simple(percent('10'), { id: '3', ...over }), simple(percent('5'), { id: '4' })] })
    assert.deepEqual(state.reasons, ['unsupported_rule'])
    assert.deepEqual(state.lines.map((l) => l.ruleDiscount), ['0.00'])
    assert.deepEqual(state.trace, [{ step: 2, code: 'rule_unsupported', detail: { ruleId: '3', why: 'unreadable date' } }])
  }
})

test('a quote instant that cannot be read makes the quote incomplete where a rule has a date', () => {
  const basket = (over: Partial<Common>) => run({ products: [product('A', '10.00')], rules: [simple(percent('10'), { id: '3', ...over })], input: { pricedAt: 'now' } })
  for (const over of [{ dateFrom: PRICED_AT }, { dateTo: PRICED_AT }]) {
    const state = basket(over)
    assert.deepEqual(state.reasons, ['unsupported_rule'])
    assert.deepEqual(state.lines.map((l) => l.ruleDiscount), ['0.00'])
    assert.deepEqual(state.trace, [{ step: 2, code: 'rule_unsupported', detail: { ruleId: '3', why: 'unreadable date' } }])
  }
  // A rule without dates does not need the instant.
  assert.deepEqual(basket({}).lines.map((l) => l.ruleDiscount), ['1.00'])
})

const tiers: [number, number | null, string][] = [[5, 9, '5'], [10, null, '10']]

test('a bulk rule picks the range by quantity', () => {
  const at = (quantity: number) => discounts({ products: [product('A', '10.00')], quantities: [quantity], rules: [bulk(tiers)] })
  assert.deepEqual([at(5), at(10), at(4)], [['2.50'], ['10.00'], ['0.00']])
})

test('a quantity past the last range gets nothing', () => {
  const at = (quantity: number) => discounts({ products: [product('A', '10.00')], quantities: [quantity], rules: [bulk([[2, 5, '5'], [6, 10, '10']])] })
  assert.deepEqual([at(10), at(11)], [['10.00'], ['0.00']])
})

test('a bulk rule counts all filtered lines together', () => {
  const products = [product('A', '10.00'), product('B', '20.00')]
  const ranges: [number, number | null, string][] = [[2, 5, '5'], [6, 10, '10']]
  assert.deepEqual(discounts({ products, rules: [bulk(ranges, 'filter_set')] }), ['0.50', '1.00'])
  assert.deepEqual(discounts({ products, rules: [bulk(ranges, 'line')] }), ['0.00', '0.00'])
})

const filtered: [string, RuleFilter['kind'], RuleFilter, Partial<ProductFact>, Partial<ProductFact>][] = [
  ['a category', 'categories', { kind: 'categories', method: 'in_list', categoryIds: ['c1'] }, { categoryIds: ['c1', 'c9'] }, { categoryIds: ['c2'] }],
  ['a brand', 'brands', { kind: 'brands', method: 'in_list', brandIds: ['b1'] }, { brandIds: ['b1'] }, { brandIds: [] }],
  ['a SKU', 'skus', { kind: 'skus', method: 'in_list', skus: ['SKU-A'] }, {}, {}],
  ['a not-on-sale', 'on_sale', { kind: 'on_sale', method: 'not_in_list' }, {}, { salePriceBase: '9.00' }],
]

for (const [name, kind, filter, inside, outside] of filtered) {
  test(`${name} filter only touches the lines it takes (${kind})`, () => {
    // Beside all_products, so that the excluding filter has an including one next to it.
    const filters: RuleFilter[] = kind === 'on_sale' ? [{ kind: 'all_products' }, filter] : [filter]
    const basket = { products: [product('A', '10.00', inside), product('B', '10.00', outside)], rules: [simple(percent('10'), { filters, applyAs: 'price' })] }
    assert.deepEqual(discounts(basket), ['1.00', '0.00'])
  })
}

test('an on-sale filter takes only the items on sale', () => {
  const products = [product('A', '10.00', { salePriceBase: '9.00' }), product('B', '10.00')]
  const rules = [simple(percent('20'), { filters: [{ kind: 'on_sale', method: 'in_list' }], applyAs: 'price' })]
  assert.deepEqual(run({ products, rules }).lines.map((l) => l.net), ['8.00', '10.00'])
})

test('a rule with excluding filters only matches nothing; beside all_products it takes every other product', () => {
  const excluding: RuleFilter = { kind: 'products', method: 'not_in_list', productIds: ['A'] }
  const products = [product('A', '10.00'), product('B', '10.00')]
  assert.deepEqual(discounts({ products, rules: [simple(percent('10'), { filters: [excluding] })] }), ['0.00', '0.00'])
  assert.deepEqual(discounts({ products, rules: [simple(percent('10'), { filters: [{ kind: 'all_products' }, excluding] })] }), ['0.00', '1.00'])
})

test('a rule without filters takes every product', () => {
  assert.deepEqual(discounts({ products: [product('A', '10.00')], rules: [simple(percent('10'), { filters: [] })] }), ['1.00'])
})

test('a product filter and a SKU filter on the parent reach its variants', () => {
  const variant = product('A', '10.00', { parentProductId: 'P' })
  const parent = product('P', '10.00', { type: 'VARIABLE' })
  const other = product('B', '10.00')
  const basket = (filters: RuleFilter[]) => ({ products: [variant, parent, other], quantities: [1, 0, 1], rules: [simple(percent('10'), { filters })] })
  assert.deepEqual(discounts(basket(only('P'))), ['1.00', '0.00'])
  assert.deepEqual(discounts(basket([{ kind: 'skus', method: 'in_list', skus: ['SKU-P'] }])), ['1.00', '0.00'])
  assert.deepEqual(discounts(basket([{ kind: 'all_products' }, { kind: 'products', method: 'not_in_list', productIds: ['P'] }])), ['0.00', '1.00'])
  assert.deepEqual(discounts(basket([{ kind: 'all_products' }, { kind: 'skus', method: 'not_in_list', skus: ['SKU-P'] }])), ['0.00', '1.00'])
})

test('a cart-products condition needs the other product', () => {
  const rules = [simple(percent('10'), { filters: only('A'), conditions: [{ kind: 'cart_products', productIds: ['B'], minQuantity: 1 }] })]
  const products = [product('A', '10.00'), product('B', '10.00')]
  assert.deepEqual(discounts({ products, quantities: [1, 0], rules }), ['0.00'])
  assert.deepEqual(discounts({ products, rules }), ['1.00', '0.00'])
})

test('a cart-products condition counts the listed products together, variants under their parent', () => {
  const rules = [simple(percent('10'), { filters: only('A'), conditions: [{ kind: 'cart_products', productIds: ['P', 'C'], minQuantity: 3 }] })]
  const products = [product('A', '10.00'), product('B', '10.00', { parentProductId: 'P' }), product('C', '10.00')]
  assert.deepEqual(discounts({ products, quantities: [1, 1, 1], rules }), ['0.00', '0.00', '0.00'])
  assert.deepEqual(discounts({ products, quantities: [1, 2, 1], rules }), ['1.00', '0.00', '0.00'])
})

test('a role condition applies only to a customer with the role', () => {
  const basket = (method: 'in_list' | 'not_in_list', roles: string[], facts: Partial<QuoteFacts> = {}, customer: QuoteInput['customer'] = { kind: 'customer', customerId: 'u1' }) => {
    const condition: RuleCondition = { kind: 'customer_role', method, roles }
    return discounts({ products: [product('A', '10.00')], rules: [simple(percent('10'), { conditions: [condition] })], facts, input: { customer } })
  }
  assert.deepEqual(basket('in_list', ['wholesale'], { customerRoles: ['customer'] }), ['0.00'])
  assert.deepEqual(basket('in_list', ['wholesale'], { customerRoles: ['customer', 'wholesale'] }), ['1.00'])
  assert.deepEqual(basket('not_in_list', ['wholesale'], { customerRoles: ['customer'] }), ['1.00'])
  assert.deepEqual(basket('not_in_list', ['wholesale']), ['0.00']) // roles not known: refused, see the next test
  assert.deepEqual(basket('in_list', ['woo_discount_rules_guest'], {}, { kind: 'guest' }), ['1.00'])
  assert.deepEqual(basket('not_in_list', ['wholesale'], {}, { kind: 'guest' }), ['1.00'])
})

test('a role condition with the roles of a customer not known refuses the rules', () => {
  const condition: RuleCondition = { kind: 'customer_role', method: 'not_in_list', roles: ['wholesale'] }
  const basket = { products: [product('A', '10.00')], input: { customer: { kind: 'customer' as const, customerId: 'u1' } } }
  const refused = run({ ...basket, rules: [simple(percent('10'), { conditions: [condition] })] })
  assert.deepEqual(refused.reasons, ['unsupported_rule'])
  assert.deepEqual(refused.trace.filter((t) => t.step === 2).map((t) => [t.code, t.detail]), [['rule_unsupported', { ruleId: '1', why: 'customer_roles_unknown' }]])
  assert.equal(refused.lines[0]!.ruleDiscount, '0.00')
  assert.deepEqual(run({ ...basket, rules: [simple(percent('10'))] }).reasons, [], 'no rule asks for a role')
  const over = simple(percent('10'), { conditions: [condition], dateTo: '2026-01-01T00:00:00.000Z' })
  assert.deepEqual(run({ ...basket, rules: [over] }).reasons, [], 'a rule that is over decides nothing')
})

const oneFree = (buy: number, recursive = false) =>
  buyXGetY({ buy: { quantity: buy, maxQuantity: null }, get: { from: { kind: 'products', productIds: ['A'] }, quantity: 1, adjustment: 'free' }, recursive }, { filters: only('A') })

test('buy 2 get 1 free of the same product', () => {
  const at = (quantity: number, recursive = false) => discounts({ products: [product('A', '6.00')], quantities: [quantity], rules: [oneFree(2, recursive)] })
  assert.deepEqual([at(3), at(1), at(6)], [['6.00'], ['0.00'], ['6.00']])
  assert.deepEqual([at(6, true), at(1, true)], [['18.00'], ['0.00']]) // once for every full `buy.quantity` in the basket
})

// The live rule 17 counts each basket line by itself (the shop's operator `product`).
const kitRule = (quantity = 1, countBy: 'line' | 'filter_set' = 'line', over: Partial<Common> = {}) =>
  buyXGetY(
    { countBy, buy: { quantity: 1, maxQuantity: 1 }, get: { from: { kind: 'cheapest_in_categories', categoryIds: ['C'] }, quantity, adjustment: percent('10') } },
    { id: '17', filters: only('KIT'), applyAs: 'price', ...over },
  )
const kitBasket = [product('KIT', '100.00'), product('P12', '12.00', { categoryIds: ['C'] }), product('P8', '8.00', { categoryIds: ['C'] })]

test('the cheapest product in the categories is reduced', () => {
  const lines = run({ products: kitBasket, quantities: [1, 1, 2], rules: [kitRule()] }).lines
  assert.deepEqual(lines.map((l) => [l.ruleDiscount, l.net]), [['0.00', '100.00'], ['0.00', '12.00'], ['0.80', '15.20']])
  assert.deepEqual(discounts({ products: kitBasket, quantities: [2, 1, 2], rules: [kitRule()] }), ['0.00', '0.00', '0.00'])
})

test('units the cheapest product does not have go to the next cheapest', () => {
  assert.deepEqual(discounts({ products: kitBasket, quantities: [1, 2, 2], rules: [kitRule(3)] }), ['0.00', '1.20', '1.60'])
})

test('the cheapest product is found by the price it sells at, and reduced from its regular price', () => {
  const products = [kitBasket[0], kitBasket[1], product('P8', '20.00', { salePriceBase: '8.00', categoryIds: ['C'] })]
  const lines = run({ products, rules: [kitRule()], facts: SHOP }).lines
  assert.deepEqual([lines[2].net, lines[2].ruleDiscount], ['18.00', '-10.00'])
  assert.equal(lines[1].ruleDiscount, '0.00')
  // Half of the regular 20.00 is dearer than the sale price: the sale price stays, and the unit is not handed on to another line.
  assert.deepEqual(discounts({ products, rules: [kitRule()] }), ['0.00', '0.00', '0.00'])
})

test('the cheapest-product discount competes with other rules averaged over the line', () => {
  const basket = { products: kitBasket, quantities: [1, 0, 2], rules: [kitRule(), simple(percent('8'), { id: '2', priority: 20, filters: only('P8') })] }
  assert.deepEqual(discounts(basket), ['0.00', '1.28']) // 8% on two units beats 10% on one
  assert.deepEqual(applied(basket).map((d) => d.ruleId), ['2'])
})

test('an exclusive rule replaces the whole rule set', () => {
  const rules = [simple(percent('5'), { id: '1', priority: 9, exclusive: true, filters: only('A') }), simple(percent('10'), { id: '2', priority: 1, filters: only('B') })]
  const products = [product('A', '10.00'), product('B', '10.00')]
  assert.deepEqual(discounts({ products, rules }), ['0.50', '0.00'])
  assert.deepEqual(discounts({ products, quantities: [0, 1], rules }), ['1.00'])
})

test('of two exclusive rules the one that matches the earlier line stands', () => {
  const rules = [simple(percent('5'), { id: '1', priority: 1, exclusive: true, filters: only('B') }), simple(percent('10'), { id: '2', priority: 2, exclusive: true, filters: only('A') })]
  assert.deepEqual(discounts({ products: [product('A', '10.00'), product('B', '10.00')], rules }), ['1.00', '0.00'])
})

test('unsupported rules make the quote incomplete', () => {
  const rules: RulesFact = { ok: false, unsupported: [{ ruleId: '7', why: 'type set_discount' }] }
  const state = run({ products: [product('A', '10.00')], facts: { rules } })
  assert.deepEqual(state.reasons, ['unsupported_rule'])
  assert.deepEqual(state.lines.map((l) => l.ruleDiscount), ['0.00'])
  assert.deepEqual(state.trace, [{ step: 2, code: 'rule_unsupported', detail: { ruleId: '7', why: 'type set_discount' } }])
})

test('rules that were not gathered are not read as no rules', () => {
  assert.deepEqual(run({ products: [product('A', '10.00')], facts: { rules: undefined } }).reasons, ['unsupported_rule'])
})

test('a rule never makes a line negative', () => {
  for (const applyAs of ['cart_coupon', 'price'] as const) {
    const [line] = run({ products: [product('A', '4.99')], quantities: [3], rules: [simple(flat('20.00'), { applyAs })] }).lines
    assert.deepEqual([line.ruleDiscount, line.net], ['14.97', '0.00'], applyAs)
  }
})

test('every applied rule leaves a trace entry with the amount before penny rounding', () => {
  const state = run({ products: [product('A', '4.99')], quantities: [3], rules: [simple(percent('10'), { id: '19' })] })
  assert.deepEqual(state.trace, [{ step: 2, code: 'rule_applied', detail: { ruleId: '19', productId: 'A', amount: '1.497' } }])
})

test('the step does not change the state it was given', () => {
  const facts: QuoteFacts = { baseCurrency: 'GBP', products: [product('A', '10.00')], rules: { ok: true, rules: [simple(percent('10'))] } }
  const quoteInput = { ...input, lines: [{ productId: 'A', quantity: 1 }] }
  const state = applyLines(emptyState(), quoteInput, facts)
  const before = structuredClone(state)
  applyDiscountRules(state, quoteInput, facts)
  assert.deepEqual(state, before)
})

test('computeQuote runs the step', () => {
  const facts: QuoteFacts = { baseCurrency: 'GBP', products: [product('A', '10.00')], rules: { ok: true, rules: [simple(percent('10'))] } }
  assert.deepEqual(computeQuote({ ...input, lines: [{ productId: 'A', quantity: 1 }] }, facts).lines.map((l) => l.net), ['9.00'])
})

const twoKits = [product('KIT', '100.00'), product('KIT2', '90.00'), product('P12', '12.00', { categoryIds: ['C'] }), product('P8', '8.00', { categoryIds: ['C'] })]
const bothKits = only('KIT', 'KIT2')

test('counted by line, each qualifying line gives its units on the cheapest not yet given', () => {
  const rules = [kitRule(1, 'line', { filters: bothKits })]
  assert.deepEqual(discounts({ products: twoKits, rules }), ['0.00', '0.00', '1.20', '0.80'])
  assert.deepEqual(discounts({ products: twoKits, quantities: [1, 1, 1, 2], rules }), ['0.00', '0.00', '0.00', '1.60'])
  // Counted together the two kits are past maxQuantity 1.
  assert.deepEqual(discounts({ products: twoKits, rules: [kitRule(1, 'filter_set', { filters: bothKits })] }), ['0.00', '0.00', '0.00', '0.00'])
})

test('counted by line, a line outside the range gives nothing beside one inside it', () => {
  const rules = [kitRule(1, 'line', { filters: bothKits })]
  assert.deepEqual(discounts({ products: twoKits, quantities: [2, 1, 1, 2], rules }), ['0.00', '0.00', '0.00', '0.80'])
})

test('counted by line with named products, the units are given once', () => {
  const rule = buyXGetY(
    { countBy: 'line', buy: { quantity: 2, maxQuantity: null }, get: { from: { kind: 'products', productIds: ['G'] }, quantity: 1, adjustment: 'free' } },
    { filters: only('A', 'B') },
  )
  const products = [product('A', '10.00'), product('B', '10.00'), product('G', '6.00')]
  assert.deepEqual(discounts({ products, quantities: [2, 2, 2], rules: [rule] }), ['0.00', '0.00', '6.00'])
  assert.deepEqual(discounts({ products, quantities: [1, 1, 2], rules: [rule] }), ['0.00', '0.00', '0.00'])
})

test('a buy quantity below 1 discounts nothing', () => {
  for (const buy of [0, -1]) {
    for (const recursive of [false, true]) {
      for (const countBy of ['line', 'filter_set'] as const) {
        const rule = buyXGetY(
          { countBy, recursive, buy: { quantity: buy, maxQuantity: null }, get: { from: { kind: 'products', productIds: ['A'] }, quantity: 1, adjustment: 'free' } },
          { filters: only('A') },
        )
        assert.deepEqual(discounts({ products: [product('A', '6.00')], quantities: [3], rules: [rule] }), ['0.00'], `${buy} ${recursive} ${countBy}`)
      }
    }
  }
})

test('recursive ignores maxQuantity', () => {
  const rule = buyXGetY(
    { recursive: true, buy: { quantity: 2, maxQuantity: 2 }, get: { from: { kind: 'products', productIds: ['A'] }, quantity: 1, adjustment: 'free' } },
    { filters: only('A') },
  )
  assert.deepEqual(discounts({ products: [product('A', '6.00')], quantities: [6], rules: [rule] }), ['18.00'])
})

test('buy 2 get 1 free at exactly 2 units', () => {
  assert.deepEqual(discounts({ products: [product('A', '6.00')], quantities: [2], rules: [oneFree(2)] }), ['6.00'])
})

test('of two cheapest products at the same price the earlier line is taken', () => {
  const products = [kitBasket[0], product('X', '8.00', { categoryIds: ['C'] }), product('Y', '8.00', { categoryIds: ['C'] })]
  assert.deepEqual(discounts({ products, rules: [kitRule()] }), ['0.00', '0.80', '0.00'])
})

test('an exclusive cheapest-in-categories rule replaces the rule set', () => {
  const rules = [kitRule(1, 'line', { exclusive: true }), simple(percent('50'), { id: '2', priority: 20 })]
  assert.deepEqual(discounts({ products: kitBasket, rules }), ['0.00', '0.00', '0.80'])
  assert.deepEqual(discounts({ products: kitBasket, quantities: [0, 1, 1], rules }), ['6.00', '4.00'])
})

test('every condition of a rule has to be met', () => {
  const conditions: RuleCondition[] = [
    { kind: 'cart_products', productIds: ['B'], minQuantity: 1 },
    { kind: 'customer_role', method: 'in_list', roles: ['wholesale'] },
  ]
  const at = (quantities: number[], role: string) =>
    discounts({
      products: [product('A', '10.00'), product('B', '10.00')], quantities, rules: [simple(percent('10'), { filters: only('A'), conditions })],
      facts: { customerRoles: [role] }, input: { customer: { kind: 'customer', customerId: 'u1' } },
    })
  assert.deepEqual(at([1, 1], 'wholesale'), ['1.00', '0.00'])
  assert.deepEqual(at([1, 0], 'wholesale'), ['0.00'])
  assert.deepEqual(at([1, 1], 'customer'), ['0.00', '0.00'])
})

test('a not-in-list category or brand filter leaves those products out', () => {
  const products = [product('A', '10.00', { categoryIds: ['c1'], brandIds: ['b1'] }), product('B', '10.00', { categoryIds: ['c2'], brandIds: ['b2'] })]
  for (const excluding of [{ kind: 'categories', method: 'not_in_list', categoryIds: ['c1'] }, { kind: 'brands', method: 'not_in_list', brandIds: ['b1'] }] as RuleFilter[]) {
    assert.deepEqual(discounts({ products, rules: [simple(percent('10'), { filters: [{ kind: 'all_products' }, excluding] })] }), ['0.00', '1.00'], excluding.kind)
  }
})

test('two cart-coupon rules on one parent apply smallest percentage first, on what the other left', () => {
  const products = [product('A', '0.01', { parentProductId: 'P' }), product('B', '0.02', { parentProductId: 'P' })]
  // Given in the other order: the larger one first would take nothing from A.
  const rules = [simple(percent('100'), { id: '1', filters: only('B') }), simple(percent('100'), { id: '2', filters: only('A') })]
  assert.deepEqual(discounts({ products, rules }), ['0.01', '0.02'])
})

test('a penny rounded up never takes a line with a fraction of a penny below nothing', () => {
  const products = [product('A', '1.00', { parentProductId: 'P' }), product('B', '9.99', { parentProductId: 'P' })]
  const rules = [simple(percent('100'), { id: '1', filters: only('A') }), simple(percent('50'), { id: '2', filters: only('B'), applyAs: 'price' })]
  const line = run({ products, quantities: [9999, 1], rules }).lines[1]
  assert.deepEqual([line.ruleDiscount, line.rulePriceChange, line.net], ['9.99', '4.995', '0.00'])
})

const coupon = (lines: [string, number, string?][], part: string, of = '100') =>
  sharePercentCoupon(lines.map(([amount, quantity, taken]) => ({ amount, quantity, taken: taken ?? '0.00' })), { part, of })

// Totals and the split seen on orders of the shop.
test('a percent coupon is shared as the shop shares it', () => {
  assert.deepEqual(coupon([['39.92', 2]], '5'), ['2.00'])
  assert.deepEqual(coupon([['72.87', 3]], '5'), ['3.64'])
  assert.deepEqual(coupon([['29.68', 1], ['20.86', 1]], '5'), ['1.49', '1.04'])
})

test('a percent coupon total rounds half down', () => {
  assert.deepEqual(coupon([['14.95', 1]], '10'), ['1.49'])
})

test('the missing pennies go to the dearest unit first, one for each unit', () => {
  assert.deepEqual(coupon([['0.99', 1], ['1.99', 1], ['9.99', 3]], '10'), ['0.09', '0.19', '1.02'])
})

test('a percent coupon takes no more than is left of a line, and a used-up line is left out', () => {
  assert.deepEqual(coupon([['10.00', 1, '9.50']], '10'), ['0.50'])
  assert.deepEqual(coupon([['10.00', 1, '10.00'], ['9.99', 1]], '10'), ['0.00', '1.00'])
})
