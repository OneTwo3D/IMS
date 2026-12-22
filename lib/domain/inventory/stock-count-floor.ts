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

export const STOCK_COUNT_KIND_LABEL: Record<'ROLLING' | 'WHOLE' | 'CHOSEN', string> = {
  ROLLING: 'Rolling',
  WHOLE: 'Whole location',
  CHOSEN: 'Prepared',
}

/** An open count with every line counted: somebody can now check and post it. */
export function isReadyToCheck(count: { status: StockCountStatusValue; lineCount: number; countedCount: number }): boolean {
  return (count.status === 'DRAFT' || count.status === 'IN_PROGRESS') && count.lineCount > 0 && count.countedCount === count.lineCount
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

type SavedFigure = { id: string; countedQty: number | null }

/** The text a saved figure shows as in the input. */
export function figureText(countedQty: number | null): string {
  return countedQty == null ? '' : String(countedQty)
}

/** Whether two typed figures are the same count, at the 4 decimals a count is stored with. */
export function sameFigure(a: string, b: string): boolean {
  if (a === b) return true
  return a !== '' && b !== '' && Number(a).toFixed(4) === Number(b).toFixed(4)
}

/**
 * What the page holds per line: what is typed, and the saved figure it was typed over (`base`). The two are kept together so
 * that only a line the person changed is sent, and the server can tell whether that line is still the one they were looking at.
 */
export type CountFields = { typed: Record<string, string>; base: Record<string, string> }

export function initialCountFields(lines: ReadonlyArray<SavedFigure>): CountFields {
  const base = Object.fromEntries(lines.map((l) => [l.id, figureText(l.countedQty)]))
  return { typed: { ...base }, base }
}

/**
 * Take in fresh saved figures. A line whose saved figure did not move keeps what is typed. A line whose saved figure moved
 * shows the saved one; `replaced` names those where something typed and not saved was dropped for it.
 */
export function resyncCountFields(fields: CountFields, lines: ReadonlyArray<SavedFigure>): { fields: CountFields; replaced: string[] } {
  const next: CountFields = { typed: {}, base: {} }
  const replaced: string[] = []
  for (const l of lines) {
    const saved = figureText(l.countedQty)
    const base = fields.base[l.id]
    const typed = fields.typed[l.id] ?? ''
    if (base === saved) {
      next.typed[l.id] = typed
    } else {
      next.typed[l.id] = saved
      if (base !== undefined && !sameFigure(typed, base) && !sameFigure(typed, saved)) replaced.push(l.id)
    }
    next.base[l.id] = saved
  }
  return { fields: next, replaced }
}

/** The lines the person changed, each with the figure the page loaded: what Save counts, Reconcile and Authorise send. */
export function changedCountLines(fields: CountFields, lines: ReadonlyArray<{ id: string }>): Array<{ lineId: string; countedQty: number | null; loadedQty: number | null }> {
  const figure = (raw: string) => (raw === '' ? null : Number(raw))
  return lines.flatMap((l) => {
    const typed = fields.typed[l.id] ?? ''
    const base = fields.base[l.id] ?? ''
    return sameFigure(typed, base) ? [] : [{ lineId: l.id, countedQty: figure(typed), loadedQty: figure(base) }]
  })
}

/** Unsaved counts kept in the browser, per count, so a refresh or back navigation does not lose typed figures. */
export const COUNT_DRAFT_KEY_PREFIX = 'ims.stockCount.unsavedCounts.'

export function countDraftKey(countId: string): string {
  return `${COUNT_DRAFT_KEY_PREFIX}${countId}`
}

/** A typed figure and the saved one it was typed over. */
export type CountDraftEntry = { typed: string; base: string }

/** Only what the person changed is worth keeping. Keys are line ids. */
export function unsavedCountEntries(fields: CountFields, lines: ReadonlyArray<{ id: string }>): Record<string, CountDraftEntry> {
  const out: Record<string, CountDraftEntry> = {}
  for (const l of lines) {
    const typed = fields.typed[l.id] ?? ''
    const base = fields.base[l.id] ?? ''
    if (!sameFigure(typed, base)) out[l.id] = { typed, base }
  }
  return out
}

export function serialiseCountDraft(entries: Readonly<Record<string, CountDraftEntry>>): string | null {
  return Object.keys(entries).length === 0 ? null : JSON.stringify({ v: 2, entries })
}

/**
 * Read a stored draft back. Defensive: anything malformed gives nothing. Entries for lines no longer on the count are dropped, and
 * an entry equal to the saved figure is dropped (it was saved meanwhile). An entry typed over a figure that is no longer the saved
 * one (the scanner or another tab counted the line since) is NOT restored, and is named in `dropped`. An entry stored before
 * the base figure was kept (a plain string) counts as typed over a blank line.
 */
export function parseCountDraft(stored: string | null, saved: ReadonlyArray<SavedFigure>): { restored: Record<string, string>; dropped: string[] } {
  const none = { restored: {}, dropped: [] }
  if (!stored) return none
  let parsed: unknown
  try { parsed = JSON.parse(stored) } catch { return none }
  if (!parsed || typeof parsed !== 'object') return none
  const entries = (parsed as { v?: unknown; entries?: unknown }).entries
  if (!entries || typeof entries !== 'object') return none
  const known = new Map(saved.map((l) => [l.id, figureText(l.countedQty)]))
  const restored: Record<string, string> = {}
  const dropped: string[] = []
  for (const [id, value] of Object.entries(entries as Record<string, unknown>)) {
    const entry = typeof value === 'string'
      ? { typed: value, base: '' }
      : value && typeof value === 'object' ? (value as { typed?: unknown; base?: unknown }) : null
    if (!entry || typeof entry.typed !== 'string' || typeof entry.base !== 'string') continue
    const now = known.get(id)
    if (now === undefined || sameFigure(entry.typed, now)) continue
    if (sameFigure(entry.base, now)) restored[id] = entry.typed
    else dropped.push(id)
  }
  return { restored, dropped }
}
