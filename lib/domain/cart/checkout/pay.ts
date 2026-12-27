import type { Prisma, CartCheckoutStatus } from '@/app/generated/prisma/client'
import { logActivityInTransaction } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { atMost } from '@/lib/connectors/deadline'
import { toDecimal } from '@/lib/domain/math/decimal'
import { isStorableText } from '../basket/input'
import { lockCart, lockCartForPayment, type CartOwner } from '../basket/service'
import { resolvePaymentProvider, type PaymentProvider } from '../providers/payment'
import { PAYMENT_STATES, type PaymentState } from '../providers/payment-states'
import type { CompleteQuote, Money } from '../quote/types'
import type { CheckoutCode } from './codes'
import { checkoutInQuestion, endCheckout, lockLiveCheckouts, MONEY_IN_QUESTION } from './holds'
import { noteUnknownPayment } from './staff-notices'
import { frozenInputOf, RECOVERY_MIN_AGE_MINUTES } from './support'

/**
 * PAYING A CHECKOUT (docs/cart-engine.md, "Payment"). The status is moved to PAYMENT_PENDING and committed, the provider is asked outside any
 * transaction, and what it says is applied in a second one. A payment notification is applied by the same rules. MONEY THAT WAS TAKEN IS NEVER LOST
 * FROM VIEW: the checkout is marked PAID, or it is flagged for staff (`needsAttentionAt` with a code).
 *
 * Every change locks the basket's row and then the checkout's, and moves the status only from the one it read. Nothing here logs, and only codes are
 * stored: never a body, a header or a provider's error text.
 */

/**
 * Why a payment is still pending. `provider`: nothing is wrong, wait or follow `redirectUrl`. `provider_unreachable`: it did not answer, call again.
 * `other_provider`: the configured provider is not the one that was asked, or there is none. `under_review`: flagged for staff.
 */
export type PendingReason = 'provider' | 'provider_unreachable' | 'other_provider' | 'under_review'

type Refusal =
  | { code: 'not_found'; details: Record<string, never> }
  | { code: 'stale'; details: { checkoutVersion: number; currentVersion: number | null } } // null: the basket is gone
  | { code: 'expired'; details: { holdExpiresAt: string } }
  | { code: 'payment_not_configured'; details: { reason: 'no_provider' | 'store_credit' } }
  | { code: 'already_paid'; details: { checkoutId: string } }
  | { code: 'payment_under_review'; details: { checkoutId: string } } // the checkout with money for staff to look at: not to be paid again
type PayRefusal = { ok: false; message: string } & Refusal

// Plan of the engine: a later step adds { ok: false; code: 'total_changed' } where reserving credit or a coupon fails. A caller treats a code it does
// not know as a refusal.
export type PayResult =
  | { ok: true; status: 'PAID' | 'FAILED'; redirectUrl: string | null }
  | { ok: true; status: 'PAYMENT_PENDING'; redirectUrl: string | null; pending: PendingReason }
  | PayRefusal

/** What `resumePayment` answers: also that nothing was ever started. */
export type ResumeResult = PayResult | { ok: true; status: 'STARTED'; redirectUrl: null }

export type PayArgs = {
  checkoutId: string
  owner: CartOwner
  returnUrl: string | null
  hint?: string
  now: Date
  clock?: () => Date // read again under the locks, for whether the hold still counts
  provider?: PaymentProvider | null // not given: the one the setting names
  providerTimeoutMs?: number
}

const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const
/** How long one `start` or `status` is waited for; after it the provider counts as unanswered. */
export const PROVIDER_TIMEOUT_MS = 20_000

const MESSAGES: Record<Refusal['code'], string> = {
  not_found: 'No such checkout.',
  stale: 'The basket has changed since this checkout was started.',
  expired: 'This checkout has expired.',
  payment_not_configured: 'Payment is not available for this checkout.',
  already_paid: 'This checkout is paid already.',
  payment_under_review: 'Your payment is being checked.',
}
const refuse = <C extends Refusal['code']>(code: C, details: Extract<Refusal, { code: C }>['details']) => ({ ok: false, code, message: MESSAGES[code], details }) as PayRefusal
const notFound = () => refuse('not_found', {})
const answer = (status: 'PAID' | 'FAILED'): PayResult => ({ ok: true, status, redirectUrl: null })

