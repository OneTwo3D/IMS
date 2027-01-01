import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { Prisma } from '@/app/generated/prisma/client'
import { destinationCountry, pickDestinationRate, pickLineRate, AMBIGUOUS_RATE, UNUSABLE_RATE } from './destination'
import { requireDecimal } from './money'
import type { QuoteAddress, QuoteFacts, QuoteInput, QuoteState } from './types'
import { noCustomsGoods } from './virtual'

/**
 * The VAT of the goods and the shipping, and the destination's standard rate: the one statement of it, for the duty step (the VAT already charged,
 * which is credited against import VAT) and the VAT step. Pure. Read it after the tax treatment step.
 *
 * - Where VAT is removed or the goods are exported, every rate and amount is zero.
 * - A line takes the destination's rate for its product's tax category; a voucher (a gift card) takes a 0% rate (`pickLineRate`).
 * - Shipping takes the standard rate when any line of goods that is shipped is STANDARD (or there is none), else the highest rate of those lines. A
 *   virtual line is not shipped and a gift card is no goods (`noCustomsGoods`): neither has a say, so posted cards alone are sent at the standard rate.
 * - A rate that is not configured is null, never zero.
 * - The Canary Islands, Ceuta, Melilla, Madeira and the Azores have rates other than their mainland's, and IMS tax rates have no region: every rate
 *   there is null and `specialRegion` says which it is. So is every rate for a Spanish or Portuguese address that names neither such a region nor a
 *   well-formed postcode, with a null `region`: whether it is mainland cannot be told.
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
  shipping: VatPart | null // on state.shipping's price; on nothing while no option is chosen, and none where nothing is shipped
  specialRegion: SpecialVatRegion | null
  problems: ('vat_rate_unusable' | 'vat_rate_ambiguous')[] // why configured rates that are needed are not known
}

/** `region` null: the address does not show whether it is in such a region. */
export type SpecialVatRegion = { country: 'ES' | 'PT'; region: 'canary_islands' | 'ceuta' | 'melilla' | 'madeira' | 'azores' | null }

type Region = NonNullable<SpecialVatRegion['region']>

const ES_STATES: Record<string, Region> = { CN: 'canary_islands', GC: 'canary_islands', TF: 'canary_islands', CE: 'ceuta', ML: 'melilla' }
const ES_POSTCODES: Record<string, Region> = { '35': 'canary_islands', '38': 'canary_islands', '51': 'ceuta', '52': 'melilla' }
const PT_STATES: Record<string, Region> = { '20': 'azores', '30': 'madeira' }
const POSTCODE = { ES: /^\d{5}$/, PT: /^\d{4}(\d{3})?$/ }
const AZORES_FROM = 9500 // postcodes 9000 to 9499 are Madeira's

/**
 * Null for a mainland address and for any other country. A listed state (with or without the country prefix) is enough; else a well-formed postcode
 * decides; else it is not judged.
 */
export function specialVatRegion(address: QuoteAddress | null): SpecialVatRegion | null {
  const country = address ? destinationCountry(address.country) : null
  if (country !== 'ES' && country !== 'PT') return null
  const state = (address!.state ?? '').trim().toUpperCase().replace(`${country}-`, '')
  const states = country === 'ES' ? ES_STATES : PT_STATES
  if (Object.hasOwn(states, state)) return { country, region: states[state]! }

  const postcode = (address!.postcode ?? '').toUpperCase().replace(/[\s.-]/g, '').replace(new RegExp(`^${country}`), '')
  if (!POSTCODE[country].test(postcode)) return { country, region: null }
  let region: Region | undefined
  if (country === 'ES') region = ES_POSTCODES[postcode.slice(0, 2)]
  else if (postcode.startsWith('9')) region = Number(postcode.slice(0, 4)) < AZORES_FROM ? 'madeira' : 'azores'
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
  const notShipped = state.shippingNotNeeded ? on(NO_VAT, toDecimal(0)) : null // whatever the rates are, there is no shipping to tax
  if (state.treatment?.vatRemoved || state.treatment?.scheme === 'export') {
    return { standard: NO_VAT, lines: state.lines.map((line) => on(NO_VAT, requireDecimal(line.net))), shipping: on(NO_VAT, shippingNet), specialRegion: null, problems: [] }
  }
  const products = new Map((facts.products ?? []).map((p) => [p.productId, p]))
  const categories = state.lines.map((line) => products.get(line.productId)?.taxCategory ?? 'STANDARD')
  const noGoods = state.lines.map(noCustomsGoods(facts))
  const problems = new Set<ShipmentVat['problems'][number]>()
  const known = (picked: ReturnType<typeof pickDestinationRate>): VatRate | null => {
    if (picked.warning === UNUSABLE_RATE) problems.add('vat_rate_unusable')
    if (picked.warning === AMBIGUOUS_RATE) problems.add('vat_rate_ambiguous')
    return picked.matched === 'fallback' ? null : { taxRateId: picked.taxRateId, taxRate: String(picked.taxRateValue) }
  }
  const country = input.shipTo?.country ?? ''
  const rateOfLine = (i: number) => known(pickLineRate({ productCategory: categories[i]!, voucher: state.lines[i]!.voucher === true, country, rates: facts.taxRates ?? [] }))
  const onLines = (rates: (VatRate | null)[]) => state.lines.map((line, i) => on(rates[i]!, requireDecimal(line.net)))

  const specialRegion = specialVatRegion(input.shipTo)
  if (specialRegion) {
    // A voucher's 0% does not depend on the region.
    const lines = onLines(state.lines.map((_, i) => (state.lines[i]!.voucher && categories[i] === 'ZERO' ? rateOfLine(i) : null)))
    return { standard: null, lines, shipping: notShipped, specialRegion, problems: [...problems] }
  }

  const standard = known(pickDestinationRate({ productCategory: 'STANDARD', country, rates: facts.taxRates ?? [] }))
  const rates = state.lines.map((_, i) => rateOfLine(i))

  let shippingRate = standard
  const shipped = state.lines.map((_, i) => i).filter((i) => !noGoods[i])
  if (shipped.length > 0 && !shipped.some((i) => categories[i] === 'STANDARD')) {
    // Not known while any shipped line's rate is not: the missing one could be the highest.
    const theirs = shipped.map((i) => rates[i]!)
    shippingRate = theirs.every((rate) => rate !== null)
      ? theirs.reduce((highest, rate) => (toDecimal(rate!.taxRate).gt(toDecimal(highest!.taxRate)) ? rate : highest))
      : null
  }
  return { standard, lines: onLines(rates), shipping: notShipped ?? on(shippingRate, shippingNet), specialRegion, problems: [...problems] }
}

/** Every line of the input is priced, and no rule or coupon that could change what it comes to is left unjudged. */
export function goodsWhollyKnown(state: QuoteState, input: QuoteInput): boolean {
  return (
    state.lines.length > 0 && new Set(input.lines.map((line) => line.productId)).size === state.lines.length &&
    !state.reasons.includes('unsupported_rule') && !state.reasons.includes('unsupported_coupon') && !state.spendNotJudged
  )
}

/**
 * An export decided by the value of the goods (Norway: of the dearest unit, discounts shared over the basket) is known only with the goods: with less
 * of them it could be a scheme that charges VAT. The VAT step and the totals step then show no VAT, rather than none charged.
 */
export function exportNotSettled(state: QuoteState, input: QuoteInput): boolean {
  const { treatment } = state
  return treatment?.scheme === 'export' && treatment.thresholdCurrency !== null && !goodsWhollyKnown(state, input)
}
