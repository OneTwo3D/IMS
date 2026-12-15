/**
 * Import tax rates from WooCommerce into IMS.
 *
 * For every unique WC tax rate we:
 *   1. Create (or reuse) an IMS TaxRate with the same name + percentage.
 *   2. Upsert a ShoppingTaxRateMapping row linking the WC rate id to the IMS rate.
 *
 * This gives us a 1:1 mapping keyed on the WC rate id, which is what
 * WooCommerce order line items actually reference (line.taxes[].id).
 */

import { resolveWritableTaxRateId, TaxRateNotUsableError } from '@/lib/tax/writable-tax-rate'
import { lockStorefrontMappingWrites, upsertStorefrontTaxMapping } from '@/lib/tax/storefront-mapping-write'
import { pickImportTarget, rateMatchesStoreRate } from '@/lib/tax/storefront-mapping-readiness'
import { db } from '@/lib/db'
import { wcFetch } from '../api'

type WcTaxRate = {
  id: number
  country: string
  state: string
  postcode: string
  city: string
  rate: string // WC stores as percentage string e.g. "20.0000"
  name: string
  priority: number
  compound: boolean
  shipping: boolean
  order: number
  class: string // class slug
}

export type ImportWcTaxResult = {
  importedRates: number
  reusedRates: number
  mappedRates: number
  errors: string[]
}

function rateDisplayName(r: WcTaxRate): string {
  const raw = (r.name ?? '').trim()
  if (raw.length > 0) return raw
  return `${r.class || 'standard'} (${r.country || 'ALL'})`
}

