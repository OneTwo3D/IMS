/**
 * SETTLING A POSTED SALES CREDIT NOTE IN XERO (o3d-hqvrp.39), behind `xero_credit_note_allocation_enabled` (default off).
 *
 * THE GAP. A sales credit note (ACCRECCREDIT) was posted and left open: never applied to the invoice it credits, and never paid out when the
 * customer was refunded in cash, so the receivable and the bank both stayed wrong in Xero and the realised FX on a foreign refund was never booked.
 *
 * THE TWO SETTLEMENTS, TOLD APART BY WHAT IMS HOLDS (decided under the claim, never at the enqueue):
 *
 *   ALLOCATE        the invoice has no receipt behind it: no `Payment`, no INVOICE_PAYMENT registration (live or posted), no `paidAt`. The credit note
 *                   reduces what the customer still owes, so it is applied to the invoice (Xero Allocations API).
 *   REFUND_PAYMENT  the invoice was paid (any receipt evidence). The credit note is NOT applied to the invoice - that would leave the paid invoice
 *                   over-credited and the receipt unmatched - it is PAID OUT: a Xero refund payment against the credit note, from the bank or clearing
 *                   account the original receipt's payment method maps to, carrying IMS's settlement rate as the payment's CurrencyRate so Xero books the
 *                   realised FX (exactly what a receipt does, lib/connectors/xero/sync-processor.ts xeroPaymentCurrencyRate).
 *
 * THE CASH EVIDENCE. Cash is counted as having left the bank ONLY when IMS holds evidence of it: an operator-recorded `Payment` whose `refundId` names the refund,
 * or a WooCommerce refund the store says went back THROUGH THE GATEWAY (`refunded_payment` true, stored on the refund as `refundedViaGateway`). A WooCommerce refund made
 * "manually" (a store-credit coupon, a payment outside the gateway: `refundedViaGateway` false) moved no money out of the account, so NO bank refund is posted; and one
 * written before that flag was kept (NULL) fails closed the same way. Neither is allocated to the paid invoice either (that would over-credit a paid invoice and leave the
 * receipt unmatched): the credit note is left open in Xero as the customer's credit, and the operator is told (a WARNING, once per refund) to apply it or record the
 * refund payment, after which the sweep raises the settlement.
 *
 * EVERY REFUND PAYMENT IS CAPPED at min(the credit left on the note in Xero, the receipts IMS has recorded for the order held to the invoice's AmountPaid in Xero, less the
 * cash paid out, in flight or possibly landed against its other refunds: `refundPaymentCap`, re-read under an order-scoped lock before the call). A 10 receipt with a 50 refund pays out at most 10. A refund of a PART-PAID invoice that is capped leaves credit on the note and an amount due on the invoice;
 * the row logs both figures in a WARNING and the operator applies the credit in Xero (IMS does not split one credit note across a payment and an allocation).
 *
 * Pure planning lives here (`planCreditNoteSettlement`) beside the one DB reader of its facts (`readCreditNoteSettlementFacts`), so the enqueue, the sweep and
 * the processor ask ONE function and cannot disagree about which settlement a refund owes.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, addMoney, type Decimal } from '@/lib/domain/math/decimal'
import { MAY_HAVE_REACHED_LEDGER_WHERE, PROVEN_LEDGER_FACT_WHERE } from '@/lib/domain/accounting/ledger-standing'
import { businessDateYmd } from '@/lib/business-date'

export const CREDIT_NOTE_ALLOCATION_SETTING_KEY = 'xero_credit_note_allocation_enabled'
export const CREDIT_NOTE_ALLOCATION_CONNECTOR = 'xero'

/**
 * o3d-l9gej: date a RECORDED refund payment on the day the cash went out, and rate it on that day. Behind its own system switch (default off), because it changes
 * the Date and CurrencyRate IMS sends to Xero on the refund payment; off, the payment is dated and rated on the credit note's date, as before.
 */
export const REFUND_CASH_OUT_DATE_SETTING_KEY = 'xero_refund_payment_cash_out_date_enabled'

/** ON only for the exact string `true`, like every system switch. */
export async function isRefundCashOutDateEnabled(
  client: Pick<Prisma.TransactionClient, 'setting'>,
): Promise<boolean> {
  const row = await client.setting.findUnique({ where: { key: REFUND_CASH_OUT_DATE_SETTING_KEY }, select: { value: true } })
  return row?.value === 'true'
}

export type CreditNoteSettlementOperation = 'ALLOCATE' | 'REFUND_PAYMENT'

/** The reader the flag, the enqueue, the sweep and the processor share. ON only for the exact string `true`, like every system switch. */
export async function isCreditNoteAllocationEnabled(
  client: Pick<Prisma.TransactionClient, 'setting'>,
): Promise<boolean> {
  const row = await client.setting.findUnique({ where: { key: CREDIT_NOTE_ALLOCATION_SETTING_KEY }, select: { value: true } })
  return row?.value === 'true'
}

