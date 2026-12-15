/**
 * Poll Xero for paid invoices (sales) and bills (purchases).
 * - Sales forward pass (unpaid→paid): manual orders only. WC orders take payment
 *   status from their channel and arrive with paidAt already set, so there is
 *   nothing for the forward pass to detect (see the shoppingLinks:{none:{}} filter).
 * - Sales reversal pass (paid→reversed): ALL sales orders incl. WC-linked (6oyu.6).
 *   A reversed payment / chargeback must clear paidAt + unwind revenue regardless of
 *   channel; the WC refund webhook stays authoritative via a per-order dedup guard.
 * - Purchases: all POs — detects when a bill is paid via Xero bank feed
 *
 * All four passes read ONE delta GET (o3d-5gm). Two things forced that rewrite:
 *
 *  1. The delta was never real. Every pass sent `ModifiedAfter=<cursor>` as a query param, which
 *     the Accounting API does not have — its modified-since filter is the If-Modified-Since HEADER.
 *     Xero ignores unknown query params rather than rejecting them, so the cursor was computed,
 *     threaded and thrown away, and every pass asked for the whole collection.
 *  2. Which then hit the page cap. With no `page` param Xero stops at 100 rows, so "every ACCREC
 *     invoice ever marked PAID" arrived as an arbitrary 100-row slice of history. On a tenant with
 *     more than 100 paid invoices the forward pass could simply fail to see a payment.
 *
 * So this is a correctness fix that happens to be ~6x cheaper: 6 calls/run (~576/day against a
 * 1,000/day cap) became 1 (~96/day).
 *
 * That one GET reads a window that can be too big to page through. It is no longer refused outright:
 * an oversized window is DRAINED in bounded chunks with the cursor checkpointed per chunk (o3d-zdh),
 * so a bulk edit in Xero costs a few extra polls instead of stalling payment detection until someone
 * notices. See drainInvoicesModifiedSince for the boundary rules that keep chunking lossless.
 */

import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { xeroHttpAttemptCount } from '@/lib/connectors/xero/api'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { recordPaidStateChange } from '@/lib/domain/sales/paid-history'
import { db } from '@/lib/db'
import { getSettingValue } from '@/lib/settings-store'
import { PARTIAL_REMOVAL_CREDIT_NOTE_ENABLED_AT_KEY, PARTIAL_REMOVAL_CREDIT_NOTE_SETTING_KEY, REMOVAL_LEDGER_ACTION_BACKLOG, REMOVAL_LEDGER_ACTION_MANUAL, REMOVAL_LEDGER_ACTION_SUPERSEDED, REMOVAL_CREDIT_NOTE_MAX_TRANSIENT_ATTEMPTS } from '@/lib/domain/accounting/partial-payment-removal-credit-note'
import { liveRemovalCreditNotes, markHandCreditsReported, orderHasRemovalPendingChargeback, REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK, shortfallFreeForNewRemovalCredit, strandedRemovalCreditNoteExcess, strandedRemovalOrderIds, withdrawRemovalCreditNotesForRestoration, type RestorationWithdrawals } from '@/lib/domain/accounting/removal-credit-note-lifecycle'
import { xeroProducerSeamVerdict } from '@/lib/domain/accounting/xero-producer-seam'
import { compareDecimal, ledgerAmountEpsilon, toDecimal as toDecimalSafe, type DecimalInput } from '@/lib/domain/math/decimal'
import { xeroGet } from './api'
import { logActivity, logActivityPersisted } from '@/lib/activity-log'
import { notify, notifyPersisted } from '@/lib/notifications'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'
import {
  detectPaymentReversals,
  readDatabaseLedgerFence,
  readPaidProvenanceVerdicts,
  retireBillPaymentRegistrationsReversedInLedger,
  type LedgerClassifierProof,
} from '@/lib/domain/accounting/payment-reversal'
import { markInvoiceBasisDeferralUnwindOwed } from '@/lib/domain/accounting/invoice-basis-deferral'
import { handleDetectedReversal, type ClearContext, type DetectedReversalOrder } from '@/lib/domain/accounting/reversal-handling'
import {
  matchRemovedRegisteredPayments,
  measurePartialPaymentRemoval,
  type PartialRemovalMeasurement,
  type RegisteredReceipt,
} from '@/lib/domain/accounting/partial-payment-removal'
import { appendShortfallCleared, handCreditWarning, REMOVAL_HELD_FOR_CHARGEBACK_ACTION, WITHDRAWN_AHEAD_OF_CHARGEBACK_PHRASE, recordPaymentRemoval, removalForRefundSplit, reopenRemovalsPendingChargeback, sumWcRefundsGrossSince, wcSplitText, withdrawRemovalCreditNotesBeforeChargeback } from '@/lib/domain/accounting/payment-removal-reconciliation'
import { loadInvoicePaymentSyncRows } from '@/lib/domain/accounting/invoice-payment-enqueue'
import { ledgerStanding, LEDGER_STANDING_SELECT } from '@/lib/domain/accounting/ledger-standing'
import {
  closeWithheldMarker,
  deferWithheldMarker,
  dueWithheldMarkers,
  openWithheldDocuments,
  withheldEntityKey,
  WITHHELD_RECHECK_BATCH,
} from '@/lib/domain/accounting/withheld-reversal-markers'
import { xeroDocumentRevisionAt } from './document-revision'
import { parseXeroDateOrNull } from './xero-date'
import { withPaymentWriteLockOrSkip, isLockSkipped } from './payment-write-lock'

import {
  advanceCheckpoint,
  CURSOR_OVERLAP_MS,
  drainInvoicesModifiedSince,
  idsWhere,
  listedLedgerPaymentIds,
  parseLedgerAmount,
  xeroInvoiceCurrency,
  partitionPaymentReversals,
  zeroPaidIsProvenReversal,
  type LedgerReadFence,
  type PaymentReversalReading,
  type RegisteredPaymentVerdict,
  type XeroInvoice,
  type XeroInvoicesResponse,
} from './invoice-delta'
import type { ActivityEntityType } from '@/app/generated/prisma/client'

/** A Xero reversal can only ever speak about rows Xero itself issued. */
const XERO_CONNECTOR = 'xero'

// o3d-psrx r3: `readDatabaseLedgerFence` moved to lib/domain/accounting/payment-reversal.ts beside the
// classifier it fences, so every poller mints the SAME database-clock fence rather than a
// `new Date()` that only looks like one. Its reasoning travelled with it.

/**
 * The closing effect of a detected payment reversal: clears paidAt (and its provenance) and reports the shortfall that clears, in ONE transaction. Exported so the wiring of the coverage
 * (voided invoice, WooCommerce refund amount, refused chargeback) is exercised through the real handler rather than by calling `appendShortfallCleared` with a literal.
 */
export async function clearPaidAtForDetectedReversal(
  orderId: string,
  clearCtx: ClearContext,
  windowStart: Date,
): Promise<void> {
    // o3d-psrx r2: the provenance goes with the flag. Leaving it set on an order that is no
    // longer paid would withhold the NEXT reversal on a marker describing a flag that has
    // already been cleared once.
    // A removal credit note still standing for the cleared shortfall is withdrawn inside this transaction, and the outcome is reported ONCE there (activity and admin alerts,
    // appendShortfallCleared), so nothing is written again afterwards.
    await db.$transaction(async (tx) => {
      // What else covers a reversal that ended with no chargeback credit note of its own: a VOIDED invoice, a WooCommerce refund in the window (only as far as its amount reaches the removal), a chargeback refused for a person (credited by hand).
      // Then the removal needs no credit of its own and the report says NOT to credit it by hand; a partial WooCommerce refund leaves the remainder to a hand credit. Without any of these (the ledger still holds another payment) a hand credit may be owed.
      const coverage = clearCtx.invoiceVoided ? 'voided' as const : clearCtx.wcHandled ? 'wc-refund' as const : clearCtx.chargebackManualReason ? 'chargeback-refused' as const : undefined
      // A WooCommerce refund covers the removal only as far as its refunded gross reaches it: the amount is read here, in the same transaction, and a smaller refund leaves the remainder to a hand credit.
      // Read UNDER the order lock (the one refund writers and deleters take): a refund soft-deleted before the lock is granted must not still count.
      await lockSalesOrder(tx, orderId)
      const wcRefunded = coverage === 'wc-refund' ? await sumWcRefundsGrossSince(tx, orderId, windowStart) : undefined
      await appendShortfallCleared(tx, orderId, new Date(), 'full-reversal', coverage, wcRefunded)
      await lockSalesOrder(tx, orderId) // the same order lock every paidAt writer takes, so previousPaidAt is what the column held at the clear
      const before = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { paidAt: true } })
      await tx.salesOrder.update({
        where: { id: orderId },
        data: { paidAt: null, unregisteredPaidAt: null, paymentRemovedForeign: null, paymentRemovedAt: null },
      })
      await recordPaidStateChange(tx, { orderId, previousPaidAt: before?.paidAt ?? null, paidAt: null, source: 'payment-poller-reversal' })
    })
}

/** The poller's notifyNeedsAttention effect: forwards the reversal's context (the VOIDED invoice flag included, which silences the refund split) to the alert. Exported so a test can drive the real wiring. */
export function reversalNotifier(registeredPaymentGone: boolean, windowStart: Date) {
  return (o: DetectedReversalOrder, { wcHandled, chargebackManualReason, invoiceVoided }: { wcHandled: boolean; chargebackManualReason?: string; invoiceVoided?: boolean }): Promise<void> =>
    notifyReversalAdmins(o, wcHandled, registeredPaymentGone, chargebackManualReason, windowStart, invoiceVoided === true)
}

// A detected payment reversal / chargeback needs a human to reconcile (dispute the
// chargeback, revert fulfilment, chase re-payment). Broadcast a warning to active
// admins — status is never auto-reverted, so the alert is the only prompt to review a
// shipped-but-reversed order. Fires even when a recent WC refund covered the revenue
// side (wcHandled), since that refund may only partially explain a full payment removal.
export async function notifyReversalAdmins(
  order: DetectedReversalOrder,
  wcHandled: boolean,
  // The reversal was proved by the payment's IDENTITY while the invoice still carries a payment, so
  // no chargeback was raised — the alert must say that, or finance reads "reversed" as "unwound".
  registeredPaymentGone = false,
  // o3d-w00 (Codex r8 #3): set when the revenue unwind was REFUSED for a reason polling cannot clear.
  // The alert has to say so on the FIRST failure — this is the only thing that will tell anyone the
  // credit note is outstanding, since no further poll can raise it.
  chargebackManualReason?: string,
  // The poll window's start: the same window the WooCommerce refund was recognised in, so the removal's share of it can be named.
  windowStart?: Date,
  // The invoice is VOIDED: the clear then reports 'voided' coverage, not a WooCommerce refund, so no split is named.
  invoiceVoided = false,
): Promise<void> {
  const ref = order.orderNumber ?? order.externalOrderNumber ?? order.id
  // One refund, one use: a WooCommerce refund that covers a recorded payment removal is counted against the removal (its own report), so this alert must not offer the same money against the rest of the payment.
  let removalSplit = ''
  if (wcHandled && !chargebackManualReason && !invoiceVoided && windowStart) {
    // The figure and gates the clear uses (removalForRefundSplit), read with the refunds under the order lock. Best effort: the alert is its own transaction ahead of the clear's, so the removal report stays authoritative.
    removalSplit = await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, order.id)
      const basis = await removalForRefundSplit(tx, order.id)
      if (!basis) return ''
      const refunded = await sumWcRefundsGrossSince(tx, order.id, windowStart)
      return ` The order also records a payment removal of ${basis.removal.toString()} ${basis.currency}.${wcSplitText(refunded, basis.removal.toString(), basis.currency)} If a removal report for this order follows, its figures are authoritative.`
    })
  }
  // o3d-w00 (Codex r10 #1): this alert is written BEFORE paidAt is cleared, because clearing it is what
  // takes the order out of the next poll's window and would strand a failed alert forever. So it says
  // what is true as it is written — and how the reader can tell the run did not finish.
  const paidAtClause =
    'IMS is clearing its paid flag to match (if the order still shows as paid, this poll did not ' +
    'finish and the next one repeats the whole reversal)'
  const message = withLedgerCheck((chargebackManualReason
    ? `Payment for order ${ref} is no longer present in Xero (status: ${order.status}). ${paidAtClause}, but the revenue unwind was REFUSED and NO credit note has been raised: ${chargebackManualReason} Raise the credit note manually, or fix the tax mapping and re-run the payment poller.`
    : wcHandled
      ? `Payment for order ${ref} is no longer present in Xero (status: ${order.status}). A WooCommerce refund in this window already reversed revenue (no duplicate credit note raised) and ${paidAtClause} — verify the refund fully covers the reversal and whether the order status should revert.${removalSplit}`
      : `Payment for order ${ref} is no longer present in Xero (status: ${order.status}). ${paidAtClause} and revenue unwound where applicable — review whether the order status should revert.`)
    + (registeredPaymentGone
      ? ` The payment IMS registered is gone from the invoice but ANOTHER payment (or an amount Xero did not state) remains, so revenue was NOT unwound automatically — decide the credit note by hand.`
      : ''))
  const admins = await db.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } })
  await Promise.all(
    admins.map((admin) =>
      notify({
        userId: admin.id,
        type: 'warning',
        title: 'Payment reversal detected',
        message,
        actionUrl: `/sales/${order.id}`,
      }),
    ),
  )
}

// ---------------------------------------------------------------------------
// WHY A WITHHELD REVERSAL IS LOUD, AND WHAT MAKES IT DURABLE (o3d-clxw)
// ---------------------------------------------------------------------------
//
// A withheld reversal is a real disagreement: Xero says this document is not fully paid and IMS says
// it is paid. What must NOT follow from that is the automatic reconciliation — clearing paidAt
// re-arms Mark Paid over a supplier payment that has already been made, and on the sales side raises
// a chargeback credit note against a payment the ledger is still holding. So the write is withheld
// and the disagreement is reported instead, naming the amounts, for a human to settle.
//
// Only documents IMS currently holds as PAID are reported: the rest are ordinary unpaid invoices
// sitting at AUTHORISED, which is what almost every AUTHORISED invoice in the window is.
//
// ROUND 2: REPORTING IT WAS NOT THE SAME AS RECORDING IT.
//
// A withheld verdict writes NOTHING to the database. It is the one outcome of this poll whose only
// artefact is the warning — and round 1 wrote that warning with `logActivity`, which swallows its own
// failures by design and says so in its own doc comment: "AWAITING IT PROVES NOTHING about whether the
// entry was written. Callers that make a DECISION on the strength of having warned somebody ... must
// use logActivityPersisted". This is exactly such a caller, and the decision is the largest one this
// poll makes: leave a document IMS shows as PAID disagreeing with the ledger about money.
//
// The cursor then moved past the invoice. A checkpoint is one-way and the delta returns an invoice
// only when it CHANGES, so a warning that failed to write was not merely lost — the disagreement
// could never be re-derived. The bill reads settled for ever and nobody was ever told.
//
// So the signal is now DURABLE and FENCED:
//   - `logActivityPersisted` and `notifyPersisted` each REPORT whether they landed, and the verdict
//     reaches an operator through the same notification channel a DETECTED reversal uses. A row in an
//     activity firehose is a record; it is not an alert.
//   - if either fails, an error is pushed onto the poll result, and that is what stops the drain from
//     checkpointing this chunk. The window is re-read on the next poll and the verdict re-derived.
//
// Holding the cursor on a write that did not land is the rule every other pass in this poll already
// follows. The alternative is checkpointing past a money disagreement nobody was told about, which is
// the defect itself.

/**
 * WHY a reversal was withheld. Three causes, one outcome — `paidAt` left set and a human told.
 *
 * `zero-paid-unproven` is round 3's: the LEDGER's answer was a clean zero and would have been acted
 * on, and it is IMS's OWN registration rows that withheld it, because one of them may have put a
 * payment into the ledger that this read did not see.
 */
type WithheldAmountReason = 'part-payment' | 'amount-not-stated' | 'zero-paid-unproven' | 'removal-grace'

/**
 * o3d-hqvrp.28 (ACC-H6) — HOW LONG A REMOVED PAYMENT IS LEFT ALONE BEFORE IT IS TREATED AS A CHARGEBACK.
 *
 * A zero paid on an AUTHORISED invoice is what an accountant looking at Xero's payment screen produces
 * on the way to RE-MATCHING a payment: remove it, then apply it again against the right invoice or
 * bank line, usually minutes apart. A chargeback credit note raised in that gap reverses recognised
 * revenue for a customer who paid and is about to be shown as paid again.
 *
 * So an invoice whose own revision stamp (`UpdatedDateUTC`, Xero's clock, advanced by the payment
 * removal itself) is younger than this is WITHHELD for a recheck — the same durable, alerting,
 * hourly-rechecked lifecycle as every other withheld verdict — and only a zero that has STOOD for this
 * long is admitted as a reversal. The recheck interval (one hour) is longer than this, so by the time
 * the document is asked again the window has always elapsed. A removed-and-reapplied payment is PAID
 * again at the recheck, which closes the marker with nothing raised.
 *
 * A VOIDED invoice has no grace: Xero itself reversed AR/revenue and no chargeback is raised for it.
 * A revision stamp that cannot be read does not withhold (there is nothing to measure), which is the
 * behaviour before this window existed.
 */
export const XERO_PAYMENT_REMOVAL_GRACE_MS = 30 * 60 * 1000


/**
 * One of an invoice's two stated amounts, as text — or the sentence that says Xero did not state it.
 *
 * o3d-psrx r14: it takes the INVOICE and the FIELD NAME rather than the value, so the currency the
 * amount is read against always comes from the same document the amount came from. Passing the two
 * separately would make a mismatched pair expressible, and the currency is what sizes the magnitude
 * bound `parseLedgerAmount` refuses on.
 */
function ledgerAmountText(invoice: XeroInvoice | undefined, field: 'AmountPaid' | 'AmountDue'): string {
  const parsed = invoice == null ? null : parseLedgerAmount(invoice[field], xeroInvoiceCurrency(invoice))
  return parsed === null ? 'an amount Xero did not state' : parsed.toFixed(2)
}

/**
 * What the REGISTRATION reading adds to a withheld warning: WHOSE payment the ledger is holding.
 *
 * The amount reading can only say "a payment is present". This says whether it is the one IMS
 * registered, or why IMS could not tell — which is the difference between "settle the balance" and
 * "our payment has been deleted and nobody noticed".
 */
