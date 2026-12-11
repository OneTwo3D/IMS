/**
 * A READ-ONLY client for the Qoblex public API (https://api.qoblex.com, paths under /v1), used only by `first-load:qoblex-snapshot`.
 *
 * READ-ONLY IN CODE, not by habit: the only public operation is `get`, the one function that sends a request refuses every method but GET before
 * anything leaves the process (`QoblexReadOnlyError`), and the transport's per-hop gate refuses a non-GET hop again, so a redirect cannot turn a read
 * into anything else. Nothing here can create, change or delete a record in Qoblex, register a webhook or change a setting.
 *
 * THE KEY never leaves the `qoblex-x-api-key` request header: no error, log line or returned object carries it (a thrown error names the status and the
 * path only, never a header or a body), and the client has no method that prints its own options.
 *
 * LIMITS (the API documents 30 requests per 60 seconds per key): requests are spaced `minIntervalMs` apart (default 2100 ms, so a full pull stays under the
 * limit and never needs to be refused), a 429 waits the `Retry-After` it names (capped) and tries again, a 5xx or a network error is retried with a doubling
 * delay, and every attempt is bounded: `maxAttempts` per request, a per-request timeout. Pagination is zero-based, pages of up to 50, SORTED BY ID on every list
 * (`sort_by=id`, so a record deleted mid-walk cannot move another across a page boundary unseen), and a list ends at the first empty page or when `count` records are
 * read. A walk is accepted only if it is complete and consistent (`getPaged`): `count` must be the same on every page, ids must rise strictly, no record may repeat, and
 * the records read must equal `count`. The ONE exception is a list the caller names (`allowShortfall`: `/v1/variants`, whose `count` is above what its pages hold, 40 on
 * the real account; the caller proves the list complete another way: per product against `/v1/products/overview`'s `variants_count`). Any other mismatch is refused,
 * never used: the data moved while it was being read, or a page is missing.
 */

export class QoblexReadOnlyError extends Error {}
export class QoblexApiError extends Error {
  constructor(message: string, readonly status: number | null, readonly path: string) {
    super(message)
  }
}
export class QoblexInconsistentError extends Error {}

export const QOBLEX_KEY_HEADER = 'qoblex-x-api-key'
export const DEFAULT_MIN_INTERVAL_MS = 2100
export const DEFAULT_MAX_ATTEMPTS = 6
export const DEFAULT_MAX_RETRY_AFTER_SECONDS = 120
export const DEFAULT_TIMEOUT_MS = 30_000
export const MAX_PAGES = 5000

/** One transport call. Production: the repository's connector transport (DNS and redirect protections, timeout, size cap). Tests inject a fake. */
export type QoblexTransport = (url: string, init: { method: string; headers: Record<string, string> }) => Promise<Response>

export interface QoblexClientOptions {
  baseUrl: string
  apiKey: string
  transport?: QoblexTransport
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  minIntervalMs?: number
  maxAttempts?: number
  maxRetryAfterSeconds?: number
  onRequest?: (event: { path: string; attempt: number }) => void
}

export interface QoblexClient {
  /** GET a path (`/v1/...`) with query parameters; returns the parsed JSON. */
  get<T = unknown>(path: string, query?: Record<string, string | number>): Promise<T>
  /** GET every page of a list endpoint whose records are under `field` and whose total is `count`. */
  getPaged<T = unknown>(path: string, field: string, query?: Record<string, string | number>, options?: { allowShortfall?: boolean; sortBy?: string | null }): Promise<{ records: T[]; pages: number; count: number; shortfall: number }>
  /** GET every page of an offset-paged list (`offset`, the records under `data`, the total in `total_count`); refused unless it adds up exactly. */
  getOffsetPaged<T = unknown>(path: string, query?: Record<string, string | number>): Promise<{ records: T[]; pages: number; count: number }>
  /** How many HTTP requests were sent, retries included. */
  requestCount(): number
}