export type CreditNoteSettlementFacts = {
  refund: {
    id: string
    orderId: string
    deleted: boolean
    creditNoteId: string | null
    creditNoteConnector: string | null
    /** A refund the shop raised (and its gateway paid back): there is no Payment row to find. */
    shopRefund: boolean
    createdAt: Date
    /** o3d-k26m.17: issued as store credit (SalesOrderRefund.storeCreditRefund). Its credit note is never settled: the liability true-up nets it off 813. Absent = false. */
    storeCreditRefund?: boolean
    /** o3d-k26m.17: what the storefront refund paid out when its credit note credits more (the EAS fee gap); a gateway refund payment is held to it. Absent / null = no gap. */
    storefrontAmountForeign?: Decimal | null
  }
  order: {
    id: string
    currency: string
    invoiceId: string | null
    invoiceConnector: string | null
    paidAt: Date | null
    /** The booked rate (1 base = X order currency): the rate the credit note itself posted at. */
    fxRateToBase: Decimal
    paymentMethod: string | null
  }
  /** A SYNCED CREDIT_NOTE row names this exact credit note id. */
  creditNotePosted: boolean
  /** A SYNCED SALES_INVOICE row names this exact invoice id. */
  invoicePosted: boolean
  receiptCount: number
  receiptTotal: Decimal
  /** INVOICE_PAYMENT registrations for the order in a live or posted status. */
  invoicePaymentRows: number
  recordedRefundCash: Decimal
  refundPaymentMethod: string | null
  /** The ONE non-blank (trimmed) method every recorded refund payment of this refund carries; null when none, or when they differ. */
  recordedRefundMethod?: string | null
  /** The LATEST recorded refund payment's `paidAt` (the day the last of the refund's cash left the bank). */
  refundPaymentPaidAt: Date | null
  /** That payment's `paidAtExplicitInstant` (null = the operator picked a date, not an instant). Absent = unknown, read as date-only. */
  refundPaymentPaidAtExplicitInstant?: Date | null
  originalReceiptMethod: string | null
  /** WooCommerce `refunded_payment` as stored: true = through the gateway, false = refunded manually, null = unknown. */
  refundedViaGateway: boolean | null
  /** Cash already paid out, in flight or possibly landed against the order's OTHER refunds (recorded refund payments, or settlement rows posted / PROCESSING / attempted, whichever is larger per refund). */
  priorCashOut: Decimal
  /**
   * o3d-0lpnb MED-1/MED-2: the same, WITHOUT the in-flight arm (another refund's row that is PROCESSING and older but has not attempted its call). This is what the
   * order-locked re-checks count: under the order lock a sibling that has not stamped its attempt cannot post before this row, and when it takes the lock it sees
   * this row's stamp. The in-flight arm is kept only for the first sizing decision, where it makes the younger refund WAIT (it is handed back unsent) rather than
   * settle short for good against an older pinned row that may still fail before its call. Absent (a hand-built fact set) = the same as `priorCashOut`.
   */
  priorCashOutSettled?: Decimal
  /** Per OTHER refund (IMS refund id), the cash counted in `priorCashOut` / `priorCashOutSettled`, so a Xero reading can be merged per refund without counting a payment twice. */
  cashOutByRefund?: ReadonlyMap<string, Decimal>
  cashOutSettledByRefund?: ReadonlyMap<string, Decimal>
  /** ANOTHER CREDIT_NOTE_ALLOCATION row for this refund is SYNCED, or carries post evidence. */
  siblingSettled: boolean
}

export type CreditNoteSettlementPlan =
  | { kind: 'ALLOCATE' }
  | { kind: 'REFUND_PAYMENT'; cashEvidence: 'RECORDED' | 'GATEWAY'; recordedAmount: Decimal | null; /** The most that may be paid out: receipts recorded less cash already out. */ cap: Decimal }
  | { kind: 'NOT_NOW'; reason: CreditNoteNotNowReason; message: string }

export type CreditNoteNotNowReason =
  | 'REFUND_DELETED'
  | 'CREDIT_NOTE_NOT_POSTED'
  | 'INVOICE_NOT_POSTED'
  | 'DOCUMENT_NOT_XEROS'
  | 'ALREADY_SETTLED'
  | 'CASH_REFUND_NOT_RECORDED'
  | 'REFUND_NOT_PAID_BY_GATEWAY'
  | 'REFUND_CASH_UNKNOWN'
  | 'NO_RECEIPT_CAPACITY'
  | 'STORE_CREDIT_REFUND'

/** The reasons that need an OPERATOR (the sweep says so once); the others resolve themselves when IMS's reading changes. */
export const OPERATOR_ATTENTION_REASONS: ReadonlySet<CreditNoteNotNowReason> = new Set(['REFUND_NOT_PAID_BY_GATEWAY', 'REFUND_CASH_UNKNOWN', 'NO_RECEIPT_CAPACITY'])

/** Whether the order shows ANY receipt: a Payment, a registration of one, or the paid flag. One definition, used by the plan only. */
export function invoiceHasReceiptEvidence(facts: Pick<CreditNoteSettlementFacts, 'receiptCount' | 'receiptTotal' | 'invoicePaymentRows'> & { order: Pick<CreditNoteSettlementFacts['order'], 'paidAt'> }): boolean {
  return facts.order.paidAt !== null || facts.receiptCount > 0 || facts.receiptTotal.gt(0) || facts.invoicePaymentRows > 0
}

/**
 * THE MOST A REFUND PAYMENT MAY PAY OUT (o3d-0olzx): the receipts IMS recorded, held to what XERO says the invoice has received (AmountPaid), less the cash the
 * order's other refunds paid out or may have. Xero's figure is the cap's second witness: a receipt IMS recorded but Xero never booked (a PENDING, failed or
 * shadowed INVOICE_PAYMENT) makes AmountPaid smaller, and the bank refund is held to what Xero actually holds. `xeroAmountPaid` null = unreadable: the cap
 * is then ZERO (refuse), never the IMS-only figure.
 *
 * AmountPaid is Xero's "sum of payments received for invoice": cash receipts only. Credit applied to the invoice (credit notes, over- and pre-payments) is
 * AmountCredited, which is not read (o3d-0lpnb L1; the Xero Accounting API Invoice schema, and lib/connectors/xero/invoice-delta.ts XeroInvoice). AmountPaid does
 * not fall when a credit note is paid out in Xero, so cash paid out on credit notes IMS did not raise (Xeroom-era, or by hand) is read from Xero separately and
 * merged into `priorCashOut` before this is asked (`withXeroCashOut`, o3d-0lpnb MED-3).
 */
