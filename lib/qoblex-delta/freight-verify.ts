import type { FreightPlan } from './types'

/** What the IMS holds for an order that already carries the freight PO's reference, as far as the check needs it. */
export interface ExistingFreightOrder {
  supplierName: string | null
  currency: string
  costLines: Array<{ description: string; amountForeign: { toString(): string } | number | string; sortOrder: number }>
}

/**
 * A resumed freight PO is accepted only when the order IMS already holds is the one the plan would create: same supplier, same currency and the same cost lines
 * (description and amount, in order). A manually created or edited order is never recorded as synced, because the landed cost it spreads would be wrong and later runs would skip it.
 * Returns the first mismatch, naming the field, or null when the order matches.
 */
export function freightOrderMismatch(existing: ExistingFreightOrder, plan: Pick<FreightPlan, 'costLines'>, wanted: { supplierName: string; currency: string }): string | null {
  if ((existing.supplierName ?? '').trim().toLowerCase() !== wanted.supplierName.trim().toLowerCase()) return `supplier is ${JSON.stringify(existing.supplierName)}, the Qoblex order's is ${JSON.stringify(wanted.supplierName)}`
  if (existing.currency.trim().toUpperCase() !== wanted.currency.trim().toUpperCase()) return `currency is ${existing.currency}, the Qoblex order's is ${wanted.currency}`
  const lines = [...existing.costLines].sort((a, b) => a.sortOrder - b.sortOrder)
  if (lines.length !== plan.costLines.length) return `cost lines: IMS has ${lines.length}, the plan has ${plan.costLines.length}`
  for (const [index, want] of plan.costLines.entries()) {
    const have = lines[index]
    if (have.description.trim() !== want.description.trim()) return `cost line ${index + 1} description is ${JSON.stringify(have.description)}, the plan's is ${JSON.stringify(want.description)}`
    const amount = Number(have.amountForeign.toString())
    if (!Number.isFinite(amount) || Math.abs(amount - want.amount) >= 0.00005) return `cost line ${index + 1} amount is ${have.amountForeign.toString()}, the plan's is ${want.amount}`
  }
  return null
}
