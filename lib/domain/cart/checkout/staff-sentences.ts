import type { CartCheckoutStatus } from '@/app/generated/prisma/client'
import type { CheckoutCode } from './codes'

/**
 * WHAT STAFF ARE TOLD ABOUT A CHECKOUT THAT NEEDS THEM, AND WHAT THEY MAY DO WITH IT (docs/cart-engine.md, "For staff"). Pure: the list shows what
 * this answers, and each action asks it again for the row it has locked. Plain words only: no codes and no internal terms reach the page.
 */

/** A paid checkout still without an order after this long is listed, whether or not it is flagged and whatever the switch says. */
export const PAID_WITHOUT_ORDER_MINUTES = 60

type Sentence = {
  text: string // what happened, and what to do first
  retry: boolean // trying again can help
}

export const STAFF_SENTENCES: Record<CheckoutCode, Sentence> = {
  payment_mismatch: {
    text: 'The payment provider reports another amount or currency than that of the checkout. Check the payment at the provider and refund there what is wrong.',
    retry: false,
  },
  payment_reversed: {
    text: 'The payment provider reports that an accepted payment failed or was taken back. Check it at the provider, and hold or cancel the order if there is one.',
    retry: false,
  },
  duplicate_payment: { text: 'There may be a second payment for the same basket. Check at the payment provider and refund the one that is not wanted.', retry: false },
  payment_unclear: {
    text: 'The answers of the payment provider disagree, so it is not known whether money was taken. Check at the provider, and refund there what was taken.',
    retry: false,
  },
  input_gone: {
    text: 'The money arrived after the checkout had ended and the basket had changed, so no order can be made. Refund the payment at the payment provider.',
    retry: false,
  },
  provider_unreachable: { text: 'The payment provider did not answer.', retry: true },
  credit_not_supported: { text: 'The checkout used store credit, which is not handled yet, so no order is made. Refund the payment at the payment provider.', retry: false },
  order_cancelled: { text: 'The order of this checkout is cancelled. Check at the payment provider whether money was taken for it, and refund it there if so.', retry: false },
  capture_failed: {
    text: 'The payment provider refused to take the money, so the order is not paid. Check at the provider why. If the money cannot be taken, hold or cancel the order.',
    retry: true,
  },
  capture_unanswered: {
    text: 'The payment provider has not answered the request to take the money. Check at the provider whether it was taken before anything else.',
    retry: true,
  },
  capture_not_recorded: {
    text: 'The payment provider answered, but IMS could not record it, so the money may be taken with no receipt on the order. Check at the provider; trying again asks once more.',
    retry: true,
  },
  capture_not_possible: {
    text: 'The money of this checkout was still to be taken, but its order or its payment reference is missing. Check at the payment provider and deal with the payment there.',
    retry: false,
  },
  paid_date_removed: { text: 'The money was taken, but the paid date of the order had been removed, so no receipt was recorded. Check the order and record the receipt on it.', retry: false },
  receipt_exists: { text: 'The money was taken, and the order already had a receipt. Check that the money was not paid twice and is not recorded twice.', retry: false },
  settlement_rate_missing: { text: 'The money was taken, but there was no exchange rate for that day, so no receipt was recorded. Add the rate, then record the receipt on the order.', retry: false },
  customer_erased: { text: 'The customer of this checkout has been erased, so no order can be made. Refund the payment at the payment provider.', retry: false },
  frozen_input_unreadable: {
    text: 'What was priced cannot be read, so IMS cannot make the order. Refund the payment at the payment provider, or make the order by hand.',
    retry: false,
  },
  invoice_not_queued: {
    text: 'The order could not be made, because its invoice did not add up or an accounting setting is missing. Trying again can help once that is put right.',
    retry: true,
  },
  completion_failed: { text: 'The order could not be made. Trying again can help.', retry: true },
  payment_overdue: { text: 'The payment has been open for more than a day. Trying again asks the payment provider how it stands.', retry: true },
}