export function refundPaymentCap(facts: Pick<CreditNoteSettlementFacts, 'receiptTotal' | 'priorCashOut'>, xeroAmountPaid: number | null): Decimal {
  if (xeroAmountPaid === null || !Number.isFinite(xeroAmountPaid)) return toDecimal(0)
  const paid = toDecimal(xeroAmountPaid)
  const received = paid.lt(facts.receiptTotal) ? paid : facts.receiptTotal
  return received.minus(facts.priorCashOut)
}

export function planCreditNoteSettlement(facts: CreditNoteSettlementFacts): CreditNoteSettlementPlan {
  const notNow = (reason: CreditNoteNotNowReason, message: string): CreditNoteSettlementPlan => ({ kind: 'NOT_NOW', reason, message })
  if (facts.refund.deleted) return notNow('REFUND_DELETED', 'the refund was deleted in IMS, so its credit note is being voided, not settled')
  if (facts.siblingSettled) return notNow('ALREADY_SETTLED', 'another settlement row for this refund has already posted')
  // o3d-k26m.17 (rule 6): a store-credit refund's credit note stays UNALLOCATED and is never paid out. The credit is owed to the customer, and the liability
  // true-up nets exactly those open credit notes off 813 by order. Allocating it to an invoice that merely LOOKS unpaid (a card receipt reconciled from the
  // bank feed later) closed the invoice against the credit and counted it twice (172934, 173814). Nothing for an operator to do, so not an attention reason.
  if (facts.refund.storeCreditRefund === true) return notNow('STORE_CREDIT_REFUND', 'the refund was issued as store credit, so its credit note stays open in Xero (the liability true-up nets it off 813); it is neither allocated nor paid out')
  if (!facts.refund.creditNoteId || !facts.creditNotePosted) {
    return notNow('CREDIT_NOTE_NOT_POSTED', 'the credit note is not posted to Xero yet')
  }
  if (!facts.order.invoiceId || !facts.invoicePosted) {
    return notNow('INVOICE_NOT_POSTED', 'the invoice is not posted to Xero yet')
  }
  if (facts.refund.creditNoteConnector !== CREDIT_NOTE_ALLOCATION_CONNECTOR || facts.order.invoiceConnector !== CREDIT_NOTE_ALLOCATION_CONNECTOR) {
    return notNow('DOCUMENT_NOT_XEROS', 'the credit note and the invoice are not both recorded as Xero documents, so a Xero allocation or payment may not carry their ids')
  }
  if (!invoiceHasReceiptEvidence(facts)) return { kind: 'ALLOCATE' }
  const cap = facts.receiptTotal.minus(facts.priorCashOut)
  const needsCapacity = (): CreditNoteSettlementPlan | null => (cap.gt(0) ? null : notNow('NO_RECEIPT_CAPACITY', 'IMS has no receipt recorded for this order that is not already refunded, so there is nothing a refund payment could return'))
  if (facts.recordedRefundCash.gt(0)) return needsCapacity() ?? { kind: 'REFUND_PAYMENT', cashEvidence: 'RECORDED', recordedAmount: facts.recordedRefundCash, cap }
  if (facts.refund.shopRefund) {
    // o3d-k26m.17 (rule 1): the EAS fee gap. The credit note credits the fee as well, but the gateway paid back only the storefront amount, so the payment
    // is held to it; the fee's own repayment is applied to the credit note by hand.
    if (facts.refundedViaGateway === true) return needsCapacity() ?? { kind: 'REFUND_PAYMENT', cashEvidence: 'GATEWAY', recordedAmount: facts.refund.storefrontAmountForeign ?? null, cap }
    if (facts.refundedViaGateway === false) return notNow('REFUND_NOT_PAID_BY_GATEWAY', 'WooCommerce records this refund as made manually (a store-credit coupon or a payment outside the gateway), so no money left the bank account and no bank refund is posted; the credit note stays open in Xero as the customer\'s credit')
    return notNow('REFUND_CASH_UNKNOWN', 'this refund was recorded before IMS kept whether WooCommerce paid it back through the gateway, so IMS cannot tell whether cash left the bank and posts no bank refund')
  }
  return notNow('CASH_REFUND_NOT_RECORDED', 'the invoice was paid and no refund payment is recorded for this refund, so nothing says cash left the bank')
}

/**
 * THE DAY A RECORDED REFUND'S CASH LEFT THE BANK (o3d-l9gej). Only for RECORDED cash evidence: the operator's refund `Payment` carries the day it was paid
 * (`paidAt`), and a refund paid days after the credit note must be booked on that bank date and at that day's rate, not the credit note's. With several
 * refund payments the LATEST is the day the refund was completed (the one Xero payment carries their sum).
 *
 * Null (the credit note's date stands, as before) for a GATEWAY refund (no Payment row: the storefront refund is the credit note's own day), for no recorded
 * payment date, for a payment dated BEFORE the credit note (Xero's payment is never dated before the document it settles), and (#1130 review MED-3) for a
 * payment dated AFTER today (`now`, business date): cash that has not gone out yet is not booked as gone out, and no rate exists for a future day.
 *
 * TIES. The facts carry the refund payments in `paidAt` order, then `id` (the reader's ORDER BY), so of two payments with the same `paidAt` the one with the
 * greater id is "the latest"; both are on the same day, so the date is the same either way, and only the as-of instant of the rate can differ.
 *
 * `explicitInstant` is the stored `paidAtExplicitInstant`, for the rate's as-of (lib/accounting-fx.ts settlementAsOfFromStored). Pure.
 */
