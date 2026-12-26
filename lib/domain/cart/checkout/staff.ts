import { Prisma } from '@/app/generated/prisma/client'
import { logActivityInTransaction } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { isStorableText } from '../basket/input'
import { lockCartForPayment } from '../basket/service'
import { paymentProviderById, type PaymentProvider } from '../providers/payment'
import type { CheckoutCode } from './codes'
import { captureCheckoutPayment, completeCheckout, errorKind } from './complete'
import { endCheckout } from './holds'
import { resumePayment } from './pay'
import { PAID_WITHOUT_ORDER_MINUTES, staffOffer, staffSentence, whyNoRetry, type StaffOffer } from './staff-sentences'
import { RECOVERY_MIN_AGE_MINUTES } from './support'

/**
 * WHAT STAFF DO WITH CHECKOUTS THE IMS COULD NOT FINISH (docs/cart-engine.md, "For staff"): the list on Sync > Exceptions and its three actions.
 * The callers check the permission. Each action decides what is allowed from the row it has locked, and calls a provider only after it committed.
 * Retrying is `resumePayment`, `completeCheckout` or `captureCheckoutPayment`: no state change is written a second time here. No action moves money
 * but the capture of an order's own payment.
 */

export const STAFF_PAGE_SIZE = 50
export const STAFF_REASON_MAX_LENGTH = 500

/** Flagged and not settled, or paid for an hour with no order. */
const needingStaff = (now: Date): Prisma.CartCheckoutWhereInput => ({
  settledByHandAt: null,
  OR: [{ needsAttentionAt: { not: null } }, { status: 'PAID', paidAt: { lte: new Date(now.getTime() - PAID_WITHOUT_ORDER_MINUTES * 60_000) } }],
})

export const countCheckoutsNeedingStaff = (now: Date = new Date()) => db.cartCheckout.count({ where: needingStaff(now) })

export type StaffRow = {
  id: string
  status: string
  amountDue: string
  currency: string
  startedAt: string
  paidAt: string | null
  attempts: number
  lastErrorCode: string | null
  paymentProvider: string | null
  paymentReference: string | null
  orderId: string | null
  orderNumber: string | null
  sentence: string
  offer: StaffOffer
  version: string // the flag as it was shown: an action is refused where it has changed since
}
export type StaffPage = { rows: StaffRow[]; total: number; page: number; pageSize: number }

/** The flag as staff saw it. */
const versionOf = (row: { needsAttentionAt: Date | null; lastErrorCode: string | null }) => `${row.lastErrorCode ?? ''}@${row.needsAttentionAt?.toISOString() ?? ''}`

/** The oldest first. No name, e-mail or address is read. */
export async function listCheckoutsNeedingStaff(pageInput: number, now: Date = new Date()): Promise<StaffPage> {
  const page = Number.isInteger(pageInput) && pageInput > 0 ? pageInput : 0
  const where = needingStaff(now)
  const [total, found] = await Promise.all([
    db.cartCheckout.count({ where }),
    db.cartCheckout.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      skip: page * STAFF_PAGE_SIZE,
      take: STAFF_PAGE_SIZE,
      select: {
        id: true, status: true, amountDue: true, currency: true, createdAt: true, paidAt: true, completeAttempts: true, lastErrorCode: true,
        needsAttentionAt: true, settledByHandAt: true, paymentProvider: true, paymentReference: true, captureState: true, salesOrderId: true,
        salesOrder: { select: { orderNumber: true, externalOrderNumber: true } },
      },
    }),
  ])
  const rows = found.map((row): StaffRow => ({
    id: row.id,
    status: row.status,
    amountDue: row.amountDue.toFixed(2),
    currency: row.currency,
    startedAt: row.createdAt.toISOString(),
    paidAt: row.paidAt?.toISOString() ?? null,
    attempts: row.completeAttempts,
    lastErrorCode: row.lastErrorCode,
    paymentProvider: row.paymentProvider,
    paymentReference: row.paymentReference,
    orderId: row.salesOrderId,
    orderNumber: row.salesOrder ? getSalesOrderReference({ id: row.salesOrderId!, ...row.salesOrder }) : null,
    sentence: staffSentence(row),
    offer: staffOffer(row, now),
    version: versionOf(row),
  }))
  return { rows, total, page, pageSize: STAFF_PAGE_SIZE }
}

