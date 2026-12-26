import { db } from '@/lib/db'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import type { CartCheckoutStatus } from '@/app/generated/prisma/client'
import { isStorableText } from '../basket/input'
import { readCart, type CartOwner } from '../basket/service'
import type { CompleteQuote, Money } from '../quote/types'

/**
 * A CHECKOUT AS ITS OWNER MAY SEE IT. It is reached through its basket only: another owner's, an unknown one and one whose basket is gone are all
 * `not_found`. It writes nothing.
 */

export type CheckoutView = {
  id: string
  status: CartCheckoutStatus
  cartId: string
  cartVersion: number
  amountDue: Money
  currency: string
  holdExpiresAt: string
  orderNumber: string | null // once completed
}

/**
 * `underReview`: staff have settled it by hand, or it is flagged for them and has no completed order. Its status says nothing to its owner then,
 * who must not pay again. `orderGone`: it is completed, and its order was removed since.
 */
export type CheckoutReading = { ok: true; checkout: CheckoutView; underReview: boolean; orderGone: boolean } | { ok: false; code: 'not_found' }

export async function readCheckout(checkoutId: string, owner: CartOwner, now: Date): Promise<CheckoutReading> {
  const notFound = { ok: false, code: 'not_found' } as const
  if (!isStorableText(checkoutId)) return notFound
  const row = await db.cartCheckout.findUnique({ where: { id: checkoutId } })
  if (!row?.cartId || !(await readCart(row.cartId, owner, now)).ok) return notFound
  const order = row.status === 'COMPLETED' && row.salesOrderId !== null
    ? await db.salesOrder.findUnique({ where: { id: row.salesOrderId }, select: { orderNumber: true, externalOrderNumber: true, id: true } })
    : null
  return {
    ok: true,
    orderGone: row.status === 'COMPLETED' && !order,
    underReview: row.settledByHandAt !== null || (row.needsAttentionAt !== null && row.status !== 'COMPLETED'),
    checkout: {
      id: row.id, status: row.status, cartId: row.cartId, cartVersion: row.cartVersion,
      amountDue: (row.frozenQuote as unknown as CompleteQuote).amountDue, currency: row.currency, holdExpiresAt: row.holdExpiresAt.toISOString(),
      orderNumber: order ? getSalesOrderReference(order) : null,
    },
  }
}
