import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { compareDecimal, currencyMinorUnit, roundMoney, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { REMOVAL_LEDGER_ACTION_SUPERSEDED_BY_RESTORATION, REMOVAL_LEDGER_ACTION_WITHDRAWN, REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK, withdrawRemovalCreditNotesForRestoration, type RestorationWithdrawals } from '@/lib/domain/accounting/removal-credit-note-lifecycle'
import { PARTIAL_REMOVAL_CREDIT_NOTE_SETTING_KEY } from '@/lib/domain/accounting/partial-payment-removal-credit-note'
import { getSettingValue } from '@/lib/settings-store'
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
  const trackUncreditedRemainder = m.kind === 'RESTORED' ? await removalCreditNoteSettingOn() : true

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
    const withdrawals = m.kind === 'RESTORED' ? await withdrawRemovalCreditNotesForRestoration(tx, params.orderId, amount, now, { deferRemainderMark: true, trackUncreditedRemainder }) : undefined
    return { outcome: 'recorded', recordId: row.id, shortfall: after, ...(withdrawals ? { withdrawals } : {}) } as const
  })
}

type ClearedReport = { level: 'INFO' | 'WARNING' | 'ERROR'; action: string; description: string; alerts: Array<{ title: string; message: string; type?: 'info' | 'warning' }> }

/**
 * What else covers the money of a full reversal that ends WITHOUT a chargeback credit note of its own. Whenever one of these applies, the removal is already part of a whole-order credit (or needs none), and a hand credit
 * for it would be a SECOND credit.
 *  - 'chargeback-refused': the chargeback was refused for a person; the whole-order credit note is raised by hand (the reversal alert says so).
 *  - 'voided': the invoice is VOIDED in the ledger, which has already reversed the whole receivable.
 *  - 'wc-refund': WooCommerce refund(s) in the window already reversed revenue. This covers the removal ONLY as far as the refunded GROSS reaches the withdrawn removal amount (see `wcRefundedForeign`);
 *    a smaller refund covers its own part and the REMAINDER is asked for by hand, never "do NOT credit".
 */
export type RemovalClearCoverage = 'chargeback-refused' | 'voided' | 'wc-refund'

const COVERAGE_TEXT: Record<RemovalClearCoverage, string> = {
  'chargeback-refused': 'the chargeback credit note was refused for a person, and the reversal alert covers crediting the WHOLE order',
  voided: 'the invoice is VOIDED in the accounting system, which has already reversed the whole receivable',
  'wc-refund': 'WooCommerce refund(s) already reversed the order by at least the removed amount',
}

/**
 * The GROSS amount (tax included, in the order's currency) that the live WooCommerce refunds of an order created since `since` returned. It is a figure that may only UNDERSTATE (never overstate), because
 * overstating is what tells an operator "do NOT credit it by hand" while money is still owed:
 *  - a refund states its gross when the source gave it (`statedGrossForeign`): used as it stands;
 *  - a legacy refund (no totals basis) or one stamped 'GROSS' is stored gross: used as it stands, never grossed up again;
 *  - a refund stamped 'NET' is grossed up LINE BY LINE from the VAT of its own lines (the VAT the source stated it returned on the line, else the sales line's own stored net and tax), never at the
 *    order's average ratio (wrong on a mixed-rate order). A line, or part of the header total not covered by its lines, that cannot be placed counts at its NET figure, which can only understate;
 *  - a refund of any other basis is counted at its stored figure.
 * Soft-deleted refunds do not count.
 */
