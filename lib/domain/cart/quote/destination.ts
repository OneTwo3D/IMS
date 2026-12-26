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
/** The `warning` of a result that is not known because a country has two rates that differ and none of them is the one to take. */
export const AMBIGUOUS_RATE = 'ambiguous_rate'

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
 * One row for each country and category: where its rates charge different percentages, the one named exactly `<CC> VAT` (the country code in upper
 * case); where that is not exactly one of them, the first stands for the group and is in `ambiguous`. Never simply the first of two that differ.
 */
function onePerCountry(rates: TaxRateCandidate[]): { rows: TaxRateCandidate[]; ambiguous: Set<TaxRateCandidate> } {
  const groups = new Map<string, TaxRateCandidate[]>()
  for (const rate of rates) {
    const key = JSON.stringify([rate.countryCode?.toUpperCase() ?? null, rate.taxCategory])
    groups.set(key, [...(groups.get(key) ?? []), rate])
  }
  const ambiguous = new Set<TaxRateCandidate>()
  const rows = [...groups.values()].map((group) => {
    if (new Set(group.map((rate) => effectiveRate(rate)?.toFixed(6) ?? 'unusable')).size === 1) return group[0]!
    const country = group[0]!.countryCode?.toUpperCase()
    const named = country === undefined ? [] : group.filter((rate) => rate.name === `${country} VAT`)
    if (named.length === 1) return named[0]!
    ambiguous.add(group[0]!)
    return group[0]!
  })
  return { rows, ambiguous }
}

/** Whether a row is one of the sales side at all (the resolver's own rule, asked of the row by itself). */
const isForSales = (rate: TaxRateCandidate) =>
  pickTaxRate({
    productCategory: rate.taxCategory, destinationCountry: null, usedFor: 'SALES', orderDefault: NO_RATE,
    rates: [{ ...rate, countryCode: null, rate: 0, components: [] }],
  }).matched !== 'fallback'

/**
 * The sales VAT rate of a destination, for the subtotals and the VAT step. `matched: 'fallback'` is "not known", never 0%.
 *
 * - Monaco uses its own rate where there is one, else the French one, and the Isle of Man its own, else the GB one: each is in that country's VAT
 *   area, so it is never without VAT for want of a rate of its own.
 * - Two rates of one country and category that differ are settled by name (`onePerCountry`). A reverse charge rate is no candidate.
 * - A rate without a country applies to the UK VAT area and the EU, never to an export destination; for a known country only outside the standard
 *   category: a country without a standard rate of its own has none. Where no country is known yet, it applies in any category. The IMS holds its
 *   ZERO rate for GB only, so today a zero-rated product to any EU country, or to Norway under VOEC, has no rate (`tax_rate_missing`).
 * - A rate of another country than the one asked for is never taken, so the shared resolver's rule that books an export on the zero-rated output
 *   rate (held for GB) does not make a quote state that rate: the export's rate stays not known.
 * - A rate of the destination in another category is not taken either: the same rule of the shared resolver would answer a taxed category with the
 *   destination's own zero-rated output row.
 * - A rate that is no fraction from 0 to below 1 counts as not configured.
 */
export function pickDestinationRate({ productCategory, country, rates }: { productCategory: TaxCategory; country: string; rates: TaxRateCandidate[] }): ResolvedTaxRate {
  const code = destinationCountry(country)
  const home = code === null || code === 'GB' || code === 'IM' || isEuDestination(code)
  const applicable = rates.filter((rate) => {
    if (rate.reverseCharge || !isForSales(rate)) return false
    if (rate.countryCode !== null) return true
    return home && (code === null || rate.taxCategory !== 'STANDARD')
  })
  const { rows, ambiguous } = onePerCountry(applicable)
  const unusable = new Set<TaxRateCandidate>()
  const candidates = rows.map((rate) => {
    if (effectiveRate(rate) !== null) return rate
    const stand = { ...rate, rate: 0, components: [] } // the resolver must not read the bad value
    unusable.add(stand)
    if (ambiguous.has(rate)) ambiguous.add(stand)
    return stand
  })
  const pick = (destination: string | null): ResolvedTaxRate => {
    const picked = pickTaxRate({ productCategory, destinationCountry: destination, usedFor: 'SALES', rates: candidates, orderDefault: NO_RATE })
    const row = picked.matched === 'fallback' ? undefined : candidates.find((rate) => rate.id === picked.taxRateId)
    // The shared resolver may answer an export with a zero-rated output rate of another country (the one orders and shipping are booked on) or of
    // another category. A quote states a rate of the destination and category or none, so such an answer is the fallback.
    if (row && row.countryCode !== null && (row.countryCode.toUpperCase() !== destination || row.taxCategory !== productCategory)) {
      return pickTaxRate({ productCategory, destinationCountry: destination, usedFor: 'SALES', rates: [], orderDefault: NO_RATE })
    }
    if (row && ambiguous.has(row)) return notKnown(picked, AMBIGUOUS_RATE)
    return row && unusable.has(row) ? notKnown(picked, UNUSABLE_RATE) : picked
  }
  const own = pick(code)
  const follows = code === null ? undefined : FOLLOWS[code]
  const settled = own.matched === 'exact' || own.matched === 'country_standard' || own.warning === UNUSABLE_RATE || own.warning === AMBIGUOUS_RATE
  return follows === undefined || settled ? own : pick(follows)
}

/** Where the home ZERO rate is held. */
const HOME_COUNTRY = 'GB'

/**
 * The rate of one line of goods: `pickDestinationRate` for its product's category, except for a voucher, which is a virtual product in the ZERO
 * category (a gift card: no VAT is due when it is sold, wherever it is bought for). A voucher takes the destination's ZERO rate where there is one,
 * else the home country's ZERO rate, and never a rate that is not 0: then its rate is not known. Physical zero-rated goods get no such fallback, and
 * virtual goods of another category are taxed as any others.
 */
export function pickLineRate({ productCategory, virtual, country, rates }: { productCategory: TaxCategory; virtual: boolean; country: string; rates: TaxRateCandidate[] }): ResolvedTaxRate {
  const own = pickDestinationRate({ productCategory, country, rates })
  if (!virtual || productCategory !== 'ZERO') return own
  const zeroOnly = (picked: ResolvedTaxRate) => (picked.taxRateValue === 0 ? picked : notKnown(picked, UNUSABLE_RATE))
  if (own.matched !== 'fallback') return zeroOnly(own)
  if (own.warning === UNUSABLE_RATE || own.warning === AMBIGUOUS_RATE) return own
  const home = pickDestinationRate({ productCategory, country: HOME_COUNTRY, rates })
  return home.matched === 'fallback' ? home : zeroOnly(home)
}
