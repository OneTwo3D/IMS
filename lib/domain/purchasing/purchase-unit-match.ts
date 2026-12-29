/** PURE: how a purchase unit named outside the order form (the Qoblex copy, the purchase-order import) is matched to an IMS purchase unit, and how unit names are compared. */

/** Unit names are compared trimmed and whatever their letter case. */
export const purchaseUnitNameKey = (name: string): string => name.trim().toLowerCase()

export interface MatchablePurchaseUnit { id: string; name: string; conversionFactor: { toString(): string } | number }

/**
 * The one ACTIVE unit of that name, when it holds `factor` pieces; otherwise why it cannot be used. `factor` null skips the size check (an imported file that states none).
 * `active` is the list of active units only.
 */
export function matchPurchaseUnit(name: string, factor: number | null, active: readonly MatchablePurchaseUnit[]): { id: string; factor: number } | { error: string } {
  const quoted = JSON.stringify(name.trim())
  const matches = active.filter((u) => purchaseUnitNameKey(u.name) === purchaseUnitNameKey(name))
  if (matches.length === 0) return { error: `IMS has no active purchase unit named ${quoted}: add it under Settings > Purchasing` }
  if (matches.length > 1) return { error: `IMS has ${matches.length} active purchase units named ${quoted}: keep one under Settings > Purchasing` }
  const have = Number(matches[0].conversionFactor.toString())
  if (factor !== null && have !== factor) return { error: `the IMS purchase unit ${quoted} holds ${have} and it should hold ${factor}` }
  return { id: matches[0].id, factor: have }
}
