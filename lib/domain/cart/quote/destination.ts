import type { TaxCategory } from '@/app/generated/prisma/client'
import { EU27, normaliseDestination } from '@/lib/domain/accounting/eu-vat-regime'
import { isAssignedIsoAlpha2 } from '@/lib/iso-3166-1-alpha2'
import { pickTaxRate, type ResolvedTaxRate, type TaxRateCandidate } from '@/lib/tax/resolve-rate'

/** The country shipped to, as every step of a quote reads it. Pure. */

/** The ISO 3166-1 alpha-2 code (UK read as GB, EL as GR), or null where the text is no known code: an address the engine cannot place. */
export function destinationCountry(country: string): string | null {
  const code = normaliseDestination(country)
  return isAssignedIsoAlpha2(code) ? code : null
}

/** Whether delivery terms and thresholds treat a destination as the EU: the EU-27, and Monaco, which follows France as in `SCHEME_DESTINATIONS`. VAT-free business sales are for `EU27` alone. */
export function isEuDestination(country: string): boolean {
  const code = normaliseDestination(country)
  return EU27.has(code === 'MC' ? 'FR' : code)
}

/**
 * The sales VAT rate of a destination, for the subtotals and the VAT step. Monaco uses its own rate where there is one, else the French one:
 * it is in the French VAT area, so it is never without VAT for want of a rate of its own.
 */
export function pickDestinationRate({ productCategory, country, rates }: { productCategory: TaxCategory; country: string; rates: TaxRateCandidate[] }): ResolvedTaxRate {
  const code = destinationCountry(country)
  const pick = (destination: string | null) =>
    pickTaxRate({ productCategory, destinationCountry: destination, usedFor: 'SALES', rates, orderDefault: { id: null, name: null, rate: 0, accountingTaxType: null } })
  const own = pick(code)
  return code !== 'MC' || own.matched === 'exact' || own.matched === 'country_standard' ? own : pick('FR')
}
