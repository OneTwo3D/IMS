import { ZodError } from 'zod'
import { getSettingValue } from '@/lib/settings-store'
import { isAuthorizationDenial } from '@/lib/auth/session-gates'
import { authenticateDevice, MOBILE_API_VERSION, type DeviceContext } from '@/lib/mobile/device-auth'
import { runAsMobilePrincipal } from '@/lib/mobile/principal'
import { readLimitedRequestBody } from '@/lib/security/read-limited-request-body'

export type MobileErrorCode =
  | 'invalid'
  | 'unauthorized'
  | 'pin_required'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'refused'
  | 'unsupported_version'
  | 'rate_limited'
  | 'server_error'

export class MobileApiError extends Error {
  constructor(readonly status: number, readonly code: MobileErrorCode, message: string) {
    super(message)
    this.name = 'MobileApiError'
  }
}

const NO_STORE = { 'Cache-Control': 'no-store' }

export function mobileJson(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE })
}

export function mobileErrorResponse(status: number, code: MobileErrorCode, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ error: { code, message } }, { status, headers: { ...NO_STORE, ...headers } })
}

/** Reads a small JSON object body, or throws 400 invalid. */
export async function readMobileJson(req: Request, maxBytes = 4096): Promise<Record<string, unknown>> {
  const body = await readLimitedRequestBody(req, { maxBytes })
  if (!body.ok) throw new MobileApiError(400, 'invalid', 'The request body is missing or too large.')
  let parsed: unknown
  try {
    parsed = JSON.parse(body.body)
  } catch {
    throw new MobileApiError(400, 'invalid', 'The request body is not valid JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MobileApiError(400, 'invalid', 'The request body must be a JSON object.')
  }
  return parsed as Record<string, unknown>
}

/** The master switch. While it is off the API does not exist: every route answers 404, token or not. */
export async function isMobileApiEnabled(): Promise<boolean> {
  return (await getSettingValue('mobile_api_enabled')) === 'true'
}

/** Switch and version checks that every mobile route shares, including the unauthenticated `pair`. Returns a refusal, or null to carry on. */
export async function mobileGate(req: Request, options: { versionHeaderRequired: boolean }): Promise<Response | null> {
  if (!(await isMobileApiEnabled())) return mobileErrorResponse(404, 'not_found', 'Not found.')
  const version = req.headers.get('x-api-version')
  if (version === null ? options.versionHeaderRequired : version.trim() !== String(MOBILE_API_VERSION)) {
    return mobileErrorResponse(426, 'unsupported_version', `This server speaks mobile API version ${MOBILE_API_VERSION}. Send X-Api-Version: ${MOBILE_API_VERSION}.`)
  }
  return null
}

/** Maps anything a handler throws to the one error body. Never echoes the text of an unexpected error. */
export function mobileErrorFrom(error: unknown): Response {
  if (error instanceof MobileApiError) return mobileErrorResponse(error.status, error.code, error.message)
  if (isAuthorizationDenial(error)) return mobileErrorResponse(403, 'forbidden', 'Your role may not do this.')
  if (error instanceof ZodError) return mobileErrorResponse(400, 'invalid', 'The request is not valid.')
  const digest = (error as { digest?: unknown } | null)?.digest
  if (typeof digest === 'string' && digest.startsWith('NEXT_HTTP_ERROR_FALLBACK;404')) {
    return mobileErrorResponse(404, 'not_found', 'Not found.')
  }
  console.error('[mobile-api] unhandled error', error instanceof Error ? error.name : typeof error)
  return mobileErrorResponse(500, 'server_error', 'Something went wrong on the server.')
}

/**
 * Wraps a `/api/mobile/v1` handler: master switch (404), API version (426), device token (401), optional operator session
 * (403 pin_required, unless the device's requirePin switch is off), then runs the handler as the device's principal so the server actions it calls see the device's session.
 *
 * The handler returns the JSON body (200), `undefined` (204), or a `Response` for any other status.
 */
export function mobileRoute<P = Record<string, never>>(
  options: { operator?: boolean },
  handler: (req: Request, ctx: DeviceContext, params: P) => Promise<unknown>,
): (req: Request, route: { params: Promise<P> }) => Promise<Response> {
  return async (req, route) => {
    try {
      const refusal = await mobileGate(req, { versionHeaderRequired: true })
      if (refusal) return refusal

      const ctx = await authenticateDevice(req.headers.get('authorization'))
      if (!ctx) return mobileErrorResponse(401, 'unauthorized', 'The device token is missing, unknown or revoked.')
      if (options.operator && ctx.requirePin && !ctx.operator) {
        return mobileErrorResponse(403, 'pin_required', 'Sign in with your PIN to do this.')
      }

      const params = (route?.params ? await route.params : {}) as P
      const result = await runAsMobilePrincipal(ctx.session, () => handler(req, ctx, params))
      if (result instanceof Response) return result
      if (result === undefined) return new Response(null, { status: 204, headers: NO_STORE })
      return mobileJson(result)
    } catch (error) {
      return mobileErrorFrom(error)
    }
  }
}
