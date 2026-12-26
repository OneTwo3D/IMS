import { Prisma } from '@/app/generated/prisma/client'
import { logActivityInTransaction } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { isStorableText } from '../basket/input'
import { lockCartForPayment } from '../basket/service'
import { paymentProviderById, type PaymentProvider } from '../providers/payment'
import { MONEY_MAY_BE_TAKEN, type CheckoutCode } from './codes'
import { captureCheckoutPayment, completeCheckout, errorKind } from './complete'
import { endCheckout } from './holds'
import { resumePayment } from './pay'
import { PAID_WITHOUT_ORDER_MINUTES, staffOffer, staffSentence, whyNoRetry, type StaffOffer } from './staff-sentences'
import { RECOVERY_MIN_AGE_MINUTES } from './support'

/**
 * WHAT STAFF DO WITH CHECKOUTS THE IMS COULD NOT FINISH (docs/cart-engine.md, "For staff"): the list on Sync > Exceptions and its four actions.
 * The callers check the permission. Each action decides what is allowed from the row it has locked, and calls a provider only after it committed.
 * Retrying is `resumePayment`, `completeCheckout` or `captureCheckoutPayment`: no state change is written a second time here. No action moves money
 * but the capture of an order's own payment.
 */

export const STAFF_PAGE_SIZE = 50
export const STAFF_REASON_MAX_LENGTH = 500

/**
 * An order made with no VAT for an EORI number that could not be checked, which no person has checked since (only an EORI is ever accepted
 * unchecked). A checkout whose order is gone or erased is not one.
 */
const EORI_TO_CHECK = {
  status: 'COMPLETED', salesOrder: { is: { erasedAt: null } }, businessIdCheckedAt: null, businessIdToCheck: true,
} as const satisfies Prisma.CartCheckoutWhereInput

const owesEoriCheck = (row: { status: string; salesOrder: { erasedAt: Date | null } | null; businessIdCheckedAt: Date | null; businessIdToCheck: boolean }) =>
  row.status === 'COMPLETED' && row.salesOrder !== null && row.salesOrder.erasedAt === null && row.businessIdCheckedAt === null && row.businessIdToCheck

