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
  | 'pin_not_required'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'refused'
  | 'already_in_stock'
  | 'changed'
  | 'not_on_order'
  | 'unsupported_version'
  | 'rate_limited'
  | 'server_error'

export class MobileApiError extends Error {
  constructor(readonly status: number, readonly code: MobileErrorCode, message: string, readonly details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'MobileApiError'
  }
}

const NO_STORE = { 'Cache-Control': 'no-store' }

export function mobileJson(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE })
}

export function mobileErrorResponse(status: number, code: MobileErrorCode, message: string, details: Record<string, unknown> = {}): Response {
  return Response.json({ error: { code, message, ...details } }, { status, headers: NO_STORE })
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
  return (await switchRefusal()) ?? versionRefusal(req, options)
}

async function switchRefusal(): Promise<Response | null> {
  return (await isMobileApiEnabled()) ? null : mobileErrorResponse(404, 'not_found', 'Not found.')
}

function versionRefusal(req: Request, options: { versionHeaderRequired: boolean }): Response | null {
  const version = req.headers.get('x-api-version')
  if (version === null ? options.versionHeaderRequired : version.trim() !== String(MOBILE_API_VERSION)) {
    return mobileErrorResponse(426, 'unsupported_version', `This server speaks mobile API version ${MOBILE_API_VERSION}. Send X-Api-Version: ${MOBILE_API_VERSION}.`)
  }
  return null
}

/** Maps anything a handler throws to the one error body. Never echoes the text of an unexpected error. */
export function mobileErrorFrom(error: unknown): Response {
  if (error instanceof MobileApiError) return mobileErrorResponse(error.status, error.code, error.message, error.details)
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
 * How a write route recognises a request it has already carried out. `parse` validates the body; `committed` answers with the
 * ORIGINAL success for a request that already committed, throws a 409 for the same requestId with other content, and returns
 * null when nothing was done under it. `writesAllowed` is false while the API is off or a needed PIN session is missing: then it
 * may still acknowledge, but must not do any work.
 */
export type MobileWrite<I, P> = {
  maxBytes?: number
  parse: (body: Record<string, unknown>, params: P) => I
  committed: (input: I, ctx: DeviceContext, params: P, gate: { writesAllowed: boolean }) => Promise<unknown>
}

export type MobileRouteOptions<I, P> = {
  /** Needs an operator PIN session (only while the device's requirePin switch is on). A function decides from the parsed body. */
  operator?: boolean | ((input: I) => boolean)
  write?: MobileWrite<I, P>
  /**
   * Answers whatever `X-Api-Version` says, or without it. Only for the app download: an app the server has become too new for
   * must still be able to fetch its successor. Every other check stays.
   */
  anyApiVersion?: boolean
}

/**
 * Wraps a `/api/mobile/v1` handler: master switch (404), API version (426, unless `anyApiVersion`), device token (401), optional operator session
 * (403 pin_required, unless the device's requirePin switch is off), then runs the handler as the device's principal so the server actions it calls see the device's session.
 *
 * A route with `write` answers a request that already committed with its original success BEFORE every refusal that depends on
 * state (the master switch, the PIN session, permissions, the order's status, stock): the scanner that lost the first reply
 * must never be told "not booked" for something that was. Only the version and device-token checks come first, also while the
 * API is off. The same
 * question is asked again when the handler refuses, so two copies of one request racing each other also both succeed.
 *
 * The handler returns the JSON body (200), `undefined` (204), or a `Response` for any other status.
 */
export function mobileRoute<P = Record<string, never>, I = undefined>(
  options: MobileRouteOptions<I, P>,
  handler: (req: Request, ctx: DeviceContext, params: P, input: I) => Promise<unknown>,
): (req: Request, route: { params: Promise<P> }) => Promise<Response> {
  return async (req, route) => {
    const respond = (result: unknown) => {
      if (result instanceof Response) return result
      if (result === undefined) return new Response(null, { status: 204, headers: NO_STORE })
      return mobileJson(result)
    }
    const wrongApiVersion = () => (options.anyApiVersion ? null : versionRefusal(req, { versionHeaderRequired: true }))
    try {
      const refusal = (await switchRefusal()) ?? wrongApiVersion()
      // While the API is off a write is still looked at, so that a committed one can be acknowledged; anything else stays 404.
      const off = refusal?.status === 404
      if (refusal && !(off && options.write)) return refusal

      const ctx = await authenticateDevice(req.headers.get('authorization'))
      if (!ctx) return off ? refusal! : mobileErrorResponse(401, 'unauthorized', 'The device token is missing, unknown or revoked.')
      // The gate stops at the switch, so a write looked at while off has not had its version checked yet.
      const wrongVersion = off ? wrongApiVersion() : null
      if (wrongVersion) return wrongVersion

      const params = (route?.params ? await route.params : {}) as P
      const write = options.write
      let input = undefined as I
      let findCommitted: (() => Promise<unknown>) | null = null
      const pinMissing = (parsed: I) => {
        const needsOperator = typeof options.operator === 'function' ? options.operator(parsed) : options.operator
        return Boolean(needsOperator && ctx.requirePin && !ctx.operator)
      }
      try {
        if (write) {
          input = write.parse(await readMobileJson(req, write.maxBytes), params)
          const gate = { writesAllowed: !off && !pinMissing(input) }
          findCommitted = () => runAsMobilePrincipal(ctx.session, () => write.committed(input, ctx, params, gate), ctx)
          const earlier = await findCommitted()
          if (earlier !== null) return respond(earlier)
        }
      } catch (error) {
        // While off, nothing but a committed request is acknowledged to exist.
        if (off && !(error instanceof MobileApiError && error.status === 409)) return refusal!
        throw error
      }
      if (off) return refusal!

      if (pinMissing(input)) {
        return mobileErrorResponse(403, 'pin_required', 'Sign in with your PIN to do this.')
      }

      try {
        return respond(await runAsMobilePrincipal(ctx.session, () => handler(req, ctx, params, input), ctx))
      } catch (error) {
        const committed = findCommitted ? await findCommitted() : null
        if (committed !== null) return respond(committed)
        throw error
      }
    } catch (error) {
      return mobileErrorFrom(error)
    }
  }
}
