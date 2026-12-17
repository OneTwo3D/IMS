/**
 * STOREFRONT TAX-MAPPING READINESS: does every WooCommerce tax-rate mapping name an IMS rate an invoice can be posted on?
 *
 * A mapping row (ShoppingTaxRateMapping) is the only way a WooCommerce rate id finds its IMS rate. An order imported through a mapping that names an INACTIVE (or re-key-REPLACED) rate carries a
 * rate no sales invoice may post on, and the invoice is held by the wc_invoice_tax_does_not_reconcile guard; a mapping that was never ADOPTED (no store identity) is not shown to belong to the
 * configured store, so the tax-rate writer and the hourly drift alert treat it as foreign. Either way go-live would hold every UK 20% and zero-rated order. This check lists every such row so
 * the operator fixes them before the switchover, not after the first held invoice.
 *
 *   assessStorefrontTaxMappings     PURE. A snapshot of the mappings and rates -> the findings, one per mapping row and reason, each with candidates a human may pick from: the ACTIVE true duplicates of the
 *                                   rate the mapping names (every finding but the two below), or the ACTIVE rates that match the STORE rate (IMS_RATE_DIFFERS_FROM_STORE_RATE and its country variant).
 *   readStorefrontTaxMappingInput   READ ONLY. Takes the snapshot.
 *   storefrontMappingCheckResult    The result in the readiness gate's own vocabulary (pass / fail with a list).
 *
 * It never writes, and never chooses a target: which active rate a WooCommerce rate should map to is the owner's call (lib/tax/storefront-mapping-repoint.ts applies a swap to a true duplicate; a
 * DIFFERS finding is cleared on the Sync page tax-rate mapper, then `npm run woo:tax-plan -- --adopt`).
 *
 * THE STORE-RATE COMPARISON (storeRateMismatch, the ONE predicate of the gate, the import and the Woo tax writer's plan): the percentage must match. A UK seller zero-rates exports and EU B2B supplies
 * under its own UK zero rate, so a WooCommerce 0% rate of ANY country maps correctly to the UK zero-RATED rate (isUkZeroRatedRate: 0%, country GB or global, Xero type ZERORATEDOUTPUT); any number of
 * store rates of different countries may share it, and the writer keeps each one's own country. Every other rate follows the country rule: the IMS rate is global or has the store rate's country;
 * a store rate with NO country matches only a global or GB IMS rate (the seller's own country), never a foreign one.
 */
import type { CheckResult } from '@/lib/ops/readiness-gate'

export const STOREFRONT_MAPPING_FINDINGS = {
  STORE_NOT_IDENTIFIED: 'no usable WooCommerce store is configured (the store URL or the API key / secret is missing), so no mapping can be shown to belong to it',
  MAPPING_NOT_ADOPTED: 'the mapping was never adopted (it carries no store identity)',
  MAPPING_OTHER_STORE: 'the mapping was adopted against another store than the one configured now',
  IMS_RATE_MISSING: 'the mapping names an IMS rate that does not exist',
  IMS_RATE_INACTIVE: 'the mapping names an INACTIVE IMS rate',
  IMS_RATE_REPLACED: 'the mapping names an IMS rate a tax re-key replaced',
  IMS_RATE_NOT_FOR_SALES: 'the mapping names an active IMS rate that is outside the storefront scope (purchase-only, or reverse charge: reverse-charge rates are not expected on a storefront mapping; confirm with finance)',
  IMS_RATE_DIFFERS_FROM_STORE_RATE: 'the percentage the mapping records for the store rate is not that of the IMS rate it names, so invoices taxed through it will not reconcile',
  IMS_RATE_COUNTRY_DIFFERS_FROM_STORE_RATE: "the country the mapping records for the store rate is not the country of the IMS rate it names (a 0% store rate of another country fits only the UK zero-rated rate: GB or global, Xero type ZERORATEDOUTPUT): the percentage agrees, so the tax amount does, but the order is attributed to the IMS rate's country or treatment (country / OSS reporting, VAT return boxes)",
  IMS_RATE_NO_TAX_TYPE: 'the mapping names an active IMS rate with no Xero tax type, so a sales invoice on it is refused (missing tax code)',
  STORE_HAS_NO_MAPPINGS: 'a WooCommerce store is configured but no tax-rate mapping exists, so every order tax line is unmapped (import the store rates, then adopt)',
} as const
export type StorefrontMappingFindingCode = keyof typeof STOREFRONT_MAPPING_FINDINGS