function registrationText(verdict: RegisteredPaymentVerdict, reason: WithheldAmountReason): string {
  // The grace verdict is about the AGE of the removal, not about whose payment the ledger holds.
  if (reason === 'removal-grace') return ''
  switch (verdict.verdict) {
    case 'STILL_HELD':
      return reason === 'zero-paid-unproven'
        // A ledger that lists our payment while stating nothing is paid is contradicting itself, and
        // "a part payment" is not an available reading of a zero.
        ? ` The ledger LISTS the payment IMS registered (${verdict.paymentIds.join(', ')}) on this `
          + `invoice while also stating that nothing has been paid against it. IMS cannot settle that `
          + `contradiction from one read, and an unsettled contradiction is not proof of a removal.`
        : ` The payment IMS registered (${verdict.paymentIds.join(', ')}) is still among the payments the `
          + `ledger lists on this invoice, so this is a genuine PART payment and not a removal of ours.`
    case 'NOTHING_REGISTERED':
      return ` IMS holds no payment registration for this document, so it cannot say whether the payment `
        + `the ledger is holding is the one IMS recorded.`
    case 'LEDGER_DID_NOT_LIST_PAYMENTS':
      return ` The payload did not list the payments held against the invoice, so IMS could not check `
        + `whether the payment it registered is still among them.`
    case 'REGISTRATION_UNDECIDED':
      return ` ${verdict.entryIds.length} payment registration(s) (${verdict.entryIds.join(', ')}) had not `
        + `finished when this Xero read was taken, so the read cannot say whether the payment they created `
        + `is still there.`
    // o3d-psrx: the state that produced the defect. Named as what it is — IMS's own silence — because
    // "no registration" and "a registration not raised yet" were the same sentence before this.
    case 'RECEIPT_NOT_REGISTERED':
      return ` IMS has recorded ${verdict.paymentIds.length} receipt(s) (${verdict.paymentIds.join(', ')}) `
        + `against this document that it has NOT registered with the accounting connector, so the shortfall `
        + `the ledger shows is IMS's own silence rather than evidence of a removal. If the registration is `
        + `still on its way IMS will decide this by itself on a later poll; if it was refused, the warning `
        + `that refused it says why and the receipt has to be registered by hand.`
    // o3d-psrx r2: the same silence, reached without any local receipt to name. A WooCommerce order
    // paid in the channel, or one an operator marked paid by hand, has NO Payment row and NO
    // registration — and never will have one unless something raises it. Named as provenance,
    // because the operator's action is to look at the ORDER's payment, not at a sync row.
    case 'PAID_WITHOUT_LEDGER_RECEIPT':
      return ` This order is held as paid on evidence the ledger was never given — a shopping channel `
        + `reported the payment, or an operator marked it paid — and no payment registration for it has `
        + `reached the ledger. The ledger therefore has nothing of IMS's to have removed, so its figure `
        + `is IMS's own silence and not proof of a reversal. Check the payment in the sales channel: if `
        + `it is genuinely gone, reverse the order by hand; if it stands, register the receipt so the `
        + `two agree.`
    // o3d-psrx r7 (Codex HIGH 1): the registrations that went missing were only ever PART of this
    // order's balance, and the rest of it is still marked as never having had a ledger receipt. Said
    // with both numbers, because the operator's question is "part of what?" and the answer decides
    // whether they go to the ledger or to the order.
    case 'PART_COVERED_OFF_LEDGER':
      return withLedgerCheck(` The payment registration(s) IMS raised for this order (${verdict.paymentIds.join(', ') || 'none readable'}) `
        + `${verdict.registeredTotal == null
          ? 'do not record how much they sent'
          : `cover only ${verdict.registeredTotal} of its ${verdict.documentTotal} total`}, and the order is `
        + `still marked as having been paid with no ledger receipt behind it. So the ledger's figure is an `
        + `account of PART of this balance, and the remainder was never in any ledger to have been removed `
        + `from. Reversing the whole order here would raise a chargeback credit note over money nobody took `
        + `back. Record the remaining receipt against the order, or reverse it by hand if the payment really `
        + `is gone.`)
    // o3d-psrx r8 (Codex HIGH 2): NOT REACHABLE FROM XERO, and the reason is this poller's own
    // structure rather than luck. This verdict says "the ledger has not been shown to hold nothing on
    // this document" — a precondition every admitting arm of `zeroPaidIsProvenReversal` assumes — and
    // Xero establishes it BEFORE any registration is weighed: `partitionPaymentReversals` reads
    // `AmountPaid` and only the `zeroPaid` bucket is asked the registration question at all, while
    // `partPaid` and `unverifiable` get their own withheld reasons above (`WithheldAmountReason`).
    // A reader that selects candidates on `Balance > 0` has no such split, which is where the verdict
    // comes from. Stated rather than defaulted so that a change making this reachable here is a
    // sentence somebody has to write, not a generic one somebody gets.
    case 'LEDGER_NOT_PROVEN_ZERO_PAID':
      return ` The ledger has not been shown to hold nothing on this document, so the figure it reports `
        + `is not evidence that a payment was removed.`
    // o3d-psrx r9 (Codex HIGH), renamed r10: NOT REACHABLE FROM XERO EITHER, and by the same
    // structural route as its parent verdict above. A part-paid Xero invoice never reaches the
    // registration question at all — `partitionPaymentReversals` puts it in `partPaid`, which gets the
    // `part-payment` `WithheldAmountReason` and this function's `reason` argument, not a verdict.
    // Xero is handed the split rather than having to derive it from a total less a balance. Stated
    // rather than defaulted so that a change making this reachable here is a sentence somebody has
    // to write.
    //
    // WHAT XERO DOES WITH A PART-PAID INVOICE (o3d-cdhl): a measured removal is recorded on the order and reported once
    // (`reconcilePartialRemovals`); what cannot be measured stays withheld with the `part-payment` reason.
    case 'LEDGER_PARTIALLY_PAID':
      return ` The ledger states this document is PART PAID: ${verdict.paidAmount} of its `
        + `${verdict.documentTotal} is settled and ${verdict.outstandingAmount} is still outstanding`
        + `${verdict.currency == null ? '' : ` (${verdict.currency})`}. That is a disagreement with `
        + `IMS, which holds it as fully paid; it is not evidence that a payment was removed, because a `
        + `document that was only ever part paid states exactly the same figures. Reversing the whole `
        + `document would raise a credit note over the part the ledger is still accounting for.`
    case 'GONE':
      return ''
  }
}

/**
 * Alert every active admin, and REPORT whether every alert landed.
 *
 * A notification with no recipient is not a signal, so an installation with no active admin gets one
 * BROADCAST notification (userId null is visible to all users) rather than silently nothing.
 */
async function alertAdmins(params: { title: string; message: string; actionUrl: string }, requireAll = true): Promise<boolean> {
  const admins = await db.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } })
  const targets: Array<string | null> = admins.length > 0 ? admins.map((a) => a.id) : [null]
  const landed = await Promise.all(
    targets.map((userId) => notifyPersisted({ userId, type: 'warning', ...params })),
  )
  return requireAll ? landed.every(Boolean) : landed.some(Boolean)
}

/**
 * Write the durable record of a withheld verdict, and say so on the poll result if it did not land.
 *
 * The error is not decorative: `processDeltaChunk`'s caller stops the drain on any new error, which is
 * what keeps the cursor behind an unsignalled disagreement.
 *
 * ON A RECHECK (o3d-clxw round 4) the alert is deliberately NOT re-raised: the operator was already
 * told when the verdict was first withheld, that alert is durable, and re-alerting every recheck
 * interval for a document nobody can resolve today turns the signal into noise. The activity row IS
 * still rewritten, because it is what carries the recheck timer — a row that fails to land leaves the
 * previous marker as the latest one, which leaves the document due, which is the behaviour we want.
 */
async function signalWithheldReversal(
  entry: {
    label: string
    activity: Parameters<typeof logActivityPersisted>[0]
    alert: { title: string; message: string; actionUrl: string }
  },
  result: PollResult,
  mode: WithheldSignalMode,
): Promise<void> {
  const logged = await logActivityPersisted(entry.activity)
  const alerted = mode.recheck ? true : await alertAdmins(entry.alert)
  if (logged && alerted) return
  const failures = [logged ? null : 'the activity warning', alerted ? null : 'the operator alert']
    .filter((f): f is string => f !== null)
    .join(' and ')
  result.errors.push(
    `Withheld payment reversal for ${entry.label} left no durable signal: ${failures} could not be written. `
    + (mode.recheck
      ? `The recheck marker was not refreshed, so the document stays due and will be reconsidered on `
        + `the next poll.`
      : `Holding the poll cursor so the disagreement is re-derived on the next poll instead of being `
        + `checkpointed past.`),
  )
}

/**
 * How a withheld verdict is being signalled, and who wants to know it happened.
 *
 * `observe` is how the recheck pass learns that a document it re-asked about is STILL withheld. It is
 * called for every withheld document whether or not the record landed, because "we could not write it
 * down" must never be mistaken for "the disagreement is over".
 */
type WithheldSignalMode = {
  recheck: boolean
  observe?: (entityKey: string) => void
}

// ---------------------------------------------------------------------------
// IS IT OUR PAYMENT THAT IS GONE? (o3d-clxw round 2)
// ---------------------------------------------------------------------------
//
// Round 1 asked the ledger whether it holds ANY payment. A residual payment — one somebody applied in
// Xero after deleting the one IMS registered — answers YES, and the reversal is withheld for ever:
// the supplier payment IMS believes it made is gone, the cursor moves past the invoice, and the bill
// reads settled until somebody reconciles by hand.
//
// So every withheld document is asked the narrower question against the identity IMS recorded (the
// PaymentID Xero returned when the registration posted, stored as `externalTransactionId`) and the
// payments the ledger LISTS on the invoice. Only `GONE` — every registered payment proved absent from
// a list we could fully read, from registrations that certainly posted before the read — is promoted
// to a reversal. Every other answer stays withheld exactly as round 1 left it, with the reason now
// naming whose payment is in question.

type ResidualDoc<T> = {
  doc: T
  invoice: XeroInvoice
  verdict: RegisteredPaymentVerdict
  reason: WithheldAmountReason
}

type ResidualReading<T> = {
  /**
   * Invoice id -> the document whose OWN registered payment is provably gone WHILE THE LEDGER STILL
   * HOLDS MONEY against the invoice. Promoted to a reversal, with the revenue unwind suppressed:
   * somebody else's payment is sitting there.
   */
  provenGone: Map<string, { doc: T; invoice: XeroInvoice; paymentIds: string[] }>
  /**
   * Invoice ids the LEDGER read as zero-paid AND whose registrations this read can account for
   * (o3d-clxw round 3). An ordinary reversal in every respect — the ledger holds nothing, so a sales
   * chargeback is correct here and is NOT suppressed.
   *
   * Empty is the fail-closed answer: if the registration read throws, nothing is admitted, an error
   * is pushed, and the chunk is not checkpointed.
   */
  zeroPaidReversed: Set<string>
  /**
   * o3d-cdhl — invoice id -> a document whose payment the ledger holds only IN PART, where the shortfall is
   * MEASURED and is a removal rather than IMS's own silence. Neither reversed (the ledger still holds money) nor
   * withheld (there is nothing left to wait for): the removed part is recorded on the order and reported once.
   * Always empty on the bill side, which has no such measurement.
   */
  partialRemoved: Map<string, PartialRemovalDoc<T>>
  /** Still withheld, with the reason the readings give between them. */
  withheld: ResidualDoc<T>[]
  /**
   * Sales only: documents whose invoice still holds money in the ledger (it is NOT a full reversal, and our payment is not proved gone). A removal that was withdrawn ahead of a chargeback for a
   * reversal that is not happening any more is reopened for these (reopenRemovalsPendingChargeback). Always empty on the bill side.
   */
  paymentStillHeld: T[]
}

type PartialRemovalDoc<T> = {
  doc: T
  invoice: XeroInvoice
  verdict: RegisteredPaymentVerdict
  measurement: Extract<PartialRemovalMeasurement, { kind: 'REMOVED' | 'RESTORED' }>
}

function emptyResidual<T>(): ResidualReading<T> {
  return { provenGone: new Map(), zeroPaidReversed: new Set(), partialRemoved: new Map(), withheld: [], paymentStillHeld: [] }
}

/**
 * Ask, for each document IMS holds as paid whose invoice regressed, whether the payment IMS
 * registered against it is still in the ledger — and route the answer by WHAT THE LEDGER SAID.
 *
 * Two populations arrive here and they need opposite defaults, which is the whole of round 3:
 *
 *   the ledger holds money (partPaid / unverifiable)   withheld by default. Only a PROVED absence of
 *                                                      our own payment (GONE) promotes it.
 *   the ledger holds nothing (zeroPaid)                a reversal by default — EXCEPT that a zero is
 *                                                      also what an unposted payment of ours looks
 *                                                      like, so a registration this read cannot speak
 *                                                      for withholds it. See zeroPaidIsProvenReversal.
 *
 * `ledgerObservedBefore` is the instant Xero was asked AS THE DATABASE MEASURED IT; see
 * classifyRegisteredPayment for why a registration that finished after it cannot be decided by this
 * read, and why a null fence decides nothing at all.
 */
async function readResidualVerdicts<T extends {
  id: string
  accountingInvoiceId: string | null
  /**
   * o3d-psrx r2 — present on SALES documents only. A bill has no such column, so this is `undefined`
   * for every `PurchaseInvoice` and the arm it feeds is unreachable from the bill pass, which is
   * correct: markBillPaid queues its BILL_PAYMENT registration INSIDE the paid transaction (o3d-a3wx),
   * so a bill IMS holds as paid always has a registration to be judged by.
   */
  unregisteredPaidAt?: Date | null
}>(
  docs: T[],
  candidateInvoices: Map<string, XeroInvoice>,
  zeroPaidInvoiceIds: ReadonlySet<string>,
  registrationType: 'BILL_PAYMENT' | 'INVOICE_PAYMENT',
  referenceType: 'PurchaseInvoice' | 'SalesOrder',
  ledgerObservedBefore: LedgerReadFence | null,
  /** Sales only: the removal grace window and the instant it is measured at. Absent = no grace (bills). */
  removalGrace?: { ms: number; now: Date },
  /**
   * o3d-cdhl — sales only: measure a part-paid ledger document against what IMS recorded. `null` = the facts do not
   * apply (a bill, or a document that cannot be measured), which keeps the withheld behaviour exactly as it was.
   */
  measurePartial?: (doc: T, invoice: XeroInvoice, verdict: RegisteredPaymentVerdict) => PartialRemovalMeasurement | 'ALREADY_RECORDED' | null,
): Promise<ResidualReading<T>> {
  const out = emptyResidual<T>()
  if (docs.length === 0) return out

  // o3d-psrx r3 (Codex HIGH) — THE EVIDENCE READ IS NOT WRITTEN HERE ANY MORE.
  //
  // Registrations, local receipts and the recorded provenance are read by
  // `readPaidProvenanceVerdicts`, which any poller calls with the same arguments and
  // the same fence. It used to be sixty lines of this file, and being sixty lines of THIS file is how
  // a sibling connector could come to have no version of it at all. What stays here is the part that is
  // genuinely Xero's: which invoices the delta put in which bucket, and what to say about a withheld
  // one.
  const verdicts = await readPaidProvenanceVerdicts(docs, {
    connector: XERO_CONNECTOR,
    registrationType,
    referenceType,
    ledgerObservedBefore,
    // Xero DOES enumerate the payments on an invoice, so absence in that list is evidence. Passing
    // the payload's own listing (null when it withheld `Payments[]`) is the whole of the difference
    // between this caller and a ledger that does not enumerate them.
    ledgerListedPaymentIds: (doc) => {
      const invoice = doc.accountingInvoiceId ? candidateInvoices.get(doc.accountingInvoiceId) : undefined
      return invoice ? listedLedgerPaymentIds(invoice) : null
    },
  })

  for (const doc of docs) {
    const invoice = doc.accountingInvoiceId ? candidateInvoices.get(doc.accountingInvoiceId) : undefined
    if (!invoice) continue
    // No verdict = nothing was decided, and the fail-closed reading of that is to withhold. Not
    // reachable while `readPaidProvenanceVerdicts` answers for every document carrying an invoice id,
    // which is exactly why it is asserted here rather than assumed.
    const verdict = verdicts.get(doc.id)
    if (verdict == null) {
      out.withheld.push({ doc, invoice, verdict: { verdict: 'REGISTRATION_UNDECIDED', entryIds: [] }, reason: 'zero-paid-unproven' })
      continue
    }

    if (zeroPaidInvoiceIds.has(invoice.InvoiceID)) {
      if (zeroPaidIsProvenReversal(verdict)) {
        const revisedAt = removalGrace ? xeroDocumentRevisionAt(invoice) : null
        if (removalGrace && revisedAt && removalGrace.now.getTime() - revisedAt.getTime() < removalGrace.ms) {
          // Too fresh to tell a removal from the first half of a re-match: no chargeback yet.
          out.withheld.push({ doc, invoice, verdict, reason: 'removal-grace' })
        } else {
          out.zeroPaidReversed.add(invoice.InvoiceID)
        }
      } else {
        out.withheld.push({ doc, invoice, verdict, reason: 'zero-paid-unproven' })
      }
      continue
    }

    const reason: WithheldAmountReason =
      parseLedgerAmount(invoice.AmountPaid, xeroInvoiceCurrency(invoice)) === null ? 'amount-not-stated' : 'part-payment'
    if (verdict.verdict === 'GONE') {
      out.provenGone.set(invoice.InvoiceID, { doc, invoice, paymentIds: verdict.paymentIds })
      continue
    }
    // Only a PROVEN reading says money is held: a stated, non-zero AmountPaid (`part-payment`) AND a verdict that is not itself in doubt. A ledger that stated a non-zero AmountPaid but did not list its payments (LEDGER_DID_NOT_LIST_PAYMENTS) still holds money, and is measured as such (MEASURABLE_VERDICTS), so it counts: otherwise a restoration measured on it would be recorded past a withdrawn removal that nothing reopens. An unstated AmountPaid, an unregistered receipt or an undecided registration
    // proves nothing, and putting a withdrawn removal back on it only churns (a new credit note, withdrawn again by the next zero read).
    if (referenceType === 'SalesOrder' && reason === 'part-payment' && (verdict.verdict === 'STILL_HELD' || verdict.verdict === 'NOTHING_REGISTERED' || verdict.verdict === 'LEDGER_DID_NOT_LIST_PAYMENTS')) out.paymentStillHeld.push(doc)
    const measured = reason === 'part-payment' && measurePartial ? measurePartial(doc, invoice, verdict) : null
    if (measured && measured !== 'ALREADY_RECORDED' && (measured.kind === 'REMOVED' || measured.kind === 'RESTORED')) {
      out.partialRemoved.set(invoice.InvoiceID, { doc, invoice, verdict, measurement: measured })
    } else if (measured === 'ALREADY_RECORDED') {
      // o3d-cdhl: this removal was already reconciled. The ledger and the order agree on what is paid, so there is
      // nothing to withhold and nothing to say again.
    } else {
      out.withheld.push({ doc, invoice, verdict, reason })
    }
  }

  // AN INVOICE WITH ANY WITHHELD DOCUMENT IS NEVER REVERSED. Both promoted sets are keyed by INVOICE
  // id while the verdicts are per DOCUMENT, and the reversal passes select on the invoice id — so two
  // IMS documents sharing one `accountingInvoiceId` could otherwise have the admitted one's id clear
  // `paidAt` on the withheld one as well. The intersection is the safe reading of a disagreement.
  for (const { doc } of out.withheld) {
    if (doc.accountingInvoiceId == null) continue
    out.zeroPaidReversed.delete(doc.accountingInvoiceId)
    out.provenGone.delete(doc.accountingInvoiceId)
    out.partialRemoved.delete(doc.accountingInvoiceId)
  }
  return out
}

type WithheldBillDoc = {
  id: string
  accountingInvoiceId: string | null
  poId: string
  po: { reference: string; status: string }
}

type WithheldOrderDoc = {
  id: string
  accountingInvoiceId: string | null
  orderNumber: string | null
  externalOrderNumber: string | null
  status: string
  /** o3d-psrx r2 — see SalesOrder.unregisteredPaidAt and readResidualVerdicts. */
  unregisteredPaidAt: Date | null
  /** o3d-cdhl — what the part-payment measurement needs from the order. Optional so existing callers of the type still compile. */
  totalForeign?: unknown
  currency?: string
  paymentRemovedForeign?: unknown
  /** The order has at least one credit note or refund. */
  hasRefunds?: boolean
}

function billWithheldDescription(bill: WithheldBillDoc, invoice: XeroInvoice, reason: WithheldAmountReason): string {
  switch (reason) {
    case 'part-payment':
      return withLedgerCheck(`Bill for PO ${bill.po.reference} is ${invoice.Status} in Xero (not fully paid), but the ledger `
        + `still holds a payment of ${ledgerAmountText(invoice, 'AmountPaid')} against it with `
        + `${ledgerAmountText(invoice, 'AmountDue')} still due. That is a PART payment, NOT a reversal, so `
        + `paidAt was left set: clearing it would re-arm Mark Paid over a supplier payment that has `
        + `already been made, and pressing it again would pay the supplier twice. Settle the balance in `
        + `Xero, or correct the bill total in IMS.`)
    case 'amount-not-stated':
      return withLedgerCheck(`Bill for PO ${bill.po.reference} is ${invoice.Status} in Xero (not fully paid), but the invoice `
        + `payload did not state how much has been paid, so IMS cannot tell a part payment from a `
        + `removed one. paidAt was left set rather than guessed — clearing it would re-arm Mark Paid and `
        + `risk a second supplier payment. Check the bill in Xero and reconcile it by hand.`)
    case 'removal-grace':
      // Not reachable: bills are read without a grace window (a bill reversal raises no credit note).
      return withLedgerCheck(`Bill for PO ${bill.po.reference} is ${invoice.Status} in Xero with nothing paid against it; paidAt was left set pending a recheck.`)
    case 'zero-paid-unproven':
      return `Bill for PO ${bill.po.reference} is ${invoice.Status} in Xero with NOTHING paid against it, `
        + `which normally means the payment was removed. paidAt was LEFT SET anyway: IMS holds a payment `
        + `registration for this bill that this Xero read cannot speak for, so the zero may be a payment `
        + `of OURS that has not reached the ledger yet rather than one taken away. Clearing paidAt would `
        + `re-arm Mark Paid over a payment that may be in flight, and pressing it would pay the supplier `
        + `a second time — Xero's idempotency key expires after six minutes, so nothing downstream would `
        + `refuse it. IMS will decide this by itself once a read covers those registrations; if it never `
        + `does, reconcile the bill in Xero and cancel the sync entry named below by hand.`
  }
}

