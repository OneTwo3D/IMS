import { createHmac, timingSafeEqual } from 'node:crypto'

import { toDecimal } from '@/lib/domain/math/decimal'
import { readInstanceIdentity } from '@/lib/ops/instance-identity'
import { getSettingValue } from '@/lib/settings-store'
import type { Money } from '../quote/types'
import type { PaymentProvider } from './payment'
import { PAYMENT_STATES, type PaymentState } from './payment-states'

/**
 * A PAYMENT PROVIDER THAT TAKES NO MONEY, for trying the checkout. It says "authorised" for nothing, so it runs only on an instance declared as
 * something other than production; every method asks that again on every call. What it remembers is kept in this process only: after a restart it
 * answers `start` anew, and `status` throws for a reference it no longer knows.
 */
export class DummyPaymentRefusedError extends Error {
  override readonly name = 'DummyPaymentRefusedError'
}

export const DUMMY_SECRET_KEY = 'cart_dummy_payment_secret'
/** HMAC-SHA256 of the raw body under that secret, as 64 hex characters. */
export const DUMMY_SIGNATURE_HEADER = 'x-cart-payment-signature'

export const dummyReference = (checkoutId: string) => `dummy_${checkoutId}`

/** A DECLARED role, and not production. A mistyped role is null here, although the instance identity does not call it production. */
export function dummyPaymentAllowed(env: Record<string, string | undefined>): boolean {
  const { declaredRole } = readInstanceIdentity(env)
  return declaredRole !== null && declaredRole !== 'production'
}

type Answer = { ok: boolean; code?: string }
type Payment = { state: PaymentState; amount: Money; currency: string; captured: Money | null; refunded: string; refunds: Map<string, { amount: Money; answer: Answer }> }
const payments = new Map<string, Payment>()
/** How many payments this process's dummy holds: for a test that two calls made one. */
export const dummyPaymentCount = () => payments.size

const STATES: readonly unknown[] = PAYMENT_STATES
const isAmount = (value: unknown): value is Money => typeof value === 'string' && /^\d{1,14}(\.\d{1,4})?$/.test(value)

function signatureHolds(secret: string, rawBody: Uint8Array, given: string | null): boolean {
  if (given === null || !/^[0-9a-f]{64}$/i.test(given)) return false
  const expected = createHmac('sha256', secret).update(rawBody).digest()
  const signed = Buffer.from(given, 'hex')
  return signed.length === expected.length && timingSafeEqual(signed, expected)
}

function refundOnce(payment: Payment, amount: Money): Answer {
  if (payment.captured === null) return { ok: false, code: 'not_captured' }
  const refunded = toDecimal(payment.refunded).add(toDecimal(amount))
  if (refunded.gt(toDecimal(payment.captured))) return { ok: false, code: 'amount_too_high' }
  payment.refunded = refunded.toFixed()
  return { ok: true }
}

export function dummyPaymentProvider(env: Record<string, string | undefined> = process.env): PaymentProvider {
  const guard = () => {
    if (!dummyPaymentAllowed(env)) throw new DummyPaymentRefusedError('The dummy payment provider runs only on an instance declared as not production')
  }
  return {
    id: 'dummy',
    title: 'Test payment',
    start: async ({ checkoutId, amount, currency, hint }) => {
      guard()
      const reference = dummyReference(checkoutId)
      let payment = payments.get(reference)
      if (!payment) payments.set(reference, (payment = { state: hint === 'fail' ? 'failed' : hint === 'pending' ? 'pending' : 'authorised', amount, currency, captured: null, refunded: '0', refunds: new Map() }))
      return { reference, state: payment.state, amount: payment.amount, currency: payment.currency, redirectUrl: null }
    },
    status: async (reference) => {
      guard()
      const payment = payments.get(reference)
      if (!payment) throw new Error('unknown_reference')
      return { state: payment.state, amount: payment.amount, currency: payment.currency, redirectUrl: null }
    },
    capture: async (reference, amount) => {
      guard()
      const payment = payments.get(reference)
      if (!payment) return { ok: false, code: 'unknown_reference' }
      if (payment.state !== 'authorised') return { ok: false, code: 'not_authorised' }
      const took = (captured: Money) => ({ ok: true as const, amount: captured, currency: payment.currency })
      if (payment.captured !== null) return toDecimal(payment.captured).eq(toDecimal(amount)) ? took(payment.captured) : { ok: false, code: 'already_captured' }
      if (toDecimal(amount).gt(toDecimal(payment.amount))) return { ok: false, code: 'amount_too_high' }
      payment.captured = amount
      return took(amount)
    },
    refund: async (reference, amount, key) => {
      guard()
      const payment = payments.get(reference)
      if (!payment) return { ok: false, code: 'unknown_reference' }
      const asked = payment.refunds.get(key)
      if (asked) return toDecimal(asked.amount).eq(toDecimal(amount)) ? asked.answer : { ok: false, code: 'key_reused' }
      const answer = refundOnce(payment, amount)
      payment.refunds.set(key, { amount, answer })
      return answer
    },
    verifyNotification: async ({ headers, rawBody }) => {
      guard()
      const secret = await getSettingValue(DUMMY_SECRET_KEY)
      // Without a secret nothing is accepted: an HMAC under an empty one could be made by anyone.
      if (!secret || !signatureHolds(secret, rawBody, headers.get(DUMMY_SIGNATURE_HEADER))) return { ok: false }
      let body: unknown
      try {
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody))
      } catch {
        return { ok: false }
      }
      const { reference, state, amount, currency } = (body ?? {}) as Record<string, unknown>
      if (typeof reference !== 'string' || reference === '' || !STATES.includes(state) || !isAmount(amount) || typeof currency !== 'string') return { ok: false }
      return { ok: true, reference, state: state as PaymentState, amount, currency }
    },
  }
}
