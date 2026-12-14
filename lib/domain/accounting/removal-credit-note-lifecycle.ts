import type { Prisma } from '@/app/generated/prisma/client'
import { addMoney, compareDecimal, subtractMoney, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { deleteSalesOrderRefund, evaluateRefundDeletion } from '@/lib/domain/sales/refund-delete-service'
import { HELD_SHADOW_SETTLEMENT_BASIS } from '@/lib/domain/accounting/sync-row-settlement'

// ---------------------------------------------------------------------------
// THE REMOVAL CREDIT NOTE'S LIFE AFTER IT IS RAISED
// ---------------------------------------------------------------------------
//
// A credit note raised for a partial payment removal waits behind the outbound write hold. If Xero shows the payment BACK (in full, or in part) before the credit note is
// released, the customer must not be credited for money that was received. The removal is then WITHDRAWN AS A UNIT: in one transaction under the order lock the never-sent
// credit note, its UNEARNED_REV_REVERSAL / ALLOCATION_REVERSAL journals and the IMS refund itself are retired together (the refund is soft-deleted through the refund
// delete service, so the order's refunded totals, deferral and balance read as if the removal credit had never been raised). If ANY part is past the point of withdrawal
// (being sent, sent, in doubt) NOTHING is changed and the caller is told, so it can raise an ERROR for the operator: a half-withdrawn refund is the one outcome that is never allowed.
//
// LIVENESS IS READ FROM THE RECORD, never from the credit note's sync row. Under the Xero producer hold the credit note row is born CANCELLED with the HELD_SHADOW basis (IMS
// shadows a document another system posts), so a row's status says nothing about whether the removal credit is still standing in IMS: the record (ledgerAction CREDIT_NOTE)
// and its refund (not soft-deleted) do. A withdrawal of a refund whose rows are all shadows has nothing to retire and just soft-deletes the refund.
//
// The record of the removal is stamped with where it ended: REMOVAL_LEDGER_ACTION_WITHDRAWN (the credit is no longer owed), or MANUAL_CREDIT_NOTE when a restoration covered
// only part of it (what is still missing is for a person). A record in either state is no longer a LIVE removal credit note, so it neither blocks later refunds nor is
// matched against a later restoration.

export const REMOVAL_LEDGER_ACTION_CREDIT_NOTE = 'CREDIT_NOTE'
export const REMOVAL_LEDGER_ACTION_WITHDRAWN = 'WITHDRAWN'
export const REMOVAL_LEDGER_ACTION_PARTLY_RESTORED = 'MANUAL_CREDIT_NOTE'
/**
 * A removal whose credit note was withdrawn AHEAD of a full reversal's chargeback, while that reversal is still pending (the chargeback was deferred, failed, or is still being raised). It is a state of its own:
 * the raise step only picks up OPERATOR_DECISION, so nothing raises a second removal credit note on an order that is being (or already was) credited in full. The reversal's completion finalises it
 * (WITHDRAWN); it is reopened (OPERATOR_DECISION) only where the original gap shows up, see reopenRemovalsPendingChargeback.
 */
export const REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK = 'WITHDRAWN_FOR_CHARGEBACK'
export const REMOVAL_CREDIT_NOTE_WITHDRAWN_REASON = 'Withdrawn before it was sent: the payment it credited was restored in the ledger.'
export const REMOVAL_WITHDRAWAL_ACTOR_REASON = 'Payment restored in the ledger: the removal credit note was withdrawn before it was sent'

type TxLike = Prisma.TransactionClient

/**
 * True while an order's FULL reversal is pending: at least one of its removals waits in WITHDRAWN_FOR_CHARGEBACK (the withdrawal ahead of the chargeback marks every removal the raise step could still credit, see
 * withdrawRemovalCreditNotesBeforeChargeback). Nothing may raise a removal credit note for ANY removal of such an order: the chargeback credits the whole order once.
 */
export async function orderHasRemovalPendingChargeback(client: Pick<TxLike, 'paymentRemovalReconciliation'>, orderId: string): Promise<boolean> {
  const row = await client.paymentRemovalReconciliation.findFirst({ where: { orderId, kind: 'REMOVED', ledgerAction: REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK }, select: { id: true } })
  return row !== null
}

/** A removal that never got its credit note and is still waiting for one (or was handed to a person): a restoration resolves it, and nothing may credit its money afterwards. */
export const UNCREDITED_REMOVAL_ACTIONS = ['OPERATOR_DECISION', 'MANUAL_CREDIT_NOTE'] as const
export const REMOVAL_LEDGER_ACTION_SUPERSEDED_BY_RESTORATION = 'SUPERSEDED'

export type RemovalWithdrawalOutcome =
  /** `shadow`: every credit note row of the refund was a HELD_SHADOW one, so IMS never sent it (and a hand-posted copy, if any, is not IMS's). */
  | { refundId: string; outcome: 'withdrawn'; shadow: boolean }
  | { refundId: string; outcome: 'already-withdrawn' }
  /** Nothing was changed: some part is past withdrawal, or the refund cannot be unwound exactly. `reasons` are the refusals, in operator words. */
  | { refundId: string; outcome: 'blocked'; reasons: string[] }

/**
 * The removal credit notes that are LIVE on an order: the record says a credit note stands (ledgerAction CREDIT_NOTE) and its refund still exists (not soft-deleted). Read from
 * the record and the refund only: the credit note's sync row is deliberately NOT consulted (under the producer hold it is a CANCELLED shadow from birth, and a hold-released or
 * sent one is live too).
 */
export async function liveRemovalCreditNotes(
  tx: Pick<TxLike, 'paymentRemovalReconciliation' | 'salesOrderRefund'>,
  orderId: string,
): Promise<Array<{ id: string; refundId: string; amountForeign: Prisma.Decimal; createdAt: Date; creditNoteNumber: string | null }>> {
  const links = await tx.paymentRemovalReconciliation.findMany({
    where: { orderId, kind: 'REMOVED', refundId: { not: null }, ledgerAction: REMOVAL_LEDGER_ACTION_CREDIT_NOTE },
    select: { id: true, refundId: true, amountForeign: true, createdAt: true },
  })
  if (links.length === 0) return []
  const refunds = await tx.salesOrderRefund.findMany({ where: { id: { in: links.map((l) => l.refundId as string) }, deletedAt: null }, select: { id: true, creditNoteNumber: true } })
  const alive = new Map(refunds.map((r) => [r.id, r.creditNoteNumber]))
  return links
    .filter((l) => alive.has(l.refundId as string))
    .map((l) => ({ id: l.id, refundId: l.refundId as string, amountForeign: l.amountForeign, createdAt: l.createdAt, creditNoteNumber: alive.get(l.refundId as string) ?? null }))
}

/**
 * How much of the order's recorded shortfall is still FREE to credit: the shortfall less every live removal credit note. A new removal credit note may be raised only for an
 * amount that fits in it, so the same missing money can never be credited twice (a removal whose money came back is resolved by the restoration, and this is the backstop).
 */
export async function shortfallFreeForNewRemovalCredit(tx: Pick<TxLike, 'paymentRemovalReconciliation' | 'salesOrderRefund' | 'salesOrder'>, orderId: string): Promise<Decimal> {
  const order = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { paymentRemovedForeign: true } })
  let free = order?.paymentRemovedForeign == null ? toDecimal(0) : toDecimal(order.paymentRemovedForeign)
  for (const live of await liveRemovalCreditNotes(tx, orderId)) free = subtractMoney(free, live.amountForeign)
  return free
}

