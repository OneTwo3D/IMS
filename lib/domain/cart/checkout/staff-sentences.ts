import type { CartCheckoutStatus } from '@/app/generated/prisma/client'
import { MONEY_MAY_BE_TAKEN, type CheckoutCode } from './codes'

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
    // Also the code of tries that found no provider to ask, so the sentence says both.
    text: 'IMS has no answer about taking the money: the payment provider did not answer, or was not available to be asked. So it is not known whether it was taken. Check at the provider before anything else.',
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
    text: 'The order could not be made, because its invoice did not add up or was not accepted for posting. Trying again can help once that is put right.',
    retry: true,
  },
  invoice_vat_account_missing: {
    text: 'The order could not be made: the account for the VAT collected on EU sales is not set (EU IOSS/VOEC VAT collected, or EU DDP charges collected, under Integrations, Xero, Accounts). Set it, then try again.',
    retry: true,
  },
  invoice_fee_account_missing: {
    text: 'The order could not be made: the account for duty and handling fees is not set (EU landed-cost fees, under Integrations, Xero, Accounts). Set it, then try again.',
    retry: true,
  },
  invoice_rounding_account_missing: {
    text: 'The order could not be made: the account for rounding pennies is not set (Rounding Difference, under Integrations, Xero, Accounts). Set it, then try again.',
    retry: true,
  },
  invoice_tax_type_unproven: {
    text: 'The order could not be made: IMS cannot show that the tax type for EU sales is active in Xero and adds no tax. IMS tries again by itself. If it goes on, check the tax type in Xero and that IMS has read the Xero tax rates today.',
    retry: true,
  },
  invoice_shipping_account_missing: {
    text: 'The order could not be made: the shipping account is not set (under Integrations, Xero, Accounts), so its invoice would leave the shipping out. Set it, then try again.',
    retry: true,
  },
  invoice_discount_account_missing: {
    text: 'The order could not be made: the discount account is not set (under Integrations, Xero, Accounts), so its invoice would leave the discount out. Set it, then try again.',
    retry: true,
  },
  invoice_reverse_charge_type_missing: {
    text: 'The order could not be made: the reverse-charge sales tax type is not set (under Integrations, Xero, Accounts). Set it, then try again.',
    retry: true,
  },
  invoice_rate_scheme_incomplete: {
    text: 'The order could not be made: the EU VAT set-up of the rate for this country is incomplete (it has only one of the IOSS or VOEC category and the scheme posting type). No screen sets these. Ask an administrator to apply the EU VAT rate set-up again (the command npm run eu-vat:seed), then try again.',
    retry: true,
  },
  invoice_connector_unsupported: {
    text: 'The order could not be made: the invoice of this sale can only be posted to Xero, and another accounting connector is in use. Switch to Xero under Settings, System, Plugins, then try again.',
    retry: true,
  },
  invoice_fee_taxed_outside_scheme: {
    text: 'The order could not be made: a duty or handling fee carries VAT on a sale outside the EU VAT schemes, and IMS cannot invoice that. Refund the payment at the payment provider, or make the order by hand.',
    retry: false,
  },
  invoice_tax_code_missing: {
    text: 'The order could not be made: a VAT rate of this order has a retired tax code or none. Check the tax code of the order\'s VAT rates under Integrations, Xero, Tax, then try again.',
    retry: true,
  },
  invoice_gift_card_account_missing: {
    text: 'The order could not be made: it sells a gift card, which is money owed to its holder, and the account for that is not set or is the Sales account (Gift Card Sales (gift cards sold), under Integrations, Xero, Accounts). Set it, then try again.',
    retry: true,
  },
  invoice_gift_card_taxed: {
    text: 'The order could not be made: a gift card line carries VAT, and a gift card is invoiced without VAT. It was priced that way, so trying again does not help. Refund the payment at the payment provider, or make the order by hand.',
    retry: false,
  },
  completion_failed: { text: 'The order could not be made. Trying again can help.', retry: true },
  regime_disagrees: {
    text: 'The order could not be made: its VAT scheme does not come out as it was priced, which can be a changed tax rate. Trying again can help once that is put right.',
    retry: true,
  },
  captured_after_check: {
    text: 'The money was taken after this checkout had been marked as checked, and the receipt is recorded on the order. Check that this is right, and refund the money at the payment provider if the order is not to be charged.',
    retry: false,
  },
  capture_unknown_after_check: {
    text: 'This checkout was marked as checked while IMS was asking the payment provider for the money, and no answer came, so it is not known whether the money was taken. Check at the provider. Trying again asks once more, and takes the money if it has not been taken.',
    retry: true,
  },
  payment_overdue: { text: 'The payment has been open for more than a day.', retry: true },
}

