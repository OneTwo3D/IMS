import { exportNotSettled, shipmentVat, countedTax, type VatRate } from '../shipment-vat'
import { requireDecimal } from '../money'
import type { QuoteState, QuoteStep, QuoteTraceEntry } from '../types'

/**
 * Step 7: VAT on lines, shipping and fees.
 *
 * ROUNDING. The shop's checkout rounds VAT once per order (its setting "round tax at subtotal" is on; checked against paid amounts). Some stored orders
 * were re-rounded per line after payment, so a stored total can differ from the paid one by a few pence. The engine rounds once per order
 * (`vatRounding 'at_subtotal'`); 'per_line' exists for comparing with such orders.
 *
 * THE MODEL, as in WooCommerce 11.3.2 (includes/class-wc-cart-totals.php: calculate_item_totals, get_fees_from_cart, get_shipping_from_cart,
 * get_merged_taxes, calculate_totals). Line amounts, line tax, fee tax and shipping tax are kept unrounded; the grand total is their sum, rounded
 * once: grandTotal = toMoney(sum of line nets + shipping net + sum of fee nets + sum of unrounded tax). With 'per_line' each line's, fee's and
 * shipping's tax is rounded half up to 2 decimals before it is summed. `goodsNet`, `taxByRate` and `taxTotal` are rounded for display. Where a price
 * has fractions of a penny, the displayed parts can add up to a penny more or less than `grandTotal`: `grandTotal` is the amount that counts, and no
 * consumer adds the parts up again. (`round_line_tax` itself is in a trait that was not in the copy of the source read; only its callers were.)
 *
 * The rates of lines and shipping come from shipment-vat.ts, which the duty step reads too; a fee has its rate from the duty step. The `tax` set here
 * is the tax that counts, as text of 4 decimals; the totals step works from the unrounded amounts, never from these texts.
 *
 * Without a tax treatment nothing is done: the quote has its reason from step 5.
 */

export const applyVat: QuoteStep = (state, input, facts) => {
  if (!input.shipTo || !state.treatment || state.lines.length === 0) return state
  const vat = shipmentVat(state, input, facts)
  const missing: QuoteTraceEntry[] = []
  const miss = (detail: QuoteTraceEntry['detail']) => missing.push({ step: 7, code: 'vat_rate_missing', detail })
  const taxed = (net: string, rate: VatRate) => ({
    taxRateId: rate.taxRateId, taxRate: rate.taxRate, tax: countedTax(requireDecimal(net).mul(requireDecimal(rate.taxRate)), facts).toFixed(4),
  })

  const NOT_KNOWN = { taxRateId: null, taxRate: null, tax: null }
  const unsettled = exportNotSettled(state, input)

  const lines = state.lines.map((line, i) => {
    if (unsettled) return { ...line, ...NOT_KNOWN }
    const part = vat.lines[i]
    if (part) return { ...line, ...taxed(line.net, part) }
    miss({ for: 'line', productId: line.productId })
    return { ...line, ...NOT_KNOWN }
  })
  let shipping: QuoteState['shipping'] = state.shipping
  if (shipping) {
    if (unsettled) shipping = { ...shipping, ...NOT_KNOWN }
    else if (vat.shipping) shipping = { ...shipping, ...taxed(shipping.net, vat.shipping) }
    else {
      shipping = { ...shipping, ...NOT_KNOWN }
      miss({ for: 'shipping' })
    }
  }
  const fees = state.fees.map((fee) => {
    if (!fee.taxable) return { ...fee, tax: '0.0000' }
    // The duty step gives a taxable fee no rate id when the destination has no standard rate.
    if (fee.taxRateId !== null && fee.taxRate !== null) return { ...fee, ...taxed(fee.net, { taxRateId: fee.taxRateId, taxRate: fee.taxRate }) }
    miss({ for: 'fee', kind: fee.kind })
    return { ...fee, ...NOT_KNOWN }
  })

  const region: QuoteTraceEntry[] = vat.problems.map((code) => ({ step: 7 as const, code, detail: {} }))
  if (vat.specialRegion) {
    const { country, region: name } = vat.specialRegion
    region.push(name ? { step: 7, code: 'special_vat_region', detail: { country, region: name } } : { step: 7, code: 'vat_region_not_judged', detail: { country } })
  }
  const reasons: QuoteState['reasons'] = missing.length > 0 && !state.reasons.includes('tax_rate_missing') ? [...state.reasons, 'tax_rate_missing'] : state.reasons
  // A Spanish or Portuguese address that does not show its region: a postcode settles it, and so does a listed state.
  const details: QuoteState['details'] = vat.specialRegion && vat.specialRegion.region === null && reasons.includes('tax_rate_missing')
    ? [...state.details, { reason: 'tax_rate_missing', missing: input.shipTo.state?.trim() ? ['postcode'] : ['state', 'postcode'] }]
    : state.details
  return { ...state, lines, shipping, fees, reasons, details, trace: [...state.trace, ...region, ...missing] }
}
