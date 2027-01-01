/** True only for an EU member state. */
export function isEuDestination(country: string | null | undefined): boolean {
  return EU_COUNTRIES.has((country ?? '').trim().toUpperCase())
}

/**
 * UNTAXED SHIPPING ON AN EXPORT ORDER POSTS ON "ZERO RATED" (ZERORATEDOUTPUT).
 *
 * IMS can hold more than one active 0% sales rate (for example "Taxes & Duties", Xero type NONE, beside "Zero Rated (0%)",
 * ZERORATEDOUTPUT). When WooCommerce charged no tax on a shipping line, either would reproduce the charge, and the shipping
 * resolution has no way to choose, so the invoice was held. Owner ruling: shipping that carries no tax on an order whose
 * destination is outside the UK and the EU is zero-rated, so it takes the ZERORATEDOUTPUT 0% rate.
 *
 * Pure: no database. The importer loads the candidate rate rows and passes them in. UK and EU destinations (and an unknown one)
 * are never touched by this rule.
 */

import { toIsoCountryCode } from '@/lib/countries'

export const EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE = 'ZERORATEDOUTPUT'

/** UK spellings, Northern Ireland and the Crown Dependencies: the same set the warehouse merge check treats as the UK. */
const UK_COUNTRIES: ReadonlySet<string> = new Set(['GB', 'UK', 'XI', 'NI', 'JE', 'GG', 'IM'])

const EU_COUNTRIES: ReadonlySet<string> = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'EL', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
])

/** True only for a known destination country outside the UK and the EU. An empty or unreadable country is not an export (the rule stays out of it). */
export function isExportDestination(country: string | null | undefined): boolean {
  const code = (country ?? '').trim().toUpperCase()
  if (!/^[A-Z]{2}$/.test(code)) return false
  return !UK_COUNTRIES.has(code) && !EU_COUNTRIES.has(code)
}

/** Jersey and Guernsey are outside UK VAT, so a general 0% rate is right there: they expect no rate of their own. */
const NO_OWN_SALES_VAT_RATE: ReadonlySet<string> = new Set(['JE', 'GG'])

/** True only for a known destination that should have its own sales VAT rate: the UK (with the Isle of Man) or the EU. The export rule above keeps its own sets. */
export function expectsOwnSalesVatRate(country: string | null | undefined): boolean {
  const code = (country ?? '').trim().toUpperCase()
  return /^[A-Z]{2}$/.test(code) && !isExportDestination(code) && !NO_OWN_SALES_VAT_RATE.has(code)
}

/** Codes IMS accepts that are not in the assigned ISO list: Northern Ireland, the Greek VAT prefix and Kosovo. */
const EXTRA_COUNTRY_CODES: ReadonlySet<string> = new Set(['XI', 'EL', 'XK'])

/** True when the text names a country: an ISO code, a country name IMS knows, or one of the extra codes. */
export function isRecognisedCountry(country: string): boolean {
  return toIsoCountryCode(country) !== null || EXTRA_COUNTRY_CODES.has(country.trim().toUpperCase())
}

/**
 * Destinations whose goods (and, on a manual order, untaxed shipping) take the export zero rate when nothing else settles the rate:
 * a RECOGNISED country outside UK VAT and the EU. That is every export destination above, plus Jersey and Guernsey.
 */
export function takesExportZeroRate(country: string | null | undefined): boolean {
  const text = (country ?? '').trim()
  const code = toIsoCountryCode(text) ?? text.toUpperCase()
  return isRecognisedCountry(code) && (isExportDestination(code) || NO_OWN_SALES_VAT_RATE.has(code))
}

/**
 * The destination country text of a sales order: the shipping address, else the billing address, else the company's country.
 * A blank value counts as missing. The order form's preview and the server both use this.
 */
export function salesDestinationCountryText(...countries: ReadonlyArray<string | null | undefined>): string | null {
  return countries.find((c) => typeof c === 'string' && c.trim() !== '')?.trim() ?? null
}

export type ExportZeroRateCandidate = {
  id: string
  rate: number
  accountingTaxType: string | null
  reverseCharge: boolean
  active: boolean
  countryCode: string | null
}

export function eligibleExportZeroRates<T extends ExportZeroRateCandidate>(rates: readonly T[]): T[] {
  return rates.filter((r) => r.active && !r.reverseCharge && Math.abs(r.rate) < 1e-9 && (r.accountingTaxType ?? '').trim() === EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE)
}

/**
 * The one rate untaxed export shipping posts on: an active, non-reverse-charge 0% rate whose Xero type is ZERORATEDOUTPUT.
 * Several such rows (the store's 0% rates share the one Xero type) are told apart without a guess: global (no country) first,
 * then the UK one, then the lowest id. Null when IMS holds none (the shipping resolution then behaves exactly as before).
 */
export function pickExportZeroRate<T extends ExportZeroRateCandidate>(rates: readonly T[]): T | null {
  const matching = eligibleExportZeroRates(rates)
  if (matching.length === 0) return null
  const rank = (r: T): number => ((r.countryCode ?? '').trim() === '' ? 0 : r.countryCode!.trim().toUpperCase() === 'GB' ? 1 : 2)
  return [...matching].sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]
}

/**
 * The zero-rated output rate a destination takes instead of having no usable code: `pickExportZeroRate`'s choice among the sales rates, or null when the destination does not take it
 * (`takesExportZeroRate`) or has a sales rate OF ITS OWN above 0%, of any category: a country IMS charges VAT in (Norway, Monaco) is not zero-rated by default. `rate` is the effective rate, components included.
 */
export function pickExportZeroRateFor<T extends ExportZeroRateCandidate & { usedFor: string }>(destination: string | null | undefined, rates: readonly T[]): T | null {
  const text = (destination ?? '').trim()
  if (!takesExportZeroRate(text)) return null
  const code = toIsoCountryCode(text) ?? text.toUpperCase()
  const sales = rates.filter((r) => (r.usedFor || 'BOTH').toUpperCase() !== 'PURCHASE')
  if (sales.some((r) => r.active && r.rate > 0 && (r.countryCode ?? '').trim().toUpperCase() === code)) return null
  return pickExportZeroRate(sales)
}