export function refundCashOutDate(
  facts: Pick<CreditNoteSettlementFacts, 'refundPaymentPaidAt' | 'refundPaymentPaidAtExplicitInstant'>,
  plan: CreditNoteSettlementPlan | null,
  creditNoteDate: string,
  now: Date = new Date(),
): { date: string; paidAt: Date; explicitInstant: Date | null } | null {
  if (!plan || plan.kind !== 'REFUND_PAYMENT' || plan.cashEvidence !== 'RECORDED') return null
  const paidAt = facts.refundPaymentPaidAt
  if (!(paidAt instanceof Date) || !Number.isFinite(paidAt.getTime())) return null
  const date = businessDateYmd(paidAt)
  if (/^\d{4}-\d{2}-\d{2}$/.test(creditNoteDate) && date < creditNoteDate) return null
  if (date > businessDateYmd(now)) return null
  return { date, paidAt, explicitInstant: facts.refundPaymentPaidAtExplicitInstant ?? null }
}

/**
 * The payment method the refund goes out under, and so the bank or clearing account it is paid from.
 * The recorded refund method leads ONLY when all of these hold: the cash evidence is RECORDED (an operator-recorded refund payment); every recorded refund payment
 * of the refund carries the same non-blank (trimmed) method (`recordedRefundMethod`, null otherwise); and the caller found that method to resolve to a usable mapped
 * bank account for the order's currency (`recordedMethodMapped`). The dialog's method labels ("Card", "Stripe") are not the payment account map's keys, so an
 * unmapped label must not win: the money may well have left by the original route. In every other case the order is exactly what it always was: the original
 * receipt's method, then the (first) recorded refund payment's, then the order's own. A recorded refund with no method recorded still posts from the original
 * receipt's account (a known gap: record the method on the refund payment).
 * Pinning: a row pinned with its decision (`rateDecided`) is replayed from its saved account and never reaches this function; an ATTEMPTED row pinned before
 * `rateDecided` existed is decided again here.
 */
export function refundPaymentMethodOf(
  facts: Pick<CreditNoteSettlementFacts, 'refundPaymentMethod' | 'originalReceiptMethod'> & { recordedRefundMethod?: string | null; order: Pick<CreditNoteSettlementFacts['order'], 'paymentMethod'> },
  cashEvidence?: 'RECORDED' | 'GATEWAY' | null,
  recordedMethodMapped?: boolean,
): string | null {
  if (cashEvidence === 'RECORDED' && recordedMethodMapped === true && typeof facts.recordedRefundMethod === 'string' && facts.recordedRefundMethod.trim() !== '') {
    return facts.recordedRefundMethod.trim()
  }
  const candidates = [facts.originalReceiptMethod, facts.refundPaymentMethod, facts.order.paymentMethod]
  for (const method of candidates) {
    if (typeof method === 'string' && method.trim() !== '') return method.trim()
  }
  return null
}

/**
 * A PROCESSING settlement row of ANOTHER refund counts toward the order's cash-out when it is the OLDER of the two (createdAt, then id). Once a row's call has begun it
 * carries `remoteAttemptedAt` and counts on that alone; this is the arm for a row that is claimed and pinned but not yet at its call. Counting every such row would let two
 * refunds that are PROCESSING together each see the other's pinned amount and both refuse, over and over; ordering them makes exactly one (the older) proceed while the
 * younger is held to what is left. With no row of its own (the sweep's plan) every PROCESSING row counts: the plan only ever gets more cautious.
 */
function inFlightBefore(self: { id: string; createdAt: Date } | null): Prisma.AccountingSyncLogWhereInput {
  if (!self) return { status: 'PROCESSING' }
  return { status: 'PROCESSING', OR: [{ createdAt: { lt: self.createdAt } }, { createdAt: self.createdAt, id: { lt: self.id } }] }
}

/** The reader client: a transaction (the processor, under the order lock) or the plain client (the sweep). */
export type CreditNoteSettlementReader = Pick<
  Prisma.TransactionClient,
  'salesOrderRefund' | 'salesOrder' | 'payment' | 'accountingSyncLog'
>

/**
 * Every fact the plan reads, in one pass. THE PROCESSOR CALLS THIS INSIDE THE CLAIM'S TRANSACTION, UNDER THE ORDER LOCK (`lockSalesOrder`), so the receipt
 * evidence and the eligibility are one reading rather than a check followed, later, by an act on a different reading.
 *
 * `entryId` is the row being decided: it is excluded from the sibling test (a row is not its own sibling).
 */