export async function sumWcRefundsGrossSince(tx: Prisma.TransactionClient, orderId: string, since: Date): Promise<Decimal> {
  const order = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { currency: true } })
  if (!order) return toDecimal(0)
  const refunds = await tx.salesOrderRefund.findMany({
    where: { orderId, externalRefundId: { not: null }, createdAt: { gte: since }, deletedAt: null },
    select: {
      totalForeign: true, totalsBasis: true, statedGrossForeign: true,
      lines: { select: { totalForeign: true, chargedTaxForeign: true, postedTaxRate: true, salesOrderLine: { select: { totalForeign: true, taxForeign: true } } } },
    },
  })
  let sum = toDecimal(0)
  for (const r of refunds) {
    let gross: Decimal
    if (r.statedGrossForeign != null) gross = toDecimal(r.statedGrossForeign)
    else if (r.totalsBasis === 'NET') gross = netRefundAsGross(r)
    else gross = toDecimal(r.totalForeign)
    sum = sum.plus(roundMoney(gross, order.currency))
  }
  return sum
}

/** A NET refund's gross, built per line; whatever cannot be placed is counted at its net (an understatement, so the hand-credit warning is the one that fires). */
export function netRefundAsGross(r: { totalForeign: DecimalInput; lines: Array<{ totalForeign: DecimalInput; chargedTaxForeign: DecimalInput | null; postedTaxRate?: DecimalInput | null; salesOrderLine: { totalForeign: DecimalInput; taxForeign: DecimalInput } | null }> }): Decimal {
  const header = toDecimal(r.totalForeign)
  let linesNet = toDecimal(0)
  let tax = toDecimal(0)
  // A negative line (a discount) carries negative VAT that is not placed here: the refund counts at its net, which cannot overstate.
  if (r.lines.some((l) => compareDecimal(toDecimal(l.totalForeign), 0) < 0)) return header
  for (const l of r.lines) {
    const net = toDecimal(l.totalForeign)
    linesNet = linesNet.plus(net)
    if (l.chargedTaxForeign != null) {
      const t = toDecimal(l.chargedTaxForeign)
      if (compareDecimal(t, 0) >= 0 && compareDecimal(net, 0) > 0) tax = tax.plus(t)
      continue
    }
    const sl = l.salesOrderLine
    if (!sl) {
      // A monetary-only refund line (no sales line, no stated VAT): its own frozen rate is the rate its credit note posts at.
      if (l.postedTaxRate != null && compareDecimal(l.postedTaxRate, 0) >= 0 && compareDecimal(net, 0) > 0) tax = tax.plus(net.mul(toDecimal(l.postedTaxRate)))
      continue
    }
    const slNet = toDecimal(sl.totalForeign)
    const slTax = toDecimal(sl.taxForeign)
    // Placeable only against a positive stored net, a non-negative stored tax and a credit that is a share (0 to 100%) of that net; otherwise it adds no tax (counted at net).
    if (compareDecimal(slNet, 0) <= 0 || compareDecimal(slTax, 0) < 0 || compareDecimal(net, 0) <= 0 || compareDecimal(net, slNet.mul('1.0001')) > 0) continue
    tax = tax.plus(net.mul(slTax).div(slNet))
  }
  // The lines must account for the header total; if they do not, the header is not proved by them and the whole refund counts at its net.
  if (compareDecimal(linesNet.minus(header).abs(), '0.01') > 0) return header
  return header.plus(tax)
}

/**
 * ONE refund, ONE use. A WooCommerce refund counted as covering a removal cannot also be set against the rest of the payment: of the window's refunded gross `refunded`, the part up to the removal `removal`
 * belongs to the removal, and only the excess is left for the remainder of the reversed payment.
 */
export function splitWcRefundAgainstRemoval(refunded: DecimalInput, removal: DecimalInput, currency: string): { againstRemoval: Decimal; leftForRest: Decimal } {
  const r = roundMoney(refunded, currency)
  const m = roundMoney(removal, currency)
  const against = compareDecimal(r, m) < 0 ? r : m
  const left = r.minus(against)
  return { againstRemoval: against, leftForRest: compareDecimal(left, 0) > 0 ? left : toDecimal(0) }
}

