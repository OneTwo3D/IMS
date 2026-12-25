import type { Prisma, CartCheckoutStatus } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { toDecimal } from '@/lib/domain/math/decimal'
import { isStorableText } from '../basket/input'
import { lockCart, lockCartForPayment, type CartOwner } from '../basket/service'
import type { BalanceLedger } from '../providers/balance-ledger'
import { resolvePaymentProvider, type PaymentProvider, type PaymentState } from '../providers/payment'
import type { CompleteQuote, Money } from '../quote/types'
import { endCheckout, lockLiveCheckouts } from './holds'
import { frozenInputOf } from './support'

/**
 * PAYING A CHECKOUT (docs/cart-engine.md, "Payment"). The status is moved to PAYMENT_PENDING and committed, the provider is asked outside any
 * transaction, and what it says is applied in a second one. A payment notification is applied by the same rules. MONEY THAT WAS TAKEN IS NEVER LOST
 * FROM VIEW: the checkout is marked PAID, or it is flagged for staff (`needsAttentionAt` with a code).
 *
 * Every change locks the basket's row and then the checkout's, and moves the status only from the one it read. Nothing here logs, and only codes are
 * stored: never a body, a header or a provider's error text.
 */

// Plan of the engine: a later step adds { ok: false; code: 'total_changed' } where reserving credit or a coupon fails. A caller treats a code it does
// not know as a refusal.
export type PayResult =
  | { ok: true; status: 'PAID' | 'PAYMENT_PENDING' | 'FAILED'; redirectUrl: string | null }
  | { ok: false; code: 'not_found' | 'stale' | 'expired' | 'payment_not_configured' | 'already_paid'; message: string }
type PayRefusal = Extract<PayResult, { ok: false }>

export type PayArgs = {
  checkoutId: string
  owner: CartOwner
  returnUrl: string | null
  hint?: string
  now: Date
  provider?: PaymentProvider | null // not given: the one the setting names
  ledger?: BalanceLedger // without one a checkout with credit applied is not paid
}

const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const

const MESSAGES: Record<PayRefusal['code'], string> = {
  not_found: 'No such checkout.',
  stale: 'The basket has changed since this checkout was started.',
  expired: 'This checkout has expired.',
  payment_not_configured: 'Payment is not available for this checkout.',
  already_paid: 'This checkout is paid already.',
}
const refuse = (code: PayRefusal['code']): PayRefusal => ({ ok: false, code, message: MESSAGES[code] })
const answer = (status: 'PAID' | 'PAYMENT_PENDING' | 'FAILED', redirectUrl: string | null = null): PayResult => ({ ok: true, status, redirectUrl })

type Row = Prisma.CartCheckoutGetPayload<object>

/** The checkout's row, locked until the transaction ends. The basket's row is locked already. */
async function lockCheckout(tx: Prisma.TransactionClient, id: string): Promise<Row | null> {
  await tx.$queryRaw`SELECT "id" FROM "cart_checkouts" WHERE "id" = ${id} FOR UPDATE`
  return tx.cartCheckout.findUnique({ where: { id } })
}

/** Compare-and-set on the status. A lost race throws: the transaction is undone, and the caller or the provider asks again. */
async function move(tx: Prisma.TransactionClient, id: string, from: CartCheckoutStatus, data: Prisma.CartCheckoutUpdateManyMutationInput) {
  const { count } = await tx.cartCheckout.updateMany({ where: { id, status: from }, data })
  if (count !== 1) throw new Error('cart_checkout_status_moved')
}

/** For staff: the first instant is kept, the code is the newest. An equal report writes nothing. */
async function flag(tx: Prisma.TransactionClient, row: Row, code: 'payment_mismatch' | 'payment_reversed' | 'duplicate_payment', now: Date) {
  if (row.needsAttentionAt && row.lastErrorCode === code) return
  await tx.cartCheckout.update({ where: { id: row.id }, data: { needsAttentionAt: row.needsAttentionAt ?? now, lastErrorCode: code } })
}

type Report = { state: PaymentState; amount?: Money; currency?: string } // start answers no amount; a status and a notification do

const sameMoney = (row: Row, { amount, currency }: Report) =>
  (amount === undefined || (/^\d+(\.\d+)?$/.test(amount) && toDecimal(amount).eq(row.amountDue))) && (currency === undefined || currency === row.currency)

