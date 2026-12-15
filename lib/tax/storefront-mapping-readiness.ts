/**
 * STOREFRONT TAX-MAPPING READINESS: does every WooCommerce tax-rate mapping name an IMS rate an invoice can be posted on?
 *
 * A mapping row (ShoppingTaxRateMapping) is the only way a WooCommerce rate id finds its IMS rate. An order imported through a mapping that names an INACTIVE (or re-key-REPLACED) rate carries a
 * rate no sales invoice may post on, and the invoice is held by the wc_invoice_tax_does_not_reconcile guard; a mapping that was never ADOPTED (no store identity) is not shown to belong to the
 * configured store, so the tax-rate writer and the hourly drift alert treat it as foreign. Either way go-live would hold every UK 20% and zero-rated order. This check lists every such row so
 * the operator fixes them before the switchover, not after the first held invoice.
 *
 *   assessStorefrontTaxMappings     PURE. A snapshot of the mappings and rates -> the findings, one per mapping row and reason, each with the ACTIVE rates of the same Xero tax type as candidates.
 *   readStorefrontTaxMappingInput   READ ONLY. Takes the snapshot.
 *   storefrontMappingCheckResult    The result in the readiness gate's own vocabulary (pass / fail with a list).
 *
 * It never writes, and never chooses a target: which active rate a WooCommerce rate should map to is the owner's call (lib/tax/storefront-mapping-repoint.ts is the operator step that applies it).
 */
import type { CheckResult } from '@/lib/ops/readiness-gate'

export const STOREFRONT_MAPPING_FINDINGS = {
  STORE_NOT_IDENTIFIED: 'no usable WooCommerce store URL is configured, so no mapping can be shown to belong to it',
  MAPPING_NOT_ADOPTED: 'the mapping was never adopted (it carries no store identity)',
  MAPPING_OTHER_STORE: 'the mapping was adopted against another store than the one configured now',
  IMS_RATE_MISSING: 'the mapping names an IMS rate that does not exist',
  IMS_RATE_INACTIVE: 'the mapping names an INACTIVE IMS rate',
  IMS_RATE_REPLACED: 'the mapping names an IMS rate a tax re-key replaced',
} as const
export type StorefrontMappingFindingCode = keyof typeof STOREFRONT_MAPPING_FINDINGS

export type MappingRateFact = { id: string; name: string; active: boolean; replacedById: string | null; accountingTaxType: string | null; usedFor: string; reverseCharge: boolean }
export type MappingFact = { externalTaxRateId: string; externalName: string; externalCountry: string | null; externalRatePct: string; storeIdentity: string | null; taxRateId: string }
export type StorefrontMappingInput = {
  /** The normalised URL of the store configured now; null = none usable. */
  storeIdentity: string | null
  mappings: readonly MappingFact[]
  /** Every IMS rate the mappings name, and every rate that could be a target. */
  rates: readonly MappingRateFact[]
}

export type StorefrontMappingFinding = {
  code: StorefrontMappingFindingCode
  externalTaxRateId: string
  externalName: string
  imsRate: string | null
  /** Active, sales-capable, not replaced IMS rates with the same Xero tax type as the rate the mapping names now. Names only a human reads; never chosen for the operator. */
  candidates: string[]
}

const isSalesUsable = (r: MappingRateFact): boolean => r.active && r.replacedById === null && !r.reverseCharge && (r.usedFor === 'BOTH' || r.usedFor === 'SALES')

