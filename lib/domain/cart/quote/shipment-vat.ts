import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { pickDestinationRate } from './destination'
import { requireDecimal } from './money'
import type { QuoteFacts, QuoteInput, QuoteState } from './types'

/**
 * The VAT of the goods and the shipping, and the destination's standard rate: the one statement of it, for the duty step (the VAT already charged,
 * which is credited against import VAT) and the VAT step. Pure. Read it after the tax treatment step.
 *
 * - Where VAT is removed or the goods are exported, every rate and amount is zero.
 * - A line takes the destination's rate for its product's tax category (`pickDestinationRate`).
 * - Shipping takes the standard rate when any line is STANDARD (or there is no line), else the highest line rate.
 * - A rate that is not configured is null, never zero.
 *
 * `tax` is not rounded. What WooCommerce credits (`get_cart_contents_tax()`, `get_shipping_tax()`; class-wc-cart-totals.php calculate_item_totals,
 * get_merged_taxes and get_shipping_from_cart) is a sum of each line's tax passed through `round_line_tax`, and of each shipping tax passed through
 * `round_item_subtotal`: both leave it unrounded when the shop rounds at subtotal (its setting) and round it to the penny when it does not. The two
 * functions themselves are in a trait that was not in the copy of the source read; only their callers were. A caller applies `facts.vatRounding`.
 */

export type VatRate = { taxRateId: string | null; taxRate: string } // taxRate is a fraction, e.g. '0.2'
export type VatPart = VatRate & { tax: Decimal }
export type ShipmentVat = {
  standard: VatRate | null
  lines: (VatPart | null)[] // in the order of state.lines
  shipping: VatPart | null // on state.shipping's price; on nothing while no option is chosen
}

const NO_VAT: VatRate = { taxRateId: null, taxRate: '0' }

const on = (rate: VatRate | null, net: Decimal): VatPart | null => rate && { ...rate, tax: net.mul(toDecimal(rate.taxRate)) }

export function shipmentVat(state: QuoteState, input: QuoteInput, facts: QuoteFacts): ShipmentVat {
  const shippingNet = state.shipping ? requireDecimal(state.shipping.net) : toDecimal(0)
  if (state.treatment?.vatRemoved || state.treatment?.scheme === 'export') {
    return { standard: NO_VAT, lines: state.lines.map((line) => on(NO_VAT, requireDecimal(line.net))), shipping: on(NO_VAT, shippingNet) }
  }

  const products = new Map((facts.products ?? []).map((p) => [p.productId, p]))
  const categories = state.lines.map((line) => products.get(line.productId)?.taxCategory ?? 'STANDARD')
  const rateOf = (productCategory: (typeof categories)[number]): VatRate | null => {
    const picked = pickDestinationRate({ productCategory, country: input.shipTo?.country ?? '', rates: facts.taxRates ?? [] })
    return picked.matched === 'fallback' ? null : { taxRateId: picked.taxRateId, taxRate: String(picked.taxRateValue) }
  }
  const standard = rateOf('STANDARD')
  const rates = categories.map(rateOf)

  let shippingRate = standard
  if (categories.length > 0 && !categories.includes('STANDARD')) {
    // Not known while any line's rate is not: the missing one could be the highest.
    shippingRate = rates.every((rate) => rate !== null)
      ? rates.reduce((highest, rate) => (toDecimal(rate!.taxRate).gt(toDecimal(highest!.taxRate)) ? rate : highest))
      : null
  }
  return { standard, lines: state.lines.map((line, i) => on(rates[i]!, requireDecimal(line.net))), shipping: on(shippingRate, shippingNet) }
}
