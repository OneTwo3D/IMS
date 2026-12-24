import { destinationCountry } from './destination'
import { applyCoupons, resolveCoupons } from './steps/coupons'
import { applyDiscountRules } from './steps/discount-rules'
import { applyDutyAndFees } from './steps/duty-fees'
import { applyLines } from './steps/lines'
import { applyShipping } from './steps/shipping'
import { applyTaxTreatment } from './steps/tax-treatment'
import { ENGINE_VERSION, type CompleteQuote, type IncompleteReason, type Quote, type QuoteFacts, type QuoteInput, type QuoteState, type QuoteStep } from './types'

/** The calculation of a quote: pure, the same input and facts give the same quote. */

// The order reasons are listed in. A Record, so a new reason does not compile until it has a place.
const REASON_ORDER: Record<IncompleteReason, number> = {
  no_lines: 0, no_address: 1, product_unavailable: 2, no_exchange_rate: 3, unsupported_rule: 4, unsupported_coupon: 5,
  shipping_unavailable: 6, shipping_not_chosen: 7, tax_rate_missing: 8, duty_unavailable: 9, balance_unavailable: 10,
}

const notYetWritten: QuoteStep = (state) => state

/** In the order they run; the number is the step of the trace. */
const STEPS: QuoteStep[] = [
  applyLines, // 1 lines and prices
  resolveCoupons, // before step 2, because an accepted ordinary coupon switches the discount rules off
  applyDiscountRules, // 2 discount rules
  applyCoupons, // 3 coupons
  applyShipping, // 4 shipping
  applyTaxTreatment, // 5 tax treatment
  applyDutyAndFees, // 6 duty and fees
  notYetWritten, // 7 VAT
  notYetWritten, // 8 total
  notYetWritten, // 9 credit and gift cards, as payment
]

export function emptyState(): QuoteState {
  return {
    fxRateToBase: null, lines: [], fees: [], shipping: null, shippingOptions: [], treatment: null, rejectedCodes: [], trace: [],
    reasons: [], acceptedCoupons: [], ordinaryCouponAccepted: false, freeShippingByCoupon: false,
    totals: {}, credit: { applied: [], total: '0.00' }, amountDue: null,
  }
}

/** Decides complete or incomplete. Complete needs no reason, a grand total and an amount due. */
export function finishQuote(input: QuoteInput, state: QuoteState): Quote {
  const reasons = [...new Set(state.reasons)]
  reasons.sort((a, b) => REASON_ORDER[a] - REASON_ORDER[b])

  const body = {
    engineVersion: ENGINE_VERSION, currency: input.currency, pricedAt: input.pricedAt, fxRateToBase: state.fxRateToBase,
    lines: state.lines, fees: state.fees, shipping: state.shipping, shippingOptions: state.shippingOptions,
    treatment: state.treatment, rejectedCodes: state.rejectedCodes, trace: state.trace,
  }
  if (reasons.length === 0 && state.totals.grandTotal !== undefined && state.amountDue !== null) {
    return { ...body, status: 'complete', totals: state.totals as CompleteQuote['totals'], credit: state.credit, amountDue: state.amountDue }
  }
  const totals = { ...state.totals }
  delete totals.grandTotal
  return { ...body, status: 'incomplete', reasons, totals }
}

export function computeQuote(input: QuoteInput, facts: QuoteFacts): Quote {
  const reasons: IncompleteReason[] = []
  if (input.lines.length === 0) reasons.push('no_lines')
  if (!input.shipTo || destinationCountry(input.shipTo.country) === null) reasons.push('no_address') // here too: with every line refused no step reads the country
  const state = STEPS.reduce((current, step) => step(current, input, facts), { ...emptyState(), reasons })
  return finishQuote(input, state)
}
