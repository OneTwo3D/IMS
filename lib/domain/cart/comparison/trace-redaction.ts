import type { ShippingOption } from '../providers/types'
import type { ProviderFailureReason } from '../quote/provider-failure'
import type { CouponWhy } from '../quote/steps/coupons'
import type { DutyWhy } from '../quote/steps/duty-fees'
import type { LineRefusal } from '../quote/steps/lines'
import type { CompleteQuote, CouponRejection, IncompleteQuote, Quote, QuoteFee, QuoteLine, ReasonDetail, QuoteTotals, TaxTreatment } from '../quote/types'
import type { RuleRefusal } from '../rules/parse-woo-rules'

/**
 * A quote as a comparison result may keep it: an ALLOWLIST that builds a new object. Nothing is copied by spreading, so a field that is not listed
 * here is dropped: descriptions, labels, delivery texts and whatever a later change adds. A listed value is kept only in the shape expected of it
 * (an id, a code word, an amount, an ISO code; at most 80 characters), else it reads `redacted`. `why`, `reason` and a trace's own `code` are held to
 * the engine's words. Pure.
 */

const REDACTED = 'redacted'
const MAX_LENGTH = 80

type Keep = (value: unknown) => unknown

const shaped = (shape: RegExp): Keep => (value) =>
  value === null ? null : typeof value === 'string' && value.length <= MAX_LENGTH && shape.test(value) ? value : REDACTED

