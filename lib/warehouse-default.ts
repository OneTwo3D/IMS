// Client-safe warehouse picker helpers shared by every screen that offers a warehouse list, so they all agree on the
// default selection and on the label. No server imports: usable from client components.

export type DefaultableWarehouse = { id: string; isDefault?: boolean | null; active?: boolean | null }

/** A warehouse counts as active unless it is explicitly inactive (lists read from the server are already active-only). */
function isActive(w: { active?: boolean | null }): boolean {
  return w.active !== false
}

/**
 * The warehouse a picker should preselect: the one flagged as the default if it is active, otherwise the first active
 * warehouse in list order, otherwise '' (nothing to select). `excludeId` skips one warehouse (for example the
 * transfer source when choosing the destination).
 */
export function defaultWarehouseId(
  warehouses: readonly DefaultableWarehouse[],
  excludeId?: string | null,
): string {
  const candidates = warehouses.filter((w) => isActive(w) && (excludeId == null || excludeId === '' || w.id !== excludeId))
  return (candidates.find((w) => w.isDefault === true) ?? candidates[0])?.id ?? ''
}

/** The one warehouse label format used on every screen: "CODE — Name". */
export function formatWarehouseLabel(w: { code: string; name: string }): string {
  return `${w.code} — ${w.name}`
}