export type MappingRateFact = {
  id: string; name: string; active: boolean; replacedById: string | null; accountingTaxType: string | null; usedFor: string; reverseCharge: boolean
  /** Fraction text, Decimal(5,4). Optional only so a structural double may omit what a test does not exercise; the reader always sets all of them. */
  rate?: string; countryCode?: string | null; reportingCategory?: string | null; schemePostingTaxType?: string | null; isCompound?: boolean
}
export type MappingFact = {
  externalTaxRateId: string; externalName: string; externalCountry: string | null; externalRatePct: string; storeIdentity: string | null; taxRateId: string
  /** ISO time an import last refreshed the row from the live store (only the import sets it). null / absent = never, which is no evidence the store has a deleted id again. */
  lastSeenInStoreAt?: string | null
}
export type StorefrontMappingInput = {
  /** The normalised URL of the store configured now; null = none usable. */
  storeIdentity: string | null
  /**
   * Store rates whose LATEST applied record by the Woo tax writer for the configured store is a DELETE (`deletedAt`: when that record was made): the writer keeps their mapping rows (unadopted) for
   * historic orders, and they are fine, UNLESS an import refreshed the row from the live store AFTER the delete (`lastSeenInStoreAt`): the store has that id again. A re-key, a re-point or a hand
   * change of the row is not such evidence.
   */
  writerDeleted?: readonly { externalTaxRateId: string; deletedAt: string }[]
  mappings: readonly MappingFact[]
  /** Every IMS rate the mappings name, and every rate that could be a target. */
  rates: readonly MappingRateFact[]
}

export type StorefrontMappingFinding = {
  code: StorefrontMappingFindingCode
  externalTaxRateId: string
  externalName: string
  imsRate: string | null
  /**
   * Active, sales-capable, not replaced IMS rates a human may pick from; never chosen for the operator. `candidateKind` says which: 'duplicates' = true duplicates of the rate the mapping names now
   * (what tax:mapping-repoint accepts), 'matching' = rates that match the STORE rate (percentage and the country rule) and have a Xero tax type (the DIFFERS findings), 'both' = either (the
   * inactive / replaced / not-for-sales / untyped findings: a duplicate is a re-point, a matching rate of another country is a mapper change).
   */
  candidates: string[]
  candidateKind: 'duplicates' | 'matching' | 'both'
}


export const isSalesUsable = (r: MappingRateFact): boolean => r.active && r.replacedById === null && !r.reverseCharge && (r.usedFor === 'BOTH' || r.usedFor === 'SALES')

/** The row at the end of a re-key's replacement chain (the row itself when nothing replaced it); null when the chain is broken or cyclic. */
export function endOfReplacementChain(rate: MappingRateFact, byId: ReadonlyMap<string, MappingRateFact>): MappingRateFact | null {
  let row: MappingRateFact | undefined = rate
  for (let hops = 0; row !== undefined && hops < 8; hops += 1) {
    if (row.replacedById === null) return row
    row = byId.get(row.replacedById)
  }
  return null
}

const num = (v: string | undefined): string => (v === undefined ? '' : String(Number(v)))
const ctry = (v: string | null | undefined): string => ((v ?? '').trim().toUpperCase() === 'UK' ? 'GB' : (v ?? '').trim().toUpperCase())
const txt = (v: string | null | undefined): string => (v ?? '').trim().toLowerCase()

/**
 * Whether `to` is a true duplicate of `reference` for the order import: the same Xero tax type, percentage, country (both global counts), reporting category, scheme posting type and compound flag.
 * Returns the NAME of the first field that differs, or null. (The order import reads all of these from the mapped rate.)
 */
