import type { TaxCategory } from '@/app/generated/prisma/client'
import { isUkOrEuDestination } from '@/lib/tax/export-shipping-zero-rate'
import { effectiveTaxRateFromComponents } from '@/lib/tax/tax-rate-components'

/**
 * THE VAT RATE PICKER, shared by the server resolver (lib/tax/resolve-rate.ts) and the sales order form's live preview. Pure and client-safe: no database, no server-only import.
 */

export type TaxUsedFor = 'SALES' | 'PURCHASE'

export type ResolvedTaxRate = {
  taxRateId: string | null
  taxRateName: string | null
  taxRateValue: number
  accountingTaxType: string | null
  isCompound: boolean
  reverseCharge: boolean
  reportingCategory: string | null
  components: TaxRateComponentCandidate[]
  matched: 'exact' | 'country_standard' | 'global' | 'fallback'
  warning: string | null
}

export type TaxRateComponentCandidate = {
  name: string
  rate: number
  compoundOnPrevious: boolean
  accountingTaxType: string | null
  sortOrder: number
}

export type TaxRateCandidate = {
  id: string
  name: string
  rate: number
  accountingTaxType: string | null
  countryCode: string | null
  taxCategory: TaxCategory
  usedFor: string
  isCompound: boolean
  reverseCharge: boolean
  reportingCategory: string | null
  components: TaxRateComponentCandidate[]
}

export type TaxRateOrderDefault = {
  id: string | null
  name: string | null
  rate: number
  accountingTaxType: string | null
  isCompound?: boolean
  reverseCharge?: boolean
  reportingCategory?: string | null
  components?: TaxRateComponentCandidate[]
}

/**
 * Returns true if a TaxRate row applies to the given usedFor filter.
 * SALES matches "SALES" or "BOTH"; PURCHASE matches "PURCHASE" or "BOTH".
 */
export function taxRateMatchesUsedFor(rowUsedFor: string, usedFor: TaxUsedFor): boolean {
  const uf = (rowUsedFor || 'BOTH').toUpperCase()
  if (uf === 'BOTH') return true
  if (usedFor === 'SALES') return uf === 'SALES'
  return uf === 'PURCHASE'
}

const effectiveRate = (row: TaxRateCandidate): number => effectiveTaxRateFromComponents(row.components) ?? Number(row.rate)
// Code-unit order, not localeCompare: the browser and the server must agree.
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
const describe = (row: TaxRateCandidate): string => `${row.name} ${Number((effectiveRate(row) * 100).toFixed(2))}%`

/**
 * One rate out of the rows that match the same step, never "the first in the list": the highest effective rate (components included), then name, then id.
 * The extra rates of a country are regional reductions (Azores, Canary Islands) and only the country is known here, so the highest is the mainland one.
 * `others` are the rows that would have charged or posted differently; an exact duplicate (same effective rate and tax type) is not one.
 */
function chooseRate(matches: TaxRateCandidate[]): { chosen: TaxRateCandidate; others: TaxRateCandidate[] } | null {
  const [chosen, ...rest] = [...matches].sort((a, b) => effectiveRate(b) - effectiveRate(a) || compareText(a.name, b.name) || compareText(a.id, b.id))
  if (!chosen) return null
  return { chosen, others: rest.filter((r) => effectiveRate(r) !== effectiveRate(chosen) || r.accountingTaxType !== chosen.accountingTaxType) }
}

function resolvedTaxRateFromCandidate(
  row: TaxRateCandidate,
  matched: ResolvedTaxRate['matched'],
  warnings: string[],
): ResolvedTaxRate {
  return {
    taxRateId: row.id,
    taxRateName: row.name,
    taxRateValue: effectiveRate(row),
    accountingTaxType: row.accountingTaxType,
    isCompound: row.isCompound,
    reverseCharge: row.reverseCharge,
    reportingCategory: row.reportingCategory,
    components: row.components,
    matched,
    warning: warnings.length > 0 ? warnings.join(' ') : null,
  }
}

/**
 * Canonical client/server-shared resolver algorithm: given the full list of
 * candidate TaxRate rows, pick the best one for (category, destCountry, usedFor)
 * by running the 4-step fallback chain described in the tax plan.
 *
 * Several rows at one step: see `chooseRate`.
 */
export function pickTaxRate(args: {
  productCategory: TaxCategory
  destinationCountry: string | null
  usedFor: TaxUsedFor
  rates: TaxRateCandidate[]
  orderDefault: TaxRateOrderDefault
}): ResolvedTaxRate {
  const { productCategory, usedFor, rates, orderDefault } = args
  const destCountry = args.destinationCountry ? args.destinationCountry.toLowerCase() : null

  const applicable = rates.filter((r) => taxRateMatchesUsedFor(r.usedFor, usedFor))

  const salesOrPurchase = usedFor.toLowerCase()
  const inCountry = (category: TaxCategory) => chooseRate(applicable.filter(
    (r) => r.countryCode != null && r.countryCode.toLowerCase() === destCountry && r.taxCategory === category,
  ))
  const tieWarnings = (pick: { chosen: TaxRateCandidate; others: TaxRateCandidate[] }, what: string): string[] =>
    pick.others.length === 0 ? [] : [`Several ${what} match ${destCountry ? destCountry.toUpperCase() : 'unknown country'}: ${describe(pick.chosen)} is used (also ${pick.others.map(describe).join(', ')}).`]

  // Step 1: exact (country + category)
  if (destCountry) {
    const exact = inCountry(productCategory)
    if (exact) {
      return resolvedTaxRateFromCandidate(exact.chosen, 'exact', tieWarnings(exact, `${salesOrPurchase} VAT rates`))
    }
  }

  // Step 2: country STANDARD — only if the product category is STANDARD
  if (destCountry && productCategory === 'STANDARD') {
    const countryStandard = inCountry('STANDARD')
    if (countryStandard) {
      return resolvedTaxRateFromCandidate(countryStandard.chosen, 'country_standard', tieWarnings(countryStandard, `${salesOrPurchase} VAT rates`))
    }
  }

  // Step 3: global rate for the category
  const global = chooseRate(applicable.filter((r) => r.countryCode == null && r.taxCategory === productCategory))
  if (global) {
    const warnings = tieWarnings(global, `general ${salesOrPurchase} VAT rates`)
    // A UK or EU destination is expected to have its own rate; outside them the general (0%) rate is the right one.
    if (isUkOrEuDestination(destCountry)) {
      const category = productCategory === 'STANDARD' ? '' : ` (${productCategory})`
      warnings.unshift(`No ${salesOrPurchase} VAT rate for ${destCountry!.toUpperCase()}${category}; the general rate ${describe(global.chosen)} is used.`)
    }
    return resolvedTaxRateFromCandidate(global.chosen, 'global', warnings)
  }

  // Step 4: order default — flagged
  const warning = `No configured ${usedFor.toLowerCase()} rate for ${destCountry ? destCountry.toUpperCase() : 'unknown country'} / ${productCategory}. Using order default.`
  return {
    taxRateId: orderDefault.id,
    taxRateName: orderDefault.name,
    taxRateValue: orderDefault.rate,
    accountingTaxType: orderDefault.accountingTaxType,
    isCompound: orderDefault.isCompound ?? false,
    reverseCharge: orderDefault.reverseCharge ?? false,
    reportingCategory: orderDefault.reportingCategory ?? null,
    components: orderDefault.components ?? [],
    matched: 'fallback',
    warning,
  }
}