// No shape holds '@' or a line break.
const id = shaped(/^[A-Za-z0-9_.:()&+/#*-]+$/)
const word = shaped(/^[a-z0-9_]+$/)
const ids = shaped(/^\d+(,\d+)*$/) // rule ids of the shop, joined: a trace detail holds no list
const amount = shaped(/^-?\d+(\.\d+)?$/)
const country = shaped(/^[A-Z]{2}$/)
const currency = shaped(/^[A-Z]{3}$/)
const instant = shaped(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/)
const setting = shaped(/^[A-Za-z_]+$/) // the name of a fee or duty setting
const flag: Keep = (value) => (value === null || typeof value === 'boolean' ? value : REDACTED)
const count: Keep = (value) => (value === null || (typeof value === 'number' && Number.isInteger(value)) ? value : REDACTED)

const list = (keep: Keep): Keep => (value) => (Array.isArray(value) ? value.map(keep) : value === null ? null : REDACTED)

const object = (fields: Record<string, Keep>): Keep => (value) => {
  if (value === null || value === undefined) return value
  if (typeof value !== 'object' || Array.isArray(value)) return REDACTED
  const source = value as Record<string, unknown>
  return Object.fromEntries(Object.entries(fields).filter(([key]) => source[key] !== undefined).map(([key, keep]) => [key, keep(source[key])]))
}

const oneOf = (words: Record<string, true>): Keep => (value) => (value === null ? null : typeof value === 'string' && Object.hasOwn(words, value) ? value : REDACTED)

// Records of the source types, so that a new word does not compile until it is listed here.
const RULE_WHY: Record<RuleRefusal, true> = {
  row: true, rule_language: true, max_discount_sum: true, 'type unknown': true, 'type wdr_simple_discount': true, 'type wdr_bulk_discount': true,
  'type wdr_buy_x_get_y_discount': true, 'type wdr_buy_x_get_x_discount': true, 'type wdr_set_discount': true, 'type wdr_cart_discount': true,
  'type wdr_free_shipping': true, filter: true, condition: true, condition_relationship: true, unknown_product: true, adjustment: true,
  extra_adjustment: true, apply_as_cart_rule: true, operator: true, range: true, buy_x_get_y: true, exclusive_products: true, same_cart_label: true,
  date: true, rules_unreadable: true, maps_unreadable: true, product_terms_unknown: true,
}
export const LINE_WHY: Record<LineRefusal, true> = {
  quantity: true, unknown_product: true, variable_parent: true, component: true, not_sellable: true, tax_inclusive_price: true, no_price: true, zero_price: true, no_exchange_rate: true,
}
export const COUPON_WHY: Record<CouponWhy, true> = {
  discount_type: true, item_limit: true, per_user_limit: true, other: true, not_readable: true, 'not gathered': true, 'usage limit reached': true, 'unreadable date': true,
  'email restricted': true,
}
const DUTY_WHY: Record<DutyWhy, true> = {
  shipping_not_chosen: true, part_basket: true, quote_incomplete: true, a_penny_or_less: true, not_eu_27: true, business_customer: true,
  destination_unknown: true, value_unknown: true, destination_deferred: true, no_request: true,
}
// Of steps 2 and 4, which write them in place.
const OTHER_WHY = { customer_roles_unknown: true, 'unreadable date': true, no_rule_named: true, not_gathered: true, unreadable: true, empty: true } as const
const why = oneOf({ ...RULE_WHY, ...LINE_WHY, ...COUPON_WHY, ...DUTY_WHY, ...OTHER_WHY })

export const REJECTIONS: Record<CouponRejection, true> = {
  not_found: true, expired: true, minimum_spend: true, maximum_spend: true, not_applicable: true, already_applied: true, individual_use: true,
}
const FAILURES: Record<ProviderFailureReason, true> = { timeout: true, error: true, unconfigured: true, not_requested: true, other: true }

/** Every code of a trace entry. They have no type; a test reads the sources to hold that none is missing. */
const TRACE_CODES = Object.fromEntries([
  'line_refused', 'converted', 'rules_off_by_coupon', 'rule_unsupported', 'rules_unusable', 'rule_applied', 'sale_price_kept', 'exclusive_rule_passed_over', 'coupon_no_rate', 'coupon_unsupported',
  'credit_email_restricted', 'coupon_spend_not_judged', 'recorded_discounts_missing', 'recorded_discounts', 'coupon_applied',
  'shipping_provider_not_gathered', 'product_terms_unknown', 'provider_failed', 'shipping_provider_unreadable', 'shipping_price_no_rate',
  'shipping_not_needed', 'shipping_not_asked', 'free_shipping_unreadable', 'free_shipping_no_rate', 'free_shipping_minimum_not_judged', 'shipping_weight_missing',
  'threshold_rate_missing', 'export_duty_settings_missing', 'business_id_unverified', 'virtual_lines_not_in_customs_value', 'business_id_not_accepted', 'unit_value_compared',
  'vat_rate_missing', 'special_vat_region', 'vat_region_not_judged', 'balance_not_gathered', 'balance_answer_unreadable', 'balance_missing',
  'balance_rate_missing', 'credit_empty', 'credit_not_needed', 'credit_applied', 'fee_settings_not_gathered', 'fee_setting_unusable', 'fee_rate_missing',
  'pricing_instant_unreadable', 'duty_regime_unpriced', 'duty_not_asked', 'duty_fee_not_charged', 'duty_fee_charged', 'duty_quote_priced_nothing',
  'union_fee_unidentified', 'duty_included_in_shipping', 'duty_settings_not_gathered', 'duty_setting_unusable', 'duty_not_gathered',
  'duty_answer_unreadable', 'flat_fees',
].map((code) => [code, true as const]))

/** Every key the engine writes into a trace `detail`, with the shape of its value. A test reads the sources to hold that none is missing. */
const DETAIL: Record<string, Keep> = {
  index: count, count, units: count,
  amount, converted: amount, vatCredit: amount, rate: amount, surchargePercent: amount,
  provider: word, reason: oneOf({ ...FAILURES, ...REJECTIONS }), code: word, state: word, for: word, kind: word, handling: word, region: word, regime: word,
  why,
  ruleId: id, ruleIds: ids, productId: id, sku: id,
  currency, country, key: setting,
}
export const DETAIL_KEYS: readonly string[] = Object.keys(DETAIL)

/** A key that is not listed is kept without its value, so that a missing entry shows; one that is not even a word is dropped. */
const detail: Keep = (value) => {
  if (value === null || typeof value !== 'object') return {}
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => /^[A-Za-z_]{1,40}$/.test(key))
    .map(([key, entry]) => [key, Object.hasOwn(DETAIL, key) ? DETAIL[key]!(entry) : REDACTED]))
}