/** In place of the sentence above where the checkout is paid and has no order: IMS will make none, so refunding one payment would not be enough. */
const PAID_NO_ORDER: Partial<Record<CheckoutCode, string>> = {
  duplicate_payment: 'There may be a second payment for the same basket. Check at the payment provider. IMS will not make the order of this checkout: make the order by hand and refund the payment that is not wanted, or refund both payments.',
  payment_mismatch: 'The payment provider reports another amount or currency than that of the checkout. Check at the provider. IMS will not make the order of this checkout: make the order by hand and refund what is wrong, or refund both payments.',
}
const ASKS_HOW_IT_STANDS = 'Trying again asks the payment provider how it stands.'
const STILL_OPEN = 'The payment is still open: cancel it at the payment provider before using Payment dealt with, or the customer can still pay.'

const EORI_UNCHECKED = 'The order was made with no VAT for an EORI number that could not be checked. The number is on the order. Check it with the EU, and hold or cancel the order if it is not valid.'

const UNKNOWN: Sentence = { text: 'This checkout needs a check by staff. Compare it with the records of the payment provider.', retry: true }
const WAITING = 'Paid more than an hour ago, and there is no order yet. Trying again makes the order.'
const NO_REFERENCE = 'No reference of this payment is stored, so IMS cannot ask about it. Look for it at the payment provider.'
/** The test provider only: it keeps its payments in memory. */
const DUMMY_FORGETS = 'The test payment provider forgets its payments when the program restarts.'
const SILENT_PROVIDER: readonly string[] = ['payment_overdue', 'capture_unanswered', 'capture_unknown_after_check', 'provider_unreachable'] satisfies CheckoutCode[]
/** The codes under which the request to take the money of an order can be made again. */
const CAPTURE_AGAIN: readonly string[] = ['capture_failed', 'capture_unanswered', 'capture_not_recorded', 'capture_unknown_after_check'] satisfies CheckoutCode[]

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
  orderCancelled?: boolean
  eoriToCheck?: boolean // its order was made with an EORI number that is still to be checked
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
    // A closed one only where it is unknown what the last request did: asking again takes nothing twice (the provider's contract).
    const open = row.captureState === 'pending' || row.captureState === 'failed' ||
      (row.captureState === 'closed' && row.lastErrorCode === ('capture_unknown_after_check' satisfies CheckoutCode))
    const retry = CAPTURE_AGAIN.includes(row.lastErrorCode ?? '') && open && row.salesOrderId !== null && row.paymentReference !== null
    return { retry, dealtWith: false, checked: true }
  }
  if (!flagged) return { ...NOTHING, retry: paidLongAgo(row, now) }
  const askable = row.status === 'PAID' || (row.status === 'PAYMENT_PENDING' && row.paymentReference !== null)
  return { retry: askable && sentenceOf(row.lastErrorCode).retry, dealtWith: row.salesOrderId === null, checked: false }
}

/** The sentence of a listed checkout. */
export function staffSentence(row: StaffCheckout): string {
  if (row.needsAttentionAt === null) return row.eoriToCheck ? EORI_UNCHECKED : WAITING
  const paidWithoutOrder = row.status === 'PAID' && row.salesOrderId === null
  const special = paidWithoutOrder && Object.hasOwn(PAID_NO_ORDER, row.lastErrorCode ?? '') ? PAID_NO_ORDER[row.lastErrorCode as CheckoutCode] : undefined
  const parts = [special ?? sentenceOf(row.lastErrorCode).text]
  // A reason that leaves the money open does not say that the order is cancelled, and staff need both.
  if (row.orderCancelled && MONEY_MAY_BE_TAKEN.includes(row.lastErrorCode ?? '')) parts.unshift('The order of this checkout is cancelled.')
  const noReference = row.status === 'PAYMENT_PENDING' && row.paymentReference === null
  if (row.lastErrorCode === 'payment_overdue' && !noReference) parts.push(ASKS_HOW_IT_STANDS)
  if (noReference) parts.push(NO_REFERENCE)
  if (row.status === 'PAYMENT_PENDING') parts.push(STILL_OPEN)
  if (row.paymentProvider === 'dummy' && SILENT_PROVIDER.includes(row.lastErrorCode ?? '')) parts.push(DUMMY_FORGETS)
  if (row.eoriToCheck) parts.push(EORI_UNCHECKED)
  return parts.join(' ')
}

/** Why "Try again" is not offered, in words for the person who asked for it all the same. */
export function whyNoRetry(row: StaffCheckout, now: Date): string {
  if (row.settledByHandAt !== null) return 'The payment of this checkout was already dealt with by hand.'
  if (row.status === 'PAID' && row.needsAttentionAt === null && !paidLongAgo(row, now)) return 'This checkout was paid less than an hour ago and may still be completed by itself.'
  if (row.needsAttentionAt === null) return 'This checkout no longer needs anything.'
  if (row.status === 'PAYMENT_PENDING' && row.paymentReference === null) return NO_REFERENCE
  return `Trying again cannot help here. ${staffSentence(row)}`
}
