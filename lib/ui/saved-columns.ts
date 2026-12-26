// Where each table's column choice is kept, and how it is read back. The choice is per browser: it is written to
// localStorage and copied into a cookie of the same name, so the server can render the chosen columns itself.

export const SAVED_COLUMNS_KEYS = {
  purchaseOrders: 'po-list-cols',
  purchaseOrderLines: 'po-detail-cols',
  salesOrders: 'so-list-cols',
  customers: 'customer-list-cols',
  products: 'ims-product-table-cols',
  ppReport: 'pp-report-cols',
  returnCases: 'rma-list-cols',
} as const

export type SavedColumnsKey = (typeof SAVED_COLUMNS_KEYS)[keyof typeof SAVED_COLUMNS_KEYS]

export function savedColumnsCookieName(key: SavedColumnsKey): string {
  return `ims-cols.${key}`
}

/** A stored list of visible columns. Unknown keys are dropped; nothing readable left means the fallback. */
export function parseColumnList<K extends string>(raw: string | null, valid: readonly K[], fallback: K[]): K[] {
  if (raw == null) return fallback
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return fallback
    const filtered = parsed.filter((k): k is K => valid.includes(k as K))
    return filtered.length > 0 ? filtered : fallback
  } catch {
    return fallback
  }
}

/**
 * Resolve which list columns are visible: the defaults, overlaid with whatever the
 * user stored. Overlaying (rather than trusting the stored object) keeps a
 * partial or older preference from hiding every column it does not mention.
 */
export function resolveColumnVisibility<K extends string>(
  defaults: Record<K, boolean>,
  stored: string | null,
): Record<K, boolean> {
  if (!stored) return { ...defaults }
  try {
    // null, numbers and arrays carry none of the keys, so they fall through to the defaults.
    const parsed: unknown = JSON.parse(stored)
    const next = { ...defaults }
    for (const key of Object.keys(defaults) as K[]) {
      const value = (parsed as Record<string, unknown> | null)?.[key]
      if (typeof value === 'boolean') next[key] = value
    }
    return next
  } catch {
    return { ...defaults }
  }
}
