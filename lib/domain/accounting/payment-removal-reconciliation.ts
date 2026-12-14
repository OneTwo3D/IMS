import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { compareDecimal, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { withdrawRemovalCreditNotesForRestoration, type RestorationWithdrawals } from '@/lib/domain/accounting/removal-credit-note-lifecycle'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { shortfallAfter, type PartialRemovalMeasurement } from '@/lib/domain/accounting/partial-payment-removal'

// ---------------------------------------------------------------------------
// RECORD A MEASURED REMOVAL (o3d-cdhl) - THE ORDER'S FIGURE AND ITS HISTORY MOVE TOGETHER
// ---------------------------------------------------------------------------
//
// `SalesOrder.paymentRemovedForeign` is the order's current shortfall and `PaymentRemovalReconciliation` is the
// record of each change to it. They are written in ONE transaction, and the order write is a compare-and-set on the
// shortfall the measurement started from: a concurrent writer that moved it first makes this one a no-op, so a
// measurement is applied at most once and a recheck that meets the already-recorded figure measures zero.
//
// Nothing here posts to an accounting ledger or raises a credit note. A RESTORATION of any kind (the payment came back, whether the invoice reads part paid or PAID
// again, from either poller path) withdraws the staged removal credit notes it covers IN THIS SAME TRANSACTION, so no restoration path can be recorded without it and a
// credit note is never left to post for money that was received.

export type RecordRemovalOutcome =
  | { outcome: 'recorded'; recordId: string; shortfall: Decimal; /** A restoration only: what happened to the removal credit notes it covers (withdrawn in this same transaction). */ withdrawals?: RestorationWithdrawals }
  | { outcome: 'raced' }
  | { outcome: 'not-applicable'; reason: 'order-not-paid' | 'document-moved' | 'order-missing' }

export async function recordPaymentRemoval(params: {
  orderId: string
  connector: string
  accountingInvoiceId: string
  /** The shortfall on the order when the measurement was taken (null/0 for none). */
  shortfallBefore: DecimalInput
  measurement: Extract<PartialRemovalMeasurement, { kind: 'REMOVED' | 'RESTORED' }>
  matchedPaymentIds: string[]
  now?: Date
}): Promise<RecordRemovalOutcome> {
  const before = params.shortfallBefore == null ? toDecimal(0) : toDecimal(params.shortfallBefore)
  const m = params.measurement
  const after = shortfallAfter(before, m.kind === 'REMOVED' ? { kind: 'REMOVED', removed: m.removed } : { kind: 'RESTORED', restored: m.restored })
  const amount = m.kind === 'REMOVED' ? m.removed : m.restored
  const now = params.now ?? new Date()

  return await db.$transaction(async (tx) => {
    const order = await tx.salesOrder.findUnique({
      where: { id: params.orderId },
      select: { paidAt: true, accountingInvoiceId: true, paymentRemovedForeign: true },
    })
    if (!order) return { outcome: 'not-applicable', reason: 'order-missing' } as const
    if (order.paidAt === null) return { outcome: 'not-applicable', reason: 'order-not-paid' } as const
    if (order.accountingInvoiceId !== params.accountingInvoiceId) return { outcome: 'not-applicable', reason: 'document-moved' } as const

    const current = order.paymentRemovedForeign == null ? toDecimal(0) : toDecimal(order.paymentRemovedForeign)
    if (compareDecimal(current, before) !== 0) return { outcome: 'raced' } as const

    const updated = await tx.salesOrder.updateMany({
      where: {
        id: params.orderId,
        paidAt: { not: null },
        accountingInvoiceId: params.accountingInvoiceId,
        // NULL and 0 are the same "nothing recorded"; a column is never written as 0, so NULL is the only spelling to match.
        paymentRemovedForeign: compareDecimal(before, 0) === 0 ? null : before.toString(),
      },
      data: {
        paymentRemovedForeign: compareDecimal(after, 0) === 0 ? null : after.toString(),
        paymentRemovedAt: compareDecimal(after, 0) === 0 ? null : now,
      },
    })
    if (updated.count !== 1) return { outcome: 'raced' } as const

    const row = await tx.paymentRemovalReconciliation.create({
      data: {
        orderId: params.orderId,
        connector: params.connector,
        accountingInvoiceId: params.accountingInvoiceId,
        kind: m.kind,
        amountForeign: amount.toString(),
        recordedPaidForeign: m.recordedPaid.toString(),
        ledgerPaidForeign: m.ledgerPaid.toString(),
        documentTotalForeign: m.documentTotal.toString(),
        shortfallBeforeForeign: before.toString(),
        shortfallAfterForeign: after.toString(),
        currency: m.currency,
        matchedPaymentIds: params.matchedPaymentIds,
        ledgerAction: m.kind === 'REMOVED' ? 'OPERATOR_DECISION' : 'NONE',
        createdAt: now,
      },
      select: { id: true },
    })
    const withdrawals = m.kind === 'RESTORED' ? await withdrawRemovalCreditNotesForRestoration(tx, params.orderId, amount, now) : undefined
    return { outcome: 'recorded', recordId: row.id, shortfall: after, ...(withdrawals ? { withdrawals } : {}) } as const
  })
}

type ClearedReport = { level: 'WARNING' | 'ERROR'; action: string; description: string; alerts: Array<{ title: string; message: string }> }

/**
 * THE ONE REPORT OF A SHORTFALL CLEARED OUTRIGHT (a full reversal, a payment deleted, Mark Paid toggled off), written ONCE, inside the transaction that did it, by whichever path it
 * was: an activity row on the order and, for everything that needs a person, admin notifications. `ref` is the order NUMBER the operator knows the order by.
 */
export function describeShortfallCleared(ref: string, currency: string, shortfall: DecimalInput, w: RestorationWithdrawals): ClearedReport | null {
  if (w.withdrawn.length === 0 && w.partlyRestored.length === 0 && w.blocked.length === 0 && w.uncreditedResolved.length === 0 && w.handCredits.length === 0) return null
  const shadowed = w.withdrawn.filter((x) => x.shadow).length
  const blockedText = w.blocked.length === 0 ? '' : blockedWithdrawalText(w, currency)
  const partlyText = w.partlyRestored.length === 0 ? '' : `${w.partlyRestored.length} removal(s) were only partly covered: ${w.partlyRestored.map((p) => `${p.missing} ${currency}`).join(' + ')} is still missing and must be credited by hand if it is owed.`
  const handText = w.handCredits.length === 0 ? '' : handCreditWarning(ref, currency, w.handCredits)
  const description = withLedgerCheck(
    `The recorded payment shortfall of order ${ref} (${toDecimal(shortfall).toString()} ${currency}) is cleared (the order is no longer paid), so the removal credit note raised for it was handled: ${w.withdrawn.length} withdrawn.`
    + (shadowed > 0 ? ` ${shadowed} of them were only ever recorded in IMS (the Xero producer hold kept them from being sent): check Xero for a copy somebody posted by hand and reverse it if the money is back.` : '')
    + (w.uncreditedResolved.length > 0 ? ` ${w.uncreditedResolved.length} removal(s) that had no credit note yet were resolved: none will be raised.` : '')
    + (partlyText ? ` ${partlyText}` : '')
    + (blockedText ? ` ${blockedText}` : '')
    + (handText ? ` ${handText}` : ''),
  )
  const alerts: Array<{ title: string; message: string }> = []
  if (blockedText) alerts.push({ title: 'A removal credit note could not be withdrawn', message: description })
  if (partlyText) alerts.push({ title: 'A removed payment was only partly covered', message: description })
  if (handText) alerts.push({ title: 'A hand credit for a removed payment may now be wrong', message: handText })
  return {
    level: w.blocked.length > 0 ? 'ERROR' : 'WARNING',
    action: w.blocked.length > 0 ? 'payment_removal_credit_note_withdraw_blocked' : 'payment_removal_credit_note_withdrawn',
    description,
    alerts,
  }
}

function blockedWithdrawalText(w: RestorationWithdrawals, currency: string): string {
  void currency
  return withLedgerCheck(
    `${w.blocked.length} removal credit note(s) COULD NOT be withdrawn (${w.blocked.map((b) => `${b.refundId ? `refund ${b.refundId}: ` : ''}${b.reasons.join(' ')}`).join(' | ')}): cancel or void each in the accounting system by hand, and do not release the outbound write hold until that is done.`,
  )
}

/** Hand credits are unprotected when money comes back: say which removals were left to a person and that their credit may now be for money that was received. */
export function handCreditWarning(ref: string, currency: string, handCredits: RestorationWithdrawals['handCredits']): string {
  return withLedgerCheck(
    `Money came back on order ${ref} for removal(s) that IMS left to a person to credit by hand (${handCredits.map((h) => `${h.amount} ${currency}${h.state === 'remainder' ? ', the part still missing after an earlier partial restoration' : ''}`).join('; ')}). `
    + 'If a credit note or write-off was raised in the accounting system for them, it may now be for money that was received: check it and reverse or reduce it.',
  )
}

async function persistClearedReport(tx: Prisma.TransactionClient, orderId: string, report: ClearedReport): Promise<void> {
  await tx.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: orderId, action: report.action, tag: 'accounting', level: report.level, description: report.description } })
  if (report.alerts.length === 0) return
  // Admin notifications are written in THIS transaction (an operator path has no later step to raise them), so the report cannot be lost between the commit and a notify.
  const admins = await tx.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } })
  const targets: Array<string | null> = admins.length > 0 ? admins.map((a) => a.id) : [null]
  for (const alert of report.alerts) {
    for (const userId of targets) await tx.notification.create({ data: { userId, type: 'warning', title: alert.title, message: alert.message, actionUrl: `/sales/${orderId}` } })
  }
}

