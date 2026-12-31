/**
 * DRIFT OF THE SCHEME POSTING TYPES, judged against the DECLARATION (lib/tax/eu-vat-seed.json) and matched to Xero BY CODE, because it is a code and not a name that gets sent. The name-matched sweep
 * (tax-rate-drift.ts) cannot see it: the posting type is a different Xero rate from the one the IMS rate is named for ("DE VAT" against "DE IOSS VAT") and from the code the IMS rate carries, which is what the sweep compares a single-rate tax rate by.
 *
 * DRIVEN FROM THE DECLARED MAPPINGS, not from the rates that currently carry a type: for every declared WooCommerce rate whose mapping is stamped for the configured store and records the declared store
 * rate, the IMS rate it names must carry the declared `schemePostingTaxType` and a reporting category that agrees (the declared IOSS/VOEC marker; on a rate that is not a scheme rate, none of those two). So a
 * CLEARED type, a type swapped for another valid one and IOSS turned into VOEC are all drift, not just a type that has gone from Xero. The declared type itself must still be an ACTIVE Xero type at exactly 0%
 * with the declared name (byte-exact), and must not be the rate's own charged code. A declared rate whose mapping is missing, never adopted, made against another store, recording another store rate, or
 * naming a missing or inactive IMS rate is drift too (one item, MAPPING_ISSUES_ID), and ONLY a rate named by a mapping that passed all of those counts as declared. An active rate carrying a type no such mapping names is drift as well. Pure; alert-only: nothing is written back.
 */
import { Prisma } from '@/app/generated/prisma/client'
import type { NormalisedXeroTaxRate } from './tax-rate-list'
import type { EuVatSeedRate } from '@/lib/tax/eu-vat-seed'
import { imsPercent } from '@/lib/reconciliation-pack/vat-set-identity'
import type { TaxComponentRateRow, TaxRateRow } from '@/lib/reconciliation-pack/ims-readers'
import { addTaxRateDifferences, type TaxRateDifference } from '@/lib/domain/accounting/tax-rate-difference'
import { SHOP_TAX_LINK_ITEM_ID } from '@/lib/domain/accounting/tax-rate-drift-view'

export type SchemeDriftRate = { taxRateId: string; name: string; /** Fraction text (the rate column). */ rate: string; countryCode: string | null; taxCategory: string; active: boolean; usedFor: string; reverseCharge: boolean; accountingTaxType: string | null; reportingCategory: string | null; schemePostingTaxType: string | null }
export type SchemeDriftMapping = { externalTaxRateId: string; taxRateId: string; storeIdentity: string | null; externalCountry: string | null; externalRatePct: string; externalClass: string | null }

/** The one drift item that carries the declared mappings that are missing or invalid (they belong to no rate). */
export const MAPPING_ISSUES_ID = SHOP_TAX_LINK_ITEM_ID
const norm = (value: string | null): string | null => (value === null || value.trim() === '' ? null : value.trim().toUpperCase())
const cls = (value: string | null): string => (value ?? '').trim().toLowerCase() || 'standard'

