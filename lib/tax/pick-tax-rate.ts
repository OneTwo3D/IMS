import type { TaxCategory } from '@/app/generated/prisma/client'
import { EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE, expectsOwnSalesVatRate, isRecognisedCountry, pickExportZeroRateFor, takesExportZeroRate } from '@/lib/tax/export-shipping-zero-rate'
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

const hasType = (row: TaxRateCandidate): boolean => (row.accountingTaxType ?? '').trim() !== ''
/** Between equal effective rates: not reverse-charge first, then one with an accounting type, then name, then id. */
const compareEqualRates = (a: TaxRateCandidate, b: TaxRateCandidate): number =>
  Number(a.reverseCharge) - Number(b.reverseCharge) || Number(hasType(b)) - Number(hasType(a)) || compareText(a.name, b.name) || compareText(a.id, b.id)
const isZeroRatedOutput = (row: TaxRateCandidate): boolean => effectiveRate(row) === 0 && row.accountingTaxType === EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE

/**
 * One rate out of the rows that match the same step, never "the first in the list".
 *  - 'country': the HIGHEST effective rate (components included). The extra rates of a country are regional reductions (Azores, Canary Islands) and only the country is known here, so the highest is the mainland one.
 *  - 'general' (no country): the LOWEST. These rates catch the destinations with no rate of their own, exports above all; among 0% rates ZERORATEDOUTPUT first.
 * `others` are the rows that would have charged or posted differently; an exact duplicate (same effective rate, tax type and reverse charge) is not one.
 */
function chooseRate(matches: TaxRateCandidate[], step: 'country' | 'general'): { chosen: TaxRateCandidate; others: TaxRateCandidate[] } | null {
  const [chosen, ...rest] = [...matches].sort((a, b) => step === 'country'
    ? effectiveRate(b) - effectiveRate(a) || compareEqualRates(a, b)
    : effectiveRate(a) - effectiveRate(b) || Number(isZeroRatedOutput(b)) - Number(isZeroRatedOutput(a)) || compareEqualRates(a, b))
  if (!chosen) return null
  return { chosen, others: rest.filter((r) => effectiveRate(r) !== effectiveRate(chosen) || r.accountingTaxType !== chosen.accountingTaxType || r.reverseCharge !== chosen.reverseCharge) }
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
 *
 * EXPORTS (`withExportZeroRate`): a sales line to a destination outside UK VAT and the EU that ends on a general or order-default 0% rate which is not zero-rated output takes the zero-rated output rate instead.
 */
export function pickTaxRate(args: PickTaxRateArgs): ResolvedTaxRate {
  return withExportZeroRate(args, pickBySteps(args))
}

type PickTaxRateArgs = {
  productCategory: TaxCategory
  destinationCountry: string | null
  usedFor: TaxUsedFor
  rates: TaxRateCandidate[]
  orderDefault: TaxRateOrderDefault
}

/**
 * The general 0% "No VAT" rate cannot be sent on a goods line, so an export takes the store's zero-rated output rate (the one untaxed export shipping takes, `pickExportZeroRate`), wherever that rate's own country and category.
 * Left alone: a rate above 0%, a reverse-charge rate, a purchase, an EXEMPT product, a destination with a sales rate of its own above 0% in any category (or whose own rate matched), and everything when there is no zero-rated output rate.
 */
function withExportZeroRate(args: PickTaxRateArgs, resolved: ResolvedTaxRate): ResolvedTaxRate {
  if (args.usedFor !== 'SALES' || args.productCategory === 'EXEMPT' || !takesExportZeroRate(args.destinationCountry)) return resolved
  if (resolved.matched !== 'global' && resolved.matched !== 'fallback') return resolved
  if (resolved.taxRateValue !== 0 || resolved.reverseCharge || resolved.accountingTaxType === EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE) return resolved
  const picked = pickExportZeroRateFor(args.destinationCountry, args.rates
    .map((row) => ({ row, id: row.id, rate: effectiveRate(row), accountingTaxType: row.accountingTaxType, reverseCharge: row.reverseCharge, countryCode: row.countryCode, usedFor: row.usedFor, active: true })))
  return picked ? resolvedTaxRateFromCandidate(picked.row, 'global', []) : resolved
}

function pickBySteps(args: PickTaxRateArgs): ResolvedTaxRate {
  const { productCategory, usedFor, rates, orderDefault } = args
  const destCountry = args.destinationCountry ? args.destinationCountry.toLowerCase() : null

  const applicable = rates.filter((r) => taxRateMatchesUsedFor(r.usedFor, usedFor))

  const salesOrPurchase = usedFor.toLowerCase()
  const inCountry = (category: TaxCategory) => chooseRate(applicable.filter(
    (r) => r.countryCode != null && r.countryCode.toLowerCase() === destCountry && r.taxCategory === category,
  ), 'country')
  // A ZERO or EXEMPT product on a 0% rate is as intended, whatever else matched.
  const zeroAsIntended = (row: TaxRateCandidate): boolean => (productCategory === 'ZERO' || productCategory === 'EXEMPT') && effectiveRate(row) === 0
  const tieWarnings = (pick: { chosen: TaxRateCandidate; others: TaxRateCandidate[] }, what: string): string[] =>
    pick.others.length === 0 || zeroAsIntended(pick.chosen) ? [] : [`Several ${what} match ${destCountry ? destCountry.toUpperCase() : 'unknown country'}: ${describe(pick.chosen)} is used (also ${pick.others.map(describe).join(', ')}).`]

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
  const global = chooseRate(applicable.filter((r) => r.countryCode == null && r.taxCategory === productCategory), 'general')
  if (global) {
    // A UK or EU destination is expected to have its own rate. Elsewhere the general rate is the right one and nothing is said, so a run of exports writes no entries.
    // With no usable country there is nothing to expect, but a choice between general rates is still named.
    const expectsOwn = expectsOwnSalesVatRate(destCountry)
    const elsewhere = !expectsOwn && /^[a-z]{2}$/.test(destCountry ?? '')
    const warnings = elsewhere ? [] : tieWarnings(global, `general ${salesOrPurchase} VAT rates`)
    if (destCountry && !isRecognisedCountry(destCountry)) {
      warnings.unshift(`Destination country "${args.destinationCountry}" is not a recognised country code or name; the general rate ${describe(global.chosen)} is used.`)
    } else if (expectsOwn && !zeroAsIntended(global.chosen)) {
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