/** The one-use sentence: how much of the window's WooCommerce refund(s) this removal consumed, so the reversal alert's "verify the refund covers the reversal" is not applied to the same money again. */
export function wcSplitText(refunded: DecimalInput | undefined, removal: DecimalInput, currency: string): string {
  const { againstRemoval, leftForRest } = splitWcRefundAgainstRemoval(refunded ?? 0, removal, currency)
  const partial = compareDecimal(roundMoney(refunded ?? 0, currency), roundMoney(removal, currency)) < 0 ? ' (it covers only part of the removal)' : ''
  return ` ${againstRemoval.toString()} ${currency} of the WooCommerce refund(s) is set against this removal${partial} and is NOT available against the rest of the reversed payment: only ${leftForRest.toString()} ${currency} of the refund(s) is left for it.`
}

/** Whole minor units of `amount` in `currency`. */
function minorUnitsOf(amount: DecimalInput, currency: string): Decimal {
  return roundMoney(amount, currency).div(currencyMinorUnit(currency))
}

/**
 * THE ONE REPORT OF A SHORTFALL CLEARED OUTRIGHT (a full reversal, a payment deleted, Mark Paid toggled off), written ONCE, inside the transaction that did it, by whichever path it
 * was: an activity row on the order and, for everything that needs a person, admin notifications. `ref` is the order NUMBER the operator knows the order by.
 */
export type ShortfallClearContext =
  /** Mark Paid toggled off, a payment deleted: the shortfall is cleared, nothing came back and no chargeback is involved. */
  | 'cleared'
  /** A full reversal's clear after its chargeback (raised, or refused for a person to raise): the WHOLE order is credited once. */
  | 'full-reversal'
  /** The withdrawal made AHEAD of a full reversal's chargeback: the shortfall is not cleared yet (the chargeback and the clear follow, and the chargeback may still fail). */
  | 'pre-chargeback'

/** The words of the report that a removal was withdrawn ahead of a chargeback: the writer's template and the stall clock's legacy-report query both use it. */
export const WITHDRAWN_AHEAD_OF_CHARGEBACK_PHRASE = 'AHEAD of the chargeback'

