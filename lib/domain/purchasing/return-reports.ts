/**
 * What a supplier return (or its change from a replacement to a credit) still has to report once it is committed. It is stored on
 * the return in the same transaction, and cleared under the return's row lock in the transaction that writes the reports, so a
 * process that dies in between loses nothing: a repeat of the request writes them. A repeat that finds nothing writes nothing.
 */
import { Prisma } from '@/app/generated/prisma/client'
import { logActivityInTransaction } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { postingIsOwed, reportPostingNotQueued, type EnqueueOutcomeLike } from '@/lib/domain/accounting/enqueue-outcome'
import { withHandPostSafety, withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { reportPurchaseFxVarianceNotQueued, type PurchaseBillFxReconcileResult } from '@/lib/domain/purchasing/purchase-bill-fx'
import type { ReturnCreditResult } from '@/lib/domain/purchasing/purchase-return'
import { returnCreditCheckNotice, returnCreditNotice } from '@/lib/domain/purchasing/return-credit-notice'

/** What Finance has to do about a supplier return journal that was not queued. */
export const RETURN_JOURNAL_REMEDY = withHandPostSafety('The reversal out of inventory into goods-in-transit is NOT in the ledger. Post it by hand.')

export type PendingReturnReport = {
  /** When the change was booked. */
  at: string
  userId: string
  po: { id: string; reference: string; currency: string }
  chartConnector: string | null
  credit: ReturnCreditResult
  fxNotQueued: PurchaseBillFxReconcileResult['notQueued']
  /** The return journal's enqueue, only where the journal is owed. */
  journalOwed?: EnqueueOutcomeLike
}

/** The report to keep, or null when there is nothing to say. */
export function pendingReturnReport(input: Omit<PendingReturnReport, 'at' | 'fxNotQueued' | 'journalOwed'> & {
  billFx: PurchaseBillFxReconcileResult
  journalOutcome?: EnqueueOutcomeLike
}): PendingReturnReport | null {
  const { billFx, journalOutcome, ...rest } = input
  const { overBilling, suppressedReturnCredit } = rest.credit
  const journalOwed = journalOutcome && postingIsOwed(journalOutcome) ? journalOutcome : undefined
  const nothing = !(overBilling.hasInvoices && overBilling.hasOverBilling)
    && !returnCreditCheckNotice(rest.credit) && suppressedReturnCredit < 0.01
    && billFx.notQueued.length === 0 && !journalOwed
  if (nothing) return null
  return { ...rest, at: new Date().toISOString(), fxNotQueued: billFx.notQueued, ...(journalOwed ? { journalOwed } : {}) }
}

/** The answer to whoever repeats a request: success, with the notice of the reports that had not been written until now. */
export function repeatedReturnAnswer(reports: PendingReturnReport[]): { success: true; notice?: string } {
  const notices = reports.map((report) => returnCreditNotice(report.credit)).filter((notice) => notice !== null)
  return notices.length > 0 ? { success: true, notice: notices.join(' ') } : { success: true }
}

async function lockedPendingReports(tx: Prisma.TransactionClient, returnId: string): Promise<PendingReturnReport[]> {
  await tx.$queryRaw`SELECT id FROM purchase_returns WHERE id = ${returnId} FOR UPDATE`
  const stored = await tx.purchaseReturn.findUnique({ where: { id: returnId }, select: { pendingReports: true } })
  return (stored?.pendingReports ?? []) as PendingReturnReport[]
}

/** Keeps a report on the return, after any that are still waiting. Call inside the transaction of the change it reports. */
export async function keepPendingReturnReport(tx: Prisma.TransactionClient, returnId: string, report: PendingReturnReport | null): Promise<void> {
  if (!report) return
  const waiting = await lockedPendingReports(tx, returnId)
  await tx.purchaseReturn.update({
    where: { id: returnId },
    data: { pendingReports: JSON.parse(JSON.stringify([...waiting, report])) as Prisma.InputJsonValue },
  })
}

/**
 * Writes what a committed return still has to report, and clears it. Answers what was written: nothing when an earlier call
 * already did. Never throws: what could not be written stays on the return for the next repeat.
 */
export async function writePendingReturnReports(where: { id: string } | { idempotencyKey: string }): Promise<PendingReturnReport[]> {
  try {
    const stored = await db.purchaseReturn.findUnique({ where, select: { id: true, pendingReports: true } })
    if (!stored?.pendingReports) return []
    return await db.$transaction(async (tx) => {
      const reports = await lockedPendingReports(tx, stored.id)
      if (reports.length === 0) return []
      for (const report of reports) await writeReturnReport(tx, report)
      await tx.purchaseReturn.update({ where: { id: stored.id }, data: { pendingReports: Prisma.DbNull } })
      return reports
    }, { maxWait: 5000, timeout: 20000 })
  } catch (error) {
    console.error(error)
    return []
  }
}

/** Whether the posting was queued or marked handled after the change was booked: then it is not owed any more. */
async function settledSince(tx: Prisma.TransactionClient, outcome: EnqueueOutcomeLike, at: string): Promise<boolean> {
  const key = outcome.posting
  if (!key) return false
  const row = await tx.accountingPostingRefusal.findUnique({
    where: { type_referenceType_referenceId_scope: key as Prisma.AccountingPostingRefusalTypeReferenceTypeReferenceIdScopeCompoundUniqueInput },
    select: { resolvedAt: true, suppressedAt: true },
  })
  return Boolean(row && (row.suppressedAt || (row.resolvedAt && row.resolvedAt > new Date(at))))
}

async function writeReturnReport(tx: Prisma.TransactionClient, report: PendingReturnReport): Promise<void> {
  const { po } = report
  // These two write through their own connection: the activity entry can be written twice if this transaction then fails, the
  // exception inbox row is merged by its posting.
  const fxNotQueued: PurchaseBillFxReconcileResult['notQueued'] = []
  for (const entry of report.fxNotQueued) if (!await settledSince(tx, entry.outcome, report.at)) fxNotQueued.push(entry)
  await reportPurchaseFxVarianceNotQueued(po.id, po.reference, { journals: [], notQueued: fxNotQueued })

  // o3d-j625 r3 (Codex HIGH 1 family): the enqueue declined and the local state committed anyway.
  if (report.journalOwed && !await settledSince(tx, report.journalOwed, report.at)) {
    await reportPostingNotQueued({
      entityType: 'PURCHASE_ORDER',
      entityId: po.id,
      action: 'supplier_return_journal_not_queued',
      // o3d-j625 r6 (review H4): which site refused, and so whether its row clears itself or is marked handled.
      kind: 'supplier_return_reversal',
      posting: `the supplier return journal for PO ${po.reference}`,
      committed: 'the return is booked and the stock reduced in IMS',
      remedy: RETURN_JOURNAL_REMEDY,
      outcome: report.journalOwed,
      metadata: { reference: po.reference, chartConnector: report.chartConnector },
    })
  }

  await writeReturnCreditWarnings(tx, report)
}

/** What finance must be told about the bills a return (or its conversion to a credit) leaves over-billed. */
async function writeReturnCreditWarnings(tx: Prisma.TransactionClient, report: PendingReturnReport): Promise<void> {
  const { po, credit } = report
  const { overBilling, creditNote, suppressedReturnCredit } = credit
  // Whoever booked it; nobody, if that account has gone by now: a missing user must not keep the warnings from being written.
  const userId = (await tx.user.findUnique({ where: { id: report.userId }, select: { id: true } }))?.id ?? null
  const entry = { userId, entityType: 'PURCHASE_ORDER', entityId: po.id, tag: 'purchase' } as const
  // audit-C4: returns reverse stock/cost but never touch supplier bills. When a
  // line is now billed beyond what is kept, flag the over-billed bill(s) so
  // finance can raise a supplier credit.
  if (overBilling.hasInvoices && overBilling.hasOverBilling) {
    // Read now, not at booking: a repeat may write this long afterwards. Credit notes other than the draft, and newer than it.
    const draft = creditNote ? await tx.supplierCreditNote.findUnique({ where: { id: creditNote.id }, select: { status: true, createdAt: true } }) : null
    const otherCredits = await tx.supplierCreditNote.count({ where: { poId: po.id, ...(draft ? { createdAt: { gt: draft.createdAt } } : {}) } })
    const draftStands = creditNote !== null && draft?.status === 'DRAFT' && otherCredits === 0
    const bills = await tx.purchaseInvoice.count({ where: { poId: po.id } })
    const figures = `${overBilling.totalOverBilledValueBase} over-billed (base currency, excluding VAT) across ${overBilling.bills.length} bill(s)`
    // A draft with a check beside it (an older hand-entered note, or an earlier return credit with no units) is not yet to be posted.
    const draftToCheck = draftStands && returnCreditCheckNotice(credit) !== null
    const draftText = draftStands
      ? `Return on PO ${po.reference} leaves ${overBilling.totalOverBilledQty} returned unit(s) still billed — a DRAFT supplier credit note of ${po.currency} ${creditNote.amountForeign.toFixed(2)} was created for review.`
      : ''
    await logActivityInTransaction(tx, {
      ...entry,
      action: 'return_overbilled_bill',
      level: draftStands && !draftToCheck ? 'INFO' : 'WARNING',
      description: draftToCheck
        ? withLedgerCheck(`${draftText} Check it against the other supplier credit notes on the order before you post it.`)
        : draftStands
          ? withLedgerCheck(`${draftText} Post it to credit the supplier bill.`)
        : credit.earlierCreditCounted
          ? withLedgerCheck(`Return on PO ${po.reference} leaves ${overBilling.totalOverBilledQty} returned unit(s) still billed. Check the supplier credit notes before raising a credit by hand: an earlier return credit does not say which units it covers and may already pay for these.`)
          : creditNote !== null || otherCredits > 0 || bills > 1
            ? withLedgerCheck(`Return on PO ${po.reference} leaves ${overBilling.totalOverBilledQty} returned unit(s) still billed — ${figures}. Check the supplier credit notes before raising a credit by hand: what is already on the order may pay for some or all of these.`)
            : `Return on PO ${po.reference} leaves ${overBilling.totalOverBilledQty} returned unit(s) still billed — ${figures}. Raise a supplier credit.`,
      metadata: {
        reference: po.reference,
        totalOverBilledQty: overBilling.totalOverBilledQty,
        totalOverBilledValueBase: overBilling.totalOverBilledValueBase,
        overBilledLines: overBilling.lines,
        bills: overBilling.bills,
        ...(creditNote ? { draftCreditNoteId: creditNote.id, draftCreditNoteAmountForeign: creditNote.amountForeign, currency: po.currency } : {}),
      },
    })
  }

  // audit-rz6e: the over-billing warrants more return credit than could be
  // auto-created because existing (e.g. manual) credit notes already consumed
  // the bill's creditable capacity. Surface the CUMULATIVE outstanding amount
  // (for the current return state) so finance raises it manually instead of
  // it silently vanishing — treat the latest warning as the running figure,
  // not additive across repeated returns. Threshold at 1 cent so sub-cent
  // rounding noise can't warn (and the toFixed(2) figure is meaningful).
  const checkNote = returnCreditCheckNotice(credit)
  if (checkNote) {
    await logActivityInTransaction(tx, {
      ...entry,
      action: credit.handEnteredCredit ? 'return_credit_check_hand_entered' : 'return_credit_check_earlier',
      level: 'WARNING',
      description: `Return on PO ${po.reference}: ${checkNote}`,
      metadata: { reference: po.reference, ...(creditNote ? { draftCreditNoteId: creditNote.id } : {}), earlierUnitsUnpaid: credit.earlierUnitsUnpaid },
    })
  }

  if (suppressedReturnCredit >= 0.01) {
    await logActivityInTransaction(tx, {
      ...entry,
      action: 'return_credit_suppressed',
      level: 'WARNING',
      description: withLedgerCheck(`Return on PO ${po.reference}: ${po.currency} ${suppressedReturnCredit.toFixed(2)} of ${credit.handEnteredCredit ? "this return's credit" : 'return credit (cumulative)'} could not be auto-created because existing credit notes (e.g. a manual allowance) already use the bill's creditable amount. Review and raise the outstanding supplier credit manually.`),
      metadata: { reference: po.reference, suppressedReturnCreditForeign: suppressedReturnCredit, currency: po.currency },
    })
  }
}
