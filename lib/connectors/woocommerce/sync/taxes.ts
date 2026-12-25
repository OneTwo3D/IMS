/**
 * Import tax rates from WooCommerce into IMS.
 *
 * For every WC tax rate that has NO mapping yet we:
 *   1. Reuse an IMS TaxRate of the same name that matches the store rate (percentage; country when the IMS rate is non-zero), or create one.
 *   2. Write a ShoppingTaxRateMapping row linking the WC rate id to the IMS rate (a rate this import creates is created in the SAME transaction, so a mapping write that does not land leaves no orphan).
 * A mapping that already exists is only refreshed, never moved.
 *
 * This gives us a 1:1 mapping keyed on the WC rate id, which is what
 * WooCommerce order line items actually reference (line.taxes[].id).
 */

import { resolveWritableTaxRateId, TaxRateNotUsableError } from '@/lib/tax/writable-tax-rate'
import { lockStorefrontMappingWrites, upsertStorefrontTaxMapping } from '@/lib/tax/storefront-mapping-write'
import { isSalesUsable, pickImportTarget, rateMatchesStoreRate } from '@/lib/tax/storefront-mapping-readiness'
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

/** Thrown inside the write's transaction to roll back a rate it created when the guarded mapping write did not land. */
class ImportWriteNotApplied extends Error {}