export function describeShortfallCleared(ref: string, currency: string, shortfall: DecimalInput, w: RestorationWithdrawals, context: ShortfallClearContext = 'cleared'): ClearedReport | null {
  if (w.withdrawn.length === 0 && w.partlyRestored.length === 0 && w.blocked.length === 0 && w.uncreditedResolved.length === 0 && w.handCredits.length === 0) return null
  const shadowed = w.withdrawn.filter((x) => x.shadow).length
  const blockedText = w.blocked.length === 0 ? '' : blockedWithdrawalText(w, currency)
  const partlyText = w.partlyRestored.length === 0 ? '' : `${w.partlyRestored.length} removal(s) were only partly covered: ${w.partlyRestored.map((p) => `${p.missing} ${currency}`).join(' + ')} is still missing and must be credited by hand if it is owed.`
  const handText = w.handCredits.length === 0 ? '' : handCreditWarning(ref, currency, w.handCredits, context === 'full-reversal' ? 'full-reversal' : 'cleared')
  const description = withLedgerCheck(
    (context === 'pre-chargeback'
      ? `The payment of order ${ref} was reversed in the ledger in full, so the removal credit note(s) raised for its recorded shortfall (${toDecimal(shortfall).toString()} ${currency}) were withdrawn ${WITHDRAWN_AHEAD_OF_CHARGEBACK_PHRASE} that credits the whole order once: ${w.withdrawn.length} withdrawn. The recorded shortfall stays until the reversal completes. The removal(s) wait in a state of their own (nothing raises a new credit note for them while the reversal is pending); if the payment comes back in part instead of being reversed, they are put back and reported again.`
      : `The recorded payment shortfall of order ${ref} (${toDecimal(shortfall).toString()} ${currency}) is cleared (the order is no longer paid), so the removal credit note raised for it was handled: ${w.withdrawn.length} withdrawn.`)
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

/**
 * Hand credits are unprotected when the shortfall they were raised for moves. `context`: 'restored' (a payment came back), 'cleared' (the shortfall was cleared outright: Mark Paid off, a payment deleted;
 * no money came back) or 'full-reversal' (the payment was reversed in full: the chargeback credits the WHOLE order once, so a hand credit for the removal would be a second credit).
 */
export function handCreditWarning(ref: string, currency: string, handCredits: RestorationWithdrawals['handCredits'], context: 'restored' | 'cleared' | 'full-reversal' = 'restored'): string {
  const list = handCredits.map((h) => `${h.amount} ${currency}${h.state === 'remainder' ? ', the part still missing after an earlier partial restoration' : ''}`).join('; ')
  if (context === 'full-reversal') {
    return withLedgerCheck(
      `The payment on order ${ref} was reversed in full, and the whole order is credited ONCE by the chargeback (or must be, by hand, if the chargeback was refused). IMS had left removal(s) of it to a person to credit by hand (${list}). `
      + 'Any credit note or write-off raised for them in the accounting system is now a SECOND credit on top of the whole-order credit: reverse it.',
    )
  }
  if (context === 'cleared') {
    return withLedgerCheck(
      `The recorded payment shortfall of order ${ref} was cleared (the payment was deleted or the order marked unpaid), for removal(s) that IMS left to a person to credit by hand (${list}). `
      + 'If a credit note or write-off was raised in the accounting system for them, check whether it is still owed and reverse or reduce it if not.',
    )
  }
  return withLedgerCheck(
    `Money came back on order ${ref} for removal(s) that IMS left to a person to credit by hand (${list}). `
    + 'If a credit note or write-off was raised in the accounting system for them, it may now be for money that was received: check it and reverse or reduce it.',
  )
}

/** Whether the partial payment removal credit note setting is on. A failed read counts as on (the tracking is the safe side: it only adds a hand-credit follow-up). */
async function removalCreditNoteSettingOn(): Promise<boolean> {
  try { return (await getSettingValue(PARTIAL_REMOVAL_CREDIT_NOTE_SETTING_KEY)) === 'true' } catch { return true }
}

async function persistClearedReport(tx: Prisma.TransactionClient, orderId: string, report: ClearedReport): Promise<void> {
  await tx.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: orderId, action: report.action, tag: 'accounting', level: report.level, description: report.description } })
  if (report.alerts.length === 0) return
  // Admin notifications are written in THIS transaction (an operator path has no later step to raise them), so the report cannot be lost between the commit and a notify.
  const admins = await tx.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } })
  const targets: Array<string | null> = admins.length > 0 ? admins.map((a) => a.id) : [null]
  for (const alert of report.alerts) {
    for (const userId of targets) await tx.notification.create({ data: { userId, type: alert.type ?? 'warning', title: alert.title, message: alert.message, actionUrl: `/sales/${orderId}` } })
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
  context: Exclude<ShortfallClearContext, 'pre-chargeback'> = 'cleared',
  /** Only for a 'full-reversal' that ended with no chargeback credit note: what else covers the money (then no hand credit is asked for). */
  coverage?: RemovalClearCoverage,
  /** With coverage 'wc-refund': the GROSS the window's WooCommerce refunds returned (`sumWcRefundsGrossSince`), same currency as the order. Missing counts as nothing covered. */
  wcRefundedForeign?: DecimalInput,
): Promise<RestorationWithdrawals | null> {
  await lockSalesOrder(tx, orderId)
  const order = await tx.salesOrder.findUnique({
    where: { id: orderId },
    select: { paymentRemovedForeign: true, accountingInvoiceId: true, accountingInvoiceConnector: true, currency: true, totalForeign: true, orderNumber: true, externalOrderNumber: true },
  })
  if (!order || order.paymentRemovedForeign == null) return null
  const shortfall = toDecimal(order.paymentRemovedForeign)
  if (compareDecimal(shortfall, 0) <= 0) return null
  // The shortfall is going away: a removal withdrawn ahead of a chargeback is final now (nothing is left to credit it for).
  const finalised = await finalizeRemovalsWithdrawnForChargeback(tx, orderId)
  // A removal withdrawn ahead of a chargeback that was NEVER raised is final too, but the earlier report promised a follow-up. Say what happened: either money is genuinely still owed back (ask for a hand credit),
  // or something else covers it (a refused chargeback credited by hand, a VOIDED invoice, a WooCommerce refund) and a hand credit would be a SECOND credit (say NOT to credit it).
  if (finalised.length > 0 && !(await tx.salesOrderRefund.findFirst({ where: { orderId, chargeback: true, deletedAt: null }, select: { id: true } }))) {
    const ref = order.orderNumber ?? order.externalOrderNumber ?? orderId
    const sum = (rows: typeof finalised) => rows.map((f) => `${f.amount} ${order.currency}`).join(' + ')
    const noted = finalised.filter((f) => f.refundId !== null)
    const unnoted = finalised.filter((f) => f.refundId === null)
    const parts = [
      noted.length > 0 ? `${noted.length} removal credit note(s) IMS withdrew (${sum(noted)})` : '',
      unnoted.length > 0 ? `${unnoted.length} removal(s) that never had a credit note (${sum(unnoted)})` : '',
    ].filter(Boolean).join(' and ')
    // 'wc-refund' covers only as much as the refunded gross reaches (compared in minor units, one unit of tolerance for the grossing-up of a net refund). The rest is credited by nothing.
    let uncovered: string | null = null
    let wcPartText = ''
    if (coverage === 'wc-refund') {
      // Measured against the whole recorded shortfall, the figure the split text and the reversal alert use (it includes the finalised removals), so a refund between the two is reported as partly covering.
      const owed = toDecimal(shortfall)
      const refunded = toDecimal(wcRefundedForeign ?? 0)
      const gap = minorUnitsOf(owed, order.currency).minus(minorUnitsOf(refunded, order.currency))
      if (compareDecimal(gap, 1) > 0) {
        uncovered = roundMoney(owed.minus(refunded), order.currency).toString()
        wcPartText = compareDecimal(refunded, 0) > 0 ? `WooCommerce refund(s) of ${roundMoney(refunded, order.currency).toString()} ${order.currency} in the window reversed only part of it. ` : 'No WooCommerce refund amount could be established for it. '
      }
    }
    if (coverage && uncovered === null) {
      const message = withLedgerCheck(
        `The recorded payment shortfall of order ${ref} is cleared by a full reversal that raised no chargeback credit note of its own: ${COVERAGE_TEXT[coverage]}. The removal(s) of it (${parts}) are part of that and need NO credit of their own. `
        + 'Do NOT credit them by hand: that would be a second credit.'
        + (coverage === 'wc-refund' ? wcSplitText(wcRefundedForeign, shortfall, order.currency) : ''),
      )
      await persistClearedReport(tx, orderId, {
        level: 'INFO', action: 'payment_removal_withdrawn_covered_by_reversal', description: message,
        alerts: [{ title: 'A removal was withdrawn: do NOT credit it by hand', message, type: 'info' }],
      })
    } else {
      const message = withLedgerCheck(
        uncovered !== null
          ? `The recorded payment shortfall of order ${ref} is cleared, but no chargeback credit note exists for the full reversal that its removal(s) were withdrawn ahead of. ${wcPartText}The whole recorded shortfall was ${shortfall.toString()} ${order.currency} (${parts} of it): ${uncovered} ${order.currency} of the shortfall is NOT credited by anything. `
            + `IMS did not credit that money: credit ${uncovered} ${order.currency} by hand if it is still owed.`
          : `The recorded payment shortfall of order ${ref} is cleared, but no chargeback credit note exists for the full reversal that its removal(s) were withdrawn ahead of, and no other credit covers them. ${parts} ${finalised.length === 1 ? 'is' : 'are'} therefore NOT credited by anything: `
            + 'IMS did not credit that money. Credit it by hand if it is still owed.',
      )
      await persistClearedReport(tx, orderId, {
        level: 'WARNING', action: 'payment_removal_withdrawn_without_chargeback', description: message,
        alerts: [{ title: 'A removal credit note was withdrawn but no chargeback credited it', message }],
      })
    }
  }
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
  const withdrawals = await withdrawRemovalCreditNotesForRestoration(tx, orderId, shortfall, now, { trackUncreditedRemainder: await removalCreditNoteSettingOn() })
  const report = describeShortfallCleared(order.orderNumber ?? order.externalOrderNumber ?? orderId, order.currency, shortfall, withdrawals, context)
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
      const w = await withdrawRemovalCreditNotesForRestoration(tx, orderId, shortfall, now, { liveOnly: true, forChargeback: true })
      if (w.blocked.length > 0) throw new RemovalWithdrawalRolledBack(w)
      // EVERY removal the raise step could still credit is held while the reversal is pending, not only the ones that had a note: a removal still waiting for its credit note (transient retry, over the per-poll cap,
      // reopened earlier) would otherwise get a fresh note on an order whose payment is fully reversed. Only while the setting is on (with it off nothing is raised and a removal stays an operator decision).
      // FAIL CLOSED: a settings read that fails holds the removals too (the held state is inert while the setting is off, and the reopen and the finalise already handle it), instead of skipping the hold on a
      // read error and letting the retry sweep raise a fresh note on an order whose payment is fully reversed.
      let holdWaiting = true
      let heldCount = 0
      try { holdWaiting = (await getSettingValue(PARTIAL_REMOVAL_CREDIT_NOTE_SETTING_KEY)) === 'true' } catch { holdWaiting = true }
      if (holdWaiting) {
        const held = await tx.paymentRemovalReconciliation.updateMany({ where: { orderId, kind: 'REMOVED', refundId: null, ledgerAction: 'OPERATOR_DECISION' }, data: { ledgerAction: REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK } })
        heldCount = held.count
      }
      // Every hold (a credit note withdrawn, or a removal that never had one) is stamped, and ONLY this stamp starts the stall clock: a restoration's withdrawal report is not a hold, so an older unrelated report cannot start it.
      if (heldCount > 0 || w.withdrawn.length > 0) await tx.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: orderId, action: REMOVAL_HELD_FOR_CHARGEBACK_ACTION, tag: 'accounting', level: 'INFO', description: `${heldCount + w.withdrawn.length} removal(s) of order ${order.orderNumber ?? order.externalOrderNumber ?? orderId} held while the full reversal's chargeback is pending.` } })
      const report = describeShortfallCleared(order.orderNumber ?? order.externalOrderNumber ?? orderId, order.currency, shortfall, w, 'pre-chargeback')
      if (report) await persistClearedReport(tx, orderId, report)
      return w
    })
    return { withdrawals, blocked: false }
  } catch (error) {
    if (error instanceof RemovalWithdrawalRolledBack) return { withdrawals: error.withdrawals, blocked: true }
    throw error
  }
}

