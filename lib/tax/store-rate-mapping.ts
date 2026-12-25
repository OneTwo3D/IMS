/**
 * Pure helpers for the manual store-rate mapping card (Sync > Tax Rates): the operator links a WooCommerce tax-rate id to an EXISTING IMS tax rate
 * without creating any IMS rate. Nothing here touches the database or the store; the server actions (app/actions/tax-store-mapping.ts) call it.
 */
import { z } from 'zod'

export const STORE_CONNECTOR = 'woocommerce'

/** A store tax rate as the card lists it: read from the store, or typed by the operator when the store cannot be reached. */
export type StoreRateLite = {
  externalTaxRateId: string
  name: string
  country: string | null
  ratePct: number
  taxClass: string | null
}

export type StoreMappingLite = {
  id: string
  externalTaxRateId: string
  externalName: string
  externalCountry: string | null
  externalRatePct: number
  externalClass: string | null
  taxRateId: string
  taxRateName: string
}

export type StoreRateRow = StoreRateLite & {
  /** Where the row came from: the live store list, or only the mapping IMS already holds (the store no longer lists the id, or could not be read). */
  source: 'store' | 'mapping-only'
  mapping: { id: string; taxRateId: string; taxRateName: string } | null
}

/** The WooCommerce rate id: a positive integer, kept as text (the column is text). */
const rateId = z.string().trim().regex(/^[1-9][0-9]{0,17}$/, 'The store tax rate id must be a positive whole number.')

export const createStoreMappingSchema = z.object({
  externalTaxRateId: rateId,
  externalName: z.string().trim().min(1, 'Enter the store rate label.').max(200),
  externalCountry: z.string().trim().max(10).nullish().transform((v) => (v ? v.toUpperCase() : null)),
  externalRatePct: z.number().finite().min(0).max(100).default(0),
  externalClass: z.string().trim().max(100).nullish().transform((v) => (v ? v : null)),
  taxRateId: z.string().trim().min(1, 'Choose an IMS tax rate.').max(64),
})
export type CreateStoreMappingInput = z.input<typeof createStoreMappingSchema>

export const repointStoreMappingSchema = z.object({
  externalTaxRateId: rateId,
  taxRateId: z.string().trim().min(1, 'Choose an IMS tax rate.').max(64),
})

export const deleteStoreMappingSchema = z.object({ id: z.string().trim().min(1).max(64) })

/**
 * Merges the store's live rate list with the mappings IMS holds, one row per store rate id, ordered by country, then label. A mapping whose id is not in the list
 * still shows (`mapping-only`) so it can be repointed or removed. A store list that is empty because the store could not be read leaves every mapping visible.
 */
export function buildStoreRateRows(storeRates: readonly StoreRateLite[], mappings: readonly StoreMappingLite[]): StoreRateRow[] {
  const byId = new Map(mappings.map((m) => [m.externalTaxRateId, m]))
  const rows = new Map<string, StoreRateRow>()
  for (const r of storeRates) {
    const m = byId.get(r.externalTaxRateId)
    rows.set(r.externalTaxRateId, { ...r, source: 'store', mapping: m ? { id: m.id, taxRateId: m.taxRateId, taxRateName: m.taxRateName } : null })
  }
  for (const m of mappings) {
    if (rows.has(m.externalTaxRateId)) continue
    rows.set(m.externalTaxRateId, {
      externalTaxRateId: m.externalTaxRateId,
      name: m.externalName,
      country: m.externalCountry,
      ratePct: m.externalRatePct,
      taxClass: m.externalClass,
      source: 'mapping-only',
      mapping: { id: m.id, taxRateId: m.taxRateId, taxRateName: m.taxRateName },
    })
  }
  return [...rows.values()].sort((a, b) =>
    (a.country ?? '').localeCompare(b.country ?? '') || a.name.localeCompare(b.name) || Number(a.externalTaxRateId) - Number(b.externalTaxRateId))
}

export type MappableRate = { id: string; active: boolean; replacedById: string | null; usedFor: string; reverseCharge: boolean }

/** Why an IMS rate cannot be the target of a new or edited mapping, or null when it can. */
export function mappingTargetRefusal(rate: MappableRate | null | undefined): string | null {
  if (!rate) return 'That IMS tax rate does not exist.'
  if (rate.replacedById !== null) return 'That IMS tax rate was replaced by a tax re-key. Choose its replacement.'
  if (!rate.active) return 'That IMS tax rate is inactive. Choose an active tax rate.'
  if (rate.usedFor === 'PURCHASE' || rate.reverseCharge) return 'That IMS tax rate is for purchases only. Choose a sales tax rate.'
  return null
}
