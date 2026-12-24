import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { Prisma } from '@/app/generated/prisma/client'
import { destinationCountry, pickDestinationRate } from './destination'
import { requireDecimal } from './money'
import type { QuoteAddress, QuoteFacts, QuoteInput, QuoteState } from './types'

/**
 * The VAT of the goods and the shipping, and the destination's standard rate: the one statement of it, for the duty step (the VAT already charged,
 * which is credited against import VAT) and the VAT step. Pure. Read it after the tax treatment step.
 *
 * - Where VAT is removed or the goods are exported, every rate and amount is zero.
 * - A line takes the destination's rate for its product's tax category (`pickDestinationRate`).
 * - Shipping takes the standard rate when any line is STANDARD (or there is no line), else the highest line rate.
 * - A rate that is not configured is null, never zero.
 * - The Canary Islands, Ceuta, Melilla, Madeira and the Azores have rates other than their mainland's, and IMS tax rates have no region: every rate
 *   there is null and `specialRegion` says which it is.
 *
 * `tax` is not rounded. What WooCommerce credits (`get_cart_contents_tax()`, `get_shipping_tax()`; class-wc-cart-totals.php calculate_item_totals,
 * get_merged_taxes and get_shipping_from_cart) is a sum of each line's tax passed through `round_line_tax`, and of each shipping tax passed through
 * `round_item_subtotal`: both leave it unrounded when the shop rounds at subtotal (its setting) and round it to the penny when it does not. The two
 * functions themselves are in a trait that was not in the copy of the source read; only their callers were. A caller applies `facts.vatRounding`
 * with `countedTax`.
 */

export type VatRate = { taxRateId: string | null; taxRate: string } // taxRate is a fraction, e.g. '0.2'
export type VatPart = VatRate & { tax: Decimal }
export type ShipmentVat = {
  standard: VatRate | null
  lines: (VatPart | null)[] // in the order of state.lines
  shipping: VatPart | null // on state.shipping's price; on nothing while no option is chosen
  specialRegion: SpecialVatRegion | null
}

export type SpecialVatRegion = { country: 'ES' | 'PT'; region: 'canary_islands' | 'ceuta' | 'melilla' | 'madeira' | 'azores' }

const ES_STATES: Record<string, SpecialVatRegion['region']> = { GC: 'canary_islands', TF: 'canary_islands', CE: 'ceuta', ML: 'melilla' }
const ES_POSTCODES: Record<string, SpecialVatRegion['region']> = { '35': 'canary_islands', '38': 'canary_islands', '51': 'ceuta', '52': 'melilla' }
const PT_STATES: Record<string, SpecialVatRegion['region']> = { '20': 'azores', '30': 'madeira' }
const AZORES_FROM = 9500 // postcodes 9000 to 9499 are Madeira's

/** Read from the state (with or without the country prefix) or the postcode; either is enough. */
function specialVatRegion(address: QuoteAddress | null): SpecialVatRegion | null {
  const country = address ? destinationCountry(address.country) : null
  if (country !== 'ES' && country !== 'PT') return null
  const state = (address!.state ?? '').trim().toUpperCase().replace(`${country}-`, '')
  const digits = (address!.postcode ?? '').replace(/\D/g, '')
  const states = country === 'ES' ? ES_STATES : PT_STATES
  let region = Object.hasOwn(states, state) ? states[state] : undefined
  if (!region && country === 'ES' && /^\d{5}$/.test(digits)) region = ES_POSTCODES[digits.slice(0, 2)]
  if (!region && country === 'PT' && /^9\d{3}(\d{3})?$/.test(digits)) region = Number(digits.slice(0, 4)) < AZORES_FROM ? 'madeira' : 'azores'
  return region ? { country, region } : null
}

/** The tax that is summed: rounded half up to the penny where the quote rounds per line, else not rounded. */
export function countedTax(tax: Decimal, facts: QuoteFacts): Decimal {
  return facts.vatRounding === 'per_line' ? tax.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) : tax
}

const NO_VAT: VatRate = { taxRateId: null, taxRate: '0' }

const on = (rate: VatRate | null, net: Decimal): VatPart | null => rate && { ...rate, tax: net.mul(toDecimal(rate.taxRate)) }

export function shipmentVat(state: QuoteState, input: QuoteInput, facts: QuoteFacts): ShipmentVat {
  const shippingNet = state.shipping ? requireDecimal(state.shipping.net) : toDecimal(0)
  if (state.treatment?.vatRemoved || state.treatment?.scheme === 'export') {
    return { standard: NO_VAT, lines: state.lines.map((line) => on(NO_VAT, requireDecimal(line.net))), shipping: on(NO_VAT, shippingNet), specialRegion: null }
  }
  const specialRegion = specialVatRegion(input.shipTo)
  if (specialRegion) return { standard: null, lines: state.lines.map(() => null), shipping: null, specialRegion }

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
  return { standard, lines: state.lines.map((line, i) => on(rates[i]!, requireDecimal(line.net))), shipping: on(shippingRate, shippingNet), specialRegion }
}
