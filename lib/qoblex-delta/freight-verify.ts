import { buildFreightCostLineRows, type FreightCostLineInput } from '@/lib/domain/purchasing/freight-cost-lines'
import { roundQuantity, toDecimal } from '@/lib/domain/math/decimal'
import type { FreightPlan } from './types'

type Stored = { toString(): string } | number | string

/** What the IMS holds for an order that already carries the freight PO's reference, as far as the check needs it. */
export interface ExistingFreightOrder {
  supplierName: string | null
  currency: string
  fxRateToBase: Stored
  landedCostMethod: string
  pricesIncludeVat: boolean
  taxRatePercent: Stored | null
  subtotalForeign: Stored
  subtotalBase: Stored
  taxForeign: Stored
  taxBase: Stored
  totalForeign: Stored
  totalBase: Stored
  directFreightForeign: Stored
  directFreightBase: Stored
  costLines: Array<{ description: string; amountForeign: Stored; amountBase: Stored; vatable: boolean; distributionMethod: string; kind: string | null; sortOrder: number }>
  /** The `method` of each landed-cost link to a goods PO. */
  linkMethods: string[]
}

/** The cost lines the sync hands to `createFreightPo`: the one definition, used to create the order and to check an existing one. */
export function freightCostLineInputs(plan: Pick<FreightPlan, 'costLines'>): FreightCostLineInput[] {
  return plan.costLines.map((l) => ({ description: l.description, amountForeign: l.amount, vatable: false, distributionMethod: 'BY_VALUE' }))
}

/** Both sides at the column's precision (Decimal(18,4), the FX rate Decimal(18,8)), compared as decimals: a double does not hold every digit of the column. */
function sameNumber(have: Stored, want: Stored, places: number): boolean {
  const a = toDecimal(have.toString())
  const b = toDecimal(want.toString())
  return a.isFinite() && b.isFinite() && roundQuantity(a, places).equals(roundQuantity(b, places))
}

/**
 * A resumed freight PO is accepted only when the order IMS already holds is the one the plan would create: same supplier, currency and exchange rate, the same
 * cost lines (description, amount, base amount, VAT flag, distribution method, in order), the same order totals and tax, and the same landed-cost method on the
 * order and its links. A manually created or edited order is never recorded as synced, because the landed cost it spreads would be wrong and later runs would skip it.
 * `wanted.fxRateToBase` is the table rate the sync would price the order at. Returns the first mismatch, naming the field, or null when the order matches.
 */
export function freightOrderMismatch(existing: ExistingFreightOrder, plan: Pick<FreightPlan, 'costLines'>, wanted: { supplierName: string; currency: string; fxRateToBase: number }): string | null {
  if ((existing.supplierName ?? '').trim().toLowerCase() !== wanted.supplierName.trim().toLowerCase()) return `supplier is ${JSON.stringify(existing.supplierName)}, the Qoblex order's is ${JSON.stringify(wanted.supplierName)}`
  if (existing.currency.trim().toUpperCase() !== wanted.currency.trim().toUpperCase()) return `currency is ${existing.currency}, the Qoblex order's is ${wanted.currency}`
  if (!sameNumber(existing.fxRateToBase, wanted.fxRateToBase, 8)) return `exchange rate is ${existing.fxRateToBase.toString()}, the sync's is ${wanted.fxRateToBase}`
  // What `createFreightPo` would store for this input: the same row builder.
  const built = buildFreightCostLineRows(freightCostLineInputs(plan), wanted.fxRateToBase, 0)
  const lines = [...existing.costLines].sort((a, b) => a.sortOrder - b.sortOrder)
  if (lines.length !== built.rows.length) return `cost lines: IMS has ${lines.length}, the plan has ${built.rows.length}`
  for (const [index, want] of built.rows.entries()) {
    const have = lines[index]
    const name = `cost line ${index + 1}`
    if (have.description.trim() !== want.description.trim()) return `${name} description is ${JSON.stringify(have.description)}, the plan's is ${JSON.stringify(want.description)}`
    if (!sameNumber(have.amountForeign, want.amountForeign, 4)) return `${name} amount is ${have.amountForeign.toString()}, the plan's is ${want.amountForeign.toString()}`
    if (!sameNumber(have.amountBase, want.amountBase, 4)) return `${name} base amount is ${have.amountBase.toString()}, the plan's is ${want.amountBase.toString()}`
    if (have.vatable !== want.vatable) return `${name} VAT flag is ${have.vatable}, the plan's is ${want.vatable}`
    if (have.distributionMethod !== want.distributionMethod) return `${name} distribution method is ${have.distributionMethod}, the plan's is ${want.distributionMethod}`
    if (have.kind !== null) return `${name} kind is ${have.kind}, the plan's has none`
  }
  if (existing.landedCostMethod !== 'BY_VALUE') return `landed-cost method is ${existing.landedCostMethod}, the sync's is BY_VALUE`
  const method = existing.linkMethods.find((m) => m !== built.rows[0]?.distributionMethod)
  if (method !== undefined) return `landed-cost link distribution method is ${method}, the plan's is ${built.rows[0]?.distributionMethod}`
  if (existing.pricesIncludeVat) return 'prices-include-VAT flag is set, the sync never sets it'
  if (existing.taxRatePercent !== null) return `VAT rate is ${existing.taxRatePercent.toString()}, the sync sets none`
  const totals = [
    ['subtotal', existing.subtotalForeign, built.subtotalForeign], ['base subtotal', existing.subtotalBase, built.subtotalBase],
    ['tax amount', existing.taxForeign, built.taxForeign], ['base tax amount', existing.taxBase, built.taxBase],
    ['total', existing.totalForeign, built.totalForeign], ['base total', existing.totalBase, built.totalBase],
    ['direct freight', existing.directFreightForeign, built.subtotalForeign], ['base direct freight', existing.directFreightBase, built.subtotalBase],
  ] as const
  for (const [label, have, want] of totals) {
    if (!sameNumber(have, want, 4)) return `${label} is ${have.toString()}, the plan's is ${want.toString()}`
  }
  return null
}
