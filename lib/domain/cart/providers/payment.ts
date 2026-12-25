import { getSettingValue } from '@/lib/settings-store'
import { CART_PAYMENT_PROVIDER_KEY } from '../settings'
import type { Money } from '../quote/types'
import { dummyPaymentAllowed, dummyPaymentProvider } from './dummy-payment'

/**
 * WHAT A PAYMENT PROVIDER IS TO THE WEBSHOP (docs/cart-engine.md, "Payment", which holds the contract every real one must meet). The only one is the
 * dummy, which takes no money.
 */
export type PaymentState = 'authorised' | 'failed' | 'pending'

export interface PaymentProvider {
  readonly id: string
  /** Idempotent per `checkoutId`: a repeated start answers the same reference and takes no second payment. */
  start(req: { checkoutId: string; amount: Money; currency: string; returnUrl: string | null; hint?: string }): Promise<{ reference: string; state: PaymentState; redirectUrl: string | null }>
  status(reference: string): Promise<{ state: PaymentState; amount: Money; currency: string }>
  capture(reference: string, amount: Money): Promise<{ ok: boolean; code?: string }>
  refund(reference: string, amount: Money): Promise<{ ok: boolean; code?: string }>
  /** `rawBody`: the body as received. Nothing in it is read before its signature holds. */
  verifyNotification(req: { headers: Headers; rawBody: string }): Promise<{ ok: true; reference: string; state: PaymentState; amount: Money; currency: string } | { ok: false }>
}

/** The provider the setting names, or none: no setting, an unknown value, or the dummy where it may not run. */
export async function resolvePaymentProvider(): Promise<PaymentProvider | null> {
  if ((await getSettingValue(CART_PAYMENT_PROVIDER_KEY)) !== 'dummy') return null
  return dummyPaymentAllowed(process.env) ? dummyPaymentProvider() : null
}