// Typed by the fields of each type, so that a new field does not compile until it is kept or left out here.
const LINE: Record<Exclude<keyof QuoteLine, 'description'>, Keep> = {
  productId: id, sku: id, quantity: count, unitPrice: amount, priceSource: word, onSale: flag, regularUnitPrice: amount,
  ruleDiscount: amount, couponDiscount: amount, net: amount, rulePriceChange: amount, taxRateId: id, taxRate: amount, tax: amount,
  hsCodes: list(id), countryOfOrigin: country, weightKg: amount, categoryIds: list(id), categoryIdsWithAncestors: list(id), virtual: flag, voucher: flag,
}
const FEE: Record<Exclude<keyof QuoteFee, 'label'>, Keep> = {
  kind: word, net: amount, taxable: flag, taxRateId: id, taxRate: amount, tax: amount,
  components: object({ duty: amount, tax: amount, handling: amount }),
}
const SHIPPING: Record<Exclude<keyof NonNullable<Quote['shipping']>, 'label'>, Keep> = {
  optionId: id, courierKey: id, net: amount, taxRateId: id, taxRate: amount, tax: amount,
}
const OPTION: Record<Exclude<keyof ShippingOption, 'label' | 'currency'>, Keep> = {
  id, courierKey: id, net: amount, dutiesIncluded: flag, source: word,
}
const TREATMENT: Record<keyof TaxTreatment, Keep> = {
  scheme: word, deliveryTerms: shaped(/^(DDP|DDU)$/), destination: country, vatRemoved: flag, thresholdCurrency: currency, intrinsicValue: amount, convertedValue: amount,
  thresholdRate: amount, thresholdRateAsOf: instant, thresholdRateSource: shaped(/^[A-Za-z0-9_:+.-]+$/), acceptedIdKind: word,
}
const TOTALS: Record<keyof QuoteTotals | 'grandTotal', Keep> = {
  goodsSubtotal: amount, ruleDiscountTotal: amount, couponDiscountTotal: amount, goodsNet: amount, shippingNet: amount, feesNet: amount,
  taxByRate: list(object({ taxRateId: id, rate: amount, tax: amount })), taxTotal: amount, grandTotal: amount,
}
// The option id a caller sent is left out: nothing of it is needed to judge an order.
const REASON_DETAIL: Record<Exclude<DetailKey, 'optionId'>, Keep> = { reason: word, line: count, productId: id, why, code: count, missing: list(word) }
type DetailKey = ReasonDetail extends infer Detail ? (Detail extends ReasonDetail ? keyof Detail : never) : never

const BODY: Record<keyof CompleteQuote | keyof IncompleteQuote, Keep> = {
  status: word, reasons: list(word), details: list(object(REASON_DETAIL)), businessIdUnverified: flag, engineVersion: count, currency, pricedAt: instant, fxRateToBase: amount,
  lines: list(object(LINE)), fees: list(object(FEE)), shipping: object(SHIPPING), shippingOptions: list(object(OPTION)), treatment: object(TREATMENT),
  rejectedCodes: list(object({ index: count, reason: oneOf(REJECTIONS) })),
  trace: list(object({ step: count, code: oneOf(TRACE_CODES), detail })),
  totals: object(TOTALS), credit: object({ applied: list(object({ index: count, amount })), total: amount }), amountDue: amount,
}

export function redactTrace(quote: Quote): unknown {
  return object(BODY)(quote)
}
