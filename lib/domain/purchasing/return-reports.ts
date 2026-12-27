/**
 * What a supplier return (or its change from a replacement to a credit) still has to report once it is committed. It is stored on
 * the return in the same transaction, and cleared under the return's row lock in the transaction that writes the reports, so a
 * process that dies in between loses nothing: a repeat of the request writes them. A repeat that finds nothing writes nothing.
 */
import { Prisma } from '@/app/generated/prisma/client'
import { logActivityInTransaction } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { withSavepoint } from '@/lib/db/savepoint'
import { postingIsOwed, reportPostingNotQueued, type EnqueueOutcomeLike } from '@/lib/domain/accounting/enqueue-outcome'
import { withHandPostSafety, withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import type { PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'
import { runUnderPostingKeyLock, type PostingKeyLockClient } from '@/lib/domain/accounting/posting-suppression'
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
  credit: ReturnCreditResult & { draftSince?: 'posted' | 'deleted' }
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
 * already did. Never throws: what could not be written stays on the return for the next repeat or the sweep.
 */
export async function writePendingReturnReports(where: { id: string } | { idempotencyKey: string }): Promise<PendingReturnReport[]> {
  try {
    const stored = await db.purchaseReturn.findUnique({ where, select: { id: true, pendingReports: true } })
    if (!stored?.pendingReports) return []
    return await writeReportsOfReturn(stored.id)
  } catch (error) {
    console.error(error)
    return []
  }
}

async function writeReportsOfReturn(returnId: string): Promise<PendingReturnReport[]> {
  return db.$transaction(async (tx) => {
    const reports = await lockedPendingReports(tx, returnId)
    if (reports.length === 0) return []
    const written: PendingReturnReport[] = []
    for (const report of reports) written.push(await writeReturnReport(tx, report))
    await tx.purchaseReturn.update({ where: { id: returnId }, data: { pendingReports: Prisma.DbNull } })
    return written
  }, { maxWait: 5000, timeout: 20000 })
}

/** Somebody else is settling one of the report's postings right now: the report waits for a later run. */
class PostingBusyError extends Error {
  constructor() {
    super('The accounting posting is being settled by another request')
    this.name = 'PostingBusyError'
  }
}

/** A request that has only just committed is left to write its own reports. */
const SWEEP_AFTER_MS = 5 * 60_000
const SWEEP_LIMIT = 25
const SWEEP_BUDGET_MS = 60_000

/**
 * Writes the reports of returns whose request was never repeated after its process died. Bounded per run. The rows are taken in
 * random order, so that ones that keep failing cannot keep the others out; each failure is answered and the rest still run.
 */
export async function sweepPendingReturnReports(options: { olderThanMs?: number; limit?: number } = {}): Promise<{ written: number; failures: string[] }> {
  const started = Date.now()
  // The time of the newest report on the row, compared as text (ISO 8601), so a malformed one cannot fail the query.
  const cutoff = new Date(started - (options.olderThanMs ?? SWEEP_AFTER_MS)).toISOString()
  const due = await db.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM purchase_returns
    WHERE "pendingReports" IS NOT NULL AND COALESCE("pendingReports"->-1->>'at', '') < ${cutoff}
    ORDER BY random() LIMIT ${options.limit ?? SWEEP_LIMIT}`
  let written = 0
  const failures: string[] = []
  for (const { id } of due) {
    if (Date.now() - started > SWEEP_BUDGET_MS) break
    try {
      if ((await writeReportsOfReturn(id)).length > 0) written += 1
    } catch (error) {
      if (error instanceof PostingBusyError) continue
      console.error(error)
      failures.push(`Supplier return ${id}: its reports could not be written (${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'})`)
    }
  }
  return { written, failures }
}

/**
 * Whether the posting was queued or marked handled after the change was booked: then it is not owed any more. Takes the posting
 * key's lock first and keeps it to the end of the transaction, so that it cannot be settled between this answer and the report.
 */
async function settledSince(tx: Prisma.TransactionClient, outcome: EnqueueOutcomeLike, at: string): Promise<boolean> {
  const key = outcome.posting
  if (!key) return false
  // Never waits: the holder may itself be waiting for this return's row.
  await runUnderPostingKeyLock(tx as unknown as PostingKeyLockClient, key, { callerTransaction: true }, async (_client, lock) => {
    if (!lock.held && lock.reason === 'busy') throw new PostingBusyError()
  })
  const row = await tx.accountingPostingRefusal.findUnique({
    where: { type_referenceType_referenceId_scope: key as Prisma.AccountingPostingRefusalTypeReferenceTypeReferenceIdScopeCompoundUniqueInput },
    select: { resolvedAt: true, suppressedAt: true },
  })
  return Boolean(row && (row.suppressedAt || (row.resolvedAt && row.resolvedAt > new Date(at))))
}

async function writeReturnReport(tx: Prisma.TransactionClient, stored: PendingReturnReport): Promise<PendingReturnReport> {
  const report = await withDraftAsItIsNow(tx, stored)
  const { po } = report
  // Whoever booked it; nobody, if that account has gone by now: a missing user must not keep the reports from being written.
  const userId = (await tx.user.findUnique({ where: { id: report.userId }, select: { id: true } }))?.id ?? null
  // The reports below and their inbox rows commit with the clearing of what is pending, or not at all.
  const inTransaction = {
    client: tx as unknown as PostingRefusalClient,
    withSavepoint: <T,>(fn: () => Promise<T>) => withSavepoint(tx, fn),
    activity: { userId },
  }
  const fxNotQueued: PurchaseBillFxReconcileResult['notQueued'] = []
  for (const entry of report.fxNotQueued) if (!await settledSince(tx, entry.outcome, report.at)) fxNotQueued.push(entry)
  await reportPurchaseFxVarianceNotQueued(po.id, po.reference, { journals: [], notQueued: fxNotQueued }, inTransaction)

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
      inTransaction,
    })
  }

  await writeReturnCreditWarnings(tx, report, userId)
  return report
}