async function signalWithheldBillReversals(
  residual: ResidualReading<WithheldBillDoc>,
  result: PollResult,
  mode: WithheldSignalMode,
): Promise<void> {
  for (const { doc: bill, invoice, verdict, reason } of residual.withheld) {
    result.billReversalsWithheld++
    mode.observe?.(withheldEntityKey('PURCHASE_ORDER', bill.poId))
    const description = billWithheldDescription(bill, invoice, reason) + registrationText(verdict, reason)

    await signalWithheldReversal({
      label: `PO ${bill.po.reference}`,
      activity: {
        entityType: 'PURCHASE_ORDER',
        entityId: bill.poId,
        action: 'bill_payment_reversal_withheld',
        tag: 'sync',
        level: 'WARNING',
        description,
        metadata: {
          // o3d-psrx r4: WHOSE marker this is. The marker kind is connector-neutral,
          // and a recheck that claimed another connector's rows would ask Xero about foreign ids.
          connector: XERO_MARKER_SCOPE.connector,
          reason,
          registrationVerdict: verdict.verdict,
          accountingInvoiceId: invoice.InvoiceID,
          xeroStatus: invoice.Status,
          amountPaid: parseLedgerAmount(invoice.AmountPaid, xeroInvoiceCurrency(invoice)),
          amountDue: parseLedgerAmount(invoice.AmountDue, xeroInvoiceCurrency(invoice)),
        },
        resolveUser: false,
      },
      alert: {
        title: 'Bill payment reversal withheld',
        message: description,
        actionUrl: `/purchasing/${bill.poId}`,
      },
    }, result, mode)
  }
}

function salesWithheldDescription(
  ref: string,
  invoice: XeroInvoice,
  reason: WithheldAmountReason,
  verdict: RegisteredPaymentVerdict,
): string {
  // o3d-psrx: the zero-paid sentence below asserts that IMS HOLDS A REGISTRATION this read cannot
  // speak for. On this verdict it holds no registration at all, and stating one sends an operator
  // looking on /sync for a row that was never raised. Said separately rather than patched with a
  // clause, because the remedy is different too: nothing will arrive on its own if the registration
  // was refused.
  // o3d-psrx r7 (Codex HIGH 1): the same objection as RECEIPT_NOT_REGISTERED below, one step later in
  // the receipt's life. The zero-paid sentence in the `reason` switch asserts that IMS holds a
  // registration THIS READ CANNOT SPEAK FOR and that IMS "will decide this by itself once a read
  // covers those registrations" — both false here. The read covered them perfectly well; they simply
  // do not add up to the order, and no later poll changes that. Stating it as an in-flight
  // registration would send an operator to /sync to wait for something that has already happened.
  if (verdict.verdict === 'PART_COVERED_OFF_LEDGER') {
    return withLedgerCheck(`Invoice for order ${ref} is ${invoice.Status} in Xero showing `
      + `${ledgerAmountText(invoice, 'AmountPaid')} paid, which normally means a payment was removed. `
      + `paidAt was LEFT SET and NO chargeback credit note was raised: the payment registration(s) IMS `
      + `raised for this order `
      + `${verdict.registeredTotal == null
        ? 'do not record how much they sent'
        : `cover only ${verdict.registeredTotal} of its ${verdict.documentTotal} total`}, and the order is `
      + `still held as paid on evidence the ledger was never given. The ledger's figure is therefore an `
      + `account of PART of this balance; the rest of it was never in any ledger to be taken away. `
      + `Record the remaining receipt against the order, or unwind the order by hand if the payment is `
      + `genuinely gone.`)
  }
  if (verdict.verdict === 'RECEIPT_NOT_REGISTERED') {
    return `Invoice for order ${ref} is ${invoice.Status} in Xero showing `
      + `${ledgerAmountText(invoice, 'AmountPaid')} paid, which normally means a payment was removed. `
      + `paidAt was LEFT SET and NO chargeback credit note was raised: IMS has recorded a receipt `
      + `against this order that it has never registered with Xero, so the ledger is short by a `
      + `payment IMS never sent rather than by one that was taken away. Unwinding revenue here would `
      + `raise a credit note against a sale nobody charged back.`
  }
  switch (reason) {
    case 'part-payment':
      return withLedgerCheck(`Invoice for order ${ref} is ${invoice.Status} in Xero (not fully paid), but the ledger still `
        + `holds a payment of ${ledgerAmountText(invoice, 'AmountPaid')} against it with `
        + `${ledgerAmountText(invoice, 'AmountDue')} still due. That is a PART payment, NOT a reversal, so `
        + `paidAt was left set and NO chargeback credit note was raised — unwinding revenue against a `
        + `payment the ledger is still holding would be wrong. Settle the balance in Xero, or correct `
        + `the order total in IMS.`)
    case 'amount-not-stated':
      return withLedgerCheck(`Invoice for order ${ref} is ${invoice.Status} in Xero (not fully paid), but the invoice payload `
        + `did not state how much has been paid, so IMS cannot tell a part payment from a removed one. `
        + `paidAt was left set and NO chargeback credit note was raised. Check the invoice in Xero and `
        + `reconcile it by hand.`)
    case 'removal-grace':
      return `Invoice for order ${ref} is ${invoice.Status} in Xero with NOTHING paid against it and was `
        + `changed in the last ${Math.round(XERO_PAYMENT_REMOVAL_GRACE_MS / 60000)} minutes. That is what removing a payment in order to `
        + `re-apply it looks like, so paidAt was LEFT SET and NO chargeback credit note was raised yet. IMS asks `
        + `Xero again within the hour: if the payment is back the warning closes by itself and nothing is `
        + `raised; if the invoice is still unpaid then, it is treated as a genuine reversal.`
    case 'zero-paid-unproven':
      // The sales side of the same race: an INVOICE_PAYMENT registered and not yet posted reads as a
      // zero, and a chargeback raised there reverses recognised revenue against a payment about to land.
      return `Invoice for order ${ref} is ${invoice.Status} in Xero with NOTHING paid against it, which `
        + `normally means the payment was removed. paidAt was LEFT SET and NO chargeback credit note was `
        + `raised: IMS holds a payment registration for this order that this Xero read cannot speak for, `
        + `so the zero may be a payment of OURS that has not reached the ledger yet. Unwinding revenue `
        + `against a payment that is about to land would be a wrong credit note. IMS will decide this by `
        + `itself once a read covers those registrations.`
  }
}

async function signalWithheldSalesReversals(
  residual: ResidualReading<WithheldOrderDoc>,
  result: PollResult,
  mode: WithheldSignalMode,
): Promise<void> {
  for (const { doc: order, invoice, verdict, reason } of residual.withheld) {
    const ref = order.orderNumber ?? order.externalOrderNumber ?? order.id
    result.salesReversalsWithheld++
    mode.observe?.(withheldEntityKey('SALES_ORDER', order.id))
    const description = salesWithheldDescription(ref, invoice, reason, verdict) + registrationText(verdict, reason)

    await signalWithheldReversal({
      label: `order ${ref}`,
      activity: {
        entityType: 'SALES_ORDER',
        entityId: order.id,
        action: 'payment_reversal_withheld',
        tag: 'sync',
        level: 'WARNING',
        description,
        metadata: {
          // o3d-psrx r4: WHOSE marker this is — see the bill side above.
          connector: XERO_MARKER_SCOPE.connector,
          reason,
          registrationVerdict: verdict.verdict,
          accountingInvoiceId: invoice.InvoiceID,
          xeroStatus: invoice.Status,
          orderStatus: order.status,
          amountPaid: parseLedgerAmount(invoice.AmountPaid, xeroInvoiceCurrency(invoice)),
          amountDue: parseLedgerAmount(invoice.AmountDue, xeroInvoiceCurrency(invoice)),
        },
        resolveUser: false,
      },
      alert: {
        title: 'Payment reversal withheld',
        message: description,
        actionUrl: `/sales/${order.id}`,
      },
    }, result, mode)
  }
}

/**
 * o3d-cdhl — the IMS-registered payments Xero no longer lists against this invoice, when they account for the removal.
 * Read for NAMING only: the figure is measured from the ledger's own amounts and does not depend on this.
 */
async function registeredReceiptsFor(orderId: string, currency: string, invoiceId: string): Promise<RegisteredReceipt[]> {
  const rows = await loadInvoicePaymentSyncRows(orderId, XERO_CONNECTOR, currency)
  const out: RegisteredReceipt[] = []
  for (const row of rows) {
    if (row.accountingInvoiceId !== invoiceId) continue
    if (ledgerStanding(row) !== 'CONFIRMED_POSTED') continue
    const ledgerPaymentId = row.externalTransactionId
    if (typeof ledgerPaymentId !== 'string' || ledgerPaymentId.trim() === '') continue
    out.push({ ledgerPaymentId, amount: row.registeredAmount.kind === 'stated' ? row.registeredAmount.amount : null })
  }
  return out
}

function partialRemovalDescription(
  ref: string,
  m: Extract<PartialRemovalMeasurement, { kind: 'REMOVED' }>,
  matched: string[],
  shortfall: string,
  creditNoteMode: RemovalCreditNoteMode = 'off',
): string {
  const named = matched.length > 0
    ? ` The payment IMS registered that Xero no longer lists is ${matched.join(', ')}.`
    : ` IMS could not match the missing amount to a single payment it registered, so the amount is the only identification.`
  return withLedgerCheck(
    `Xero holds ${m.ledgerPaid.toFixed(2)} ${m.currency} paid against the invoice for order ${ref}, but IMS recorded the order as paid in full `
    + `(${m.recordedPaid.toFixed(2)} of ${m.documentTotal.toFixed(2)} ${m.currency}). ${m.removed.toFixed(2)} ${m.currency} of the payment is no longer in Xero.${named} `
    + `IMS has recorded ${shortfall} ${m.currency} on the order as not received, so the order no longer shows as fully paid and its open balance includes it. `
    + (creditNoteMode === 'queued'
      ? `Under the owner decision IMS raises a credit note for the removed amount itself, a moment after this alert, and it waits behind the outbound write hold like any other credit note; `
        + `nothing is needed from you unless a warning follows saying it needs manual handling. If the payment comes back before the credit note is released, it is withdrawn. `
      : creditNoteMode === 'shadow'
        ? `Under the owner decision IMS records a credit note for the removed amount in its own books, a moment after this alert, BUT THE XERO PRODUCER HOLD IS ON, so that credit note is recorded and NOT SENT: IMS will not send it, `
          + `and there is no release that turns it into a posting when the hold is lifted (a held credit note stays held; a live one is refused beside it). The invoice in Xero therefore keeps ${m.removed.toFixed(2)} ${m.currency} outstanding until someone credits it or writes it off BY HAND in Xero (check first that nobody has already posted a credit note for it). `
          + `If the payment comes back, IMS withdraws its own record of the credit note. `
        : `Revenue was NOT unwound and NO credit note was raised: whether to credit the amount or write it off as a bad debt is a decision for the order owner. `)
    + `This is reported once; it will not repeat unless the ledger changes again.`,
  )
}

/**
 * o3d-cdhl — RECORD THE PART OF A PAYMENT THE LEDGER NO LONGER HOLDS, AND SAY SO ONCE.
 *
 * The measurement was taken from the ledger's own amounts in `readSalesResidualVerdicts`. This writes it down: the order's shortfall and its
 * history move in one transaction, and the operator is told with the exact figures. Order of effects follows the full reversal's (Codex r10 #1):
 * the alert and the activity row land BEFORE the shortfall is recorded, because recording it is what stops the next poll re-deriving the removal.
 * A failure before that leaves the removal measurable, so it is reported again rather than lost; a failure after it repeats at most one alert.
 *
 * Nothing here posts to Xero or touches revenue.
 */
export async function reconcilePartialRemovals(
  residual: ResidualReading<WithheldOrderDoc>,
  result: PollResult,
): Promise<void> {
  // A removal withdrawn ahead of a chargeback whose reversal did not happen (the ledger holds money again) goes back to waiting for a credit note BEFORE the measurements below, so a restoration
  // recorded in this same pass resolves it like any other waiting removal. A failure holds the pass (reported, measured again next poll).
  const heldOrderIds = new Set<string>()
  for (const order of residual.paymentStillHeld) {
    try {
      await reopenRemovalsPendingChargeback(order.id, 'the ledger holds money against the invoice again')
    } catch (e) {
      // This order's measurement is skipped for the pass: recording a restoration while the removal is still waiting for its chargeback would lower the shortfall past it, so it could never be put back or reported.
      heldOrderIds.add(order.id)
      result.errors.push(`Putting back the removal credit note(s) withdrawn ahead of a chargeback for order ${order.orderNumber ?? order.externalOrderNumber ?? order.id} failed: ${String(e)}`)
    }
  }
  for (const { doc: order, invoice, measurement } of residual.partialRemoved.values()) {
    if (heldOrderIds.has(order.id)) continue
    // A RESTORATION is not recorded past a removal that still waits for its chargeback (the reopen above did not put it back, e.g. the reading does not prove the ledger holds the money): recording it would lower the
    // shortfall below the pending record, which could then never be put back. The measurement is repeated next poll; `reportStalledPendingChargebacks` makes a hold that lasts visible.
    if (measurement.kind === 'RESTORED' && await orderHasRemovalPendingChargeback(db, order.id).catch(() => true)) continue
    const ref = order.orderNumber ?? order.externalOrderNumber ?? order.id
    try {
      const shortfallBefore = order.paymentRemovedForeign as never
      if (measurement.kind === 'RESTORED') {
        const recorded = await recordPaymentRemoval({
          orderId: order.id, connector: XERO_CONNECTOR, accountingInvoiceId: invoice.InvoiceID,
          shortfallBefore, measurement, matchedPaymentIds: [],
        })
        if (recorded.outcome === 'recorded') {
          await logActivity({
            entityType: 'SALES_ORDER', entityId: order.id, action: 'payment_removal_restored', tag: 'sync', level: 'INFO',
            description: `Xero holds ${measurement.ledgerPaid.toFixed(2)} ${measurement.currency} paid against the invoice for order ${ref} again: ${measurement.restored.toFixed(2)} ${measurement.currency} of the missing payment is back, leaving ${recorded.shortfall.toFixed(2)} ${measurement.currency} recorded as not received.`,
            metadata: { connector: XERO_CONNECTOR, accountingInvoiceId: invoice.InvoiceID, restored: measurement.restored.toString(), shortfall: recorded.shortfall.toString() },
            resolveUser: false,
          })
          // The payment is back: the credit note IMS staged for it was withdrawn inside the recording transaction (recordPaymentRemoval); say what happened.
          result.errors.push(...await reportRemovalWithdrawals(order.id, ref, measurement.restored, measurement.currency, recorded.withdrawals))
        }
        continue
      }

      const listed = listedLedgerPaymentIds(invoice)
      let matched: string[] = []
      try {
        matched = matchRemovedRegisteredPayments(
          measurement.removed, measurement.currency,
          await registeredReceiptsFor(order.id, measurement.currency, invoice.InvoiceID), listed,
        )
      } catch { /* naming is best-effort; the measured figure stands without it */ }

      const before = order.paymentRemovedForeign == null ? 0 : Number(order.paymentRemovedForeign)
      const shortfallText = (before + Number(measurement.removed)).toFixed(2)
      const description = partialRemovalDescription(ref, measurement, matched, shortfallText, await removalCreditNoteMode())
      const logged = await logActivityPersisted({
        entityType: 'SALES_ORDER',
        entityId: order.id,
        action: 'payment_partially_removed',
        tag: 'sync',
        level: 'WARNING',
        description,
        metadata: {
          connector: XERO_CONNECTOR,
          accountingInvoiceId: invoice.InvoiceID,
          currency: measurement.currency,
          removed: measurement.removed.toString(),
          recordedPaid: measurement.recordedPaid.toString(),
          ledgerPaid: measurement.ledgerPaid.toString(),
          documentTotal: measurement.documentTotal.toString(),
          matchedPaymentIds: matched,
          ledgerAction: 'OPERATOR_DECISION',
        },
        resolveUser: false,
      })
      const alerted = await alertAdmins({ title: 'Part of a payment is no longer in Xero', message: description, actionUrl: `/sales/${order.id}` })
      if (!logged || !alerted) {
        result.errors.push(`Partial payment removal for order ${ref} left no durable signal (${logged ? '' : 'the activity warning '}${alerted ? '' : 'the operator alert '}could not be written), so it was not recorded and is measured again on the next poll.`)
        continue
      }
      const recorded = await recordPaymentRemoval({
        orderId: order.id, connector: XERO_CONNECTOR, accountingInvoiceId: invoice.InvoiceID,
        shortfallBefore, measurement, matchedPaymentIds: matched,
      })
      if (recorded.outcome === 'raced') {
        result.errors.push(`Partial payment removal for order ${ref} changed while it was being recorded; it is measured again on the next poll.`)
      }
      // The credit note for it (owner decision o3d-hqvrp.395) is NOT raised here: this runs inside the per-chunk delta path, where any error holds the cursor. `retryPartialRemovalCreditNotes` raises it once per poll, after the checkpoint.
    } catch (e) {
      result.errors.push(`Partial payment removal for order ${ref} could not be recorded: ${String(e)}`)
    }
  }
}

/** off: the setting is off, nothing is raised. queued: a credit note is raised and waits behind the outbound write hold. shadow: the Xero producer hold keeps it from ever being sent. */
type RemovalCreditNoteMode = 'off' | 'queued' | 'shadow'

async function removalCreditNoteMode(): Promise<RemovalCreditNoteMode> {
  try {
    if ((await getSettingValue(PARTIAL_REMOVAL_CREDIT_NOTE_SETTING_KEY)) !== 'true') return 'off'
    return removalCreditNoteIsShadowed() ? 'shadow' : 'queued'
  } catch {
    return 'off'
  }
}

/** True while the Xero producer hold would shadow a credit note (parallel run): the credit note IMS raises for a removal is then recorded and never sent. */
function removalCreditNoteIsShadowed(): boolean {
  return xeroProducerSeamVerdict({ connector: 'xero', type: 'CREDIT_NOTE', payload: {}, obligationAt: new Date() }).kind === 'shadow'
}

/**
 * The operator-facing report of a restoration's effect on the removal credit notes (the withdrawal itself already happened, atomically, in recordPaymentRemoval). A credit
 * note that could NOT be withdrawn is an ERROR with an admin alert: it may still reach the ledger for money that was received, so it must be dealt with before the outbound
 * write hold is released. Never throws. Returns the reports that could NOT be made durable (empty when all were); the restoration paths put them on the poll result, and a failed hand-credit report is repeated by `reportUnreportedHandCredits`.
 */