const UNKNOWN: Sentence = { text: 'This checkout needs a check by staff. Compare it with the records of the payment provider.', retry: true }
const WAITING = 'Paid more than an hour ago, and there is no order yet. Trying again makes the order.'
const NO_REFERENCE = 'No reference of this payment is stored, so IMS cannot ask about it. Look for it at the payment provider.'
/** The test provider only: it keeps its payments in memory. */
const DUMMY_FORGETS = 'The test payment provider forgets its payments when the program restarts.'
const SILENT_PROVIDER: readonly string[] = ['payment_overdue', 'capture_unanswered', 'provider_unreachable'] satisfies CheckoutCode[]
/** The codes under which the request to take the money of an order can be made again. */
const CAPTURE_AGAIN: readonly string[] = ['capture_failed', 'capture_unanswered', 'capture_not_recorded'] satisfies CheckoutCode[]

const sentenceOf = (code: string | null): Sentence => (code !== null && Object.hasOwn(STAFF_SENTENCES, code) ? STAFF_SENTENCES[code as CheckoutCode] : UNKNOWN)

export type StaffCheckout = {
  status: CartCheckoutStatus
  lastErrorCode: string | null
  needsAttentionAt: Date | null
  settledByHandAt: Date | null
  paidAt: Date | null
  paymentProvider: string | null
  paymentReference: string | null
  captureState: string | null
  salesOrderId: string | null
}

export type StaffOffer = { retry: boolean; dealtWith: boolean; checked: boolean }

const NOTHING: StaffOffer = { retry: false, dealtWith: false, checked: false }

const paidLongAgo = (row: StaffCheckout, now: Date) =>
  row.status === 'PAID' && row.paidAt !== null && row.paidAt.getTime() <= now.getTime() - PAID_WITHOUT_ORDER_MINUTES * 60_000

/**
 * A completed checkout (it has, or had, an order): "Checked", and "Try again" where the money of the order can still be asked for. Any other flagged
 * one: "Payment dealt with", and "Try again" where that can help. A paid one that is only waiting: "Try again".
 */
export function staffOffer(row: StaffCheckout, now: Date): StaffOffer {
  if (row.settledByHandAt !== null) return NOTHING
  const flagged = row.needsAttentionAt !== null
  if (row.status === 'COMPLETED') {
    if (!flagged) return NOTHING
    const retry = CAPTURE_AGAIN.includes(row.lastErrorCode ?? '') && (row.captureState === 'pending' || row.captureState === 'failed') &&
      row.salesOrderId !== null && row.paymentReference !== null
    return { retry, dealtWith: false, checked: true }
  }
  if (!flagged) return { ...NOTHING, retry: paidLongAgo(row, now) }
  const askable = row.status === 'PAID' || (row.status === 'PAYMENT_PENDING' && row.paymentReference !== null)
  return { retry: askable && sentenceOf(row.lastErrorCode).retry, dealtWith: row.salesOrderId === null, checked: false }
}

/** The sentence of a listed checkout. */
export function staffSentence(row: StaffCheckout): string {
  if (row.needsAttentionAt === null) return WAITING
  const parts = [sentenceOf(row.lastErrorCode).text]
  if (row.status === 'PAYMENT_PENDING' && row.paymentReference === null) parts.push(NO_REFERENCE)
  if (row.paymentProvider === 'dummy' && SILENT_PROVIDER.includes(row.lastErrorCode ?? '')) parts.push(DUMMY_FORGETS)
  return parts.join(' ')
}

/** Why "Try again" is not offered, in words for the person who asked for it all the same. */
export function whyNoRetry(row: StaffCheckout, now: Date): string {
  if (row.settledByHandAt !== null) return 'The payment of this checkout was already dealt with by hand.'
  if (row.status === 'PAID' && row.needsAttentionAt === null && !paidLongAgo(row, now)) return 'This checkout was paid less than an hour ago and may still be completed by itself.'
  if (row.needsAttentionAt === null) return 'This checkout no longer needs anything.'
  if (row.status === 'PAYMENT_PENDING' && row.paymentReference === null) return NO_REFERENCE
  return `Trying again cannot help here. ${sentenceOf(row.lastErrorCode).text}`
}
