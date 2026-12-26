import { EU27 } from '@/lib/domain/accounting/eu-vat-regime'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { destinationCountry, isEuDestination, pickLineRate } from './destination'
import { requireDecimal, toMoney } from './money'
import { countedTax, specialVatRegion } from './shipment-vat'
import type { Money, QuoteFacts, QuoteInput, QuoteLine, QuoteState } from './types'
import { virtualLines } from './virtual'

/**
 * The goods as the shop shows them, including VAT: what minimum and maximum spend compare with (WooCommerce includes/class-wc-cart.php line 1121,
 * get_displayed_subtotal, and class-wc-cart-totals.php calculate_item_subtotals; the shop shows prices including VAT). Pure.
 *
 * A voucher (a virtual ZERO product) has a 0% rate everywhere (`pickLineRate`).
 *
 * Each line at the price of the item after price-change rules (unit price x quantity less the change of the item price), before coupons and
 * cart-coupon rules, plus VAT at the rate of the destination for the product's tax category. Without shipping.
 *
 * The shop keeps the tax unrounded (`at_subtotal`), which is what was read in the source. `per_line` rounds only the tax of each line here; that
 * has not been checked against WooCommerce.
 */

/** The business identifier that counts, or null: validated, or an EORI that could not be checked. A blank one is none. */
export function acceptedBusinessId(facts: QuoteFacts): { kind: 'eori' | 'vat_number'; value: string } | null {
  const fact = facts.businessId
  if (fact?.state !== 'valid' && fact?.state !== 'unverified') return null
  if (fact.state === 'unverified' && fact.identifier.kind !== 'eori') return null // only an EORI is accepted unchecked, whatever the data says
  return fact.identifier.value.trim() ? fact.identifier : null
}

/** Whether the business identifiers of a basket are checked at all: a business that ships to the EU-27 and has typed one. */
export function asksBusinessId(input: Pick<QuoteInput, 'customerType' | 'vatNumber' | 'eori' | 'shipTo'>): boolean {
  const country = input.shipTo ? destinationCountry(input.shipTo.country) : null
  return input.customerType === 'business' && country !== null && EU27.has(country) && Boolean(input.vatNumber?.trim() || input.eori?.trim())
}

/**
 * An EU-27 business with an accepted identifier pays no VAT (not one in Monaco: the owner's ruling is for the EU-27). The one statement of that
 * rule: the subtotals, the tax treatment step and the shipping request all ask here.
 */
export function businessVatRemoved(input: QuoteInput, facts: QuoteFacts): boolean {
  const country = input.shipTo ? destinationCountry(input.shipTo.country) : null
  return input.customerType === 'business' && country !== null && EU27.has(country) && acceptedBusinessId(facts) !== null
}

/** The destinations whose checkout shows VAT: the UK VAT area, the EU and Norway. */
const chargesVat = (country: string) => country === 'GB' || country === 'IM' || country === 'NO' || isEuDestination(country)

/** The rate of one line of the basket for the country of the address. */
function lineRates(input: QuoteInput, facts: QuoteFacts) {
  const products = new Map((facts.products ?? []).map((p) => [p.productId, p]))
  const isVirtual = virtualLines(facts)
  return (line: QuoteLine) => {
    const productCategory = products.get(line.productId)?.taxCategory ?? 'STANDARD'
    const virtual = isVirtual(line)
    return {
      voucher: virtual && productCategory === 'ZERO',
      picked: pickLineRate({ productCategory, virtual, country: input.shipTo?.country ?? '', rates: facts.taxRates ?? [] }),
    }
  }
}

/**
 * Whether the subtotals lack a VAT rate they need, so that a minimum or maximum spend cannot be judged. With no country known they are judged
 * without one, provisionally.
 */
export function subtotalRateUnknown(state: QuoteState, input: QuoteInput, facts: QuoteFacts): boolean {
  const country = input.shipTo ? destinationCountry(input.shipTo.country) : null
  if (country === null || (state.treatment?.vatRemoved ?? businessVatRemoved(input, facts))) return false
  const special = specialVatRegion(input.shipTo) !== null
  if (!special && !chargesVat(country)) return false
  const rateOf = lineRates(input, facts)
  return state.lines.some((line) => {
    const { voucher, picked } = rateOf(line)
    return (special && !voucher) || picked.matched === 'fallback'
  })
}

/** The sum of one amount of each line, with VAT at the destination's rate unless the VAT is removed. */
function withVat(state: QuoteState, input: QuoteInput, facts: QuoteFacts, amount: (line: QuoteLine) => Decimal): Decimal {
  const noVat = state.treatment?.vatRemoved ?? businessVatRemoved(input, facts)
  const rateOf = lineRates(input, facts)
  return state.lines.reduce((total, line) => {
    const net = amount(line)
    if (noVat) return total.add(net)
    // No rate for the destination counts as none here; the VAT step is the one that makes such a quote incomplete.
    const tax = net.mul(toDecimal(String(rateOf(line).picked.taxRateValue)))
    return total.add(net).add(countedTax(tax, facts))
  }, toDecimal(0))
}

/** Not rounded to the penny: the shop compares a minimum or maximum spend with this. */
export function displayedSubtotalExact(state: QuoteState, input: QuoteInput, facts: QuoteFacts): Decimal {
  return withVat(state, input, facts, (line) => requireDecimal(line.unitPrice).mul(line.quantity).sub(requireDecimal(line.rulePriceChange)))
}

/** The displayed subtotal less coupons, cart-coupon rules and their VAT: what free shipping compares where discounts count. */
export function discountedSubtotal(state: QuoteState, input: QuoteInput, facts: QuoteFacts): Money {
  return toMoney(withVat(state, input, facts, (line) => requireDecimal(line.net)))
}

export function displayedSubtotal(state: QuoteState, input: QuoteInput, facts: QuoteFacts): Money {
  return toMoney(displayedSubtotalExact(state, input, facts))
}
