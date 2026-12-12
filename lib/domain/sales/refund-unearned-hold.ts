import { Prisma } from '@/app/generated/prisma/client'
import { businessDateYmd } from '@/lib/business-date'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { LEDGER_STANDING_SELECT, ledgerStanding, workSlotStanding } from '@/lib/domain/accounting/ledger-standing'
import { unearnedReversalDebit } from '@/lib/domain/accounting/journal-account-nets'
import { loadConfirmedJournalIds } from '@/lib/domain/accounting/asserted-journal-confirmation'
import { REVERSAL_STAGING_NOT_STAGED } from '@/lib/domain/sales/refund-reversal-record'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import type { db } from '@/lib/db'
import type { AccountingSettings } from '@/lib/accounting'

/**
 * OWNER DECISION C - CONFIRMING AN OPERATOR-ASSERTED UNEARNED_REV_REVERSAL, AND RELEASING WHAT WAS HELD ON IT.
 *
 * `stageRefundAccountingReversals` PARKS a refund's unearned-revenue reversal (`unearnedReversalParkedAmount`) while the figure rests on an
 * UNEARNED_REV_REVERSAL an operator only typed a document id for; the daily-batch true-up holds the order out for the same reason.
 * This is the way out: the operator opens the journal in the ledger and states the unearned-revenue amount it carries.
 *
 *   1. The sync row must be an operator-asserted UNEARNED_REV_REVERSAL whose queued unearned debit equals the amount stated (to the
 *      penny). A different figure is refused with both numbers: the journal in the ledger and the one IMS holds disagree, which is
 *      the very thing the hold exists to catch, and it is reconciled in the ledger first, not typed over here.
 *   2. One AccountingJournalConfirmation row per sync row (unique): confirming twice is a no-op.
 *   3. Every refund of that order still parked is released, oldest first, unless ANOTHER asserted journal on the order is still
 *      unconfirmed. The released amount is re-derived NOW (the open unearned balance, with this refund's own rows left out) and capped
 *      at what the refund parked, so an earlier refund or the daily batch that took the balance meanwhile cannot be reversed twice.
 *   4. The release queues ONE journal under a key of its own (`...:unearned-reversal-released`), then clears the park with a guarded
 *      update; a retry after a failed hand-off re-queues the same key (idempotent) and finishes the clear.
 *
 * Restaging is deliberately NOT how a refund is released: a FULL refund's staging un-stages the order's deferral stamps, so it cannot
 * be re-run (retrySalesOrderRefundAccounting refuses it), and the figure it would derive is the one parked.
 */

export const RELEASED_UNEARNED_REVERSAL_KEY_SUFFIX = 'unearned-reversal-released'

