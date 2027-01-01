import { readLimitedRequestBody } from '@/lib/security/read-limited-request-body'
import { checkRateLimit } from '@/lib/security/rate-limit'
import { CUSTOMER_ID } from '../basket/input'
import type { CartOwner, CartResult } from '../basket/service'
import { isCartEngineEnabled } from '../settings'
import { authenticateShopClient, type ShopClientContext } from './service-auth'

/**
 * THE ONE DOOR OF THE SHOP API, /api/shop/v1 (docs/cart-engine.md, "Shop API: access"). In this order: the switch (404), the API version (426),
 * the service credential (401), the request limit (429), the body (400), the handler. While the switch is off the API does not exist. No answer
 * and no log line holds a token or a value of the request, and the text of an unexpected error goes nowhere. One route does not go through here: the
 * test payment provider's notification (app/api/shop/v1/payments/dummy/notify), which has no credential and is trusted by its signature.
 *
 * Our code reads nothing of the body before the credential is checked. The framework takes it in before that (docs, "Shop API: access").
 */

export const SHOP_API_VERSION = 1
export const SHOP_MAX_BODY_BYTES = 128 * 1024
/** How long one wait for the next piece of a body may take. */
export const SHOP_BODY_TIMEOUT_MS = 10_000
/** One credential serves all the shop's customers, so this only stops a runaway client. */
export const SHOP_RATE_LIMIT_PER_MINUTE = 1200

/** Every code of the API with its status. */
export const SHOP_ERROR_STATUS = {
  invalid: 400, // details.faults names the fields
  unauthorized: 401,
  not_found: 404, // also: the switch is off, and a basket that is not the caller's
  conflict: 409, // details.currentVersion
  checkout_in_progress: 409, // details.status, details.checkoutId
  // Checkout: the codes of starting, paying and completing one (docs/shop-api.md, "Checkout codes").
  basket_changed: 409, // details.currentVersion
  total_changed: 409, // details.quote
  incomplete: 409, // details.quote
  out_of_stock: 409, // details.shortages
  payment_under_review: 409, // details.checkoutId
  stale: 409,
  expired: 409,
  already_paid: 409,
  not_paid: 409,
  order_gone: 409,
  cross_border_not_supported: 422,
  gift_card_unavailable: 422,
  store_credit_not_supported: 422,
  no_exchange_rate: 422,
  contact_missing: 422,
  address_incomplete: 422,
  kit_not_usable: 422,
  payment_not_configured: 503,
  provider_unreachable: 503, // ask again, do not start a new payment
  failed: 503,
  unsupported_version: 426,
  rate_limited: 429, // with Retry-After
  server_error: 500,
  not_configured: 503, // details.setting
} as const

export type ShopErrorCode = keyof typeof SHOP_ERROR_STATUS

/** What a refusal may say beyond its code. Never an entered value. */
export type ShopErrorDetails = {
  faults?: { field: string; why: string }[]
  currentVersion?: number | null
  setting?: string
  status?: 'PAYMENT_PENDING' | 'PAID'
  // Checkout.
  quote?: object // as `quoteDto` writes it
  shortages?: { productId: string; available: string; lineIndexes: number[] }[]
  checkoutId?: string
  checkoutVersion?: number
  holdExpiresAt?: string
  reason?: 'no_provider' | 'store_credit'
  scheme?: string | null
  deliveryTerms?: string | null
  creditTotal?: string
  currency?: string
  missing?: string[]
  lineIndexes?: number[]
}

export class ShopApiError extends Error {
  constructor(readonly status: number, readonly code: ShopErrorCode, message: string, readonly details?: ShopErrorDetails) {
    super(message)
    this.name = 'ShopApiError'
  }
}

/** The refusal of a code, with its status. Handlers and helpers refuse through this, so no status number is written twice. */
export const refusal = (code: ShopErrorCode, message: string, details?: ShopErrorDetails) => new ShopApiError(SHOP_ERROR_STATUS[code], code, message, details)

/** The one 404 of a checkout: none by that id, not the caller's, its basket gone, or no well-formed owner header. All answer the same bytes. */
export const noSuchCheckout = (): ShopApiError => refusal('not_found', 'No such checkout.')

/** The one 404 of a basket: none by that id, not the caller's, or no well-formed owner header. All three must answer the same bytes. */
export const noSuchBasket = (): ShopApiError => refusal('not_found', 'No such basket.')

/** The value of a basket service call, or its refusal thrown as the API answers it. Handlers never translate a failure themselves. */
export function cartValue<T>(result: CartResult<T>): T {
  if (result.ok) return result.value
  switch (result.code) {
    case 'not_found':
      throw noSuchBasket()
    case 'conflict':
      throw refusal('conflict', result.message, { currentVersion: result.currentVersion })
    case 'checkout_in_progress':
      throw refusal('checkout_in_progress', result.message, result.details)
    case 'invalid':
      // The service names its argument; the shop sends it as `version`.
      throw refusal('invalid', result.message, { faults: result.details?.map(({ field, why }) => ({ field: field === 'expectedVersion' ? 'version' : field, why })) })
  }
}

const GUEST_TOKEN = /^[0-9a-f]{64}$/