export async function reportRemovalWithdrawals(orderId: string, ref: string, restored: DecimalInput, currency: string, w: RestorationWithdrawals | undefined, context: 'restoration' | 'retry' | 'hand-credit-retry' = 'restoration'): Promise<string[]> {
  if (!w || (w.withdrawn.length === 0 && w.partlyRestored.length === 0 && w.blocked.length === 0 && w.uncreditedResolved.length === 0 && w.handCredits.length === 0)) return []
  // Returns what could NOT be made durable (empty = everything reported), so the caller can put it on the poll result.
  const failures: string[] = []
  try {
    const shadowed = w.withdrawn.filter((x) => x.shadow).length
    if (context !== 'hand-credit-retry') await logActivity({
      entityType: 'SALES_ORDER', entityId: orderId, action: 'payment_removal_credit_note_withdrawn', tag: 'accounting', level: 'WARNING',
      description: withLedgerCheck(
        (context === 'retry'
          ? `Withdrawal retried for order ${ref}: ${toDecimalSafe(restored).toString()} ${currency} of removal credit note(s) was left standing after the payment came back in the ledger (or its shortfall was cleared). `
          : `The payment removed from order ${ref} is back in the ledger (${toDecimalSafe(restored).toString()} ${currency} restored). `)
        + (w.withdrawn.length > 0 ? `${w.withdrawn.length} removal credit note(s) were withdrawn${shadowed === w.withdrawn.length ? ' (they were only ever recorded in IMS: the Xero producer hold kept them from being sent)' : shadowed > 0 ? ` (${shadowed} of them were only ever recorded in IMS, never sent)` : ' before they were sent'}, together with their refund record and revenue-unwind journals. ` : '')
        + (shadowed > 0 ? 'A credit note somebody posted by hand in Xero for the same money is NOT IMS\'s to withdraw: check the invoice in Xero and reverse it if the money is back. ' : '')
        + (w.uncreditedResolved.length > 0 ? `${w.uncreditedResolved.length} removal(s) that had no credit note yet were resolved: their money is back, so none will be raised. ` : '')
        + (w.partlyRestored.length > 0 ? `${w.partlyRestored.length} removal credit note(s) were only partly covered by the restoration: they were withdrawn as well (nothing is credited for money that came back), and the part still missing is for you to credit by hand. ` : '')
        + (w.blocked.length > 0 ? `${w.blocked.length} removal credit note(s) could NOT be withdrawn and nothing was changed on them (see the alert); the next poll retries the withdrawal. ` : ''),
      ),
      metadata: { connector: XERO_CONNECTOR, withdrawn: w.withdrawn, partlyRestored: w.partlyRestored, blocked: w.blocked.map((b) => ({ recordId: b.recordId, refundId: b.refundId })), handCredits: w.handCredits },
      resolveUser: false,
    })
    if (w.partlyRestored.length > 0) {
      // The credit note was withdrawn and only part of the money came back: what is still missing is NOT credited by IMS, and the removal alert said nothing would be needed.
      const missing = w.partlyRestored.map((p) => `${p.missing} ${currency}`).join(' + ')
      // A retry's excess is not new money: it only covers part of a note that stood after the money came back (or the shortfall was cleared), so it must not claim that money "came back in part" again.
      const message = withLedgerCheck(context === 'retry'
        ? `The withdrawal of a removal credit note of order ${ref} was retried and succeeded, but the money that had come back (or the cleared shortfall) covered only part of that note (${toDecimalSafe(restored).toString()} ${currency}). IMS withdrew the whole note so nothing is credited for money that was received, and it will NOT credit the rest: ${missing} is still missing and must be credited (or written off) by hand if it is owed.`
        : `The payment removed from order ${ref} came back only in part (${toDecimalSafe(restored).toString()} ${currency}). IMS withdrew its credit note for the removal so nothing is credited for money that was received, and it will NOT credit the rest: ${missing} is still missing and must be credited (or written off) by hand if it is owed.`)
      const loggedPartly = await logActivityPersisted({ entityType: 'SALES_ORDER', entityId: orderId, action: 'payment_removal_partly_restored_manual_credit', tag: 'accounting', level: 'WARNING', description: message, resolveUser: false })
      const alertedPartly = await alertAdmins({ title: 'A removed payment came back only in part', message, actionUrl: `/sales/${orderId}` })
      if (!loggedPartly || !alertedPartly) failures.push(`the "came back only in part" report for order ${ref} could not be fully written`)
    }
    if (w.handCredits.length > 0) {
      const message = handCreditWarning(ref, currency, w.handCredits)
      // The sweep's repeat writes only the half that is missing: an activity row or an admin alert with this exact text already persisted by an earlier attempt is not written again (one alert per order, no repeated rows).
      const alertTitle = 'A hand credit for a removed payment may now be wrong'
      const logged = context === 'hand-credit-retry' && await db.activityLog.findFirst({ where: { entityId: orderId, action: 'payment_removal_hand_credit_superseded', description: message }, select: { id: true } }).then((r) => r !== null, () => false)
        ? true
        : await logActivityPersisted({ entityType: 'SALES_ORDER', entityId: orderId, action: 'payment_removal_hand_credit_superseded', tag: 'accounting', level: 'WARNING', description: message, resolveUser: false })
      const alerted = context === 'hand-credit-retry' && await db.notification.findFirst({ where: { title: alertTitle, message, actionUrl: `/sales/${orderId}` }, select: { id: true } }).then((r) => r !== null, () => false)
        ? true
        : await alertAdmins({ title: alertTitle, message, actionUrl: `/sales/${orderId}` })
      // The remainders are marked as reported only NOW, once the report is persisted (a failed report is made again on the next restoration, not lost).
      if (logged && alerted) await markHandCreditsReported(db, w.handCredits.filter((h) => h.state === 'remainder').map((h) => h.recordId))
      // A report that failed is made again: by the sweep in retryPartialRemovalCreditNotes (`reportUnreportedHandCredits`) once the order's shortfall no longer covers the remainder (the paid-again path takes it to
      // zero, so no later restoration would ever repeat it), and by any later restoration. It is also put on the poll result, so a failed report is visible.
      else failures.push(`the hand-credit warning for order ${ref} could not be fully written (${logged ? '' : 'activity '}${alerted ? '' : 'alert'}); it is repeated by the next poll`)
    }
    if (w.blocked.length > 0) {
      const message = withLedgerCheck(
        `The payment removed from order ${ref} is back in the ledger (or its shortfall was cleared), but ${w.blocked.length} credit note(s) IMS raised for the removal cannot be withdrawn automatically: ${w.blocked.map((b) => `${b.refundId ? `refund ${b.refundId}: ` : ''}${b.reasons.join(' ')}`).join(' | ')} `
        + 'Do not release the outbound write hold until this is dealt with: if the credit note is sent it credits the customer for money that was received. If it is not sent yet, IMS retries the withdrawal on every poll and says so when it succeeds. If it was already sent, void it in the accounting system by hand and then delete its refund in IMS (the refund delete flow), so IMS stops tracking it: this alert is NOT repeated.',
      )
      await logActivityPersisted({ entityType: 'SALES_ORDER', entityId: orderId, action: 'payment_removal_credit_note_withdraw_blocked', tag: 'accounting', level: 'ERROR', description: message, resolveUser: false })
      await alertAdmins({ title: 'A removal credit note could not be withdrawn after the payment came back', message, actionUrl: `/sales/${orderId}` })
    }
  } catch (e) {
    console.warn(`[xero] could not report the removal credit note withdrawal for order ${ref}: ${String(e)}`)
    failures.push(`the removal credit note withdrawal report for order ${ref} failed: ${String(e)}`)
  }
  return failures
}

/**
 * The hand-credit warnings whose report FAILED and that no later restoration will repeat: a partly restored removal (MANUAL_CREDIT_NOTE with what is still missing) not yet reported (`handCreditReportedAt` null)
 * on an order that no longer records a shortfall (the money came back in full, e.g. the invoice reads PAID again). Reported once; marked only after the report is persisted. Never throws.
 */
export async function reportUnreportedHandCredits(limit = 20): Promise<void> {
  try {
    // Paged oldest first until the candidates run out (bounded), so rows that keep failing cannot hold the only slots and starve the ones behind them. Each order is reported once per attempt, and only the
    // half that did not land earlier is written again (reportRemovalWithdrawals, 'hand-credit-retry'). A report that still fails is console-logged only: this sweep never reaches the poll result.
    // All pages are READ first, then reported: reporting marks rows, which would shift a later page's window.
    const all: Array<{ id: string; orderId: string; amountForeign: { toString(): string }; missingForeign: { toString(): string } | null; currency: string; order: { orderNumber: string | null; externalOrderNumber: string | null } }> = []
    for (let page = 0; page < REMOVAL_SWEEP_MAX_PAGES; page++) {
      const rows = await db.paymentRemovalReconciliation.findMany({
        // Gated on how the row was written, never on today's setting: a remainder whose tracking was decided while the setting was on (missingForeign set) keeps its warning if the setting is turned off before the report landed.
        where: { kind: 'REMOVED', ledgerAction: 'MANUAL_CREDIT_NOTE', handCreditReportedAt: null, OR: [{ refundId: { not: null } }, { missingForeign: { not: null } }], order: { paymentRemovedForeign: null } },
        select: { id: true, orderId: true, amountForeign: true, missingForeign: true, currency: true, order: { select: { orderNumber: true, externalOrderNumber: true } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        skip: page * limit,
        take: limit,
      })
      all.push(...rows)
      if (rows.length < limit) break
    }
    const byOrder = new Map<string, typeof all>()
    for (const r of all) byOrder.set(r.orderId, [...(byOrder.get(r.orderId) ?? []), r])
    for (const [orderId, list] of byOrder) {
      const first = list[0]!
      const ref = first.order.orderNumber ?? first.order.externalOrderNumber ?? orderId
      const w: RestorationWithdrawals = { withdrawn: [], partlyRestored: [], blocked: [], uncreditedResolved: [], handCredits: list.map((r) => ({ recordId: r.id, amount: (r.missingForeign ?? r.amountForeign).toString(), state: 'remainder' as const })), leftover: toDecimalSafe(0) }
      const failed = await reportRemovalWithdrawals(orderId, ref, 0, first.currency, w, 'hand-credit-retry')
      if (failed.length > 0) console.warn(`[xero] ${failed.join('; ')}`)
    }
  } catch (e) {
    console.warn(`[xero] repeating the hand-credit reports failed: ${String(e)}`)
  }
}

/** How long a removal may wait for its full reversal's chargeback before the wait is reported to the admins (the chargeback is normally raised within a day: a deferred shipment journals daily). */
export const PENDING_CHARGEBACK_STALL_MS = 72 * 60 * 60 * 1000

/** The activity rows that END a hold ahead of a chargeback (put back, released, or the reversal completed with its report): holds before the latest of them are resolved and do not count for the stall clock. */
const PENDING_CHARGEBACK_RESOLUTION_ACTIONS = ['payment_removal_withdrawal_reopened', 'payment_removal_withdrawal_released', 'payment_removal_withdrawn_covered_by_reversal', 'payment_removal_withdrawn_without_chargeback']

/**
 * A removal that waits for a chargeback BLOCKS every removal credit note of its order (raise action and retry sweep alike), so a wait that never ends would block silently. This reports it: once an order has had
 * a removal waiting for longer than PENDING_CHARGEBACK_STALL_MS (measured from the EARLIEST unresolved hold ahead of the chargeback, the REMOVAL_HELD_FOR_CHARGEBACK_ACTION stamp logged on the order whether or not the removal had a
 * credit note; a later hold does not postpone the report of an earlier one), one WARNING activity and one admin alert say so, deduplicated per hold. The admin alert is raised FIRST and the activity row (the dedupe marker) only after it landed, so an alert that failed
 * is raised again next poll instead of being lost behind its own marker. Orders already reported are paged past (bounded), so they cannot hold the only slots. Never throws; the wait itself is not
 * ended by this (the reopen, the chargeback or the clear end it).
 */
export async function reportStalledPendingChargebacks(now: Date = new Date(), limit = 50): Promise<void> {
  try {
    for (let page = 0; page < REMOVAL_SWEEP_MAX_PAGES; page++) {
      const rows = await db.paymentRemovalReconciliation.findMany({
        where: { kind: 'REMOVED', ledgerAction: REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK },
        select: { orderId: true, order: { select: { orderNumber: true, externalOrderNumber: true } } },
        distinct: ['orderId'], orderBy: { orderId: 'asc' }, skip: page * limit, take: limit,
      })
      for (const row of rows) {
        const resolved = await db.activityLog.findFirst({ where: { entityId: row.orderId, action: { in: PENDING_CHARGEBACK_RESOLUTION_ACTIONS } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } })
        // A hold made before the stamp existed has none: its withdrawal report is the start time then (a legacy fallback). Only a report that BELONGS to the current unresolved hold counts: made after the latest
        // resolution, after the removal now waiting was recorded, and worded as the withdrawal ahead of a chargeback (a restoration's report of an older removal is not a hold). The clock starts at the EARLIEST of the
        // stamp and that report, so a stamped hold that follows a legacy one neither postpones the clock nor alerts the same wait a second time.
        const waiting = await db.paymentRemovalReconciliation.findFirst({ where: { orderId: row.orderId, kind: 'REMOVED', ledgerAction: REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } })
        const stamp = await db.activityLog.findFirst({ where: { entityId: row.orderId, action: REMOVAL_HELD_FOR_CHARGEBACK_ACTION, createdAt: { ...(waiting ? { gte: waiting.createdAt } : {}), ...(resolved ? { gt: resolved.createdAt } : {}) } }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } })
        const legacy = waiting ? await db.activityLog.findFirst({
          where: { entityId: row.orderId, action: 'payment_removal_credit_note_withdrawn', description: { contains: WITHDRAWN_AHEAD_OF_CHARGEBACK_PHRASE }, createdAt: { gte: waiting.createdAt, ...(resolved ? { gt: resolved.createdAt } : {}) } },
          orderBy: { createdAt: 'asc' }, select: { createdAt: true },
        }) : null
        // A hold with neither a stamp nor a matching report (made before the stamp existed, over removals that had no credit note, so no withdrawal report was written) still has a clock: the waiting removal's own
        // timestamp, the earliest moment it can have been held. Only reached where no stamp or report exists, so a stamped hold never takes it.
        const since = stamp && legacy ? (legacy.createdAt < stamp.createdAt ? legacy : stamp) : (stamp ?? legacy ?? waiting)
        if (!since || now.getTime() - since.createdAt.getTime() < PENDING_CHARGEBACK_STALL_MS) continue
        const already = await db.activityLog.findFirst({ where: { entityId: row.orderId, action: 'payment_removal_pending_chargeback_stalled', createdAt: { gte: since.createdAt } }, select: { id: true } })
        if (already) continue
        const ref = row.order.orderNumber ?? row.order.externalOrderNumber ?? row.orderId
        const message = withLedgerCheck(`A removal of order ${ref} was held ahead of a full reversal's chargeback (any removal credit note it had was withdrawn) more than ${Math.round(PENDING_CHARGEBACK_STALL_MS / 3600000)} hours ago and the chargeback has still not been raised, so no removal credit note can be raised for this order meanwhile. Check why the chargeback is not raised (an unjournaled shipment, a refused credit note, a payment that is held again) and deal with it; do not credit the removal by hand while the chargeback is still expected.`)
        // The marker is written once at least ONE admin was notified: a single failing recipient must not re-alert everyone every poll; nobody notified means retry next poll.
        if (!(await alertAdmins({ title: 'A removal is waiting too long for its chargeback', message, actionUrl: `/sales/${row.orderId}` }, false))) continue
        await logActivityPersisted({ entityType: 'SALES_ORDER', entityId: row.orderId, action: 'payment_removal_pending_chargeback_stalled', tag: 'accounting', level: 'WARNING', description: message, resolveUser: false })
      }
      if (rows.length < limit) break
    }
  } catch (e) {
    console.warn(`[xero] reporting stalled pending chargebacks failed: ${String(e)}`)
  }
}

/** Pages of `limit` rows the hand-credit sweep walks per poll (bounded). */
const REMOVAL_SWEEP_MAX_PAGES = 10

/** Stranded orders examined per poll by the retry sweep (oldest first, see strandedRemovalOrderIds). */
const STRANDED_RETRY_BATCH = 50

/**
 * THE RETRY OF A BLOCKED WITHDRAWAL, once per poll. A restoration (or a cleared shortfall) consumes the shortfall even when the credit note could not be withdrawn (a worker held it),
 * so nothing would ever try again and the note would reach the ledger for money that was received. A live removal credit note that exceeds what the order still records as missing is
 * stranded exactly so: withdraw it now, under the order lock, all or nothing. A note that is STILL blocked is not reported again (the first report already alerted the admins).
 */
export async function retryStrandedRemovalWithdrawals(): Promise<void> {
  try {
    const candidates = (await strandedRemovalOrderIds(db, STRANDED_RETRY_BATCH)).map((orderId) => ({ orderId }))
    for (const { orderId } of candidates) {
      try {
        const done = await db.$transaction(async (tx) => {
          const excess = await strandedRemovalCreditNoteExcess(tx, orderId)
          if (excess === null) return null
          const order = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { currency: true, orderNumber: true, externalOrderNumber: true } })
          return { excess, ref: order?.orderNumber ?? order?.externalOrderNumber ?? orderId, currency: order?.currency ?? '', w: await withdrawRemovalCreditNotesForRestoration(tx, orderId, excess, new Date(), { liveOnly: true }) }
        })
        if (!done) continue
        const onlyBlocked = done.w.withdrawn.length === 0 && done.w.partlyRestored.length === 0
        if (onlyBlocked && done.w.blocked.length > 0) {
          // A note that stays blocked is reported ONCE (the first report already alerted the admins and said how to stop it): skipped when every blocked refund already has a blocked report.
          const earlier = await db.activityLog.findMany({ where: { entityId: orderId, action: 'payment_removal_credit_note_withdraw_blocked' }, select: { description: true } })
          const unreported = done.w.blocked.filter((b) => b.refundId === null || !earlier.some((a) => a.description.includes(`refund ${b.refundId}`)))
          if (unreported.length === 0) continue
        }
        await reportRemovalWithdrawals(orderId, done.ref, done.excess, done.currency, done.w, 'retry')
      } catch (e) {
        console.warn(`[xero] retrying the removal credit note withdrawal for order ${orderId} failed: ${String(e)}`)
      }
    }
  } catch (e) {
    console.warn(`[xero] retrying blocked removal credit note withdrawals failed: ${String(e)}`)
  }
}

/**
 * The chargeback of a full reversal (the poller's `raiseChargeback` effect). A removal credit note still live for the order is withdrawn FIRST: the chargeback credits the WHOLE order and refuses an
 * order that carries a refund, so with the note standing it would be skipped and the clear that follows would withdraw the note, crediting nothing. With it gone exactly one credit (the chargeback) results.
 *
 * The withdrawal commits on its own and leaves the removal(s) in WITHDRAWN_FOR_CHARGEBACK. Nothing is put back here whatever the chargeback answers (deferred, still pending accounting, created with a warning,
 * failed): the raise step skips that state, the reversal's completion finalises it, and it is reopened only where the original gap shows up (the payment is no longer fully reversed, see
 * reopenRemovalsPendingChargeback, called from the poll's partial-payment pass).
 */
export async function raiseChargebackWithRemovalWithdrawal(orderId: string, reversalRef: string): Promise<{ raised?: boolean; error?: string; manualResolutionRequired?: boolean }> {
  const prior = await withdrawRemovalCreditNotesBeforeChargeback(orderId)
  if (prior.blocked) {
    const reasons = (prior.withdrawals?.blocked ?? []).map((b) => `${b.refundId ? `refund ${b.refundId}: ` : ''}${b.reasons.join(' ')}`).join(' | ')
    return { raised: false, manualResolutionRequired: true, error: withLedgerCheck(`the removal credit note raised for order ${reversalRef} could not be withdrawn (${reasons}), so no chargeback was raised: it may already be in the ledger. Cancel or void it by hand, then credit the whole order once (the order total, no prior refunds counted).`) }
  }
  const { raiseChargebackForReversedOrder } = await import('@/app/actions/sales')
  return await raiseChargebackForReversedOrder(orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS })
}

/**
 * Keeps the recorded time the credit-note setting was turned on (`xero_partial_payment_removal_credit_note_enabled_at`). Called at the START of every poll, before any
 * chunk is processed, so a removal this poll detects is stamped after it; the first poll to see the setting on stamps it, and a poll that sees it off clears it so that
 * turning it on again starts a new cutoff. Returns the enable time, or null while the setting is off.
 */
export async function syncRemovalCreditNoteEnabledAt(now: Date = new Date()): Promise<Date | null> {
  const on = (await getSettingValue(PARTIAL_REMOVAL_CREDIT_NOTE_SETTING_KEY)) === 'true'
  const stamped = await getSettingValue(PARTIAL_REMOVAL_CREDIT_NOTE_ENABLED_AT_KEY)
  if (!on) {
    if (stamped) await db.setting.deleteMany({ where: { key: PARTIAL_REMOVAL_CREDIT_NOTE_ENABLED_AT_KEY } })
    return null
  }
  const parsed = stamped ? new Date(stamped) : null
  if (parsed && Number.isFinite(parsed.getTime())) return parsed
  const value = now.toISOString()
  await db.setting.upsert({ where: { key: PARTIAL_REMOVAL_CREDIT_NOTE_ENABLED_AT_KEY }, create: { key: PARTIAL_REMOVAL_CREDIT_NOTE_ENABLED_AT_KEY, value }, update: { value } })
  return now
}

const REMOVAL_CREDIT_NOTES_PER_POLL = 20

