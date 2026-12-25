/**
 * Bill payment ledger guard: the decision that stops a queued supplier payment being posted onto a bill
 * the accounting ledger already shows as settled (an operator recorded the payment by hand there and
 * then marked the bill paid in IMS), which would pay the bill twice.
 *
 * PURE. The connector read is somebody else's job; this module only judges a reading of the bill
 * against the payment IMS is about to send. Wording is connector-neutral ("the accounting connector").
 *
 * The three outcomes:
 *   - `post`      the bill's own AmountDue covers this payment: send it.
 *   - `refuse`    the ledger has already settled the bill (AmountDue at or below zero) or would be
 *                 overpaid by this payment: do NOT send, and do NOT assume the ledger payment is this
 *                 one (only an operator can say so); settle the row for an operator.
 *   - `unreadable` the bill could not be read, or its AmountDue could not be read as a figure: do not
 *                 send, and retry later.
 *   - `wait`      the bill is awaiting approval (DRAFT / SUBMITTED): do not send; the entry waits for the
 *                 approval and is offered again later, which does not count against its retries.
 */

import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { compareDecimal, ledgerAmountEpsilon, subtractMoney, toDecimal, type Decimal } from '@/lib/domain/math/decimal'

export type BillLedgerReading =
  | {
      ok: true
      /** The bill's own number in the ledger, for the operator's message; null when it carries none. */
      billNumber: string | null
      /** The ledger's stated amount still due, or null when it was absent or could not be read. */
      amountDue: Decimal | null
      /** The bill's currency, when it stated a valid one. */
      currency: string | null
      /** The ledger's own status for the bill (upper-cased), or null when it stated none. */
      status: string | null
    }
  | { ok: false; reason: string }

export type BillPaymentLedgerVerdict =
  | { outcome: 'post' }
  | { outcome: 'refuse'; kind: 'ALREADY_PAID' | 'OVERPAYMENT' | 'NOT_PAYABLE'; message: string; amountDue: Decimal; amount: Decimal }
  | { outcome: 'unreadable'; message: string }
  /** The bill is DRAFT or SUBMITTED (awaiting approval): not sent, and the entry WAITS for the approval without spending a retry. */
  | { outcome: 'wait'; message: string }

/** Ledger statuses in which a bill is gone for good: the payment will never post. */
const NOT_PAYABLE_STATUSES: ReadonlySet<string> = new Set(['VOIDED', 'DELETED'])
/** Ledger statuses a bill passes through on its way to being payable (awaiting approval): the same payment posts once it is approved, so it is retried, never cancelled. */
const NOT_YET_PAYABLE_STATUSES: ReadonlySet<string> = new Set(['DRAFT', 'SUBMITTED'])

function money(value: Decimal): string {
  return value.toFixed(Math.max(2, value.decimalPlaces()))
}

export function judgeBillPaymentAgainstLedger(params: {
  /** The id IMS holds for the bill in the ledger; named when the ledger gave no number. */
  accountingInvoiceId: string
  /** The payment IMS is about to send, in the bill's own currency (the figure that goes on the wire). */
  amount: number | string
  /** The currency IMS states the payment in (the payload's own). When both it and the bill's are stated and differ, the figures are not comparable. */
  currency?: string | null
  reading: BillLedgerReading
}): BillPaymentLedgerVerdict {
  const { reading } = params
  if (!reading.ok) {
    return {
      outcome: 'unreadable',
      message: `Not sent: IMS could not read bill ${params.accountingInvoiceId} from the accounting connector to check it is still unpaid `
        + `(${reading.reason}). Posting on a reading that failed could pay it twice; this entry will be retried.`,
    }
  }
  const name = reading.billNumber ? `${reading.billNumber} (${params.accountingInvoiceId})` : params.accountingInvoiceId
  if (reading.amountDue === null) {
    return {
      outcome: 'unreadable',
      message: `Not sent: the accounting connector did not state a readable amount due for bill ${name}, so IMS cannot tell whether this `
        + 'payment is still owed. Posting could pay it twice; this entry will be retried.',
    }
  }
  const paymentCurrency = typeof params.currency === 'string' && /^[A-Za-z]{3}$/.test(params.currency.trim()) ? params.currency.trim().toUpperCase() : null
  if (paymentCurrency !== null && reading.currency !== null && paymentCurrency !== reading.currency) {
    return {
      outcome: 'unreadable',
      message: `Not sent: bill ${name} is in ${reading.currency} in the accounting connector but this payment is in ${paymentCurrency}, so IMS cannot tell `
        + 'whether the amount is still owed. The bill may have been re-raised in another currency, or this entry points at the wrong bill. Check the bill in the ledger.',
    }
  }
  const amount = toDecimal(params.amount)
  const due = reading.amountDue
  if (reading.status !== null && NOT_YET_PAYABLE_STATUSES.has(reading.status)) {
    return {
      outcome: 'wait',
      message: `Not sent yet: bill ${name} is ${reading.status} in the accounting connector (awaiting approval), which cannot take a payment yet. `
        + 'Approve the bill in the accounting system; IMS offers this payment again later (the wait does not use up its retries), and it posts once the bill is approved.',
    }
  }
  if (reading.status !== null && NOT_PAYABLE_STATUSES.has(reading.status)) {
    return {
      outcome: 'refuse',
      kind: 'NOT_PAYABLE',
      amountDue: due,
      amount,
      message: `Not sent: bill ${name} is ${reading.status} in the accounting connector, which cannot take a payment, and this entry would pay ${money(amount)}${reading.currency ? ` ${reading.currency}` : ''}. `
        + 'Nothing was sent and this entry was not marked as posted. Check the bill in the ledger: if it was voided or deleted by mistake, restore it; '
        + 'if it was replaced, the payment belongs on the replacement bill. If IMS has since shown the bill as unpaid, no hand payment is due for this entry.',
    }
  }
  const currencyText = reading.currency ? ` ${reading.currency}` : ''
  if (compareDecimal(due, 0) <= 0) {
    return {
      outcome: 'refuse',
      kind: 'ALREADY_PAID',
      amountDue: due,
      amount,
      message: withLedgerCheck(`Not sent: bill ${name} is already fully paid in the accounting connector (amount due ${money(due)}${currencyText}), and this entry would add a payment of `
        + `${money(amount)}${currencyText}. A payment recorded there by hand would be paid twice. Nothing was sent and this entry was not marked as posted: `
        + 'check the payments on the bill in the ledger; if one of them is this payment, no further action is needed, otherwise record any balance there by hand.'),
    }
  }
  // Half a minor unit of tolerance: the ledger states its figures to the minor unit, the payment may carry finer digits.
  if (compareDecimal(subtractMoney(amount, due), ledgerAmountEpsilon(reading.currency)) > 0) {
    return {
      outcome: 'refuse',
      kind: 'OVERPAYMENT',
      amountDue: due,
      amount,
      message: withLedgerCheck(`Not sent: bill ${name} has only ${money(due)}${currencyText} still due in the accounting connector, and this entry would pay ${money(amount)}${currencyText}, `
        + 'which would overpay it. A payment recorded there by hand may already cover part of it. Nothing was sent and this entry was not marked as posted: '
        + 'check the payments on the bill in the ledger and record any genuine balance there by hand.'),
    }
  }
  return { outcome: 'post' }
}
