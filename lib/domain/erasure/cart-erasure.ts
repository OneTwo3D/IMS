import { randomUUID } from 'node:crypto'
import { Prisma } from '@/app/generated/prisma/client'

/**
 * WHAT ERASURE DOES TO THE WEBSHOP'S BASKETS AND CHECKOUTS (docs/erasure.md). Prisma calls only, on the erasure's own transaction: code here does not
 * import the cart engine.
 *
 * A basket is the subject's when it is the erased customer's, a GUEST basket (no customer) whose contact e-mail is one of the subject's, or one
 * whose checkout names an order being erased, whoever it now belongs to and whatever e-mail it holds. Its ACTIVE
 * and EXPIRED baskets are deleted, with their lines and their checkouts that have no order; a CONVERTED one stays, without anything that names anyone.
 * While money may still arrive for a matching basket, or has arrived and no order exists, nothing at all is erased.
 *
 * LOCKS, in the order of every webshop writer (docs/cart-engine.md): the customer's row (the caller's), the baskets' rows in id order, then their
 * checkouts' rows.
 */

/**
 * The refusal: a stable code, and a reason that says nothing about what was or was not erased. An erasure of several records may have erased some
 * before it met an open payment, so what was erased is said by the caller (cluster-erasure.ts).
 */
export const CART_ERASURE_REFUSED_CODE = 'webshop_payment_open'
export const CART_ERASURE_REFUSED = 'A webshop payment of this person is still open: finish or refund the open webshop payment, then try again'

/** A CONVERTED basket of an erased customer: a row has exactly one owner, and no token hashes to this. */
const ERASED_OWNER_PREFIX = 'erased:'

export type CartErasureSubject = {
  /**
   * The customer being erased, or null where only orders are: then the customer stays, and so do that customer's own baskets, except the one that
   * became an erased order.
   */
  customerId: string | null
  /** The orders being erased: the baskets that became them are erased with them. */
  orderIds: string[]
  /** The e-mails of the customer and of the orders being erased, as stored. */
  emails: (string | null | undefined)[]
}

/** A second, a wrong or an unconfirmed payment is flagged without ever being marked paid. */
const MONEY_FLAGS = ['duplicate_payment', 'payment_mismatch', 'payment_unclear']

/** A payment that may still arrive, or money taken for which there is no order. */
const OPEN_PAYMENT: Prisma.CartCheckoutWhereInput[] = [
  { status: 'PAYMENT_PENDING' },
  { status: 'PAID', salesOrderId: null },
  { salesOrderId: null, needsAttentionAt: { not: null }, OR: [{ paidAt: { not: null } }, { captureState: { not: null } }, { lastErrorCode: { in: MONEY_FLAGS } }] },
]

/** The entries that hold what staff wrote about a checkout (lib/domain/cart/checkout/staff.ts, "Payment dealt with" and "Checked"). */
const STAFF_REASON_ACTIONS = ['cart_checkout_payment_dealt_with', 'cart_checkout_checked']

/** What may surround an address, in and outside ASCII. Passed as a value, so that no database encoding has to read an escape. */
const AROUND_EMAIL = ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'

/**
 * The subject's baskets, in id order; with `lock` their rows are locked. E-mails are compared trimmed and in lower case, both sides by the database
 * (its lower case of a letter is not always that of JavaScript), as values and never as patterns; an empty one matches nothing.
 */