/**
 * THE CREDIT NOTES FOR REMOVED PAYMENTS (owner decision o3d-hqvrp.395), run ONCE PER POLL, AFTER THE CHECKPOINT, NEVER INSIDE A CHUNK.
 *
 * It used to run in every `processDeltaChunk`, where any error it left stopped the drain before the cursor was checkpointed: one refusal that never clears (a cancelled
 * order) held the cursor for every later invoice. Now nothing it does can reach `result.errors`: a refusal that will never clear is a terminal state with an operator warning
 * (written by the action), a transient failure is a WARNING activity retried next poll, and the work is bounded.
 *
 * Does nothing while the setting is off. The enable time is kept by `syncRemovalCreditNoteEnabledAt` (stamped at the start of the first poll that sees the setting on); only removals recorded AT OR AFTER it are credited. Older ones are never credited automatically: they are marked BACKLOG_NOT_CREDITED and listed in ONE operator
 * report (activity + admin alert), because the owner may already have credited or written them off directly in Xero.
 */
export async function retryPartialRemovalCreditNotes(): Promise<void> {
  // A blocked withdrawal is retried whatever the setting says now: a note that exists must not post for money that came back.
  await retryStrandedRemovalWithdrawals()
  await reportUnreportedHandCredits()
  await reportStalledPendingChargebacks()
  try {
    const enabledAt = await syncRemovalCreditNoteEnabledAt()
    if (!enabledAt) return
    const cutoff = enabledAt

    await reportBackloggedRemovals(cutoff)

    const rows = await db.paymentRemovalReconciliation.findMany({
      where: { kind: 'REMOVED', refundId: null, ledgerAction: 'OPERATOR_DECISION', createdAt: { gte: cutoff }, order: { paymentRemovedForeign: { not: null }, paymentRemovals: { none: { kind: 'REMOVED', ledgerAction: REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK } } } },
      select: { id: true, orderId: true, amountForeign: true, order: { select: { orderNumber: true, externalOrderNumber: true, paymentRemovedForeign: true } } },
      orderBy: { createdAt: 'asc' },
      take: REMOVAL_CREDIT_NOTES_PER_POLL,
    })
    const { raisePartialPaymentRemovalCreditNote } = await import('@/app/actions/sales')
    for (const row of rows) {
      const ref = row.order.orderNumber ?? row.order.externalOrderNumber ?? row.orderId
      // Only a removal the order still carries is credited (its shortfall covers the amount). One that no longer is (a partial restoration took the shortfall below it) is
      // SUPERSEDED: terminal and warned once, so it leaves the retry set instead of filling the window and starving newer removals.
      if (row.order.paymentRemovedForeign == null || compareDecimal(await shortfallFreeForNewRemovalCredit(db, row.orderId), toDecimalSafe(row.amountForeign)) < 0) {
        const marked = await db.paymentRemovalReconciliation.updateMany({ where: { id: row.id, refundId: null, ledgerAction: 'OPERATOR_DECISION' }, data: { ledgerAction: REMOVAL_LEDGER_ACTION_SUPERSEDED } })
        if (marked.count > 0) {
          await logActivity({
            entityType: 'SALES_ORDER', entityId: row.orderId, action: 'payment_removal_credit_note_superseded', tag: 'accounting', level: 'WARNING',
            description: withLedgerCheck(`The payment removed from order ${ref} is no longer fully missing (the order's recorded shortfall is now below the ${row.amountForeign.toString()} removed), so IMS did not raise a credit note for it; credit what is still missing by hand if it is owed.`),
            metadata: { recordId: row.id, ledgerAction: REMOVAL_LEDGER_ACTION_SUPERSEDED }, resolveUser: false,
          }).catch(() => undefined)
        }
        continue
      }
      // A removal whose attempts keep failing is not retried for ever: after a bounded number of transient failures it is handed to a person (terminal), so a deterministic
      // failure that the refund path reports as an exception cannot fill the window either.
      const failures = await db.activityLog.count({ where: { entityId: row.orderId, action: 'payment_removal_credit_note_retry_pending', metadata: { path: ['recordId'], equals: row.id } } })
      if (failures >= REMOVAL_CREDIT_NOTE_MAX_TRANSIENT_ATTEMPTS) {
        const marked = await db.paymentRemovalReconciliation.updateMany({ where: { id: row.id, refundId: null, ledgerAction: 'OPERATOR_DECISION' }, data: { ledgerAction: REMOVAL_LEDGER_ACTION_MANUAL } })
        if (marked.count > 0) {
          await logActivity({
            entityType: 'SALES_ORDER', entityId: row.orderId, action: 'payment_removal_credit_note_requires_manual_handling', tag: 'accounting', level: 'WARNING',
            description: withLedgerCheck(`The credit note for the payment removed from order ${ref} failed ${failures} polls in a row, so IMS stopped retrying it; raise it manually if it is still owed.`),
            metadata: { recordId: row.id, ledgerAction: REMOVAL_LEDGER_ACTION_MANUAL }, resolveUser: false,
          }).catch(() => undefined)
        }
        continue
      }
      try {
        const raised = await raisePartialPaymentRemovalCreditNote(row.orderId, row.id, { internalBypassToken: INTERNAL_ACTION_BYPASS })
        if (raised.transient) {
          await logActivity({
            entityType: 'SALES_ORDER', entityId: row.orderId, action: 'payment_removal_credit_note_retry_pending', tag: 'accounting', level: 'WARNING',
            description: `The credit note for the payment removed from order ${ref} could not be raised this poll (${raised.error ?? 'no reason given'}); it is retried on the next poll. The payment poll cursor is not held.`,
            metadata: { recordId: row.id },
            resolveUser: false,
          })
        } else if (raised.raised && raised.error) {
          await logActivity({
            entityType: 'SALES_ORDER', entityId: row.orderId, action: 'payment_removal_credit_note_accounting_pending', tag: 'accounting', level: 'WARNING',
            description: `The credit note for the payment removed from order ${ref} was created but its accounting staging is unfinished (${raised.error}); the refund-accounting retry completes it.`,
            resolveUser: false,
          })
        }
      } catch (e) {
        await logActivity({
          entityType: 'SALES_ORDER', entityId: row.orderId, action: 'payment_removal_credit_note_retry_pending', tag: 'accounting', level: 'WARNING',
          description: `The credit note for the payment removed from order ${ref} failed this poll: ${String(e)}. It is retried on the next poll. The payment poll cursor is not held.`,
          metadata: { recordId: row.id },
          resolveUser: false,
        }).catch(() => undefined)
      }
    }
  } catch (e) {
    // Reported, never an error on the poll result: nothing here may hold the cursor.
    console.warn(`[xero] retrying the credit notes for removed payments failed: ${String(e)}`)
  }
}

/** The operator report of removals older than the enable time: marked so they are listed once and never credited automatically. */
async function reportBackloggedRemovals(cutoff: Date): Promise<void> {
  const rows = await db.paymentRemovalReconciliation.findMany({
    where: { kind: 'REMOVED', refundId: null, ledgerAction: 'OPERATOR_DECISION', createdAt: { lt: cutoff }, order: { paymentRemovedForeign: { not: null } } },
    select: { id: true, amountForeign: true, currency: true, createdAt: true, order: { select: { id: true, orderNumber: true, externalOrderNumber: true } } },
    orderBy: { createdAt: 'asc' },
    take: 200,
  })
  if (rows.length === 0) return
  const marked = await db.paymentRemovalReconciliation.updateMany({ where: { id: { in: rows.map((r) => r.id) }, refundId: null, ledgerAction: 'OPERATOR_DECISION' }, data: { ledgerAction: REMOVAL_LEDGER_ACTION_BACKLOG } })
  if (marked.count === 0) return
  const list = rows.slice(0, 50).map((r) => `${r.order.orderNumber ?? r.order.externalOrderNumber ?? r.order.id}: ${r.amountForeign.toString()} ${r.currency} (detected ${r.createdAt.toISOString().slice(0, 10)})`).join('; ')
  const description = withLedgerCheck(
    `Credit notes for removed payments were switched on, but ${rows.length} removal(s) were detected BEFORE that and are NOT credited automatically, because the owner may already have credited or written them off in Xero: ${list}${rows.length > 50 ? ` (and ${rows.length - 50} more)` : ''}. `
    + 'Each still shows as not received on its order. Check the invoice in Xero, then credit or write it off by hand if it is still owed.',
  )
  const logged = await logActivityPersisted({ entityType: 'SYSTEM', action: 'payment_removal_backlog_not_credited', tag: 'accounting', level: 'WARNING', description, metadata: { count: rows.length, recordIds: rows.map((r) => r.id) }, resolveUser: false })
  await alertAdmins({ title: 'Removed payments predating credit notes are not credited', message: description, actionUrl: '/sales' })
  if (!logged) console.warn('[xero] the backlog operator report could not be persisted')
}

/**
 * o3d-cdhl — A SHORTFALL THE LEDGER HAS MADE GOOD, PROVED BY PAYMENT AND NOT BY STATUS.
 *
 * PAID is also what Xero shows when a CREDIT allocation settles the balance, with `AmountPaid` still below the total: that is the
 * credit-note-or-bad-debt decision, not the payment coming back. So the shortfall is cleared or reduced only when the invoice's
 * same-currency `AmountPaid` covers more of the order than is recorded as paid AND no credit is allocated. A credit-settled invoice
 * keeps the shortfall and warns once (per removal) with the figures, leaving the ledger decision to the order owner.
 */
export async function restorePaidAgainOrders(
  paidSalesInvoices: Map<string, XeroInvoice>,
  result: PollResult,
): Promise<void> {
  if (paidSalesInvoices.size === 0) return
  const orders = await db.salesOrder.findMany({
    where: { accountingInvoiceId: { in: [...paidSalesInvoices.keys()] }, paidAt: { not: null }, paymentRemovedForeign: { not: null } },
    select: { id: true, accountingInvoiceId: true, orderNumber: true, externalOrderNumber: true, currency: true, totalForeign: true, paymentRemovedForeign: true, paymentRemovedAt: true, unregisteredPaidAt: true },
  })
  for (const order of orders) {
    if (!order.accountingInvoiceId || order.paymentRemovedForeign == null) continue
    const invoice = paidSalesInvoices.get(order.accountingInvoiceId)
    if (!invoice) continue
    const ref = order.orderNumber ?? order.externalOrderNumber ?? order.id
    try {
      const total = toDecimalSafe(order.totalForeign)
      const shortfall = toDecimalSafe(order.paymentRemovedForeign)
      const currency = xeroInvoiceCurrency(invoice)
      const sameCurrency = currency !== null && currency.toUpperCase() === order.currency.toUpperCase()
      const paid = sameCurrency ? parseLedgerAmount(invoice.AmountPaid, currency) : null
      let credited = null as ReturnType<typeof toDecimalSafe> | null
      try { credited = invoice.AmountCredited == null ? toDecimalSafe(0) : toDecimalSafe(invoice.AmountCredited) } catch { credited = null }
      const epsilon = ledgerAmountEpsilon(order.currency)
      const noCredit = credited !== null && compareDecimal(credited.abs(), epsilon) <= 0

      if (paid === null || !Number.isFinite(paid) || paid < 0 || !noCredit) {
        // A credit note IMS raised for the removal (o3d-hqvrp.395) is the answer, not a question for the order owner: nothing to warn about.
        // Silent ONLY when the credit Xero shows IS IMS's own removal credit note: every live note is confirmed posted and the allocated credit equals their sum. Otherwise (a hand credit,
        // or IMS's note still unsent) the warning stands, and says IMS's note must be withdrawn if it is still waiting.
        const liveNotes = await liveRemovalCreditNotes(db, order.id)
        let unsentNotes: typeof liveNotes = []
        if (liveNotes.length > 0) {
          const syncRows = await db.accountingSyncLog.findMany({ where: { type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: { in: liveNotes.map((n) => n.refundId) } }, select: { ...LEDGER_STANDING_SELECT, referenceId: true } })
          const postedRefundIds = new Set(liveNotes.filter((n) => syncRows.some((r) => (r as { referenceId?: string }).referenceId === n.refundId && ledgerStanding(r as never) === 'CONFIRMED_POSTED')).map((n) => n.refundId))
          unsentNotes = liveNotes.filter((n) => !postedRefundIds.has(n.refundId))
        }
        if (liveNotes.length > 0 && credited !== null && paid !== null && Number.isFinite(paid)) {
          const allPosted = unsentNotes.length === 0
          const ownTotal = liveNotes.reduce((sum, n) => sum.plus(toDecimalSafe(n.amountForeign)), toDecimalSafe(0))
          if (allPosted && compareDecimal(credited.minus(ownTotal).abs(), epsilon) <= 0) continue
        }
        // Settled by something other than a proved payment (a credit, or figures not stated): keep the shortfall, say so once.
        const seen = await db.activityLog.findFirst({
          where: { entityId: order.id, action: 'payment_removal_credit_settled', ...(order.paymentRemovedAt ? { createdAt: { gte: order.paymentRemovedAt } } : {}) },
          select: { id: true },
        })
        if (seen) continue
        const description = withLedgerCheck(
          `The invoice for order ${ref} reads paid in full in Xero, but Xero holds ${paid === null ? 'a paid amount IMS cannot read' : `${paid.toFixed(2)} ${order.currency} of payments`} `
          + `against an order total of ${total.toFixed(2)} ${order.currency}${credited !== null && !noCredit ? ` and ${credited.toFixed(2)} ${order.currency} of allocated credit` : ''}. `
          + `IMS keeps the ${shortfall.toFixed(2)} ${order.currency} recorded as not received, because a credit settling a removed payment is not the payment coming back, `
          + (unsentNotes.length > 0
            ? `IMS holds its own removal credit note${unsentNotes.length > 1 ? 's' : ''} for this order that ${unsentNotes.length > 1 ? 'are' : 'is'} recorded and NOT confirmed sent (${unsentNotes.map((n) => `${n.creditNoteNumber ? `credit note ${n.creditNoteNumber}` : `refund ${n.refundId}`}, ${n.amountForeign.toString()} ${order.currency}`).join('; ')}). `
              + `If the credit in Xero is the answer, withdraw IMS's note by deleting that refund BEFORE the outbound write hold is released: otherwise it is sent as well and the customer is credited twice. `
              + `Whether the credit stands as the answer or the amount is written off is a decision for the order owner.`
            : `and no credit note or write-off was raised by IMS: whether the credit stands as the answer or the amount is written off is a decision for the order owner.`),
        )
        const logged = await logActivityPersisted({
          entityType: 'SALES_ORDER', entityId: order.id, action: 'payment_removal_credit_settled', tag: 'sync', level: 'WARNING', description,
          metadata: { connector: XERO_CONNECTOR, accountingInvoiceId: order.accountingInvoiceId, shortfall: shortfall.toString(), ledgerPaid: paid, ledgerCredited: credited?.toString() ?? null, documentTotal: total.toString() },
          resolveUser: false,
        })
        const alerted = await alertAdmins({ title: 'Part of a removed payment is still unreceived', message: description, actionUrl: `/sales/${order.id}` })
        if (!logged || !alerted) result.errors.push(`Credit-settled payment shortfall for order ${ref} left no durable signal; it is reported again on the next poll.`)
        continue
      }

      // Same currency, a stated payment, no credit: what is paid is what the ledger says. The new shortfall is what that leaves of the total.
      const ledgerPaid = toDecimalSafe(paid)
      const target = compareDecimal(total.minus(ledgerPaid), epsilon) > 0 ? total.minus(ledgerPaid) : toDecimalSafe(0)
      if (compareDecimal(target, shortfall) >= 0) continue
      const restored = shortfall.minus(target)
      // A removal withdrawn ahead of a chargeback that did not happen (the payment is back) is put back first, so this restoration resolves it like any waiting removal.
      await reopenRemovalsPendingChargeback(order.id, 'the invoice reads paid again')
      const recorded = await recordPaymentRemoval({
        orderId: order.id, connector: XERO_CONNECTOR, accountingInvoiceId: order.accountingInvoiceId,
        shortfallBefore: order.paymentRemovedForeign,
        measurement: { kind: 'RESTORED', restored, currency: order.currency, recordedPaid: total.minus(shortfall), ledgerPaid, documentTotal: total },
        matchedPaymentIds: [],
      })
      if (recorded.outcome === 'recorded') {
        await logActivity({
          entityType: 'SALES_ORDER', entityId: order.id, action: 'payment_removal_restored', tag: 'sync', level: 'INFO',
          description: `Xero holds ${ledgerPaid.toFixed(2)} ${order.currency} of payments against the invoice for order ${ref}: ${restored.toFixed(2)} ${order.currency} of the missing payment is back, leaving ${recorded.shortfall.toFixed(2)} ${order.currency} recorded as not received.`,
          metadata: { connector: XERO_CONNECTOR, accountingInvoiceId: order.accountingInvoiceId, restored: restored.toString(), shortfall: recorded.shortfall.toString() },
          resolveUser: false,
        })
        // The PAID-again path withdraws exactly like the part-restored one: it is the same recordPaymentRemoval.
        result.errors.push(...await reportRemovalWithdrawals(order.id, ref, restored, order.currency, recorded.withdrawals))
      }
    } catch (e) {
      result.errors.push(`Clearing the recorded payment shortfall for order ${ref} failed: ${String(e)}`)
    }
  }
}

type PollResult = {
  salesPaid: number
  billsPaid: number
  salesReversed: number
  billsReversed: number
  /**
   * Invoices that are no longer PAID in Xero but still carry a payment (or whose payment the payload
   * did not state), so the reversal was WITHHELD and paidAt left alone (o3d-clxw). Counted separately
   * from `reversed` because they are the opposite outcome: nothing was reconciled, and a human has
   * something to look at.
   *
   * ONE FIELD AND ONE ACTION (`bill_payment_reversal_withheld`) FOR EVERY CAUSE: "we would have
   * cleared paidAt and did not" is one fact, and splitting it into per-cause counters would hide it.
   * Three causes now that the two branches are together — the ledger's amount/identity reading cannot
   * prove the payment is gone (o3d-clxw), a registration this read cannot speak for (o3d-a3wx round 4
   * #2), and a ledger status that does not prove a reversal at all (round 8). The cause is named in
   * the activity description, not in a second number.
   */
  salesReversalsWithheld: number
  billReversalsWithheld: number
  /**
   * Withheld reversals this poll went back and RECONSIDERED (o3d-clxw round 4), and how many of them
   * the reconsideration closed — either because the disagreement was resolved (the reversal was
   * finally admitted, the ledger caught up, or the document is no longer held as paid) or because
   * there is no longer anything to decide. `withheldRechecked - withheldResolved` is what is still
   * open and will be asked again after the next interval.
   */
  withheldRechecked: number
  withheldResolved: number
  errors: string[]
  skipped?: string
}

/**
 * o3d-psrx r2 — THE SALES REVERSAL CANDIDATES AND THEIR VERDICTS, AS ONE CALLABLE STEP.
 *
 * Lifted out of `processDeltaChunk` so the wiring from the DATABASE ROW to the VERDICT can be proved
 * against a real PostgreSQL, which is the one thing a double cannot establish. The defect Codex found
 * was precisely a break in that wiring — the poller asked a question the row could answer and never
 * selected the column that answers it — so a test that reconstructs the query by hand would have
 * passed over it. tests/concurrency/paid-provenance-reversal.concurrent.test.ts calls THIS.
 *
 * Behaviour is unchanged: same query, same select, same arguments, same order.
 */
export async function readSalesResidualVerdicts(
  candidateInvoices: Map<string, XeroInvoice>,
  zeroPaidInvoiceIds: ReadonlySet<string>,
  ledgerObservedBefore: LedgerReadFence | null,
  now: Date = new Date(),
): Promise<ResidualReading<WithheldOrderDoc>> {
  const candidateOrders = candidateInvoices.size === 0 ? [] : await db.salesOrder.findMany({
    where: { accountingInvoiceId: { in: [...candidateInvoices.keys()] }, paidAt: { not: null } },
    select: {
      id: true, accountingInvoiceId: true, orderNumber: true, externalOrderNumber: true, status: true,
      // o3d-psrx r2: WHERE this order's paid flag came from. Selected with `paidAt`'s own candidates
      // because the reversal verdict turns on it — see readResidualVerdicts. Leaving it out is the
      // defect itself: the classifier then answers NOTHING_REGISTERED for a channel-paid sale and the
      // reversal proceeds against a customer who really did pay.
      unregisteredPaidAt: true,
      // o3d-cdhl: what measuring a PART removal needs. The same query, not a second read, so the figure is taken from
      // the rows the verdict was.
      totalForeign: true, currency: true, paymentRemovedForeign: true,
      // DELIBERATE EXCEPTION to the soft-delete filter (o3d-ngmt.22): a deleted refund still counts as a refund here, so a payment removal on such an order stays
      // UNMEASURABLE (held for a person) rather than being measured as if no credit note had ever been raised against it. The conservative direction.
      _count: { select: { refunds: true } },
    },
  })
  // `hasRefunds` stays undefined when the count is not there, and undefined is read as "has refunds" (unmeasurable), never as none.
  const orders = candidateOrders.map(({ _count, ...order }) => ({ ...order, hasRefunds: _count == null ? undefined : _count.refunds > 0 }))
  return await readResidualVerdicts(
    orders, candidateInvoices, zeroPaidInvoiceIds, 'INVOICE_PAYMENT', 'SalesOrder', ledgerObservedBefore,
    { ms: XERO_PAYMENT_REMOVAL_GRACE_MS, now },
    (doc, invoice, verdict) => measureSalesPartPayment(doc, invoice, verdict.verdict),
  )
}