export async function readCreditNoteSettlementFacts(
  client: CreditNoteSettlementReader,
  refundId: string,
  entryId: string | null,
): Promise<CreditNoteSettlementFacts | null> {
  const refund = await client.salesOrderRefund.findUnique({
    where: { id: refundId },
    select: {
      id: true, orderId: true, deletedAt: true, accountingCreditNoteId: true, accountingCreditNoteConnector: true,
      externalRefundId: true, refundedViaGateway: true, createdAt: true, storeCreditRefund: true, storefrontAmountForeign: true,
    },
  })
  if (!refund) return null
  const order = await client.salesOrder.findUnique({
    where: { id: refund.orderId },
    select: {
      id: true, currency: true, accountingInvoiceId: true, accountingInvoiceConnector: true, paidAt: true,
      fxRateToBase: true, paymentMethod: true,
    },
  })
  if (!order) return null

  const self = entryId ? await client.accountingSyncLog.findUnique({ where: { id: entryId }, select: { id: true, createdAt: true } }) : null
  // #1127 follow-up LOW-3: the in-flight rows are read BEFORE the proven-or-attempted ones, never after (and never in the same Promise.all, whose statements run in no order).
  // A sibling that is PROCESSING at the first read and SYNCED at the second is then in one set or the other (they are merged by id below); read the other way
  // round it fell between them (no longer in flight, not yet proven) and the first sizing missed its cash.
  const inFlightSettlements = await client.accountingSyncLog.findMany({
    where: {
      connector: CREDIT_NOTE_ALLOCATION_CONNECTOR, type: 'CREDIT_NOTE_ALLOCATION', referenceType: 'SalesOrderRefund', referenceId: { not: refund.id },
      payload: { path: ['orderId'], equals: order.id },
      AND: [MAY_HAVE_REACHED_LEDGER_WHERE, inFlightBefore(self)],
    },
    select: { id: true, referenceId: true, payload: true },
  })
  const [payments, invoicePaymentRows, creditNoteRows, invoiceRows, siblings, postedSettlements] = await Promise.all([
    client.payment.findMany({
      where: { orderId: order.id },
      select: { refundId: true, amount: true, currency: true, method: true, paidAt: true, paidAtExplicitInstant: true },
      orderBy: [{ paidAt: 'asc' }, { id: 'asc' }],
    }),
    client.accountingSyncLog.count({
      where: {
        connector: CREDIT_NOTE_ALLOCATION_CONNECTOR, type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', referenceId: order.id,
        // Any registration that is live work or may have reached the ledger: a receipt IMS has told the ledger about (or may have) is a receipt.
        AND: [MAY_HAVE_REACHED_LEDGER_WHERE],
      },
    }),
    refund.accountingCreditNoteId
      ? client.accountingSyncLog.count({
          where: {
            connector: CREDIT_NOTE_ALLOCATION_CONNECTOR, type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: refund.id,
            externalTransactionId: refund.accountingCreditNoteId,
            // POSTED means the CONNECTOR answered with this id (a ledger fact), never an operator's typed one.
            AND: [PROVEN_LEDGER_FACT_WHERE],
          },
        })
      : Promise.resolve(0),
    order.accountingInvoiceId
      ? client.accountingSyncLog.count({
          where: {
            connector: CREDIT_NOTE_ALLOCATION_CONNECTOR, type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: order.id,
            externalTransactionId: order.accountingInvoiceId,
            AND: [PROVEN_LEDGER_FACT_WHERE],
          },
        })
      : Promise.resolve(0),
    client.accountingSyncLog.findMany({
      where: {
        connector: CREDIT_NOTE_ALLOCATION_CONNECTOR, type: 'CREDIT_NOTE_ALLOCATION', referenceType: 'SalesOrderRefund', referenceId: refund.id,
        ...(entryId ? { id: { not: entryId } } : {}),
        // Another settlement of this refund that may be in the ledger: posted, or attempted (a lost response may have landed). A twin merely QUEUED is not one,
        // or two queued rows would each retire the other.
        AND: [MAY_HAVE_REACHED_LEDGER_WHERE, { OR: [{ remoteAttemptedAt: { not: null } }, PROVEN_LEDGER_FACT_WHERE] }],
      },
      select: { id: true },
      take: 1,
    }),
    // The refund payments this order's OTHER refunds posted OR MAY HAVE POSTED (their pinned amounts), for the cap (o3d-qrm47). Cash that is out, cash that is
    // in flight (PROCESSING: the call may be leaving right now) and cash that may have landed (an attempted row, whatever its status now: a lost response) all
    // count. A row that never attempted a call and is merely queued or failed pre-call holds no cash and does not.
    // o3d-0lpnb: read in two parts, the proven-or-attempted rows and the in-flight-only ones, so the order-locked re-checks can count the first part alone.
    client.accountingSyncLog.findMany({
      where: {
        connector: CREDIT_NOTE_ALLOCATION_CONNECTOR, type: 'CREDIT_NOTE_ALLOCATION', referenceType: 'SalesOrderRefund', referenceId: { not: refund.id },
        payload: { path: ['orderId'], equals: order.id },
        AND: [MAY_HAVE_REACHED_LEDGER_WHERE, { OR: [PROVEN_LEDGER_FACT_WHERE, { remoteAttemptedAt: { not: null } }] }],
      },
      select: { id: true, referenceId: true, payload: true },
    }),
  ])


  const receipts = payments.filter((p) => p.refundId === null && p.currency === order.currency)
  const refundPayments = payments.filter((p) => p.refundId === refund.id && p.currency === order.currency)
  const abs = (value: Decimal) => (value.lt(0) ? value.neg() : value)
  // Per OTHER refund: the larger of what an operator recorded and what a settlement row posted, so one payment is never counted twice.
  const recordedByRefund = new Map<string, Decimal>()
  for (const p of payments) {
    if (p.refundId === null || p.refundId === refund.id || p.currency !== order.currency) continue
    recordedByRefund.set(p.refundId, addMoney(recordedByRefund.get(p.refundId) ?? toDecimal(0), abs(toDecimal(p.amount))))
  }
  const cashOutOf = (rows: ReadonlyArray<{ referenceId: string; payload: unknown }>) => {
    const out = new Map<string, Decimal>(recordedByRefund)
    for (const row of rows) {
      const body = row.payload as { operation?: unknown; amount?: unknown } | null
      if (!body || body.operation !== 'REFUND_PAYMENT' || (typeof body.amount !== 'number' && typeof body.amount !== 'string')) continue
      const posted = toDecimal(body.amount)
      const recorded = out.get(row.referenceId) ?? toDecimal(0)
      out.set(row.referenceId, posted.gt(recorded) ? posted : recorded)
    }
    return out
  }
  const settledIds = new Set(postedSettlements.map((row) => row.id))
  const cashOutSettledByRefund = cashOutOf(postedSettlements)
  const cashOutByRefund = cashOutOf([...postedSettlements, ...inFlightSettlements.filter((row) => !settledIds.has(row.id))])
  const sumOf = (map: ReadonlyMap<string, Decimal>) => [...map.values()].reduce<Decimal>((sum, v) => addMoney(sum, v), toDecimal(0))
  const priorCashOut = sumOf(cashOutByRefund)
  return {
    refund: {
      id: refund.id,
      orderId: refund.orderId,
      deleted: refund.deletedAt !== null,
      creditNoteId: refund.accountingCreditNoteId,
      creditNoteConnector: refund.accountingCreditNoteConnector,
      shopRefund: refund.externalRefundId !== null,
      createdAt: refund.createdAt,
      storeCreditRefund: refund.storeCreditRefund === true,
      storefrontAmountForeign: refund.storefrontAmountForeign == null ? null : toDecimal(refund.storefrontAmountForeign),
    },
    order: {
      id: order.id,
      currency: order.currency,
      invoiceId: order.accountingInvoiceId,
      invoiceConnector: order.accountingInvoiceConnector,
      paidAt: order.paidAt,
      fxRateToBase: toDecimal(order.fxRateToBase),
      paymentMethod: order.paymentMethod,
    },
    creditNotePosted: creditNoteRows > 0,
    invoicePosted: invoiceRows > 0,
    // A receipt in another currency is still a receipt for the PAID question; only the money total is kept to the order's currency.
    receiptCount: payments.filter((p) => p.refundId === null).length,
    receiptTotal: receipts.reduce<Decimal>((sum, p) => addMoney(sum, toDecimal(p.amount)), toDecimal(0)),
    invoicePaymentRows,
    recordedRefundCash: refundPayments.reduce<Decimal>((sum, p) => addMoney(sum, abs(toDecimal(p.amount))), toDecimal(0)),
    refundPaymentMethod: refundPayments.find((p) => p.method)?.method ?? null,
    recordedRefundMethod: (() => {
      const methods = new Set(refundPayments.map((p) => (typeof p.method === 'string' ? p.method.trim() : '')))
      return methods.size === 1 && [...methods][0] !== '' ? [...methods][0]! : null
    })(),
    refundPaymentPaidAt: refundPayments.length > 0 ? refundPayments[refundPayments.length - 1]!.paidAt : null,
    refundPaymentPaidAtExplicitInstant: refundPayments.length > 0 ? refundPayments[refundPayments.length - 1]!.paidAtExplicitInstant : null,
    originalReceiptMethod: payments.find((p) => p.refundId === null && p.method)?.method ?? null,
    refundedViaGateway: refund.refundedViaGateway,
    priorCashOut,
    priorCashOutSettled: sumOf(cashOutSettledByRefund),
    cashOutByRefund,
    cashOutSettledByRefund,
    siblingSettled: siblings.length > 0,
  }
}