type Row = Prisma.CartCheckoutGetPayload<object>

/** The checkout's row, locked until the transaction ends. The basket's row is locked already. */
async function lockCheckout(tx: Prisma.TransactionClient, id: string): Promise<Row | null> {
  await tx.$queryRaw`SELECT "id" FROM "cart_checkouts" WHERE "id" = ${id} FOR UPDATE`
  return tx.cartCheckout.findUnique({ where: { id } })
}

const underReview = (row: Row) => row.needsAttentionAt !== null
const secondPayment = (row: Row) => underReview(row) && row.lastErrorCode === 'duplicate_payment'
const moneyInQuestion = (row: Row) => underReview(row) && MONEY_IN_QUESTION.includes(row.lastErrorCode)

/** A checkout that staff settled by hand is theirs: it is answered as under review, whatever its flag says. */
function settledByStaff(row: Row): PayResult {
  return row.status === 'PAYMENT_PENDING'
    ? { ok: true, status: 'PAYMENT_PENDING', redirectUrl: null, pending: 'under_review' }
    : refuse('payment_under_review', { checkoutId: row.id })
}

/** A pending payment as it is answered. A flagged one is staff's: the customer is not sent to the payment page again. */
function stillPending(row: Row, why: Exclude<PendingReason, 'under_review'>, redirectUrl: string | null = null): PayResult {
  if (row.settledByHandAt !== null) return settledByStaff(row)
  return underReview(row)
    ? { ok: true, status: 'PAYMENT_PENDING', redirectUrl: null, pending: 'under_review' }
    : { ok: true, status: 'PAYMENT_PENDING', redirectUrl, pending: why }
}

/** The answer of a checkout that no call pays any more, when it is found so. `currentVersion`: the basket's. */
function settledAnswer(row: Row, currentVersion: number | null): PayResult {
  if (row.status === 'PAID' || row.status === 'COMPLETED') return refuse('already_paid', { checkoutId: row.id })
  if (moneyInQuestion(row)) return refuse('payment_under_review', { checkoutId: row.id })
  if (row.status === 'CANCELLED') return refuse('stale', { checkoutVersion: row.cartVersion, currentVersion })
  if (row.status === 'EXPIRED') return refuse('expired', { holdExpiresAt: row.holdExpiresAt.toISOString() })
  return answer('FAILED')
}

/** The answer of a call that has asked the provider: the checkout as it is now. */
function askedAnswer(row: Row, why: 'provider' | 'provider_unreachable', redirectUrl: string | null, currentVersion: number | null): PayResult {
  if (row.settledByHandAt !== null) return settledByStaff(row)
  if (row.status === 'PAID' || row.status === 'COMPLETED') return answer('PAID')
  if (row.status === 'PAYMENT_PENDING') return stillPending(row, why, redirectUrl)
  return settledAnswer(row, currentVersion)
}

/** `endCheckout` under the locks: that it does nothing is a fault, and undoes the transaction like a lost race of `move`. */
async function end(tx: Prisma.TransactionClient, id: string, from: CartCheckoutStatus, to: 'CANCELLED' | 'FAILED') {
  if (!(await endCheckout(tx, id, [from], to))) throw new Error('cart_checkout_status_moved')
}

/** Compare-and-set on the status. A lost race throws: the transaction is undone, and the caller or the provider asks again. */
async function move(tx: Prisma.TransactionClient, id: string, from: CartCheckoutStatus, data: Prisma.CartCheckoutUpdateManyMutationInput) {
  const { count } = await tx.cartCheckout.updateMany({ where: { id, status: from }, data })
  if (count !== 1) throw new Error('cart_checkout_status_moved')
}

/** For staff: the first instant is kept, the code is the newest, but a second payment stays one. An equal report writes nothing. */
async function flag(tx: Prisma.TransactionClient, row: Row, code: Extract<CheckoutCode, 'payment_mismatch' | 'payment_reversed' | 'duplicate_payment' | 'payment_unclear'>, now: Date) {
  if (secondPayment(row) || (underReview(row) && row.lastErrorCode === code)) return
  await tx.cartCheckout.update({ where: { id: row.id }, data: { needsAttentionAt: row.needsAttentionAt ?? now, lastErrorCode: code, attentionToldAt: null } })
}