/**
 * o3d-cdhl — the measurement for one part-paid ledger document, from the facts the order and the invoice carry.
 *
 * `null` leaves the document exactly where it was before this existed: withheld and reported. `ALREADY_RECORDED`
 * means a shortfall is on the order and the ledger still agrees with it, which is the idempotent answer to a recheck.
 */
function measureSalesPartPayment(
  doc: WithheldOrderDoc,
  invoice: XeroInvoice,
  registrationVerdict: string,
): PartialRemovalMeasurement | 'ALREADY_RECORDED' | null {
  if (doc.totalForeign === undefined || doc.currency === undefined) return null
  const ledgerCurrency = xeroInvoiceCurrency(invoice)
  const measurement = measurePartialPaymentRemoval({
    orderCurrency: doc.currency,
    ledgerCurrency,
    orderTotal: doc.totalForeign as never,
    ledgerPaid: parseLedgerAmount(invoice.AmountPaid, ledgerCurrency),
    ledgerCredited: invoice.AmountCredited,
    alreadyRemoved: doc.paymentRemovedForeign as never,
    orderHasRefunds: doc.hasRefunds ?? true,
    paidFlagIsLedgerSourced: doc.unregisteredPaidAt == null,
    registrationVerdict,
  })
  if (measurement.kind === 'UNPROVEN') return null
  if (measurement.kind === 'AGREES') {
    return doc.paymentRemovedForeign != null && compareDecimal(doc.paymentRemovedForeign as never, 0) > 0 ? 'ALREADY_RECORDED' : null
  }
  return measurement
}

/**
 * The four passes, run over ONE slice of the delta.
 *
 * Lifted out of the poll body because an oversized window is no longer read whole: it is drained in
 * bounded chunks, each one processed and checkpointed before the next is read (o3d-zdh). Every pass
 * is idempotent, which is what makes both the chunk overlap and CURSOR_OVERLAP_MS free — the forward
 * passes only consider paidAt:null and the reversal passes only paidAt:not-null, so re-seeing an
 * invoice already reconciled does nothing.
 *
 * Errors are pushed onto `result` rather than thrown: the caller reads that to decide whether this
 * chunk may be checkpointed.
 */
/**
 * PAID DOCUMENTS WHOSE `FullyPaidOnDate` COULD NOT BE READ (ACC-H5 follow-up).
 *
 * A PAID document with a missing or unreadable settlement date is skipped (never stamped with an Invalid Date or "now"). The delta poll
 * only re-reads a document when Xero MODIFIES it, so a skip that is not remembered would never be revisited even once the date is readable.
 * The skipped Xero invoice ids are therefore kept in `xero_payment_date_pending` (per kind, one row per document, never evicted) and every
 * poll re-fetches them by id (`Invoices?IDs=`) and applies those whose date is now readable.
 *
 * REMEMBERING IS A CONDITION OF CHECKPOINTING. The write happens in the same pass as the skip, and a failed write is an ERROR on the poll
 * result, which holds the cursor for the chunk (the same rule as every other undone pass), so the document comes back through the delta
 * instead of being forgotten. The list is not capped: a cap that drops the oldest id is a silent loss of a payment. At most
 * PENDING_DATE_RETRY_BATCH documents are re-read per poll, least recently checked first, so a document that stays unreadable cannot starve
 * the others and the Xero allowance is bounded; the rest wait their turn.
 */
const PENDING_DATE_RETRY_BATCH = 200
type PendingKind = 'SALES' | 'BILL'

/** The Xero organisation this install is connected to, or null when none is. The remembered rows are scoped to it. */
async function connectedXeroTenantId(): Promise<string | null> {
  const token = await db.accountingToken.findUnique({ where: { connector: 'xero' }, select: { tenantId: true } })
  const tenantId = token?.tenantId
  return typeof tenantId === 'string' && tenantId.trim() !== '' ? tenantId : null
}

async function rememberUnreadablePaidDate(result: PollResult, kind: PendingKind, invoiceId: string | null | undefined): Promise<void> {
  if (!invoiceId) return
  try {
    const tenantId = await connectedXeroTenantId()
    if (tenantId === null) throw new Error('no Xero organisation is connected, so the document cannot be scoped to one')
    await db.xeroPaymentDatePending.upsert({
      where: { tenantId_kind_xeroInvoiceId: { tenantId, kind, xeroInvoiceId: invoiceId } },
      create: { tenantId, kind, xeroInvoiceId: invoiceId },
      update: {},
    })
  } catch (e) {
    result.errors.push(`Could not remember the PAID ${kind === 'SALES' ? 'invoice' : 'bill'} ${invoiceId} whose payment date is unreadable (so the poll position is held and it comes back): ${String(e)}`)
  }
}

/**
 * Re-fetch the least recently checked remembered documents of the CONNECTED organisation by id and apply the ones whose date has become readable.
 *
 * A row is deleted only when the response VERIFIES a state that makes the retry unnecessary: the document came back and is no longer PAID (the delta poll
 * handles whatever it became), or came back with a readable date and was applied. A document the response OMITS proves nothing (a paged, filtered or partial
 * answer looks the same as a deleted document), so it stays remembered and is asked again; so does one that came back still unreadable. Rows of another
 * organisation are never read, fetched or changed.
 */
async function retryUnreadablePaidDates(
  result: PollResult,
  windowStart: Date,
  ledgerObservedBefore: LedgerReadFence | null,
): Promise<void> {
  const tenantId = await connectedXeroTenantId()
  if (tenantId === null) return
  const pending = await db.xeroPaymentDatePending.findMany({
    // '' is a row written before the column existed: read as this organisation's.
    where: { tenantId: { in: [tenantId, ''] } },
    orderBy: [{ lastCheckedAt: { sort: 'asc', nulls: 'first' } }, { firstSeenAt: 'asc' }],
    take: PENDING_DATE_RETRY_BATCH,
    select: { tenantId: true, kind: true, xeroInvoiceId: true },
  })
  if (pending.length === 0) return
  const wanted = [...new Set(pending.map((row) => row.xeroInvoiceId))]

  const fetched = new Map<string, XeroInvoice>()
  for (let i = 0; i < wanted.length; i += WITHHELD_RECHECK_BATCH) {
    const batch = wanted.slice(i, i + WITHHELD_RECHECK_BATCH)
    const res = await xeroGet<XeroInvoicesResponse>(`Invoices?IDs=${batch.join(',')}`)
    if (!res.ok) {
      // Nothing is forgotten: they are asked again next poll.
      console.warn(`[xero] unreadable-paid-date retry could not read Xero: ${res.error ?? `HTTP ${res.status}`}`)
      return
    }
    for (const invoice of res.data?.Invoices ?? []) fetched.set(invoice.InvoiceID, invoice)
  }

  const stillUnreadable = (invoice: XeroInvoice): boolean => invoice.Status === 'PAID' && parseXeroDateOrNull(invoice.FullyPaidOnDate) === null
  const ready = [...fetched.values()].filter((invoice) => invoice.Status === 'PAID' && !stillUnreadable(invoice))
  if (ready.length > 0) {
    const errorsBefore = result.errors.length
    await processDeltaChunk(ready, result, { windowStart, ledgerObservedBefore })
    // A pass that errored may have left some of them undone: keep them all for the next poll.
    if (result.errors.length > errorsBefore) return
  }

  // Forget ONLY a document the response returned in a state that needs no retry (no longer PAID, or applied just now); an omitted or still-unreadable one stays.
  const forget = pending.filter((row) => { const invoice = fetched.get(row.xeroInvoiceId); return invoice !== undefined && !stillUnreadable(invoice) })
  const keep = pending.filter((row) => !forget.includes(row))
  for (const row of forget) await db.xeroPaymentDatePending.deleteMany({ where: { tenantId: row.tenantId, kind: row.kind, xeroInvoiceId: row.xeroInvoiceId } })
  const checkedAt = new Date()
  for (const row of keep) await db.xeroPaymentDatePending.updateMany({ where: { tenantId: row.tenantId, kind: row.kind, xeroInvoiceId: row.xeroInvoiceId }, data: { lastCheckedAt: checkedAt } })
}

/**
 * TWO TIMESTAMPS, NOT ONE (Codex round 4 #2).
 *
 * Round 3 handed `lastPollDate` to this function under the single name `windowStart` and used it for
 * two unrelated jobs. It is correct for one of them and badly wrong for the other:
 *
 *   windowStart          the DELTA window. "Has a WooCommerce refund been recorded since the last
 *                        poll?" is a question about the period this poll covers, and lastPollDate is
 *                        exactly that period's start.
 *   ledgerObservedBefore the instant XERO WAS ASKED. "Had this registration already posted when the
 *                        ledger gave us this answer?" is a question about the READ, and the read
 *                        happens at the END of the window, not the start. Fenced on lastPollDate,
 *                        EVERY registration that posted during the preceding fifteen minutes counted
 *                        as unreadable — and on a cold cursor the default window is TWENTY-FOUR
 *                        HOURS, so a full day of registrations was undecidable for no reason.
 *
 * AND IT IS THE DATABASE'S CLOCK, NOT THIS HOST'S (o3d-clxw round 4, merged as #634). This branch
 * originally passed `pollStartedAt` — a `new Date()` on whichever instance ran the poll — against a
 * `syncedAt` written by `new Date()` on whichever instance ran the sync processor. Two free-running
 * clocks, and one skew direction clears paidAt over a payment still in flight. `LedgerReadFence` is
 * branded so only `databaseLedgerFence` can mint one, from a `SELECT clock_timestamp()` taken
 * immediately BEFORE the ledger was asked; a plain `Date` no longer type-checks here, which is the
 * point. NULL means the database clock could not be read, and then nothing this poll saw can be
 * ordered against anything — every registration withholds.
 */
