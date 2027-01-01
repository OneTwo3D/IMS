'use server'

import { revalidatePath } from 'next/cache'
import { freshAuthFailureResult, requireFreshPermission, requirePermission } from '@/lib/auth/server'
import type { FreshAuthFailureResult } from '@/lib/auth/session-gates'
import { dealWithCheckoutPayment, listCheckoutsNeedingStaff, markCheckoutChecked, markEoriChecked, retryCheckout, type StaffPage, type StaffResult } from '@/lib/domain/cart/checkout/staff'

/**
 * SYNC > EXCEPTIONS: WEBSHOP CHECKOUTS THAT NEED STAFF (lib/domain/cart/checkout/staff). The list and the four actions need `sales.process`,
 * checked here; the actions need a fresh sign-in as well.
 */

export type CartCheckoutPage = StaffPage
export type CartCheckoutActionResult = StaffResult | FreshAuthFailureResult

export async function listCartCheckoutsNeedingAttention(page = 0): Promise<CartCheckoutPage> {
  await requirePermission('sales.process')
  return listCheckoutsNeedingStaff(page)
}

/** After an action: the page is drawn again. */
function answered(result: StaffResult): StaffResult {
  revalidatePath('/sync/exceptions')
  return result
}

/** A sign-in that is not fresh is answered, so that the page can ask for one. Anything else is thrown. */
function refused(error: unknown): FreshAuthFailureResult {
  const freshAuthFailure = freshAuthFailureResult(error)
  if (freshAuthFailure) return freshAuthFailure
  throw error
}

export async function retryCartCheckoutCompletion(checkoutId: string): Promise<CartCheckoutActionResult> {
  try {
    await requireFreshPermission('sales.process')
    return answered(await retryCheckout(checkoutId))
  } catch (error) {
    return refused(error)
  }
}

export async function cartCheckoutPaymentDealtWith(checkoutId: string, reason: string, version: string): Promise<CartCheckoutActionResult> {
  try {
    const session = await requireFreshPermission('sales.process')
    return answered(await dealWithCheckoutPayment(checkoutId, { reason, version, userId: session.user.id }))
  } catch (error) {
    return refused(error)
  }
}

export async function cartCheckoutChecked(checkoutId: string, reason: string, version: string): Promise<CartCheckoutActionResult> {
  try {
    const session = await requireFreshPermission('sales.process')
    return answered(await markCheckoutChecked(checkoutId, { reason, version, userId: session.user.id }))
  } catch (error) {
    return refused(error)
  }
}

export async function cartCheckoutBusinessIdChecked(checkoutId: string): Promise<CartCheckoutActionResult> {
  try {
    const session = await requireFreshPermission('sales.process')
    return answered(await markEoriChecked(checkoutId, session.user.id))
  } catch (error) {
    return refused(error)
  }
}
