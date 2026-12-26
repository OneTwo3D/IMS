import { EU27 } from '@/lib/domain/accounting/eu-vat-regime'

/** The group a compared order is reported in. A reporting group, not a tax treatment: Jersey and Guernsey are in GB here, and are an export for VAT. */
export type Region = 'GB' | 'EU_PRIVATE' | 'US' | 'EU_BUSINESS' | 'CH' | 'NO' | 'OTHER'

const UK = ['GB', 'IM', 'JE', 'GG']

/** `shippingCountry` as the order holds it. Monaco, an unknown code and no country are OTHER. */
export function regionOf({ shippingCountry, vatExempt }: { shippingCountry: string | null; vatExempt: boolean }): Region {
  const country = (shippingCountry ?? '').trim().toUpperCase()
  if (UK.includes(country)) return 'GB'
  if (country === 'US' || country === 'CH' || country === 'NO') return country
  if (EU27.has(country)) return vatExempt ? 'EU_BUSINESS' : 'EU_PRIVATE'
  return 'OTHER'
}
