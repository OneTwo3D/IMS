import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { endCheckout } from '../checkout/holds'

/**
 * OLD BASKETS. A basket past its expiry becomes EXPIRED and loses what names its owner; 30 days later it is deleted with its lines. A CONVERTED
 * basket is neither. A basket with money on its way (or a checkout staff must still look at) is left alone, whatever its age.
 *
 * One short transaction per basket, under the basket's row lock and then its checkouts' rows, the order of every webshop writer (docs/cart-engine.md);
 * the basket is judged again under the lock, as its owner may be writing at that moment. One basket that fails does not stop the others.
 */

export const EXPIRED_CART_KEPT_DAYS = 30
/** Baskets one run touches, unless told otherwise. */
const RUN_LIMIT = 500
const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const

/** `more`: a basket that is due was left for a later run. */
export type CartExpiryResult = { expired: number; deleted: number; failed: number; more: boolean }

/** A checkout that keeps its basket as it is. */
const keepsBasket = (now: Date): Prisma.CartCheckoutWhereInput[] => [
  { status: 'STARTED', holdExpiresAt: { gt: now } },
  { status: { in: ['PAYMENT_PENDING', 'PAID'] } },
  { needsAttentionAt: { not: null }, salesOrderId: null },
]

const deletableBefore = (now: Date) => new Date(now.getTime() - EXPIRED_CART_KEPT_DAYS * 86_400_000)

/** The rows of the basket and of its checkouts are locked, and the basket is still what made it a candidate and nothing keeps it. */
async function lockDue(tx: Prisma.TransactionClient, id: string, where: Prisma.CartWhereInput, now: Date): Promise<boolean> {
  await tx.$queryRaw`SELECT "id" FROM "carts" WHERE "id" = ${id} FOR UPDATE`
  await tx.$queryRaw`SELECT "id" FROM "cart_checkouts" WHERE "cart_id" = ${id} ORDER BY "id" FOR UPDATE`
  return (await tx.cart.count({ where: { AND: [{ id }, where, { checkouts: { none: { OR: keepsBasket(now) } } }] } })) === 1
}

async function expire(tx: Prisma.TransactionClient, id: string) {
  // Only an outdated one is left: a STARTED checkout with a live hold keeps the basket.
  for (const checkout of await tx.cartCheckout.findMany({ where: { cartId: id, status: 'STARTED' }, select: { id: true } })) {
    await endCheckout(tx, checkout.id, ['STARTED'], 'EXPIRED')
  }
  await tx.cartCheckout.updateMany({ where: { cartId: id }, data: { frozenInput: Prisma.DbNull } })
  await tx.cart.update({
    where: { id },
    data: { status: 'EXPIRED', vatNumber: null, eori: null, contactName: null, contactEmail: null, contactPhone: null, shipTo: Prisma.DbNull, billTo: Prisma.DbNull, codes: [] },
  })
}

/** A checkout with an order stays (the database detaches it); one without goes here, with its holds, and never by the database's rule alone. */
async function remove(tx: Prisma.TransactionClient, id: string) {
  const unordered: Prisma.CartCheckoutWhereInput = { cartId: id, salesOrderId: null }
  await tx.cartStockHold.deleteMany({ where: { checkout: unordered } })
  await tx.cartCheckout.deleteMany({ where: unordered })
  await tx.cartCheckout.updateMany({ where: { cartId: id }, data: { frozenInput: Prisma.DbNull } })
  await tx.cart.delete({ where: { id } })
}

/**
 * Expires what is due at `now`, then deletes what was EXPIRED for long enough BEFORE this run; together at most `limit` baskets, half of them kept
 * for deletion where that much is due, so that a full list of one kind does not hold back the other. `failed` counts the baskets that could not be
 * done: each is logged by its id and the error's class, never by the error's text, which could hold an address.
 */
export async function expireCarts(now: Date, limit: number = RUN_LIMIT): Promise<CartExpiryResult> {
  const result: CartExpiryResult = { expired: 0, deleted: 0, failed: 0, more: false }
  const due: { expired: Prisma.CartWhereInput; deleted: Prisma.CartWhereInput } = {
    expired: { status: 'ACTIVE', expiresAt: { lte: now } },
    deleted: { status: 'EXPIRED', expiresAt: { lte: deletableBefore(now) } },
  }
  // Kept baskets are left out here already, so that they do not use up the run's limit. One more than the limit shows that more is waiting.
  const candidates = (where: Prisma.CartWhereInput) =>
    db.cart.findMany({ where: { AND: [where, { checkouts: { none: { OR: keepsBasket(now) } } }] }, select: { id: true }, orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }], take: limit + 1 })
  // Both lists are read before anything is written: a basket expired in this run is deleted by a later one.
  const [expirable, deletable] = [await candidates(due.expired), await candidates(due.deleted)]
  const toExpire = expirable.slice(0, limit - Math.min(deletable.length, Math.floor(limit / 2)))
  const toDelete = deletable.slice(0, limit - toExpire.length)
  result.more = expirable.length > toExpire.length || deletable.length > toDelete.length

  for (const [done, rows, act] of [['expired', toExpire, expire], ['deleted', toDelete, remove]] as const) {
    for (const { id } of rows) {
      try {
        const acted = await db.$transaction(async (tx) => {
          if (!(await lockDue(tx, id, due[done], now))) return false
          await act(tx, id)
          return true
        }, TX_OPTIONS)
        if (acted) result[done] += 1
      } catch (error) {
        result.failed += 1
        console.error(`cart-expiry: basket ${id} could not be ${done} (${error instanceof Error ? error.constructor.name : typeof error})`)
      }
    }
  }
  return result
}
