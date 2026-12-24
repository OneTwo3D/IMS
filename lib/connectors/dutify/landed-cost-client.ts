/**
 * THE ONE CALL TO DUTIFY: the landed cost of a consignment (`POST /api/v1/landed_cost_calculator`), the endpoint the shop's duty plugin uses. It
 * creates nothing in the shop's account that the IMS reads again. EVERY REQUEST IS BILLED, so one call is one attempt, and it is counted before it
 * is sent.
 *
 * The key is sent in `X-API-KEY` and nowhere else. A failure is a closed code: no key, body or text of Dutify's is returned or logged.
 *
 * A budgeted call (the comparison run, a staff test quote) is refused once the day's budget is used. Live checkout has its own counter and no
 * cut-off: the call that takes a UTC day past the alert level tells the administrators, once; a notification that fails is not sent again that day.
 */

import { CART_ROWS, countCall, takeBudgetedCall, wholeNumber } from '@/lib/connectors/daily-call-counter'
import { connectorFetch } from '@/lib/security/connector-fetch'

const URL_BASE = 'https://dutify.com/api/v1/landed_cost_calculator'

export const DUTIFY_KEY_SETTING = 'dutify_api_key'
export const DUTY_BUDGET_SETTING = 'cart_duty_daily_call_budget'
export const DUTY_ALERT_SETTING = 'cart_duty_live_alert_calls'
const DEFAULT_DAILY_BUDGET = 25
const DEFAULT_ALERT_LEVEL = 100
// The live count only warns, so it may not use up the time of the call.
const LIVE_COUNT_LIMIT_MS = 1000

export type DutifyResult = { ok: true; attributes: Record<string, unknown>; included: unknown[] } | { ok: false; code: string }
/** Test seams. Absent = the stored settings, the stored counters, the real notification and the real transport. */
export type DutifyDeps = {
  apiKey?: () => Promise<string>
  takeCall?: (lockTimeoutMs: number) => Promise<boolean>
  countLive?: (lockTimeoutMs: number) => Promise<{ count: number; level: number }>
  notify?: (title: string, message: string) => Promise<void>
  fetchImpl?: typeof connectorFetch
}

async function storedKey(): Promise<string> {
  // Loaded here, not at the top: a test that passes its own must not load the database client. The same holds for the three below.
  const { getSettingValue } = await import('@/lib/settings-store')
  return (await getSettingValue(DUTIFY_KEY_SETTING)) ?? ''
}

const storedTake = (lockTimeoutMs: number) =>
  takeBudgetedCall({ prefix: CART_ROWS.dutyCalls, budgetSetting: DUTY_BUDGET_SETTING, defaultBudget: DEFAULT_DAILY_BUDGET, lockTimeoutMs })

async function storedLiveCount(lockTimeoutMs: number): Promise<{ count: number; level: number }> {
  const count = await countCall({ prefix: CART_ROWS.dutyLiveCalls, lockTimeoutMs })
  const { getSettingValue } = await import('@/lib/settings-store')
  return { count, level: wholeNumber((await getSettingValue(DUTY_ALERT_SETTING)) ?? '') ?? DEFAULT_ALERT_LEVEL }
}

async function storedNotify(title: string, message: string): Promise<void> {
  const { db } = await import('@/lib/db')
  const { notifyActiveAdmins } = await import('@/lib/domain/wms/watchdog-sweep')
  await notifyActiveAdmins(db, title, message, '/sales/cart-quote')
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const refusalCode = (status: number) =>
  status === 401 || status === 403 ? 'dutify_auth' : status === 402 ? 'dutify_quota' : status === 429 ? 'dutify_rate_limited' : `dutify_http_${status}`

async function answerOf(res: Response): Promise<DutifyResult> {
  if (res.status < 200 || res.status > 299) return { ok: false, code: refusalCode(res.status) }
  try {
    const body: unknown = await res.json()
    const data = isObject(body) ? body.data : undefined
    if (!isObject(body) || !isObject(data) || data.type !== 'landed_cost_result' || !isObject(data.attributes)) return { ok: false, code: 'dutify_unreadable' }
    return { ok: true, attributes: data.attributes, included: Array.isArray(body.included) ? body.included : [] }
  } catch {
    return { ok: false, code: 'dutify_unreadable' }
  }
}

/** `work`, or a rejection after `ms`. What `work` does later, a rejection too, is ignored. */
function atMost<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const slow = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('slow')), ms) })
  return Promise.race([work, slow]).finally(() => clearTimeout(timer))
}