type Report = { state: PaymentState; amount: Money; currency: string }

const isKnownState = (state: unknown) => (PAYMENT_STATES as readonly unknown[]).includes(state)
const sameMoney = (row: Row, { amount, currency }: Report) => /^\d+(\.\d+)?$/.test(amount) && toDecimal(amount).eq(row.amountDue) && currency === row.currency

const unclear = (row: Row) => underReview(row) && row.lastErrorCode === 'payment_unclear'
/** The flag of the recovery job on a payment nothing was heard of for a day: an answer ends the reason for it. */
const overdue = (row: Row) => underReview(row) && row.lastErrorCode === 'payment_overdue'

/**
 * What a checkout does not keep once its payment is settled: the code an unanswered question left, and the flag of an unconfirmed or an overdue
 * payment.
 */
function settled(row: Row) {
  if (unclear(row) || overdue(row)) return { needsAttentionAt: null, lastErrorCode: null, attentionToldAt: null }
  return row.lastErrorCode === 'provider_unreachable' ? { lastErrorCode: null } : {}
}

/** An amount and currency the provider has said of a checkout that was flagged for it: what staff dealt with is known from these. */
const REPORTED = 'cart_payment_reported'
const AFTER_DEALT_WITH = 'cart_payment_after_dealt_with'

const sameAmount = (a: unknown, b: Money) =>
  typeof a === 'string' && /^\d+(\.\d+)?$/.test(a) && /^\d+(\.\d+)?$/.test(b) ? toDecimal(a).eq(toDecimal(b)) : a === b

/** Whether an entry of one of the actions holds this amount and currency, as decimals: '12.0' is '12.00'. */
async function saidBefore(tx: Prisma.TransactionClient, checkoutId: string, actions: string[], report: Report): Promise<boolean> {
  const entries = await tx.activityLog.findMany({ where: { entityType: 'SYSTEM', entityId: checkoutId, action: { in: actions } }, select: { metadata: true } })
  return entries.some(({ metadata }) => {
    const said = (metadata ?? {}) as { amount?: unknown; currency?: unknown }
    return said.currency === report.currency && sameAmount(said.amount, report.amount)
  })
}

/** Kept with a money flag, once for each amount: the flag and its code are emptied when staff deal with it, and a repeat must still be known. */
async function noteReported(tx: Prisma.TransactionClient, row: Row, report: Report) {
  if (await saidBefore(tx, row.id, [REPORTED], report)) return
  await logActivityInTransaction(tx, {
    userId: null, entityType: 'SYSTEM', entityId: row.id, action: REPORTED, tag: 'sales', level: 'INFO',
    description: `Webshop checkout ${row.id}: the payment provider reported an authorised payment of ${report.amount} ${report.currency}, which is for staff to check.`,
    metadata: { checkoutId: row.id, provider: row.paymentProvider, reference: row.paymentReference, amount: report.amount, currency: report.currency },
  })
}

/**
 * Staff dealt with the payment of this checkout outside the IMS (`settled_by_hand_at`): nothing of it is changed any more, and the same payment said
 * again is no news. Money that was not said before (another amount or currency, or money where none had been taken) is written to the activity log,
 * once for each amount. The checkout's row is locked.
 */
async function noteAfterSettled(tx: Prisma.TransactionClient, row: Row, report: Report) {
  if (report.state !== 'authorised' || (row.paidAt !== null && sameMoney(row, report))) return
  if (await saidBefore(tx, row.id, [REPORTED, AFTER_DEALT_WITH], report)) return
  const at = `${row.paymentProvider ?? 'unknown'}, reference ${row.paymentReference ?? 'unknown'}`
  await logActivityInTransaction(tx, {
    userId: null, entityType: 'SYSTEM', entityId: row.id, action: AFTER_DEALT_WITH, tag: 'sales', level: 'WARNING',
    description: `Webshop checkout ${row.id}: after staff dealt with its payment, the payment provider (${at}) reports an authorised payment of ${report.amount} ${report.currency}. Nothing was changed. Check it at the payment provider.`,
    metadata: { checkoutId: row.id, provider: row.paymentProvider, reference: row.paymentReference, state: report.state, amount: report.amount, currency: report.currency },
  })
}