export function computeSchemePostingDrift(input: {
  declared: readonly EuVatSeedRate[]
  mappings: readonly SchemeDriftMapping[]
  rates: readonly SchemeDriftRate[]
  /** The normalised URL of the WooCommerce store configured now; null = none, and no mapping can be matched (nothing is judged). */
  storeIdentity: string | null
  xero: readonly NormalisedXeroTaxRate[]
  /** The tax components of the IMS rates (all rows): the active ones decide the percentage tax is computed at, as in the set-identity report. */
  componentRates?: readonly TaxComponentRateRow[]
  /** The declaration was applied to this installation at some time (EU_VAT_SEED_APPLIED_SETTING): the declared mappings are expected even when nothing of it is left. */
  declarationApplied?: boolean
}): Array<{ taxRateId: string; name: string; lines: string[]; differences?: TaxRateDifference[] }> {
  const byType = new Map(input.xero.map((row) => [row.taxType, row]))
  const ratesById = new Map(input.rates.map((r) => [r.taxRateId, r]))
  const mappingBy = new Map(input.mappings.map((m) => [m.externalTaxRateId, m]))
  const linesBy = new Map<string, string[]>()
  const differencesBy = new Map<string, TaxRateDifference[]>()
  const add = (id: string, line: string, difference?: TaxRateDifference): void => {
    const lines = linesBy.get(id) ?? []; if (!lines.includes(line)) lines.push(line); linesBy.set(id, lines)
    if (difference === undefined) return
    const differences = differencesBy.get(id) ?? []; addTaxRateDifferences(differences, [difference]); differencesBy.set(id, differences)
  }
  // Until the set-up has been applied, "does not fit the set-up" is one fact about the installation, not one per rate. What Xero itself says about the code IMS posts on stays a difference.
  const setupOn = input.declarationApplied === true || input.rates.some((r) => r.schemePostingTaxType !== null)
  const setup = (what: string, now: string, other: string): TaxRateDifference => ({ kind: setupOn ? 'eu-setup' : 'eu-off', what, now, other })
  const xeroSays = (what: string, now: string, other: string): TaxRateDifference => ({ kind: 'xero', what, now, other })
  const typeName = (code: string | null): string => (code === null || code === '' ? 'not set' : byType.get(code)?.name ?? 'a tax type Xero does not have')
  const words = (value: string): string => value.toLowerCase().replace(/_/g, ' ')
  const issue = (line: string): void => add(MAPPING_ISSUES_ID, line)
  const named = new Set<string>()
  // An instance the declaration has not touched at all (never recorded as applied, no declared WooCommerce rate mapped, no rate carrying a scheme posting type) has nothing to drift from.
  const engaged = input.declarationApplied === true || input.rates.some((r) => r.schemePostingTaxType !== null) || input.declared.some((d) => mappingBy.has(String(d.wooId)))
  if (!engaged) return []
  if (input.storeIdentity === null) issue('No usable WooCommerce store is configured, so no declared mapping can be shown to belong to it and no scheme posting type is judged')
  for (const declared of input.declared) {
    if (input.storeIdentity === null) break
    const mapping = mappingBy.get(String(declared.wooId))
    const label = `Declared Woo rate ${declared.wooId}`
    if (mapping === undefined) { issue(`${label} has no storefront mapping`); continue }
    if (mapping.storeIdentity === null) { issue(`${label}: its mapping was never adopted (no store identity)`); continue }
    if (mapping.storeIdentity !== input.storeIdentity) { issue(`${label}: its mapping was made against another store than the one configured now`); continue }
    if ((mapping.externalCountry ?? '').trim().toUpperCase() !== declared.country || !new Prisma.Decimal(mapping.externalRatePct).eq(new Prisma.Decimal(declared.ratePercent)) || cls(mapping.externalClass) !== cls(declared.wooClass)) {
      issue(`${label}: its mapping records another country, percentage or class than the declaration`); continue
    }
    const rate = ratesById.get(mapping.taxRateId)
    if (rate === undefined) { issue(`${label}: its mapping names a tax rate that does not exist`); continue }
    if (!rate.active) { issue(`${label}: its mapping names an inactive tax rate`); continue }
    if (rate.usedFor !== 'SALES' && rate.usedFor !== 'BOTH') { issue(`${label}: its mapping names a tax rate that is not used for sales (${rate.usedFor})`); continue }
    if (rate.reverseCharge) { issue(`${label}: its mapping names a reverse-charge tax rate`); continue }
    // Only a rate named by a mapping that passed every check above counts as declared.
    named.add(rate.taxRateId)
    // The rate's own identity against the declaration: name, country, tax category and the percentage tax is computed at (the active components' effective rate, else the column), with or without components.
    if (rate.name.trim().replace(/\s+/g, ' ').toLowerCase() !== declared.imsName.trim().replace(/\s+/g, ' ').toLowerCase()) add(rate.taxRateId, `Named "${rate.name}", declared "${declared.imsName}" for Woo rate ${declared.wooId}`, setup('Name', rate.name, declared.imsName))
    if (declared.imsCountry !== null && (rate.countryCode ?? '').trim().toUpperCase() !== declared.imsCountry) add(rate.taxRateId, `Country is "${rate.countryCode ?? ''}", declared ${declared.imsCountry} for Woo rate ${declared.wooId}`, setup('Country', rate.countryCode || 'not set', declared.imsCountry))
    if (rate.taxCategory !== declared.taxCategory) add(rate.taxRateId, `Tax category is ${rate.taxCategory}, declared ${declared.taxCategory} for Woo rate ${declared.wooId}`, setup('Tax category', words(rate.taxCategory), words(declared.taxCategory)))
    const computed = imsPercent({ id: rate.taxRateId, rate: rate.rate } as TaxRateRow, input.componentRates ?? [])
    if (computed === null || !computed.eq(new Prisma.Decimal(declared.ratePercent))) add(rate.taxRateId, `Tax is computed at ${computed === null ? 'an unreadable rate' : `${computed.toFixed()}%`}, declared ${Number(declared.ratePercent)}% for Woo rate ${declared.wooId}`, setup('VAT percentage', computed === null ? 'unreadable' : `${computed.toFixed()}%`, `${Number(declared.ratePercent)}%`))
    // The CHARGED code against the declared Xero type: the IMS rate must carry the declared code (or, where the declaration leaves it to the live list, the one ACTIVE type of the declared name), and that type
    // must still be ACTIVE, named and priced as declared and usable on sales. Judged for every declared rate, with or without active components (the by-name sweep never sees one without).
    const chargedCode = (rate.accountingTaxType ?? '').trim()
    const byName = declared.accountingTaxType === null && declared.accountingXeroName !== null ? input.xero.filter((x) => x.status === 'ACTIVE' && x.name === declared.accountingXeroName) : []
    const expectedCharged = declared.accountingTaxType ?? (byName.length === 1 ? byName[0]!.taxType : null)
    if (declared.accountingTaxType === null && declared.accountingXeroName !== null && byName.length !== 1) add(rate.taxRateId, `No single ACTIVE Xero type is named "${declared.accountingXeroName}" (${byName.length} found), so the charged code of Woo rate ${declared.wooId} cannot be confirmed`, setup(`Xero tax rates named "${declared.accountingXeroName}"`, String(byName.length), '1'))
    if (expectedCharged !== null && chargedCode !== expectedCharged) add(rate.taxRateId, `Charged tax type is ${chargedCode === '' ? 'not set' : chargedCode}, declared ${expectedCharged} for Woo rate ${declared.wooId}`, setup('Tax type used in Xero', typeName(chargedCode), declared.accountingXeroName ?? typeName(expectedCharged)))
    const liveCharged = chargedCode === '' ? undefined : byType.get(chargedCode)
    if (chargedCode !== '' && (liveCharged === undefined || liveCharged.status !== 'ACTIVE')) add(rate.taxRateId, `Charged tax type ${chargedCode} ${liveCharged === undefined ? 'is not in the Xero tax-rate list' : `is ${liveCharged.status} in Xero, not ACTIVE`}`, liveCharged === undefined ? xeroSays('Tax type in Xero', 'in use', 'not found') : xeroSays('Tax type status', 'in use', liveCharged.status.toLowerCase()))
    else if (liveCharged !== undefined) {
      if (declared.accountingXeroName !== null && liveCharged.name !== declared.accountingXeroName) add(rate.taxRateId, `Charged tax type ${chargedCode} is named "${liveCharged.name}" in Xero, declared "${declared.accountingXeroName}"`, setup('Name of the tax type in Xero', liveCharged.name, declared.accountingXeroName))
      const chargedStated = liveCharged.effectiveRate ?? liveCharged.displayTaxRate
      if (chargedStated === null || !new Prisma.Decimal(chargedStated).eq(new Prisma.Decimal(declared.ratePercent))) add(rate.taxRateId, `Charged tax type ${chargedCode} is ${chargedStated === null ? 'unstated' : `${Number(chargedStated)}%`} in Xero, declared ${Number(declared.ratePercent)}%`,
        // Against IMS where IMS and Xero really differ; where they agree with each other, only the set-up is not met.
        chargedStated !== null && computed !== null && computed.eq(new Prisma.Decimal(chargedStated))
          ? setup('VAT percentage', `${computed.toFixed()}%`, `${Number(declared.ratePercent)}%`)
          : xeroSays('VAT percentage', computed === null ? 'unreadable' : `${computed.toFixed()}%`, chargedStated === null ? 'none given' : `${Number(chargedStated)}%`))
      if (liveCharged.canApply.revenue !== true) add(rate.taxRateId, `Charged tax type ${chargedCode} cannot be applied to revenue in Xero`, xeroSays('Use on sales', 'used on sales', 'not allowed'))
    }
    const expectedType = declared.schemePostingTaxType
    if ((rate.schemePostingTaxType ?? null) !== expectedType) {
      add(rate.taxRateId, expectedType === null ? `Carries scheme posting type ${rate.schemePostingTaxType ?? ''}, but the declaration has none for Woo rate ${declared.wooId}` : `Scheme posting type is ${rate.schemePostingTaxType ?? 'not set'}, declared ${expectedType} for Woo rate ${declared.wooId}`,
        setup('Tax type for IOSS/VOEC sales', typeName(rate.schemePostingTaxType), expectedType === null ? 'none' : declared.schemePostingXeroName ?? typeName(expectedType)))
    }
    const category = norm(rate.reportingCategory)
    if (expectedType !== null ? category !== declared.reportingCategory : category === 'IOSS' || category === 'VOEC') {
      add(rate.taxRateId, `Reporting category is "${rate.reportingCategory ?? ''}", declared ${declared.reportingCategory ?? 'neither IOSS nor VOEC'} for Woo rate ${declared.wooId}`, setup('Report group', rate.reportingCategory || 'none', declared.reportingCategory ?? 'not IOSS or VOEC'))
    }
    if (expectedType !== null) {
      const live = byType.get(expectedType)
      const schemeType = 'Tax type for IOSS/VOEC sales'
      if (live === undefined) add(rate.taxRateId, `Scheme posting type ${expectedType} is not in the Xero tax-rate list`, setup(schemeType, 'not in Xero', declared.schemePostingXeroName ?? 'in Xero'))
      else {
        if (live.status !== 'ACTIVE') add(rate.taxRateId, `Scheme posting type ${expectedType} is ${live.status} in Xero, not ACTIVE`, setup(schemeType, `${live.status.toLowerCase()} in Xero`, 'in use'))
        if (live.canApply.revenue !== true) add(rate.taxRateId, `Scheme posting type ${expectedType} cannot be applied to revenue in Xero`, setup(schemeType, 'not allowed on sales in Xero', 'allowed on sales'))
        const stated = live.effectiveRate ?? live.displayTaxRate
        if (stated === null) add(rate.taxRateId, `Scheme posting type ${expectedType} states no rate in Xero, so it cannot be shown to be zero-rated`, setup(schemeType, 'no percentage in Xero', '0%'))
        else if (Number(stated) !== 0) add(rate.taxRateId, `Scheme posting type ${expectedType} is ${Number(stated)}% in Xero, not 0%`, setup(schemeType, `${Number(stated)}% in Xero`, '0%'))
        if (declared.schemePostingXeroName !== null && live.name !== declared.schemePostingXeroName) add(rate.taxRateId, `Scheme posting type ${expectedType} is named "${live.name}" in Xero, declared "${declared.schemePostingXeroName}"`, setup(schemeType, live.name, declared.schemePostingXeroName))
      }
      if (rate.accountingTaxType !== null && rate.accountingTaxType === expectedType) add(rate.taxRateId, `Its charged code is its scheme posting type ${expectedType}: a scheme line would post on the charged rate`, setup(schemeType, 'the same as the ordinary one', 'a separate zero-rated one'))
    }
  }
  // A mapping onto a declared rate from a WooCommerce rate the declaration does not declare the same Xero rate (or does not declare at all) is a sharer nobody judged.
  for (const rateId of named) {
    const declaredImsName = (id: string) => input.declared.find((d) => String(d.wooId) === id)?.imsName
    const owners = new Set(input.declared.filter((d) => mappingBy.get(String(d.wooId))?.taxRateId === rateId).map((d) => d.imsName))
    for (const m of input.mappings) {
      if (m.taxRateId !== rateId) continue
      const theirs = declaredImsName(m.externalTaxRateId)
      if (theirs === undefined || owners.size > 1) add(rateId, `Woo rate ${m.externalTaxRateId} is mapped to this rate but the declaration ${theirs === undefined ? 'does not declare it' : 'declares it as another Xero rate'}`, setup('Shop tax rates linked to it', 'one too many', 'only the ones in the set-up'))
    }
  }
  for (const rate of input.rates) {
    if (input.storeIdentity !== null && rate.active && rate.schemePostingTaxType !== null && !named.has(rate.taxRateId)) add(rate.taxRateId, `Carries scheme posting type ${rate.schemePostingTaxType} but no declared WooCommerce mapping names it`, setup('Tax type for IOSS/VOEC sales', typeName(rate.schemePostingTaxType), 'none'))
  }
  const out: Array<{ taxRateId: string; name: string; lines: string[]; differences?: TaxRateDifference[] }> = []
  for (const [taxRateId, lines] of linesBy) out.push({ taxRateId, name: taxRateId === MAPPING_ISSUES_ID ? 'EU VAT declaration: storefront mappings' : ratesById.get(taxRateId)?.name ?? taxRateId, lines, ...(differencesBy.has(taxRateId) ? { differences: differencesBy.get(taxRateId) } : {}) })
  return out
}