/** The facts with the cash counted for the order-locked re-checks: the in-flight arm left out (o3d-0lpnb MED-1). */
export function settledCashOutFacts(facts: CreditNoteSettlementFacts): CreditNoteSettlementFacts {
  return {
    ...facts,
    priorCashOut: facts.priorCashOutSettled ?? facts.priorCashOut,
    ...(facts.cashOutSettledByRefund ? { cashOutByRefund: facts.cashOutSettledByRefund } : {}),
  }
}

/**
 * WHAT XERO SAYS WAS PAID OUT ON THE ORDER'S OTHER CREDIT NOTES (o3d-0lpnb MED-3): Payments on a credit note, never its allocations. Per IMS refund (its credit note
 * IMS knows by id) and, for a credit note IMS never raised (Xeroom-era, or by hand), unattributed. Built by `decideXeroCreditNoteWitness`.
 */
export type XeroCreditNoteWitness = {
  paidOutByRefund: ReadonlyMap<string, Decimal>
  unattributedPaidOut: Decimal
  /**
   * Cash on credit notes IMS did not raise that the witness tied to a sibling refund (named, or by an unambiguous total). It merges with IMS's own record of that refund
   * only when the two figures are EQUAL (one payment, seen twice); any other figure is a different payment, so the two ADD.
   */
  attributedByRefund?: ReadonlyMap<string, Decimal>
  /**
   * Cash on credit notes IMS did not raise that NAME a sibling's storefront refund id (the tie is stated, not inferred). Against IMS's own record `a` of that refund's cash
   * and Xero's `c`: figures within a cent are one payment (the larger counts); any other pair ADDS, because it may be two payments (IMS recorded a gateway refund, a hand
   * credit note names the refund for a separate bank refund). Settling short, for an operator to look at, is the safe side. Unequal figures from a by-total tie ADD too.
   */
  namedByRefund?: ReadonlyMap<string, Decimal>
  /** Credit notes that paid cash out and were tied to no refund (partial, one-cent-off, ambiguous, another currency): counted in full, listed so an operator sees them. */
  unattributedCreditNotes?: ReadonlyArray<{ creditNoteId: string; creditNoteNumber: string | null; paidOut: Decimal }>
}

/**
 * MERGE XERO'S CASH-OUT INTO THE FACTS: per other refund the LARGER of IMS's figure and Xero's payments on that refund's credit note (the same payment is never
 * counted twice), plus every payment on a credit note IMS did not raise. Both the full and the settled figure are merged. The merge only ever raises the cash out,
 * so the cap only ever falls. Pure.
 */
