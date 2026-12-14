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
export const REMOVAL_CREDIT_NOTE_WITHDRAWN_REASON = 'Withdrawn before it was sent: the payment it credited was restored in the ledger.'
export const REMOVAL_WITHDRAWAL_ACTOR_REASON = 'Payment restored in the ledger: the removal credit note was withdrawn before it was sent'

type TxLike = Prisma.TransactionClient

/** A removal that never got its credit note and is still waiting for one (or was handed to a person): a restoration resolves it, and nothing may credit its money afterwards. */
export const UNCREDITED_REMOVAL_ACTIONS = ['OPERATOR_DECISION', 'MANUAL_CREDIT_NOTE'] as const
export const REMOVAL_LEDGER_ACTION_SUPERSEDED_BY_RESTORATION = 'SUPERSEDED'

export type RemovalWithdrawalOutcome =
  | { refundId: string; outcome: 'withdrawn' }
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
  /** Removals only PARTLY covered by the restoration: withdrawn too (nothing posts for money that came back); `missing` is what is still owed and must be credited by hand. */
  partlyRestored: Array<{ recordId: string; refundId: string | null; missing: string }>
  /** Credit notes that could NOT be withdrawn: they may reach the ledger for money that was received, and need an operator now. */
  blocked: Array<{ recordId: string; refundId: string; reasons: string[] }>
  /** Removals that never got a credit note and whose money came back: resolved (superseded), never to be credited. */
  uncreditedResolved: Array<{ recordId: string }>
  leftover: Decimal
}

/**
 * The money that comes back: a restoration of `restored` (a payment, or part of one, is back in the ledger; or the shortfall was cleared outright). Every OUTSTANDING removal
 * on the order is matched newest first: those with a live credit note are withdrawn (all or nothing per refund, under a savepoint: any outcome but success rolls the whole
 * unit back and is reported as blocked), and those that never got a credit note (waiting, or handed to a person) are resolved, so a later removal can never credit the same
 * missing money again. A removal covered only in part is withdrawn / resolved as well and the amount still missing is returned for a person to credit by hand.
 */
export async function withdrawRemovalCreditNotesForRestoration(tx: TxLike, orderId: string, restored: DecimalInput, now: Date = new Date()): Promise<RestorationWithdrawals> {
  const out: RestorationWithdrawals = { withdrawn: [], partlyRestored: [], blocked: [], uncreditedResolved: [], leftover: toDecimal(restored) }
  const live = await liveRemovalCreditNotes(tx, orderId)
  const uncredited = await tx.paymentRemovalReconciliation.findMany({
    where: { orderId, kind: 'REMOVED', refundId: null, ledgerAction: { in: [...UNCREDITED_REMOVAL_ACTIONS] } },
    select: { id: true, amountForeign: true, createdAt: true },
  })
  if (live.length === 0 && uncredited.length === 0) return out
  const outstanding = [
    ...live.map((l) => ({ id: l.id, refundId: l.refundId as string | null, amountForeign: l.amountForeign, createdAt: l.createdAt })),
    ...uncredited.map((u) => ({ id: u.id, refundId: null as string | null, amountForeign: u.amountForeign, createdAt: u.createdAt })),
  ]
  const { covered, partlyCovered, leftover } = removalsCoveredByRestoration(outstanding, restored)
  out.leftover = leftover
  const byId = new Map(outstanding.map((o) => [o.id, o]))

  const resolve = async (recordId: string, partial: { missing: string } | null): Promise<void> => {
    const rec = byId.get(recordId)!
    if (rec.refundId === null) {
      await tx.paymentRemovalReconciliation.updateMany({ where: { id: recordId, refundId: null, ledgerAction: { in: [...UNCREDITED_REMOVAL_ACTIONS] } }, data: { ledgerAction: REMOVAL_LEDGER_ACTION_SUPERSEDED_BY_RESTORATION } })
      if (partial) out.partlyRestored.push({ recordId, refundId: null, missing: partial.missing })
      else out.uncreditedResolved.push({ recordId })
      return
    }
    // A SAVEPOINT per withdrawal: all or nothing. Any outcome but success (a refusal, a lost compare-and-swap after earlier rows were retired, an exception) rolls the unit back,
    // so the credit note is never left posting alone beside retired journals, and the restoration is still recorded.
    await tx.$executeRaw`SAVEPOINT removal_withdrawal`
    let outcome: RemovalWithdrawalOutcome
    try {
      outcome = await withdrawRemovalRefund(tx, orderId, rec.refundId, now)
    } catch (error) {
      outcome = { refundId: rec.refundId, outcome: 'blocked', reasons: [`the withdrawal failed unexpectedly (${error instanceof Error ? error.message : String(error)}) and was rolled back`] }
    }
    if (outcome.outcome === 'blocked') {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT removal_withdrawal`
      out.blocked.push({ recordId, refundId: rec.refundId, reasons: outcome.reasons })
      return
    }
    await tx.$executeRaw`RELEASE SAVEPOINT removal_withdrawal`
    if (partial) {
      await tx.paymentRemovalReconciliation.updateMany({ where: { id: recordId, refundId: rec.refundId, ledgerAction: REMOVAL_LEDGER_ACTION_CREDIT_NOTE }, data: { ledgerAction: REMOVAL_LEDGER_ACTION_PARTLY_RESTORED } })
      out.partlyRestored.push({ recordId, refundId: rec.refundId, missing: partial.missing })
    } else {
      await tx.paymentRemovalReconciliation.updateMany({ where: { id: recordId, refundId: rec.refundId, ledgerAction: REMOVAL_LEDGER_ACTION_CREDIT_NOTE }, data: { ledgerAction: REMOVAL_LEDGER_ACTION_WITHDRAWN } })
      out.withdrawn.push({ recordId, refundId: rec.refundId })
    }
  }
  for (const id of covered) await resolve(id, null)
  for (const p of partlyCovered) await resolve(p.id, { missing: p.missing.toString() })
  return out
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