export function differingRateField(reference: MappingRateFact, to: MappingRateFact): string | null {
  if (reference.accountingTaxType === null || to.accountingTaxType === null || reference.accountingTaxType !== to.accountingTaxType) return 'Xero tax type'
  if (num(reference.rate) !== num(to.rate)) return 'percentage'
  if (ctry(reference.countryCode) !== ctry(to.countryCode)) return 'country'
  if (txt(reference.reportingCategory) !== txt(to.reportingCategory)) return 'reporting category'
  if (txt(reference.schemePostingTaxType) !== txt(to.schemePostingTaxType)) return 'scheme posting type'
  if ((reference.isCompound ?? false) !== (to.isCompound ?? false)) return 'compound flag'
  return null
}

/** The UK zero-rated rate a 0% store rate of any country may map to (exports and EU B2B are zero-rated under the seller's own UK rate): 0%, country GB or global, Xero type ZERORATEDOUTPUT (not Exempt / No VAT). */
export function isUkZeroRatedRate(r: { rate?: string; countryCode?: string | null; accountingTaxType: string | null }): boolean {
  return r.rate !== undefined && Math.abs(Number(r.rate)) < 0.000001 && (ctry(r.countryCode) === '' || ctry(r.countryCode) === 'GB') && (r.accountingTaxType ?? '').trim() === 'ZERORATEDOUTPUT'
}

/** Whether an IMS rate fits a store rate: storeRateMismatch is null. */
export function rateMatchesStoreRate(r: MappingRateFact, wc: { ratePct: number; country: string | null }): boolean {
  return storeRateMismatch(r, wc) === null
}

/** What keeps an IMS rate from fitting a store rate: its percentage, or its country (never for the UK zero-rated rate against a 0% store rate). null = it fits. */
export function storeRateMismatch(r: MappingRateFact, wc: { ratePct: number; country: string | null }): 'percentage' | 'country' | null {
  const pct = Number(r.rate ?? NaN) * 100
  if (!(Math.abs(pct - wc.ratePct) < 0.0001)) return 'percentage'
  if (isUkZeroRatedRate(r)) return null
  const store = ctry(wc.country)
  const ims = ctry(r.countryCode)
  if (store === '') return ims === '' || ims === 'GB' ? null : 'country'
  return ims === '' || ims === store ? null : 'country'
}

/** The IMS rate an IMPORT may map a NEW store rate to: active, sales-usable, with a Xero tax type, matching the store rate (rateMatchesStoreRate). The oldest wins; none = null. */
export function pickImportTarget(namesakes: readonly MappingRateFact[], wc: { ratePct: number; country: string | null }): MappingRateFact | null {
  return namesakes.filter((r) => isSalesUsable(r) && r.accountingTaxType !== null && rateMatchesStoreRate(r, wc))[0] ?? null
}