/**
 * Withdraw ONE removal refund as a unit, inside the caller's transaction, under the order lock. It evaluates every refusal first and changes nothing if any applies; but the
 * delete service can still lose a compare-and-swap AFTER it has retired some rows (a worker claimed the credit note meanwhile) and reports that as a refusal, with the earlier
 * writes already made. The CALLER therefore rolls the whole unit back to its savepoint on every outcome that is not a success (withdrawRemovalCreditNotesForRestoration).
 */
export async function withdrawRemovalRefund(tx: TxLike, orderId: string, refundId: string, now: Date = new Date()): Promise<RemovalWithdrawalOutcome> {
  await lockSalesOrder(tx, orderId)
  const refund = await tx.salesOrderRefund.findUnique({ where: { id: refundId }, select: { id: true, orderId: true, deletedAt: true } })
  if (!refund || refund.orderId !== orderId || refund.deletedAt) return { refundId, outcome: 'already-withdrawn' }
  const creditNoteRows = await tx.accountingSyncLog.findMany({ where: { type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: refundId }, select: { settlementBasis: true } })
  const shadow = creditNoteRows.length > 0 && creditNoteRows.every((r) => r.settlementBasis === HELD_SHADOW_SETTLEMENT_BASIS)
  const evaluation = await evaluateRefundDeletion(tx, refundId, { removalWithdrawal: true })
  if (evaluation.alreadyDeleted) return { refundId, outcome: 'already-withdrawn' }
  if (!evaluation.eligible) return { refundId, outcome: 'blocked', reasons: evaluation.refusals.map((r) => r.message) }
  const result = await deleteSalesOrderRefund(tx, { refundId, actorUserId: null, reason: REMOVAL_WITHDRAWAL_ACTOR_REASON, now, removalWithdrawal: true })
  if (!result.success) return { refundId, outcome: 'blocked', reasons: result.refusals.length > 0 ? result.refusals.map((r) => r.message) : [result.error] }
  if (result.pending) {
    // Cannot happen (a posted credit note is refused above); never leave a queued void behind a withdrawal.
    throw new Error('A removal withdrawal queued a credit note void; refusing to continue.')
  }
  return { refundId, outcome: 'withdrawn', shadow }
}

