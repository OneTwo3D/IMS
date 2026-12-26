import { atMost, TooSlow } from '@/lib/connectors/deadline'

import type { ProviderResult } from '../quote/types'

/**
 * THE PROTECTION OF THE SHOP'S BASKETS AGAINST A PROVIDER THAT FAILS, one each for shipping, duty, VIES and EOS (docs/cart-engine.md, "Shared
 * sources for baskets" and "Business identifiers"). It stands around the CLIENT CALL inside a provider, so that what a provider answers without a call (a stored duty answer) is still
 * given while the provider is left alone.
 *
 * - Equal requests made at the same moment share one call.
 * - A request that was sent and failed is not sent again for 120 seconds; the same failure is answered. At most 500, the oldest goes first. (The
 *   number checks keep their own memory of a failure and take 0 here.)
 * - After 3 failures in a row that say the service is unwell, or refuses our key or quota, it is left alone for 60 seconds (`provider_paused`), then one request is let through.
 * - A call that has not answered after 75 seconds is given up as `timeout` (`vies_timeout` for VIES), so that it holds neither its request nor the one let through.
 * - A success is not kept. An age below zero (a clock set back) counts as over.
 *
 * It holds hashes and failure codes only, and logs one line when a pause begins and one when it ends.
 */

export const REPEAT_BLOCK_MS = 120_000
export const MAX_FAILED_REQUESTS = 500
export const FAILURES_BEFORE_PAUSE = 3
export const PAUSE_MS = 60_000
/** Above the longest time limit a client can have: 60 seconds (`cart_shipping_timeout_ms`; Dutify's is at most 30). */
export const CALL_LIMIT_MS = 75_000
export const PAUSED_CODE = 'provider_paused'
const THREW_CODE = 'provider_threw'

/**
 * `not_sent`: refused before anything was sent; neither kept nor counted, so that the completed request is asked at once. `unwell`: the service
 * itself is in trouble, or refuses our key or quota (HTTP 401, 402, 403), which hits every request. `request`: this one request failed; kept, not counted, so that one odd address does not switch a provider off for all.
 */
export type FailureKind = 'not_sent' | 'unwell' | 'request'

/** Every code of the shipping and duty providers, the number checks and their clients, but the HTTP statuses (`http_<n>`, `dutify_http_<n>`). */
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
  // VIES and EOS (their clients, lib/connectors/vat-validation). A fault of one member state is not counted against the whole service.
  vies_service_unavailable: 'unwell',
  vies_global_busy: 'unwell',
  vies_ip_blocked: 'unwell',
  vies_ms_unavailable: 'request',
  vies_ms_busy: 'request',
  vies_ms_timeout: 'request',
  vies_timeout: 'request', // our own limit on a VIES call, mostly a slow member state
  vies_fault: 'request',
  eos_fault: 'request',
}

const UNWELL_STATUSES = ['401', '402', '403', '429']

/** A code that is not known is a failure of one request. */
export function failureKind(code: string): FailureKind {
  if (Object.hasOwn(FAILURE_CODES, code)) return FAILURE_CODES[code]!
  const status = /^(?:dutify_)?http_(\d{3})$/.exec(code)?.[1]
  return status !== undefined && (UNWELL_STATUSES.includes(status) || status.startsWith('5')) ? 'unwell' : 'request'
}

/**
 * Makes the client call, shares the one already under way, or answers `{ ok: false, code }` without calling. `already` is looked at first inside
 * the shared call: an answer from there (not null) is given without calling, and says nothing of the service.
 */
export type GuardedSend = <A>(call: () => Promise<A>, already?: () => Promise<A | null>) => Promise<A | { ok: false; code: string }>

const young = (since: number, limit: number, at: number) => at >= since && at - since < limit

export class ProviderGuard {
  private readonly failed = new Map<string, { code: string; at: number }>()
  private readonly underWay = new Map<string, Promise<unknown>>()
  private unwellInARow = 0
  /** `probe`: the key of the one request let through after the 60 seconds, while it is under way. */
  private pause: { code: string; since: number; probe: string | null } | null = null

  constructor(readonly provider: 'shipping' | 'duty' | 'vies' | 'eos', private readonly repeatBlockMs = REPEAT_BLOCK_MS) {}

  /**
   * One provider's answer to the request `key` (a hash). `run` is the provider, given `send` for its client call. The answer judged is the
   * provider's, which can refuse what the client took. The call stays shared until the provider that made it is done with it.
   */
  async ask<T>(key: string, now: () => number, run: (send: GuardedSend) => Promise<ProviderResult<T>>): Promise<ProviderResult<T>> {
    let mine: Promise<unknown> | undefined
    let asked = false // whether this request's call reached the client
    const send = <A>(call: () => Promise<A>, already?: () => Promise<A | null>): Promise<A | { ok: false; code: string }> => {
      const shared = this.underWay.get(key)
      if (shared) return shared as Promise<A>
      const code = this.refusal(key, now())
      if (code !== null) return Promise.resolve({ ok: false, code })
      const flight = (async (): Promise<A | { ok: false; code: string }> => {
        // Nothing is awaited where there is nothing to look at: the call starts at once.
        const found = already ? await already() : null
        if (found !== null) return found
        asked = true
        return atMost((async () => call())(), CALL_LIMIT_MS).catch((error: unknown) => {
          if (!(error instanceof TooSlow)) throw error
          return { ok: false as const, code: this.provider === 'vies' ? 'vies_timeout' : 'timeout' }
        })
      })()
      this.underWay.set(key, flight)
      mine = flight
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
      if (asked) this.judge(key, result, now())
      // The one let through was answered without asking: the next request is the one.
      else if (mine && this.pause?.probe === key) this.pause.probe = null
      return result
    } finally {
      if (mine && this.underWay.get(key) === mine) this.underWay.delete(key)
    }
  }

  /** The code a request is answered with instead of being sent, or null: send it. */
  private refusal(key: string, at: number): string | null {
    const known = this.failed.get(key)
    if (known && young(known.at, this.repeatBlockMs, at)) return known.code
    this.failed.delete(key)
    if (!this.pause) return null
    if (young(this.pause.since, PAUSE_MS, at) || this.pause.probe !== null) return PAUSED_CODE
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
    this.failed.set(key, { code: result.code, at })
    if (this.failed.size > MAX_FAILED_REQUESTS) this.failed.delete(this.failed.keys().next().value!)
    if (kind !== 'unwell') return
    this.unwellInARow += 1
    if (probe) this.pause!.since = at
    else if (!this.pause && this.unwellInARow >= FAILURES_BEFORE_PAUSE) {
      this.pause = { code: result.code, since: at, probe: null }
      console.warn(`[cart] ${this.provider} provider paused: ${result.code}`)
    }
  }
}
