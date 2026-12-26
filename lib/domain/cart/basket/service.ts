import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

import type { Prisma } from '@/app/generated/prisma/client'
import { resolveBaseCurrencyCode } from '@/lib/base-currency'
import { db } from '@/lib/db'
import { CustomerAnonymisedError, lockCustomerForOrderLink } from '@/lib/domain/erasure/customer-link'
import { endCheckout, lockLiveCheckouts } from '../checkout/holds'
import { quote, type QuoteDeps } from '../quote/gather-facts'
import type { Quote, QuoteAddress, QuoteInput } from '../quote/types'
import { checkChannel, checkCurrencyCode, checkLines, checkNewOwner, checkPatch, checkVersion, isStorableText, storedAddress, type CartFault } from './input'

/**
 * THE SHOP'S BASKETS (docs/cart-engine.md, "Basket service"). A basket stores no price: it is priced by `quote` alone. Every write runs in one
 * transaction that locks the basket's row and compares the version the caller read. Nothing here logs, and no refusal holds an entered value.
 */

export const GUEST_CART_DAYS = 30
export const CUSTOMER_CART_DAYS = 90

export type CartOwner = { kind: 'customer'; customerId: string } | { kind: 'guest'; token: string }

export type CartView = {
  id: string; owner: 'customer' | 'guest'; customerId: string | null; channel: string; currency: string
  customerType: 'private' | 'business'; vatNumber: string | null; eori: string | null
  contact: { name: string | null; email: string | null; phone: string | null }; shipTo: QuoteAddress | null; billTo: QuoteAddress | null
  codes: string[]; shippingOptionId: string | null; lines: { productId: string; quantity: number }[]
  status: 'ACTIVE' | 'CONVERTED' | 'EXPIRED'; version: number; expiresAt: string
}

export type CartPatch = Partial<Pick<CartView, 'currency' | 'customerType' | 'vatNumber' | 'eori' | 'contact' | 'shipTo' | 'billTo' | 'codes' | 'shippingOptionId'>>

export type CartFailure = {
  ok: false
  message: string
  currentVersion?: number // of 'conflict'
} & (
  | { code: 'not_found' | 'conflict'; details?: undefined }
  | { code: 'invalid'; details?: CartFault[] } // every fault of the call
  | { code: 'checkout_in_progress'; details: { status: 'PAYMENT_PENDING' | 'PAID'; checkoutId: string } } // a write while the basket's checkout is being paid or is paid
)
export type CartResult<T> = { ok: true; value: T } | CartFailure

const DAY_MS = 86_400_000
const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const

const notFound = (): CartFailure => ({ ok: false, code: 'not_found', message: 'No such basket.' })
const checkoutInProgress = (status: 'PAYMENT_PENDING' | 'PAID', checkoutId: string): CartFailure => ({ ok: false, code: 'checkout_in_progress', message: 'A payment for this basket is under way or made, so the basket cannot be changed.', details: { status, checkoutId } })
const conflict = (currentVersion: number): CartFailure => ({ ok: false, code: 'conflict', message: 'The basket has changed since it was read.', currentVersion })
const invalid = (details: CartFault[]): CartFailure => ({ ok: false, code: 'invalid', message: 'Some values of the request are not accepted.', details })

const WITH_LINES = { lines: { select: { productId: true, quantity: true }, orderBy: { position: 'asc' } } } satisfies Prisma.CartInclude
type CartRow = Prisma.CartGetPayload<{ include: typeof WITH_LINES }>

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')
const expiryFrom = (now: Date, customerId: string | null) => new Date(now.getTime() + (customerId === null ? GUEST_CART_DAYS : CUSTOMER_CART_DAYS) * DAY_MS)

/** The one answer to "is this the caller's basket", for guests and customers alike. An owner that is missing or untyped owns nothing. */
function ownedBy(row: CartRow, owner: CartOwner): boolean {
  if (owner?.kind === 'customer') return row.customerId !== null && row.customerId === owner.customerId
  if (owner?.kind !== 'guest' || typeof owner.token !== 'string' || row.guestTokenHash === null) return false
  const stored = Buffer.from(row.guestTokenHash)
  const given = Buffer.from(hashToken(owner.token))
  return stored.length === given.length && timingSafeEqual(stored, given)
}

/** A basket past its date counts as expired before any job has marked it. */
const statusAt = (row: CartRow, now: Date): CartView['status'] => (row.status === 'ACTIVE' && row.expiresAt <= now ? 'EXPIRED' : row.status)