export type RestorationWithdrawals = {
  /** Removals whose credit note was withdrawn. */
  withdrawn: Array<{ recordId: string; refundId: string; /** The credit note was only ever a shadow (the producer hold): IMS never sent it, so a copy in Xero, if there is one, was posted by hand. */ shadow?: boolean }>
  /** Removals only PARTLY covered by the restoration: withdrawn too (nothing posts for money that came back); `missing` is what is still owed and must be credited by hand. */
  partlyRestored: Array<{ recordId: string; refundId: string | null; missing: string }>
  /** Credit notes that could NOT be withdrawn: they may reach the ledger for money that was received, and need an operator now. */
  blocked: Array<{ recordId: string; refundId: string | null; reasons: string[] }>
  /** Removals that never got a credit note and whose money came back: resolved (superseded), never to be credited. */
  uncreditedResolved: Array<{ recordId: string }>
  /**
   * Removals that were HANDED TO A PERSON (the operator was told to credit them by hand) whose money has now come back: a removal that never got a credit note and was left to a
   * person, or the still-missing remainder of one that was only partly restored earlier. Any hand credit raised for them may now be for money that was received.
   */
  handCredits: Array<{ recordId: string; amount: string; state: 'manual' | 'remainder' }>
  leftover: Decimal
}

export type RestorationOptions = {
  /** Withdraw only the LIVE removal credit notes: removals that never got one, and hand-handled removals, are left alone (the retry of a blocked withdrawal, and the pre-chargeback withdrawal). */
  liveOnly?: boolean
  /** The withdrawal is made ahead of a full reversal's chargeback: a fully withdrawn record is stamped WITHDRAWN_FOR_CHARGEBACK (pending the reversal), not WITHDRAWN. */
  forChargeback?: boolean
  /**
   * Do NOT mark the remainders of an earlier partial restoration as reported here: the caller reports them AFTER this transaction commits and marks them (`markHandCreditsReported`) only once
   * that report is persisted, so a failed report is made again on the next restoration instead of being lost. Leave unset when the report is written in this same transaction.
   */
  deferRemainderMark?: boolean
  /**
   * Whether a removal that never got a credit note and is only PARTLY covered stays tracked as a hand credit (MANUAL_CREDIT_NOTE with what is still missing). Default true. Callers pass false while the partial payment
   * removal credit note setting is OFF: then the operator was only ever told to handle the removal by hand and nothing is tracked beyond the partial-restoration alert (the removal is superseded, as before the setting existed).
   */
  trackUncreditedRemainder?: boolean
}

/**
 * The money that comes back: a restoration of `restored` (a payment, or part of one, is back in the ledger; or the shortfall was cleared outright). Every OUTSTANDING removal
 * on the order is matched newest first: those with a live credit note are withdrawn (all or nothing per refund, under a savepoint: any outcome but success rolls the whole
 * unit back and is reported as blocked), and those that never got a credit note (waiting, or handed to a person) are resolved, so a later removal can never credit the same
 * missing money again. A removal covered only in part is withdrawn / resolved as well and the amount still missing is returned for a person to credit by hand.
 */
