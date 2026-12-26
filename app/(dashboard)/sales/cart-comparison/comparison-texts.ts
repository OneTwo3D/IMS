import type { MatchRate } from '@/lib/domain/cart/comparison/report'

/** The words of the "Cart comparison" page. Types only from lib/domain/cart: this file is part of the browser bundle. A word without a sentence is shown as it is. */

const textOf = (table: Record<string, string>) => (code: string) => (Object.hasOwn(table, code) ? table[code]! : code)

export const causeText = textOf({
  not_known: 'The cause is not known.',
  rounding: 'Only VAT, discounts or the total differ, by no more than 0.02.',
  price_changed: 'A price has changed since the order.',
  rule_or_coupon_changed: 'A discount rule or coupon has changed since the order.',
  fixed_currency_price: 'A product has a fixed price in this currency in WooCommerce.',
  shipping_rate: 'The shipping price differs, or none could be worked out.',
  duty_quote: 'Duty or customs fees differ, or could not be worked out.',
  tax_treatment: 'The VAT treatment differs, or a VAT rate is missing.',
  manual_edit: 'Staff placed the order in the shop admin, so its prices are their own.',
  sale_price_kept: 'The product was on sale and had a discount rule: the shop dropped the sale price, the new engine keeps the lower price.',
  unsupported: 'The cart engine cannot price this order.',
  unexplained: 'The amounts differ and no reason is known.',
})

export const skipText = textOf({
  not_known: 'No reason is recorded.',
  cancelled: 'The order was cancelled.',
  failed: 'The order failed in the shop.',
  no_lines: 'The order has no products.',
  unreadable_date: 'The date of the order cannot be read.',
  blank_amount: 'An amount of the order is empty or is no number.',
  unmapped_product: 'A product of the order is not linked to an IMS product.',
  deleted_product: 'A product of the order has been deleted.',
  bad_quantity: 'A quantity of the order cannot be used.',
  two_prices: 'One product is in the order at two prices.',
  unreadable_sale_date: 'The dates of a sale price cannot be read.',
  unpriced_line: 'A line of the order has no usable unit price.',
  unreadable_wdr: 'The record of a discount rule on the order cannot be read.',
  unknown_fee_kind: 'The order has a fee of an unknown kind.',
  credit_conflict: 'The store credit and coupon records of the order disagree.',
  no_coupon_type: 'A coupon of the order has no record of its type.',
  no_shipping_line: 'The order has no shipping line.',
  two_shipping_lines: 'The order has two shipping lines.',
  rule_missing: 'A discount rule of the order is no longer in the shop.',
  coupon_missing: 'A coupon of the order is no longer in the shop.',
  legacy_duty: 'The duty of the order is recorded the old way, which cannot be compared.',
  other_channel: 'The order is from eBay, which sets those prices.',
  unmarked_free_product: 'A product of the order has a price of 0 and is not marked as sold free of charge, so the cart engine refuses it.',
  stored_total_rewritten: 'The shop rounded the stored total of the order again after it was paid.',
  not_comparable_provider: 'The order could not be compared: the shipping or duty provider did not answer.',
  not_comparable_business_id: 'The order could not be compared: the business identifier check did not answer.',
  not_comparable_balances: 'The order could not be compared: a store-credit balance could not be read.',
  not_comparable_product_terms: 'The order could not be compared: the shop did not say whether a product is virtual. The helper plugin of the shop must be 1.7.0 or newer and its catalogue readable.',
  not_comparable_not_found: 'The order could not be compared: the shop does not have it.',
  not_comparable_error: 'The order could not be compared: an error occurred.',
  not_comparable_shop_read: 'The order could not be compared: it could not be read from the shop.',
})

export const markText = textOf({
  edited_since_order: 'A discount rule or coupon of the order has been edited since.',
  unmarked_free_product: 'A product of the order has a price of 0 and is not marked as sold free of charge.',
  vat_rounding_undecided: 'The VAT of the order fits both ways of rounding.',
  customer_missing: 'The shop no longer has the customer, so customer roles were not used.',
  limited_tax_rates: 'Some VAT rates of the shop apply only to certain postcodes or cities and were left out.',
  other_discount_sources: 'A discount rule that has not changed took part beside a changed one.',
})

export const statusText = textOf({
  MATCH: 'Same amounts',
  PASS_INPUT_CHANGED: 'Passed: an input has changed since the order',
  FAIL: 'Failed',
  SKIPPED: 'Not compared',
})

export const partText = textOf({ linePrices: 'Lines', discounts: 'Discounts', shipping: 'Shipping', duty: 'Duty', fees: 'Fees', vat: 'VAT', total: 'Total' })

const REGIONS: Record<string, string> = {
  GB: 'United Kingdom', EU_PRIVATE: 'EU, private', US: 'United States', EU_BUSINESS: 'EU, business', CH: 'Switzerland', NO: 'Norway', OTHER: 'Elsewhere',
}
export const regionText = textOf(REGIONS)
export const kindText = textOf({ LIVE: 'New order (live)', REPLAY: 'Replayed order' })

/** A blocker of the count as it stands, with the region by name, a capital and a full stop. */
export function blockerText(blocker: string): string {
  const named = blocker.replace(/^[A-Z_]+(?= needs )/, (region) => regionText(region))
  return `${named.charAt(0).toUpperCase()}${named.slice(1)}.`
}

const DIFFERENCES = textOf({
  setting_unreadable: 'the IMS setting cannot be read',
  missing: 'not in the IMS setting',
  countries: 'the countries differ',
  requires: 'the condition differs',
  minAmount: 'the minimum amount differs',
  ignoreDiscounts: 'the way discounts count differs',
  disabled_in_shop: 'in the IMS setting, but disabled in the shop',
  only_in_setting: 'in the IMS setting only: the shop has no method of this id',
})
export const differenceText = (what: string) => what.split(', ').map(DIFFERENCES).join(', ')

/** Cut off, never rounded up: one failure in any number of orders is never 100%. */
export function rateText({ matched, failed }: MatchRate): string {
  const compared = matched + failed
  if (compared === 0) return 'no orders yet'
  return `${Math.floor((matched * 1000) / compared) / 10}% (${matched} of ${compared})`
}

/** The share that was not compared. Rounded up, and never 100% while one was compared: a few are never none. */
export function shareText(skipped: number, total: number, ebay = 0): string {
  if (total === 0) return ebay > 0 ? 'eBay orders only' : 'no orders yet'
  const share = skipped === total ? 100 : Math.min(Math.ceil((skipped * 1000) / total) / 10, 99.9)
  return `${share}% (${skipped} of ${total})`
}

export const surchargeStateText = textOf({ same: 'Same', differs: 'Differs', not_in_shop: 'Not in the shop', no_rate: 'Not known: no exchange rate' })

/** The shop's markup: null or `none` where the shop states none. */
export const markupText = (markup: string | null) => (markup === null || markup === 'none' ? 'none' : markup === 'unreadable' ? 'cannot be read' : markup)

/** The markup a result holds. A result without one was saved before the markup was recorded: that says nothing about the shop. */
export const storedMarkupText = (markup: string | null) => (markup === null ? 'not recorded' : markupText(markup))