async function processDeltaChunk(
  changed: XeroInvoice[],
  result: PollResult,
  { windowStart, ledgerObservedBefore, withheldMode = { recheck: false } }: {
    windowStart: Date
    /** Database-measured instant the ledger was asked; null = nothing this read can decide. */
    ledgerObservedBefore: LedgerReadFence | null
    /** Set by the withheld-recheck pass so it can tell "still withheld" from "resolved". */
    withheldMode?: WithheldSignalMode
  },
): Promise<void> {
  const paidSalesIds = idsWhere(changed, 'ACCREC', ['PAID'])
  // NOT `idsWhere(..., ['AUTHORISED', 'VOIDED'])` any more (o3d-clxw). AUTHORISED means "approved and
  // not fully paid", which a bill carrying a real PART payment satisfies — reading it as a removal
  // cleared paidAt over money that had already left the bank. partitionPaymentReversals asks the
  // payload what the ledger HOLDS, and withholds the verdict when it cannot tell.
  //
  // AND ITS `zeroPaid` BUCKET IS NOT A VERDICT EITHER (round 3). Only `voided` clears paidAt on the
  // strength of the ledger alone; a zero has to be put to the registration reading below, because a
  // payment IMS posted seconds ago reads exactly like one that was taken away.
  const salesReversal = partitionPaymentReversals(changed, 'ACCREC')
  const voidedSalesIds = salesReversal.voided
  // Unpaid-invoice deferral: an unpaid order Group A1 deferred FROM its invoice holds that deferral in Unearned Revenue, and
  // a VOIDED invoice took its Sales credit back. Record the unwind the daily batch owes (idempotent; only INVOICE-basis
  // orders are ever marked, and paid orders keep the reversal handling below). A failed write is an error on this chunk,
  // so it is not checkpointed and the void is seen again on the next poll.
  if (voidedSalesIds.size > 0) {
    try {
      await markInvoiceBasisDeferralUnwindOwed(db, { accountingInvoiceIds: [...voidedSalesIds] }, 'INVOICE_VOIDED')
    } catch (error) {
      result.errors.push(`Recording the deferral unwind owed for voided invoice(s) failed: ${String(error)}`)
      // Its own alert as well as the chunk error: a write that keeps failing would otherwise only show as a cursor that
      // does not move. Best effort; a failure to log changes nothing about the retry.
      await logActivity({
        entityType: 'SYSTEM',
        action: 'invoice_basis_unwind_mark_failed',
        tag: 'accounting',
        level: 'ERROR',
        description: `Xero reported ${voidedSalesIds.size} sales invoice(s) VOIDED, but IMS could not record the revenue-deferral unwind they may owe (${String(error)}). The poll repeats it; if this persists, Unearned Revenue holds deferrals whose invoices are gone (see the accounting check invoice_basis_deferral_stranded).`,
        metadata: { voidedInvoiceIds: [...voidedSalesIds].slice(0, 50) },
      }).catch(() => { /* logging must never change the poll */ })
    }
  }
  const paidBillIds = idsWhere(changed, 'ACCPAY', ['PAID'])
  const billReversal = partitionPaymentReversals(changed, 'ACCPAY')
  const invoiceById = new Map(changed.map((i) => [i.InvoiceID, i]))

  // --- Whose payment is gone? (o3d-clxw round 2) ---
  //
  // Read BEFORE either reversal pass, because its answer decides which documents those passes act on.
  // A read that throws leaves the reading empty, which is round 1's behaviour exactly — every withheld
  // document stays withheld — and pushes an error, so the chunk is not checkpointed and the question is
  // asked again next poll rather than silently answered "no".
  const billZeroPaidIds = new Set(billReversal.zeroPaid.map((i) => i.InvoiceID))
  const billCandidateInvoices = new Map(
    [...billReversal.zeroPaid, ...billReversal.partPaid, ...billReversal.unverifiable].map((i) => [i.InvoiceID, i]),
  )
  let billResidual = emptyResidual<WithheldBillDoc>()
  try {
    const candidateBills = billCandidateInvoices.size === 0 ? [] : await db.purchaseInvoice.findMany({
      where: { accountingInvoiceId: { in: [...billCandidateInvoices.keys()] }, paidAt: { not: null } },
      select: { id: true, accountingInvoiceId: true, poId: true, po: { select: { reference: true, status: true } } },
    })
    billResidual = await readResidualVerdicts(
      candidateBills, billCandidateInvoices, billZeroPaidIds, 'BILL_PAYMENT', 'PurchaseInvoice', ledgerObservedBefore,
    )
  } catch (e) {
    result.errors.push(`Bills registered-payment reading error: ${String(e)}`)
  }

  const salesZeroPaidIds = new Set(salesReversal.zeroPaid.map((i) => i.InvoiceID))
  const salesCandidateInvoices = new Map(
    [...salesReversal.zeroPaid, ...salesReversal.partPaid, ...salesReversal.unverifiable].map((i) => [i.InvoiceID, i]),
  )
  let salesResidual = emptyResidual<WithheldOrderDoc>()
  try {
    salesResidual = await readSalesResidualVerdicts(
      salesCandidateInvoices, salesZeroPaidIds, ledgerObservedBefore,
    )
  } catch (e) {
    result.errors.push(`Sales registered-payment reading error: ${String(e)}`)
  }

  // THREE WAYS INTO THE REVERSAL PASSES, AND ONLY ONE OF THEM NEEDS NO EVIDENCE FROM IMS:
  //
  //   voided             the ledger settles it alone — Xero refuses a payment against a voided invoice.
  //   zeroPaidReversed   the ledger read zero AND no registration of ours is unaccounted for.
  //   provenGone         the ledger still holds money, but our own payment id is absent from its list.
  //
  // A zero-paid invoice with an in-flight registration is in NONE of them, which is the round 3 fix:
  // it is withheld and reported instead of clearing paidAt over a payment that may be about to land.
  const reversedSalesIds = new Set([
    ...salesReversal.voided, ...salesResidual.zeroPaidReversed, ...salesResidual.provenGone.keys(),
  ])
  const reversedBillIds = new Set([
    ...billReversal.voided, ...billResidual.zeroPaidReversed, ...billResidual.provenGone.keys(),
  ])

  // --- Sales invoices (manual orders only — no shopping connector link) ---
  try {
    // Bounded by the delta rather than by history. This used to load EVERY unpaid order with an
    // invoice id and intersect client-side; now Xero has already told us which invoices moved.
    const unpaidManualOrders = paidSalesIds.size === 0 ? [] : await db.salesOrder.findMany({
      where: {
        accountingInvoiceId: { in: [...paidSalesIds] },
        paidAt: null,
        refundStatus: { not: 'FULL' }, // a fully refunded order must not be revived as paid
        shoppingLinks: { none: {} }, // Shopping orders get payment status from their channel
      },
      select: { id: true, accountingInvoiceId: true, orderNumber: true, externalOrderNumber: true, status: true },
    })

    for (const order of unpaidManualOrders) {
      const paidInvoice = order.accountingInvoiceId ? invoiceById.get(order.accountingInvoiceId) : undefined
      // ACC-H5: Xero's `/Date(ms)/` form is an Invalid Date to `new Date()`, and a missing date used to
      // become "now". Neither may stamp a payment: skip with a logged reason (the cursor is NOT held —
      // an error here would stall the poll forever on one bad document; the reconcile sweep reports
      // the still-unpaid document for a human).
      const paidDate = parseXeroDateOrNull(paidInvoice?.FullyPaidOnDate)
      if (!paidDate) {
        await logActivity({
          entityType: 'SALES_ORDER',
          entityId: order.id,
          action: 'payment_date_unreadable',
          tag: 'sync',
          level: 'WARNING',
          description: `Xero reports the invoice for order ${order.orderNumber ?? order.externalOrderNumber} PAID but its FullyPaidOnDate is missing or unparseable; paidAt was NOT set. It is re-read by id on every poll and applied once the date is readable (the payment reconcile sweep also lists it).`,
          resolveUser: false,
        })
        await rememberUnreadablePaidDate(result, 'SALES', order.accountingInvoiceId)
        continue
      }

      // TWO independent guarded writes, not one, so a concurrent lifecycle move can neither drop the
      // payment nor be overwritten (o3d-2s8, Codex review of #496).
      //
      // 1) Record the payment. Guarded on the SAME invariants the candidate query used (still unpaid,
      //    not fully refunded), re-checked at WRITE time — a full refund committing after selection
      //    must not be revived, and this captures the payment regardless of any status change, so a
      //    concurrent PENDING_PAYMENT→ON_HOLD/PROCESSING cannot make us silently lose a real payment.
      const paid = await db.$transaction(async (tx) => {
      const res = await tx.salesOrder.updateMany({
        where: { id: order.id, paidAt: null, refundStatus: { not: 'FULL' } },
        // o3d-psrx r2: NULL — THIS is the ledger-sourced paid flag, and it is the one population
        // `NOTHING_REGISTERED` is genuinely a reversal for. Xero reported the invoice PAID; if Xero
        // later reports zero, the payment really has been taken away and clearing `paidAt` is the
        // whole purpose of the reversal pass. Written explicitly so the provenance can never be
        // inherited from an earlier non-ledger write.
        data: { paidAt: paidDate, unregisteredPaidAt: null },
      })
      if (res.count > 0) await recordPaidStateChange(tx, { orderId: order.id, previousPaidAt: null, paidAt: paidDate, source: 'payment-poller' })
      return res
      })

      if (paid.count === 0) continue // already paid, or fully refunded since selection — nothing to do

      // 2) Advance the lifecycle ONLY if it is still waiting for payment, as an atomic conditional
      //    transition. The refund invariant is re-checked HERE too, not just on the payment write: a
      //    full refund can commit between the two writes (leaving status PENDING_PAYMENT), and
      //    advancing + allocating a fully-refunded order violates the invariant. Allocation follows
      //    only when the transition took, so a concurrent cancel/hold/refund is never overwritten.
      const advanced = await db.salesOrder.updateMany({
        where: { id: order.id, status: 'PENDING_PAYMENT', paidAt: { not: null }, refundStatus: { not: 'FULL' } },
        data: { status: 'PROCESSING' },
      })
      if (advanced.count === 1) {
        try {
          const { autoAllocateOrder } = await import('@/app/actions/allocation')
          await autoAllocateOrder(order.id, { internalBypassToken: INTERNAL_ACTION_BYPASS })
        } catch { /* Non-critical */ }
      }

      result.salesPaid++
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: order.id,
        action: 'payment_detected',
        tag: 'sync',
        level: 'INFO',
        description: `Payment detected via Xero for order ${order.orderNumber ?? order.externalOrderNumber}`,
        resolveUser: false,
      })
    }
  } catch (e) {
    result.errors.push(`Sales polling error: ${String(e)}`)
  }

  // --- Sales payment reversals (audit-M-acct #3, WC-inclusion 6oyu.6) ---
  // The forward poll only marks unpaid→paid. If an invoice IMS thinks is paid is
  // no longer PAID in Xero — payment reversed/deleted (back to AUTHORISED), an
  // amendment that voided the payment (AUTHORISED), or the invoice VOIDED — clear
  // paidAt so IMS stops showing it paid. Status is NOT auto-reverted (an order may
  // already be picking/shipped); a WARNING + admin notification carrying the current
  // status flags it.
  // 6oyu.6: WooCommerce-linked orders (the bulk of volume) are now INCLUDED — a
  // reversed payment / chargeback on a WC order must clear paidAt and unwind revenue
  // too. The WC refund webhook stays authoritative: handleDetectedReversal's
  // hasWooCommerceRefund dedup guard defers to any existing WC-side refund so the
  // poller never double-reverses an order the refund path already handled.
  // NOTE: still ordered after the forward pass, but the hazard that note describes is now gone at
  // the source: both passes read ONE snapshot, in which a pay-then-reverse invoice holds exactly
  // one current status (AUTHORISED) and so cannot appear in the paid set at all.
  try {
    // Bounded by the delta: ask only about orders whose invoice actually regressed. The old query
    // loaded every order ever paid on every run to intersect client-side.
    const paidOrders = reversedSalesIds.size === 0 ? [] : await db.salesOrder.findMany({
      where: {
        accountingInvoiceId: { in: [...reversedSalesIds] },
        paidAt: { not: null },
      },
      // `unregisteredPaidAt` is selected here as well as on the residual read above. It is not consumed
      // on this line — the verdict was already reached — and that is exactly why it is selected: the
      // rule policed by tests/accounting/paid-provenance-readers.test.ts is "a read that requires
      // `paidAt: { not: null }` inside a file that decides reversals carries the provenance", with no
      // exceptions for reads that happen not to need it today. An exception is a hole the next reader
      // walks through, which is the shape of the defect this round exists to close.
      select: { id: true, accountingInvoiceId: true, orderNumber: true, externalOrderNumber: true, status: true, revenueDeferredDate: true, revenueDeferralBasis: true, unregisteredPaidAt: true },
    })
    if (paidOrders.length > 0) {
      for (const order of detectPaymentReversals(paidOrders, reversedSalesIds)) {
        // A VOIDED invoice has already had its AR/revenue reversed by Xero, so a
        // separate credit note would double-reverse — only auto-chargeback an
        // AUTHORISED payment removal where the invoice is still live (Codex P2).
        const invoiceVoided = order.accountingInvoiceId != null && voidedSalesIds.has(order.accountingInvoiceId)
        // A reversal PROVED by the payment's identity rather than by a zero balance (o3d-clxw r2). The
        // invoice still carries a payment — somebody else's, or an amount Xero did not state — so the
        // revenue unwind is suppressed: a chargeback credit note reverses the WHOLE recognised revenue,
        // and against an invoice the ledger is still holding money for that over-reverses. This is
        // round 1's rule kept intact, not relaxed: no automatic chargeback while the ledger holds a
        // payment. paidAt is still cleared, because the payment IMS recorded is genuinely gone.
        const registeredPaymentGone = order.accountingInvoiceId != null
          && salesResidual.provenGone.has(order.accountingInvoiceId)
        const { outcome, error } = await handleDetectedReversal(order, {
          invoiceVoided,
          ledgerStillHoldsPayment: registeredPaymentGone,
        }, {
          // Dedup (window-scoped): a WC-side refund (SalesOrderRefund carrying the WC
          // externalRefundId) recorded within THIS poll window means the WC refund
          // webhook already owns the revenue reversal — skip the redundant chargeback
          // and log quietly. Window-scoped so a HISTORIC partial refund never
          // permanently suppresses a genuine later reversal, and a no-op for manual
          // orders (which never have an externalRefundId), leaving that path unchanged.
          wasHandledByRecentWcRefund: async (orderId) => {
            const wcRefund = await db.salesOrderRefund.findFirst({
              where: { orderId, externalRefundId: { not: null }, createdAt: { gte: windowStart }, deletedAt: null },
              select: { id: true },
            })
            return wcRefund != null
          },
          // scjz.71: a reversed payment on a revenue-POSTED order is a chargeback —
          // raise a revenue-only credit note that reverses recognised revenue against
          // AR (COGS kept as a loss, no restock). raiseChargebackForReversedOrder is
          // idempotent (one chargeback per order) and refuses orders with any prior
          // refund — the authoritative guard against a double credit note even if the
          // window check races a WC refund. Dynamic import breaks the lib→action cycle.
          raiseChargeback: (orderId) => raiseChargebackWithRemovalWithdrawal(orderId, order.orderNumber ?? order.externalOrderNumber ?? orderId),
          // paidAt is reconciled unconditionally on a genuine regression (payment is
          // gone in Xero; the WC refund path does NOT clear paidAt), but ONLY after any
          // required chargeback succeeded — a failed chargeback holds paidAt so the
          // order stays in the next poll's paidOrders window and the reversal is
          // re-attempted (Codex P1) rather than left unpaid-and-unreversed.
          //
          // Codex r10 #1: this is also why it runs LAST of the closing effects. `paidOrders` above
          // selects on `paidAt: { not: null }`, so this write is the one that takes the order out of
          // every future poll — the alert and the audit entry are landed first, while re-detection is
          // still possible.
          clearPaidAt: (orderId, clearCtx) => clearPaidAtForDetectedReversal(orderId, clearCtx, windowStart),
          notifyNeedsAttention: reversalNotifier(registeredPaymentGone, windowStart),
          logReversalDetected: (o, { wcHandled, chargebackManualReason }) => logActivity({
            entityType: 'SALES_ORDER',
            entityId: o.id,
            action: 'payment_reversal_detected',
            tag: 'sync',
            level: 'WARNING',
            // o3d-w00 (Codex r8 #3): a reversal whose revenue unwind was REFUSED is not a clean one, and
            // the audit entry is the durable record that it is outstanding — the payment really is gone
            // but no credit note exists, and no poll will make one.
            //
            // Codex r10 #1: written BEFORE paidAt is cleared, since clearing it is what retires the
            // order from the poller's window — so it states the clear as the step that follows, not as
            // one that already happened. An entry with no matching clear is a run that did not finish,
            // and the next poll repeats the whole decision.
            description: withLedgerCheck((chargebackManualReason
              ? `Payment no longer present in Xero for order ${o.orderNumber ?? o.externalOrderNumber} (status: ${o.status}) — clearing paidAt, but the revenue unwind was REFUSED and no credit note has been raised: ${chargebackManualReason} Raise the credit note manually, or fix the tax mapping and re-run the poller.`
              : wcHandled
                ? `Payment reversed in Xero for order ${o.orderNumber ?? o.externalOrderNumber} (status: ${o.status}) — a WooCommerce refund in this window already reversed revenue (no duplicate credit note raised); clearing paidAt. Verify the WC refund fully covers the reversal and whether the order status should revert.`
                : `Payment no longer present in Xero for order ${o.orderNumber ?? o.externalOrderNumber} (status: ${o.status}) — clearing paidAt. Review whether the order status should revert.`)
              + (registeredPaymentGone
                ? ` The payment IMS registered (${salesResidual.provenGone.get(o.accountingInvoiceId ?? '')?.paymentIds.join(', ')}) is no longer among the payments Xero lists on this invoice, but the invoice still carries another payment or an amount Xero did not state — so NO chargeback credit note was raised automatically. Unwind revenue by hand if that is what the removal means.`
                : '')),
            resolveUser: false,
          }),
        })
        if (outcome === 'reversed') {
          result.salesReversed++
        } else if (outcome === 'chargeback-manual') {
          // Payment truth is already reconciled and finance already alerted; surfacing it as a run
          // error as well keeps the cursor gate (errors.length === 0) from advancing past an order
          // whose revenue is still recognised.
          result.salesReversed++
          result.errors.push(`Chargeback for order ${order.orderNumber ?? order.id} needs manual handling: ${error}`)
        } else if (outcome === 'chargeback-failed') {
          result.errors.push(`Chargeback for order ${order.orderNumber ?? order.id} failed: ${error}`)
        } else if (outcome === 'reversal-incomplete') {
          // o3d-w00 (Codex r9 #4): the decision was made and every effect attempted, but at least one
          // (paidAt, alert, audit) did not land. NOT counted as reversed, and reported so the cursor
          // gate holds — a failed paidAt clear leaves the order in the next poll's window, and a lost
          // alert is the one thing nobody would otherwise find out about.
          result.errors.push(`Payment reversal for order ${order.orderNumber ?? order.id} was not completed: ${error}`)
        }
      }
    }
  } catch (e) {
    result.errors.push(`Sales reversal polling error: ${String(e)}`)
  }

  // o3d-cdhl: a part payment whose shortfall is a MEASURED removal is recorded on the order and reported once, in its own pass so a
  // failure here cannot hold back the reversals above or the withheld reporting below. An invoice that reads PAID again clears any
  // shortfall recorded before.
  try {
    await reconcilePartialRemovals(salesResidual, result)
    await restorePaidAgainOrders(new Map(changed.filter((i) => i.Type === 'ACCREC' && i.Status === 'PAID').map((i) => [i.InvoiceID, i])), result)
  } catch (e) {
    result.errors.push(`Partial payment reconciliation error: ${String(e)}`)
  }

  // Reported in its own pass so a reporting failure cannot lose a reversal that DID reconcile, and a
  // reversal pass that threw still leaves the withheld ones described.
  try {
    await signalWithheldSalesReversals(salesResidual, result, withheldMode)
  } catch (e) {
    result.errors.push(`Sales withheld-reversal reporting error: ${String(e)}`)
  }

  // --- Purchase bills (all POs) ---
  try {
    const unpaidBills = paidBillIds.size === 0 ? [] : await db.purchaseInvoice.findMany({
      where: {
        accountingInvoiceId: { in: [...paidBillIds] },
        paidAt: null,
      },
      select: { id: true, accountingInvoiceId: true, poId: true, po: { select: { reference: true } } },
    })

    for (const bill of unpaidBills) {
      const paidInvoice = bill.accountingInvoiceId ? invoiceById.get(bill.accountingInvoiceId) : undefined
      // ACC-H5: Xero's `/Date(ms)/` form is an Invalid Date to `new Date()`, and a missing date used to
      // become "now". Neither may stamp a payment: skip with a logged reason (the cursor is NOT held —
      // an error here would stall the poll forever on one bad document; the reconcile sweep reports
      // the still-unpaid document for a human).
      const paidDate = parseXeroDateOrNull(paidInvoice?.FullyPaidOnDate)
      if (!paidDate) {
        await logActivity({
          entityType: 'PURCHASE_ORDER',
          entityId: bill.poId,
          action: 'bill_payment_date_unreadable',
          tag: 'sync',
          level: 'WARNING',
          description: `Xero reports the bill for PO ${bill.po.reference} PAID but its FullyPaidOnDate is missing or unparseable; paidAt was NOT set. It is re-read by id on every poll and applied once the date is readable (the payment reconcile sweep also lists it).`,
          resolveUser: false,
        })
        await rememberUnreadablePaidDate(result, 'BILL', bill.accountingInvoiceId)
        continue
      }

      await db.purchaseInvoice.update({
        where: { id: bill.id },
        data: { paidAt: paidDate },
      })

      result.billsPaid++
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: bill.poId,
        action: 'bill_payment_detected',
        tag: 'sync',
        level: 'INFO',
        description: `Bill payment detected via Xero for PO ${bill.po.reference}`,
        resolveUser: false,
      })
    }
  } catch (e) {
    result.errors.push(`Bills polling error: ${String(e)}`)
  }

  // --- Purchase bill payment reversals (audit-M-acct #3) ---
  try {
    const paidBills = reversedBillIds.size === 0 ? [] : await db.purchaseInvoice.findMany({
      where: { accountingInvoiceId: { in: [...reversedBillIds] }, paidAt: { not: null } },
      select: { id: true, accountingInvoiceId: true, poId: true, po: { select: { reference: true, status: true } } },
    })
    if (paidBills.length > 0) {
      for (const bill of detectPaymentReversals(paidBills, reversedBillIds)) {
        // THE STATUS THE LEDGER ACTUALLY REPORTED, handed on verbatim (Codex round 8).
        //
        // `reversedBillIds` is `AUTHORISED` ∪ `VOIDED`, and AUTHORISED is Xero's status for an
        // APPROVED BILL THAT IS NOT FULLY PAID — a part payment, or a payment of ours that has not
        // posted yet, reads identically to a removal. Selecting a bill into this loop is therefore not
        // an observation that the payment is gone, and rounds 3–7 treated it as one. The candidate
        // query is deliberately left wide, because an AUTHORISED bill IMS holds paid still needs
        // REPORTING; what narrows is the destructive path, and it narrows inside
        // retireBillPaymentRegistrationsReversedInLedger where no caller can skip it.
        //
        // No classification happens here. The poller passes a fact; the domain module decides what it
        // proves — the sibling branch's amount/identity reading widens that same decision in one place
        // rather than adding a second answer at this call site.
        const ledgerStatus = (bill.accountingInvoiceId ? invoiceById.get(bill.accountingInvoiceId)?.Status : null) ?? null

        // AND WHICH CLASSIFIER BUCKET PUT IT HERE (o3d-m5qk). Round 8 said an AUTHORISED bill "is not
        // decidable from anything this branch reads" and that the widening belonged to the sibling's
        // classifier, "handed in here as further admissible proofs". That classifier is now merged and
        // is what built `reversedBillIds`, so this names the bucket instead of leaving the retirement
        // to re-decide from a status that cannot see it. Nothing is re-derived: these are the same two
        // sets the loop is iterating over.
        //
        // Without this the two answers collide in the WORST direction for the operator: a bill whose
        // supplier payment really was deleted — proved, by the ledger's own payment list — would be
        // reported as REVERSAL_UNPROVEN for ever, its posted registration never retired, and every
        // future Mark Paid on it refused.
        const invoiceKey = bill.accountingInvoiceId ?? ''
        const classifierProof: LedgerClassifierProof | null =
          billResidual.provenGone.has(invoiceKey)
            ? 'REGISTERED_PAYMENT_ABSENT'
            : billResidual.zeroPaidReversed.has(invoiceKey)
              ? 'ZERO_PAID_REGISTRATIONS_ACCOUNTED'
              : null

        // THE ONE PLACE THAT CAN RETIRE A POSTED REGISTRATION (Codex round 3 #1).
        //
        // markBillPaid used to call a SYNCED BILL_PAYMENT row "stale" from its status alone, which is
        // an inference about Xero made without reading Xero — and a slow worker that posted and then
        // wrote SYNCED looked identical to a payment the ledger had thrown away. Here it is not an
        // inference: this pass has read the bill back and the ledger has VOIDED it, which Xero does
        // not permit while any payment is attached. Recording that against the row, in the SAME
        // transaction that clears paidAt, is what lets markBillPaid refuse everything it cannot prove
        // without stranding the ordinary reversal-then-re-pay flow.
        //
        // ROUND 8 IS WHAT MAKES THAT SENTENCE TRUE. Rounds 3–7 wrote "found it no longer PAID", and
        // "no longer PAID" is AUTHORISED as well as VOIDED — a part-paid bill, or one whose payment
        // IMS has queued and not yet posted. Both walked into this transaction and had their
        // registrations cancelled and paidAt cleared. The proof gate now lives inside the retirement.
        //
        // `ledgerObservedBefore` is the instant Xero was asked (see processDeltaChunk), so a row that
        // synced before it had certainly posted by the time Xero answered. One synced later may have
        // created a payment this read never saw.
        //
        // AND IF THERE IS ONE, THE WHOLE VERDICT IS WITHHELD (Codex round 4 #2). Round 3 cleared
        // paidAt regardless and simply left such a row alone. That looks conservative and is the
        // opposite: clearing paidAt removes the bill from `paidAt: { not: null }`, which is the ONLY
        // query that ever produces another reversal observation for it, so the row could never be
        // decided again — permanently stranded, and permanently refusing Mark Paid, on the strength
        // of an observation nobody recorded.
        //
        // Holding paidAt keeps the bill inside every set that will look at it again: this pass, on
        // the next appearance of the invoice in the delta (by which time the row's syncedAt IS before
        // the read and the retirement completes on its own), and the daily reconcile, where a bill
        // IMS holds paid whose Xero invoice is not PAID is already reported as a suspect advance.
        //
        // It also happens to be the truthful answer more often than not: the undecidable case is a
        // registration that finished DURING the read, and if it posted, the bill really is paid.
        const outcome = await db.$transaction(async (tx) => {
          const verdict = await retireBillPaymentRegistrationsReversedInLedger(tx, {
            connector: XERO_CONNECTOR,
            invoiceId: bill.id,
            ledgerStatus,
            classifierProof,
            ledgerObservedBefore,
          })
          // The clear is written only on a decided verdict, and inside the same transaction as the
          // retirement it is justified by — neither may commit without the other.
          if (verdict.decided) {
            await tx.purchaseInvoice.update({ where: { id: bill.id }, data: { paidAt: null } })
          }
          return verdict
        })

        if (!outcome.decided) {
          // ONE OUTCOME, TWO CAUSES, and they are told apart in the words rather than in the counter.
          // `billReversalsWithheld` stays a single number — "we would have cleared paidAt and did not"
          // is one fact an operator watches, and splitting it per cause would hide it — but the two
          // causes ask for different things, so the description and the metadata name which one it is.
          result.billReversalsWithheld++
          const description = outcome.withheld === 'REVERSAL_UNPROVEN'
            // Round 8. The bill is not fully paid in Xero and that is ALL this read establishes.
            ? `Xero reports the bill for PO ${bill.po.reference} (PO status: ${bill.po.status}) as `
              + `${outcome.ledgerStatus ?? 'a status IMS could not read'} — approved and NOT FULLY PAID — `
              + `which IMS cannot tell apart from a genuine PART payment, or from a payment of its own `
              + `that has not reached Xero yet. Only a VOIDED invoice proves a payment was removed on `
              + `its own, because Xero requires every payment to be released before an invoice can be `
              + `voided. So nothing was retired and the bill is LEFT MARKED PAID: clearing paidAt would `
              + `re-arm Mark Paid over a supplier payment that may already have been made, and pressing `
              + `it would pay the supplier a second time — there is no idempotency key on that path to `
              + `refuse it. Open the bill in Xero: if the balance is a part payment, settle it or `
              + `correct the bill total in IMS; if the payment really was removed, cancel the bill's `
              + `payment sync entry by hand and mark the bill paid again.`
            // Round 4 #2. The reversal IS proved; it is IMS's own registrations the read cannot cover.
            : `Bill payment appears to be no longer present in Xero for PO ${bill.po.reference} `
              + `(PO status: ${bill.po.status}), but ${outcome.undecided.length} posted payment `
              + `registration(s) finished AFTER this Xero read was taken, so the read cannot say `
              + `whether the payment they created is gone. The bill is LEFT MARKED PAID rather than `
              + `re-armed for payment — clearing it would invite a second supplier payment on top of `
              + `one that may exist. IMS will decide this by itself on the next Xero read that covers `
              + `those registrations; if it never does, open the bill in Xero and either settle it or `
              + `cancel sync entr${outcome.undecided.length === 1 ? 'y' : 'ies'} `
              + `${outcome.undecided.join(', ')} by hand.`
          await logActivity({
            entityType: 'PURCHASE_ORDER',
            entityId: bill.poId,
            action: 'bill_payment_reversal_withheld',
            tag: 'sync',
            level: 'WARNING',
            description,
            metadata: {
              invoiceId: bill.id,
              reference: bill.po.reference,
              withheld: outcome.withheld,
              ledgerStatus,
              undecidedSyncLogIds: outcome.withheld === 'REGISTRATION_UNDECIDED' ? outcome.undecided : [],
              // Null when the database clock could not be read — the case where NOTHING is decidable.
              ledgerObservedBefore: ledgerObservedBefore?.databaseClock.toISOString() ?? null,
            },
            resolveUser: false,
          })
          continue
        }

        result.billsReversed++
        await logActivity({
          entityType: 'PURCHASE_ORDER',
          entityId: bill.poId,
          action: 'bill_payment_reversal_detected',
          tag: 'sync',
          level: 'WARNING',
          description: `Bill invoice VOIDED in Xero for PO ${bill.po.reference} (PO status: ${bill.po.status}), so the payment it held has been released — cleared paidAt`
            + (outcome.retired > 0
              ? ` and retired ${outcome.retired} posted payment registration(s), so the bill can be marked paid again.`
              : `. There was no posted payment registration to retire — if marking this bill paid again is refused, the entry named by the refusal must be reconciled in Xero and cancelled by hand.`)
            + (billResidual.provenGone.has(bill.accountingInvoiceId ?? '')
              // Named, because this is the case an amount reading calls a part payment: the ledger is
              // still holding money against this bill — just not ours.
              ? ` The payment IMS registered (${billResidual.provenGone.get(bill.accountingInvoiceId ?? '')?.paymentIds.join(', ')}) is no longer among the payments Xero lists on this invoice, though the invoice still shows ${ledgerAmountText(invoiceById.get(bill.accountingInvoiceId ?? ''), 'AmountPaid')} paid — that residual payment is somebody else's, not the one IMS made.`
              : ''),
          resolveUser: false,
        })
      }
    }
  } catch (e) {
    result.errors.push(`Bills reversal polling error: ${String(e)}`)
  }

  try {
    await signalWithheldBillReversals(billResidual, result, withheldMode)
  } catch (e) {
    result.errors.push(`Bills withheld-reversal reporting error: ${String(e)}`)
  }
}

