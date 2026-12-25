import type { ProviderResult } from '../quote/types'

/**
 * THE PROTECTION OF THE SHOP'S BASKETS AGAINST A PROVIDER THAT FAILS, one for shipping and one for duty (docs/cart-engine.md, "Shared sources for
 * baskets"). It stands around the CLIENT CALL inside a provider, so that what a provider answers without a call (a stored duty answer) is still
 * given while the provider is left alone.
 *
 * - Equal requests made at the same moment share one call.
 * - A request that was sent and failed is not sent again for 120 seconds; the same failure is answered. At most 500, the oldest goes first.
 * - After 3 failures in a row that say the service is unwell, or refuses our key or quota, it is left alone for 60 seconds (`provider_paused`), then one request is let through.
 * - A success is not kept.
 *
 * It holds hashes and failure codes only, and logs one line when a pause begins and one when it ends.
 */

export const REPEAT_BLOCK_MS = 120_000
export const MAX_FAILED_REQUESTS = 500
export const FAILURES_BEFORE_PAUSE = 3
export const PAUSE_MS = 60_000
export const PAUSED_CODE = 'provider_paused'
const THREW_CODE = 'provider_threw'

/**
 * `not_sent`: refused before anything was sent; neither kept nor counted, so that the completed request is asked at once. `unwell`: the service
 * itself is in trouble, or refuses our key or quota (HTTP 401, 402, 403), which hits every request. `request`: this one request failed; kept, not counted, so that one odd address does not switch a provider off for all.
 */
export type FailureKind = 'not_sent' | 'unwell' | 'request'

/** Every code of the two providers and their clients, but the HTTP statuses (`http_<n>`, `dutify_http_<n>`). */
export const FAILURE_CODES: Readonly<Record<string, FailureKind>> = {
  unconfigured: 'not_sent',
  budget_spent: 'not_sent',
  calcurates_no_address: 'not_sent',
  calcurates_bad_line: 'not_sent',
  calcurates_weight_missing: 'not_sent',
  product_terms_unknown: 'not_sent',
  dutify_bad_request: 'not_sent',
  [PAUSED_CODE]: 'not_sent',
  timeout: 'unwell',
  unreachable: 'unwell',
  dutify_network: 'unwell',
  dutify_rate_limited: 'unwell', // HTTP 429
  dutify_auth: 'unwell', // HTTP 401, 403
  dutify_quota: 'unwell', // HTTP 402
  unreadable: 'request',
  calcurates_unreadable: 'request',
  dutify_unreadable: 'request',
  [THREW_CODE]: 'request',
}

const UNWELL_STATUSES = ['401', '402', '403', '429']

/** A code that is not known is a failure of one request. */
export function failureKind(code: string): FailureKind {
  if (Object.hasOwn(FAILURE_CODES, code)) return FAILURE_CODES[code]!
  const status = /^(?:dutify_)?http_(\d{3})$/.exec(code)?.[1]
  return status !== undefined && (UNWELL_STATUSES.includes(status) || status.startsWith('5')) ? 'unwell' : 'request'
}

/** Makes the client call, shares the one already under way, or answers `{ ok: false, code }` without calling. */
export type GuardedSend = <A>(call: () => Promise<A>) => Promise<A | { ok: false; code: string }>

export class ProviderGuard {
  private readonly failed = new Map<string, { code: string; until: number }>()
  private readonly underWay = new Map<string, Promise<unknown>>()
  private unwellInARow = 0
  /** `probe`: the key of the one request let through after the 60 seconds, while it is under way. */
  private pause: { code: string; until: number; probe: string | null } | null = null

  constructor(readonly provider: 'shipping' | 'duty') {}

  /**
   * One provider's answer to the request `key` (a hash). `run` is the provider, given `send` for its client call. The answer judged is the
   * provider's, which can refuse what the client took. The call stays shared until the provider that made it is done with it.
   */
  async ask<T>(key: string, now: () => number, run: (send: GuardedSend) => Promise<ProviderResult<T>>): Promise<ProviderResult<T>> {
    let sent: Promise<unknown> | undefined
    const send = <A>(call: () => Promise<A>): Promise<A | { ok: false; code: string }> => {
      const shared = this.underWay.get(key)
      if (shared) return shared as Promise<A>
      const code = this.refusal(key, now())
      if (code !== null) return Promise.resolve({ ok: false, code })
      const flight = (async () => call())()
      this.underWay.set(key, flight)
      sent = flight
      return flight
    }
    try {
      let result: ProviderResult<T>
      try {
        result = await run(send)
      } catch {
        // What was thrown is not read: it can hold an address.
        result = { ok: false, reason: 'error', code: THREW_CODE }
      }
      if (sent) this.judge(key, result, now())
      return result
    } finally {
      if (sent && this.underWay.get(key) === sent) this.underWay.delete(key)
    }
  }

  /** The code a request is answered with instead of being sent, or null: send it. */
  private refusal(key: string, at: number): string | null {
    const known = this.failed.get(key)
    if (known && at < known.until) return known.code
    this.failed.delete(key)
    if (!this.pause) return null
    if (at < this.pause.until || this.pause.probe !== null) return PAUSED_CODE
    this.pause.probe = key
    return null
  }

  private judge(key: string, result: ProviderResult<unknown>, at: number): void {
    if (result.ok) {
      this.unwellInARow = 0
      if (this.pause) console.warn(`[cart] ${this.provider} provider pause ended: ${this.pause.code}`)
      this.pause = null
      return
    }
    const probe = this.pause?.probe === key
    if (probe) this.pause!.probe = null
    const kind = failureKind(result.code)
    if (kind === 'not_sent') return
    this.failed.delete(key)
    this.failed.set(key, { code: result.code, until: at + REPEAT_BLOCK_MS })
    if (this.failed.size > MAX_FAILED_REQUESTS) this.failed.delete(this.failed.keys().next().value!)
    if (kind !== 'unwell') return
    this.unwellInARow += 1
    if (probe) this.pause!.until = at + PAUSE_MS
    else if (!this.pause && this.unwellInARow >= FAILURES_BEFORE_PAUSE) {
      this.pause = { code: result.code, until: at + PAUSE_MS, probe: null }
      console.warn(`[cart] ${this.provider} provider paused: ${result.code}`)
    }
  }
}
