import type { CompleteResult } from '../checkout/complete'
import { ORDER_GONE_MESSAGE } from '../checkout/codes'
import type { PayResult, PendingReason } from '../checkout/pay'
import type { StartResult } from '../checkout/start'
import { readCheckout } from '../checkout/view'
import type { CartOwner } from '../basket/service'
import { quoteDto } from './dto'
import { cartOwnerFrom, noSuchBasket, noSuchCheckout, refusal, ShopApiError } from './shop-route'

/**
 * HOW THE ANSWERS OF THE CHECKOUT SERVICES ARE SAID TO THE SHOP. The services decide; this only translates. Every code of theirs is a code of the
 * API (`SHOP_ERROR_STATUS`): a new one does not compile here until it has a status.
 */

type Refused<R> = Extract<R, { ok: false }>

/** Every code a checkout service can refuse with, and the one reason of a pending payment that is answered as a refusal. */
export type CheckoutServiceCode =
  | Refused<StartResult>['code'] | Refused<PayResult>['code'] | Refused<CompleteResult>['code'] | Extract<PendingReason, 'provider_unreachable'>

const UNDER_REVIEW = 'Your payment is being checked.'
export const underReview = (checkoutId: string): ShopApiError => refusal('payment_under_review', UNDER_REVIEW, { checkoutId })

export const orderGone = (): ShopApiError => refusal('order_gone', ORDER_GONE_MESSAGE)

/** The owner headers of a checkout route, or the one 404 of a checkout. */
export function requireCheckoutOwner(req: Request): CartOwner {
  const owner = cartOwnerFrom(req)
  if (!owner) throw noSuchCheckout()
  return owner
}

/** The caller's checkout, or the one 404. */
export async function ownedCheckout(checkoutId: string, owner: CartOwner) {
  const found = await readCheckout(checkoutId, owner, new Date())
  if (!found.ok) throw noSuchCheckout()
  return found
}

/** A start that answered no checkout. */
export function startRefusal(result: Refused<StartResult>): ShopApiError {
  switch (result.code) {
    case 'not_found':
      return noSuchBasket()
    case 'total_changed':
      return refusal(result.code, 'The price is another than the one expected. The new quote is given.', { quote: quoteDto(result.quote) })
    case 'incomplete':
      return refusal(result.code, 'The basket cannot be priced as it is. The quote says why.', { quote: quoteDto(result.quote) })
  }
  if (result.shortages) {
    return refusal(result.code, result.message, { shortages: result.shortages.map(({ productId, available, lineIndexes }) => ({ productId, available, lineIndexes: [...lineIndexes] })) })
  }
  // Picked by name: a detail added to the service does not reach the shop by itself.
  const given: Partial<{ currentVersion: number; status: 'PAYMENT_PENDING' | 'PAID'; checkoutId: string; scheme: string | null; deliveryTerms: string | null; creditTotal: string; currency: string; missing: string[]; lineIndexes: number[] }> = result.details ?? {}
  const { currentVersion, status, checkoutId, scheme, deliveryTerms, creditTotal, currency, missing, lineIndexes } = given
  return refusal(result.code, result.message, { currentVersion, status, checkoutId, scheme, deliveryTerms, creditTotal, currency, missing, lineIndexes })
}

/**
 * The answer of a payment, or its refusal thrown. A checkout that staff hold or have settled answers `payment_under_review` whatever the payment
 * came to, so that paying and reading it never say different things.
 */
export async function payAnswer(result: PayResult, checkoutId: string, owner: CartOwner) {
  if (!result.ok && result.code === 'not_found') throw noSuchCheckout()
  const flagged = result.ok && result.status === 'PAYMENT_PENDING' && result.pending === 'under_review'
  if (flagged) throw underReview(checkoutId)
  const found = await ownedCheckout(checkoutId, owner)
  if (found.underReview) throw underReview(checkoutId)
  if (found.orderGone) throw orderGone()
  if (!result.ok) {
    const given: Partial<{ checkoutVersion: number; currentVersion: number | null; holdExpiresAt: string; reason: 'no_provider' | 'store_credit'; checkoutId: string }> = result.details
    const { checkoutVersion, currentVersion, holdExpiresAt, reason, checkoutId: named } = given
    throw refusal(result.code, result.message, { checkoutVersion, currentVersion, holdExpiresAt, reason, checkoutId: named })
  }
  if (result.status === 'PAYMENT_PENDING') {
    switch (result.pending) {
      case 'provider_unreachable':
        throw refusal('provider_unreachable', 'The payment provider did not answer. Ask again; do not start a new payment.')
      case 'under_review': // thrown above
        throw underReview(checkoutId)
      case 'provider':
      case 'other_provider':
        break
      default: {
        const unknown: never = result.pending // a new reason does not compile until it is answered here
        throw new Error(`cart_pending_reason ${String(unknown)}`)
      }
    }
  }
  return { status: result.status, redirectUrl: result.redirectUrl }
}

/** The answer of a completion, or its refusal thrown. */
export async function completeAnswer(result: CompleteResult, checkoutId: string, owner: CartOwner) {
  if (result.ok) return { orderNumber: result.orderNumber, replayed: result.replayed }
  if (result.code === 'not_found') throw noSuchCheckout()
  if ((await ownedCheckout(checkoutId, owner)).underReview) throw underReview(checkoutId)
  throw refusal(result.code, result.message)
}