/** `timeoutMs` is the limit of the whole call: the key, the wait for the count, the request and its answer. */
export async function fetchDutifyQuote(
  payload: unknown,
  options: { timeoutMs: number; useDailyBudget: boolean },
  deps: DutifyDeps = {},
): Promise<DutifyResult> {
  const data = isObject(payload) ? payload.data : undefined
  const currency = isObject(data) ? data.input_currency_code : undefined
  // The answer is asked for in the currency of the amounts sent.
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return { ok: false, code: 'dutify_bad_request' }

  // Our own timer: AbortSignal.timeout does not keep the process alive while a settings read hangs.
  const deadline = new AbortController()
  const endsAt = Date.now() + options.timeoutMs
  const timer = setTimeout(() => deadline.abort(), options.timeoutMs)
  const { signal } = deadline
  const expired = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true }))
  expired.catch(() => {})
  const within = <T>(work: Promise<T>): Promise<T> => Promise.race([work, expired])
  const late = () => signal.aborted || Date.now() >= endsAt
  const left = () => Math.max(0, endsAt - Date.now()) + 100 // a lock is given a little longer than we wait, so that our timer decides
  const timedOut = { ok: false, code: 'timeout' } as const

  try {
    let key: string
    try {
      key = await within((deps.apiKey ?? storedKey)())
    } catch {
      return late() ? timedOut : { ok: false, code: 'unconfigured' }
    }
    if (late()) return timedOut
    if (!key) return { ok: false, code: 'unconfigured' }

    let alerting: Promise<void> | undefined
    if (options.useDailyBudget) {
      try {
        if (!(await within((deps.takeCall ?? storedTake)(left())))) return { ok: false, code: 'budget_spent' }
      } catch {
        return late() ? timedOut : { ok: false, code: 'budget_spent' } // uncounted is not sent
      }
    } else {
      try {
        // Never more than half of what is left, so that a slow counter leaves time for the request.
        const limit = Math.min(LIVE_COUNT_LIMIT_MS, Math.ceil((endsAt - Date.now()) / 2))
        const { count, level } = await within(atMost((deps.countLive ?? storedLiveCount)(limit), limit))
        // Exactly one call of a day is given this count, so the notification goes once.
        if (count === level + 1) {
          alerting = (deps.notify ?? storedNotify)(
            'Many duty quotes asked today',
            `Live checkout has asked Dutify for more than ${level} duty quotes today. Each one is billed. Quotes are still being asked.`,
          ).catch(() => console.warn('[dutify] alert_failed'))
        }
      } catch {
        console.warn('[dutify] count_failed') // live checkout is not stopped by a counter that fails or is slow
      }
    }
    if (late()) return timedOut // counted, not sent

    let result: DutifyResult
    try {
      const res = await (deps.fetchImpl ?? connectorFetch)(`${URL_BASE}?output_currency_code=${currency}`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-type': 'application/json', 'User-Agent': 'cart-engine/1.0', 'X-API-KEY': key },
        body: JSON.stringify(payload),
        signal,
      }, {
        connectorName: 'Dutify',
        refuseRedirects: true,
        // Above our own signal, which decides; the transport's own limit (30 seconds unless set) must not cut a longer one short.
        env: { ...process.env, CONNECTOR_FETCH_TIMEOUT_MS: String(options.timeoutMs + 1000) },
      })
      result = await answerOf(res)
    } catch {
      result = { ok: false, code: 'dutify_network' }
    }
    if (!result.ok && late()) result = timedOut
    // The answer is kept whatever becomes of the notification.
    if (alerting) await within(alerting).catch(() => {})
    return result
  } finally {
    clearTimeout(timer)
  }
}
