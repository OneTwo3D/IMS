import { randomUUID } from 'node:crypto'
import { Prisma } from '@/app/generated/prisma/client'

/**
 * WHAT ERASURE DOES TO THE WEBSHOP'S BASKETS AND CHECKOUTS (docs/erasure.md). Prisma calls only, on the erasure's own transaction: code here does not
 * import the cart engine.
 *
 * A basket is the subject's when it is the erased customer's, or a GUEST basket (no customer) whose contact e-mail is one of the subject's. Its ACTIVE
 * and EXPIRED baskets are deleted, with their lines and their checkouts that have no order; a CONVERTED one stays, without anything that names anyone.
 * While money may still arrive for a matching basket, or has arrived and no order exists, nothing at all is erased.
 *
 * LOCKS, in the order of every webshop writer (docs/cart-engine.md): the customer's row (the caller's), the baskets' rows in id order, then their
 * checkouts' rows.
 */

export const CART_ERASURE_REFUSED = 'A webshop payment of this person is still open, so nothing was erased: finish or refund the open webshop payment, then try again'

/** A CONVERTED basket of an erased customer: a row has exactly one owner, and no token hashes to this. */
const ERASED_OWNER_PREFIX = 'erased:'

export type CartErasureSubject = {
  /** The customer being erased, or null where only orders are (the customer stays, and so do that customer's own baskets). */
  customerId: string | null
  /** The e-mails of the customer and of the orders being erased, as stored. */
  emails: (string | null | undefined)[]
}

/** A second or a wrong payment is flagged without ever being marked paid. */
const MONEY_FLAGS = ['duplicate_payment', 'payment_mismatch']

/** A payment that may still arrive, or money taken for which there is no order. */
const OPEN_PAYMENT: Prisma.CartCheckoutWhereInput[] = [
  { status: 'PAYMENT_PENDING' },
  { status: 'PAID', salesOrderId: null },
  { salesOrderId: null, needsAttentionAt: { not: null }, OR: [{ paidAt: { not: null } }, { captureState: { not: null } }, { lastErrorCode: { in: MONEY_FLAGS } }] },
]

/** The subject's baskets, their rows locked in id order. E-mails are compared trimmed and in lower case, as values and never as patterns; an empty one matches nothing. */
async function matchingCartIds(tx: Prisma.TransactionClient, subject: CartErasureSubject): Promise<string[]> {
  const emails = [...new Set(subject.emails.map((email) => email?.trim().toLowerCase()).filter((email): email is string => Boolean(email)))]
  if (!subject.customerId && emails.length === 0) return []
  const conditions: Prisma.Sql[] = []
  if (subject.customerId) conditions.push(Prisma.sql`"customer_id" = ${subject.customerId}`)
  if (emails.length > 0) conditions.push(Prisma.sql`("customer_id" IS NULL AND lower(btrim("contact_email", E' \t\r\n')) IN (${Prisma.join(emails)}))`)
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "carts" WHERE ${Prisma.join(conditions, ' OR ')} ORDER BY "id" FOR UPDATE`
  return rows.map((row) => row.id)
}

const openPayment = async (tx: Prisma.TransactionClient, cartIds: string[]) => (await tx.cartCheckout.count({ where: { cartId: { in: cartIds }, OR: OPEN_PAYMENT } })) > 0

/**
 * Erases the subject from the baskets. `refused` is the reason nothing was written; the caller then writes nothing either. `cartsErased` counts the
 * baskets deleted and those blanked.
 */
export async function eraseCartsInTx(tx: Prisma.TransactionClient, subject: CartErasureSubject): Promise<{ refused: string | null; cartsErased: number }> {
  const ids = await matchingCartIds(tx, subject)
  if (ids.length === 0) return { refused: null, cartsErased: 0 }
  await tx.$queryRaw`SELECT "id" FROM "cart_checkouts" WHERE "cart_id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`
  if (await openPayment(tx, ids)) return { refused: CART_ERASURE_REFUSED, cartsErased: 0 }

  const carts = await tx.cart.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, customerId: true } })
  const open = carts.filter((cart) => cart.status !== 'CONVERTED').map((cart) => cart.id)
  const unordered: Prisma.CartCheckoutWhereInput = { cartId: { in: open }, salesOrderId: null }
  await tx.cartStockHold.deleteMany({ where: { checkout: unordered } })
  await tx.cartCheckout.deleteMany({ where: unordered })
  // Before the baskets go: what stays of their checkouts is detached from them and can no longer be found by basket.
  await tx.cartCheckout.updateMany({ where: { cartId: { in: ids } }, data: { frozenInput: Prisma.DbNull } })
  await tx.cart.deleteMany({ where: { id: { in: open } } })

  for (const cart of carts.filter((row) => row.status === 'CONVERTED')) {
    await tx.cart.update({
      where: { id: cart.id },
      data: {
        contactName: null, contactEmail: null, contactPhone: null, shipTo: Prisma.DbNull, billTo: Prisma.DbNull, vatNumber: null, eori: null, codes: [],
        ...(cart.customerId ? { customerId: null, guestTokenHash: `${ERASED_OWNER_PREFIX}${randomUUID()}` } : {}),
      },
    })
  }
  return { refused: null, cartsErased: carts.length }
}

/**
 * The refusal alone, for every record of a person at once, BEFORE anything is asked of the storefront (cluster-erasure.ts): the reason or null. The
 * erasure of each record judges again under its own locks.
 */
export async function cartErasureRefusalInTx(tx: Prisma.TransactionClient, customerIds: string[]): Promise<string | null> {
  const customers = await tx.customer.findMany({ where: { id: { in: customerIds }, gdprAnonymisedAt: null }, select: { id: true, email: true } })
  for (const customer of customers) {
    const orders = await tx.salesOrder.findMany({ where: { customerId: customer.id }, select: { customerEmail: true } })
    const ids = await matchingCartIds(tx, { customerId: customer.id, emails: [customer.email, ...orders.map((order) => order.customerEmail)] })
    if (ids.length > 0 && (await openPayment(tx, ids))) return CART_ERASURE_REFUSED
  }
  return null
}