/** The activity action stamped each time removals are held ahead of a full reversal's chargeback (a credit note withdrawn, or a removal that never had one). The stall clock starts from it. */
export const REMOVAL_HELD_FOR_CHARGEBACK_ACTION = 'payment_removal_held_for_chargeback'

/** The total of the removals waiting for their chargeback (WITHDRAWN_FOR_CHARGEBACK): exactly the set `finalizeRemovalsWithdrawnForChargeback` finalises. Call under the order lock. */
export async function removalsAwaitingChargebackTotal(tx: Prisma.TransactionClient, orderId: string): Promise<Decimal> {
  const records = await tx.paymentRemovalReconciliation.findMany({ where: { orderId, kind: 'REMOVED', ledgerAction: REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK }, select: { amountForeign: true } })
  return records.reduce((acc, r) => acc.plus(toDecimal(r.amountForeign)), toDecimal(0))
}

/**
 * THE REMOVAL A WOOCOMMERCE REFUND IS SPLIT AGAINST, for the reversal alert (call under the order lock). The gates are the clear's own (`appendShortfallCleared`): a recorded shortfall, and no chargeback refund
 * (a chargeback credits the whole order, so no removal report is written). The figure is the whole recorded shortfall (the removals withdrawn ahead of the chargeback plus any removal waiting or carrying a live credit note
 * that the clear then withdraws), so a mixed state does not under-state the removal. Best effort: the alert and the
 * clear are separate transactions, so a refund or removal change between them can still make the report differ; the report is authoritative.
 */
