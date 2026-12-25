/** The discount rule model the cart engine reads. */

export type RuleFilter =
  | { kind: 'all_products' }
  | { kind: 'products'; method: 'in_list' | 'not_in_list'; productIds: string[] }
  | { kind: 'categories'; method: 'in_list' | 'not_in_list'; categoryIds: string[] }
  | { kind: 'brands'; method: 'in_list' | 'not_in_list'; brandIds: string[] }
  | { kind: 'skus'; method: 'in_list' | 'not_in_list'; skus: string[] }
  // 'not_in_list': only products that are not on sale. A sale price of 0 counts as on sale here, and not in the shop's filter.
  | { kind: 'on_sale'; method: 'in_list' | 'not_in_list' }

export type RuleCondition =
  | { kind: 'customer_role'; method: 'in_list' | 'not_in_list'; roles: string[] }
  | { kind: 'cart_products'; productIds: string[]; minQuantity: number } // the basket holds at least minQuantity of these products together

export type Adjustment = { type: 'percentage' | 'flat' | 'fixed_price'; value: string } // per unit; flat and fixed_price are taken in the quote currency as they are, never converted

export type DiscountRule = {
  id: string; priority: number; exclusive: boolean; filters: RuleFilter[]; conditions: RuleCondition[]; modifiedAt: string | null
  // 'price': the item price changes to the discounted regular price. 'cart_coupon': the item price of a line the rule wins becomes the regular price,
  // and a percent coupon takes the discount off it. A sale item takes a rule only where that is lower than its sale price; the shop takes it in any
  // case (confirmed on the stage shop on 2026-12-24: regular 12.49, sale 9.99, 5% from 2 units: 2 units cost 23.73). See steps/discount-rules.ts.
  applyAs: 'price' | 'cart_coupon'
  dateFrom: string | null; dateTo: string | null // ISO instants, both inclusive; compared with input.pricedAt
} & (
  | { type: 'simple'; adjustment: Adjustment }
  | { type: 'bulk'; countBy: 'line' | 'filter_set'; ranges: { from: number; to: number | null; adjustment: Adjustment }[] }
  | {
      // countBy 'line' (the shop's operator `product`): each filtered basket line is counted by itself. 'filter_set' (`product_cumulative`): together.
      type: 'buy_x_get_y'; countBy: 'line' | 'filter_set'; buy: { quantity: number; maxQuantity: number | null }
      get: { from: { kind: 'products'; productIds: string[] } | { kind: 'cheapest_in_categories'; categoryIds: string[] }; quantity: number; adjustment: Adjustment | 'free' }; recursive: boolean
    }
)

export type RulesFact = { ok: true; rules: DiscountRule[] } | { ok: false; unsupported: { ruleId: string; why: string }[] }