export async function importWcTaxRates(): Promise<ImportWcTaxResult> {
  const errors: string[] = []

  // Fetch all tax rates (paginated). Capped at 20 pages as a safety measure: a store that ignores
  // `page` must not be asked for ever, now that the header cannot end the walk.
  const rates: WcTaxRate[] = []
  // When the list was fetched: what an import's refresh proves about the store is only as recent as this (stamped as last_seen_in_store_at).
  const fetchedAt = new Date()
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
  // mapping is mapped to the oldest ACTIVE, sales-capable IMS rate of the name with the same percentage, a Xero tax type and (for a non-zero rate) a global or matching country, or to a new rate when no rate of the name has the percentage and country.
  // The IMS rate chosen for a store rate of one name, percentage and country within this run; finalCheck = the rate came from the retired-namesake fallback, so the rate it resolves to is validated.
  const nameToImsId = new Map<string, { id: string; finalCheck: boolean }>()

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
    const wcIdentity = { ratePct, country: wcRate.country || null }
    // Store rates of one name, percentage and country share one IMS rate within a run (the owner's one-IMS-rate-per-Xero-rate ruling); a rate of another percentage or country never reuses it.
    const cacheKey = `${name}|${ratePct}|${(wcRate.country || '').trim().toUpperCase()}`

    // 1. For a NEW mapping, decide on the IMS TaxRate: an existing one to reuse, or a new one (created in the write's transaction below).
    let target: { kind: 'reuse'; id: string; finalCheck: boolean } | { kind: 'create' } | undefined
    if (existingBefore === null) {
      const cached = nameToImsId.get(cacheKey)
      if (cached) target = { kind: 'reuse', ...cached }
      else {
        const namesakes = (await db.taxRate.findMany({ where: { name }, orderBy: { createdAt: 'asc' } })).map((r) => ({ ...r, rate: r.rate.toString() }))
        const sameIdentity = namesakes.filter((r) => rateMatchesStoreRate(r, wcIdentity))
        // Create when no rate of the name has this percentage and country (a first load with "VAT" 20% GB and "VAT" 19% DE gets two rates); a namesake that does have them but is unsuitable is reported below.
        if (namesakes.length === 0 || (sameIdentity.length === 0 && namesakes.some((r) => r.active && r.replacedById === null))) {
          target = { kind: 'create' }
        } else {
          // (A same-named row a tax re-key retired is resolved to its replacement where the mapping is written, in that write's transaction.)
          // Retired namesakes that fit the store rate: one a re-key replaced is preferred (it resolves to its replacement) over one that was only switched off.
          const retired = sameIdentity.filter((r) => !r.active || r.replacedById !== null).sort((a, b) => Number(b.replacedById !== null) - Number(a.replacedById !== null))
          const active = pickImportTarget(namesakes, wcIdentity)
          const everyRetired = namesakes.every((r) => !r.active || r.replacedById !== null)
          const pick = active ?? (everyRetired ? retired[0] ?? null : null)
          if (pick === null) {
            errors.push(`WooCommerce rate ${wcRate.id} "${name}": not mapped, no ACTIVE sales-capable IMS rate of that name has ${ratePct}% and a matching country and a Xero tax type; fix the IMS rate or map it by hand`)
            continue
          }
          target = { kind: 'reuse', id: pick.id, finalCheck: active === null }
          nameToImsId.set(cacheKey, { id: pick.id, finalCheck: active === null })
        }
      }
    }

    // 2. Write the mapping, resolved in the write's transaction under the row share lock (lib/tax/writable-tax-rate.ts), so a re-key apply cannot commit between the resolution and the write.
    try {
      const outcome = await db.$transaction(async (tx) => {
        // The shared mapping-write lock FIRST, before the rate row is locked by the resolution below: the one global order is mapping lock, then rate rows (tests/tax/storefront-mapping-lock-order-census.test.ts).
        await lockStorefrontMappingWrites(tx)
        const current = await tx.shoppingTaxRateMapping.findUnique({ where: { connector_externalTaxRateId: key }, select: { taxRateId: true } })
        let base: string
        let createdId: string | null = null
        if (current !== null) base = current.taxRateId
        else if (target === undefined) return { kind: 'skipped' as const }
        else if (target.kind === 'create') {
          // Created HERE, in the transaction of the mapping write: a write that does not land rolls it back, so no codeless active rate is left behind.
          createdId = (await tx.taxRate.create({
            data: { name, rate: (ratePct / 100).toFixed(4), type: 'VAT', usedFor: 'BOTH', countryCode: wcRate.country || null, active: true, isDefault: false },
            select: { id: true },
          })).id
          base = createdId
        } else base = target.id
        // NOT lenient: an inbound order must not be lost over a deactivated rate, but a MAPPING is configuration, and one made to an inactive rate holds every invoice taxed through it.
        const mappedTaxRateId = (await resolveWritableTaxRateId(tx, base)) ?? base
        if (current === null && target !== undefined && target.kind === 'reuse' && target.finalCheck) {
          // A retired namesake was chosen: the rate it resolves to must fit exactly as an active namesake would (sales-usable, Xero tax type, percentage and country).
          const final = await tx.taxRate.findUnique({ where: { id: mappedTaxRateId } })
          const fact = final === null ? null : { ...final, rate: final.rate.toString() }
          if (fact === null || !isSalesUsable(fact) || fact.accountingTaxType === null || !rateMatchesStoreRate(fact, wcIdentity)) return { kind: 'unfit' as const }
        }
        const written = await upsertStorefrontTaxMapping(tx, key, fieldsFor(mappedTaxRateId), current === null ? 'absent' : { taxRateId: current.taxRateId }, fetchedAt)
        // The guard makes the write conditional on the row as it was READ: a mapping another writer re-pointed or created meanwhile is not overwritten, one removed meanwhile is not re-created.
        if (!written.applied) {
          if (createdId !== null) throw new ImportWriteNotApplied()
          return { kind: 'changed' as const }
        }
        return { kind: 'mapped' as const, createdId }
      }).catch((error: unknown) => (error instanceof ImportWriteNotApplied ? { kind: 'changed' as const } : Promise.reject(error)))
      if (outcome.kind === 'mapped') {
        mappedRates++
        if (outcome.createdId === null && target !== undefined && target.kind === 'reuse') reusedRates++
        if (outcome.createdId !== null) {
          importedRates++
          nameToImsId.set(cacheKey, { id: outcome.createdId, finalCheck: false })
        }
      } else if (outcome.kind === 'skipped') errors.push(`WooCommerce rate ${wcRate.id} "${name}": not mapped, its mapping was removed while the import ran; run the import again`)
      else if (outcome.kind === 'unfit') errors.push(`WooCommerce rate ${wcRate.id} "${name}": not mapped, the replacement of the retired IMS rate of that name does not have ${ratePct}% and a matching country, sales use and a Xero tax type; fix the IMS rate or map it by hand`)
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
          if (current !== null) await upsertStorefrontTaxMapping(tx, key, fieldsFor(current.taxRateId), { taxRateId: current.taxRateId }, fetchedAt)
        })
      }
      continue
    }
  }

  return { importedRates, reusedRates, mappedRates, errors }
}