// ---------------------------------------------------------------------------
// A WITHHELD VERDICT IS A QUESTION THAT MUST BE ASKED AGAIN (o3d-clxw round 4)
//
// The lifecycle this poll drives — the markers, the round robin, the timer, the closures — MOVED to
// lib/domain/accounting/withheld-reversal-markers.ts in o3d-psrx r4 (Codex HIGH / o3d-a6i2). It was
// never Xero-shaped: the work item is an activity row and the only Xero-specific part is the read-by-id
// below. A poller with no equivalent checkpoints past a reversal it withheld while a registration
// was merely in flight and never asks again. Everything the round-4 through round-6 notes
// argue for is in that module, unchanged; what is left here is Xero's read.
// ---------------------------------------------------------------------------

/** Whose markers this poller owns. It is also the connector that wrote every marker predating the key. */
const XERO_MARKER_SCOPE = { connector: 'xero', legacyOwner: true } as const

/**
 * Go back and re-ask every withheld reversal that has rested long enough.
 *
 * Reads the invoices by ID rather than waiting for them to re-enter the delta — the whole point is
 * that they never will. The answer is then produced by exactly the same passes the delta uses, with a
 * fresh database fence, so a recheck cannot reach a verdict the delta would not have reached.
 */
async function recheckWithheldReversals(
  result: PollResult,
  windowStart: Date,
  fetchInvoices: (path: string) => Promise<{ ok: boolean; data?: XeroInvoicesResponse; error?: string; status?: number }>,
): Promise<void> {
  // NO AGE BOUND (o3d-psrx r5, Codex HIGH 2). Every still-open marker is scanned, however old: an
  // outage longer than any horizon is exactly when a withheld reversal must not be dropped, and the
  // page is bounded by DOCUMENTS rather than by time. See the module note in withheld-reversal-markers.
  const { open: openMarkers, closed: closureMarkers } = await openWithheldDocuments(XERO_MARKER_SCOPE)

  const due = dueWithheldMarkers(openMarkers, closureMarkers, Date.now())
  if (due.length === 0) return
  result.withheldRechecked += due.length

  const poIds = due.filter((m) => m.entityType === 'PURCHASE_ORDER').map((m) => m.entityId)
  const soIds = due.filter((m) => m.entityType === 'SALES_ORDER').map((m) => m.entityId)

  // Only documents IMS STILL holds as paid have a disagreement left to settle. One PO can carry more
  // than one bill, which is why the bill side is keyed by poId and may map to several invoices.
  const bills = poIds.length === 0 ? [] : await db.purchaseInvoice.findMany({
    where: { poId: { in: poIds }, paidAt: { not: null }, accountingInvoiceId: { not: null } },
    select: { poId: true, accountingInvoiceId: true },
  })
  const orders = soIds.length === 0 ? [] : await db.salesOrder.findMany({
    where: { id: { in: soIds }, paidAt: { not: null }, accountingInvoiceId: { not: null } },
    // See the note on the reversal pass's own select: no exceptions to the provenance rule inside a
    // file that decides reversals, including for a read that only needs the invoice ids today.
    select: { id: true, accountingInvoiceId: true, unregisteredPaidAt: true },
  })

  const invoiceIdsByEntity = new Map<string, string[]>()
  const add = (key: string, invoiceId: string | null): void => {
    if (!invoiceId) return
    invoiceIdsByEntity.set(key, [...(invoiceIdsByEntity.get(key) ?? []), invoiceId])
  }
  for (const bill of bills) add(withheldEntityKey('PURCHASE_ORDER', bill.poId), bill.accountingInvoiceId)
  for (const order of orders) add(withheldEntityKey('SALES_ORDER', order.id), order.accountingInvoiceId)

  const wanted = [...new Set([...invoiceIdsByEntity.values()].flat())]
  const fetched = new Map<string, XeroInvoice>()
  // The fence is read BEFORE the ledger request goes out, and one fence covers every batch: a fence
  // EARLIER than the read it guards only ever decides FEWER registrations, which is the safe side.
  const ledgerObservedBefore = await readDatabaseLedgerFence()
  for (let i = 0; i < wanted.length; i += WITHHELD_RECHECK_BATCH) {
    const batch = wanted.slice(i, i + WITHHELD_RECHECK_BATCH)
    const res = await fetchInvoices(`Invoices?IDs=${batch.join(',')}`)
    if (!res.ok) {
      // Nothing is closed and nothing is deferred: every due document keeps the marker it already
      // has, so the whole page is still due on the next poll.
      result.errors.push(`Withheld-reversal recheck could not read Xero: ${res.error ?? `HTTP ${res.status}`}`)
      return
    }
    for (const invoice of res.data?.Invoices ?? []) fetched.set(invoice.InvoiceID, invoice)
  }

  const stillWithheld = new Set<string>()
  // WHAT THE DECISION PASS COULD NOT ANSWER MUST NOT BE READ AS AN ANSWER (round 5, finding 2).
  //
  // `stillWithheld` is positive evidence of one thing only — that a document was re-asked and is
  // withheld again. Its ABSENCE is not evidence of the opposite. The registered-payment reading is a
  // database read inside `processDeltaChunk`, and when it throws — a dropped connection, a pool
  // timeout, a statement cancelled under load — that chunk's residual reading is empty, no document
  // in it is signalled as withheld, and every one of them would fall through to the `settled` close
  // below. A transient fault would then permanently retire the recheck for documents nobody
  // reconsidered at all, leaving `paidAt` set against a ledger that disagrees with it and no marker
  // left to bring the question back. Permanent, from a cause that lasted a second.
  //
  // `processDeltaChunk` does not throw — it records what it could not do on `result.errors`, which is
  // exactly what its own caller uses to refuse to checkpoint the cursor past a chunk it could not
  // fully answer. The recheck's equivalent of refusing to checkpoint is refusing to CLOSE, so it
  // watches the same signal. Errors are counted rather than inspected on purpose: any error raised
  // while these documents were being decided means this pass did not decide them all, and which
  // document a given error belongs to is not always recoverable from the message.
  //
  // Coarse in the safe direction, and only in the safe direction: an unrelated error inside the same
  // chunk defers documents that were in fact settled, which costs one activity row and one more
  // reconsideration an hour later. The opposite mistake costs a supplier payment.
  const errorsBeforeDecision = result.errors.length
  if (fetched.size > 0) {
    await processDeltaChunk([...fetched.values()], result, {
      windowStart,
      ledgerObservedBefore,
      withheldMode: { recheck: true, observe: (key) => stillWithheld.add(key) },
    })
  }
  const decisionIncomplete = result.errors.length > errorsBeforeDecision

  for (const marker of due) {
    const key = withheldEntityKey(marker.entityType, marker.entityId)
    // Still withheld — the signal pass has already rewritten the marker, which is what restarts its
    // timer. If that write failed the OLD marker stands, and the document simply stays due.
    if (stillWithheld.has(key)) continue

    const invoiceIds = invoiceIdsByEntity.get(key)
    // Grounded in IMS's own state and in nothing the ledger said, so an error in the decision pass
    // below has no bearing on it: there is no disagreement left to decide either way.
    if (!invoiceIds || invoiceIds.length === 0) {
      result.withheldResolved++
      await closeWithheldMarker(marker, XERO_MARKER_SCOPE.connector, 'no-paid-document',
        `IMS no longer holds a paid, Xero-linked document for this record, so the withheld payment `
        + `reversal has nothing left to decide and is closed.`)
      continue
    }
    // A read that did not come back cannot close anything. Deferring rewrites the marker so this
    // document goes to the BACK of the oldest-first page instead of holding its head for ever.
    if (!invoiceIds.every((id) => fetched.has(id))) {
      await deferWithheldMarker(marker, XERO_MARKER_SCOPE.connector, 'Xero did not return the invoice')
      continue
    }
    // The read came back, but the pass that turns it into a verdict reported a failure. Nothing here
    // is evidence that this document settled, so it is deferred — asked again — not closed.
    if (decisionIncomplete) {
      await deferWithheldMarker(marker, XERO_MARKER_SCOPE.connector, 'the reconsideration pass could not complete')
      continue
    }
    result.withheldResolved++
    await closeWithheldMarker(marker, XERO_MARKER_SCOPE.connector, 'settled',
      `The withheld payment reversal for this document was reconsidered against a fresh Xero read and `
      + `is no longer withheld — it was either reversed, or the ledger and IMS now agree. Closed.`)
  }
}

/**
 * Serialized with the daily backlog reconcile (o3d-2s8): both write paidAt from a Xero read, so they
 * must not interleave, or one could act on a state the other has already invalidated. If the reconcile
 * holds the write lock, this poll cycle skips and retries in 15 minutes — a skipped cycle is harmless
 * (the next one catches up), whereas a concurrent write is not.
 */
export async function pollXeroPayments(): Promise<PollResult> {
  const outcome = await withPaymentWriteLockOrSkip(() => pollXeroPaymentsLocked())
  if (isLockSkipped(outcome)) {
    return {
      salesPaid: 0, billsPaid: 0, salesReversed: 0, billsReversed: 0,
      salesReversalsWithheld: 0, billReversalsWithheld: 0,
      withheldRechecked: 0, withheldResolved: 0,
      errors: [], skipped: 'backlog reconcile held the payment-write lock',
    }
  }
  return outcome
}

async function pollXeroPaymentsLocked(): Promise<PollResult> {
  const result = {
    salesPaid: 0, billsPaid: 0, salesReversed: 0, billsReversed: 0,
    salesReversalsWithheld: 0, billReversalsWithheld: 0,
    withheldRechecked: 0, withheldResolved: 0,
    errors: [] as string[],
  }

  // Read last poll timestamp. Parsed defensively: the cursor is a free-text Setting, and an
  // unparseable one (hand-edited, truncated) would otherwise reach toISOString() and throw
  // RangeError straight out of here — the cron route does not wrap this call, so that is a 500
  // rather than a recorded error. Falling back to the same 24h default as a missing cursor keeps a
  // corrupt value degrading instead of breaking.
  const lastPollSetting = await db.setting.findUnique({ where: { key: 'xero_last_payment_poll' } })
  const defaultLastPoll = new Date(Date.now() - 24 * 60 * 60 * 1000)
  const parsedLastPoll = lastPollSetting?.value ? new Date(lastPollSetting.value) : defaultLastPoll
  const lastPollDate = Number.isFinite(parsedLastPoll.getTime()) ? parsedLastPoll : defaultLastPoll
  if (lastPollDate !== parsedLastPoll) {
    console.warn(
      `[xero] xero_last_payment_poll is not a readable date (${JSON.stringify(lastPollSetting?.value)}); ` +
      `falling back to the last 24h.`,
    )
  }
  // Stamped BEFORE the fetch, not after the passes: anything modified while this poll is running
  // must fall inside the NEXT window, not be skipped by a cursor set to the time we happened to
  // finish. Paired with CURSOR_OVERLAP_MS below.
  const pollStartedAt = new Date()
  // The credit-note setting's enable time is kept BEFORE any chunk records a removal (o3d-hqvrp.395): only removals recorded after it are credited. Never holds the poll.
  try { await syncRemovalCreditNoteEnabledAt() } catch (e) { console.warn(`[xero] could not sync the removal credit note enable time: ${String(e)}`) }
  const since = new Date(lastPollDate.getTime() - CURSOR_OVERLAP_MS)

  // --- One delta read for all four passes, drained in bounded chunks if it is oversized ---
  //
  // The cursor moves per CHUNK, not per poll (o3d-zdh). A normal poll is still one unbounded request
  // and one chunk ending at pollStartedAt — identical to before. An oversized window is carved up
  // instead of refused, and each piece is checkpointed as soon as its passes complete, so a failure
  // partway through costs one chunk rather than the whole backlog and the next poll resumes from
  // where this one stopped instead of re-asking the same impossible question.
  //
  // `through` is the cursor value, NOT pollStartedAt: it is the exclusive upper bound of the slice
  // actually processed. Writing anything later would step over invoices this poll never read.
  //
  // AND NEVER EARLIER THAN THE CURSOR WE STARTED FROM (o3d-8f9 r3). The read floor is deliberately
  // CURSOR_OVERLAP_MS behind the persisted cursor so a record landing during the previous poll is
  // re-read; that overlap is a QUERY floor, not a checkpoint. If the overlap itself holds more than
  // one chunk — a couple of dense bulk-edit seconds is enough — the first chunk's `through` lands
  // BEFORE lastPollDate, and persisting it moves the cursor BACKWARD. The next poll then subtracts
  // the overlap from the regressed value and reproduces the same chunking, so it cycles: Codex
  // measured it settling at -44s, -49s, -55s, each poll spending 163-200 requests replaying overlap
  // and never reaching either the original checkpoint or newer work. Payment reconciliation stops
  // dead while burning the tenant's daily Xero allowance.
  //
  // Clamping to a monotonic maximum keeps the overlap doing its job (the records ARE re-read and
  // re-processed, idempotently) while making the checkpoint one-way.
  // THE FENCE, READ BEFORE THE LEDGER IS ASKED, FROM THE DATABASE (o3d-clxw round 4).
  //
  // Not `pollStartedAt`. `pollStartedAt` is this host's clock and it bounds the delta WINDOW, which is
  // all it was ever fit for. The registration fence is an ORDERING against stamps written by a
  // different host, and the only way two stamps can be ordered is if one authority wrote both — so
  // both now come from the database. One fence covers every chunk of the drain: a fence earlier than
  // the read it guards decides strictly fewer registrations, which is the direction that withholds.
  const ledgerObservedBefore = await readDatabaseLedgerFence()
  if (ledgerObservedBefore === null) {
    result.errors.push(
      `The database clock could not be read, so no payment registration can be ordered against this `
      + `Xero read; every reversal that depends on one is withheld for this poll.`,
    )
  }

  let checkpoint = lastPollDate
  const drain = await drainInvoicesModifiedSince(
    since,
    pollStartedAt,
    (path, opts) => xeroGet<XeroInvoicesResponse>(path, opts),  // budget-reconciled inside the drain
    async ({ invoices, through }) => {
      const errorsBefore = result.errors.length
      await processDeltaChunk(invoices, result, {
        windowStart: lastPollDate,
        // The instant Xero WAS ASKED, not the start of the window it covers: "had this registration
        // already posted when the ledger gave us this answer?" is a question about the READ. Read
        // from the DATABASE before the fetch (never `pollStartedAt`, which is this host's clock), so
        // every chunk is read after it and both ends of the comparison are one clock's readings.
        ledgerObservedBefore,
      })
      // A pass that errored may have left work undone inside this chunk, so the chunk is not
      // checkpointed and the drain stops here — the same "hold the cursor on error" rule as before,
      // now applied per chunk instead of per poll.
      if (result.errors.length > errorsBefore) return 'stop'

      // A chunk inside the re-read overlap advances nothing: its work is done and recorded, but the
      // cursor stays where it was. Only a chunk that reaches past the old cursor moves it.
      const advanced = advanceCheckpoint(checkpoint, through)
      if (!advanced) return 'continue'
      checkpoint = advanced

      await db.setting.upsert({
        where: { key: 'xero_last_payment_poll' },
        create: { key: 'xero_last_payment_poll', value: through.toISOString() },
        update: { value: through.toISOString() },
      })
      return 'continue'
    },
    // Real HTTP attempts, not fetcher invocations: xeroGet retries a 429 internally, so one
    // invocation can be several tenant API calls (o3d-8f9 r3).
    xeroHttpAttemptCount,
  )

  if (!drain.ok) result.errors.push(`Xero invoice fetch failed: ${drain.error}`)

  // PAID documents skipped earlier for an unreadable settlement date: re-read by id, never holding the cursor. Only when Xero answered the
  // delta, so an outage is not asked twice.
  if (drain.ok) {
    try {
      await retryUnreadablePaidDates(result, lastPollDate, ledgerObservedBefore)
    } catch (e) {
      console.warn(`[xero] unreadable-paid-date retry failed: ${String(e)}`)
    }
  }

  // The credit notes for removed payments: once per poll, bounded, AFTER the checkpoint, and nothing in it can reach `result.errors` (o3d-hqvrp.395).
  await retryPartialRemovalCreditNotes()

  if (result.errors.length > 0) {
    await logActivity({
      entityType: 'SYSTEM',
      action: 'xero_payment_poll_cursor_held',
      tag: 'sync',
      level: 'WARNING',
      description:
        `Xero payment poll stopped with errors after ${drain.chunks} chunk(s); the cursor is held at ` +
        `the last chunk that completed. ${result.errors.join(' | ')}`,
      metadata: result,
      resolveUser: false,
    })
  } else if (drain.ok && !drain.complete) {
    // Not an error: the backlog is being drained, progress is checkpointed, and the next scheduled
    // poll continues it. Logged as a WARNING anyway because an operator should know a bulk change
    // in Xero is taking several polls to work through.
    await logActivity({
      entityType: 'SYSTEM',
      action: 'xero_payment_poll_backlog_draining',
      tag: 'sync',
      level: 'WARNING',
      description:
        `Xero payment poll processed ${drain.chunks} bounded chunk(s) of an oversized delta and ` +
        `checkpointed each; the remainder resumes on the next poll.`,
      metadata: result,
      resolveUser: false,
    })
  }

  // Reconsider withheld verdicts AFTER the drain, so a recheck failure can never be mistaken for a
  // reason to hold the poll cursor: by here the cursor has already been decided.
  try {
    await recheckWithheldReversals(result, lastPollDate, (path) => xeroGet<XeroInvoicesResponse>(path))
  } catch (e) {
    result.errors.push(`Withheld-reversal recheck error: ${String(e)}`)
  }

  // `billReversalsWithheld` counts BOTH causes — a ledger amount that does not prove a reversal, and
  // a registration this read cannot speak for (o3d-a3wx round 4) — so this one summand covers both.
  const withheld = result.salesReversalsWithheld + result.billReversalsWithheld
  if (result.salesPaid > 0 || result.billsPaid > 0 || result.salesReversed > 0 || result.billsReversed > 0
    || withheld > 0 || result.withheldRechecked > 0) {
    await logActivity({
      entityType: 'SYSTEM',
      action: 'xero_payment_poll',
      tag: 'sync',
      level: 'INFO',
      description:
        `Payment poll: ${result.salesPaid} sales paid, ${result.billsPaid} bills paid, ` +
        `${result.salesReversed} sales reversed, ${result.billsReversed} bills reversed` +
        (withheld > 0
          ? `, ${withheld} reversal(s) WITHHELD because the ledger still holds a payment (or did not say), ` +
            `or a registration this read cannot speak for — see the per-document warnings`
          : '') +
        (result.withheldRechecked > 0
          ? `, ${result.withheldRechecked} previously-withheld reversal(s) reconsidered ` +
            `(${result.withheldResolved} closed)`
          : ''),
      metadata: result,
      resolveUser: false,
    })
  }

  return result
}
