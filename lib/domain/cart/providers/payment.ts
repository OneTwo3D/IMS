import { getSettingValue } from '@/lib/settings-store'
import { CART_PAYMENT_PROVIDER_KEY } from '../settings'
import type { Money } from '../quote/types'
import { dummyPaymentAllowed, dummyPaymentProvider } from './dummy-payment'
import type { PaymentState } from './payment-states'

export type { PaymentState }

/**
 * WHAT A PAYMENT PROVIDER IS TO THE WEBSHOP (docs/cart-engine.md, "Payment", which holds the contract every real one must meet). The only one is the
 * dummy, which takes no money.
 */
export interface PaymentProvider {
  readonly id: string
  /** The way of paying, as staff read it on the order. */
  readonly title: string
  /**
   * Idempotent by `checkoutId` ALONE, also for simultaneous calls and where `returnUrl` or `hint` differ: it answers the same reference and takes no
   * second payment. A reference is never that of another checkout, at any provider.
   */
  start(req: { checkoutId: string; amount: Money; currency: string; returnUrl: string | null; hint?: string }): Promise<{ reference: string; state: PaymentState; amount: Money; currency: string; redirectUrl: string | null }>
  /** `redirectUrl`: where a customer goes to finish a payment that is still pending. */
  status(reference: string): Promise<{ state: PaymentState; amount: Money; currency: string; redirectUrl?: string | null }>
  /** Success says what was taken, as `start` says what was authorised. */
  capture(reference: string, amount: Money): Promise<{ ok: true; amount: Money; currency: string } | { ok: false; code?: string }>
  /**
   * `key` names one refund of this payment: the same key again is that refund and gets the first answer, also a refusal; with another amount it is
   * refused.
   */
  refund(reference: string, amount: Money, key: string): Promise<{ ok: boolean; code?: string }>
  /** `rawBody`: the bytes as received. Nothing in them is read before their signature holds. */
  verifyNotification(req: { headers: Headers; rawBody: Uint8Array }): Promise<{ ok: true; reference: string; state: PaymentState; amount: Money; currency: string } | { ok: false }>
}

/** The provider of that id, or none: an unknown one, or the dummy where it may not run. */
export function paymentProviderById(id: string | null | undefined): PaymentProvider | null {
  return id === 'dummy' && dummyPaymentAllowed(process.env) ? dummyPaymentProvider() : null
}

/** The provider the setting names, or none. For a new payment: a checkout that has one keeps it (`paymentProviderById`). */
export async function resolvePaymentProvider(): Promise<PaymentProvider | null> {
  return paymentProviderById(await getSettingValue(CART_PAYMENT_PROVIDER_KEY))
}
