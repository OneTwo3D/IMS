import { db } from '@/lib/db'
import type { Prisma, TaxCategory } from '@/app/generated/prisma/client'
import { pickTaxRate, type ResolvedTaxRate, type TaxRateCandidate, type TaxRateOrderDefault, type TaxUsedFor } from '@/lib/tax/pick-tax-rate'
import { EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE, takesExportZeroRate } from '@/lib/tax/export-shipping-zero-rate'
import { effectiveTaxRateFromComponents } from '@/lib/tax/tax-rate-components'

export { pickTaxRate, taxRateMatchesUsedFor } from '@/lib/tax/pick-tax-rate'
export type { ResolvedTaxRate, TaxRateCandidate, TaxRateComponentCandidate, TaxRateOrderDefault, TaxUsedFor } from '@/lib/tax/pick-tax-rate'

export const taxRateProfileSelect = {
  id: true,
  name: true,
  rate: true,
  accountingTaxType: true,
  isCompound: true,
  reverseCharge: true,
  reportingCategory: true,
  components: {
    where: { active: true },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    select: {
      name: true,
      rate: true,
      compoundOnPrevious: true,
      accountingTaxType: true,
      sortOrder: true,
    },
  },
} satisfies Prisma.TaxRateSelect

type TaxRateProfileRow = Prisma.TaxRateGetPayload<{ select: typeof taxRateProfileSelect }>

export function resolvedTaxRateFromProfile(
  row: TaxRateProfileRow,
  matched: ResolvedTaxRate['matched'],
): ResolvedTaxRate {
  const components = row.components.map((component) => ({
    name: component.name,
    rate: Number(component.rate),
    compoundOnPrevious: component.compoundOnPrevious,
    accountingTaxType: component.accountingTaxType,
    sortOrder: component.sortOrder,
  }))
  return {
    taxRateId: row.id,
    taxRateName: row.name,
    taxRateValue: effectiveTaxRateFromComponents(components) ?? Number(row.rate),
    accountingTaxType: row.accountingTaxType,
    isCompound: row.isCompound,
    reverseCharge: row.reverseCharge,
    reportingCategory: row.reportingCategory,
    components,
    matched,
    warning: null,
  }
}

/**
 * Batch resolver: for a set of lines (each with productId and productCategory),
 * resolve all rates in one DB round trip, returning a Map keyed by line id.
 *
 * Loads *all* active rates that could match any line's category for the
 * given country + usedFor combination, then runs pickTaxRate for each line
 * against that in-memory list.
 */
export async function resolveLineTaxRateBatch<L extends { id: string; productCategory: TaxCategory }>(
  lines: L[],
  ctx: {
    destinationCountry: string | null
    usedFor: TaxUsedFor
    orderDefault: TaxRateOrderDefault
  },
  // A caller INSIDE a transaction passes its `tx`: reading through the pooled client from in there needs a second connection.
  client: Pick<typeof db, 'taxRate'> = db,
): Promise<Map<string, ResolvedTaxRate>> {
  const result = new Map<string, ResolvedTaxRate>()
  if (lines.length === 0) return result

  const { destinationCountry, usedFor, orderDefault } = ctx
  const usedForIn =
    usedFor === 'SALES' ? ['SALES', 'BOTH'] : ['PURCHASE', 'BOTH']

  const distinctCategories = Array.from(new Set(lines.map((l) => l.productCategory)))
  const categoriesWithStandard = Array.from(new Set<TaxCategory>([...distinctCategories, 'STANDARD']))

  const rows = await client.taxRate.findMany({
    where: {
      active: true,
      usedFor: { in: usedForIn },
      OR: [
        destinationCountry
          ? {
              // Whatever the case of either side: a company stored as 'GB' must find a rate stored as 'gb'. pickTaxRate compares the same way.
              countryCode: { equals: destinationCountry, mode: 'insensitive' as const },
              taxCategory: { in: categoriesWithStandard },
            }
          : undefined,
        { countryCode: null, taxCategory: { in: distinctCategories } },
        // For an export (pickTaxRate): the zero-rated output rates it falls to, whatever their country or category, and EVERY rate of the destination, so a country with a taxed rate of its own is seen.
        usedFor === 'SALES' && takesExportZeroRate(destinationCountry)
          ? { accountingTaxType: EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE, reverseCharge: false }
          : undefined,
        usedFor === 'SALES' && takesExportZeroRate(destinationCountry)
          ? { countryCode: { equals: destinationCountry!, mode: 'insensitive' as const } }
          : undefined,
      ].filter(Boolean) as Array<Record<string, unknown>>,
    },
    // pickTaxRate does not depend on the order; this keeps the rows the same from one read to the next.
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      name: true,
      rate: true,
      accountingTaxType: true,
      countryCode: true,
      taxCategory: true,
      usedFor: true,
      isCompound: true,
      reverseCharge: true,
      reportingCategory: true,
      components: {
        where: { active: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: {
          name: true,
          rate: true,
          compoundOnPrevious: true,
          accountingTaxType: true,
          sortOrder: true,
        },
      },
    },
  })

  const rates: TaxRateCandidate[] = rows.map((r) => ({
    id: r.id,
    name: r.name,
    rate: Number(r.rate),
    accountingTaxType: r.accountingTaxType,
    countryCode: r.countryCode,
    taxCategory: r.taxCategory,
    usedFor: r.usedFor,
    isCompound: r.isCompound,
    reverseCharge: r.reverseCharge,
    reportingCategory: r.reportingCategory,
    components: r.components.map((component) => ({
      name: component.name,
      rate: Number(component.rate),
      compoundOnPrevious: component.compoundOnPrevious,
      accountingTaxType: component.accountingTaxType,
      sortOrder: component.sortOrder,
    })),
  }))

  const cache = new Map<TaxCategory, ResolvedTaxRate>()
  for (const line of lines) {
    const cached = cache.get(line.productCategory)
    if (cached) {
      result.set(line.id, cached)
      continue
    }
    const resolved = pickTaxRate({
      productCategory: line.productCategory,
      destinationCountry,
      usedFor,
      rates,
      orderDefault,
    })
    cache.set(line.productCategory, resolved)
    result.set(line.id, resolved)
  }
  return result
}