/**
 * Money for a checkout that had ended without an order (FAILED, EXPIRED, CANCELLED): it becomes PAID, unless its basket has moved on, where a second
 * order would follow. A STARTED checkout of the basket makes way. What was priced is rebuilt from the basket at the same version only.
 */
async function takeLateMoney(tx: Prisma.TransactionClient, row: Row, report: Report, now: Date) {
  // Once a second payment, it is staff's to refund: a repeated report must not turn it into an order behind their back.
  if (secondPayment(row)) return
  const cart = row.cartId === null ? null : await lockCartForPayment(tx, row.cartId)
  if (cart) {
    const others = (await lockLiveCheckouts(tx, cart.id)).filter((other) => other.id !== row.id)
    if (cart.status === 'CONVERTED' || others.some((other) => other.status !== 'STARTED')) {
      await noteReported(tx, row, report)
      return flag(tx, row, 'duplicate_payment', now)
    }
    for (const other of others) await end(tx, other.id, 'STARTED', 'CANCELLED')
  }
  const rebuilt = cart && cart.status === 'ACTIVE' && cart.version === row.cartVersion
    ? frozenInputOf(cart, new Date((row.frozenQuote as unknown as CompleteQuote).pricedAt))
    : null
  await move(tx, row.id, row.status, {
    status: 'PAID', paidAt: now, nextAttemptAt: null, ...settled(row),
    ...(rebuilt ? { frozenInput: rebuilt } : { needsAttentionAt: row.needsAttentionAt ?? now, lastErrorCode: 'input_gone' satisfies CheckoutCode, attentionToldAt: null }),
  })
}

/** What the provider says of a payment, applied to the checkout as it is now. The basket's row and the checkout's row are locked. */
async function apply(tx: Prisma.TransactionClient, row: Row, report: Report, now: Date): Promise<void> {
  if (row.settledByHandAt !== null) return noteAfterSettled(tx, row, report)
  // A state nobody knows never comes here. Money is judged where it is said to be taken: a failed or unfinished payment may answer 0.
  if (report.state === 'authorised' && !sameMoney(row, report)) {
    await noteReported(tx, row, report)
    return flag(tx, row, 'payment_mismatch', now)
  }
  const paid = row.status === 'PAID' || row.status === 'COMPLETED' // by the status, never by the order: an order can be deleted
  if (paid) {
    if (report.state === 'failed') await flag(tx, row, 'payment_reversed', now)
    return
  }
  if (report.state === 'pending') return
  if (row.status === 'PAYMENT_PENDING') {
    if (report.state === 'authorised') return move(tx, row.id, 'PAYMENT_PENDING', { status: 'PAID', paidAt: now, nextAttemptAt: null, ...settled(row) })
    if (report.state !== 'failed') return
    await end(tx, row.id, 'PAYMENT_PENDING', 'FAILED')
    const left = settled(row)
    if (Object.keys(left).length > 0) await tx.cartCheckout.update({ where: { id: row.id }, data: left })
    return
  }
  // STARTED has no reference and no payment under way.
  if (row.status === 'STARTED') return
  if (report.state === 'authorised') return takeLateMoney(tx, row, report, now)
  // An ended one that failed: nothing to change, except that an unconfirmed payment is now known not to have been taken.
  if (report.state === 'failed' && unclear(row)) await tx.cartCheckout.update({ where: { id: row.id }, data: settled(row) })
}

/** A word against what the checkout is: `failed` of a paid one, or `authorised` of one that ended without an order. It may be the older word. */
const contradicts = (row: Row, state: PaymentState) =>
  (state === 'failed' && (row.status === 'PAID' || row.status === 'COMPLETED'))
  || (state === 'authorised' && (row.status === 'FAILED' || row.status === 'EXPIRED' || row.status === 'CANCELLED'))

/** Whether the provider is asked before a word is applied: only where it contradicts the checkout and could change it. */
const toBeConfirmed = (row: Row, state: PaymentState) =>
  contradicts(row, state) && row.settledByHandAt === null && !secondPayment(row)
  && !(state === 'failed' && underReview(row) && row.lastErrorCode === 'payment_reversed')