export async function withdrawRemovalCreditNotesForRestoration(tx: TxLike, orderId: string, restored: DecimalInput, now: Date = new Date(), options: RestorationOptions = {}): Promise<RestorationWithdrawals> {
  const out: RestorationWithdrawals = { withdrawn: [], partlyRestored: [], blocked: [], uncreditedResolved: [], handCredits: [], leftover: toDecimal(restored) }
  // THE ORDER LOCK FIRST, before any read: the outstanding set is read and resolved under it, so a removal credit note raised concurrently (the action takes the same lock in its refund
  // transaction) is either seen here or waits for this to commit. Taken outside the per-refund savepoints on purpose: a ROLLBACK TO SAVEPOINT would release a lock taken inside one.
  await lockSalesOrder(tx, orderId)
  const live = await liveRemovalCreditNotes(tx, orderId)
  const uncredited = options.liveOnly
    ? []
    : await tx.paymentRemovalReconciliation.findMany({
        where: { orderId, kind: 'REMOVED', refundId: null, ledgerAction: { in: [...UNCREDITED_REMOVAL_ACTIONS] }, missingForeign: null },
        select: { id: true, amountForeign: true, createdAt: true, ledgerAction: true },
      })
  // Remainders of an earlier PARTIAL restoration: the credit note was withdrawn and what is still missing (`missingForeign`) was handed to a person. They take no part of the money that
  // comes back, but a restoration is reported against them, ONCE (`handCreditReportedAt`), because a hand credit for that remainder may now be for money received.
  const remainders = options.liveOnly || compareDecimal(restored, 0) <= 0
    ? []
    : await tx.paymentRemovalReconciliation.findMany({
        where: { orderId, kind: 'REMOVED', ledgerAction: REMOVAL_LEDGER_ACTION_PARTLY_RESTORED, handCreditReportedAt: null, OR: [{ refundId: { not: null } }, { missingForeign: { not: null } }] },
        select: { id: true, amountForeign: true, missingForeign: true },
      })
  for (const r of remainders) {
    if (options.deferRemainderMark) { out.handCredits.push({ recordId: r.id, amount: (r.missingForeign ?? r.amountForeign).toString(), state: 'remainder' }); continue }
    const marked = await tx.paymentRemovalReconciliation.updateMany({ where: { id: r.id, handCreditReportedAt: null }, data: { handCreditReportedAt: now } })
    if (marked.count === 1) out.handCredits.push({ recordId: r.id, amount: (r.missingForeign ?? r.amountForeign).toString(), state: 'remainder' })
  }
  if (live.length === 0 && uncredited.length === 0) return out
  const outstanding = [
    ...live.map((l) => ({ id: l.id, refundId: l.refundId as string | null, amountForeign: l.amountForeign, createdAt: l.createdAt, handed: false })),
    ...uncredited.map((u) => ({ id: u.id, refundId: null as string | null, amountForeign: u.amountForeign, createdAt: u.createdAt, handed: u.ledgerAction === REMOVAL_LEDGER_ACTION_PARTLY_RESTORED })),
  ]
  const { covered, partlyCovered, leftover } = removalsCoveredByRestoration(outstanding, restored)
  out.leftover = leftover
  const byId = new Map(outstanding.map((o) => [o.id, o]))

  const resolve = async (recordId: string, partial: { missing: string } | null): Promise<void> => {
    const rec = byId.get(recordId)!
    if (rec.refundId === null) {
      // A removal only PARTLY covered stays tracked: it becomes MANUAL_CREDIT_NOTE carrying what is still missing (the operator was told to credit that by hand), exactly like a partly covered live note, so a later
      // restoration of the remainder warns that a hand credit may now be wrong. A fully covered one is superseded (nothing is left to credit).
      const resolved = await tx.paymentRemovalReconciliation.updateMany({
        where: { id: recordId, refundId: null, ledgerAction: { in: [...UNCREDITED_REMOVAL_ACTIONS] } },
        data: partial && options.trackUncreditedRemainder !== false ? { ledgerAction: REMOVAL_LEDGER_ACTION_PARTLY_RESTORED, missingForeign: partial.missing } : { ledgerAction: REMOVAL_LEDGER_ACTION_SUPERSEDED_BY_RESTORATION },
      })
      if (resolved.count !== 1) {
        out.blocked.push({ recordId, refundId: null, reasons: ['the removal record changed while its restoration was being recorded (a credit note was raised for it, or it was resolved elsewhere), so it was not resolved'] })
        return
      }
      if (rec.handed) out.handCredits.push({ recordId, amount: rec.amountForeign.toString(), state: 'manual' })
      if (partial) out.partlyRestored.push({ recordId, refundId: null, missing: partial.missing })
      else out.uncreditedResolved.push({ recordId })
      return
    }
    // A SAVEPOINT per withdrawal: all or nothing. Any outcome but success (a refusal, a lost compare-and-swap after earlier rows were retired, an exception) rolls the unit back,
    // so the credit note is never left posting alone beside retired journals, and the restoration is still recorded.
    await tx.$executeRaw`SAVEPOINT removal_withdrawal`
    let outcome: RemovalWithdrawalOutcome
    let stamped = false
    try {
      outcome = await withdrawRemovalRefund(tx, orderId, rec.refundId, now)
      if (outcome.outcome !== 'blocked') {
        // The record is stamped INSIDE the savepoint and its count checked: a record that no longer says CREDIT_NOTE for this refund rolls the whole unit back.
        const stamp = await tx.paymentRemovalReconciliation.updateMany({
          where: { id: recordId, refundId: rec.refundId, ledgerAction: REMOVAL_LEDGER_ACTION_CREDIT_NOTE },
          data: partial ? { ledgerAction: REMOVAL_LEDGER_ACTION_PARTLY_RESTORED, missingForeign: partial.missing } : { ledgerAction: options.forChargeback ? REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK : REMOVAL_LEDGER_ACTION_WITHDRAWN },
        })
        if (stamp.count !== 1) outcome = { refundId: rec.refundId, outcome: 'blocked', reasons: ['the removal record changed while its credit note was being withdrawn, so the withdrawal was rolled back'] }
        else stamped = true
      }
    } catch (error) {
      outcome = { refundId: rec.refundId, outcome: 'blocked', reasons: [`the withdrawal failed unexpectedly (${error instanceof Error ? error.message : String(error)}) and was rolled back`] }
    }
    if (outcome.outcome === 'blocked' || !stamped) {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT removal_withdrawal`
      out.blocked.push({ recordId, refundId: rec.refundId, reasons: outcome.outcome === 'blocked' ? outcome.reasons : ['the withdrawal could not be completed'] })
      return
    }
    await tx.$executeRaw`RELEASE SAVEPOINT removal_withdrawal`
    const shadow = outcome.outcome === 'withdrawn' && outcome.shadow
    if (partial) out.partlyRestored.push({ recordId, refundId: rec.refundId, missing: partial.missing })
    else out.withdrawn.push({ recordId, refundId: rec.refundId, ...(shadow ? { shadow: true } : {}) })
  }
  for (const id of covered) await resolve(id, null)
  for (const p of partlyCovered) await resolve(p.id, { missing: p.missing.toString() })
  return out
}

/** Marks hand-credit remainders as reported, after the report was persisted (see RestorationOptions.deferRemainderMark). Idempotent. */
export async function markHandCreditsReported(client: Pick<TxLike, 'paymentRemovalReconciliation'>, recordIds: string[], now: Date = new Date()): Promise<void> {
  if (recordIds.length === 0) return
  await client.paymentRemovalReconciliation.updateMany({ where: { id: { in: recordIds }, handCreditReportedAt: null }, data: { handCreditReportedAt: now } })
}

/**
 * The live removal credit notes of an order that EXCEED what the order still records as missing: their money came back (or the shortfall was cleared) but the withdrawal was
 * blocked at the time (a worker held the credit note), and nothing has retried it since. Returns the excess, or null when nothing is stranded. Reads under the order lock.
 */
export async function strandedRemovalCreditNoteExcess(tx: TxLike, orderId: string): Promise<Decimal | null> {
  await lockSalesOrder(tx, orderId)
  const live = await liveRemovalCreditNotes(tx, orderId)
  if (live.length === 0) return null
  const order = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { paymentRemovedForeign: true } })
  let excess = toDecimal(0)
  for (const l of live) excess = addMoney(excess, l.amountForeign)
  excess = subtractMoney(excess, order?.paymentRemovedForeign == null ? 0 : order.paymentRemovedForeign)
  return compareDecimal(excess, 0) > 0 ? excess : null
}

/**
 * Which outstanding removals does a restoration of `restored` cover? Newest removal first (the latest money lost is the first to come back); a removal is covered
 * only when the whole of its amount is restored. A removal only partly covered is returned with the amount still MISSING. Keyed on the removal RECORD id.
 */
export function removalsCoveredByRestoration(
  removals: ReadonlyArray<{ id: string; amountForeign: DecimalInput; createdAt: Date }>,
  restored: DecimalInput,
): { covered: string[]; partlyCovered: Array<{ id: string; missing: Decimal }>; leftover: Decimal } {
  let left = toDecimal(restored)
  const covered: string[] = []
  const partlyCovered: Array<{ id: string; missing: Decimal }> = []
  for (const removal of [...removals].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())) {
    if (compareDecimal(left, 0) <= 0) break
    const amount = toDecimal(removal.amountForeign)
    if (compareDecimal(left, amount) >= 0) {
      covered.push(removal.id)
      left = subtractMoney(left, amount)
    } else {
      partlyCovered.push({ id: removal.id, missing: subtractMoney(amount, left) })
      left = toDecimal(0)
    }
  }
  return { covered, partlyCovered, leftover: left }
}

/**
 * The orders whose removal credit notes are STRANDED, for the poller's retry sweep: selected in SQL, OLDEST FIRST (the oldest live removal record, then the order id), at most `limit`, so
 * the locking transactions that follow are bounded and a stranded order is never skipped for good behind an arbitrary slice. Stranded means: the live removal credit notes (record says
 * CREDIT_NOTE, refund not deleted) together exceed what the order still records as missing, and at least one of those notes is not yet sent (a sent credit note can never be withdrawn, so it
 * would only occupy a slot for ever; it was reported when its withdrawal was first blocked). Orders whose notes were all REPORTED blocked (a withdrawal refused once and said so) sort after every order not yet reported, so a note blocked for good never starves a fresh one. The exact excess is still decided per order, under the order lock (strandedRemovalCreditNoteExcess).
 */
export async function strandedRemovalOrderIds(client: Pick<TxLike, '$queryRaw'>, limit: number): Promise<string[]> {
  // A note whose withdrawal was refused is REPORTED once (an ERROR activity naming its refund). One that is blocked for good (stuck PROCESSING / in doubt, an unwindable shadow, a refund that cannot
  // be deleted) would otherwise hold a batch slot for ever, oldest first, and starve newer stranded orders; so an order whose notes ALL carry that report is sorted AFTER every order that has not
  // been reported yet. It is still retried (the block may clear), just never ahead of a fresh one.
  const rows = await client.$queryRaw<Array<{ orderId: string }>>`
    SELECT x."orderId"
    FROM (
      SELECT p.order_id AS "orderId", p.created_at AS "createdAt", p.amount_foreign AS amount, o.payment_removed_foreign AS removed,
             (r.accounting_credit_note_id IS NULL) AS "unsent",
             EXISTS (
               SELECT 1 FROM activity_logs a
               WHERE a."entityId" = p.order_id AND a.action = 'payment_removal_credit_note_withdraw_blocked'
                 AND position(('refund ' || p.refund_id) in a.description) > 0
             ) AS "reported"
      FROM payment_removal_reconciliations p
      JOIN sales_order_refunds r ON r.id = p.refund_id AND r.deleted_at IS NULL
      JOIN sales_orders o ON o.id = p.order_id
      WHERE p.kind = 'REMOVED' AND p.ledger_action = 'CREDIT_NOTE'
    ) x
    GROUP BY x."orderId", x.removed
    HAVING SUM(x.amount) > COALESCE(x.removed, 0)
       AND BOOL_OR(x."unsent")
    ORDER BY BOOL_AND(x."reported") ASC, MIN(x."createdAt") ASC, x."orderId" ASC
    LIMIT ${limit}`
  return rows.map((r) => r.orderId)
}
