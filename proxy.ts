import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { auth } from '@/lib/auth'
import { sessionInvalidLoginReason, type SessionInvalidReason } from '@/lib/auth/session-state'
import { readBuildTimeBrowserErrorTracking, readRuntimeBrowserErrorTracking } from '@/lib/observability/browser-error-tracking'
import { buildCsp, cspHeaderName, errorTrackingOriginsFromDsns, framesItself, generateNonce, getCspMode } from '@/lib/security/csp'
import { API_PATH_PREFIX, evaluateProxyAuthz, isPublicProxyPath, type ProxySession } from '@/lib/security/proxy-authz'
import { evaluateCsrfOrigin } from '@/lib/security/csrf-origin'
import { isTurnstileEnabled } from '@/lib/turnstile'

/** The session resolver — injectable so handleProxy can be driven end-to-end in tests (muid). */
export type ProxyAuthenticate = () => Promise<ProxySession>

/**
 * Middleware core, parameterized on the session resolver so the full
 * request→response wiring (matcher already gates entry; then public/redirect/
 * allow + CSP) is unit-testable without next-auth (onetwo3d-ims-muid). The
 * exported `proxy` wires in the real auth().
 */
export async function handleProxy(
  request: NextRequest,
  authenticate: ProxyAuthenticate,
): Promise<NextResponse> {
  const { pathname } = request.nextUrl

  // Per-request nonce + CSP for HTML responses. API routes return JSON and get
  // the static headers from next.config.ts instead; static assets are excluded
  // by the matcher below.
  const isApiRoute = pathname.startsWith(API_PATH_PREFIX)
  const cspMode = getCspMode()
  const nonce = generateNonce()
  const csp = cspMode === 'off' || isApiRoute
    ? null
    : buildCsp(nonce, process.env.NODE_ENV !== 'production', {
        turnstileEnabled: isTurnstileEnabled(),
        frameSelf: framesItself(pathname),
        // Every DSN this process knows: the browser one at runtime and as built, and the server one.
        errorTrackingOrigins: errorTrackingOriginsFromDsns([
          readRuntimeBrowserErrorTracking().dsn,
          readBuildTimeBrowserErrorTracking().dsn,
          process.env.SENTRY_DSN,
        ]),
      })

  // Attach the CSP response header (report-only or enforce) to any response.
  const withCsp = <T extends NextResponse>(response: T): T => {
    if (csp && cspMode !== 'off') response.headers.set(cspHeaderName(cspMode), csp)
    return response
  }

  // Pass-through for HTML pages: propagate the nonce to the request so Next.js
  // stamps it onto its own scripts, and app/layout.tsx can read `x-nonce`.
  const passThrough = (): NextResponse => {
    if (!csp) return NextResponse.next()
    const requestHeaders = new Headers(request.headers)
    requestHeaders.set('x-nonce', nonce)
    requestHeaders.set('content-security-policy', csp)
    return withCsp(NextResponse.next({ request: { headers: requestHeaders } }))
  }

  // The page asked for, with its query, so that signing in can go back to it (lib/auth/return-path.ts validates it).
  const returnTo = `${pathname}${request.nextUrl.search}`

  const redirectToLogin = (invalidReason: SessionInvalidReason | null): NextResponse => {
    const loginUrl = new URL('/login', request.url)
    loginUrl.searchParams.set('callbackUrl', returnTo)
    if (invalidReason) loginUrl.searchParams.set('reason', sessionInvalidLoginReason(invalidReason))
    return withCsp(NextResponse.redirect(loginUrl))
  }

  // Cookie-authenticated mutating API routes must come from this origin (route-auth policy decides which routes).
  if (isApiRoute) {
    const csrf = evaluateCsrfOrigin({ method: request.method, pathname, headers: request.headers })
    if (!csrf.allowed) {
      return NextResponse.json({ error: 'Forbidden', code: 'cross_origin_request', detail: csrf.reason }, { status: 403 })
    }
  }

  // Public routes — skip the auth check but still emit CSP on HTML.
  if (isPublicProxyPath(pathname)) return passThrough()

  // Wrap the session resolve in try/catch — if the JWT is corrupt/expired,
  // redirect to login instead of showing a generic error page.
  let session: ProxySession
  try {
    session = await authenticate()
  } catch {
    return redirectToLogin(null)
  }

  // Authorization decision (lib/security/proxy-authz.ts — unit-tested against
  // proxy-bypass request shapes, onetwo3d-ims-muid).
  const decision = evaluateProxyAuthz(pathname, session)
  switch (decision.action) {
    case 'redirect-login':
      return redirectToLogin(decision.invalidReason)
    case 'redirect-2fa': {
      const twoFactorUrl = new URL('/2fa', request.url)
      twoFactorUrl.searchParams.set('callbackUrl', returnTo)
      return withCsp(NextResponse.redirect(twoFactorUrl))
    }
    case 'public':
    case 'allow':
      return passThrough()
  }
}

/** Next.js middleware entry — wires the real next-auth session resolver into the core. */
export function proxy(request: NextRequest): Promise<NextResponse> {
  return handleProxy(request, auth)
}

export const config = {
  // MUST be a static string literal — Next statically analyzes config.matcher
  // at build time and rejects a variable. Kept in sync with PROXY_MATCHER
  // (lib/security/proxy-authz.ts) by a drift-guard test.
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)'],
}