/**
 * A word that changes nothing still leaves a trace where it can contradict an answer the provider is being asked for: a `failed` of an ended
 * checkout writes its row (`updatedAt`), so that an `authorised` asked for before it is not applied over it. The checkout's row is locked.
 */
async function heard(tx: Prisma.TransactionClient, row: Row, state: PaymentState) {
  if (state !== 'failed' || row.settledByHandAt !== null) return
  if (row.status !== 'FAILED' && row.status !== 'EXPIRED' && row.status !== 'CANCELLED') return
  await tx.cartCheckout.update({ where: { id: row.id }, data: { updatedAt: new Date() } })
}

/** A `failed` of a paid checkout that the provider would not confirm: nothing is changed, and staff are told once, to look at the provider's own page. */
async function noteUnconfirmedReversal(tx: Prisma.TransactionClient, row: Row) {
  const action = 'cart_payment_reversal_unconfirmed'
  if ((await tx.activityLog.count({ where: { action, entityType: 'SYSTEM', entityId: row.id } })) > 0) return
  await logActivityInTransaction(tx, {
    userId: null, entityType: 'SYSTEM', entityId: row.id, action, tag: 'sales', level: 'WARNING',
    description: `Webshop checkout ${row.id}: the payment provider (${row.paymentProvider ?? 'unknown'}, reference ${row.paymentReference ?? 'unknown'}) sent word that the payment failed, which was not confirmed. The checkout stays paid. Look the payment up on the provider's own page.`,
    metadata: { checkoutId: row.id, provider: row.paymentProvider, reference: row.paymentReference },
  })
}

/** The provider's answer, or null: nothing in time, a throw and a state nobody knows are all no answer. */
async function answerOf<T extends { state: PaymentState }>(question: () => Promise<T>, timeoutMs: number): Promise<T | null> {
  try {
    const said = await atMost(question(), timeoutMs)
    return isKnownState(said.state) ? said : null
  } catch {
    return null
  }
}

/**
 * What `status` answered about a `said` that contradicted the checkout, applied to the checkout as it is now: only that answer counts. Null is no
 * answer, or one that is too old to apply. An `authorised` of an ended checkout that is not confirmed may still be money taken, so it is noted and
 * flagged `payment_unclear`; a `failed` of a paid one that is not confirmed changes nothing, is noted for staff and answers 'send_again'. An
 * `authorised` for a checkout made paid meanwhile is applied as it stands, so money that differs is still flagged; and where an answer that was not
 * applied said `failed` (`failedDropped`) of that paid checkout, staff get the same note. The basket's row and the checkout's row are locked.
 */
async function applyConfirmed(
  tx: Prisma.TransactionClient, row: Row, said: Report, again: Report | null, failedDropped: boolean, now: Date,
): Promise<'done' | 'send_again'> {
  const clear = again && again.state !== 'pending' ? again : null
  if (row.settledByHandAt !== null) {
    // Staff settled it while the provider was asked: the money in question is noted, with the answer or without one.
    await noteAfterSettled(tx, row, clear ?? said)
  } else if (!clear && said.state === 'authorised' && contradicts(row, 'authorised')) {
    await noteReported(tx, row, said)
    // A flag that is there stays.
    if (!underReview(row)) await flag(tx, row, 'payment_unclear', now)
  } else if (!clear && said.state === 'failed' && toBeConfirmed(row, 'failed')) {
    await noteUnconfirmedReversal(tx, row)
    return 'send_again'
  } else if (!clear && said.state === 'authorised' && (row.status === 'PAID' || row.status === 'COMPLETED')) {
    await apply(tx, row, said, now)
    if (failedDropped && toBeConfirmed(row, 'failed')) await noteUnconfirmedReversal(tx, row)
  } else if (again) {
    // A `failed` leaves its mark here too: an `authorised` still being asked about is then not applied over it.
    await heard(tx, row, again.state)
    await apply(tx, row, again, now)
  }
  return 'done'
}

/** How often one word is asked about while the checkout keeps changing under the question. */
const MOST_QUESTIONS = 3

/**
 * Asks `status` about a word that contradicts the checkout, outside any transaction, and applies the answer under the locks. `seen` is when the
 * checkout was last written as the question was decided on. An answer asked for before the checkout was written again (another notification, a call,
 * staff) may be the older word, so it is not applied: the provider is asked again, and after MOST_QUESTIONS the word stays unconfirmed. Null: there
 * is no such checkout any more.
 */