export type StaffResult = { success: true; notice: string } | { success: false; error: string }

const done = (notice: string): StaffResult => ({ success: true, notice })
const refuse = (error: string): StaffResult => ({ success: false, error })
const GONE = 'There is no such checkout.'
const CHANGED = 'This checkout changed since the page was loaded. Reload the page and check it again.'

type Row = Prisma.CartCheckoutGetPayload<object>

/** One transaction with the checkout locked, in the order of every webshop writer: its order, its basket, itself. */
async function underLock<T>(checkoutId: string, change: (tx: Prisma.TransactionClient, row: Row) => Promise<T>): Promise<T | null> {
  if (!isStorableText(checkoutId)) return null
  const found = await db.cartCheckout.findUnique({ where: { id: checkoutId }, select: { cartId: true, salesOrderId: true } })
  if (!found) return null
  return db.$transaction(async (tx) => {
    if (found.salesOrderId !== null) await lockSalesOrder(tx, found.salesOrderId)
    if (found.cartId !== null) await lockCartForPayment(tx, found.cartId)
    await tx.$queryRaw`SELECT "id" FROM "cart_checkouts" WHERE "id" = ${checkoutId} FOR UPDATE`
    const row = await tx.cartCheckout.findUnique({ where: { id: checkoutId } })
    return row ? change(tx, row) : null
  }, { maxWait: 10_000, timeout: 20_000 })
}

export type RetryOptions = { providerById?: (id: string | null) => PaymentProvider | null; providerTimeoutMs?: number }

const read = (id: string) => db.cartCheckout.findUniqueOrThrow({ where: { id } })
const NOT_HERE = 'The payment provider of this checkout is not available here. Look the payment up at the provider.'
const NO_ANSWER = 'The payment provider did not answer.'
/** What a notification may flag meanwhile: staff are told of it whatever this call did. */
const FROM_THE_PROVIDER: readonly string[] = ['payment_mismatch', 'payment_reversed', 'duplicate_payment', 'payment_unclear', 'input_gone'] satisfies CheckoutCode[]

/**
 * "TRY AGAIN": at once, whatever `next_attempt_at` says, and with the tries counted from the start. It works with the engine switched off, as staff
 * ask for it, and never starts a payment. A success takes the flag off; a failure leaves the checkout flagged with the reason as it now is, and
 * sends no second notice.
 */
export async function retryCheckout(checkoutId: string, now: Date = new Date(), options: RetryOptions = {}): Promise<StaffResult> {
  const providerById = options.providerById ?? paymentProviderById
  const claimed = new Date(now.getTime() + RECOVERY_MIN_AGE_MINUTES * 60_000)
  const prepared = await underLock(checkoutId, async (tx, row) => {
    if (!staffOffer(row, now).retry) return { refusal: whyNoRetry(row, now) }
    await tx.cartCheckout.update({
      where: { id: row.id },
      data: row.status === 'COMPLETED' ? { captureState: 'pending', completeAttempts: 0, nextAttemptAt: null } : { completeAttempts: 0, nextAttemptAt: claimed },
    })
    return { before: row }
  })
  if (!prepared) return refuse(GONE)
  if ('refusal' in prepared) return refuse(prepared.refusal!)

  const { before } = prepared
  const provider = providerById(before.paymentProvider)
  const calls = { provider, providerTimeoutMs: options.providerTimeoutMs }
  let result: StaffResult
  try {
    if (before.status === 'COMPLETED') result = await captureAgain(before.id, now, calls)
    else if (before.status === 'PAID') result = await completeAgain(before.id, now, { ...calls, claimed })
    else result = await askAgain(before.id, now, { ...calls, claimed })
  } catch (error) {
    console.error(`[cart] checkout ${checkoutId}: trying again failed: ${errorKind(error)}`)
    const after = await read(checkoutId)
    result = refuse(`It did not work. ${after.status === 'COMPLETED' && after.needsAttentionAt === null ? 'Check at the payment provider whether the money was taken.' : staffSentence(after)}`)
  }
  await keepTold(before)
  return result
}

type Calls = { provider: PaymentProvider | null; providerTimeoutMs?: number; claimed?: Date }

async function completeAgain(id: string, now: Date, calls: Calls): Promise<StaffResult> {
  const made = await completeCheckout(id, now, calls)
  const after = await read(id)
  if (!made.ok) return refuse(`The order could not be made. ${staffSentence(after)}`)
  return done(after.needsAttentionAt ? `The order has been made, and the checkout still needs a check. ${staffSentence(after)}` : 'The order has been made.')
}