export function assessStorefrontTaxMappings(input: StorefrontMappingInput): { findings: StorefrontMappingFinding[]; mappingCount: number } {
  const byId = new Map(input.rates.map((r) => [r.id, r] as const))
  const findings: StorefrontMappingFinding[] = []
  const ordered = [...input.mappings].sort((a, b) => Number(a.externalTaxRateId) - Number(b.externalTaxRateId) || a.externalTaxRateId.localeCompare(b.externalTaxRateId))
  for (const m of ordered) {
    const rate = byId.get(m.taxRateId) ?? null
    const candidates = rate?.accountingTaxType
      ? input.rates.filter((r) => r.id !== rate.id && isSalesUsable(r) && r.accountingTaxType === rate.accountingTaxType).map((r) => `${r.name} [${r.id}]`).sort()
      : []
    const add = (code: StorefrontMappingFindingCode): void => {
      findings.push({ code, externalTaxRateId: m.externalTaxRateId, externalName: m.externalName, imsRate: rate === null ? null : `${rate.name} [${rate.id}]`, candidates })
    }
    if (input.storeIdentity === null) add('STORE_NOT_IDENTIFIED')
    else if (m.storeIdentity === null) add('MAPPING_NOT_ADOPTED')
    else if (m.storeIdentity !== input.storeIdentity) add('MAPPING_OTHER_STORE')
    if (rate === null) add('IMS_RATE_MISSING')
    else if (rate.replacedById !== null) add('IMS_RATE_REPLACED')
    else if (!rate.active) add('IMS_RATE_INACTIVE')
  }
  return { findings, mappingCount: input.mappings.length }
}

/** One line per finding, the whole list (never a top-N). */
export function renderStorefrontMappingFinding(f: StorefrontMappingFinding): string {
  const target = f.imsRate === null ? '' : ` -> ${f.imsRate}`
  const hint = f.candidates.length > 0 ? ` (active, same Xero tax type: ${f.candidates.join('; ')})` : ''
  return `Woo rate ${f.externalTaxRateId} "${f.externalName}"${target}: ${STOREFRONT_MAPPING_FINDINGS[f.code]}${hint}`
}

export function storefrontMappingCheckResult(input: StorefrontMappingInput): CheckResult {
  const { findings, mappingCount } = assessStorefrontTaxMappings(input)
  if (findings.length === 0) {
    return { kind: 'pass', summary: mappingCount === 0 ? 'no storefront tax-rate mapping exists (nothing to check)' : `${mappingCount} storefront tax-rate mapping(s), every one adopted by the configured store and naming an active IMS rate`, detail: { mappings: mappingCount } }
  }
  const rows = new Set(findings.map((f) => f.externalTaxRateId))
  return {
    kind: 'fail',
    reasons: [
      `${rows.size} of ${mappingCount} storefront tax-rate mapping(s) are not usable; fix with npm run tax:mapping-repoint (re-point to an active rate) then npm run woo:tax-plan -- --adopt`,
      ...findings.map(renderStorefrontMappingFinding),
    ],
    detail: { mappings: mappingCount, rowsAffected: rows.size, findings: findings.length },
  }
}

type ReadClient = {
  shoppingTaxRateMapping: { findMany(args: { where: { connector: string } }): Promise<Array<{ externalTaxRateId: string; externalName: string; externalCountry: string | null; externalRatePct: { toString(): string }; storeIdentity: string | null; taxRateId: string }>> }
  taxRate: { findMany(args: { select: Record<string, true> }): Promise<MappingRateFact[]> }
}

export async function readStorefrontTaxMappingInput(client: unknown, storeIdentity: string | null): Promise<StorefrontMappingInput> {
  const c = client as ReadClient
  const [mappings, rates] = await Promise.all([
    c.shoppingTaxRateMapping.findMany({ where: { connector: 'woocommerce' } }),
    c.taxRate.findMany({ select: { id: true, name: true, active: true, replacedById: true, accountingTaxType: true, usedFor: true, reverseCharge: true } }),
  ])
  return {
    storeIdentity,
    mappings: mappings.map((m) => ({ externalTaxRateId: m.externalTaxRateId, externalName: m.externalName, externalCountry: m.externalCountry, externalRatePct: m.externalRatePct.toString(), storeIdentity: m.storeIdentity, taxRateId: m.taxRateId })),
    rates,
  }
}