export async function removalForRefundSplit(tx: Prisma.TransactionClient, orderId: string): Promise<{ removal: Decimal; currency: string } | null> {
  const order = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { paymentRemovedForeign: true, currency: true } })
  if (!order || order.paymentRemovedForeign == null) return null
  const shortfall = toDecimal(order.paymentRemovedForeign)
  if (compareDecimal(shortfall, 0) <= 0) return null
  if (await tx.salesOrderRefund.findFirst({ where: { orderId, chargeback: true, deletedAt: null }, select: { id: true } })) return null
  // The WHOLE recorded removal: the shortfall includes the removals withdrawn ahead of a chargeback, so a removal recorded after that withdrawal (still waiting, or carrying a live note) is counted against the refund too.
  // The larger of the two guards a record the shortfall no longer holds.
  const awaiting = await removalsAwaitingChargebackTotal(tx, orderId)
  return { removal: compareDecimal(awaiting, shortfall) > 0 ? awaiting : shortfall, currency: order.currency }
}

/**
 * A removal withdrawn ahead of a chargeback becomes final once the reversal is complete or the shortfall is gone: one that had a credit note becomes WITHDRAWN, one that never got a note (held while the reversal was
 * pending) is SUPERSEDED (nothing is left to credit it for). Returns the records finalised, so a caller can report them. Under the order lock, inside the caller's transaction.
 */
