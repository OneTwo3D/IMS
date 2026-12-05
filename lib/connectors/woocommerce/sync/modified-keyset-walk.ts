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
 * (position, position + overlap), twice through, with `orderby=id` (a unique key, so offsets are deterministic: tied rows cannot be
 * dropped the same way on every request, which `orderby=modified` allows). A window holding more than WC_KEYSET_WINDOW_MAX_ROWS rows
 * (by the store's own count) is halved until it is small, so a dense burst is paged through in many small windows rather than one that
 * cannot finish inside the page ceiling; each completed window is a proven position the caller can resume from.
 *
 * THE ONLY PROOF OF AN ENDING is an empty page; a short page is never taken as the end by itself.
 *
 * Rows with no readable modified time are handled but kept out of the ordering evidence and the position (reported as `unplaceable`).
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
  /** False when a row arrived out of ascending modified order (beyond the skew allowance): the sort cannot be trusted, so a position derived from it proves nothing, even for a walk that ended on an empty page. */
  ordered: boolean
  /** Ids of rows whose modified time was absent or unreadable: handled, but kept out of the ordering evidence and the position arithmetic. */
  unplaceable: Array<number | string>
  /** True when a whole keyset page carried no readable modified time: the walk stopped without an error and the caller should fall back to the plain full walk. */
  unplaceablePage: boolean
  /** Windows whose distinct rows seen stayed fewer than the store's count after the extra pass (rows edited out of a window explain it): informational only. */
  windowShortfalls: number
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

/** Passes through one window: one verified single-page pass, else two (a row edited out of the window mid-pass shifts offsets); a third only while the store's count (`x-wp-total`) says rows were missed. A sanity check, never an error. */
export const WC_KEYSET_MAX_WINDOW_PASSES = 3
/** A window the store counts more rows in than this is halved (down to WC_KEYSET_MIN_WINDOW_MS) before it is read. */
export const WC_KEYSET_WINDOW_MAX_ROWS = 1000
export const WC_KEYSET_MIN_WINDOW_MS = 2000

type Window = { start: number; end: number; pass: number; page: number; proof?: boolean; seen: Set<number | string>; total: number | null; changed?: boolean }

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
  const unplaceable = new Set<number | string>()
  let windowShortfalls = 0
  let unplaceablePage = false
  /** After a window that came back sparse, widen the next one toward the full overlap in proportion to how sparse it was (a burst is dense for a while, not for ever). */
  const widenAfter = (total: number | null) => {
    if (total !== null && total >= WC_KEYSET_WINDOW_MAX_ROWS / 4) return
    const factor = total === null ? 2 : Math.max(2, Math.min(64, Math.floor((WC_KEYSET_WINDOW_MAX_ROWS / 2) / Math.max(total, 1))))
    windowMs = Math.min(WC_KEYSET_OVERLAP_MS, windowMs * factor)
  }
  /** One bounded count request (per_page=1) over (start, end) in id order: what the store says the window holds, without fetching full pages. Null total = the store did not say. */
  const probe = async (start: number, end: number): Promise<{ total: number | null } | null> => {
    if (pages >= opts.maxPages) return null
    await opts.onRequest?.(pages + 1)
    const fetchedProbe = await opts.fetchPage({
      ...opts.baseParams, per_page: '1', page: '1', orderby: 'id', order: 'asc', dates_are_gmt: 'true',
      modified_after: wcGmtParam(start), modified_before: wcGmtParam(end),
    })
    pages++
    if (fetchedProbe.error) { error = fetchedProbe.error; return null }
    const total = typeof fetchedProbe.total === 'number' ? fetchedProbe.total : null
    // An empty answer with no count proves nothing (the header may be absent).
    return { total: total !== null && total > 0 ? total : (fetchedProbe.rows ?? []).length === 0 && total === 0 ? 0 : null }
  }
  // The width new windows start at: halved when a window proves too dense and kept for the rest of the run (a dense burst is dense for a while).
  let windowMs = WC_KEYSET_OVERLAP_MS

  while (pages < opts.maxPages) {
    const params: Record<string, string> = {
      ...opts.baseParams,
      per_page: String(WC_KEYSET_PAGE_SIZE),
      // INSIDE a window the sort is the unique id; the keyset reads (and the proof read) are in modified order.
      orderby: win && !win.proof ? 'id' : 'modified',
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
        if (win.pass < 2) {
          // CHEAP VERIFICATION INSTEAD OF A BLIND SECOND PASS: a row edited out of the window mid-pass shifts later offsets and drops one row. If the
          // store's count for the window is unchanged since it was probed and the pass saw exactly that many distinct rows, nothing left the window
          // and the pass was whole; one count request replaces a second full read. Any disagreement (or no count) takes the second pass.
          // ONLY A SINGLE-PAGE PASS QUALIFIES (`win.page === 2`: one non-empty page, one query, so no offset can have shifted between pages), and only
          // while no page reported a count different from the window's first probed one. A multi-page pass always takes the second pass: a row
          // trashed or edited out after page 1 shifts every later offset and drops one row, while leaving the counts and the seen ids looking whole.
          if (win.page === 2 && !win.changed && win.total !== null && win.seen.size === win.total) {
            const verify = await probe(win.start, win.end)
            if (verify === null) { if (error) break; win = { ...win, pass: 2, page: 1 }; continue }
            if (verify.total === win.total) {
              position = win.end - 1000
              widenAfter(win.total)
              win = null
              continue
            }
          }
          win = { ...win, pass: win.pass + 1, page: 1 }
          continue
        }
        // SANITY CHECK ONLY (the id order inside the window is what makes it exhaustive): the store's count says rows were missed, so read once more.
        if (win.total !== null && win.seen.size < win.total) {
          if (win.pass < WC_KEYSET_MAX_WINDOW_PASSES) { win = { ...win, pass: win.pass + 1, page: 1 }; continue }
          windowShortfalls++
        }
        // The passes read the whole window: resume just inside its upper edge (a row stamped exactly at `end` was excluded by the bound).
        position = win.end - 1000
        // A window that came back sparse: widen the next one back toward the full overlap (a burst is dense for a while, not for ever).
        widenAfter(win.total)
        win = null
        continue
      }
      endedOnEmptyPage = true
      break
    }

    if (win && !win.proof) {
      // The window's count is the FIRST one probed (or first page's); a later page that reports a different count marks the window as changed.
      if (typeof fetched.total === 'number' && fetched.total > 0) {
        if (win.total === null) win.total = fetched.total
        else if (fetched.total !== win.total) win.changed = true
      }
      for (const row of rows) win.seen.add(opts.getId(row))
    }
    const inWindowRead = win !== null && !win.proof
    let lastModified: number | null = null
    let firstModified: number | null = null
    for (const row of rows) {
      const modified = opts.getModified(row)
      if (modified === null) unplaceable.add(opts.getId(row))
      // Window rows are served in id order: they are no evidence about the modified order, and do not move the position.
      if (!inWindowRead) {
        if (modified !== null && runningMax !== null && modified < runningMax - WC_KEYSET_OVERLAP_MS) observedAscending = false
        if (modified !== null && (runningMax === null || modified > runningMax)) runningMax = modified
        if (modified !== null && (lastModified === null || modified > lastModified)) lastModified = modified
        if (modified !== null && (firstModified === null || modified < firstModified)) firstModified = modified
      }
      const id = opts.getId(row)
      const before = seenModified.get(id)
      // Already handled in this run at the same or a later modified time: not handled again.
      if (before !== undefined && (modified === null || modified <= before)) continue
      seenModified.set(id, modified ?? Number.POSITIVE_INFINITY)
      await opts.handle(row)
    }
    await opts.onPage?.(rows)

    if (win) {
      // A PROOF read that was not empty (a store serving fewer rows than asked for, or a row that shifted in): the exhaustive window read takes over.
      win = win.proof
        ? { start: win.start, end: win.start + windowMs, pass: 1, page: 1, seen: new Set(), total: null }
        : { ...win, page: win.page + 1 }
      continue
    }
    if (lastModified === null) {
      // No row of a whole page can place the position: the caller falls back to the plain full walk (handled, not an error).
      unplaceablePage = true
      break
    }
    const candidate: number = lastModified - WC_KEYSET_OVERLAP_MS
    if (position === null || candidate > position) {
      position = candidate
    } else if (rows.length < WC_KEYSET_PAGE_SIZE) {
      // The tail: a short page that cannot move the position. It is NOT taken as the end by itself: page 2 of the same query must come back empty.
      win = { start: position, end: position + windowMs, pass: 1, page: 2, proof: true, seen: new Set(), total: null }
    } else {
      // No progress by timestamp on a FULL page: read the window by id offsets, which is exhaustive by FILTER whatever order the store served.
      // Empty time is skipped only when PROVEN empty (one bounded per_page=1 request over (position, oldest row served) that the store answers
      // with a count of 0): the served order is not trusted to be GMT order, so "the oldest row on this page" proves nothing by itself.
      let windowStart: number = position
      if (firstModified !== null && firstModified - 1000 > position) {
        const gap = await probe(position, firstModified)
        if (gap === null) break
        if (gap.total === 0) windowStart = firstModified - 1000
      }
      // The window is sized by a count probe (not by fetching and discarding full pages): halve while the store counts too many rows in it.
      let windowEnd = windowStart + windowMs
      let windowTotal: number | null = null
      let probeFailed = false
      for (;;) {
        const counted = await probe(windowStart, windowEnd)
        if (counted === null) { probeFailed = true; break }
        windowTotal = counted.total
        if (counted.total !== null && counted.total > WC_KEYSET_WINDOW_MAX_ROWS && windowEnd - windowStart > WC_KEYSET_MIN_WINDOW_MS) {
          // Sized from the density the count shows (aiming at half the row cap), not by blind halving: a few probes reach the right width.
          windowMs = Math.max(WC_KEYSET_MIN_WINDOW_MS, Math.min(Math.floor((windowEnd - windowStart) / 2), Math.floor((windowEnd - windowStart) * (WC_KEYSET_WINDOW_MAX_ROWS / 2) / counted.total)))
          windowEnd = windowStart + windowMs
          continue
        }
        break
      }
      if (probeFailed) break
      if (windowTotal === 0) {
        // Proven empty: nothing to read, resume just inside its upper edge.
        position = windowEnd - 1000
        widenAfter(0)
      } else {
        win = { start: windowStart, end: windowEnd, pass: 1, page: 1, seen: new Set(), total: windowTotal }
      }
    }
  }
  return { endedOnEmptyPage, pages, position: observedAscending ? position : null, ordered: observedAscending, unplaceable: [...unplaceable], unplaceablePage, windowShortfalls, error }
}