/** For a payment still open: the stored provider is asked how it stands, and a payment made is completed. */
async function askAgain(id: string, now: Date, calls: Calls): Promise<StaffResult> {
  if (!calls.provider) return refuse(NOT_HERE)
  const answer = await resumePayment({ checkoutId: id, provider: calls.provider, now, providerTimeoutMs: calls.providerTimeoutMs })
  const after = await read(id)
  if (after.status === 'PAID' || after.status === 'COMPLETED') return completeAgain(id, now, calls)
  if (after.status === 'FAILED') return done('The payment provider reports that the payment failed. The checkout has ended.')
  if (after.status !== 'PAYMENT_PENDING') return refuse(CHANGED)
  return refuse(answer.ok && answer.status === 'PAYMENT_PENDING' && answer.pending === 'provider_unreachable' ? NO_ANSWER : 'The payment provider still reports the payment as open.')
}

async function captureAgain(id: string, now: Date, calls: Calls): Promise<StaffResult> {
  const outcome = await captureCheckoutPayment(id, now, calls)
  if (outcome.result === 'pending') {
    // The reason as it is now, unless money already taken is waiting to be written down.
    await db.cartCheckout.updateMany({
      where: { id, needsAttentionAt: { not: null }, captureState: 'pending', OR: [{ lastErrorCode: null }, { lastErrorCode: 'capture_failed' }] },
      data: { lastErrorCode: 'capture_unanswered' satisfies CheckoutCode },
    })
    return refuse(outcome.reason === 'timeout' || outcome.reason === 'provider_error' ? NO_ANSWER : NOT_HERE)
  }
  const after = await read(id)
  // Skipped: another call may have recorded it, or "Checked" was pressed while this one ran.
  if (outcome.result === 'captured' || (outcome.result === 'skipped' && after.captureState === 'captured')) {
    return done(after.needsAttentionAt ? `The money has been taken, and the checkout still needs a check. ${staffSentence(after)}` : 'The money has been taken.')
  }
  if (outcome.result === 'skipped' && after.captureState === 'closed') {
    return refuse('The money was not taken. The checkout was marked as checked while this ran, so IMS no longer asks for it.')
  }
  if (outcome.result === 'skipped' && after.needsAttentionAt === null) return refuse(`The money was not taken. ${CHANGED}`)
  return refuse(`The money was not taken. ${staffSentence(after)}`)
}

/**
 * After a retry of a flagged checkout. Its failure sends no notice, as whoever pressed the button has read it. A payment confirmed by the retry
 * whose order then could not be made stays flagged.
 */
async function keepTold(before: Row) {
  if (before.needsAttentionAt === null) return
  const after = await read(before.id)
  if (after.status === 'PAID' && after.needsAttentionAt === null) {
    await db.cartCheckout.updateMany({
      where: { id: after.id, status: 'PAID', needsAttentionAt: null, settledByHandAt: null },
      data: { needsAttentionAt: before.needsAttentionAt, attentionToldAt: before.attentionToldAt },
    })
  } else if (
    // The same flag only: one raised anew, after "Checked" took the old one off, is told.
    before.attentionToldAt !== null && after.needsAttentionAt?.getTime() === before.needsAttentionAt.getTime() && after.attentionToldAt === null &&
    !FROM_THE_PROVIDER.includes(after.lastErrorCode ?? '')
  ) {
    await db.cartCheckout.updateMany({
      where: { id: after.id, lastErrorCode: after.lastErrorCode, needsAttentionAt: { not: null }, attentionToldAt: null },
      data: { attentionToldAt: before.attentionToldAt },
    })
  }
}

export type StaffDecision = { reason: string; version: string; userId: string }

const reasonOf = (value: unknown): string | null => {
  const reason = typeof value === 'string' ? value.trim() : ''
  return isStorableText(reason) && reason !== '' && reason.length <= STAFF_REASON_MAX_LENGTH ? reason : null
}
const NO_REASON = `A reason of up to ${STAFF_REASON_MAX_LENGTH} characters is needed.`

const entryOf = (row: Row, reason: string, at: Date) => ({
  checkoutId: row.id, code: row.lastErrorCode, amount: row.amountDue.toFixed(2), currency: row.currency, reason, at: at.toISOString(),
})

