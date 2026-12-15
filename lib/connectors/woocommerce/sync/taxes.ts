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

  // Walk every WC rate, ensure a matching IMS TaxRate exists (deduped by name),
  // then upsert the ShoppingTaxRateMapping row.
  const nameToImsId = new Map<string, string>()

  for (const wcRate of rates) {
    const name = rateDisplayName(wcRate)

    // 1. Ensure IMS TaxRate exists for this name.
    let imsTaxRateId = nameToImsId.get(name)
    if (!imsTaxRateId) {
      // An ACTIVE rate of the name wins over a retired namesake: a mapping must never be made to a rate no invoice can post on. If only inactive or replaced rates carry the name, the one found is
      // still handed to the resolution below, which follows a re-key's replacement or REFUSES (the mapping is then not written and the rate is reported).
      const existing = (await db.taxRate.findFirst({ where: { name, active: true, replacedById: null }, select: { id: true }, orderBy: { createdAt: 'asc' } }))
        ?? (await db.taxRate.findFirst({ where: { name }, select: { id: true }, orderBy: { createdAt: 'asc' } }))
      if (existing) {
        // (A same-named row a tax re-key retired is resolved to its replacement where the mapping is written, in that write's transaction.)
        imsTaxRateId = existing.id
        reusedRates++
      } else {
        const ratePct = parseFloat(wcRate.rate) || 0
        const rateDecimal = ratePct / 100
        const created = await db.taxRate.create({
          data: {
            name,
            rate: rateDecimal.toFixed(4),
            type: 'VAT',
            usedFor: 'BOTH',
            countryCode: wcRate.country || null,
            active: true,
            isDefault: false,
          },
          select: { id: true },
        })
        imsTaxRateId = created.id
        importedRates++
      }
      nameToImsId.set(name, imsTaxRateId)
    }

    // 2. Upsert the WC rate id → IMS tax rate mapping.
    const ratePct = parseFloat(wcRate.rate) || 0
    // Resolved in the write's transaction under the row share lock (lib/tax/writable-tax-rate.ts), so a re-key apply cannot commit between the resolution and the upsert.
    try {
    await db.$transaction(async (tx) => {
    // The shared mapping-write lock FIRST, before the rate row is locked by the resolution below: the one global order is mapping lock, then rate rows (tests/tax/storefront-mapping-lock-order-census.test.ts).
    await lockStorefrontMappingWrites(tx)
    // NOT lenient: an inbound order must not be lost over a deactivated rate, but a MAPPING is configuration, and one made to an inactive rate holds every invoice taxed through it.
    const mappedTaxRateId = (await resolveWritableTaxRateId(tx, imsTaxRateId)) ?? imsTaxRateId
    // The ownership stamp of a row survives this write only if the row still means what it was stamped for (same IMS rate, same name, country, percent and class);
    // a new row is born unstamped (lib/tax/storefront-mapping-write.ts).
    const fields = {
      externalName: name,
      externalCountry: wcRate.country || null,
      externalRatePct: ratePct.toFixed(4),
      externalClass: wcRate.class || null,
      taxRateId: mappedTaxRateId,
    }
    await upsertStorefrontTaxMapping(tx, { connector: 'woocommerce', externalTaxRateId: String(wcRate.id) }, fields)
    })
    } catch (error) {
      if (!(error instanceof TaxRateNotUsableError)) throw error
      errors.push(`WooCommerce rate ${wcRate.id} "${name}": not mapped, its IMS rate is inactive and was not replaced by a re-key; activate or create an active IMS rate of that name, or map it by hand to an active one`)
      continue
    }
    mappedRates++
  }

  return { importedRates, reusedRates, mappedRates, errors }
}
