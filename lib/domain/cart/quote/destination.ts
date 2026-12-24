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

const FOLLOWS: Record<string, string> = { MC: 'FR', IM: 'GB' }

/**
 * The sales VAT rate of a destination, for the subtotals and the VAT step. Monaco uses its own rate where there is one, else the French one, and the
 * Isle of Man its own, else the GB one: each is in that country's VAT area, so it is never without VAT for want of a rate of its own. A rate without
 * a country applies to the UK VAT area and the EU, and where no country is known yet; never to an export destination.
 */
export function pickDestinationRate({ productCategory, country, rates }: { productCategory: TaxCategory; country: string; rates: TaxRateCandidate[] }): ResolvedTaxRate {
  const code = destinationCountry(country)
  const home = code === null || code === 'GB' || code === 'IM' || isEuDestination(code)
  const applicable = home ? rates : rates.filter((rate) => rate.countryCode !== null)
  const pick = (destination: string | null) =>
    pickTaxRate({ productCategory, destinationCountry: destination, usedFor: 'SALES', rates: applicable, orderDefault: { id: null, name: null, rate: 0, accountingTaxType: null } })
  const own = pick(code)
  const follows = code === null ? undefined : FOLLOWS[code]
  return follows === undefined || own.matched === 'exact' || own.matched === 'country_standard' ? own : pick(follows)
}
