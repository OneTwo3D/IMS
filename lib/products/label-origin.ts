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

type OriginSource = { countryOfOrigin: string | null; countryOfOriginStandIn: boolean | null }

/** The origin that will print for a product: its own, else its parent's. The scanner label and the product page both use this. */
export function labelOriginName(product: OriginSource, parent: OriginSource | null): string | null {
  return labelCountryName(product.countryOfOrigin, product.countryOfOriginStandIn)
    ?? (parent ? labelCountryName(parent.countryOfOrigin, parent.countryOfOriginStandIn) : null)
}

/** The product page's "Country of origin" value: the stored code, and what the label prints where that differs. */
export function originSummary(countryOfOrigin: string | null, standIn: boolean | null, printed: string | null): string | null {
  if (printed === null) return countryOfOrigin ? `${countryOfOrigin} (not printed on labels)` : null
  if (labelCountryName(countryOfOrigin, standIn) === printed) return countryOfOrigin
  return `${countryOfOrigin ? `${countryOfOrigin} ` : ''}(labels print ${printed}, from the parent)`
}
