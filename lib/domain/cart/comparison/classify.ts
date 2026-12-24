import { toDecimal } from '@/lib/domain/math/decimal'
import type { IncompleteReason, Quote, TaxTreatment } from '../quote/types'
import { allEqual, comparePartsOf, type PartDiff } from './compare'
import { BASE_CURRENCY, type ReplayMode, type SkipReason, type WooParts } from './from-wc-order'

/**
 * The verdict on the engine's quote of a past order: a match, a pass because an input changed since the order (and a replay proves it), a failure
 * with its cause, or a skip. Pure. See docs/cart-engine.md.
 */

export { COMPARED_PARTS, type PartDiff } from './compare'

export type ComparisonCause = 'rounding' | 'price_changed' | 'rule_or_coupon_changed' | 'fixed_currency_price' | 'shipping_rate' | 'duty_quote' | 'tax_treatment' | 'manual_edit' | 'unsupported' | 'unexplained'
export const PASSING_CAUSES: readonly ComparisonCause[] = ['price_changed', 'rule_or_coupon_changed', 'fixed_currency_price', 'manual_edit']
export const FAILING_CAUSES: readonly ComparisonCause[] = ['rounding', 'shipping_rate', 'duty_quote', 'tax_treatment', 'unsupported', 'unexplained']
export type ComparisonStatus = 'MATCH' | 'PASS_INPUT_CHANGED' | 'FAIL' | 'SKIPPED'
export type ComparisonSkip = SkipReason | 'other_channel' | 'stored_total_rewritten'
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
  woo: WooParts
  live: Quote | null // null only with a skip: a skipped order is not quoted
  replays: Partial<Record<ReplayMode, Quote>>
  evidence: ChangeEvidence
  wooTreatment: TaxTreatment['scheme'] | null
  skip: ComparisonSkip | null
  currency: string // of the order
}

// A Record, so that a new reason breaks the type check.
const REASON_CAUSES: Record<IncompleteReason, ComparisonCause> = {
  unsupported_rule: 'unsupported', unsupported_coupon: 'unsupported', balance_unavailable: 'unsupported', no_address: 'unsupported', no_lines: 'unsupported',
  product_unavailable: 'unsupported', no_exchange_rate: 'unsupported', tax_rate_missing: 'tax_treatment', shipping_unavailable: 'shipping_rate',
  shipping_not_chosen: 'shipping_rate', duty_unavailable: 'duty_quote',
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

/** Whether both quotes price every product alike, before rules and coupons. */
function sameUnitPrices(live: Quote, replay: Quote): boolean {
  const prices = new Map(live.lines.map((line) => [line.productId, line.unitPrice]))
  return live.lines.length === replay.lines.length &&
    replay.lines.every((line) => prices.has(line.productId) && toDecimal(prices.get(line.productId)!).eq(line.unitPrice))
}

/**
 * First match wins: skipped; incomplete live quote; all parts equal; a replay that matches and has its own evidence; else the cause of what differs,
 * in the replay judged last where there is evidence and that replay, else in the live quote. `parts` is always the live quote against the order.
 *
 * Rule or coupon evidence alone does not pass an order whose unit prices differ: the replay it names takes the order's prices too, and an edited
 * rule is no evidence about a price.
 */
export function classify({ woo, live, replays, evidence, wooTreatment, skip, currency }: ClassifyArgs): Verdict {
  if (skip === null && live === null) throw new TypeError('No quote without a skip')
  const parts = comparePartsOf(woo, live)
  const verdict = (status: ComparisonStatus, cause: ComparisonCause | null = null): Verdict => ({ status, cause, parts, skipReason: null })
  if (skip !== null || live === null) return { ...verdict('SKIPPED'), skipReason: skip }
  if (live.status === 'incomplete') return verdict('FAIL', causeOf(live, woo, wooTreatment))
  if (allEqual(parts)) return verdict('MATCH')

  const fixed = evidence.fixedCurrencyPrice && currency !== BASE_CURRENCY
  const priceEvidence = fixed || evidence.manualEdit || evidence.priceChangedSince
  const attempts: { mode: ReplayMode; cause: ComparisonCause }[] = []
  if (priceEvidence) attempts.push({ mode: 'recorded_prices', cause: fixed ? 'fixed_currency_price' : evidence.manualEdit ? 'manual_edit' : 'price_changed' })
  if (evidence.ruleOrCouponChangedSince) attempts.push({ mode: 'recorded_prices_and_discounts', cause: 'rule_or_coupon_changed' })

  for (const { mode, cause } of attempts) {
    const replay = replays[mode]
    if (replay && allEqual(comparePartsOf(woo, replay)) && (priceEvidence || sameUnitPrices(live, replay))) return verdict('PASS_INPUT_CHANGED', cause)
  }

  const last = attempts.at(-1)
  const judged = last ? replays[last.mode] : undefined
  // A replay that matches and was not let pass says nothing about what differs.
  const basis = judged && !allEqual(comparePartsOf(woo, judged)) ? judged : live
  return verdict('FAIL', causeOf(basis, woo, wooTreatment))
}