export function assessStorefrontTaxMappings(input: StorefrontMappingInput): { findings: StorefrontMappingFinding[]; mappingCount: number } {
  const byId = new Map(input.rates.map((r) => [r.id, r] as const))
  const findings: StorefrontMappingFinding[] = []
  if (input.storeIdentity !== null && input.mappings.length === 0) {
    findings.push({ code: 'STORE_HAS_NO_MAPPINGS', externalTaxRateId: '-', externalName: '(none)', imsRate: null, candidates: [], candidateKind: 'duplicates' })
  }
  const ordered = [...input.mappings].sort((a, b) => Number(a.externalTaxRateId) - Number(b.externalTaxRateId) || a.externalTaxRateId.localeCompare(b.externalTaxRateId))
  const writerDeleted = new Map((input.writerDeleted ?? []).map((d) => [d.externalTaxRateId, Date.parse(d.deletedAt)] as const))
  for (const m of ordered) {
    // A row the Woo tax writer kept when it deleted the store rate (history for old orders): unadopted by design, never a finding. Not when the row was written AFTER the delete: an import refresh
    // means the store has that id again (a restored database, a reset auto-increment) and the row now stands for a live rate.
    const deletedAt = writerDeleted.get(m.externalTaxRateId)
    if (m.storeIdentity === null && deletedAt !== undefined && !(m.lastSeenInStoreAt != null && Date.parse(m.lastSeenInStoreAt) > deletedAt)) continue
    const rate = byId.get(m.taxRateId) ?? null
    // A replaced rate's duplicates are judged against the END of its chain (the live code a re-key gave it), so the replacement itself is a candidate.
    const reference = rate === null ? null : endOfReplacementChain(rate, byId) ?? rate
    const duplicates = reference?.accountingTaxType
      ? input.rates.filter((r) => r.id !== rate!.id && isSalesUsable(r) && differingRateField(reference, r) === null).map((r) => `${r.name} [${r.id}]`).sort()
      : []
    const store = { ratePct: Number(m.externalRatePct), country: m.externalCountry }
    const matching = input.rates.filter((r) => r.id !== rate?.id && isSalesUsable(r) && r.accountingTaxType !== null && r.accountingTaxType.trim() !== '' && rateMatchesStoreRate(r, store)).map((r) => `${r.name} [${r.id}]`).sort()
    const add = (code: StorefrontMappingFindingCode): void => {
      const differs = code === 'IMS_RATE_DIFFERS_FROM_STORE_RATE' || code === 'IMS_RATE_COUNTRY_DIFFERS_FROM_STORE_RATE'
      const both = [...new Set([...duplicates, ...matching])].sort()
      const kind = differs ? 'matching' : rate === null || code.startsWith('MAPPING_') || code === 'STORE_NOT_IDENTIFIED' ? 'duplicates' : 'both'
      findings.push({ code, externalTaxRateId: m.externalTaxRateId, externalName: m.externalName, imsRate: rate === null ? null : `${rate.name} [${rate.id}]`, candidates: kind === 'matching' ? matching : kind === 'both' ? both : duplicates, candidateKind: kind })
    }
    if (input.storeIdentity === null) add('STORE_NOT_IDENTIFIED')
    else if (m.storeIdentity === null) add('MAPPING_NOT_ADOPTED')
    else if (m.storeIdentity !== input.storeIdentity) add('MAPPING_OTHER_STORE')
    if (rate === null) add('IMS_RATE_MISSING')
    else if (rate.replacedById !== null) add('IMS_RATE_REPLACED')
    else if (!rate.active) add('IMS_RATE_INACTIVE')
    else if (rate.reverseCharge || (rate.usedFor !== 'BOTH' && rate.usedFor !== 'SALES')) add('IMS_RATE_NOT_FOR_SALES')
    else if (rate.accountingTaxType === null || rate.accountingTaxType.trim() === '') add('IMS_RATE_NO_TAX_TYPE')
    if (rate !== null && rate.rate !== undefined && !rate.isCompound) {
      const mismatch = storeRateMismatch(rate, store)
      if (mismatch === 'percentage') add('IMS_RATE_DIFFERS_FROM_STORE_RATE')
      else if (mismatch === 'country') add('IMS_RATE_COUNTRY_DIFFERS_FROM_STORE_RATE')
    }
  }
  return { findings, mappingCount: input.mappings.length }
}

/** One line per finding, the whole list (never a top-N). */
export function renderStorefrontMappingFinding(f: StorefrontMappingFinding): string {
  const target = f.imsRate === null ? '' : ` -> ${f.imsRate}`
  const what = f.candidateKind === 'matching' ? 'active rates matching the store rate: same percentage and country rule, with a Xero tax type'
    : f.candidateKind === 'both' ? 'active duplicates of the mapped rate, or rates matching the store rate (same percentage and country rule, with a Xero tax type)'
    : 'active duplicates: same Xero tax type, percentage, country, category'
  const hint = f.candidates.length > 0 ? ` (${what}: ${f.candidates.join('; ')})` : ''
  return `Woo rate ${f.externalTaxRateId} "${f.externalName}"${target}: ${STOREFRONT_MAPPING_FINDINGS[f.code]}${hint}`
}

