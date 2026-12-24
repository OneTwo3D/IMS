import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { requireDecimal, sumMoney, toMoney } from '../money'
import { countedTax } from '../shipment-vat'
import type { QuoteFacts, QuoteState, QuoteStep, QuoteTotals } from '../types'

/**
 * Step 8: the totals (the model is in the header of vat.ts).
 *
 * A total that is not wholly known is left out, never shown as if whole:
 * - goods subtotal, rule, coupon, goods net: a line was left out. All but the subtotal also where a rule or coupon could not be judged.
 * - shipping: no option is chosen.
 * - fees: as the goods net, or the duty step could not work out every fee.
 * - tax: as the fees, or shipping is not chosen, or a rate is missing. Where VAT is removed or the goods are exported it is zero whatever else is,
 *   except an export decided by the value of the goods (Norway) while the goods are not wholly known.
 * The grand total is given only to a quote with no reason and all of these. A total below zero cannot come from the earlier steps and is thrown.
 *
 * `taxByRate` groups by rate id and rate, in the order the rates first apply (lines, shipping, taxable fees), and keeps a 0% rate. Each entry is
 * rounded by itself, so with several rates their sum can differ from `taxTotal` by a penny. WooCommerce's `get_tax_totals` differs: it groups by rate
 * code, rounds the shipping tax of a rate apart from the rest, and hides amounts of zero. Its total tax (calculate_totals) likewise rounds the fee
 * and shipping tax apart from the items', so the shop can show a VAT a penny from `taxTotal`; the grand totals are computed alike.
 */

type Part = { taxRateId: string; rate: string; tax: Decimal }

/** The unrounded tax (or per part rounded, as the rule says) of everything that has a rate, or null where something that needs one has none. */
function taxParts(state: QuoteState, facts: QuoteFacts): Part[] | null {
  const taxed = [...state.lines, ...(state.shipping ? [state.shipping] : []), ...state.fees.filter((fee) => fee.taxable)]
  const parts: Part[] = []
  for (const { net, taxRateId, taxRate } of taxed) {
    if (taxRateId === null) return null
    parts.push({ taxRateId, rate: taxRate, tax: countedTax(requireDecimal(net).mul(requireDecimal(taxRate)), facts) })
  }
  return parts
}

const add = (values: Decimal[]) => values.reduce((total, value) => total.add(value), toDecimal(0))

function byRate(parts: Part[]): QuoteTotals['taxByRate'] {
  const groups = new Map<string, Part>()
  for (const part of parts) {
    const key = JSON.stringify([part.taxRateId, part.rate])
    const group = groups.get(key)
    groups.set(key, group ? { ...group, tax: group.tax.add(part.tax) } : part)
  }
  return [...groups.values()].map(({ taxRateId, rate, tax }) => ({ taxRateId, rate, tax: toMoney(tax) }))
}

export const applyTotals: QuoteStep = (state, input, facts) => {
  const wholeLines = state.lines.length > 0 && new Set(input.lines.map((line) => line.productId)).size === state.lines.length
  const wholeGoods = wholeLines && !state.reasons.includes('unsupported_rule') && !state.reasons.includes('unsupported_coupon')
  const feesKnown = wholeGoods && state.feesComplete
  const { goodsSubtotal, ruleDiscountTotal, couponDiscountTotal, goodsNet, shippingNet } = state.totals

  // An export reached by a value threshold (Norway) is known only with the goods: with less of them it could be a scheme that charges VAT.
  const { treatment } = state
  const noVat = treatment !== null && (treatment.vatRemoved || (treatment.scheme === 'export' && (treatment.thresholdCurrency === null || wholeGoods)))
  const parts = noVat ? [] : feesKnown && state.treatment && state.shipping ? taxParts(state, facts) : null
  const tax = parts && add(parts.map((part) => part.tax))

  const totals: QuoteState['totals'] = {
    ...(wholeLines && { goodsSubtotal }),
    ...(wholeGoods && { ruleDiscountTotal, couponDiscountTotal, goodsNet }),
    ...(shippingNet !== undefined && { shippingNet }),
    ...(feesKnown && { feesNet: sumMoney(state.fees.map((fee) => fee.net)) }),
    ...(parts && tax && { taxByRate: byRate(parts), taxTotal: toMoney(tax) }),
  }

  if (state.reasons.length === 0 && wholeGoods && goodsNet !== undefined && shippingNet !== undefined && feesKnown && tax) {
    const nets = [...state.lines.map((line) => line.net), shippingNet, ...state.fees.map((fee) => fee.net)]
    const sum = add(nets.map(requireDecimal)).add(tax)
    if (sum.lt(0)) throw new Error('Quote total below zero')
    totals.grandTotal = toMoney(sum)
  }
  return { ...state, totals }
}
