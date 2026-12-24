import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import { EU27 } from '@/lib/domain/accounting/eu-vat-regime'
import { toDecimal } from '@/lib/domain/math/decimal'
import { destinationCountry, isEuDestination } from '../quote/destination'
import { requireDecimal, toMoney } from '../quote/money'
import type { Money, Quote, TaxTreatment } from '../quote/types'
import { feeKindOf, identityOf, instantOf, paidTotalOf, quotePartsOf, shipToOf, type WooParts } from './from-wc-order'

/**
 * What a past order and a quote of it are compared by. Pure: no setting, database or clock. See docs/cart-engine.md.
 */

export const COMPARED_PARTS = ['linePrices', 'discounts', 'shipping', 'duty', 'fees', 'vat', 'total'] as const
/** `diff` is the quote's amount less the order's. Both are null where there is no complete quote. */
export type PartDiff = { part: (typeof COMPARED_PARTS)[number]; woo: Money; ims: Money | null; diff: Money | null }

/** All seven, in the order of `COMPARED_PARTS`. A missing or incomplete quote has no amounts: its partial totals are never compared. */
export function comparePartsOf(woo: WooParts, quote: Quote | null): PartDiff[] {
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

/** An eBay order's prices are set by eBay: the engine has nothing to match. */
export function channelSkip(createdVia: unknown): 'other_channel' | null {
  return createdVia === 'ebay' ? 'other_channel' : null
}

const SHOP_CHANNELS = ['checkout', 'store-api', 'ebay']

/** Whether a person, not a customer, made the order: everything else, a missing value too. */
export function madeByStaff(createdVia: unknown): boolean {
  return typeof createdVia !== 'string' || !SHOP_CHANNELS.includes(createdVia)
}

const DECIMAL_RE = /^-?\d+(\.\d+)?$/

/**
 * The tax treatment the shop gave the order, or null where it cannot be told (then no scheme is compared). Under the EU it is read from the
 * exemption and from the kinds of the fee lines: `duty_flat` alone is IOSS, `duty_fee` or `uhf` alone is DDP; both, or neither, cannot be told. That
 * includes an IOSS order that carries the flat handling fee (`uhf`) beside its flat duty.
 */
export function wooTreatmentOf(order: WcFullOrder): TaxTreatment['scheme'] | null {
  const shipTo = shipToOf(order)
  const country = shipTo ? destinationCountry(shipTo.country) : null
  if (country === null) return null
  if (country === 'GB' || country === 'IM') return 'domestic'
  if (EU27.has(country) || isEuDestination(country)) {
    if (identityOf(order).businessId.state === 'valid') return 'eu_business' // valid here only where the order says it is VAT exempt
    const kinds = (order.fee_lines ?? []).map(feeKindOf)
    const flat = kinds.includes('duty_flat')
    const other = kinds.includes('duty_fee') || kinds.includes('uhf')
    if (flat === other) return null
    return flat ? 'eu_ioss' : 'eu_ddp'
  }
  if (country === 'NO') {
    const tax = String(order.total_tax ?? '')
    if (!DECIMAL_RE.test(tax)) return null
    return toDecimal(tax).gt(0) ? 'voec' : 'export'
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
