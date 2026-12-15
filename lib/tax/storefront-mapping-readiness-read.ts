/**
 * The database side of the storefront tax-mapping readiness check: reads the mappings, the rates and the store URL. It reads ONLY `wc_url` (not a secret) from the settings: never the consumer key or
 * secret, so it needs no encryption key and can neither fail on a missing one nor re-encrypt a legacy credential row. Makes no request. Any read error propagates (the gate reports it unreadable).
 */
import { validateWooCommerceBaseUrl } from '@/lib/connectors/woocommerce/url-safety'
import { normaliseStoreIdentity } from '@/lib/connectors/woocommerce/tax-rate-plan'
import { readStorefrontTaxMappingInput, type StorefrontMappingInput } from '@/lib/tax/storefront-mapping-readiness'

/** The identity the adoption stamps: the URL as the credential resolver validates and normalises it, then normaliseStoreIdentity. null = no URL configured; an invalid URL throws. */
export function storeIdentityFromUrl(url: string | undefined): string | null {
  if (url === undefined || url.trim() === '') return null
  const validated = validateWooCommerceBaseUrl(url)
  if (!validated.ok) throw new Error(`the configured WooCommerce store URL is not usable: ${validated.error}`)
  return normaliseStoreIdentity(validated.normalizedUrl)
}

export async function readConfiguredStorefrontTaxMappings(): Promise<StorefrontMappingInput> {
  const { db } = await import('@/lib/db')
  // The raw row: wc_url is not a sensitive setting and has no environment fallback, so this is the value the credential resolver reads, with no decryption and no migration write.
  const row = await db.setting.findUnique({ where: { key: 'wc_url' }, select: { value: true } })
  return readStorefrontTaxMappingInput(db, storeIdentityFromUrl(row?.value))
}
