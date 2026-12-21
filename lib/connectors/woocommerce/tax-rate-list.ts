/**
 * Read-only list of the store's tax rates, for the manual store-rate mapping card. A GET walk of /taxes only: nothing is written to WooCommerce.
 * Follows the pagination rule (tests/wc-connector-pagination-rule.test.ts): only an EMPTY page ends the walk, a page ceiling stops a store that ignores `page`,
 * and reaching the ceiling is reported instead of passed off as the end of the list.
 */
import type { StoreRateLite } from '@/lib/tax/store-rate-mapping'
import { wcFetch } from './api'

type WcTaxRateRow = { id: number | string; country?: string; rate?: string; name?: string; class?: string }

const MAX_PAGES = 20

export function toStoreRateLite(r: WcTaxRateRow): StoreRateLite {
  const cls = (r.class ?? '').trim()
  const raw = (r.name ?? '').trim()
  return {
    externalTaxRateId: String(r.id),
    name: raw.length > 0 ? raw : `${cls || 'standard'} (${r.country || 'ALL'})`,
    country: r.country ? r.country : null,
    ratePct: parseFloat(r.rate ?? '') || 0,
    taxClass: cls || null,
  }
}

export const WC_TAX_RATE_READ_FAILED = 'The WooCommerce tax rates could not be read (the store did not answer). Check the WooCommerce connection and try again.'

/** Never rejects: a timeout, a network failure or missing credentials come back as the error-shaped result (fixed text, no credential details). */
export async function fetchWcStoreTaxRates(): Promise<{ rates: StoreRateLite[]; error: string | null }> {
  try {
    return await walkWcStoreTaxRates()
  } catch {
    return { rates: [], error: WC_TAX_RATE_READ_FAILED }
  }
}

async function walkWcStoreTaxRates(): Promise<{ rates: StoreRateLite[]; error: string | null }> {
  const rates: StoreRateLite[] = []
  let ended = false
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await wcFetch('/taxes', { per_page: '100', page: String(page) })
    if (r.error || !Array.isArray(r.data)) return { rates: [], error: r.error ?? 'Failed to read the WooCommerce tax rates.' }
    const batch = r.data as WcTaxRateRow[]
    if (batch.length === 0) { ended = true; break }
    rates.push(...batch.map(toStoreRateLite))
  }
  if (!ended) return { rates, error: `The WooCommerce tax-rate list did not end within ${MAX_PAGES} pages; ${rates.length} rate(s) were read and later ones are not shown.` }
  return { rates, error: null }
}