/**
 * Append the history row for a shortfall that is being CLEARED outright by a write that clears or toggles `paidAt` (full reversal,
 * delete-payment settle, Mark Paid toggle). The caller nulls the order's columns in the same transaction; this keeps the history
 * complete, so the shortfall at any past date is the sum of the signed changes up to it (REMOVED +, RESTORED and CLEARED -).
 *
 * A removal credit note still standing for the shortfall must not post on top of it: it is withdrawn here exactly as for a restoration (all or nothing per refund), under the order
 * lock, and the outcome is reported ONCE (activity plus admin alerts, `describeShortfallCleared`) in this same transaction, whichever path called. A withdrawal that was blocked
 * is retried by the poller's sweep (`retryStrandedRemovalWithdrawals`).
 */
export async function appendShortfallCleared(
  tx: Prisma.TransactionClient,
  orderId: string,
  now: Date = new Date(),
): Promise<RestorationWithdrawals | null> {
  await lockSalesOrder(tx, orderId)
  const order = await tx.salesOrder.findUnique({
    where: { id: orderId },
    select: { paymentRemovedForeign: true, accountingInvoiceId: true, accountingInvoiceConnector: true, currency: true, totalForeign: true, orderNumber: true, externalOrderNumber: true },
  })
  if (!order || order.paymentRemovedForeign == null) return null
  const shortfall = toDecimal(order.paymentRemovedForeign)
  if (compareDecimal(shortfall, 0) <= 0) return null
  const total = toDecimal(order.totalForeign)
  await tx.paymentRemovalReconciliation.create({
    data: {
      orderId, connector: order.accountingInvoiceConnector ?? 'unknown', accountingInvoiceId: order.accountingInvoiceId ?? '',
      kind: 'CLEARED', amountForeign: shortfall.toString(), recordedPaidForeign: total.toString(),
      ledgerPaidForeign: total.minus(shortfall).toString(), documentTotalForeign: total.toString(),
      shortfallBeforeForeign: shortfall.toString(), shortfallAfterForeign: '0', currency: order.currency,
      matchedPaymentIds: [], ledgerAction: 'NONE', createdAt: now,
    },
  })
  const withdrawals = await withdrawRemovalCreditNotesForRestoration(tx, orderId, shortfall, now)
  const report = describeShortfallCleared(order.orderNumber ?? order.externalOrderNumber ?? orderId, order.currency, shortfall, withdrawals)
  if (report) await persistClearedReport(tx, orderId, report)
  return withdrawals
}