export async function finalizeRemovalsWithdrawnForChargeback(tx: Prisma.TransactionClient, orderId: string): Promise<Array<{ id: string; amount: string; refundId: string | null }>> {
  const records = await tx.paymentRemovalReconciliation.findMany({ where: { orderId, kind: 'REMOVED', ledgerAction: REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK }, select: { id: true, amountForeign: true, refundId: true } })
  const done: Array<{ id: string; amount: string; refundId: string | null }> = []
  for (const rec of records) {
    const upd = await tx.paymentRemovalReconciliation.updateMany({
      where: { id: rec.id, ledgerAction: REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK },
      data: { ledgerAction: rec.refundId === null ? REMOVAL_LEDGER_ACTION_SUPERSEDED_BY_RESTORATION : REMOVAL_LEDGER_ACTION_WITHDRAWN },
    })
    if (upd.count === 1) done.push({ id: rec.id, amount: rec.amountForeign.toString(), refundId: rec.refundId })
  }
  return done
}

/**
 * A REMOVAL WITHDRAWN AHEAD OF A CHARGEBACK WAITS FOR THAT CHARGEBACK, IN A STATE OF ITS OWN (WITHDRAWN_FOR_CHARGEBACK). `withdrawRemovalCreditNotesBeforeChargeback` commits on its own, ahead of the chargeback,
 * and the chargeback may be deferred (a shipment not journaled yet), still pending accounting, or failed: none of those may raise a new removal credit note (the raise step only takes OPERATOR_DECISION), and
 * none may hand the removal to a person on an order already credited in full. The reversal's completion finalises the record (appendShortfallCleared).
 *
 * The ONE case that needs the removal back is the original gap: the payment is no longer fully reversed (the ledger holds it in part again, or in full) while the order still records the shortfall, so the
 * reversal never completes and nothing would ever credit the removal. The poller calls this then, and only then. It puts the records back as waiting for a credit note (the same poll's restoration, if any,
 * resolves them against what came back), under the order lock, only where the order still records a shortfall that holds them and NO chargeback refund exists (one that does has credited the whole order: the
 * records are finalised instead). Returns how many were put back.
 */
