import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import { EU27 } from '@/lib/domain/accounting/eu-vat-regime'
import { toDecimal } from '@/lib/domain/math/decimal'
import { destinationCountry, isEuDestination } from '../quote/destination'
import { requireDecimal, toMoney } from '../quote/money'
import type { Money, Quote, TaxTreatment } from '../quote/types'
import { feeKindOf, identityOf, instantOf, paidTotalOf, quotePartsOf, shipToOf, shippingLinesOf, type WooParts } from './from-wc-order'

/**
 * What a past order and a quote of it are compared by. Pure: no setting, database or clock. See docs/cart-engine.md.
 */

export const COMPARED_PARTS = ['linePrices', 'discounts', 'shipping', 'duty', 'fees', 'vat', 'total'] as const
/** `diff` is the quote's amount less the order's. Both are null where there is no complete quote. */
export type PartDiff = { part: (typeof COMPARED_PARTS)[number]; woo: Money; ims: Money | null; diff: Money | null }

/** All seven, in the order of `COMPARED_PARTS`; none where the order's amounts cannot be read. A missing or incomplete quote has no amounts: its partial totals are never compared. */
export function comparePartsOf(woo: WooParts | null, quote: Quote | null): PartDiff[] {
  if (woo === null) return []
  const ims = quote?.status === 'complete' ? quotePartsOf(quote) : null
  return COMPARED_PARTS.map((part) => ({
    part, woo: woo[part], ims: ims?.[part] ?? null,
    diff: ims ? toMoney(requireDecimal(ims[part]).sub(requireDecimal(woo[part]))) : null,
  }))
}

/** Every part is there and equal to the penny. */
export function allEqual(parts: PartDiff[]): boolean {
  return parts.length === COMPARED_PARTS.length && parts.every((part) => part.ims !== null && part.diff !== null && toDecimal(part.diff).isZero())
}

/**
 * Whether a quote matches an order: complete, all seven parts equal and, where the order's treatment can be told (`wooTreatment`) and the quote
 * has one, the same scheme. Equal amounts on another scheme are no match: it decides how the sale is declared.
 */
export function quoteMatches(woo: WooParts, quote: Quote, wooTreatment: TaxTreatment['scheme'] | null): boolean {
  return allEqual(comparePartsOf(woo, quote)) && (wooTreatment === null || !quote.treatment || quote.treatment.scheme === wooTreatment)
}

/** An eBay order's prices are set by eBay: the engine has nothing to match. */
export function channelSkip(createdVia: unknown): 'other_channel' | null {
  return createdVia === 'ebay' ? 'other_channel' : null
}

/**
 * Whether a person, not a customer, made the order, so that its prices can have been set by hand: the shop admin only. A missing or unknown channel
 * is no evidence of that. The live shop had only checkout, admin and ebay in the 12 months before this was written.
 */
export function madeByStaff(createdVia: unknown): boolean {
  return createdVia === 'admin'
}

const DECIMAL_RE = /^-?\d+(\.\d+)?$/

/**
 * The tax treatment the shop gave the order, or null where it cannot be told (then no scheme is compared). Under the EU it is read from the
 * exemption and from the kinds of the fee lines: `duty_flat` without `duty_fee` is IOSS, `duty_fee` without `duty_flat` is DDP; both, neither, or
 * `uhf` alone cannot be told. The handling fee (`uhf`) stands beside the flat duty line, so it does not say which scheme it is.
 * Null too where the engine would give another scheme than the order shows, so that none is compared: Monaco with the VAT exemption (the engine's
 * business rule is for the EU-27), and Norway with no VAT and nothing shipped (vouchers only, which the engine calls `voec`).
 */
export function wooTreatmentOf(order: WcFullOrder): TaxTreatment['scheme'] | null {
  const shipTo = shipToOf(order)
  const country = shipTo ? destinationCountry(shipTo.country) : null
  if (country === null) return null
  if (country === 'GB' || country === 'IM') return 'domestic'
  if (EU27.has(country) || isEuDestination(country)) {
    if (identityOf(order).businessId.state === 'valid') return EU27.has(country) ? 'eu_business' : null // valid only where the order says it is VAT exempt
    const kinds = (order.fee_lines ?? []).map(feeKindOf)
    const flat = kinds.includes('duty_flat')
    if (flat === kinds.includes('duty_fee')) return null
    return flat ? 'eu_ioss' : 'eu_ddp'
  }
  if (country === 'NO') {
    const tax = String(order.total_tax ?? '')
    if (!DECIMAL_RE.test(tax)) return null
    if (toDecimal(tax).gt(0)) return 'voec'
    return shippingLinesOf(order).length === 0 ? null : 'export'
  }
  return 'export'
}

// Until this instant the shop rounded an order's VAT again when the order was changed through its REST API, so the stored total moved off what was paid.
const REWRITE_FIXED = Date.parse('2026-12-24T10:32:00Z')
const REWRITE_TOLERANCE = toDecimal('0.03')

/** An order of that time whose stored total is 1 to 3 pence from what was paid. A later one with such a difference is compared: it would be a new fault. */
export function storedTotalSkip(order: WcFullOrder): 'stored_total_rewritten' | null {
  const created = Date.parse(instantOf(order))
  if (!(created < REWRITE_FIXED)) return null
  const paid = paidTotalOf(order)
  const total = String(order.total)
  if (paid === null || !DECIMAL_RE.test(total)) return null
  const off = toDecimal(total).sub(toDecimal(paid)).abs()
  return off.gt(0) && off.lte(REWRITE_TOLERANCE) ? 'stored_total_rewritten' : null
}