/**
 * "PAYMENT DEALT WITH": staff settled the payment outside the IMS. Only a flagged checkout without an order. It ends for good (`settled_by_hand_at`:
 * no notification, job or shopper call changes it), holds nothing and keeps none of the person's data. The basket stays as it is and can be bought
 * again. No money is moved.
 */
export async function dealWithCheckoutPayment(checkoutId: string, decision: StaffDecision, now: Date = new Date()): Promise<StaffResult> {
  const reason = reasonOf(decision.reason)
  if (!reason) return refuse(NO_REASON)
  const result = await underLock(checkoutId, async (tx, row): Promise<StaffResult> => {
    if (row.settledByHandAt !== null) return refuse('The payment of this checkout was already dealt with by hand.')
    if (row.status === 'COMPLETED' || row.salesOrderId !== null) return refuse('This checkout has an order. Use Checked for it.')
    if (row.needsAttentionAt === null) return refuse('This checkout is not held for staff and can still be completed.')
    if (versionOf(row) !== decision.version) return refuse(CHANGED)
    // Compare-and-set on the flag: of two at once, one writes.
    const { count } = await tx.cartCheckout.updateMany({
      where: { id: row.id, needsAttentionAt: row.needsAttentionAt, settledByHandAt: null, salesOrderId: null },
      data: { settledByHandAt: now, needsAttentionAt: null, lastErrorCode: null, attentionToldAt: null, completeAttempts: 0, nextAttemptAt: null },
    })
    if (count !== 1) return refuse(CHANGED)
    if (row.status === 'STARTED' || row.status === 'PAYMENT_PENDING' || row.status === 'PAID') await endCheckout(tx, row.id, [row.status], 'CANCELLED')
    else {
      // Ended already: its status is kept.
      await tx.cartCheckout.update({ where: { id: row.id }, data: { frozenInput: Prisma.DbNull } })
      await tx.cartStockHold.deleteMany({ where: { checkoutId: row.id } })
    }
    await logActivityInTransaction(tx, {
      userId: decision.userId, entityType: 'SYSTEM', entityId: row.id, action: 'cart_checkout_payment_dealt_with', tag: 'sales', level: 'INFO',
      description: `The payment of webshop checkout ${row.id} was dealt with by hand. No money was moved by IMS.`,
      metadata: entryOf(row, reason, now),
    })
    return done('Recorded. The checkout has ended and IMS will not change it again.')
  })
  return result ?? refuse(GONE)
}

/**
 * "CHECKED": a flagged checkout that has (or had) an order. It takes the flag off and nothing else: the order, its invoice and its payments stay. A
 * capture still to be asked is closed (`capture_state` 'closed'), so that the job does not ask for it.
 */
export async function markCheckoutChecked(checkoutId: string, decision: StaffDecision, now: Date = new Date()): Promise<StaffResult> {
  const reason = reasonOf(decision.reason)
  if (!reason) return refuse(NO_REASON)
  const result = await underLock(checkoutId, async (tx, row): Promise<StaffResult> => {
    if (row.status !== 'COMPLETED') return refuse('This checkout has no order. Use Payment dealt with for it.')
    if (row.needsAttentionAt === null) return refuse('This checkout no longer needs a check.')
    if (versionOf(row) !== decision.version) return refuse(CHANGED)
    const { count } = await tx.cartCheckout.updateMany({
      where: { id: row.id, needsAttentionAt: row.needsAttentionAt, lastErrorCode: row.lastErrorCode },
      data: {
        needsAttentionAt: null, lastErrorCode: null, attentionToldAt: null, completeAttempts: 0, nextAttemptAt: null,
        ...(row.captureState === 'pending' ? { captureState: 'closed' } : {}),
      },
    })
    if (count !== 1) return refuse(CHANGED)
    await logActivityInTransaction(tx, {
      userId: decision.userId, ...(row.salesOrderId ? { entityType: 'SALES_ORDER' as const, entityId: row.salesOrderId } : { entityType: 'SYSTEM' as const, entityId: row.id }),
      action: 'cart_checkout_checked', tag: 'sales', level: 'INFO',
      description: `The payment of webshop checkout ${row.id} was checked by a person.`,
      metadata: entryOf(row, reason, now),
    })
    return done('Marked as checked.')
  })
  return result ?? refuse(GONE)
}