/** Another code than the one the unanswered question left, so that a settled checkout does not keep it. */
const settled = (row: Row) => (row.lastErrorCode === 'provider_unreachable' ? { lastErrorCode: null } : {})

/**
 * Money for a checkout that had ended without an order (FAILED, EXPIRED, CANCELLED): it becomes PAID, unless its basket has moved on, where a second
 * order would follow. A STARTED checkout of the basket makes way. What was priced is rebuilt from the basket at the same version only.
 */
async function takeLateMoney(tx: Prisma.TransactionClient, row: Row, now: Date) {
  // Once a second payment, it is staff's to refund: a repeated report must not turn it into an order behind their back.
  if (row.needsAttentionAt && row.lastErrorCode === 'duplicate_payment') return
  const cart = row.cartId === null ? null : await lockCartForPayment(tx, row.cartId)
  if (cart) {
    const others = (await lockLiveCheckouts(tx, cart.id)).filter((other) => other.id !== row.id)
    if (cart.status === 'CONVERTED' || others.some((other) => other.status !== 'STARTED')) return flag(tx, row, 'duplicate_payment', now)
    for (const other of others) await endCheckout(tx, other.id, ['STARTED'], 'CANCELLED')
  }
  const rebuilt = cart && cart.status === 'ACTIVE' && cart.version === row.cartVersion
    ? frozenInputOf(cart, new Date((row.frozenQuote as unknown as CompleteQuote).pricedAt))
    : null
  await move(tx, row.id, row.status, {
    status: 'PAID', paidAt: now, ...settled(row),
    ...(rebuilt ? { frozenInput: rebuilt } : { needsAttentionAt: row.needsAttentionAt ?? now, lastErrorCode: 'input_gone' }),
  })
}

/** What the provider says of a payment, applied to the checkout as it is now. The basket's row and the checkout's row are locked. */
async function apply(tx: Prisma.TransactionClient, row: Row, report: Report, now: Date): Promise<void> {
  if (!sameMoney(row, report)) return flag(tx, row, 'payment_mismatch', now)
  const paid = row.status === 'PAID' || row.status === 'COMPLETED' // by the status, never by the order: an order can be deleted
  if (paid) {
    if (report.state === 'failed') await flag(tx, row, 'payment_reversed', now)
    return
  }
  if (report.state === 'pending') return
  if (row.status === 'PAYMENT_PENDING') {
    if (report.state === 'authorised') return move(tx, row.id, 'PAYMENT_PENDING', { status: 'PAID', paidAt: now, ...settled(row) })
    await endCheckout(tx, row.id, ['PAYMENT_PENDING'], 'FAILED')
    if (row.lastErrorCode === 'provider_unreachable') await tx.cartCheckout.update({ where: { id: row.id }, data: { lastErrorCode: null } })
    return
  }
  // STARTED has no reference and no payment under way; an ended one that failed again has nothing to change.
  if (report.state === 'authorised' && row.status !== 'STARTED') await takeLateMoney(tx, row, now)
}

/** One transaction: the basket's row, then the checkout's, then `change`. Null: there is no such checkout. */
function onCheckout<T>(checkoutId: string, cartId: string | null, change: (tx: Prisma.TransactionClient, row: Row) => Promise<T>): Promise<T | null> {
  return db.$transaction(async (tx) => {
    if (cartId !== null) await lockCartForPayment(tx, cartId)
    const row = await lockCheckout(tx, checkoutId)
    return row ? change(tx, row) : null
  }, TX_OPTIONS)
}

type Ask = { provider: PaymentProvider; row: Row }

