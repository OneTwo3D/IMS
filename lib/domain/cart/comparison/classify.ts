import { toDecimal } from '@/lib/domain/math/decimal'
import type { IncompleteReason, Quote, TaxTreatment } from '../quote/types'
import { comparePartsOf, quoteMatches, type PartDiff } from './compare'
import { BASE_CURRENCY, type ReplayMode, type SkipReason, type WooParts } from './from-wc-order'

/**
 * The verdict on the engine's quote of a past order: a match, a pass because an input changed since the order (and a replay proves it), a failure
 * with its cause, or a skip. Pure. See docs/cart-engine.md.
 */

export { COMPARED_PARTS, type PartDiff } from './compare'

export type ComparisonCause = 'rounding' | 'price_changed' | 'rule_or_coupon_changed' | 'fixed_currency_price' | 'shipping_rate' | 'duty_quote' | 'tax_treatment' | 'manual_edit' | 'sale_price_kept' | 'unsupported' | 'unexplained'
export const PASSING_CAUSES: readonly ComparisonCause[] = ['price_changed', 'rule_or_coupon_changed', 'fixed_currency_price', 'manual_edit', 'sale_price_kept']
export const FAILING_CAUSES: readonly ComparisonCause[] = ['rounding', 'shipping_rate', 'duty_quote', 'tax_treatment', 'unsupported', 'unexplained']
export type ComparisonStatus = 'MATCH' | 'PASS_INPUT_CHANGED' | 'FAIL' | 'SKIPPED'
// 'unmarked_free_product': the engine refuses the order only because a product with a price of 0 is not marked as sold free of charge.
export type ComparisonSkip = SkipReason | 'other_channel' | 'stored_total_rewritten' | 'unmarked_free_product'
/**
 * What the caller knows to have changed since the order. A product's modified date in WooCommerce is deliberately not evidence of a price change:
 * nearly every product of the shop is modified within a month (2,146 of 2,526 published ones in the 30 days to 2026-12-23), so it would excuse real
 * pricing errors. `priceChangedSince` rests on observed prices.
 */
export type ChangeEvidence = {
  priceChangedSince: boolean
  ruleOrCouponChangedSince: boolean
  manualEdit: boolean
  fixedCurrencyPrice: boolean // a product of the order still has a fixed price in the order's currency in WooCommerce
}
export type Verdict = { status: ComparisonStatus; cause: ComparisonCause | null; parts: PartDiff[]; skipReason: string | null }
export type ClassifyArgs = {
  woo: WooParts | null // null only with a skip: an order whose amounts cannot be read is skipped, and has no parts
  live: Quote | null // null only with a skip: a skipped order is not quoted
  // Quotes of the same order with the order's own prices (and, in the second mode, its discounts). In a LIVE run their shipping and duty MUST come
  // from the live providers: a replay that holds the order's own shipping or duty would let a live shipping or duty difference pass on price or rule
  // evidence.
  // `sale_as_shop` is no replay of the order's prices: the quote that would be judged, with sale items treated as the shop treats them.
  replays: Partial<Record<ReplayMode | 'sale_as_shop', Quote>>
  evidence: ChangeEvidence
  wooTreatment: TaxTreatment['scheme'] | null
  skip: ComparisonSkip | null
  currency: string // of the order
}

// A Record, so that a new reason breaks the type check.
const REASON_CAUSES: Record<IncompleteReason, ComparisonCause> = {
  unsupported_rule: 'unsupported', unsupported_coupon: 'unsupported', balance_unavailable: 'unsupported', no_address: 'unsupported', no_lines: 'unsupported',
  product_unavailable: 'unsupported', no_exchange_rate: 'unsupported', tax_rate_missing: 'tax_treatment', shipping_unavailable: 'shipping_rate',
  shipping_not_chosen: 'shipping_rate', shipping_option_unknown: 'shipping_rate', duty_unavailable: 'duty_quote',
}
/** Of several reasons of one quote, the cause that is named. */
const CAUSE_ORDER: readonly ComparisonCause[] = ['unsupported', 'tax_treatment', 'shipping_rate', 'duty_quote']
const ROUNDING_PARTS: readonly PartDiff['part'][] = ['vat', 'discounts', 'total']
const ROUNDING_LIMIT = toDecimal('0.02')