export function withXeroCashOut(facts: CreditNoteSettlementFacts, witness: XeroCreditNoteWitness): CreditNoteSettlementFacts {
  const merge = (ims: ReadonlyMap<string, Decimal> | undefined, fallback: Decimal) => {
    const attributed = witness.attributedByRefund ?? new Map<string, Decimal>()
    const named = witness.namedByRefund ?? new Map<string, Decimal>()
    if (!ims) {
      // A hand-built fact set with no per-refund figures: Xero's per-refund cash is added only where it exceeds what IMS counts in total. Attributed cash is added in full.
      const xero = [...witness.paidOutByRefund.values()].reduce<Decimal>((sum, v) => addMoney(sum, v), toDecimal(0))
      const attributedTotal = [...attributed.values(), ...named.values()].reduce<Decimal>((sum, v) => addMoney(sum, v), toDecimal(0))
      return addMoney(addMoney(xero.gt(fallback) ? xero : fallback, attributedTotal), witness.unattributedPaidOut)
    }
    const ids = new Set([...ims.keys(), ...witness.paidOutByRefund.keys(), ...attributed.keys(), ...named.keys()])
    let total = toDecimal(0)
    for (const id of ids) {
      const a = ims.get(id) ?? toDecimal(0)
      const b = witness.paidOutByRefund.get(id) ?? toDecimal(0)
      total = addMoney(total, a.gt(b) ? a : b)
      // Cash on a credit note IMS did not raise: the same payment as IMS's record only when the figures are equal; otherwise it is another payment and adds.
      const c = attributed.get(id)
      if (c !== undefined && !(c.eq(a) && !a.isZero())) total = addMoney(total, c)
      // A credit note that NAMES the refund: max(IMS's figure, Xero's). `a` is already in the total, so only an excess over it is added.
      // One payment seen twice only when the figures RECONCILE (within a cent); any other difference may be a genuine second payment (a gateway refund IMS recorded plus a bank refund on the hand credit note), so it ADDS and the refund settles short.
      const n = named.get(id)
      if (n !== undefined) total = addMoney(total, n.minus(a).abs().lte(0.01) ? (n.gt(a) ? n.minus(a) : toDecimal(0)) : n)
    }
    return addMoney(total, witness.unattributedPaidOut)
  }
  return {
    ...facts,
    priorCashOut: merge(facts.cashOutByRefund, facts.priorCashOut),
    priorCashOutSettled: merge(facts.cashOutSettledByRefund, facts.priorCashOutSettled ?? facts.priorCashOut),
  }
}

/** One credit note as Xero holds it, as the witness reads it (lib/connectors/xero/order-credit-notes.ts OrderCreditNoteRead). */
export type WitnessCreditNote = {
  creditNoteId: string
  creditNoteNumber: string | null
  reference: string | null
  status: string
  total: number | null
  date?: string | null
  /** The credit note's currency (upper case); null/absent when Xero stated none. */
  currency?: string | null
  byOrder: readonly string[]
  byRefund: readonly string[]
  paidOutCents: number
}

export type XeroCreditNoteWitnessDecision =
  | { kind: 'ok'; witness: XeroCreditNoteWitness }
  /** Xero already holds a credit note IMS did not raise that credits THIS refund: nothing is settled; a person decides which one stands. */
  | { kind: 'duplicate'; creditNotes: WitnessCreditNote[] }

/**
 * READ THE ORDER'S CREDIT NOTES IN XERO AGAINST WHAT IMS HOLDS (o3d-0lpnb MED-3, o3d-pnc8p note 1). Pure.
 *
 *   `settlingCreditNoteId` the credit note being settled: never counted, never a duplicate of itself.
 *   `imsCreditNotes`       every credit note id IMS recorded for the order's refunds, to its IMS refund id: their payments are attributed to that refund.
 *   `isDuplicate`          the duplicate test (lib/connectors/xero/order-credit-notes.ts duplicateVerdict), asked of every other live credit note.
 *
 * Every other live credit note's PAYMENTS are counted as unattributed cash out (allocations never: credit moved to a replacement order's invoice is correct).
 * Voided and deleted credit notes are ignored.
 */
export function decideXeroCreditNoteWitness(input: {
  creditNotes: readonly WitnessCreditNote[]
  settlingCreditNoteId: string | null
  imsCreditNotes: ReadonlyMap<string, string>
  isDuplicate: (cn: WitnessCreditNote) => boolean
  /**
   * The order's refunds (the one being settled included: it is skipped), for attributing a credit note IMS did not raise to the sibling refund it credits. Without
   * this every such credit note's cash is unattributed and is ADDED to the cap on top of whatever IMS recorded for the same refund.
   */
  siblings?: readonly WitnessSiblingRefund[]
  /** The refund being settled (never a sibling). */
  selfRefundId?: string
  /** The order's currency: a credit note in another currency is never paired to a sibling by total (the figures are not comparable). */
  orderCurrency?: string
}): XeroCreditNoteWitnessDecision {
  const known = new Map([...input.imsCreditNotes].map(([cn, refundId]) => [cn.trim().toLowerCase(), refundId]))
  const settling = input.settlingCreditNoteId?.trim().toLowerCase() ?? null
  const paidOutByRefund = new Map<string, Decimal>()
  const attributedByRefund = new Map<string, Decimal>()
  const namedByRefund = new Map<string, Decimal>()
  const unattributedCreditNotes: Array<{ creditNoteId: string; creditNoteNumber: string | null; paidOut: Decimal }> = []
  let unattributed = toDecimal(0)
  const duplicates: WitnessCreditNote[] = []
  const siblings = (input.siblings ?? []).filter((s) => s.refundId !== input.selfRefundId && s.deleted !== true)
  const selfGross = (input.siblings ?? []).find((s) => s.refundId === input.selfRefundId)?.grossCents ?? null
  // A fixed order (date, then id), so the pairing never depends on how Xero happened to list them.
  const ordered = [...input.creditNotes].sort((x, y) => (x.date ?? '').localeCompare(y.date ?? '') || x.creditNoteId.localeCompare(y.creditNoteId))
  const unknown: WitnessCreditNote[] = []
  for (const cn of ordered) {
    if (cn.status === 'VOIDED' || cn.status === 'DELETED') continue
    const id = cn.creditNoteId.trim().toLowerCase()
    if (id === settling) continue
    const paid = toDecimal(cn.paidOutCents).div(100)
    const imsRefund = known.get(id)
    if (imsRefund !== undefined) {
      paidOutByRefund.set(imsRefund, addMoney(paidOutByRefund.get(imsRefund) ?? toDecimal(0), paid))
      continue
    }
    if (input.isDuplicate(cn)) { duplicates.push(cn); continue }
    unknown.push(cn)
  }
  if (duplicates.length > 0) return { kind: 'duplicate', creditNotes: duplicates }
  const claimed = new Set<string>()
  const namedIds = new Set<string>()
  const attribution = attributeCreditNotesToSiblings(unknown, siblings, selfGross, claimed, namedIds, input.orderCurrency ?? null)
  for (const cn of unknown) {
    const paid = toDecimal(cn.paidOutCents).div(100)
    const sibling = attribution.get(cn.creditNoteId)
    if (sibling !== undefined) {
      const bucket = namedIds.has(cn.creditNoteId) ? namedByRefund : attributedByRefund
      bucket.set(sibling, addMoney(bucket.get(sibling) ?? toDecimal(0), paid))
    } else {
      unattributed = addMoney(unattributed, paid)
      if (cn.paidOutCents > 0) unattributedCreditNotes.push({ creditNoteId: cn.creditNoteId, creditNoteNumber: cn.creditNoteNumber, paidOut: paid })
    }
  }
  return { kind: 'ok', witness: { paidOutByRefund, unattributedPaidOut: unattributed, attributedByRefund, namedByRefund, unattributedCreditNotes } }
}