export async function reopenRemovalsPendingChargeback(orderId: string, reason: string): Promise<number> {
  const pending = await db.paymentRemovalReconciliation.count({ where: { orderId, kind: 'REMOVED', ledgerAction: REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK } })
  if (pending === 0) return 0
  return await db.$transaction(async (tx) => {
    await lockSalesOrder(tx, orderId)
    const order = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { paymentRemovedForeign: true, orderNumber: true, externalOrderNumber: true, currency: true } })
    if (!order) return 0
    if (await tx.salesOrderRefund.findFirst({ where: { orderId, chargeback: true, deletedAt: null }, select: { id: true } })) {
      await finalizeRemovalsWithdrawnForChargeback(tx, orderId)
      return 0
    }
    // A pending record that the order's shortfall no longer holds (a restoration took the shortfall below it, or the shortfall is gone) can never be put back: left as it is, it would block every removal credit note
    // of the order for ever. It is FINALISED instead (a note it had is WITHDRAWN, one that never had one SUPERSEDED) and reported.
    let free = order.paymentRemovedForeign == null ? toDecimal(0) : toDecimal(order.paymentRemovedForeign)
    const records = await tx.paymentRemovalReconciliation.findMany({
      where: { orderId, kind: 'REMOVED', ledgerAction: REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK },
      select: { id: true, amountForeign: true, refundId: true }, orderBy: { createdAt: 'desc' },
    })
    let reopened = 0
    let total = toDecimal(0)
    const dropped: Array<{ amount: string }> = []
    for (const rec of records) {
      if (compareDecimal(free, rec.amountForeign) < 0) {
        const fin = await tx.paymentRemovalReconciliation.updateMany({
          where: { id: rec.id, ledgerAction: REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK },
          data: { ledgerAction: rec.refundId === null ? REMOVAL_LEDGER_ACTION_SUPERSEDED_BY_RESTORATION : REMOVAL_LEDGER_ACTION_WITHDRAWN },
        })
        if (fin.count === 1) dropped.push({ amount: rec.amountForeign.toString() })
        continue
      }
      const put = await tx.paymentRemovalReconciliation.updateMany({ where: { id: rec.id, ledgerAction: REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK }, data: { ledgerAction: 'OPERATOR_DECISION', refundId: null } })
      if (put.count !== 1) continue
      free = free.minus(rec.amountForeign)
      total = total.plus(rec.amountForeign)
      reopened++
    }
    if (dropped.length > 0) {
      const ref = order.orderNumber ?? order.externalOrderNumber ?? orderId
      const message = withLedgerCheck(
        `${dropped.length} removal(s) of order ${ref} (${dropped.map((d) => `${d.amount} ${order.currency}`).join(' + ')}) were withdrawn ahead of a full reversal's chargeback that did not happen, and the order's recorded shortfall no longer includes them (the money came back or the shortfall moved). `
        + 'IMS raises no credit for them and they no longer block the order. Check the invoice in the accounting system: credit something by hand only if it still shows money as missing that no other credit covers.',
      )
      await persistClearedReport(tx, orderId, {
        level: 'WARNING', action: 'payment_removal_withdrawal_released', description: message,
        alerts: [{ title: 'A removal withdrawn ahead of a chargeback was released', message }],
      })
    }
    if (reopened === 0) return 0
    const ref = order.orderNumber ?? order.externalOrderNumber ?? orderId
    const message = withLedgerCheck(
      `The removal credit note(s) of order ${ref} were withdrawn ahead of a full reversal's chargeback, but the payment is no longer fully reversed (${reason}) and no chargeback was raised. ${reopened} removal(s) (${total.toString()} ${order.currency}) were put back as waiting for a credit note: IMS raises a new one while the partial removal credit note setting is on, otherwise they are an operator decision again. If the payment has come back meanwhile, nothing is credited.`,
    )
    await persistClearedReport(tx, orderId, {
      level: 'WARNING', action: 'payment_removal_withdrawal_reopened', description: message,
      alerts: [{ title: 'A removal withdrawn ahead of a chargeback was put back', message }],
    })
    return reopened
  })
}