export function storefrontMappingCheckResult(input: StorefrontMappingInput): CheckResult {
  const { findings, mappingCount } = assessStorefrontTaxMappings(input)
  if (findings.length === 0) {
    return { kind: 'pass', summary: mappingCount === 0 ? 'no WooCommerce store is configured and no storefront tax-rate mapping exists (nothing to check)' : `${mappingCount} storefront tax-rate mapping(s), every one adopted by the configured store and naming an active IMS rate`, detail: { mappings: mappingCount } }
  }
  const rows = new Set(findings.map((f) => f.externalTaxRateId))
  return {
    kind: 'fail',
    reasons: [
      `${rows.size} of ${mappingCount} storefront tax-rate mapping(s) are not usable. Fix: npm run tax:mapping-repoint (--map <woo id>=<IMS rate id> to an active duplicate), then npm run woo:tax-plan -- --adopt. A finding that the IMS rate differs from the store rate (percentage or country), and a target that is not a duplicate of the mapped rate (a 0% store rate of another country re-mapped to the UK zero-rated rate), cannot be cleared by tax:mapping-repoint, which only swaps true duplicates: re-map the row to a listed matching rate on the Sync page tax-rate mapper (Sync > Tax Rates), then npm run woo:tax-plan -- --adopt. An unadopted row for a store rate that no longer exists can never be adopted: if the Woo tax writer deleted it (an applied DELETE record) it is accepted here; otherwise confirm in WooCommerce that the rate is gone, and delete the mapping on Sync > Tax Rates ONLY if no imported order carries that rate id (orders on it resolve their tax through this row; if some do, ask finance, do not delete it). A writer-deleted row an import has since refreshed from the store is listed too: the store has that id again, so adopt it. A store rate that has no mapping row at all is not seen here: woo:tax-plan lists it`,
      ...findings.map(renderStorefrontMappingFinding),
    ],
    detail: { mappings: mappingCount, rowsAffected: rows.size, findings: findings.length },
  }
}

type ReadClient = {
  shoppingTaxRateMapping: { findMany(args: { where: { connector: string } }): Promise<Array<{ externalTaxRateId: string; externalName: string; externalCountry: string | null; externalRatePct: { toString(): string }; storeIdentity: string | null; taxRateId: string; lastSeenInStoreAt?: Date | null }>> }
  taxRate: { findMany(args: { select: Record<string, true> }): Promise<Array<Omit<MappingRateFact, 'rate'> & { rate?: { toString(): string } }>> }
  wooTaxRateWrite: { findMany(args: { where: { storeIdentity: string; status: string; kind: { in: string[] } }; orderBy: { createdAt: 'asc' }; select: { kind: true; wooTaxRateId: true; createdAt: true } }): Promise<Array<{ kind: string; wooTaxRateId: string | null; createdAt: Date }>> }
}

export async function readStorefrontTaxMappingInput(client: unknown, storeIdentity: string | null): Promise<StorefrontMappingInput> {
  const c = client as ReadClient
  const [mappings, rates] = await Promise.all([
    c.shoppingTaxRateMapping.findMany({ where: { connector: 'woocommerce' } }),
    c.taxRate.findMany({ select: { id: true, name: true, active: true, replacedById: true, accountingTaxType: true, usedFor: true, reverseCharge: true, rate: true, countryCode: true, reportingCategory: true, schemePostingTaxType: true, isCompound: true } }),
  ])
  // The writer's own records: the store rates it deleted (and kept the mapping row of) and has not re-created since. Only records against the configured store count.
  const records = storeIdentity === null ? [] : await c.wooTaxRateWrite.findMany({ where: { storeIdentity, status: 'APPLIED', kind: { in: ['CREATE', 'UPDATE', 'DELETE'] } }, orderBy: { createdAt: 'asc' }, select: { kind: true, wooTaxRateId: true, createdAt: true } })
  const last = new Map<string, { kind: string; at: Date }>()
  for (const r of records) if (r.wooTaxRateId !== null) last.set(r.wooTaxRateId, { kind: r.kind, at: r.createdAt })
  return {
    storeIdentity,
    writerDeleted: [...last].filter(([, v]) => v.kind === 'DELETE').map(([id, v]) => ({ externalTaxRateId: id, deletedAt: v.at.toISOString() })),
    mappings: mappings.map((m) => ({ externalTaxRateId: m.externalTaxRateId, externalName: m.externalName, externalCountry: m.externalCountry, externalRatePct: m.externalRatePct.toString(), storeIdentity: m.storeIdentity, taxRateId: m.taxRateId, lastSeenInStoreAt: m.lastSeenInStoreAt?.toISOString() ?? null })),
    rates: rates.map((r) => ({ ...r, rate: r.rate === undefined ? undefined : r.rate.toString() })),
  }
}