class RemovalWithdrawalRolledBack extends Error {
  constructor(readonly withdrawals: RestorationWithdrawals) {
    super('a removal credit note could not be withdrawn')
  }
}

/**
 * THE WITHDRAWAL THAT MUST COME BEFORE A FULL REVERSAL'S CHARGEBACK. The chargeback credits the WHOLE order and refuses an order that carries a refund, so a live removal credit note
 * has to be gone first: otherwise the chargeback is skipped (the note counts as a prior refund) and the later clear withdraws the note, leaving nothing credited. Withdrawing the
 * live notes first means exactly one credit for the full amount results (the chargeback). Only LIVE notes are withdrawn here; removals that never got one are resolved by the clear.
 *
 * All or nothing: if any note cannot be withdrawn the whole unit is rolled back and `blocked` is true (the chargeback must NOT be raised, the note may already be in the ledger).
 */
export async function withdrawRemovalCreditNotesBeforeChargeback(
  orderId: string,
  now: Date = new Date(),
): Promise<{ withdrawals: RestorationWithdrawals | null; blocked: boolean }> {
  const quick = await db.salesOrder.findUnique({ where: { id: orderId }, select: { paymentRemovedForeign: true } })
  if (!quick || quick.paymentRemovedForeign == null) return { withdrawals: null, blocked: false }
  try {
    const withdrawals = await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, orderId)
      const order = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { paymentRemovedForeign: true, currency: true, orderNumber: true, externalOrderNumber: true } })
      if (!order || order.paymentRemovedForeign == null) return null
      const shortfall = toDecimal(order.paymentRemovedForeign)
      const w = await withdrawRemovalCreditNotesForRestoration(tx, orderId, shortfall, now, { liveOnly: true })
      if (w.blocked.length > 0) throw new RemovalWithdrawalRolledBack(w)
      const report = describeShortfallCleared(order.orderNumber ?? order.externalOrderNumber ?? orderId, order.currency, shortfall, w)
      if (report) await persistClearedReport(tx, orderId, report)
      return w
    })
    return { withdrawals, blocked: false }
  } catch (error) {
    if (error instanceof RemovalWithdrawalRolledBack) return { withdrawals: error.withdrawals, blocked: true }
    throw error
  }
}