export function releasedUnearnedReversalKey(refundId: string): string {
  return `sales-order-refund:${refundId}:${RELEASED_UNEARNED_REVERSAL_KEY_SUFFIX}`
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

export type ReleaseQueueRequest = {
  type: 'UNEARNED_REV_REVERSAL'
  referenceType: 'SalesOrderRefund'
  referenceId: string
  idempotencyKey: string
  chartConnector: AccountingSettings['connector']
  payload: Record<string, unknown>
}

export type ConfirmDeps = {
  client: typeof db
  settings: { connector: AccountingSettings['connector']; unearnedRevenueAccount: string; salesAccount: string }
  /** Queue a journal; resolves what the enqueue answered. The action wires the accounting facade. */
  queueJournal: (request: ReleaseQueueRequest) => Promise<{ queued: boolean; reason?: string }>
  now?: () => Date
}

export type ConfirmResult =
  | {
      ok: true
      /** The confirmation row already existed (the call changed nothing about it). */
      alreadyConfirmed: boolean
      released: Array<{ refundId: string; amount: number }>
      stillParked: Array<{ refundId: string; reason: string }>
    }
  | { ok: false; code: 'ROW_MISSING' | 'NOT_ASSERTED_UNEARNED_REVERSAL' | 'AMOUNT_INVALID' | 'AMOUNT_MISMATCH' | 'UNREADABLE'; error: string }

const SHOWN_SUCCESS_REASONS = new Set(['shadowed', 'not-configured', 'handled-by-hand', 'already-queued'])

export async function confirmAssertedUnearnedReversal(
  input: { syncLogId: string; amount: number | string; note?: string | null; userId: string },
  deps: ConfirmDeps,
): Promise<ConfirmResult> {
  const { client, settings } = deps
  const stated = typeof input.amount === 'number' ? input.amount : Number(String(input.amount).trim())
  if (!Number.isFinite(stated) || stated < 0) {
    return { ok: false, code: 'AMOUNT_INVALID', error: 'The amount must be a number: the unearned revenue the journal carries in Xero.' }
  }
  const row = await client.accountingSyncLog.findUnique({
    where: { id: input.syncLogId },
    select: { id: true, type: true, referenceType: true, referenceId: true, payload: true, payloadAccountNets: true, ...LEDGER_STANDING_SELECT },
  })
  if (!row) return { ok: false, code: 'ROW_MISSING', error: 'That sync entry no longer exists. Reload the sync page.' }
  if (row.type !== 'UNEARNED_REV_REVERSAL' || ledgerStanding(row) !== 'ASSERTED_POSTED') {
    return { ok: false, code: 'NOT_ASSERTED_UNEARNED_REVERSAL', error: 'Only an UNEARNED_REV_REVERSAL that an operator settled as posted can be confirmed here.' }
  }
  const queued = unearnedReversalDebit(row, settings.unearnedRevenueAccount)
  if (queued == null) {
    return { ok: false, code: 'UNREADABLE', error: 'This journal has no readable lines and no preserved account summary, so there is no figure to confirm against and it cannot be confirmed from here.' }
  }
  if (Math.abs(round2(queued) - round2(stated)) > 0.005) {
    return {
      ok: false,
      code: 'AMOUNT_MISMATCH',
      error: `The unearned revenue debit IMS queued for this journal is £${round2(queued).toFixed(2)}, not £${round2(stated).toFixed(2)}. Nothing was confirmed: the journal in Xero and the figure IMS holds disagree, which is exactly what the hold exists to catch.`,
    }
  }

  const existing = await client.accountingJournalConfirmation.findUnique({ where: { syncLogId: row.id }, select: { id: true } })
  let alreadyConfirmed = existing != null
  if (!existing) {
    try {
      await client.accountingJournalConfirmation.create({
        data: { syncLogId: row.id, confirmedAmount: round2(stated), confirmedByUserId: input.userId, note: input.note?.trim() || null },
      })
    } catch (error) {
      // A concurrent confirmation of the same row: unique(sync_log_id) made it a no-op.
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error
      alreadyConfirmed = true
    }
  }

  const orderId = row.referenceType === 'SalesOrder'
    ? row.referenceId
    : (await client.salesOrderRefund.findUnique({ where: { id: row.referenceId }, select: { orderId: true } }))?.orderId ?? null
  const released: Array<{ refundId: string; amount: number }> = []
  const stillParked: Array<{ refundId: string; reason: string }> = []
  if (orderId) {
    const parked = await client.salesOrderRefund.findMany({
      where: { orderId, deletedAt: null, unearnedReversalParkedAmount: { not: null } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, unearnedReversalParkedAmount: true },
    })
    for (const refund of parked) {
      const outcome = await releaseParkedRefund(refund.id, orderId, deps)
      if (outcome.released) released.push({ refundId: refund.id, amount: outcome.amount })
      else stillParked.push({ refundId: refund.id, reason: outcome.reason })
    }
  }
  return { ok: true, alreadyConfirmed, released, stillParked }
}

async function releaseParkedRefund(
  refundId: string,
  orderId: string,
  deps: ConfirmDeps,
): Promise<{ released: true; amount: number } | { released: false; reason: string }> {
  const { client, settings } = deps
  // Read the figure under the order lock, so a concurrent staging or release cannot move the open balance under it.
  const plan = await client.$transaction(async (tx) => {
    await lockSalesOrder(tx, orderId)
    const refund = await tx.salesOrderRefund.findUnique({
      where: { id: refundId },
      select: { id: true, unearnedReversalParkedAmount: true, deletedAt: true },
    })
    // Another confirmation released it first (or it was deleted): nothing to do, and nothing queued twice.
    if (!refund || refund.deletedAt || refund.unearnedReversalParkedAmount == null) return { kind: 'gone' as const }
    const balance = await openUnearnedBalance(tx, orderId, refundId, settings)
    if (balance.kind !== 'ok') return { kind: 'held' as const, reason: balance.reason }
    const parkedAmount = round2(Number(refund.unearnedReversalParkedAmount))
    return { kind: 'release' as const, amount: round2(Math.max(0, Math.min(parkedAmount, balance.open))), order: balance.order }
  })
  if (plan.kind === 'gone') return { released: false, reason: 'already released' }
  if (plan.kind === 'held') return { released: false, reason: plan.reason }

  if (plan.amount > 0.005) {
    const orderRef = getSalesOrderReference(plan.order)
    const lines = [
      { accountCode: settings.unearnedRevenueAccount, description: `Unearned revenue reversal: ${orderRef}`, debit: plan.amount },
      { accountCode: settings.salesAccount, description: `Unearned revenue reversal: ${orderRef}`, credit: plan.amount },
    ]
    const outcome = await deps.queueJournal({
      type: 'UNEARNED_REV_REVERSAL',
      referenceType: 'SalesOrderRefund',
      referenceId: refundId,
      idempotencyKey: releasedUnearnedReversalKey(refundId),
      chartConnector: settings.connector,
      payload: {
        date: businessDateYmd((deps.now ?? (() => new Date()))()),
        reference: `Unearned reversal: ${orderRef}`,
        narration: `Unearned revenue reversal released after journal confirmation - refund on order ${orderRef}`,
        lines,
      },
    })
    if (!(outcome.queued || (outcome.reason != null && SHOWN_SUCCESS_REASONS.has(outcome.reason)))) {
      return { released: false, reason: `the reversal could not be queued (${outcome.reason ?? 'refused'}); it stays parked and confirming again retries it` }
    }
  }
  // Guarded: only the call that finds the refund still parked clears it (a concurrent confirmation queued the same key, which is idempotent).
  await client.salesOrderRefund.updateMany({
    where: { id: refundId, unearnedReversalParkedAmount: { not: null } },
    data: { unearnedReversalParkedAmount: null, unearnedReversedAmount: plan.amount },
  })
  return { released: true, amount: plan.amount }
}

/**
 * The unearned revenue still open on the order NOW, by the formula `stageRefundAccountingReversals` caps its reversal at
 * (deferral - recognised - every reversal known to have been taken - unwound), with the parked refund's OWN rows left out. It
 * is `held` (no figure) while another asserted journal on the order is unconfirmed, while a counted row is unreadable, or while an
 * earlier refund's reversal cannot be established: the same cases that stop the staging sweep.
 */
async function openUnearnedBalance(
  tx: Prisma.TransactionClient,
  orderId: string,
  refundId: string,
  settings: ConfirmDeps['settings'],
): Promise<
  | { kind: 'ok'; open: number; order: { id: string; orderNumber: string | null; externalOrderNumber: string | null } }
  | { kind: 'held'; reason: string }
> {
  const order = await tx.salesOrder.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      orderNumber: true,
      externalOrderNumber: true,
      unearnedRevenueAmount: true,
      revenueDeferralUnwoundAmount: true,
      shipments: { select: { revenueRecognizedAmount: true } },
      // Ledger cascade: soft-deleted refunds stay in the ledger and stay in this sum; the parked refund itself is left out below.
      refunds: { where: { id: { not: refundId } }, select: { id: true, unearnedReversedAmount: true, reversalStagingState: true } },
    },
  })
  if (!order) return { kind: 'held', reason: 'the order no longer exists' }
  const refundIds = [refundId, ...order.refunds.map((refund) => refund.id)]
  const rows = (await tx.accountingSyncLog.findMany({
    where: {
      type: 'UNEARNED_REV_REVERSAL',
      ...(settings.connector ? { connector: settings.connector } : {}),
      OR: [
        { referenceType: 'SalesOrder', referenceId: orderId },
        { referenceType: 'SalesOrderRefund', referenceId: { in: refundIds } },
      ],
    },
    select: { id: true, referenceType: true, referenceId: true, payload: true, payloadAccountNets: true, ...LEDGER_STANDING_SELECT },
  })).filter((row) => workSlotStanding(row).slot === 'OCCUPIED' && !(row.referenceType === 'SalesOrderRefund' && row.referenceId === refundId))

  const confirmed = await loadConfirmedJournalIds(tx, rows.filter((row) => ledgerStanding(row) === 'ASSERTED_POSTED').map((row) => row.id))
  const unconfirmed = rows.filter((row) => {
    if (ledgerStanding(row) !== 'ASSERTED_POSTED' || confirmed.has(row.id)) return false
    const debit = unearnedReversalDebit(row, settings.unearnedRevenueAccount)
    return debit != null && debit > 0.005
  })
  if (unconfirmed.length > 0) {
    return { kind: 'held', reason: `another operator-asserted journal on this order is still unconfirmed (sync log ${unconfirmed.map((row) => row.id).join(', ')})` }
  }
  if (rows.some((row) => unearnedReversalDebit(row, settings.unearnedRevenueAccount) == null)) {
    return { kind: 'held', reason: 'an earlier reversal journal has no readable lines, so the open balance cannot be established' }
  }
  const debitOf = (row: (typeof rows)[number]) => unearnedReversalDebit(row, settings.unearnedRevenueAccount) ?? 0

  let sweepPriorReversed = 0
  for (const row of rows) if (row.referenceType !== 'SalesOrderRefund') sweepPriorReversed += debitOf(row)
  for (const prior of order.refunds) {
    const own = rows.filter((row) => row.referenceType === 'SalesOrderRefund' && row.referenceId === prior.id)
    const rowsTotal = own.reduce((sum, row) => sum + debitOf(row), 0)
    if (prior.unearnedReversedAmount != null) sweepPriorReversed += Math.max(Number(prior.unearnedReversedAmount), rowsTotal)
    else if (own.length > 0) sweepPriorReversed += rowsTotal
    else if (prior.reversalStagingState === REVERSAL_STAGING_NOT_STAGED) continue
    else return { kind: 'held', reason: 'an earlier refund\'s unearned reversal cannot be established, so the open balance is unknown' }
  }
  const priorUnearnedReversed = rows.reduce((sum, row) => sum + debitOf(row), 0)
  const recognised = order.shipments.reduce((sum, shipment) => sum + Number(shipment.revenueRecognizedAmount ?? 0), 0)
  const open = round2(Math.max(
    0,
    Number(order.unearnedRevenueAmount ?? 0) - recognised - Math.max(sweepPriorReversed, priorUnearnedReversed) - Number(order.revenueDeferralUnwoundAmount ?? 0),
  ))
  return { kind: 'ok', open, order: { id: order.id, orderNumber: order.orderNumber, externalOrderNumber: order.externalOrderNumber } }
}
