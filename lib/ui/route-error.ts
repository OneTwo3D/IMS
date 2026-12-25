/**
 * Pure helpers for the route error boundaries (error.tsx / global-error.tsx).
 * A Server Component error reaches the browser with its message redacted in production and only a digest left;
 * the digest is the reference support uses to find the server log line. The raw message and stack are never shown.
 */
export function errorReference(error: { digest?: unknown }): string | null {
  const digest = typeof error.digest === 'string' ? error.digest.trim() : ''
  // Digests are short hashes; refuse anything that is not a plain token so odd content never reaches the page.
  return /^[A-Za-z0-9_-]{1,64}$/.test(digest) ? digest : null
}

/** Exactly what a route-error boundary's "Try again" runs: re-fetch the server tree, then clear the boundary state. */
export function retryRouteError(deps: { refresh: () => void; reset: () => void }): void {
  deps.refresh()
  deps.reset()
}