/** The first transaction: whether this call pays, and if so PAYMENT_PENDING, committed before anyone is asked. */
async function begin(args: PayArgs, cartId: string, provider: PaymentProvider | null): Promise<PayResult | Ask> {
  return db.$transaction(async (tx): Promise<PayResult | Ask> => {
    const cart = await lockCart(tx, cartId, args.owner, args.now)
    if (!cart) return refuse('not_found')
    const row = await lockCheckout(tx, args.checkoutId)
    if (!row || row.cartId !== cart.id) return refuse('not_found')
    switch (row.status) {
      case 'PAID':
      case 'COMPLETED':
        return refuse('already_paid')
      case 'FAILED':
        return answer('FAILED')
      case 'CANCELLED':
        return refuse('stale')
      case 'EXPIRED':
        return refuse('expired')
      case 'PAYMENT_PENDING':
        // Asked again whatever the hold and the basket say: money may have been taken. Only the provider that was asked can say.
        return provider && provider.id === row.paymentProvider ? { provider, row } : answer('PAYMENT_PENDING')
      case 'STARTED':
        break
    }
    if (cart.status !== 'ACTIVE') return refuse('not_found')
    if (row.cartVersion !== cart.version) return refuse('stale')
    if (row.holdExpiresAt <= args.now) return refuse('expired')
    const quoted = row.frozenQuote as unknown as CompleteQuote
    if (!args.ledger && toDecimal(quoted.credit.total).gt(0)) return refuse('payment_not_configured')
    if (row.amountDue.isZero()) {
      await move(tx, row.id, 'STARTED', { status: 'PAID', paidAt: args.now })
      return answer('PAID')
    }
    if (!provider) return refuse('payment_not_configured')
    await move(tx, row.id, 'STARTED', { status: 'PAYMENT_PENDING', paymentProvider: provider.id })
    return { provider, row }
  }, TX_OPTIONS)
}

export async function payCheckout(args: PayArgs): Promise<PayResult> {
  if (!isStorableText(args.checkoutId)) return refuse('not_found')
  const found = await db.cartCheckout.findUnique({ where: { id: args.checkoutId }, select: { cartId: true } })
  if (!found?.cartId) return refuse('not_found')
  const provider = args.provider === undefined ? await resolvePaymentProvider() : args.provider
  const begun = await begin(args, found.cartId, provider)
  if (!('row' in begun)) return begun

  // Outside any transaction. A start is idempotent per checkout, so a call that died before it stored the reference asks the same again.
  const { row } = begun
  let reference = row.paymentReference
  let report: Report
  let redirectUrl: string | null = null
  try {
    if (reference === null) {
      const started = await begun.provider.start({ checkoutId: row.id, amount: (row.frozenQuote as unknown as CompleteQuote).amountDue, currency: row.currency, returnUrl: args.returnUrl, hint: args.hint })
      reference = started.reference
      redirectUrl = started.redirectUrl
      report = { state: started.state }
    } else {
      report = await begun.provider.status(reference)
    }
  } catch {
    // Nobody knows whether money was taken: not FAILED.
    await db.cartCheckout.updateMany({ where: { id: row.id, status: 'PAYMENT_PENDING', needsAttentionAt: null }, data: { lastErrorCode: 'provider_unreachable' } })
    return answer('PAYMENT_PENDING')
  }

  const status = await onCheckout(row.id, found.cartId, async (tx, current) => {
    if (current.paymentReference === null) await tx.cartCheckout.update({ where: { id: current.id }, data: { paymentReference: reference } })
    await apply(tx, current, report, args.now)
    return (await tx.cartCheckout.findUniqueOrThrow({ where: { id: current.id }, select: { status: true } })).status
  })
  if (status === 'PAID' || status === 'COMPLETED') return answer('PAID')
  if (status === 'PAYMENT_PENDING') return answer('PAYMENT_PENDING', redirectUrl)
  return status === null ? refuse('not_found') : answer('FAILED')
}

/**
 * A notification of `provider`. 400: its signature or shape does not hold. 404: no checkout of this provider has the reference, which also happens
 * before `payCheckout` has stored it: the provider sends it again. 200: understood, also where it was flagged for staff. The answer never says why.
 */
export async function applyPaymentNotification(provider: PaymentProvider, req: { headers: Headers; rawBody: string }, now: Date): Promise<{ status: 200 | 404 | 400 }> {
  const notification = await provider.verifyNotification(req)
  if (!notification.ok) return { status: 400 }
  if (!isStorableText(notification.reference)) return { status: 404 }
  const found = await db.cartCheckout.findFirst({ where: { paymentReference: notification.reference, paymentProvider: provider.id }, select: { id: true, cartId: true } })
  if (!found) return { status: 404 }
  const applied = await onCheckout(found.id, found.cartId, async (tx, row) => {
    await apply(tx, row, { state: notification.state, amount: notification.amount, currency: notification.currency }, now)
    return true
  })
  return { status: applied ? 200 : 404 }
}
