// Pure helpers for counting on the warehouse floor (stock counts screen): status wording, scan/search matching and the local
// "unsaved counts" draft. Client-safe: no database, no Prisma, no node:* imports.

export type StockCountStatusValue = 'DRAFT' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED'

/** What a person sees instead of the raw status code. */
export const STOCK_COUNT_STATUS_LABEL: Record<StockCountStatusValue, string> = {
  DRAFT: 'Not started',
  IN_PROGRESS: 'Counting in progress',
  COMPLETED: 'Posted',
  CANCELLED: 'Cancelled',
}

export function stockCountStatusLabel(status: StockCountStatusValue): string {
  return STOCK_COUNT_STATUS_LABEL[status] ?? status
}

export type SearchableLine = { id: string; sku: string; productName?: string | null; barcode?: string | null }

/**
 * The line a scan or search entry points at. A scanner types the code and presses Enter, so an exact SKU match (case-insensitive,
 * ignoring surrounding whitespace) or exact barcode always wins; otherwise a single partial match on SKU or product name counts. Several partial
 * matches are ambiguous: returns null with the number of candidates, so the screen can ask the person to narrow it down.
 */
export function findLineForScan(lines: readonly SearchableLine[], query: string): { line: SearchableLine | null; matches: number } {
  const q = query.trim().toLowerCase()
  if (q === '') return { line: null, matches: 0 }
  const exact = lines.filter((l) => l.sku.trim().toLowerCase() === q || (l.barcode ?? '').trim().toLowerCase() === q)
  if (exact.length === 1) return { line: exact[0]!, matches: 1 }
  if (exact.length > 1) return { line: null, matches: exact.length }
  const partial = lines.filter((l) => l.sku.toLowerCase().includes(q) || (l.productName ?? '').toLowerCase().includes(q))
  return partial.length === 1 ? { line: partial[0]!, matches: 1 } : { line: null, matches: partial.length }
}

/** Unsaved counts kept in the browser, per count, so a refresh or back navigation does not lose typed figures. */
export const COUNT_DRAFT_KEY_PREFIX = 'ims.stockCount.unsavedCounts.'

export function countDraftKey(countId: string): string {
  return `${COUNT_DRAFT_KEY_PREFIX}${countId}`
}

/** What is typed differs from what is saved on the server: only those entries are worth keeping. Keys are line ids. */
export function unsavedCountEntries(
  typed: Readonly<Record<string, string>>,
  saved: ReadonlyArray<{ id: string; countedQty: number | null }>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const l of saved) {
    const raw = typed[l.id] ?? ''
    const savedRaw = l.countedQty == null ? '' : String(l.countedQty)
    if (raw !== savedRaw) out[l.id] = raw
  }
  return out
}

export function serialiseCountDraft(entries: Readonly<Record<string, string>>): string | null {
  return Object.keys(entries).length === 0 ? null : JSON.stringify({ v: 1, entries })
}

/**
 * Read a stored draft back. Defensive: anything malformed gives {}. Entries for lines no longer on the count are dropped, and an entry
 * equal to the saved figure is dropped (it was saved from another tab or device meanwhile).
 */
export function parseCountDraft(
  stored: string | null,
  saved: ReadonlyArray<{ id: string; countedQty: number | null }>,
): Record<string, string> {
  if (!stored) return {}
  let parsed: unknown
  try { parsed = JSON.parse(stored) } catch { return {} }
  if (!parsed || typeof parsed !== 'object') return {}
  const entries = (parsed as { v?: unknown; entries?: unknown }).entries
  if (!entries || typeof entries !== 'object') return {}
  const known = new Map(saved.map((l) => [l.id, l.countedQty == null ? '' : String(l.countedQty)]))
  const out: Record<string, string> = {}
  for (const [id, raw] of Object.entries(entries as Record<string, unknown>)) {
    if (typeof raw !== 'string' || !known.has(id) || known.get(id) === raw) continue
    out[id] = raw
  }
  return out
}
