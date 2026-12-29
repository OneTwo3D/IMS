// Content-Security-Policy construction for the middleware (proxy.ts).
//
// A nonce-based, `strict-dynamic` script policy is the strong form of CSP: only
// scripts carrying the per-request nonce (and scripts they load) execute, so an
// injected inline <script> without the nonce is blocked. Next.js auto-applies
// the nonce to its own framework/hydration scripts when it sees a nonce'd CSP on
// the request; our one custom inline script (the theme script in app/layout.tsx)
// reads the nonce from the `x-nonce` header.
//
// The policy is ENFORCED unless an operator opts out: CSP_MODE=report-only emits
// `Content-Security-Policy-Report-Only` (the browser logs violations and blocks
// nothing) and CSP_MODE=off emits no policy. Any other value enforces, so a typo
// cannot switch the protection off. CSP_MODE is read at runtime.

export type CspMode = 'enforce' | 'report-only' | 'off'

export function getCspMode(env: { CSP_MODE?: string } = process.env as { CSP_MODE?: string }): CspMode {
  const value = (env.CSP_MODE ?? '').trim().toLowerCase()
  if (value === 'off') return 'off'
  if (value === 'report-only') return 'report-only'
  return 'enforce'
}

/** 128-bit base64 nonce using the Web Crypto API (available in the edge runtime). */
export function generateNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

export function cspHeaderName(mode: Exclude<CspMode, 'off'>): string {
  return mode === 'enforce' ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only'
}

/**
 * Build the CSP string for a request.
 *
 * Dev builds additionally allow `'unsafe-eval'` (Turbopack / React Fast Refresh
 * evaluate code) and websocket connect (HMR). Production omits both.
 */

/** Cloudflare Turnstile origin — its challenge iframe (frame-src) and telemetry (connect-src) when the widget is enabled. */
export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com'

/**
 * Origin of the error-tracking (GlitchTip/Sentry) ingest host, derived from the browser DSN. Returns
 * null unless the DSN is set and parses as an https URL, so nothing is allowed by default and no host
 * is hard-coded.
 */
export function errorTrackingOriginFromDsn(dsn: string | undefined): string | null {
  const raw = dsn?.trim()
  if (!raw) return null
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' ? url.origin : null
  } catch {
    return null
  }
}

/** The distinct https origins of the given DSNs (unset and invalid ones are dropped). */
export function errorTrackingOriginsFromDsns(dsns: ReadonlyArray<string | undefined>): string[] {
  const origins = dsns.map(errorTrackingOriginFromDsn).filter((origin): origin is string => origin !== null)
  return [...new Set(origins)]
}

export type BuildCspOptions = {
  /** Origins errors are reported to (see `errorTrackingOriginsFromDsns`) — added to connect-src. */
  errorTrackingOrigins?: readonly string[]

  /** Cloudflare Turnstile is configured (login widget) — allow its iframe + telemetry origin. */
  turnstileEnabled?: boolean

  /** This page frames a page of the IMS itself: the product editor's preview (see `framesItself`). */
  frameSelf?: boolean
}

/** The one page that frames a page of the IMS: the product editor, for its preview. */
export const framesItself = (pathname: string): boolean => /^\/inventory\/[^/]+\/editor\/?$/.test(pathname)

export function buildCsp(nonce: string, isDev: boolean, options: BuildCspOptions = {}): string {
  const { turnstileEnabled = false, errorTrackingOrigins = [], frameSelf = false } = options

  // script-src uses nonce + strict-dynamic: a CSP3 browser IGNORES host
  // allowlists here, so the nonce'd next/script loader (e.g. Turnstile api.js)
  // and anything IT loads are trusted — no external script host is listed.
  const scriptSrc = ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'"]
  if (isDev) scriptSrc.push("'unsafe-eval'")

  const connectSrc = ["'self'"]
  if (isDev) connectSrc.push('ws:', 'wss:')
  if (turnstileEnabled) connectSrc.push(TURNSTILE_ORIGIN)
  connectSrc.push(...errorTrackingOrigins)

  // Turnstile renders its challenge in an iframe from its origin, and one page frames the IMS itself; otherwise
  // no framing is allowed.
  const frameSources = [...(frameSelf ? ["'self'"] : []), ...(turnstileEnabled ? [TURNSTILE_ORIGIN] : [])]
  const frameSrc = frameSources.length > 0 ? frameSources : ["'none'"]

  const directives = [
    `default-src 'self'`,
    `script-src ${scriptSrc.join(' ')}`,
    // Next.js and Tailwind inject inline <style>; nonces do not reliably cover
    // all injected styles, so styles use 'unsafe-inline' (styles are a far
    // weaker XSS vector than scripts).
    `style-src 'self' 'unsafe-inline'`,
    // Images are a weak XSS vector (they can't execute script), and IMS renders
    // arbitrary image URLs by design — WooCommerce product-image URLs, and
    // operator-entered product/logo/avatar URLs — so any HTTPS image is allowed
    // (Codex: 'self'-only would break product imagery everywhere under enforce).
    // upgrade-insecure-requests upgrades any legacy http: image URL to https.
    `img-src 'self' data: blob: https:`,
    `font-src 'self' data:`,
    `connect-src ${connectSrc.join(' ')}`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
    `frame-ancestors 'none'`,
    `frame-src ${frameSrc.join(' ')}`,
    `worker-src 'self' blob:`,
    `manifest-src 'self'`,
    `upgrade-insecure-requests`,
  ]
  return directives.join('; ')
}