/** Flagged and not settled, paid for an hour with no order, or an order whose EORI number is still to be checked. */
const needingStaff = (now: Date): Prisma.CartCheckoutWhereInput => ({
  OR: [
    { settledByHandAt: null, OR: [{ needsAttentionAt: { not: null } }, { status: 'PAID', paidAt: { lte: new Date(now.getTime() - PAID_WITHOUT_ORDER_MINUTES * 60_000) } }] },
    EORI_TO_CHECK,
  ],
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
  eoriToCheck: boolean // the order has an EORI number that a person has to check
  eori: string | null // that number, as the order holds it: given only where it is to be checked
  version: string // the flag as it was shown: an action is refused where it has changed since
}
export type StaffPage = { rows: StaffRow[]; total: number; page: number; pageSize: number }

/** The flag as staff saw it. */
const versionOf = (row: { needsAttentionAt: Date | null; lastErrorCode: string | null }) => `${row.lastErrorCode ?? ''}@${row.needsAttentionAt?.toISOString() ?? ''}`

/** The oldest first. A page past the end is the last one, as rows leave the list by a button. No name, e-mail or address is read, only an EORI to check. */
export async function listCheckoutsNeedingStaff(pageInput: number, now: Date = new Date()): Promise<StaffPage> {
  const where = needingStaff(now)
  const total = await db.cartCheckout.count({ where })
  const page = Number.isInteger(pageInput) && pageInput > 0 ? Math.min(pageInput, Math.max(0, Math.ceil(total / STAFF_PAGE_SIZE) - 1)) : 0
  const found = await db.cartCheckout.findMany({
    where,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    skip: page * STAFF_PAGE_SIZE,
    take: STAFF_PAGE_SIZE,
    select: {
      id: true, status: true, amountDue: true, currency: true, createdAt: true, paidAt: true, completeAttempts: true, lastErrorCode: true,
      needsAttentionAt: true, settledByHandAt: true, paymentProvider: true, paymentReference: true, captureState: true, salesOrderId: true,
      businessIdCheckedAt: true, businessIdToCheck: true,
      salesOrder: { select: { orderNumber: true, externalOrderNumber: true, status: true, erasedAt: true, customerEori: true } },
    },
  })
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
    eori: owesEoriCheck(row) ? (row.salesOrder?.customerEori ?? null) : null,
    sentence: staffSentence({ ...row, orderCancelled: row.salesOrder?.status === 'CANCELLED', eoriToCheck: owesEoriCheck(row) }),
    offer: staffOffer(row, now),
    eoriToCheck: owesEoriCheck(row),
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
 * sends no second notice. A paid checkout that was not flagged and cannot be completed is flagged then, so that its payment can be dealt with.
 */
export async function retryCheckout(checkoutId: string, now: Date = new Date(), options: RetryOptions = {}): Promise<StaffResult> {
  const providerById = options.providerById ?? paymentProviderById
  const claimed = new Date(now.getTime() + RECOVERY_MIN_AGE_MINUTES * 60_000)
  const prepared = await underLock(checkoutId, async (tx, row) => {
    if (!staffOffer(row, now).retry) return { refusal: whyNoRetry(row, now) }
    const provider = providerById(row.paymentProvider)
    // Refused before the row is changed where the provider is to be asked and is not here. An order is made without it.
    if (row.status !== 'PAID' && provider?.id !== row.paymentProvider) return { refusal: NOT_HERE }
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
    if (before.status === 'COMPLETED') result = await captureAgain(before, now, calls)
    else if (before.status === 'PAID') result = await completeAgain(before, now, { ...calls, claimed })
    else result = await askAgain(before, now, { ...calls, claimed })
  } catch (error) {
    console.error(`[cart] checkout ${checkoutId}: trying again failed: ${errorKind(error)}`)
    await flagWhatFailed(before, now)
    const after = await read(checkoutId)
    result = refuse(`It did not work. ${after.status === 'COMPLETED' && after.needsAttentionAt === null ? 'Check at the payment provider whether the money was taken.' : staffSentence(after)}`)
  }
  await keepTold(before)
  return result
}

type Calls = { provider: PaymentProvider | null; providerTimeoutMs?: number; claimed?: Date }

/**
 * A paid checkout that was not flagged and that "Try again" could not complete is flagged: the job may never run for it, and staff must be able to
 * end it. Judged under its lock, so that a reason another writer is changing does not leave it unflagged.
 */
async function flagWhatFailed(before: Row, now: Date) {
  if (before.status !== 'PAID' || before.needsAttentionAt !== null) return
  await underLock(before.id, async (tx, row) => {
    if (row.status !== 'PAID' || row.needsAttentionAt !== null || row.settledByHandAt !== null) return
    await tx.cartCheckout.update({
      where: { id: row.id },
      data: { needsAttentionAt: now, lastErrorCode: row.lastErrorCode ?? ('completion_failed' satisfies CheckoutCode), attentionToldAt: null },
    })
  })
}

async function completeAgain(before: Row, now: Date, calls: Calls): Promise<StaffResult> {
  const { id } = before
  const made = await completeCheckout(id, now, calls)
  if (!made.ok) await flagWhatFailed(before, now)
  const after = await read(id)
  if (!made.ok) return refuse(`The order could not be made. ${staffSentence(after)}`)
  return done(after.needsAttentionAt ? `The order has been made, and the checkout still needs a check. ${staffSentence(after)}` : 'The order has been made.')
}

/** For a payment still open: the stored provider is asked how it stands, and a payment made is completed. */
async function askAgain(before: Row, now: Date, calls: Calls): Promise<StaffResult> {
  const { id } = before
  if (!calls.provider) return refuse(NOT_HERE)
  const answer = await resumePayment({ checkoutId: id, provider: calls.provider, now, providerTimeoutMs: calls.providerTimeoutMs })
  const after = await read(id)
  if (after.status === 'PAID' || after.status === 'COMPLETED') return completeAgain(before, now, calls)
  if (after.status === 'FAILED') return done('The payment provider reports that the payment failed. The checkout has ended.')
  if (after.status !== 'PAYMENT_PENDING') return refuse(CHANGED)
  // The provider's answer may have given the checkout another reason than the one it had.
  if (after.needsAttentionAt !== null && after.lastErrorCode !== ('payment_overdue' satisfies CheckoutCode)) return refuse(staffSentence(after))
  return refuse(answer.ok && answer.status === 'PAYMENT_PENDING' && answer.pending === 'provider_unreachable' ? NO_ANSWER : 'The payment provider still reports the payment as open.')
}

const STILL_UNKNOWN = 'It is still not known whether the money was taken: check at the payment provider.'
const CHECKED_MEANWHILE = 'The checkout was marked as checked while this ran, so IMS no longer asks for it.'

/**
 * The answer goes by the row as it is afterwards. "The money was not taken" is said only where the provider has just refused and neither the row
 * before this call nor the row after it says that it may have been taken. Where nobody was asked, that is said.
 */
async function captureAgain(before: Row, now: Date, calls: Calls): Promise<StaffResult> {
  const { id } = before
  const outcome = await captureCheckoutPayment(id, now, calls)
  const after = await db.cartCheckout.findUniqueOrThrow({ where: { id }, include: { salesOrder: { select: { status: true } } } })
  // Another call may have recorded it while this one ran.
  if (after.captureState === 'captured') {
    return done(after.needsAttentionAt ? `The money has been taken, and the checkout still needs a check. ${staffSentence(after)}` : 'The money has been taken.')
  }
  const sentence = () => staffSentence({ ...after, orderCancelled: after.salesOrder?.status === 'CANCELLED' })
  if (outcome.result === 'pending') {
    if (outcome.reason === 'no_provider' || outcome.reason === 'other_provider') return refuse(`The payment provider was not asked. ${NOT_HERE}`)
    return refuse(after.lastErrorCode === ('capture_unknown_after_check' satisfies CheckoutCode) ? `${NO_ANSWER} ${sentence()}` : NO_ANSWER)
  }
  const refused = outcome.result === 'failed' || (outcome.result === 'skipped' && outcome.reason === 'refused')
  const asked = refused ? 'The payment provider refused this request.' : 'The payment provider was not asked.'
  const open = MONEY_MAY_BE_TAKEN.includes(before.lastErrorCode ?? '') || MONEY_MAY_BE_TAKEN.includes(after.lastErrorCode ?? '')
  if (after.needsAttentionAt === null) {
    // "Checked" took the flag off while this ran, or nothing is left to say.
    const closed = after.captureState === 'closed'
    if (open) return refuse(`${asked} ${closed ? CHECKED_MEANWHILE : CHANGED} ${STILL_UNKNOWN}`)
    if (refused) return refuse(`The money was not taken. ${closed ? CHECKED_MEANWHILE : CHANGED}`)
    return refuse(`${asked} ${closed ? CHECKED_MEANWHILE : CHANGED}`)
  }
  const onlyRefused = refused && !open && after.lastErrorCode === ('capture_failed' satisfies CheckoutCode)
  return refuse(`${onlyRefused ? 'The money was not taken.' : asked} ${sentence()}`)
}

/**
 * After a retry of a flagged checkout. What it came to sends no notice, as whoever pressed the button has read it: its failure, and what is flagged
 * on an order it has just made. A payment confirmed by the retry whose order then could not be made stays flagged.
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
    // The same flag, or one of the order this retry made. One raised anew after "Checked" took the old one off is told.
    before.attentionToldAt !== null && after.needsAttentionAt !== null && after.attentionToldAt === null &&
    (after.needsAttentionAt.getTime() === before.needsAttentionAt.getTime() || (before.status !== 'COMPLETED' && after.status === 'COMPLETED')) &&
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
 * capture still to be asked, or refused, is closed (`capture_state` 'closed'): the job does not ask for it, and money a request already on its way
 * takes is flagged again.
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
        ...(row.captureState === 'pending' || row.captureState === 'failed' ? { captureState: 'closed' } : {}),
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

const EORI_ALREADY_CHECKED = 'This EORI number was already marked as checked.'

/**
 * "EORI NUMBER CHECKED": a person has checked by hand the number an order was made with unchecked. It records who and when and changes nothing
 * else: no flag, no order, no money. A second press, also one at the same moment, changes nothing and says it was done already.
 */
export async function markEoriChecked(checkoutId: string, userId: string, now: Date = new Date()): Promise<StaffResult> {
  const result = await underLock(checkoutId, async (tx, row): Promise<StaffResult> => {
    const order = row.salesOrderId === null ? null : await tx.salesOrder.findUnique({ where: { id: row.salesOrderId }, select: { erasedAt: true } })
    if (row.status !== 'COMPLETED' || row.salesOrderId === null || order?.erasedAt !== null || !row.businessIdToCheck) return refuse('This checkout has no EORI number to check.')
    // Compare-and-set: of two at once, one writes.
    const { count } = await tx.cartCheckout.updateMany({ where: { id: row.id, businessIdCheckedAt: null }, data: { businessIdCheckedAt: now, businessIdCheckedById: userId } })
    if (count !== 1) return done(EORI_ALREADY_CHECKED)
    await logActivityInTransaction(tx, {
      userId, entityType: 'SALES_ORDER', entityId: row.salesOrderId, action: 'cart_checkout_business_id_checked', tag: 'sales', level: 'INFO',
      description: `The EORI number of the order of webshop checkout ${row.id} was marked as checked by a person.`,
      metadata: { checkoutId: row.id, kind: 'eori', at: now.toISOString() },
    })
    return done('Marked as checked.')
  })
  return result ?? refuse(GONE)
}
