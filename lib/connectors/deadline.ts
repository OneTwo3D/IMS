/** Time limits for a provider call and for what the cart engine reads around it. A limit stops the WAITING: what `work` does later is ignored. */

/** The rejection of `atMost` at its limit, to be told apart from a failure of `work`. */
export class TooSlow extends Error {
  override readonly name = 'TooSlow'
  constructor() { super('slow') }
}

/** `work`, or a `TooSlow` rejection after `ms`. A later rejection of `work` is ignored too. */
export function atMost<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const slow = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new TooSlow()), ms) })
  return Promise.race([work, slow]).finally(() => clearTimeout(timer))
}

/**
 * One limit for a whole call of several waits. `signal` aborts the request; `within` is `work` or a rejection at the limit; `late` says the limit
 * has passed; `left` is what remains, in ms. `stop` must be called when the call is over.
 */
export function startDeadline(timeoutMs: number) {
  // Our own timer: AbortSignal.timeout does not keep the process alive while a settings read hangs.
  const controller = new AbortController()
  const endsAt = Date.now() + timeoutMs
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const { signal } = controller
  const expired = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true }))
  expired.catch(() => {})
  return {
    signal,
    within: <T>(work: Promise<T>): Promise<T> => Promise.race([work, expired]),
    late: () => signal.aborted || Date.now() >= endsAt,
    left: () => (signal.aborted ? 0 : Math.max(0, endsAt - Date.now())),
    stop: () => clearTimeout(timer),
  }
}
