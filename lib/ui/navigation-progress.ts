/**
 * "A page is on its way": the App Router's navigation start (instrumentation-client.ts) sets it, the shell's
 * progress bar reads it, and the bar clears it when the address changes. Imports nothing: it runs in the browser
 * before the app hydrates.
 */

/** A navigation that never changes the address (redirected back to where it started) must not leave the bar up. */
export const NAVIGATION_TIMEOUT_MS = 30_000

let pending = 0
let sequence = 0
let timer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<() => void>()

function set(next: number) {
  pending = next
  listeners.forEach((listener) => listener())
}

export function subscribeNavigation(listener: () => void): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** 0 when nothing is loading, otherwise the number of the navigation that is. */
export function pendingNavigation(): number {
  return pending
}

export function startNavigation(url: string, currentUrl: string): void {
  const target = new URL(url, currentUrl)
  const current = new URL(currentUrl)
  // A link to the page already shown, or to an anchor on it, loads nothing the address would show.
  if (target.pathname === current.pathname && target.search === current.search) return
  clearTimeout(timer)
  timer = setTimeout(finishNavigation, NAVIGATION_TIMEOUT_MS)
  set(++sequence)
}

export function finishNavigation(): void {
  clearTimeout(timer)
  if (pending !== 0) set(0)
}
