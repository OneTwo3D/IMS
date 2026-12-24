/**
 * THE ONE CALL TO CALCURATES: the rates a shop would be given for a basket (`POST /api/woocommerce/rates`, the route the shop's own plugin
 * uses). It changes nothing at Calcurates.
 *
 * The key is the website's: a new one generated in Calcurates stops both the shop's plugin and the IMS until each has it. It is sent in
 * `X-API-Key` and nowhere else. A failure is a closed code: no body, address or key is returned or logged.
 *
 * Only HTTP 200 is an answer. A redirect is refused. A budgeted call (the comparison run, a staff test quote) is counted against the day's
 * budget BEFORE it is sent, so a failed call counts too; live checkout is not budgeted.
 */

import { connectorFetch } from '@/lib/security/connector-fetch'

export const CALCURATES_DEFAULT_BASE_URL = 'https://api.calcurates.com'
const RATES_PATH = '/api/woocommerce/rates'

export const CALCURATES_KEY_SETTING = 'calcurates_website_key'
export const CALCURATES_BASE_URL_SETTING = 'calcurates_base_url'
export const SHIPPING_BUDGET_SETTING = 'cart_shipping_daily_call_budget'
const DEFAULT_DAILY_BUDGET = 50
/** The counter of one UTC day is the settings row of this prefix and the date. */
export const SHIPPING_CALLS_PREFIX = 'cart_shipping_calls:'
const KEPT_DAYS = 7

export type CalcuratesFailureCode = 'unconfigured' | 'timeout' | `http_${number}` | 'unreachable' | 'unreadable' | 'budget_spent'
export type CalcuratesRatesResult = { ok: true; data: unknown } | { ok: false; code: CalcuratesFailureCode }
/** Test seams. Absent = the stored settings, the stored counter and the real transport. */
export type CalcuratesDeps = {
  config?: () => Promise<{ key: string; baseUrl: string }>
  takeCall?: (lockTimeoutMs: number) => Promise<boolean>
  fetchImpl?: typeof connectorFetch
}

async function storedConfig(): Promise<{ key: string; baseUrl: string }> {
  // Loaded here, not at the top: a test that passes `config` must not load the database client.
  const { getSettingValue } = await import('@/lib/settings-store')
  return {
    key: (await getSettingValue(CALCURATES_KEY_SETTING)) ?? '',
    baseUrl: (await getSettingValue(CALCURATES_BASE_URL_SETTING)) || CALCURATES_DEFAULT_BASE_URL,
  }
}

const dayKey = (date: Date): string => `${SHIPPING_CALLS_PREFIX}${date.toISOString().slice(0, 10)}`
const whole = (value: string): number | null => (/^\d{1,9}$/.test(value) ? Number(value) : null)

/**
 * Counts one call against the day's budget, or refuses it. One at a time (advisory lock held to the end of the transaction), so two callers
 * at one below the budget cannot both go. A budget that is set but is not a whole number is 0; a counter that cannot be read is spent.
 */
export async function takeDailyCall(now: Date = new Date(), lockTimeoutMs?: number): Promise<boolean> {
  const { db } = await import('@/lib/db')
  return db.$transaction(async (tx) => {
    // A caller with a time limit does not wait for the lock past it.
    if (lockTimeoutMs !== undefined) await tx.$executeRaw`SELECT set_config('lock_timeout', ${String(Math.max(1, Math.ceil(lockTimeoutMs)))}, true)`
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${SHIPPING_CALLS_PREFIX}))`
    const set = await tx.setting.findUnique({ where: { key: SHIPPING_BUDGET_SETTING } })
    const budget = set ? whole(set.value) ?? 0 : DEFAULT_DAILY_BUDGET
    const key = dayKey(now)
    const row = await tx.setting.findUnique({ where: { key } })
    const used = row ? whole(row.value) : 0
    await tx.setting.deleteMany({
      where: { key: { startsWith: SHIPPING_CALLS_PREFIX, lt: dayKey(new Date(now.getTime() - KEPT_DAYS * 86_400_000)) } },
    })
    if (used === null || used >= budget) return false
    const value = String(used + 1)
    await tx.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
    return true
  })
}

/** The address the key is sent to: https only. */
function ratesUrl(baseUrl: string): URL | null {
  try {
    const url = new URL(baseUrl.replace(/\/+$/, '') + RATES_PATH)
    return url.protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

/** `timeoutMs` is the limit of the whole call: the settings reads, the wait for the count, the request and its answer. */
export async function fetchCalcuratesRates(
  body: unknown,
  options: { timeoutMs: number; useDailyBudget: boolean },
  deps: CalcuratesDeps = {},
): Promise<CalcuratesRatesResult> {
  // Our own timer: AbortSignal.timeout does not keep the process alive while a settings read hangs.
  const deadline = new AbortController()
  const endsAt = Date.now() + options.timeoutMs
  const timer = setTimeout(() => deadline.abort(), options.timeoutMs)
  const { signal } = deadline
  const expired = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true }))
  expired.catch(() => {})
  const within = <T>(work: Promise<T>): Promise<T> => Promise.race([work, expired])
  const late = () => signal.aborted || Date.now() >= endsAt
  const timedOut = { ok: false, code: 'timeout' } as const

  try {
    let key: string
    let url: URL | null
    try {
      const config = await within((deps.config ?? storedConfig)())
      key = config.key
      url = ratesUrl(config.baseUrl)
    } catch {
      return late() ? timedOut : { ok: false, code: 'unconfigured' }
    }
    if (late()) return timedOut
    if (!key || !url) return { ok: false, code: 'unconfigured' }

    if (options.useDailyBudget) {
      try {
        // The lock is given a little longer than we wait, so that our timer decides.
        const take = deps.takeCall ?? ((ms: number) => takeDailyCall(new Date(), ms))
        if (!(await within(take(Math.max(0, endsAt - Date.now()) + 100)))) return { ok: false, code: 'budget_spent' }
      } catch {
        return late() ? timedOut : { ok: false, code: 'budget_spent' } // uncounted is not sent
      }
      if (late()) return timedOut // counted, not sent
    }

    try {
      const res = await (deps.fetchImpl ?? connectorFetch)(url, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-API-Key': key },
        body: JSON.stringify(body),
        signal,
      }, {
        connectorName: 'Calcurates',
        refuseRedirects: true,
        // Above our own signal, which decides; the transport's own limit (30 seconds unless set) must not cut a longer one short.
        env: { ...process.env, CONNECTOR_FETCH_TIMEOUT_MS: String(options.timeoutMs + 1000) },
      })
      if (res.status !== 200) return { ok: false, code: `http_${res.status}` }
      try {
        return { ok: true, data: await res.json() }
      } catch {
        return { ok: false, code: 'unreadable' }
      }
    } catch {
      return signal.aborted ? timedOut : { ok: false, code: 'unreachable' }
    }
  } finally {
    clearTimeout(timer)
  }
}
