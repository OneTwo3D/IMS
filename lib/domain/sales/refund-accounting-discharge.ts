import { Prisma } from '@/app/generated/prisma/client'
import type { RefundAccountingSettlement } from '@/lib/domain/sales/refund-accounting-obligations'
import type { db } from '@/lib/db'
import { lockFollowUpScope } from '@/lib/domain/accounting/followup-scope-lock'
import { ledgerStanding, rowsThatMayHaveReachedLedger } from '@/lib/domain/accounting/ledger-standing'
import { PRIOR_ATTEMPT_SELECT } from '@/lib/domain/accounting/prior-posting-evidence'
import { recordRefundReliefShortfallRefusal, refundReliefShortfallToken, type PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'
import { withSavepoint } from '@/lib/db/savepoint'
import { isRefundAwaitingPayment, wasRefundHeldForPayment } from '@/lib/domain/sales/refund-payment-hold'
import { heldUnearnedReversalKey } from '@/lib/domain/sales/refund-held-entries'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'

/**
 * THE ONE WRITE THAT DISCHARGES A REFUND'S ACCOUNTING OBLIGATION (o3d-fj4m).
 *
 * It takes `accountingRetryRequired` down and erases `accountingRetrySyncs`, and it does so in ONE
 * statement together with the one fact the hand-off knows at that moment and nothing else records:
 *
 *   If this refund's UNEARNED_REV_REVERSAL was settled by the "will never exist" decision (the pinned
 *   configuration does not post that type), then no journal exists for it and none ever will, so the
 *   `allocatedReliefAmount` staging recorded for it - "what the journal this refund is about to queue
 *   WILL raise" - is a claim about a posting with no counterpart. It is written down to 0 here, in the
 *   same statement that clears the flag, because the next refund of the order reads an ABSENT journal
 *   as "retention deleted it" and counts the recorded amount as relief it never was. 0 is the vocabulary
 *   the reader already has - a recorded zero is "this refund raised no CR Allocated line at all".
 *
 * BUT "DECIDED NEVER" IS A VERDICT ABOUT THE CONFIGURATION NOW, NOT ABOUT WHAT ALREADY HAPPENED (Codex
 * HIGH on #733). The enqueue asks "is posting enabled" BEFORE it looks for a prior journal, so a refund
 * whose reversal was queued (or posted) and whose process died before this discharge, retried after the
 * sync was switched off, reads "decided never" for a journal that EXISTS. Zeroing then makes the next
 * refund skip that journal and credit the whole open balance a second time. So before zeroing, every
 * prior attempt for THIS refund's reversal is read - under the same follow-up scope lock the enqueue
 * takes, in the same transaction as the write, so there is no check-then-act gap - and classified by the
 * ledger-standing module. Only when every attempt is PROVEN_NOT_POSTED, or none exists, is the relief
 * written down. A CONFIRMED_POSTED attempt means the journal posted: the obligation is DISCHARGED (the flag
 * and the staged record come down) and the relief is KEPT. Any other standing (LIVE_WORK, ASSERTED_*,
 * UNKNOWN) means a journal may have posted or may still post: the relief is KEPT and the obligation is left
 * UNRESOLVED (nothing is discharged; the flag stays), so a retry once posting is back on settles against the
 * real row.
 *
 * WHAT IT DOES NOT DO: it never touches the amount when the reversal was QUEUED, and it is never called
 * for a refund whose hand-off refused or threw.
 *
 * ONE STATEMENT, NOT TWO: clearing the flag first and zeroing afterwards would leave a window in which
 * the refund no longer blocks the next one and its relief stands.
 */
export function refundReversalDecidedNeverToPost(
  refundId: string,
  settlement: RefundAccountingSettlement,
): boolean {
  return settlement.decidedNeverToPost.some((obligation) => (
    obligation.type === 'UNEARNED_REV_REVERSAL'
    && obligation.referenceType === 'SalesOrderRefund'
    && obligation.referenceId === refundId
  ))
}

export type RefundDischargeResult =
  | { discharged: true; reliefWrittenDown: boolean }
  | { discharged: false; reason: string }

export async function dischargeRefundAccountingObligation(
  client: Pick<typeof db, '$transaction'>,
  refundId: string,
  settlement: RefundAccountingSettlement,
): Promise<RefundDischargeResult> {
  const decidedNever = refundReversalDecidedNeverToPost(refundId, settlement)
  return client.$transaction(async (tx) => {
    // A refund that waits for its payment has two hand-offs. While it waits, what was handed off is the ALLOCATION half, so only the relief can be
    // written down (its unearned amount belongs to the held journal, still to come). Once settled, it is the held UNEARNED half, so only that
    // amount can be written down (the relief was posted, or written down, by the first).
    const state = decidedNever
      ? await tx.salesOrderRefund.findUnique({ where: { id: refundId }, select: { paymentState: true, heldEntries: true } })
      : null
    const half = state && wasRefundHeldForPayment(state) ? (isRefundAwaitingPayment(state) ? 'allocation' : 'unearned') : null
    let zero = false
    if (decidedNever) {
      // The order lock first (a trim, staging and the nightly retry all take it before anything else), so a trim running at the same time
      // is either fully visible below or has not read this refund's relief yet.
      const owner = await tx.salesOrderRefund.findUnique({ where: { id: refundId }, select: { orderId: true } })
      if (owner) await lockSalesOrder(tx, owner.orderId)
      const where = { type: 'UNEARNED_REV_REVERSAL' as const, referenceType: 'SalesOrderRefund', referenceId: refundId }
      // Lock every connector an enqueue for this posting could take the scope lock under: the pinned one
      // (a concurrent enqueue) and each one a prior row sits on. Then read under the locks.
      const seen = await tx.accountingSyncLog.findMany({ where, select: { connector: true } })
      const connectors = new Set<string>(seen.map((row) => row.connector))
      if (settlement.pinnedConnector) connectors.add(settlement.pinnedConnector)
      for (const connector of [...connectors].sort()) {
        await lockFollowUpScope(tx, { connector, type: 'UNEARNED_REV_REVERSAL', referenceType: 'SalesOrderRefund', referenceId: refundId })
      }
      // After a settlement only the held journal is in question: the allocation journal sent at the request has its own row under its own key.
      const rows = await tx.accountingSyncLog.findMany({
        where: half === 'unearned' ? { ...where, payload: { path: ['_idempotencyKey'], equals: heldUnearnedReversalKey(refundId) } } : where,
        select: PRIOR_ATTEMPT_SELECT,
      })
      // The SAME predicate the amount reader uses (rowsThatMayHaveReachedLedger): attempts proven never to have
      // reached the ledger are not part of what posted, so the two cannot disagree about a mixed set.
      const counted = rowsThatMayHaveReachedLedger(rows)
      const standings = counted.map((row) => ledgerStanding(row))
      const unsettled = standings.filter((standing) => standing !== 'PROVEN_NOT_POSTED' && standing !== 'CONFIRMED_POSTED')
      if (unsettled.length > 0) {
        const live = unsettled.includes('LIVE_WORK')
        return {
          discharged: false as const,
          reason: `the reversal journal for refund ${refundId} was settled as "will never post" under the current configuration, but ${unsettled.length} earlier attempt(s) for it exist (${[...new Set(unsettled)].join(', ')}): it may have posted or may still post, so its recorded relief is kept and the refund's accounting stays outstanding. `
            + (live
              ? 'A queued row drains once posting is enabled again. If the connector has been retired, open the journal in the ledger and use "Confirm in ledger" on that row in the stranded sync entries on the Sync page (enter the amount and the document number). Do not settle the row by hand first: that does NOT make it dischargeable (a typed document id still reads as an assertion) and a settled row is no longer listed there. Then retry the refund\'s accounting. '
              : 'Open the journal in the ledger and use "Confirm in ledger" on that row on the Sync page (enter the amount it carries); settling the row by hand does NOT make it dischargeable, because a typed document id still reads as an assertion. Then retry the refund\'s accounting. ')
            + 'Until then this refund blocks further refunds on the order.',
        }
      }
      zero = counted.length === 0
    }
    // A WRITTEN-DOWN RELIEF IS DEBIT THE LEDGER STILL HOLDS. While this refund owed its accounting, a re-allocation trim may have netted the relief
    // recorded here (allocation-service `recordedAllocatedRelief`) and credited less than its units carried, and the refund's own units' debit is
    // relieved by nothing once the journal will never exist. Writing the relief down makes every later whole-open-debit reversal recompute it as
    // open, but an order that simply ships and completes has no such event. So whenever a non-zero relief is written down (no trim has to be
    // detected) the shortfall is filed as an outstanding Allocated reversal row on the order (site-named, no hand-post), which the nightly retry
    // reverses, on any revenue basis, once the order is completed, delivered or cancelled and nothing is left to ship (see fileRefundReliefShortfall).
    if (zero && half !== 'unearned') {
      const filed = await fileRefundReliefShortfall(tx, refundId, settlement)
      if (!filed.ok) return { discharged: false as const, reason: filed.reason }
    }
    // Clears flags only (never raises work), so it is harmless on a soft-deleted refund and is not filtered.
    await tx.salesOrderRefund.update({
      where: { id: refundId },
      data: {
        accountingRetryRequired: false,
        accountingWarning: null,
        accountingRetrySyncs: Prisma.DbNull,
        ...(zero ? {
          ...(half !== 'unearned' ? { allocatedReliefAmount: 0 } : {}),
          ...(half !== 'allocation' ? { unearnedReversedAmount: 0 } : {}),
        } : {}),
      },
    })
    return { discharged: true as const, reliefWrittenDown: zero }
  })
}

/** The scope of the outstanding-reversal row filed for a refund's written-down relief: one per refund, distinct from every trim's `reversal:<token>`. */
export const REFUND_RELIEF_SHORTFALL_SCOPE = (refundId: string): string => `reversal:${refundReliefShortfallToken(refundId)}`

/**
 * Files the written-down relief as an outstanding Allocated reversal on the order WHENEVER a non-zero relief is written down. No trim has to be
 * detected: the whole-open-debit reversal is capped at what the records show open and credits once, so a row for a relief nothing had netted costs
 * nothing, while a trim that credited less (or 0) because of the relief, or the refund's own refunded units, are covered either way. The kind is
 * the site-named, no-hand-post one: the nightly completed-order retry (any revenue basis) reverses it once nothing is left to ship.
 * Refuses (returns not ok) when the row could not be written: the discharge then keeps the flag and retries.
 */
async function fileRefundReliefShortfall(
  tx: Prisma.TransactionClient,
  refundId: string,
  settlement: RefundAccountingSettlement,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const refund = await tx.salesOrderRefund.findUnique({ where: { id: refundId }, select: { orderId: true, allocatedReliefAmount: true } })
  if (!refund || refund.allocatedReliefAmount == null || Number(refund.allocatedReliefAmount) <= 0) return { ok: true }
  const relief = Number(refund.allocatedReliefAmount).toFixed(2)
  const remedy = 'No hand posting is needed: the order\'s open Allocated Inventory debit is recomputed from its records, which no longer count the written-down relief. '
    + 'The nightly run reverses it once the order is completed or delivered and nothing is left to ship (capped at what is open, so it is credited once); a close without refund or a full refund of the order does the same. '
    + 'On an order that is cancelled and not deferred from its invoice the nightly run does not act: only a full refund of the order clears this row, or the hand-post the cancel entry describes (then the row stays until a full refund). '
    + 'A partial refund does not. A hand-posted journal would be credited a second time.'
  const outcome = await recordRefundReliefShortfallRefusal(
    tx as unknown as PostingRefusalClient,
    { orderId: refund.orderId, refundId },
    {
      kind: 'allocation_reversal_trim',
      chartConnector: settlement.pinnedConnector ?? null,
      activeConnector: null,
      reason: 'refund_relief_written_down',
      committed: `Refund ${refundId} recorded £${relief} of Allocated Inventory relief for a reversal journal that will never exist; the relief was written down to 0, so up to £${relief} of Allocated Inventory debit (what a re-allocation trim held back because of it, and the refund's own units) is still open.`,
      remedy,
      detail: { refundId, relief },
    },
    { withSavepoint: <T,>(fn: () => Promise<T>) => withSavepoint(tx, fn) },
  )
  const written = outcome.recorded || (outcome.because === 'contended' && outcome.deferred)
  if (!written) {
    return { ok: false, reason: `the reversal journal for refund ${refundId} will never post, but the outstanding Allocated reversal row for its £${relief} relief could not be recorded (${outcome.recorded ? 'recorded' : outcome.because}), so the relief was not written down and the refund's accounting stays outstanding until its next attempt.` }
  }
  await tx.activityLog.create({
    data: {
      entityType: 'SALES_ORDER',
      entityId: refund.orderId,
      action: 'refund_relief_written_down',
      tag: 'accounting',
      level: 'WARNING',
      description: `Refund ${refundId} recorded £${relief} of Allocated Inventory relief, but its reversal journal will never exist (the posting type is switched off), so the relief was written down to 0. `
        + `Up to £${relief} of Allocated Inventory debit (including anything a re-allocation trim held back because of it) is still open and is recorded as an outstanding Allocated reversal on this order. ${remedy}`,
    },
  })
  return { ok: true }
}