export async function importWcTaxRates(): Promise<ImportWcTaxResult> {
  const errors: string[] = []

  // Fetch all tax rates (paginated). Capped at 20 pages as a safety measure: a store that ignores
  // `page` must not be asked for ever, now that the header cannot end the walk.
  const rates: WcTaxRate[] = []
  let page = 1
  let ended = false
  while (page <= 20) {
    const r = await wcFetch('/taxes', { per_page: '100', page: String(page) })
    if (r.error || !Array.isArray(r.data)) {
      if (page === 1) errors.push(r.error ?? 'Failed to fetch WC tax rates')
      break
    }
    const batch = r.data as WcTaxRate[]
    rates.push(...batch)
    // ONLY AN EMPTY PAGE ENDS A WALK (o3d-okbd, o3d-jcx). `page >= r.totalPages` used to end it
    // too, which is the "said nothing" / "said one page" conflation — and once `wcFetch` reports an
    // unreadable header as a negative sentinel rather than NaN, that comparison would ALSO have
    // become true on page one and truncated the list to its first hundred rates. A missing tax-rate
    // mapping silently mis-taxes imported orders, so the walk pays the one extra request instead.
    if (batch.length === 0) {
      ended = true
      break
    }
    page++
  }
  // A bound has to be honest about what it did not do: a truncated rate list applied as if whole is
  // how orders end up mapped to the wrong IMS tax rate.
  if (!ended && errors.length === 0) {
    errors.push(`The WooCommerce tax-rate list did not end within 20 pages; ${rates.length} rate(s) were read and later ones were not`)
  }

  let importedRates = 0
  let reusedRates = 0
  let mappedRates = 0

  // Walk every WC rate. A mapping that EXISTS is never moved by the import: an operator's re-point or adoption must survive a click on "Import". Its snapshot of the store rate is refreshed (which ends
  // an ownership stamp that no longer holds, lib/tax/storefront-mapping-write.ts); it follows its rate to the replacement when a re-key replaced it; anything else is reported. A store rate with NO
  // mapping is mapped to the oldest ACTIVE, sales-capable IMS rate of the name with the same percentage and a global or matching country and a Xero tax type, or to a new rate when no rate has the name.
  const nameToImsId = new Map<string, string>()

  for (const wcRate of rates) {
    const name = rateDisplayName(wcRate)
    const ratePct = parseFloat(wcRate.rate) || 0
    const key = { connector: 'woocommerce', externalTaxRateId: String(wcRate.id) }
    const fieldsFor = (taxRateId: string) => ({
      externalName: name,
      externalCountry: wcRate.country || null,
      externalRatePct: ratePct.toFixed(4),
      externalClass: wcRate.class || null,
      taxRateId,
    })
    const existingBefore = await db.shoppingTaxRateMapping.findUnique({ where: { connector_externalTaxRateId: key }, select: { id: true } })

    // 1. For a NEW mapping, find or create the IMS TaxRate.
    let imsTaxRateId: string | undefined
    if (existingBefore === null) {
      // Store rates of one name, percentage and country share one IMS rate within a run (the owner's one-IMS-rate-per-Xero-rate ruling); a rate of another percentage or country never reuses it.
      const cacheKey = `${name}|${ratePct}|${(wcRate.country || '').trim().toUpperCase()}`
      imsTaxRateId = nameToImsId.get(cacheKey)
      if (!imsTaxRateId) {
        const namesakes = (await db.taxRate.findMany({ where: { name }, orderBy: { createdAt: 'asc' } })).map((r) => ({ ...r, rate: r.rate.toString() }))
        const wcIdentity = { ratePct, country: wcRate.country || null }
        const sameIdentity = namesakes.filter((r) => rateMatchesStoreRate(r, wcIdentity))
        // Create when no rate of the name has this percentage and country (a first load with "VAT" 20% GB and "VAT" 19% DE gets two rates); a namesake that does have them but is unsuitable is reported below.
        if (namesakes.length === 0 || (sameIdentity.length === 0 && namesakes.some((r) => r.active && r.replacedById === null))) {
          const created = await db.taxRate.create({
            data: { name, rate: (ratePct / 100).toFixed(4), type: 'VAT', usedFor: 'BOTH', countryCode: wcRate.country || null, active: true, isDefault: false },
            select: { id: true },
          })
          imsTaxRateId = created.id
          importedRates++
        } else {
          // (A same-named row a tax re-key retired is resolved to its replacement where the mapping is written, in that write's transaction.)
          // Retired namesakes: one a re-key replaced is preferred (it resolves to its replacement) over one that was only switched off.
          const retired = namesakes.filter((r) => !r.active || r.replacedById !== null).sort((a, b) => Number(b.replacedById !== null) - Number(a.replacedById !== null))
          const pick = pickImportTarget(namesakes, { ratePct, country: wcRate.country || null }) ?? (namesakes.every((r) => !r.active || r.replacedById !== null) ? retired[0] ?? null : null)
          if (pick === null) {
            errors.push(`WooCommerce rate ${wcRate.id} "${name}": not mapped, no ACTIVE sales-capable IMS rate of that name has ${ratePct}% and a matching country and a Xero tax type; fix the IMS rate or map it by hand`)
            continue
          }
          imsTaxRateId = pick.id
          reusedRates++
        }
        nameToImsId.set(cacheKey, imsTaxRateId)
      }
    }

    // 2. Write the mapping, resolved in the write's transaction under the row share lock (lib/tax/writable-tax-rate.ts), so a re-key apply cannot commit between the resolution and the upsert.
    try {
      const outcome = await db.$transaction(async (tx) => {
        // The shared mapping-write lock FIRST, before the rate row is locked by the resolution below: the one global order is mapping lock, then rate rows (tests/tax/storefront-mapping-lock-order-census.test.ts).
        await lockStorefrontMappingWrites(tx)
        const current = await tx.shoppingTaxRateMapping.findUnique({ where: { connector_externalTaxRateId: key }, select: { taxRateId: true } })
        const base = current?.taxRateId ?? imsTaxRateId
        if (base === undefined) return 'skipped' as const
        // NOT lenient: an inbound order must not be lost over a deactivated rate, but a MAPPING is configuration, and one made to an inactive rate holds every invoice taxed through it.
        const mappedTaxRateId = (await resolveWritableTaxRateId(tx, base)) ?? base
        const written = await upsertStorefrontTaxMapping(tx, key, fieldsFor(mappedTaxRateId), current === null ? 'absent' : { taxRateId: current.taxRateId })
        // The guard makes the write conditional on the row as it was READ: a mapping another writer re-pointed, created or removed meanwhile is not overwritten.
        return written.applied ? 'mapped' as const : 'changed' as const
      })
      if (outcome === 'mapped') mappedRates++
      else if (outcome === 'skipped') errors.push(`WooCommerce rate ${wcRate.id} "${name}": not mapped, its mapping was removed while the import ran; run the import again`)
      else errors.push(`WooCommerce rate ${wcRate.id} "${name}": not written, its mapping was changed by someone else while the import ran (left as that writer set it); run the import again if it is still wrong`)
    } catch (error) {
      if (!(error instanceof TaxRateNotUsableError)) throw error
      const why = error.code === 'TAX_RATE_REPLACEMENT_MISSING'
        ? 'its IMS rate was replaced by a re-key but the replacement is missing or inactive'
        : 'its IMS rate is inactive and was not replaced by a re-key'
      errors.push(`WooCommerce rate ${wcRate.id} "${name}": ${existingBefore === null ? 'not mapped' : 'kept on its current rate'}, ${why}; activate or create an active IMS rate, then run npm run tax:mapping-repoint`)
      if (existingBefore !== null) {
        // Refresh only the snapshot of the store rate (the mapping keeps its IMS rate), so a stamp that no longer holds ends.
        await db.$transaction(async (tx) => {
          await lockStorefrontMappingWrites(tx)
          const current = await tx.shoppingTaxRateMapping.findUnique({ where: { connector_externalTaxRateId: key }, select: { taxRateId: true } })
          if (current !== null) await upsertStorefrontTaxMapping(tx, key, fieldsFor(current.taxRateId), { taxRateId: current.taxRateId })
        })
      }
      continue
    }
  }

  return { importedRates, reusedRates, mappedRates, errors }
}
