import { Prisma } from '@/app/generated/prisma/client'
import { EU27 } from '@/lib/domain/accounting/eu-vat-regime'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { pickTaxRate } from '@/lib/tax/resolve-rate'
import { requireDecimal, toMoney } from './money'
import type { Money, QuoteFacts, QuoteInput, QuoteState } from './types'

/**
 * The goods as the shop shows them, including VAT: what minimum and maximum spend compare with (WooCommerce includes/class-wc-cart.php line 1121,
 * get_displayed_subtotal, and class-wc-cart-totals.php calculate_item_subtotals; the shop shows prices including VAT). Pure.
 *
 * Each line at the price of the item after price-change rules (unit price x quantity less the change of the item price), before coupons and
 * cart-coupon rules, plus VAT at the rate of the destination for the product's tax category. Without shipping.
 *
 * The shop keeps the tax unrounded (`at_subtotal`), which is what was read in the source. `per_line` rounds only the tax of each line here; that
 * has not been checked against WooCommerce.
 */

/** A validated EU business pays no VAT (the rule the tax treatment step applies). */
export function businessVatRemoved(input: QuoteInput, facts: QuoteFacts): boolean {
  return input.customerType === 'business' && facts.businessId?.state === 'valid' && !!input.shipTo && EU27.has(input.shipTo.country.toUpperCase())
}

/** Not rounded to the penny: the shop compares a minimum or maximum spend with this. */
export function displayedSubtotalExact(state: QuoteState, input: QuoteInput, facts: QuoteFacts): Decimal {
  const noVat = state.treatment?.vatRemoved ?? businessVatRemoved(input, facts)
  const products = new Map((facts.products ?? []).map((p) => [p.productId, p]))
  return state.lines.reduce((total, line) => {
    const net = requireDecimal(line.unitPrice).mul(line.quantity).sub(requireDecimal(line.rulePriceChange))
    if (noVat) return total.add(net)
    // No rate for the destination counts as none here; the VAT step is the one that makes such a quote incomplete.
    const { taxRateValue } = pickTaxRate({
      productCategory: products.get(line.productId)?.taxCategory ?? 'STANDARD',
      destinationCountry: input.shipTo?.country ?? null,
      usedFor: 'SALES',
      rates: facts.taxRates ?? [],
      orderDefault: { id: null, name: null, rate: 0, accountingTaxType: null },
    })
    const tax = net.mul(toDecimal(String(taxRateValue)))
    return total.add(net).add(facts.vatRounding === 'per_line' ? tax.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) : tax)
  }, toDecimal(0))
}

export function displayedSubtotal(state: QuoteState, input: QuoteInput, facts: QuoteFacts): Money {
  return toMoney(displayedSubtotalExact(state, input, facts))
}