async function matchingCartIds(tx: Prisma.TransactionClient, subject: CartErasureSubject, lock: boolean): Promise<string[]> {
  const emails = [...new Set(subject.emails.filter((email): email is string => Boolean(email?.trim())))]
  if (!subject.customerId && emails.length === 0 && subject.orderIds.length === 0) return []
  const conditions: Prisma.Sql[] = []
  if (subject.customerId) conditions.push(Prisma.sql`"customer_id" = ${subject.customerId}`)
  if (emails.length > 0) conditions.push(Prisma.sql`("customer_id" IS NULL AND lower(btrim("contact_email", ${AROUND_EMAIL})) IN (SELECT lower(btrim("email", ${AROUND_EMAIL})) FROM unnest(${emails}::text[]) AS "email"))`)
  if (subject.orderIds.length > 0) conditions.push(Prisma.sql`"id" IN (SELECT "cart_id" FROM "cart_checkouts" WHERE "sales_order_id" = ANY(${subject.orderIds}::text[]) AND "cart_id" IS NOT NULL)`)
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "carts" WHERE ${Prisma.join(conditions, ' OR ')} ORDER BY "id" ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`
  return rows.map((row) => row.id)
}

const openPayment = async (tx: Prisma.TransactionClient, cartIds: string[]) => (await tx.cartCheckout.count({ where: { cartId: { in: cartIds }, OR: OPEN_PAYMENT } })) > 0

/**
 * Blanks the reason staff typed, on the entries of the orders being erased and on the entries about the person's checkouts (`metadata.checkoutId`):
 * those of their baskets and of those orders. It is free text, so matching the person's names in it is not enough. The rest of the entry, its
 * operational and money fields, stays. The entry is on the checkout, or on its order where it has one; that order may be another customer's by now,
 * so nothing else on it is touched. A checkout deleted with its basket before now is not found any more.
 */
async function blankStaffReasons(tx: Prisma.TransactionClient, cartIds: string[], orderIds: string[]) {
  if (cartIds.length === 0 && orderIds.length === 0) return
  const checkouts = await tx.cartCheckout.findMany({ where: { OR: [{ cartId: { in: cartIds } }, { salesOrderId: { in: orderIds } }] }, select: { id: true, salesOrderId: true } })
  const checkoutIds = checkouts.map((row) => row.id)
  // By `entityId` first, which is indexed.
  const entityIds = [...orderIds, ...checkoutIds, ...checkouts.flatMap((row) => row.salesOrderId ?? [])]
  await tx.$executeRaw`
    UPDATE "activity_logs" SET "metadata" = jsonb_set("metadata", '{reason}', '"[erased]"'::jsonb)
     WHERE "entityId" = ANY(${entityIds}::text[]) AND ("entityId" = ANY(${orderIds}::text[]) OR "metadata" ->> 'checkoutId' = ANY(${checkoutIds}::text[]))
       AND "action" = ANY(${STAFF_REASON_ACTIONS}::text[]) AND "metadata" ->> 'reason' IS NOT NULL`
}

/**
 * Erases the subject from the baskets. `refused` is the reason this call wrote nothing, with `code`; the caller then writes nothing either.
 * `cartsErased` counts the baskets deleted and those blanked.
 */
export async function eraseCartsInTx(
  tx: Prisma.TransactionClient,
  subject: CartErasureSubject,
): Promise<{ refused: string | null; code: typeof CART_ERASURE_REFUSED_CODE | null; cartsErased: number }> {
  const ids = await matchingCartIds(tx, subject, true)
  if (ids.length === 0) {
    await blankStaffReasons(tx, ids, subject.orderIds)
    return { refused: null, code: null, cartsErased: 0 }
  }
  await tx.$queryRaw`SELECT "id" FROM "cart_checkouts" WHERE "cart_id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`
  if (await openPayment(tx, ids)) return { refused: CART_ERASURE_REFUSED, code: CART_ERASURE_REFUSED_CODE, cartsErased: 0 }
  // Before any checkout goes: by it the entries are found.
  await blankStaffReasons(tx, ids, subject.orderIds)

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
  return { refused: null, code: null, cartsErased: carts.length }
}

/**
 * The refusal alone, for every record of a person at once, BEFORE anything is asked of the storefront (cluster-erasure.ts): the reason or null. It
 * takes no lock (member by member they would not be in id order, nor after the customer's): the erasure of each record judges again under its own.
 */
export async function cartErasureRefusalInTx(tx: Prisma.TransactionClient, customerIds: string[]): Promise<string | null> {
  const customers = await tx.customer.findMany({ where: { id: { in: customerIds }, gdprAnonymisedAt: null }, select: { id: true, email: true } })
  for (const customer of customers) {
    const orders = await tx.salesOrder.findMany({ where: { customerId: customer.id }, select: { id: true, customerEmail: true } })
    const ids = await matchingCartIds(tx, { customerId: customer.id, orderIds: orders.map((order) => order.id), emails: [customer.email, ...orders.map((order) => order.customerEmail)] }, false)
    if (ids.length > 0 && (await openPayment(tx, ids))) return CART_ERASURE_REFUSED
  }
  return null
}
