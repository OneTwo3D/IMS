/**
 * KEYSET WALK OVER A WOOCOMMERCE COLLECTION, ORDERED BY MODIFICATION TIME.
 *
 * Offset paging (`page=N`) over a collection that is being edited skips rows: a row already read that is edited
 * mid-walk is re-stamped to "now", moves to the END of a modified-ascending result and drops every later offset by
 * one, so the first row of the next page slides back onto a page already read and is never read. WP_Query also
 * orders `post_modified` with NO unique tiebreak, so rows sharing a modified second can be served in a different
 * order by different LIMIT/OFFSET queries and one is omitted. A keyset position has neither problem.
 *
 * Every request is `page=1` of `modified_after = <position>`, `orderby=modified`, `order=asc`. After a fully processed
 * page the position moves to the last row's GMT modified time minus an overlap. A row modified mid-walk gets a LATER
 * modified time, beyond the position, and is read later; the overlap re-reads the boundary. A page whose span cannot
 * move the position (a dense window, or a full page sharing one modified second) is read by offset INSIDE
 * (position, position + overlap), twice through, which is exhaustive by FILTER and independent of the sort.
 *
 * THE ONLY PROOF OF AN ENDING is an empty page; a short page is never taken as the end by itself.
 *
 * `position` is returned only when the rows were observed non-decreasing by modified time (within the skew allowance):
 * a store or plugin that overrides the order would otherwise carry `position` ahead of unread rows. An unordered walk
 * returns `position: null`, which the caller must treat as "no proven boundary" (no partial advance, hold, ERROR).
 *
 * Dates are sent with `dates_are_gmt=true` and values in GMT WITHOUT a zone suffix: a Z-suffixed value is converted to
 * site-local time first and then compared with the GMT column.
 *
 * Re-reading is safe only because the caller's import is idempotent (it upserts by SKU / external id).
 */

/** Rows per request. */
export const WC_KEYSET_PAGE_SIZE = 100

/**
 * How far the in-run position steps back from the last row's modified time. `orderby=modified` may sort by the
 * SITE-LOCAL modified field while the filter compares the GMT one, and the two orderings differ by up to an hour (and
 * repeat an hour across a DST rollback), so a page can end with an unseen row whose GMT time is up to that far before
 * the last row's.
 */
export const WC_KEYSET_OVERLAP_MS = 65 * 60 * 1000

/** GMT, second precision, NO zone suffix: what WooCommerce reads with `dates_are_gmt=true`. */
export function wcGmtParam(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, '')
}

export type KeysetWalkResult = {
  endedOnEmptyPage: boolean
  /** Requests made. */
  pages: number
  /** The proven boundary (epoch ms): every row modified at or before it was read. Null when unproven or the rows were not observed ascending. */
  position: number | null
  /** False when a row arrived out of ascending modified order (beyond the skew allowance) or carried no readable modified time: the sort cannot be trusted, so a position derived from it proves nothing, even for a walk that ended on an empty page. */
  ordered: boolean
  /** Set when the walk stopped on a fetch error or an unreadable page; the caller records it (and holds the cursor). */
  error: string | null
}

export type KeysetWalkOptions<T> = {
  /** Fixed query parameters (status, ...). `per_page`, `page`, `orderby`, `order`, `dates_are_gmt` and the modified bounds are set here. */
  baseParams: Record<string, string>
  /** The stored cursor (epoch ms), or null for a walk of the whole collection. */
  startPosition: number | null
  maxPages: number
  /** `total` is the store's own count of rows matching the query (`x-wp-total`), or null/0 when it did not say. */
  fetchPage: (params: Record<string, string>) => Promise<{ rows: T[] | null; error: string | null; total?: number | null }>
  getId: (row: T) => number | string
  /** The row's GMT modified time as epoch ms, or null when absent or unreadable. */
  getModified: (row: T) => number | null
  /** Handle a row not already handled in this run at this modified time. Throwing aborts the walk. */
  handle: (row: T) => Promise<void>
  /** Called before each request with the 1-based request number. */
  onRequest?: (request: number) => Promise<void> | void
  /** Called after a page's rows are all handled. */
  onPage?: (rows: T[]) => Promise<void> | void
}

/**
 * Passes through one window at most. Rows tied on a modified second can come back in a different order for different LIMIT/OFFSET
 * queries, so a pass can omit a tied row that another returns twice. Two passes are the floor; past that a window is read again only while
 * the distinct rows seen are fewer than the store's own count for it (`x-wp-total`).
 */
export const WC_KEYSET_MAX_WINDOW_PASSES = 8

type Window = { start: number; end: number; pass: number; page: number; proof?: boolean; seen: Set<number | string>; total: number | null }

