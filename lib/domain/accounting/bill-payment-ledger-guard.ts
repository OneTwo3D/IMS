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
    }
  | { ok: false; reason: string }

export type BillPaymentLedgerVerdict =
  | { outcome: 'post' }
  | { outcome: 'refuse'; kind: 'ALREADY_PAID' | 'OVERPAYMENT'; message: string; amountDue: Decimal; amount: Decimal }
  | { outcome: 'unreadable'; message: string }

function money(value: Decimal): string {
  return value.toFixed(Math.max(2, value.decimalPlaces()))
}

export function judgeBillPaymentAgainstLedger(params: {
  /** The id IMS holds for the bill in the ledger; named when the ledger gave no number. */
  accountingInvoiceId: string
  /** The payment IMS is about to send, in the bill's own currency (the figure that goes on the wire). */
  amount: number | string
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
  const amount = toDecimal(params.amount)
  const due = reading.amountDue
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
