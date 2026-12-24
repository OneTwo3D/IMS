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

/** The `warning` of a result that is not known because the configured value cannot be used. */
export const UNUSABLE_RATE = 'unusable_rate'

const NO_RATE = { id: null, name: null, rate: 0, accountingTaxType: null }

const notKnown = (picked: ResolvedTaxRate, warning: string): ResolvedTaxRate => ({ ...picked, taxRateId: null, taxRateName: null, taxRateValue: 0, matched: 'fallback', warning })

const isFraction = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 1

/** The fraction a configured rate charges (its components', where it has some), or null where it is no fraction from 0 to below 1. */
function effectiveRate(rate: TaxRateCandidate): number | null {
  try {
    if (!isFraction(rate.rate)) return null
    const alone = { ...rate, countryCode: null, usedFor: 'SALES' }
    const value = pickTaxRate({ productCategory: rate.taxCategory, destinationCountry: null, usedFor: 'SALES', rates: [alone], orderDefault: NO_RATE }).taxRateValue
    return isFraction(value) && rate.components.every((component) => isFraction(component.rate)) ? value : null
  } catch {
    return null
  }
}

/**
 * The sales VAT rate of a destination, for the subtotals and the VAT step. Monaco uses its own rate where there is one, else the French one, and the
 * Isle of Man its own, else the GB one: each is in that country's VAT area, so it is never without VAT for want of a rate of its own. A rate without
 * a country applies to the UK VAT area and the EU, and where no country is known yet; never to an export destination.
 */
export function pickDestinationRate({ productCategory, country, rates }: { productCategory: TaxCategory; country: string; rates: TaxRateCandidate[] }): ResolvedTaxRate {
  const code = destinationCountry(country)
  const home = code === null || code === 'GB' || code === 'IM' || isEuDestination(code)
  const applicable = home ? rates : rates.filter((rate) => rate.countryCode !== null)
  const unusable = new Set<TaxRateCandidate>()
  const candidates = applicable.map((rate) => {
    if (effectiveRate(rate) !== null) return rate
    const stand = { ...rate, rate: 0, components: [] } // the resolver must not read the bad value
    unusable.add(stand)
    return stand
  })
  const pick = (destination: string | null): ResolvedTaxRate => {
    const picked = pickTaxRate({ productCategory, destinationCountry: destination, usedFor: 'SALES', rates: candidates, orderDefault: NO_RATE })
    const row = picked.matched === 'fallback' ? undefined : candidates.find((rate) => rate.id === picked.taxRateId)
    return row && unusable.has(row) ? notKnown(picked, UNUSABLE_RATE) : picked
  }
  const own = pick(code)
  const follows = code === null ? undefined : FOLLOWS[code]
  return follows === undefined || own.matched === 'exact' || own.matched === 'country_standard' || own.warning === UNUSABLE_RATE ? own : pick(follows)
}