/** A refund of the order, as the witness attributes Xero credit notes to it. */
export type WitnessSiblingRefund = {
  refundId: string
  externalRefundId: string | null
  grossCents: number | null
  /** The refund's own date (YYYY-MM-DD). */
  refundedOn: string | null
  deleted?: boolean
  /** IMS recorded a credit note for it: that credit note's cash is attributed by id already, so an order-only credit note is never matched to it by total. */
  hasImsCreditNote?: boolean
}

/**
 * WHICH SIBLING REFUND DOES EACH CREDIT NOTE IMS DID NOT RAISE CREDIT? Pure. Attribution can only ever SHRINK what is counted (an attributed payment that equals IMS's
 * record of the refund is one payment, not two), so it is made only where it cannot be wrong; everything else stays unattributed and is counted in full.
 *   1. NAMED, first and for every credit note: one that names a sibling's storefront refund id credits that sibling (and claims it).
 *   2. BY TOTAL, only when unambiguous both ways: exactly ONE unclaimed credit note IMS did not raise has that total on the order, exactly ONE eligible sibling (live, no IMS
 *      credit note, not claimed, same gross, not dated after the credit note) has that gross, and the total is NOT also the gross of the refund being settled.
 *    A credit note that is partial, one cent off, in another currency or ambiguous stays unattributed: counted in full and listed on the witness (`unattributedCreditNotes`).
 * Credit notes are taken in a fixed order (date, id) so the result never depends on the order Xero returned them in. Returns credit note id -> refund id.
 */
export function attributeCreditNotesToSiblings(
  creditNotes: readonly Pick<WitnessCreditNote, 'creditNoteId' | 'total' | 'date' | 'byRefund' | 'currency'>[],
  siblings: readonly WitnessSiblingRefund[],
  selfGrossCents: number | null,
  claimed: Set<string> = new Set(),
  /** Filled with the ids of the credit notes tied to a sibling by NAME (the others were paired by total). */
  namedOut: Set<string> = new Set(),
  /** The order's currency: a credit note stated in another currency is never paired by total. */
  orderCurrency: string | null = null,
): Map<string, string> {
  const out = new Map<string, string>()
  for (const cn of creditNotes) {
    const named = siblings.find((s) => s.externalRefundId !== null && cn.byRefund.includes(s.externalRefundId))
    // A sibling with its OWN IMS credit note already shows IMS's payment on that credit note: a hand credit note naming it paid a SECOND time, so it stays unattributed (counted in full).
    if (named && named.hasImsCreditNote !== true) { out.set(cn.creditNoteId, named.refundId); claimed.add(named.refundId); namedOut.add(cn.creditNoteId) }
  }
  // A credit note that names ANY refund is that refund's (or counted in full): it never falls through to a pairing by total with another sibling.
  const rest = creditNotes.filter((cn) => !out.has(cn.creditNoteId) && cn.total !== null && cn.byRefund.length === 0)
  for (const cn of rest) {
    // L5: the sibling's gross is in the order's currency; a credit note in another one has an unrelated figure.
    if (orderCurrency !== null && cn.currency != null && cn.currency.toUpperCase() !== orderCurrency.toUpperCase()) continue
    const cents = Math.round(cn.total! * 100)
    if (selfGrossCents !== null && cents === selfGrossCents) continue
    if (rest.filter((other) => Math.round(other.total! * 100) === cents).length !== 1) continue
    const eligible = siblings.filter((s) => !claimed.has(s.refundId) && s.hasImsCreditNote !== true && s.grossCents !== null && s.grossCents === cents && (cn.date == null || s.refundedOn === null || s.refundedOn <= cn.date))
    // another live sibling of the same gross, claimed or not, makes the pairing a guess
    const sameGross = siblings.filter((s) => s.deleted !== true && s.grossCents === cents).length
    if (eligible.length !== 1 || sameGross !== 1) continue
    out.set(cn.creditNoteId, eligible[0]!.refundId)
    claimed.add(eligible[0]!.refundId)
  }
  return out
}