/** A report written late must not call a credit note a draft that has been posted or deleted since. */
async function withDraftAsItIsNow(tx: Prisma.TransactionClient, report: PendingReturnReport): Promise<PendingReturnReport> {
  const { creditNote } = report.credit
  if (!creditNote) return report
  const now = await tx.supplierCreditNote.findUnique({ where: { id: creditNote.id }, select: { status: true } })
  if (now?.status === 'DRAFT') return report
  return { ...report, credit: { ...report.credit, draftSince: now ? 'posted' : 'deleted' } }
}

/**
 * Whether a later return, or a later change of a replacement to a credit, has worked out the order's return credit again since
 * this report was booked: its cumulative figure of what could not be drafted is then out of date.
 */
async function creditWorkedOutSince(tx: Prisma.TransactionClient, poId: string, at: string): Promise<boolean> {
  const after = { gt: new Date(at) }
  const returns = await tx.purchaseReturn.count({ where: { poId, createdAt: after, OR: [{ outcome: null }, { outcome: { not: 'REPLACEMENT' } }] } })
  if (returns > 0) return true
  return await tx.activityLog.count({ where: { entityType: 'PURCHASE_ORDER', entityId: poId, action: 'replacement_converted_to_credit', level: 'INFO', createdAt: after } }) > 0
}

/** What finance must be told about the bills a return (or its conversion to a credit) leaves over-billed. */
async function writeReturnCreditWarnings(tx: Prisma.TransactionClient, report: PendingReturnReport, userId: string | null): Promise<void> {
  const { po, credit } = report
  const { overBilling, creditNote, suppressedReturnCredit } = credit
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
    // A figure for this return alone (hand-entered credit on the order) stays true; the cumulative one does not.
    const superseded = !credit.handEnteredCredit && await creditWorkedOutSince(tx, po.id, report.at)
    await logActivityInTransaction(tx, {
      ...entry,
      action: 'return_credit_suppressed',
      level: 'WARNING',
      description: withLedgerCheck(superseded
        ? `Return on PO ${po.reference}: part of an earlier return's credit could not be auto-created. The order's return credit has been worked out again since, so no figure is given here. Check the supplier credit notes and raise by hand only what is missing.`
        : `Return on PO ${po.reference}: ${po.currency} ${suppressedReturnCredit.toFixed(2)} of ${credit.handEnteredCredit ? "this return's credit" : 'return credit (cumulative)'} could not be auto-created because existing credit notes (e.g. a manual allowance) already use the bill's creditable amount. Review and raise the outstanding supplier credit manually.`),
      metadata: { reference: po.reference, ...(superseded ? { superseded: true } : { suppressedReturnCreditForeign: suppressedReturnCredit }), currency: po.currency },
    })
  }
}