function viewOf(row: CartRow, now: Date): CartView {
  return {
    id: row.id,
    owner: row.customerId === null ? 'guest' : 'customer',
    customerId: row.customerId,
    channel: row.channel,
    currency: row.currency,
    customerType: row.customerType === 'business' ? 'business' : 'private', // the database takes no other value
    vatNumber: row.vatNumber,
    eori: row.eori,
    contact: { name: row.contactName, email: row.contactEmail, phone: row.contactPhone },
    shipTo: storedAddress(row.shipTo),
    billTo: storedAddress(row.billTo),
    codes: row.codes,
    shippingOptionId: row.shippingOptionId,
    lines: row.lines.map(({ productId, quantity }) => ({ productId, quantity })),
    status: statusAt(row, now),
    version: row.version,
    expiresAt: row.expiresAt.toISOString(),
  }
}

/** Active in the currencies table, as the order forms require; the base currency always counts, as their lists have it, and comes first. */
export async function enabledCurrencyCodes(): Promise<string[]> {
  const base = await resolveBaseCurrencyCode(db)
  const active = await db.currency.findMany({ where: { active: true }, select: { code: true } })
  return [base, ...active.map((currency) => currency.code).filter((code) => code !== base).sort()]
}

async function checkEnabled(code: string | null | undefined, faults: CartFault[]): Promise<void> {
  if (typeof code === 'string' && !(await enabledCurrencyCodes()).includes(code)) faults.push({ field: 'currency', why: 'not_enabled' })
}

/** Under the customer's row lock, so that an erasure cannot pass between the check and the insert. */
async function canOwnABasket(tx: Prisma.TransactionClient, customerId: string): Promise<boolean> {
  try {
    await lockCustomerForOrderLink(tx, customerId)
  } catch (error) {
    if (error instanceof CustomerAnonymisedError) return false
    throw error
  }
  return (await tx.customer.findUnique({ where: { id: customerId }, select: { id: true } })) !== null
}

export async function createCart(input: {
  owner: { kind: 'customer'; customerId: string } | { kind: 'guest' }
  currency: string
  channel?: string
}): Promise<CartResult<{ cart: CartView; guestToken: string | null }>> {
  const faults: CartFault[] = []
  const given: Partial<typeof input> = input ?? {}
  const currency = checkCurrencyCode(given.currency, faults)
  const channel = checkChannel(given.channel, faults)
  await checkEnabled(currency, faults)
  const owner = checkNewOwner(given.owner, faults)
  const customerId = owner?.customerId ?? null
  const guestToken = owner && customerId === null ? randomBytes(32).toString('hex') : null
  const now = new Date()

  return db.$transaction(async (tx) => {
    if (customerId !== null && !(await canOwnABasket(tx, customerId))) faults.push({ field: 'customerId', why: 'unknown' })
    if (faults.length > 0) return invalid(faults)
    const row = await tx.cart.create({
      data: { customerId, guestTokenHash: guestToken === null ? null : hashToken(guestToken), channel, currency: currency!, expiresAt: expiryFrom(now, customerId) },
      include: WITH_LINES,
    })
    return { ok: true as const, value: { cart: viewOf(row, now), guestToken } }
  }, TX_OPTIONS)
}

/**
 * Locks the basket's row until the transaction ends and reads it; null where it is not the caller's. Its status is that at `now`, or, without one, at the instant the lock is had. The order of the
 * webshop's locks (docs/cart-engine.md): the customer's row, the basket's row, the checkout's row, the products held.
 */
export async function lockCart(tx: Prisma.TransactionClient, id: string, owner: CartOwner, now?: Date): Promise<CartView | null> {
  await tx.$queryRaw`SELECT "id" FROM "carts" WHERE "id" = ${id} FOR UPDATE`
  const row = await tx.cart.findUnique({ where: { id }, include: WITH_LINES })
  return row && ownedBy(row, owner) ? viewOf(row, now ?? new Date()) : null
}

/**
 * Locks the basket's row whoever owns it and answers the basket with its STORED status. Only for code acting on a payment, which no caller's claim
 * to the basket decides; a request of a caller goes through `lockCart`.
 */
export async function lockCartForPayment(tx: Prisma.TransactionClient, id: string): Promise<CartView | null> {
  await tx.$queryRaw`SELECT "id" FROM "carts" WHERE "id" = ${id} FOR UPDATE`
  const row = await tx.cart.findUnique({ where: { id }, include: WITH_LINES })
  return row ? { ...viewOf(row, new Date()), status: row.status } : null
}