async function confirm(
  { provider, checkoutId, cartId, reference, said, seen, now, timeoutMs }:
  { provider: PaymentProvider; checkoutId: string; cartId: string | null; reference: string; said: Report; seen: Date; now: Date; timeoutMs: number },
): Promise<'done' | 'send_again' | null> {
  let since = seen.getTime()
  let failedDropped = false
  for (let asked = 1; ; asked += 1) {
    const again = await answerOf(() => provider.status(reference), timeoutMs)
    const result = await onCheckout(checkoutId, cartId, async (tx, row) => {
      const older = row.updatedAt.getTime() !== since
      if (older && again && row.settledByHandAt === null && asked < MOST_QUESTIONS) {
        since = row.updatedAt.getTime()
        failedDropped ||= again.state === 'failed'
        return 'ask_again' as const
      }
      const dropped = older && row.settledByHandAt === null
      return applyConfirmed(tx, row, said, dropped ? null : again, failedDropped || (dropped && again?.state === 'failed'), now)
    })
    if (result !== 'ask_again') return result
  }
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
type Question = Ask & { returnUrl: string | null; hint?: string; now: Date; timeoutMs?: number }

/** The reference belongs to the start of this checkout, but not this one of it: another is stored, or another checkout holds it. */
async function foreignReference(tx: Prisma.TransactionClient, row: Row, reference: string) {
  if (row.paymentReference !== null) return row.paymentReference !== reference
  return (await tx.cartCheckout.count({ where: { paymentReference: reference, id: { not: row.id } } })) > 0
}

/**
 * A reference that is not applied is money nobody would find again: the activity log keeps it, with the flag or not at all, once per reference. The
 * checkout's row is locked, so two calls do not both write it.
 */
async function recordForeignReference(tx: Prisma.TransactionClient, row: Row, provider: string, said: Report & { reference: string }) {
  const action = 'cart_payment_foreign_reference'
  const written = await tx.activityLog.count({ where: { action, entityType: 'SYSTEM', entityId: row.id, metadata: { path: ['reference'], equals: said.reference } } })
  if (written > 0) return
  await logActivityInTransaction(tx, {
    userId: null, entityType: 'SYSTEM', entityId: row.id, action, tag: 'sales', level: 'WARNING',
    description: `Webshop checkout ${row.id}: the payment provider answered a second reference, which was not applied. Look for it at the provider.`,
    metadata: { checkoutId: row.id, provider, reference: said.reference, amount: said.amount, currency: said.currency },
  })
}

/**
 * Asks the provider of a PAYMENT_PENDING checkout and applies what it says; `payCheckout` and `resumePayment` both end here. `start` is asked while no
 * reference is stored (idempotent per checkout, so a call that died before it stored one asks the same again), `status` once one is. No answer in
 * time, or an unknown state, is no answer: nobody knows whether money was taken, so never FAILED.
 */
async function askAndApply({ provider, row, returnUrl, hint, now, timeoutMs = PROVIDER_TIMEOUT_MS }: Question): Promise<PayResult> {
  const ask = <T extends Report>(question: () => Promise<T>) => answerOf(question, timeoutMs)
  const reread = () => db.cartCheckout.findUnique({ where: { id: row.id }, include: { cart: { select: { version: true } } } })

  // Outside any transaction.
  const said = row.paymentReference === null
    ? await ask(() => provider.start({ checkoutId: row.id, amount: (row.frozenQuote as unknown as CompleteQuote).amountDue, currency: row.currency, returnUrl, hint }))
    : await ask(async () => ({ ...(await provider.status(row.paymentReference!)), reference: row.paymentReference! }))
  if (!said) {
    await db.cartCheckout.updateMany({ where: { id: row.id, status: 'PAYMENT_PENDING', needsAttentionAt: null, settledByHandAt: null }, data: { lastErrorCode: 'provider_unreachable' satisfies CheckoutCode } })
    const current = await reread()
    return current ? askedAnswer(current, 'provider_unreachable', null, current.cart?.version ?? null) : notFound()
  }

  const applied = await onCheckout(row.id, row.cartId, async (tx, current) => {
    if (await foreignReference(tx, current, said.reference)) {
      if (current.settledByHandAt === null) await flag(tx, current, 'duplicate_payment', now)
      await recordForeignReference(tx, current, provider.id, said)
      return 'done' as const
    }
    // Staff may have settled it while the provider was asked.
    if (current.settledByHandAt !== null) {
      // A reference learnt only now is kept all the same: its later notification is not a payment nobody knows of.
      if (current.paymentReference === null) await tx.cartCheckout.update({ where: { id: current.id }, data: { paymentReference: said.reference } })
      await noteAfterSettled(tx, { ...current, paymentReference: said.reference }, said)
      return 'done' as const
    }
    if (current.paymentReference === null) await tx.cartCheckout.update({ where: { id: current.id }, data: { paymentReference: said.reference } })
    // Settled since the question was asked.
    if (contradicts(current, said.state)) return { seen: (await tx.cartCheckout.findUniqueOrThrow({ where: { id: current.id }, select: { updatedAt: true } })).updatedAt }
    await heard(tx, current, said.state)
    await apply(tx, current, said, now)
    return 'done' as const
  })
  if (applied !== null && applied !== 'done') {
    await confirm({ provider, checkoutId: row.id, cartId: row.cartId, reference: said.reference, said, seen: applied.seen, now, timeoutMs })
  }
  const current = await reread()
  return current ? askedAnswer(current, 'provider', said.redirectUrl ?? null, current.cart?.version ?? null) : notFound()
}

/** The first transaction: whether this call pays, and if so PAYMENT_PENDING, committed before anyone is asked. */
async function begin(args: PayArgs, cartId: string, provider: PaymentProvider | null): Promise<PayResult | Ask> {
  const clock = args.clock ?? (() => new Date())
  return db.$transaction(async (tx): Promise<PayResult | Ask> => {
    const cart = await lockCart(tx, cartId, args.owner, args.now)
    if (!cart) return notFound()
    const row = await lockCheckout(tx, args.checkoutId)
    if (!row || row.cartId !== cart.id) return notFound()
    // Before every other answer: the provider is not asked about a checkout staff have closed, and nothing is changed.
    if (row.settledByHandAt !== null) return settledByStaff(row)
    if (row.status === 'PAYMENT_PENDING') {
      // Asked again whatever the hold and the basket say: money may have been taken. Only the provider that was asked can say.
      return provider && provider.id === row.paymentProvider ? { provider, row } : stillPending(row, 'other_provider')
    }
    if (row.status !== 'STARTED') return settledAnswer(row, cart.version)
    if (cart.status !== 'ACTIVE') return notFound()
    const questioned = await checkoutInQuestion(tx, cart.id)
    if (questioned !== null) return refuse('payment_under_review', { checkoutId: questioned })
    if (row.cartVersion !== cart.version) return refuse('stale', { checkoutVersion: row.cartVersion, currentVersion: cart.version })
    if (row.holdExpiresAt <= clock()) return refuse('expired', { holdExpiresAt: row.holdExpiresAt.toISOString() })
    // Nothing reserves or captures credit yet, so a checkout with credit applied is not paid, however much is left to pay.
    const quoted = row.frozenQuote as unknown as CompleteQuote
    if (toDecimal(quoted.credit.total).gt(0)) return refuse('payment_not_configured', { reason: 'store_credit' })
    if (row.amountDue.isZero()) {
      await move(tx, row.id, 'STARTED', { status: 'PAID', paidAt: args.now })
      return answer('PAID')
    }
    if (!provider) return refuse('payment_not_configured', { reason: 'no_provider' })
    // The recovery job leaves a payment this young to the call that is at work on it.
    const askedFrom = new Date(args.now.getTime() + RECOVERY_MIN_AGE_MINUTES * 60_000)
    await move(tx, row.id, 'STARTED', { status: 'PAYMENT_PENDING', paymentProvider: provider.id, nextAttemptAt: askedFrom })
    return { provider, row }
  }, TX_OPTIONS)
}

export async function payCheckout(args: PayArgs): Promise<PayResult> {
  if (!isStorableText(args.checkoutId)) return notFound()
  const found = await db.cartCheckout.findUnique({ where: { id: args.checkoutId }, select: { cartId: true } })
  if (!found?.cartId) return notFound()
  const provider = args.provider === undefined ? await resolvePaymentProvider() : args.provider
  const begun = await begin(args, found.cartId, provider)
  if (!('row' in begun)) return begun
  // A hint is the dummy provider's (which outcome to play): no other provider is given what a caller typed there.
  const hint = begun.provider.id === 'dummy' ? args.hint : undefined
  return askAndApply({ ...begun, returnUrl: args.returnUrl, hint, now: args.now, timeoutMs: args.providerTimeoutMs })
}

/**
 * FOR JOBS ONLY, AND NEVER REACHABLE FROM A SHOP ROUTE: it takes no owner, so whoever calls it acts on any checkout by its id. It finishes a payment
 * that was interrupted, for a guest too, whose token the IMS does not keep. It asks only about a PAYMENT_PENDING checkout of the provider given,
 * never moves a STARTED one, and for every other checkout reports without changing anything.
 */
export async function resumePayment(args: { checkoutId: string; provider: PaymentProvider; now: Date; providerTimeoutMs?: number }): Promise<ResumeResult> {
  if (!isStorableText(args.checkoutId)) return notFound()
  const row = await db.cartCheckout.findUnique({ where: { id: args.checkoutId }, include: { cart: { select: { version: true } } } })
  if (!row) return notFound()
  if (row.status === 'STARTED') return { ok: true, status: 'STARTED', redirectUrl: null }
  if (row.status !== 'PAYMENT_PENDING') return settledAnswer(row, row.cart?.version ?? null)
  if (row.settledByHandAt !== null) return stillPending(row, 'provider')
  if (row.paymentProvider !== args.provider.id) return stillPending(row, 'other_provider')
  return askAndApply({ provider: args.provider, row, returnUrl: null, now: args.now, timeoutMs: args.providerTimeoutMs })
}

/**
 * A notification of `provider`. 400: its signature or shape does not hold, or it names a state nobody knows. 404: no checkout of this provider has
 * the reference, which also happens before it is stored: the provider sends it again. 200: understood, also where it was flagged for staff. 503: a
 * `failed` of a paid checkout that the provider could not confirm when asked, so nothing was changed: one warning is written for staff, and the
 * provider sends it again. The answer never says why.
 *
 * NOTIFICATIONS COME LATE AND OUT OF ORDER, so one that contradicts the checkout is not applied on its own word: `status` is asked, outside any
 * transaction, and its answer is applied instead, by the rules of `askAndApply`.
 */
export async function applyPaymentNotification(
  provider: PaymentProvider,
  req: { headers: Headers; rawBody: Uint8Array },
  now: Date,
  { providerTimeoutMs = PROVIDER_TIMEOUT_MS }: { providerTimeoutMs?: number } = {},
): Promise<{ status: 200 | 404 | 400 | 503 }> {
  const notification = await provider.verifyNotification(req)
  if (!notification.ok || !isKnownState(notification.state)) return { status: 400 }
  if (!isStorableText(notification.reference)) return { status: 404 }
  const found = await db.cartCheckout.findFirst({ where: { paymentReference: notification.reference, paymentProvider: provider.id }, select: { id: true, cartId: true } })
  if (!found) {
    // Money that may have been taken for nothing anybody knows of: staff are told, unless it is only a notification ahead of its start.
    if (notification.state === 'authorised') {
      await noteUnknownPayment({ provider: provider.id, reference: notification.reference, amount: notification.amount, currency: notification.currency }, now)
    }
    return { status: 404 }
  }
  const said: Report = { state: notification.state, amount: notification.amount, currency: notification.currency }
  const applied = await onCheckout(found.id, found.cartId, async (tx, row) => {
    if (toBeConfirmed(row, said.state)) return { seen: row.updatedAt }
    await heard(tx, row, said.state)
    await apply(tx, row, said, now)
    return 'done' as const
  })
  if (applied === null || applied === 'done') return { status: applied ? 200 : 404 }
  const confirmed = await confirm({ provider, checkoutId: found.id, cartId: found.cartId, reference: notification.reference, said, seen: applied.seen, now, timeoutMs: providerTimeoutMs })
  return { status: confirmed === 'send_again' ? 503 : confirmed ? 200 : 404 }
}
