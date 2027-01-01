import { countryName, DEFAULT_COUNTRY_OF_ORIGIN, toIsoCountryCode } from '@/lib/countries'

/**
 * The origin a printed label may state, as an English country name, or null. A label never states a guess: not the stand-in the
 * WooCommerce import stores when the shop has no origin, and, where nothing was recorded (`standIn` null), not the stand-in's code.
 */
export function labelCountryName(countryOfOrigin: string | null, standIn: boolean | null): string | null {
  const iso = toIsoCountryCode(countryOfOrigin)
  if (!iso || standIn === true || (standIn === null && iso === DEFAULT_COUNTRY_OF_ORIGIN)) return null
  return countryName(iso)
}