/** The basket and its lines as of one moment, without a lock. */
export async function readCart(id: string, owner: CartOwner, now: Date): Promise<CartResult<CartView>> {
  if (!isStorableText(id)) return notFound()
  // One snapshot: the lines are a second statement, and a write could commit between the two. The interactive form: Prisma sends a
  // $transaction list of ONE query without any transaction, so its isolation level is lost (a list of two or more keeps it).
  const row = await db.$transaction((tx) => tx.cart.findUnique({ where: { id }, include: WITH_LINES }), { ...TX_OPTIONS, isolationLevel: 'RepeatableRead' })
  return row && ownedBy(row, owner) ? { ok: true, value: viewOf(row, now) } : notFound()
}

export async function getCart(id: string, owner: CartOwner): Promise<CartResult<CartView>> {
  return readCart(id, owner, new Date())
}

/**
 * One write of an active basket: `change` writes what is its own, then the version goes up by one and the expiry moves on. A checkout that has not
 * reached payment is cancelled with it; one that is being paid or is paid stops the write.
 */
async function writeCart(
  id: string,
  owner: CartOwner,
  expectedVersion: number,
  change: (tx: Prisma.TransactionClient) => Promise<Prisma.CartUpdateInput>,
): Promise<CartResult<CartView>> {
  if (!isStorableText(id)) return notFound()
  return db.$transaction(async (tx) => {
    const cart = await lockCart(tx, id, owner)
    const now = new Date()
    if (!cart || cart.status !== 'ACTIVE') return notFound()
    if (cart.version !== expectedVersion) return conflict(cart.version)
    const live = await lockLiveCheckouts(tx, id)
    const paying = live.find((checkout) => checkout.status !== 'STARTED')
    if (paying) return checkoutInProgress(paying.status === 'PAID' ? 'PAID' : 'PAYMENT_PENDING', paying.id)
    const data = await change(tx)
    const written = await tx.cart.update({
      where: { id },
      data: { ...data, version: { increment: 1 }, expiresAt: expiryFrom(now, cart.customerId) },
      include: WITH_LINES,
    })
    for (const checkout of live) await endCheckout(tx, checkout.id, ['STARTED'], 'CANCELLED')
    return { ok: true as const, value: viewOf(written, now) }
  }, TX_OPTIONS)
}

export async function replaceCartLines(id: string, owner: CartOwner, expectedVersion: number, lines: { productId: string; quantity: number }[]): Promise<CartResult<CartView>> {
  const faults: CartFault[] = []
  checkVersion(expectedVersion, faults)
  const merged = checkLines(lines, faults)
  if (faults.length > 0) return invalid(faults)
  return writeCart(id, owner, expectedVersion, async (tx) => {
    // All out, then all in: no new line meets an old one on (cart_id, position).
    await tx.cartLine.deleteMany({ where: { cartId: id } })
    await tx.cartLine.createMany({ data: merged.map((line, position) => ({ cartId: id, position, ...line })) })
    return {}
  })
}

export async function updateCart(id: string, owner: CartOwner, expectedVersion: number, patch: CartPatch): Promise<CartResult<CartView>> {
  const faults: CartFault[] = []
  checkVersion(expectedVersion, faults)
  const data = checkPatch(patch, faults)
  await checkEnabled(data.currency as string | undefined, faults)
  if (faults.length > 0) return invalid(faults)
  return writeCart(id, owner, expectedVersion, async () => data)
}

export function cartToQuoteInput(cart: CartView, pricedAt: Date): QuoteInput {
  return {
    lines: cart.lines.map(({ productId, quantity }) => ({ productId, quantity })),
    customer: cart.customerId === null ? { kind: 'guest' } : { kind: 'customer', customerId: cart.customerId },
    customerType: cart.customerType,
    vatNumber: cart.vatNumber,
    eori: cart.eori,
    shipTo: cart.shipTo,
    billTo: cart.billTo,
    currency: cart.currency,
    codes: [...cart.codes],
    shippingOptionId: cart.shippingOptionId,
    pricedAt: pricedAt.toISOString(),
  }
}

/**
 * The quote calls providers, some of them billed: only an active basket is quoted. The basket is read first and nothing is held while the quote runs.
 */
export async function quoteCart(
  id: string,
  owner: CartOwner,
  deps: QuoteDeps | (() => Promise<QuoteDeps>), // a maker of them is called only for a basket that is quoted
  now: Date,
): Promise<CartResult<{ cart: CartView; quote: Quote }>> {
  const read = await readCart(id, owner, now)
  if (!read.ok) return read
  if (read.value.status !== 'ACTIVE') return notFound()
  return { ok: true, value: { cart: read.value, quote: await quote(cartToQuoteInput(read.value, now), typeof deps === 'function' ? await deps() : deps) } }
}