/** The one place a method is judged. Exported so the guard itself is tested. */
export function assertReadOnlyMethod(method: string): void {
  if (method !== 'GET') throw new QoblexReadOnlyError(`the Qoblex client is read-only: a ${method} request was refused and nothing was sent`)
}

export async function defaultTransport(url: string, init: { method: string; headers: Record<string, string> }): Promise<Response> {
  const { connectorFetch } = await import('@/lib/security/connector-fetch')
  try {
    return await connectorFetch(url, init, {
      connectorName: 'Qoblex',
      refuseRedirects: true,
      hopGate: ({ method }) => (method === 'GET' ? null : `the Qoblex client is read-only: a ${method} hop was refused`),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (/read-only/.test(message)) throw new QoblexReadOnlyError(message)
    // A refused redirect is a final answer about this URL, not a network fault to retry.
    if (/redirect/i.test(message)) throw new QoblexApiError('Qoblex answered with a redirect; redirects are refused and the target was not requested', null, new URL(url).pathname)
    throw error
  }
}

/** The API origin and base path, validated: https only (an http base is accepted for a loopback test server only through an injected transport). */
/** Ids must rise strictly: a repeat is a record read twice, a fall is a page served out of order. Either means the walk cannot be trusted. */
function assertIdsRiseStrictly(path: string, records: unknown[]): void {
  let previous: number | null = null
  for (const record of records) {
    const id = (record as { id?: unknown } | null)?.id
    if (typeof id !== 'number') continue
    if (previous !== null && id === previous) throw new QoblexInconsistentError(`GET ${path}: record ${id} was read twice; the data changed while it was read. Nothing was used; run it again.`)
    if (previous !== null && id < previous) throw new QoblexInconsistentError(`GET ${path}: records are not in id order (${id} after ${previous}). Nothing was used; run it again.`)
    previous = id
  }
}

export function normaliseBaseUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new QoblexApiError('QOBLEX_API_URL is not a valid URL', null, '')
  }
  if (url.protocol !== 'https:') throw new QoblexApiError('QOBLEX_API_URL must be an https URL', null, '')
  if (url.username || url.password || url.search || url.hash) throw new QoblexApiError('QOBLEX_API_URL must be a plain origin (no credentials, query or fragment)', null, '')
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

const sleepDefault = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function createQoblexClient(options: QoblexClientOptions): QoblexClient {
  const baseUrl = normaliseBaseUrl(options.baseUrl)
  const apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : ''
  if (apiKey === '') throw new QoblexApiError('QOBLEX_API_KEY is empty', null, '')
  const transport = options.transport ?? defaultTransport
  const sleep = options.sleep ?? sleepDefault
  const now = options.now ?? (() => Date.now())
  const minInterval = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  const maxRetryAfter = options.maxRetryAfterSeconds ?? DEFAULT_MAX_RETRY_AFTER_SECONDS
  let lastSentAt = Number.NEGATIVE_INFINITY
  let sent = 0

  async function send(method: string, path: string, query: Record<string, string | number> | undefined): Promise<unknown> {
    assertReadOnlyMethod(method)
    if (!path.startsWith('/v1/')) throw new QoblexApiError('a Qoblex path must start with /v1/', null, path)
    const search = query ? '?' + Object.entries(query).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&') : ''
    const url = `${baseUrl}${path}${search}`
    let delayMs = 1000
    for (let attempt = 1; ; attempt++) {
      const wait = lastSentAt + minInterval - now()
      if (wait > 0) await sleep(wait)
      lastSentAt = now()
      sent++
      options.onRequest?.({ path, attempt })
      let response: Response | null = null
      let networkError = false
      try {
        response = await transport(url, { method, headers: { [QOBLEX_KEY_HEADER]: apiKey, accept: 'application/json' } })
      } catch (error) {
        if (error instanceof QoblexReadOnlyError || error instanceof QoblexApiError) throw error
        networkError = true
      }
      if (response && response.status === 200) {
        try {
          return await response.json()
        } catch {
          throw new QoblexApiError(`GET ${path} returned 200 with a body that is not JSON`, 200, path)
        }
      }
      const status = response ? response.status : null
      const retryable = networkError || status === 429 || (status !== null && status >= 500)
      if (!retryable) throw new QoblexApiError(`GET ${path} was refused with HTTP ${status}`, status, path)
      if (attempt >= maxAttempts) throw new QoblexApiError(`GET ${path} failed after ${attempt} attempts (${networkError ? 'network error' : `HTTP ${status}`})`, status, path)
      let waitMs = delayMs
      if (status === 429) {
        const retryAfter = Number(response!.headers.get('retry-after'))
        waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, maxRetryAfter) * 1000 + 500 : Math.max(delayMs, 5000)
      }
      delayMs = Math.min(delayMs * 2, 30_000)
      await sleep(waitMs)
    }
  }

  return {
    get: async <T>(path: string, query?: Record<string, string | number>) => (await send('GET', path, query)) as T,
    async getPaged<T>(path: string, field: string, query: Record<string, string | number> = {}, options: { allowShortfall?: boolean; sortBy?: string | null } = {}) {
      const records: T[] = []
      let count: number | null = null
      let pages = 0
      // `sortBy: null` sends no sort: on the real /v1/products `sort_by=id` is NOT honoured (it returns the list in another order), while its default order is by id; the strict id check below guards either way.
      const sorted = options.sortBy === null ? query : { sort_by: options.sortBy ?? 'id', ...query }
      for (let page = 0; page < MAX_PAGES; page++) {
        const body = (await send('GET', path, { ...sorted, page })) as Record<string, unknown> | null
        const list = body?.[field]
        const total = body?.count
        if (!Array.isArray(list) || typeof total !== 'number') throw new QoblexApiError(`GET ${path} page ${page}: the response has no "${field}" list or no "count"`, 200, path)
        if (count !== null && total !== count) throw new QoblexInconsistentError(`GET ${path}: the count moved from ${count} to ${total} during the walk, so the data changed while it was read. Nothing was used; run it again.`)
        count = total
        pages++
        records.push(...(list as T[]))
        if (list.length === 0 || records.length >= total) break
      }
      if (count === null) throw new QoblexInconsistentError(`GET ${path}: no page was read`)
      assertIdsRiseStrictly(path, records)
      if (records.length > count) throw new QoblexInconsistentError(`GET ${path}: the list said ${count} records and the walk read ${records.length}; the data changed while it was read. Nothing was used; run it again.`)
      if (records.length < count && options.allowShortfall !== true) throw new QoblexInconsistentError(`GET ${path}: the list said ${count} records and the walk read ${records.length}; a record was missed (deleted or moved during the walk, or a page is missing). Nothing was used; run it again.`)
      return { records, pages, count, shortfall: count - records.length }
    },
    async getOffsetPaged<T>(path: string, query: Record<string, string | number> = {}) {
      const records: T[] = []
      let total: number | null = null
      let pages = 0
      let offset = 0
      for (let i = 0; i < MAX_PAGES; i++) {
        const body = (await send('GET', path, { sort_by: 'id', ...query, offset })) as Record<string, unknown> | null
        const list = body?.data
        const count = body?.total_count
        if (!Array.isArray(list) || typeof count !== 'number') throw new QoblexApiError(`GET ${path} offset ${offset}: the response has no "data" list or no "total_count"`, 200, path)
        if (total !== null && count !== total) throw new QoblexInconsistentError(`GET ${path}: the total moved from ${total} to ${count} during the walk, so the data changed while it was read. Nothing was used; run it again.`)
        total = count
        pages++
        records.push(...(list as T[]))
        if (list.length === 0 || records.length >= count) break
        offset += list.length
      }
      if (total === null) throw new QoblexInconsistentError(`GET ${path}: no page was read`)
      assertIdsRiseStrictly(path, records)
      if (records.length !== total) throw new QoblexInconsistentError(`GET ${path}: the list said ${total} records and the walk read ${records.length}. Nothing was used; run it again.`)
      return { records, pages, count: total }
    },
    requestCount: () => sent,
  }
}
