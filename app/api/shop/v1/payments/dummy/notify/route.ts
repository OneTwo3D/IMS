import { applyPaymentNotification } from '@/lib/domain/cart/checkout/pay'
import type { PaymentProvider } from '@/lib/domain/cart/providers/payment'
import { SHOP_BODY_TIMEOUT_MS, SHOP_MAX_BODY_BYTES } from '@/lib/domain/cart/http/shop-route'
import { paymentProviderById } from '@/lib/domain/cart/providers/payment'
import { isCartEngineEnabled } from '@/lib/domain/cart/settings'
import { checkRateLimit } from '@/lib/security/rate-limit'
import { readLimitedRequestBody } from '@/lib/security/read-limited-request-body'
import { getClientIp } from '@/lib/request-ip'

/**
 * POST /api/shop/v1/payments/dummy/notify: the dummy payment provider's notification (docs/shop-api.md). PUBLIC: a provider has no service
 * credential, and its signature is what is trusted. 404 while the switch is off and wherever the dummy provider may not run. Every answer holds the
 * one word `done`; only the status says more. Nothing of the body or the headers is logged.
 *
 * The provider is the dummy whatever `cart_payment_provider` says now: a late notification must reach the provider that took the payment.
 */

/** A sender's limit. */
const NOTIFICATIONS_PER_MINUTE = 120

const answer = (status: 200 | 400 | 404 | 429 | 500 | 503, headers: Record<string, string> = {}) =>
  new Response('done', { status, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8', ...headers } })

export type DummyNotificationDependencies = {
  isEnabled: () => Promise<boolean>
  /** The dummy provider, or none where `dummyPaymentAllowed` says it may not run. */
  provider: () => PaymentProvider | null
  checkRateLimit: typeof checkRateLimit
  apply: typeof applyPaymentNotification
  clientIp: (headers: Headers) => string | null
}

const DEPENDENCIES: DummyNotificationDependencies = {
  isEnabled: isCartEngineEnabled,
  provider: () => paymentProviderById('dummy'),
  checkRateLimit,
  apply: applyPaymentNotification,
  clientIp: getClientIp,
}

export async function handleDummyNotification(req: Request, dependencies: DummyNotificationDependencies = DEPENDENCIES): Promise<Response> {
  try {
    if (!(await dependencies.isEnabled())) return answer(404)
    const provider = dependencies.provider()
    if (!provider) return answer(404)
    // By the sender's address, so that no sender can use up another's share. Where no address is known (no trusted proxy configured) there is
    // no limit here: one share for all would let one sender shut the provider out.
    const sender = dependencies.clientIp(req.headers)
    if (sender !== null) {
      const limit = await dependencies.checkRateLimit(`shop-notify:${sender}`, NOTIFICATIONS_PER_MINUTE, 60_000)
      if (!limit.allowed) return answer(429, { 'Retry-After': String(limit.retryAfterSec) })
    }
    const read = await readLimitedRequestBody(req, { maxBytes: SHOP_MAX_BODY_BYTES, timeoutMs: SHOP_BODY_TIMEOUT_MS, emptyBodyAllowed: true, keepBytes: true })
    if (!read.ok) return answer(400)
    const { status } = await dependencies.apply(provider, { headers: req.headers, rawBody: read.bytes! }, new Date())
    return answer(status)
  } catch (error) {
    console.error('[shop-api] unhandled error', error instanceof Error ? error.name : typeof error)
    return answer(500)
  }
}

export async function POST(req: Request): Promise<Response> {
  return handleDummyNotification(req)
}