/** Why a quote that does not match the order does not. */
function causeOf(quote: Quote, woo: WooParts, wooTreatment: ClassifyArgs['wooTreatment']): ComparisonCause {
  if (quote.status === 'incomplete') {
    const causes = quote.reasons.map((reason) => REASON_CAUSES[reason])
    return CAUSE_ORDER.find((cause) => causes.includes(cause)) ?? 'unexplained'
  }
  if (wooTreatment !== null && quote.treatment && quote.treatment.scheme !== wooTreatment) return 'tax_treatment'
  const differing = comparePartsOf(woo, quote).filter((part) => !toDecimal(part.diff!).isZero())
  // VAT and the total follow the other parts.
  const core = differing.map((part) => part.part).filter((part) => part !== 'vat' && part !== 'total')
  if (core.length === 1 && core[0] === 'shipping') return 'shipping_rate'
  if (core.length > 0 && core.every((part) => part === 'duty' || part === 'fees')) return 'duty_quote'
  if (differing.every((part) => ROUNDING_PARTS.includes(part.part) && toDecimal(part.diff!).abs().lte(ROUNDING_LIMIT))) return 'rounding'
  return 'unexplained'
}

/** Whether both quotes hold the same lines, before rules and coupons: product, quantity, price, and the regular price where both hold one. */
function sameUnitPrices(live: Quote, replay: Quote): boolean {
  const regular = live.lines.every((line) => line.regularUnitPrice !== undefined) && replay.lines.every((line) => line.regularUnitPrice !== undefined)
  const keys = (quote: Quote) => quote.lines.map((line) => JSON.stringify([
    line.productId, line.quantity, toDecimal(line.unitPrice).toFixed(), regular ? toDecimal(line.regularUnitPrice).toFixed() : null,
  ])).sort()
  return JSON.stringify(keys(live)) === JSON.stringify(keys(replay))
}

/**
 * A quote MATCHES where all parts are equal and its tax scheme is the order's (`quoteMatches`).
 *
 * First match wins: skipped; incomplete live quote; the live quote matches; the shop's way with a sale item matches; a replay that matches and has its own
 * evidence; else the cause of what differs, in the last replay the evidence names that there is, else in the complete quote of the shop's way with a
 * sale item, else in the live quote. `parts` is always the live quote against the order (none of an order without readable amounts).
 *
 * Rule or coupon evidence alone does not pass an order whose unit prices differ: the replay it names takes the order's prices too, and an edited
 * rule is no evidence about a price.
 */
export function classify({ woo, live, replays, evidence, wooTreatment, skip, currency }: ClassifyArgs): Verdict {
  if (skip === null && (live === null || woo === null)) throw new TypeError('No quote or no amounts without a skip')
  const parts = comparePartsOf(woo, live)
  const verdict = (status: ComparisonStatus, cause: ComparisonCause | null = null): Verdict => ({ status, cause, parts, skipReason: null })
  if (skip !== null || live === null || woo === null) return { ...verdict('SKIPPED'), skipReason: skip }
  if (live.status === 'incomplete') return verdict('FAIL', causeOf(live, woo, wooTreatment))
  const matches = (quote: Quote) => quoteMatches(woo, quote, wooTreatment)
  if (matches(live)) return verdict('MATCH')
  if (replays.sale_as_shop && matches(replays.sale_as_shop)) return verdict('PASS_INPUT_CHANGED', 'sale_price_kept')

  const fixed = evidence.fixedCurrencyPrice && currency !== BASE_CURRENCY
  const priceEvidence = fixed || evidence.manualEdit || evidence.priceChangedSince
  const attempts: { mode: ReplayMode; cause: ComparisonCause }[] = []
  if (priceEvidence) attempts.push({ mode: 'recorded_prices', cause: fixed ? 'fixed_currency_price' : evidence.manualEdit ? 'manual_edit' : 'price_changed' })
  if (evidence.ruleOrCouponChangedSince) attempts.push({ mode: 'recorded_prices_and_discounts', cause: 'rule_or_coupon_changed' })

  for (const { mode, cause } of attempts) {
    const replay = replays[mode]
    if (replay && matches(replay) && (priceEvidence || sameUnitPrices(live, replay))) return verdict('PASS_INPUT_CHANGED', cause)
  }

  const judged = attempts.flatMap(({ mode }) => replays[mode] ?? []).at(-1)
  // A replay that matches and was not let pass says nothing about what differs.
  const fallback = replays.sale_as_shop?.status === 'complete' ? replays.sale_as_shop : live
  const basis = judged && !matches(judged) ? judged : fallback
  return verdict('FAIL', causeOf(basis, woo, wooTreatment))
}