/**
 * Whose basket an existing basket is asked for as, from headers alone: X-Cart-Token (a guest) or X-Cart-Customer (a customer id). Both,
 * neither or an ill-formed value: null, and the route throws `noSuchBasket()`.
 */
export function cartOwnerFrom(req: Request): CartOwner | null {
  const token = req.headers.get('x-cart-token')
  const customerId = req.headers.get('x-cart-customer')
  if (token !== null && customerId === null) return GUEST_TOKEN.test(token) ? { kind: 'guest', token } : null
  if (customerId !== null && token === null) return CUSTOMER_ID.test(customerId) ? { kind: 'customer', customerId } : null
  return null
}

/** The owner of the basket a route is asked for, or the one 404. */
export function requireCartOwner(req: Request): CartOwner {
  const owner = cartOwnerFrom(req)
  if (!owner) throw noSuchBasket()
  return owner
}

class ShopReply {
  constructor(readonly status: number, readonly body: unknown) {}
}

/** The statuses `shopReply` takes: each has a body. */
export type ShopReplyStatus = 200 | 201 | 202

/** A handler's answer with a status other than 200. */
export const shopReply = (status: ShopReplyStatus, body: unknown): ShopReply => new ShopReply(status, body)

const NO_STORE = { 'Cache-Control': 'no-store' }

function errorResponse(error: ShopApiError, headers: Record<string, string> = {}): Response {
  const { code, message, details } = error
  return Response.json({ error: { code, message, details } }, { status: error.status, headers: { ...NO_STORE, ...headers } })
}

function respond(result: unknown): Response {
  if (result === undefined) return new Response(null, { status: 204, headers: NO_STORE })
  const reply = result instanceof ShopReply ? result : new ShopReply(200, result)
  return Response.json(reply.body, { status: reply.status, headers: NO_STORE })
}

const badBody = (why: 'too_long' | 'format') => refusal('invalid', 'The request body is not accepted.', { faults: [{ field: 'body', why }] })

/** The body as a JSON object. The reader's own refusal is never passed on. */
async function readBody(req: Request, allowEmpty: boolean, timeoutMs: number): Promise<Record<string, unknown>> {
  let parsed: unknown
  try {
    const read = await readLimitedRequestBody(req, { maxBytes: SHOP_MAX_BODY_BYTES, emptyBodyAllowed: true, strictUtf8: true, timeoutMs })
    if (!read.ok) throw badBody(read.response.status === 413 ? 'too_long' : 'format')
    if (read.body === '' && allowEmpty) return {}
    parsed = JSON.parse(read.body)
  } catch (error) {
    throw error instanceof ShopApiError ? error : badBody('format')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw badBody('format')
  return parsed as Record<string, unknown>
}

export type ShopRouteOptions<P, I> = {
  /** Given: the body is read, and this turns it into the handler's input. Absent: the body is never read. */
  parse?: (body: Record<string, unknown>, params: P) => I
  /** An empty body is `{}` rather than a refusal. */
  allowEmptyBody?: boolean
  /** For tests; absent is `SHOP_BODY_TIMEOUT_MS`. */
  bodyTimeoutMs?: number
}

/**
 * Wraps a /api/shop/v1 handler. The handler returns the JSON body (200), `undefined` (204) or `shopReply(status, body)`, and refuses by
 * throwing a `ShopApiError`.
 */
export function shopRoute<P = Record<string, never>, I = undefined>(
  options: ShopRouteOptions<P, I>,
  handler: (req: Request, ctx: ShopClientContext, params: P, input: I) => Promise<unknown>,
): (req: Request, route: { params: Promise<P> }) => Promise<Response> {
  return async (req, route) => {
    try {
      // Our code looks at nothing of the request before this.
      if (!(await isCartEngineEnabled())) return errorResponse(refusal('not_found', 'Not found.'))
      if (req.headers.get('x-api-version') !== String(SHOP_API_VERSION)) {
        return errorResponse(refusal('unsupported_version', `This server speaks shop API version ${SHOP_API_VERSION}. Send X-Api-Version: ${SHOP_API_VERSION}.`))
      }
      const ctx = await authenticateShopClient(req.headers.get('authorization'))
      if (!ctx) return errorResponse(refusal('unauthorized', 'The service credential is missing, unknown or revoked.'), { 'WWW-Authenticate': 'Bearer' })
      // Fails open: a limiter that is down must not close the shop.
      const limit = await checkRateLimit(`shop-api:${ctx.clientId}`, SHOP_RATE_LIMIT_PER_MINUTE, 60_000)
      if (!limit.allowed) return errorResponse(refusal('rate_limited', 'Too many requests.'), { 'Retry-After': String(limit.retryAfterSec) })

      const params = await route.params
      const input = (options.parse ? options.parse(await readBody(req, options.allowEmptyBody === true, options.bodyTimeoutMs ?? SHOP_BODY_TIMEOUT_MS), params) : undefined) as I
      return respond(await handler(req, ctx, params, input))
    } catch (error) {
      if (error instanceof ShopApiError) return errorResponse(error)
      console.error('[shop-api] unhandled error', error instanceof Error ? error.name : typeof error)
      return errorResponse(refusal('server_error', 'Something went wrong on the server.'))
    }
  }
}
