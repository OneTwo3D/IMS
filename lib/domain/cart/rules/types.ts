/** The discount rule model the cart engine reads. */

export type RuleFilter =
  | { kind: 'all_products' }
  | { kind: 'products'; method: 'in_list' | 'not_in_list'; productIds: string[] }
  | { kind: 'categories'; method: 'in_list' | 'not_in_list'; categoryIds: string[] }
  | { kind: 'brands'; method: 'in_list' | 'not_in_list'; brandIds: string[] }
  | { kind: 'skus'; method: 'in_list' | 'not_in_list'; skus: string[] }
  | { kind: 'on_sale'; method: 'in_list' | 'not_in_list' } // 'not_in_list': only products that are not on sale

export type RuleCondition =
  | { kind: 'customer_role'; method: 'in_list' | 'not_in_list'; roles: string[] }
  | { kind: 'cart_products'; productIds: string[]; minQuantity: number } // the basket holds at least minQuantity of these products together

export type Adjustment = { type: 'percentage' | 'flat' | 'fixed_price'; value: string } // per unit; flat and fixed_price are taken in the quote currency as they are, never converted

export type DiscountRule = {
  id: string; priority: number; exclusive: boolean; filters: RuleFilter[]; conditions: RuleCondition[]; modifiedAt: string | null
  applyAs: 'price' | 'cart_coupon' // 'price': the item price changes; 'cart_coupon': the item price stays and a percent coupon takes the amount off
  dateFrom: string | null; dateTo: string | null // ISO instants, both inclusive; compared with input.pricedAt
} & (
  | { type: 'simple'; adjustment: Adjustment }
  | { type: 'bulk'; countBy: 'line' | 'filter_set'; ranges: { from: number; to: number | null; adjustment: Adjustment }[] }
  | {
      type: 'buy_x_get_y'; buy: { quantity: number; maxQuantity: number | null }
      get: { from: { kind: 'products'; productIds: string[] } | { kind: 'cheapest_in_categories'; categoryIds: string[] }; quantity: number; adjustment: Adjustment | 'free' }; recursive: boolean
    }
)

export type RulesFact = { ok: true; rules: DiscountRule[] } | { ok: false; unsupported: { ruleId: string; why: string }[] }