export async function walkWcModifiedKeyset<T>(opts: KeysetWalkOptions<T>): Promise<KeysetWalkResult> {
  const seenModified = new Map<number | string, number>()
  let position: number | null = opts.startPosition !== null && Number.isFinite(opts.startPosition) ? opts.startPosition : null
  let win = null as Window | null
  let pages = 0
  let endedOnEmptyPage = false
  let error: string | null = null
  // MONOTONICITY GUARD: any row older than the running maximum by more than the skew allowance (or with no readable
  // modified time) marks the walk unordered.
  let runningMax: number | null = null
  let observedAscending = true

  while (pages < opts.maxPages) {
    const params: Record<string, string> = {
      ...opts.baseParams,
      per_page: String(WC_KEYSET_PAGE_SIZE),
      orderby: 'modified',
      order: 'asc',
      dates_are_gmt: 'true',
    }
    if (win) {
      params.modified_after = wcGmtParam(win.start)
      // The PROOF read is page 2 of the very query that just returned a short page 1: no upper bound, so it asks the same question.
      if (!win.proof) params.modified_before = wcGmtParam(win.end)
      params.page = String(win.page)
    } else {
      if (position !== null) params.modified_after = wcGmtParam(position)
      params.page = '1'
    }

    await opts.onRequest?.(pages + 1)
    const fetched = await opts.fetchPage(params)
    pages++
    if (fetched.error) { error = fetched.error; break }
    const rows = fetched.rows ?? []

    if (rows.length === 0) {
      if (win) {
        if (win.proof) { endedOnEmptyPage = true; break }
        if (win.pass < 2) { win = { ...win, pass: win.pass + 1, page: 1 }; continue }
        // The store's count for the window says whether the passes were exhaustive: fewer distinct rows seen than it holds means tied rows
        // were dropped by differently-ordered pages, so read it again (a row edited out of the window only makes `seen` larger, never smaller).
        if (win.total !== null && win.seen.size < win.total) {
          if (win.pass < WC_KEYSET_MAX_WINDOW_PASSES) { win = { ...win, pass: win.pass + 1, page: 1 }; continue }
          error = `The WooCommerce read could not read every row of one modified window exhaustively (${win.seen.size} of ${win.total} seen after ${win.pass} passes), so the walk cannot advance safely`
          break
        }
        // The passes read the whole window: resume just inside its upper edge (a row stamped exactly at `end` was excluded by the bound).
        position = win.end - 1000
        win = null
        continue
      }
      endedOnEmptyPage = true
      break
    }

    if (win && !win.proof) {
      if (typeof fetched.total === 'number' && fetched.total > 0) win.total = fetched.total
      for (const row of rows) win.seen.add(opts.getId(row))
    }
    let lastModified: number | null = null
    for (const row of rows) {
      const modified = opts.getModified(row)
      if (modified === null) observedAscending = false
      else if (runningMax !== null && modified < runningMax - WC_KEYSET_OVERLAP_MS) observedAscending = false
      if (modified !== null && (runningMax === null || modified > runningMax)) runningMax = modified
      if (modified !== null && (lastModified === null || modified > lastModified)) lastModified = modified
      const id = opts.getId(row)
      const before = seenModified.get(id)
      // Already handled in this run at the same or a later modified time: not handled again.
      if (before !== undefined && modified !== null && modified <= before) continue
      seenModified.set(id, modified ?? Number.POSITIVE_INFINITY)
      await opts.handle(row)
    }
    await opts.onPage?.(rows)

    if (win) {
      // A PROOF read that was not empty (a store serving fewer rows than asked for, or a row that shifted in): the exhaustive window read takes over.
      win = win.proof
        ? { start: win.start, end: win.start + WC_KEYSET_OVERLAP_MS, pass: 1, page: 1, seen: new Set(), total: null }
        : { ...win, page: win.page + 1 }
      continue
    }
    if (lastModified === null) {
      error = 'The WooCommerce read returned a page whose rows carry no modified time, so the walk cannot advance safely'
      break
    }
    const candidate: number = lastModified - WC_KEYSET_OVERLAP_MS
    if (position === null || candidate > position) {
      position = candidate
    } else if (rows.length < WC_KEYSET_PAGE_SIZE) {
      // The tail: a short page that cannot move the position. It is NOT taken as the end by itself: page 2 of the same query must come back empty.
      win = { start: position, end: position + WC_KEYSET_OVERLAP_MS, pass: 1, page: 2, proof: true, seen: new Set(), total: null }
    } else {
      // No progress by timestamp on a FULL page: read the window (position, position + overlap) by offset, exhaustively by filter.
      win = { start: position, end: position + WC_KEYSET_OVERLAP_MS, pass: 1, page: 1, seen: new Set(), total: null }
    }
  }
  return { endedOnEmptyPage, pages, position: observedAscending ? position : null, ordered: observedAscending, error }
}
