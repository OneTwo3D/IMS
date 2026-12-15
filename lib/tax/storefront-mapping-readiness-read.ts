/** The database side of the storefront tax-mapping readiness check: reads the mappings, the rates and the configured store identity. Reads settings and the database only; makes no request. */
import { db } from '@/lib/db'
import { getWcCredentials } from '@/lib/connectors/woocommerce/api'
import { normaliseStoreIdentity } from '@/lib/connectors/woocommerce/tax-rate-plan'
import { readStorefrontTaxMappingInput, type StorefrontMappingInput } from '@/lib/tax/storefront-mapping-readiness'

export async function readConfiguredStorefrontTaxMappings(): Promise<StorefrontMappingInput> {
  const creds = await getWcCredentials().catch(() => null)
  return readStorefrontTaxMappingInput(db, creds === null ? null : normaliseStoreIdentity(creds.url))
}
