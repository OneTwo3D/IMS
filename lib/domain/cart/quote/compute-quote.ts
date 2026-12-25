import { destinationCountry } from './destination'
import { applyCoupons, resolveCoupons } from './steps/coupons'
import { applyCredit } from './steps/credit'
import { applyDiscountRules } from './steps/discount-rules'
import { applyDutyAndFees } from './steps/duty-fees'
import { applyLines } from './steps/lines'
import { applyShipping } from './steps/shipping'
import { applyTaxTreatment } from './steps/tax-treatment'
import { applyTotals } from './steps/totals'
import { applyVat } from './steps/vat'
import { ENGINE_VERSION, type CompleteQuote, type IncompleteReason, type Quote, type QuoteFacts, type QuoteInput, type QuoteState, type QuoteStep, type ReasonDetail } from './types'

/** The calculation of a quote: pure, the same input and facts give the same quote. */

// The order reasons are listed in. A Record, so a new reason does not compile until it has a place.
export const REASON_ORDER: Record<IncompleteReason, number> = {
  no_lines: 0, no_address: 1, product_unavailable: 2, no_exchange_rate: 3, unsupported_rule: 4, unsupported_coupon: 5,
  shipping_unavailable: 6, shipping_not_chosen: 7, shipping_option_unknown: 8,
  tax_rate_missing: 9, duty_unavailable: 10, balance_unavailable: 11,
}

/** In the order they run; the number is the step of the trace. */
const STEPS: QuoteStep[] = [
  applyLines, // 1 lines and prices
  resolveCoupons, // before step 2, because an accepted ordinary coupon switches the discount rules off
  applyDiscountRules, // 2 discount rules
  applyCoupons, // 3 coupons
  applyShipping, // 4 shipping
  applyTaxTreatment, // 5 tax treatment
  applyDutyAndFees, // 6 duty and fees
  applyVat, // 7 VAT
  applyTotals, // 8 totals
  applyCredit, // 9 credit and gift cards, as payment
]

export function emptyState(): QuoteState {
  return {
    fxRateToBase: null, lines: [], fees: [], shipping: null, shippingOptions: [], treatment: null, rejectedCodes: [], businessIdUnverified: false,
    trace: [], reasons: [], details: [], acceptedCoupons: [], ordinaryCouponAccepted: false, freeShippingByCoupon: false, spendNotJudged: false, feesComplete: false,
    totals: {}, shippingNotNeeded: false, shippingNotAsked: false, credit: { applied: [], total: '0.00' }, amountDue: null,
  }
}

// Every total of a complete quote. A Record, so a new total does not compile until it is listed.
const TOTALS: Record<keyof CompleteQuote['totals'], true> = {
  goodsSubtotal: true, ruleDiscountTotal: true, couponDiscountTotal: true, goodsNet: true, shippingNet: true, feesNet: true, taxByRate: true, taxTotal: true,
  grandTotal: true,
}

/** What a complete quote would lack. Names of parts only, so that an error holds no customer data. */
function missingParts(state: QuoteState): string[] {
  const parts: [string, unknown][] = [
    ...Object.keys(TOTALS).map((key): [string, unknown] => [key, state.totals[key as keyof CompleteQuote['totals']]]),
    ['amountDue', state.amountDue], ['treatment', state.treatment], ['shipping', state.shippingNotNeeded ? true : state.shipping], // none where nothing is shipped
  ]
  return parts.filter(([, value]) => value === undefined || value === null).map(([name]) => name)
}

/** Decides complete or incomplete. No reason means every total, an amount due, a treatment and shipping: anything less is a fault of a step. */
export function finishQuote(input: QuoteInput, state: QuoteState): Quote {
  const reasons = [...new Set(state.reasons)]
  reasons.sort((a, b) => REASON_ORDER[a] - REASON_ORDER[b])

  const body = {
    engineVersion: ENGINE_VERSION, currency: input.currency, pricedAt: input.pricedAt, fxRateToBase: state.fxRateToBase,
    lines: state.lines, fees: state.fees, shipping: state.shipping, shippingOptions: state.shippingOptions,
    treatment: state.treatment, rejectedCodes: state.rejectedCodes, businessIdUnverified: state.businessIdUnverified, trace: state.trace,
  }
  if (reasons.length === 0) {
    const missing = missingParts(state)
    if (missing.length > 0) throw new Error(`Quote with no reason but without: ${missing.join(', ')}`)
    return { ...body, status: 'complete', totals: state.totals as CompleteQuote['totals'], credit: state.credit, amountDue: state.amountDue! }
  }
  const totals = { ...state.totals }
  delete totals.grandTotal
  // A basket without a usable country lacks that part, wherever the reason was given.
  const all: ReasonDetail[] = reasons.includes('no_address') ? [{ reason: 'no_address', missing: ['country'] }, ...state.details] : state.details
  const details = all.filter((detail) => reasons.includes(detail.reason)).sort((a, b) => REASON_ORDER[a.reason] - REASON_ORDER[b.reason])
  return { ...body, status: 'incomplete', reasons, details, totals }
}

/** The steps in their order, up to and including `through`: the gathering of the facts runs them this far to make a provider's request. */
export function runSteps(input: QuoteInput, facts: QuoteFacts, through: QuoteStep = applyCredit): QuoteState {
  const reasons: IncompleteReason[] = []
  if (input.lines.length === 0) reasons.push('no_lines')
  if (!input.shipTo || destinationCountry(input.shipTo.country) === null) reasons.push('no_address') // here too: with every line refused no step reads the country
  return STEPS.slice(0, STEPS.indexOf(through) + 1).reduce((current, step) => step(current, input, facts), { ...emptyState(), reasons })
}

export function computeQuote(input: QuoteInput, facts: QuoteFacts): Quote {
  return finishQuote(input, runSteps(input, facts))
}
