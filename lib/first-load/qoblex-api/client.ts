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
 * delay, and every attempt is bounded: `maxAttempts` per request, a per-request timeout. Pagination is zero-based, pages of up to 50, and a list ends at the
 * first empty page or when `count` records are read (`getPaged`). `count` is a CEILING and a report, not a promise: the real `/v1/variants` count includes
 * variants the list never returns (checked live: the count is 40 above what every page together returns, and every product's variants are all there), so a walk that
 * ends SHORT of `count` after an empty page is accepted and the shortfall is returned for the run's record; a walk that reads MORE than `count`, or sees a record
 * twice (the data moved while it was being read), is refused rather than used.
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
  getPaged<T = unknown>(path: string, field: string, query?: Record<string, string | number>): Promise<{ records: T[]; pages: number; count: number; shortfall: number }>
  /** How many HTTP requests were sent, retries included. */
  requestCount(): number
}

/** The one place a method is judged. Exported so the guard itself is tested. */
export function assertReadOnlyMethod(method: string): void {
  if (method !== 'GET') throw new QoblexReadOnlyError(`the Qoblex client is read-only: a ${method} request was refused and nothing was sent`)
}

export async function defaultTransport(url: string, init: { method: string; headers: Record<string, string> }): Promise<Response> {
  const { connectorFetch } = await import('@/lib/security/connector-fetch')
  return connectorFetch(url, init, {
    connectorName: 'Qoblex',
    refuseRedirects: true,
    hopGate: ({ method }) => (method === 'GET' ? null : `the Qoblex client is read-only: a ${method} hop was refused`),
  })
}

/** The API origin and base path, validated: https only (an http base is accepted for a loopback test server only through an injected transport). */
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
  const apiKey = options.apiKey
  if (typeof apiKey !== 'string' || apiKey.trim() === '') throw new QoblexApiError('QOBLEX_API_KEY is empty', null, '')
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
        if (error instanceof QoblexReadOnlyError) throw error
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
    async getPaged<T>(path: string, field: string, query: Record<string, string | number> = {}) {
      const records: T[] = []
      let count: number | null = null
      let pages = 0
      for (let page = 0; page < MAX_PAGES; page++) {
        const body = (await send('GET', path, { ...query, page })) as Record<string, unknown> | null
        const list = body?.[field]
        const total = body?.count
        if (!Array.isArray(list) || typeof total !== 'number') throw new QoblexApiError(`GET ${path} page ${page}: the response has no "${field}" list or no "count"`, 200, path)
        count = total
        pages++
        records.push(...(list as T[]))
        if (list.length === 0 || records.length >= total) break
      }
      if (count === null) throw new QoblexInconsistentError(`GET ${path}: no page was read`)
      if (records.length > count) throw new QoblexInconsistentError(`GET ${path}: the list said ${count} records and the walk read ${records.length}; the data changed while it was read. Nothing was used; run it again.`)
      const seen = new Set<unknown>()
      for (const record of records) {
        const id = (record as { id?: unknown } | null)?.id
        if (id === undefined) continue
        if (seen.has(id)) throw new QoblexInconsistentError(`GET ${path}: record ${String(id)} was read twice; the data changed while it was read. Nothing was used; run it again.`)
        seen.add(id)
      }
      return { records, pages, count, shortfall: count - records.length }
    },
    requestCount: () => sent,
  }
}
