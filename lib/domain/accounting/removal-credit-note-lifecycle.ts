import type { Prisma } from '@/app/generated/prisma/client'
import { compareDecimal, subtractMoney, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { deleteSalesOrderRefund, evaluateRefundDeletion } from '@/lib/domain/sales/refund-delete-service'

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
// The record of the removal is stamped with where it ended: REMOVAL_LEDGER_ACTION_WITHDRAWN (the credit is no longer owed), or MANUAL_CREDIT_NOTE when a restoration covered
// only part of it (what is still missing is for a person). A record in either state is no longer a LIVE removal credit note, so it neither blocks later refunds nor is
// matched against a later restoration.

export const REMOVAL_LEDGER_ACTION_CREDIT_NOTE = 'CREDIT_NOTE'
export const REMOVAL_LEDGER_ACTION_WITHDRAWN = 'WITHDRAWN'
export const REMOVAL_LEDGER_ACTION_PARTLY_RESTORED = 'MANUAL_CREDIT_NOTE'
export const REMOVAL_CREDIT_NOTE_WITHDRAWN_REASON = 'Withdrawn before it was sent: the payment it credited was restored in the ledger.'
export const REMOVAL_WITHDRAWAL_ACTOR_REASON = 'Payment restored in the ledger: the removal credit note was withdrawn before it was sent'

type TxLike = Prisma.TransactionClient

export type RemovalWithdrawalOutcome =
  | { refundId: string; outcome: 'withdrawn' }
  | { refundId: string; outcome: 'already-withdrawn' }
  /** Nothing was changed: some part is past withdrawal, or the refund cannot be unwound exactly. `reasons` are the refusals, in operator words. */
  | { refundId: string; outcome: 'blocked'; reasons: string[] }

/**
 * The removal credit notes that are LIVE on an order: the record points at a refund that still exists (not soft-deleted) and whose credit note was not cancelled. This is
 * the one definition every guard and every restoration matches against, so a withdrawn, deleted or cancelled credit note can never block a refund or soak up a restoration.
 */
export async function liveRemovalCreditNotes(
  tx: Pick<TxLike, 'paymentRemovalReconciliation' | 'salesOrderRefund' | 'accountingSyncLog'>,
  orderId: string,
): Promise<Array<{ id: string; refundId: string; amountForeign: Prisma.Decimal; createdAt: Date; creditNoteNumber: string | null }>> {
  const links = await tx.paymentRemovalReconciliation.findMany({
    where: { orderId, kind: 'REMOVED', refundId: { not: null }, ledgerAction: REMOVAL_LEDGER_ACTION_CREDIT_NOTE },
    select: { id: true, refundId: true, amountForeign: true, createdAt: true },
  })
  if (links.length === 0) return []
  const refundIds = links.map((l) => l.refundId as string)
  const refunds = await tx.salesOrderRefund.findMany({ where: { id: { in: refundIds }, deletedAt: null }, select: { id: true, creditNoteNumber: true } })
  const alive = new Map(refunds.map((r) => [r.id, r.creditNoteNumber]))
  const notes = await tx.accountingSyncLog.findMany({ where: { type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: { in: [...alive.keys()] } }, select: { referenceId: true, status: true } })
  const cancelledOnly = new Set<string>()
  for (const id of alive.keys()) {
    const rows = notes.filter((n) => n.referenceId === id)
    if (rows.length > 0 && rows.every((n) => n.status === 'CANCELLED')) cancelledOnly.add(id)
  }
  return links
    .filter((l) => alive.has(l.refundId as string) && !cancelledOnly.has(l.refundId as string))
    .map((l) => ({ id: l.id, refundId: l.refundId as string, amountForeign: l.amountForeign, createdAt: l.createdAt, creditNoteNumber: alive.get(l.refundId as string) ?? null }))
}

/**
 * Withdraw ONE removal refund as a unit, inside the caller's transaction, under the order lock. All or nothing: it evaluates every refusal first (a credit note or journal
 * past PENDING, a refund whose accounting is unfinished, one the deferral batch has netted, allocated inventory, a settled credit note) and changes nothing if any applies.
 */
export async function withdrawRemovalRefund(tx: TxLike, orderId: string, refundId: string, now: Date = new Date()): Promise<RemovalWithdrawalOutcome> {
  await lockSalesOrder(tx, orderId)
  const refund = await tx.salesOrderRefund.findUnique({ where: { id: refundId }, select: { id: true, orderId: true, deletedAt: true } })
  if (!refund || refund.orderId !== orderId || refund.deletedAt) return { refundId, outcome: 'already-withdrawn' }
  const evaluation = await evaluateRefundDeletion(tx, refundId, { removalWithdrawal: true })
  if (evaluation.alreadyDeleted) return { refundId, outcome: 'already-withdrawn' }
  if (!evaluation.eligible) return { refundId, outcome: 'blocked', reasons: evaluation.refusals.map((r) => r.message) }
  const result = await deleteSalesOrderRefund(tx, { refundId, actorUserId: null, reason: REMOVAL_WITHDRAWAL_ACTOR_REASON, now, removalWithdrawal: true })
  if (!result.success) return { refundId, outcome: 'blocked', reasons: result.refusals.length > 0 ? result.refusals.map((r) => r.message) : [result.error] }
  if (result.pending) {
    // Cannot happen (a posted credit note is refused above); never leave a queued void behind a withdrawal.
    throw new Error('A removal withdrawal queued a credit note void; refusing to continue.')
  }
  return { refundId, outcome: 'withdrawn' }
}

export type RestorationWithdrawals = {
  /** Removals whose credit note was withdrawn. */
  withdrawn: Array<{ recordId: string; refundId: string }>
  /** Removals only PARTLY covered by the restoration: withdrawn too (nothing posts for money that came back) and left for a person to credit what is still missing. */
  partlyRestored: Array<{ recordId: string; refundId: string }>
  /** Credit notes that could NOT be withdrawn: they may reach the ledger for money that was received, and need an operator now. */
  blocked: Array<{ recordId: string; refundId: string; reasons: string[] }>
  leftover: Decimal
}

/**
 * A restoration of `restored` (a payment, or part of one, is back in the ledger): withdraw the live removal credit notes it covers, newest removal first. Runs inside the
 * restoration's own transaction (recordPaymentRemoval), so a credit note is never left staged beside a restoration that was recorded. A removal covered only in part is
 * withdrawn as well and handed to a person (the amount still missing is theirs to credit): staying silent would let the whole credit note go out for money that came back.
 */
export async function withdrawRemovalCreditNotesForRestoration(tx: TxLike, orderId: string, restored: DecimalInput, now: Date = new Date()): Promise<RestorationWithdrawals> {
  const out: RestorationWithdrawals = { withdrawn: [], partlyRestored: [], blocked: [], leftover: toDecimal(restored) }
  const live = await liveRemovalCreditNotes(tx, orderId)
  if (live.length === 0) return out
  const { covered, partlyCovered, leftover } = removalsCoveredByRestoration(live.map((l) => ({ id: l.id, refundId: l.refundId, amountForeign: l.amountForeign, createdAt: l.createdAt })), restored)
  out.leftover = leftover
  const byRefund = new Map(live.map((l) => [l.refundId, l]))
  for (const [ids, finalAction, bucket] of [[covered, REMOVAL_LEDGER_ACTION_WITHDRAWN, out.withdrawn], [partlyCovered, REMOVAL_LEDGER_ACTION_PARTLY_RESTORED, out.partlyRestored]] as const) {
    for (const refundId of ids) {
      const link = byRefund.get(refundId)!
      // A SAVEPOINT per withdrawal: an unexpected failure rolls back only this one (a withdrawal is all or nothing) and is reported as blocked, so the restoration is still recorded
      // and the poll cursor is not held by a refund that cannot be unwound.
      await tx.$executeRaw`SAVEPOINT removal_withdrawal`
      let outcome: RemovalWithdrawalOutcome
      try {
        outcome = await withdrawRemovalRefund(tx, orderId, refundId, now)
        await tx.$executeRaw`RELEASE SAVEPOINT removal_withdrawal`
      } catch (error) {
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT removal_withdrawal`
        outcome = { refundId, outcome: 'blocked', reasons: [`the withdrawal failed unexpectedly (${error instanceof Error ? error.message : String(error)}) and was rolled back`] }
      }
      if (outcome.outcome === 'blocked') {
        out.blocked.push({ recordId: link.id, refundId, reasons: outcome.reasons })
        continue
      }
      await tx.paymentRemovalReconciliation.updateMany({ where: { id: link.id, refundId, ledgerAction: REMOVAL_LEDGER_ACTION_CREDIT_NOTE }, data: { ledgerAction: finalAction } })
      bucket.push({ recordId: link.id, refundId })
    }
  }
  return out
}

/**
 * Which credit-noted removals does a restoration of `restored` cover? Newest removal first (the latest money lost is the first to come back); a removal is covered
 * only when the whole of its amount is restored. What is left over, and any removal only partly covered, is for a person.
 */
export function removalsCoveredByRestoration(
  removals: ReadonlyArray<{ id: string; refundId: string; amountForeign: DecimalInput; createdAt: Date }>,
  restored: DecimalInput,
): { covered: string[]; partlyCovered: string[]; leftover: Decimal } {
  let left = toDecimal(restored)
  const covered: string[] = []
  const partlyCovered: string[] = []
  for (const removal of [...removals].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())) {
    if (compareDecimal(left, 0) <= 0) break
    const amount = toDecimal(removal.amountForeign)
    if (compareDecimal(left, amount) >= 0) {
      covered.push(removal.refundId)
      left = subtractMoney(left, amount)
    } else {
      partlyCovered.push(removal.refundId)
      left = toDecimal(0)
    }
  }
  return { covered, partlyCovered, leftover: left }
}
