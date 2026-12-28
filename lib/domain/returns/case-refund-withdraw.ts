/**
 * WITHDRAWING A REFUND REQUEST THAT HAS NOT BEEN PAID. The caller has checked `sales.refund`.
 *
 * Nothing of the refund's money was posted: the credit note and the revenue pair are dropped with it. Where the order's first nightly batch ran
 * while the request waited, it took the request out of the revenue it deferred: that part is deferred again. The stock entry it sent at the request
 * (DR Inventory / CR Allocated Inventory) is cancelled where it was never sent, else countered. The refund row is kept, marked deleted, with its
 * lines in the deletion record; the case owes the units and the money again, and the order's stock is reserved again. A paid refund is never
 * withdrawn.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { refreshShopRefundSplits } from '@/lib/domain/sales/shop-refund-tasks'
import { queueAccountingSyncTxWithOutcome } from '@/lib/accounting'
import { isRegisteredAccountingConnector } from '@/lib/connectors/accounting-registry'
import { REFUND_ACCOUNTING_LOCK_KEY } from '@/lib/db/advisory-locks'
import { db } from '@/lib/db'
import { voidMirroredAccountingEventsForOrder } from '@/lib/domain/accounting/accounting-event-mirror'
import { ledgerStanding, mayHaveReachedLedger } from '@/lib/domain/accounting/ledger-standing'
import { ReturnCaseError } from '@/lib/domain/returns/errors'
import { autoConfirmStoppedInTx } from '@/lib/domain/returns/return-stop'
import { restageReturnCase, restageReturnCasesOfOrder } from '@/lib/domain/returns/stage'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { refundDeleteCounterDate, refundDispositionAfterDelete } from '@/lib/domain/sales/refund-delete-policy'
import { classifyRefundSyncRow, retireNeverSentSyncRow, swappedLines, SYNC_ROW_SELECT } from '@/lib/domain/sales/refund-delete-service'
import { orderStampsToRestore, parseRefundHeldEntries, REFUND_ORDER_STAMP_SELECT } from '@/lib/domain/sales/refund-held-entries'
import { REFUND_PAYMENT_WAITING } from '@/lib/domain/sales/refund-payment-hold'
import { resolveRefundReservationReleaseOutbox } from '@/lib/domain/sales/refund-reservation-release-outbox'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'

type Tx = Prisma.TransactionClient

/**
 * A step run inside the withdrawal's transaction, under the order lock, before anything is changed. It may refuse with a plain sentence (a payment
 * attempt is still out) or write what goes with the withdrawal (store credit given back). A throw rolls everything back.
 */
export type BeforeWithdraw = (tx: Tx, refund: { refundId: string; orderId: string }) => Promise<{ refuse?: string } | void>

export type WithdrawCaseRefundInput = {
  caseId: string
  refundId: string
  actorId: string | null
  beforeWithdraw?: BeforeWithdraw
}

export type WithdrawCaseRefundResult = {
  alreadyWithdrawn: boolean
  /** Withdrawn, and something after it needs a person. */
  warning?: string
}

function refuse(message: string): never {
  throw new ReturnCaseError('refund_refused', message)
}

export async function withdrawCaseRefund(input: WithdrawCaseRefundInput, now: Date = new Date()): Promise<WithdrawCaseRefundResult> {
  if (!(await readReturnCasesEnabled(db))) throw new ReturnCaseError('switched_off', 'return cases are switched off')

  const done = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REFUND_ACCOUNTING_LOCK_KEY})`
    const owner = await tx.salesOrderRefund.findFirst({ where: { id: input.refundId, returnCaseId: input.caseId }, select: { orderId: true } })
    if (!owner) throw new ReturnCaseError('refund_not_found', 'This refund request is not on the case.')
    const orderId = owner.orderId
    await lockSalesOrder(tx, orderId)
    // soft-delete exception: a second withdrawal reads the row the first one marked.
    const refund = await tx.salesOrderRefund.findUniqueOrThrow({
      where: { id: input.refundId },
      select: {
        id: true, deletedAt: true, paymentState: true, heldEntries: true, externalRefundId: true, storeCreditRefund: true, accountingRetryRequired: true,
        accountingCreditNoteId: true, creditNoteNumber: true, deferralAdjustmentRef: true, returnCostSplit: true, returnInTransit: true,
        totalBase: true, totalForeign: true, payments: { select: { id: true } }, lines: true,
      },
    })
    // Withdrawn before. What had to follow it may still be owed (a crash, a failed write): the retry does it.
    if (refund.deletedAt) {
      const record = await tx.salesOrderRefundDeletion.findUnique({ where: { refundId: refund.id }, select: { followUpsDoneAt: true, reversal: true } })
      const lines = (record?.reversal as { lines?: WithdrawnLine[] } | null)?.lines ?? []
      return { withdrawnBefore: true, owed: record !== null && record.followUpsDoneAt === null, orderId, productIds: productIdsOf(lines), units: tookUnits(lines) }
    }
    if (refund.paymentState !== REFUND_PAYMENT_WAITING || refund.externalRefundId !== null || refund.storeCreditRefund || refund.payments.length > 0) {
      refuse('This refund has been paid, so it cannot be withdrawn.')
    }
    if (refund.accountingRetryRequired) refuse('This refund\'s stock entry is still to be queued. Use "Retry Accounting", then withdraw the request.')
    if (refund.accountingCreditNoteId !== null || refund.returnCostSplit !== null || refund.returnInTransit) {
      refuse('This refund has entries that a withdrawal cannot take back. Correct it in the accounts instead.')
    }
    const step = await input.beforeWithdraw?.(tx, { refundId: refund.id, orderId })
    if (step?.refuse) refuse(step.refuse)

    const reversal: Record<string, unknown> = { [WITHDRAWAL_MARK]: true, movements: [], layers: [], retired: [], subledger: [], lines: JSON.parse(JSON.stringify(refund.lines)) }

    // ---- the stock entry: cancelled where never sent, countered where it may be in the accounts ----
    const rows = await tx.accountingSyncLog.findMany({ where: { referenceType: 'SalesOrderRefund', referenceId: refund.id }, select: SYNC_ROW_SELECT })
    for (const row of rows) {
      if (ledgerStanding(row) === 'SHADOW_NOT_SENT_BY_IMS') continue
      if (row.type !== 'UNEARNED_REV_REVERSAL' && row.type !== 'ALLOCATION_REVERSAL') {
        if (mayHaveReachedLedger(row)) refuse('This refund has an accounting entry that a withdrawal cannot take back.')
        continue
      }
      const verdict = classifyRefundSyncRow(row, 'stock journal')
      if (verdict.kind === 'refuse') refuse(verdict.refusal.message)
      if (verdict.kind === 'retire') {
        if (!await retireNeverSentSyncRow(tx, row, 'Cancelled: the refund this journal belonged to was withdrawn before it posted.')) {
          refuse('The stock entry of this refund is being sent to the accounts now. Try again in a few minutes.')
        }
        await voidMirroredAccountingEventsForOrder(tx, { types: [row.type], referenceType: 'SalesOrderRefund', referenceId: refund.id, reason: 'refund request withdrawn' })
        ;(reversal.retired as unknown[]).push({ syncLogId: row.id, type: row.type, how: 'retire' })
      } else if (verdict.kind === 'posted') {
        const payload = (row.payload ?? {}) as Record<string, unknown>
        const lines = swappedLines(payload)
        if (!lines || !isRegisteredAccountingConnector(row.connector)) refuse('The stock entry of this refund cannot be reversed. Correct it in the accounts.')
        const outcome = await queueAccountingSyncTxWithOutcome(tx, {
          type: row.type,
          referenceType: 'SalesOrderRefundDeletion',
          referenceId: refund.id,
          idempotencyKey: `refund-withdraw:${refund.id}:${row.id}`,
          chartConnector: row.connector,
          connector: row.connector,
          payload: {
            date: refundDeleteCounterDate(typeof payload.date === 'string' ? payload.date : null, now),
            reference: `Refund request withdrawn: ${refund.id}`,
            narration: 'A refund request was withdrawn: its stock entry is reversed',
            lines,
          },
        })
        if (!outcome.queued && outcome.reason !== 'already-queued' && outcome.reason !== 'shadowed') refuse(`The reversal of the stock entry could not be queued (${outcome.reason ?? 'refused'}), so the request stands.`)
        ;(reversal.retired as unknown[]).push({ syncLogId: row.id, type: row.type, how: 'countered' })
      }
    }

    const netted = refund.deferralAdjustmentRef === null ? null : await deferAgain(tx, { orderId, refundId: refund.id, ref: refund.deferralAdjustmentRef, totalBase: refund.totalBase }, now)
    // Kept with the deletion: a rebuild of the lost adjustment journal still has to include it (daily-sync.ts).
    if (netted) reversal.netted = netted

    await resolveRefundReservationReleaseOutbox(refund.id, { client: tx as never })
    await tx.wmsOperatorTask.updateMany({
      where: { connector: 'woocommerce', reason: 'SHOP_REFUND_DUE', externalOrderId: refund.id, status: 'OPEN' },
      data: { status: 'DONE', doneAt: now, doneBy: input.actorId },
    })

    // ---- the record: kept, marked deleted; its lines live in the deletion record, so no reader counts their units or money ----
    await tx.salesOrderRefundLine.deleteMany({ where: { refundId: refund.id } })
    await tx.salesOrderRefund.update({
      where: { id: refund.id },
      // Nothing of it stands in the accounts, so the figures later refunds net off are zero.
      data: {
        deletedAt: now, deletedById: input.actorId, deleteReason: WITHDRAW_REASON,
        unearnedReversedAmount: 0, unearnedReversalParkedAmount: null, allocatedReliefAmount: 0, deferralAdjustmentRef: null,
      },
    })
    // The withdrawn money is free again: the tasks of the order's other refunds may now ask for more of theirs in money.
    await refreshShopRefundSplits(tx, orderId)
    await tx.returnCaseAmount.updateMany({ where: { caseId: input.caseId, refundId: refund.id }, data: { refundId: null } })

    // ---- the order's refund state, and the marks a full refund cleared ----
    const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { totalBase: true, taxBase: true, storeCreditForeign: true, storeCreditAssessment: true, fxRateToBase: true, refundStatus: true, ...REFUND_ORDER_STAMP_SELECT } })
    const remaining = await tx.salesOrderRefund.findMany({ where: { orderId, deletedAt: null }, select: { totalBase: true, totalsBasis: true, heldEntries: true } })
    const disposition = refundDispositionAfterDelete({ orderTotalBase: order.totalBase, orderTaxBase: order.taxBase, orderStoreCreditForeign: order.storeCreditForeign, orderStoreCreditAssessment: order.storeCreditAssessment, orderFxRateToBase: order.fxRateToBase, remaining })
    if (disposition === null) refuse('An earlier refund of this order has no recorded VAT basis, so the order\'s refund state cannot be worked out.')
    const marks = [refund, ...remaining].flatMap((row) => parseRefundHeldEntries(row.heldEntries)?.stampsBefore ?? [])
    const restored = order.refundStatus === 'FULL' && disposition !== 'FULL' ? orderStampsToRestore(order, marks) : {}
    // The revenue goes back into deferral only on an order that says it is deferred: without the mark the next batch would defer it again.
    if (netted && !order.revenueDeferredDate && !restored.revenueDeferredDate) refuse(CANNOT_DEFER_AGAIN)
    await tx.salesOrder.update({
      where: { id: orderId },
      data: {
        refundStatus: disposition, ...restored,
        ...(netted ? { unearnedRevenueAmount: { increment: netted.amount } } : {}),
      },
    })

    await tx.salesOrderRefundDeletion.create({
      data: {
        refundId: refund.id, orderId, creditNoteNumber: refund.creditNoteNumber, accountingCreditNoteId: null,
        totalBase: refund.totalBase, totalForeign: refund.totalForeign, reason: WITHDRAW_REASON,
        deletedById: input.actorId, deletedAt: now, voidSyncLogId: null, reversal: reversal as Prisma.InputJsonValue,
      },
    })

    // ---- the case ----
    const events = await tx.returnCaseEvent.findMany({ where: { caseId: input.caseId, code: 'refund_requested' }, select: { data: true } })
    const paidEarly = events.map((event) => event.data as { refundId?: string; payBeforeSet?: string[] } | null).find((data) => data?.refundId === refund.id)?.payBeforeSet ?? []
    if (paidEarly.length > 0) await tx.returnCaseLine.updateMany({ where: { id: { in: paidEarly } }, data: { payBeforeGoods: false, payBeforeGoodsReason: null } })
    await autoConfirmStoppedInTx(tx, orderId, input.caseId)
    await restageReturnCase(tx, input.caseId, { code: 'refund_withdrawn', now, actorId: input.actorId, data: { refundId: refund.id, ...(input.beforeWithdraw ? { byShop: true } : {}) } })
    // The money of the request is owed again: another case of the order that closed for want of it opens again.
    await restageReturnCasesOfOrder(tx, orderId, { code: 'order_refunded', now, actorId: input.actorId, data: { refundId: refund.id } }, { onlyIfChanged: true })
    await tx.activityLog.create({
      data: {
        entityType: 'SALES_ORDER', entityId: orderId, action: 'refund_request_withdrawn', tag: 'sales', level: 'INFO', userId: input.actorId,
        description: 'A refund request of a return case was withdrawn before it was paid. No credit note was raised.',
        metadata: { refundId: refund.id, returnCaseId: input.caseId },
      },
    })
    return { withdrawnBefore: false, owed: true, orderId, productIds: productIdsOf(refund.lines), units: tookUnits(refund.lines) }
  }, { maxWait: 30_000, timeout: 60_000 })

  if (!done.owed) return { alreadyWithdrawn: done.withdrawnBefore }
  const { warning, retry } = await reserveAgain(done.orderId, done.productIds, done.units)
  // Marked done only when nothing is left that asking again could do.
  if (!retry) await markFollowUpsDone(input.refundId)
  else await warnFollowUpOwed(done.orderId, input.refundId, warning ?? '').catch((error: unknown) => console.error('[return-cases] could not record an owed withdrawal follow-up', error))
  return { alreadyWithdrawn: done.withdrawnBefore, ...(warning ? { warning } : {}) }
}

const WITHDRAW_REASON = 'Refund request withdrawn'
const CANNOT_DEFER_AGAIN = 'The nightly batch took this request out of the deferred revenue, and IMS cannot take that back by itself. Correct it in the accounts instead.'

/**
 * THE FIRST NIGHTLY BATCH TOOK THE WAITING REQUEST OUT OF THE DEFERRED REVENUE (DR unearned / CR sales in its adjustment journal). The counter
 * entry puts that part back, for the amount the journal states for this refund; the caller raises the order's deferral by the same amount.
 */
async function deferAgain(
  tx: Tx,
  refund: { orderId: string; refundId: string; ref: string; totalBase: Prisma.Decimal },
  now: Date,
): Promise<{ ref: string; amount: number }> {
  const batches = await tx.accountingSyncLog.findMany({
    where: { type: 'DAILY_BATCH_REVENUE_DEFERRAL', referenceId: refund.ref, status: { not: 'CANCELLED' } },
    orderBy: { createdAt: 'desc' },
    select: { connector: true, payload: true },
  })
  const row = batches[0]
  const payload = (row?.payload ?? {}) as { date?: string; lines?: Array<{ accountCode?: string; debit?: number; credit?: number }>; refundAdjustments?: Array<{ refundId: string | null; amount: number }> }
  const amount = (payload.refundAdjustments ?? []).filter((entry) => entry.refundId === refund.refundId).reduce((sum, entry) => sum + entry.amount, 0)
  const unearned = payload.lines?.find((line) => (line.debit ?? 0) > 0)?.accountCode
  const sales = payload.lines?.find((line) => (line.credit ?? 0) > 0)?.accountCode
  if (!row || !(amount > 0) || !unearned || !sales || !isRegisteredAccountingConnector(row.connector)) refuse(CANNOT_DEFER_AGAIN)
  // With goods sent before the order was paid, the batch divided several requests between sent and unsent goods in their order: one of them
  // cannot be taken out again on its own.
  const others = await tx.salesOrderRefund.count({ where: { orderId: refund.orderId, id: { not: refund.refundId }, deletedAt: null, deferralAdjustmentRef: { not: null } } })
  if (others > 0 && await tx.shipment.count({ where: { orderId: refund.orderId, cogsRelievedFromInventoryAt: { not: null } } }) > 0) refuse(CANNOT_DEFER_AGAIN)
  const description = 'Refund request withdrawn: revenue deferred again'
  const outcome = await queueAccountingSyncTxWithOutcome(tx, {
    type: 'UNEARNED_REV_REVERSAL',
    referenceType: 'SalesOrderRefundDeletion',
    referenceId: refund.refundId,
    idempotencyKey: `refund-withdraw:${refund.refundId}:deferral`,
    chartConnector: row.connector,
    connector: row.connector,
    payload: {
      date: refundDeleteCounterDate(payload.date ?? null, now),
      reference: `Refund request withdrawn: ${refund.refundId}`,
      narration: 'A refund request was withdrawn: the revenue the nightly batch took out of the deferral for it is deferred again',
      lines: [{ accountCode: sales, description, debit: amount }, { accountCode: unearned, description, credit: amount }],
    },
  })
  if (!outcome.queued && outcome.reason !== 'already-queued' && outcome.reason !== 'shadowed') refuse(`The entry that defers the revenue again could not be queued (${outcome.reason ?? 'refused'}), so the request stands.`)
  return { ref: refund.ref, amount }
}
const FOLLOW_UP_FAILED = 'refund_withdraw_followup_failed'
/** Set on the deletion record of a withdrawal: the reason alone is free text a person may also type when deleting a refund. */
const WITHDRAWAL_MARK = 'caseRefundWithdrawal'

const markFollowUpsDone = (refundId: string) => db.salesOrderRefundDeletion.updateMany({ where: { refundId, followUpsDoneAt: null }, data: { followUpsDoneAt: new Date() } })

/** Once per refund: what a person sees while the follow-up is owed. The sweep keeps trying. True when this call wrote it. */
async function warnFollowUpOwed(orderId: string, refundId: string, warning: string): Promise<boolean> {
  const told = await db.activityLog.findFirst({
    where: { entityType: 'SALES_ORDER', entityId: orderId, action: FOLLOW_UP_FAILED, metadata: { path: ['refundId'], equals: refundId } },
    select: { id: true },
  })
  if (told) return false
  await db.activityLog.create({
    data: {
      entityType: 'SALES_ORDER', entityId: orderId, action: FOLLOW_UP_FAILED, tag: 'sales', level: 'WARNING',
      description: `A refund request was withdrawn, and the step after it did not finish. ${warning} IMS tries again by itself.`,
      metadata: { refundId },
    },
  })
  return true
}

/**
 * THE FOLLOW-UPS OF WITHDRAWALS THAT ARE STILL OWED, after a crash or a failed step: reserve the stock again and queue the shop's stock figure.
 * A withdrawal made in the last few minutes is left to the call that made it. Run by the reallocation sweep, within what is left of its
 * time (at least one is done each run). `newlyOwed` counts those nobody had been told about yet: only they make the run report an error.
 */
export async function completeOwedWithdrawalFollowUps(options: { olderThanMs?: number; budgetMs?: number } = {}): Promise<{ completed: number; owed: number; newlyOwed: number }> {
  const deadline = Date.now() + Math.max(0, options.budgetMs ?? 60_000)
  const owedRows = await db.salesOrderRefundDeletion.findMany({
    where: {
      followUpsDoneAt: null, reason: WITHDRAW_REASON, reversal: { path: [WITHDRAWAL_MARK], equals: true },
      deletedAt: { lte: new Date(Date.now() - (options.olderThanMs ?? 5 * 60_000)) },
    },
    orderBy: { deletedAt: 'asc' },
    select: { refundId: true, orderId: true, reversal: true },
  })
  // All owed rows are read (they are rare), so that rows that keep failing cannot fill the run.
  // The longest untried first (never tried before anything): one that always fails must not keep the newer ones waiting.
  const triedAt = (reversal: unknown) => (reversal as { followUpsTriedAt?: string } | null)?.followUpsTriedAt ?? ''
  owedRows.sort((a, b) => triedAt(a.reversal).localeCompare(triedAt(b.reversal)))
  const batch = owedRows.slice(0, 50)
  const result = { completed: 0, owed: 0, newlyOwed: 0 }
  for (const row of batch) {
    let failure: string | null = null
    try {
      // soft-delete exception: a withdrawn request is a deleted refund of a case.
      const withdrawn = await db.salesOrderRefund.count({ where: { id: row.refundId, returnCaseId: { not: null }, deletedAt: { not: null } } })
      // Nothing to follow up (the refund has gone): closed, so it does not take a place in every run.
      if (withdrawn === 0) await markFollowUpsDone(row.refundId)
      else {
        const lines = (row.reversal as { lines?: WithdrawnLine[] } | null)?.lines ?? []
        const { warning, retry } = await reserveAgain(row.orderId, productIdsOf(lines), tookUnits(lines))
        if (retry) failure = warning ?? ''
        else {
          await markFollowUpsDone(row.refundId)
          result.completed += 1
        }
      }
    } catch (error) {
      console.error('[return-cases] a withdrawal follow-up failed', row.refundId, error)
      failure = ''
    }
    if (failure !== null) {
      result.owed += 1
      await db.salesOrderRefundDeletion.update({
        where: { refundId: row.refundId },
        data: { reversal: { ...(row.reversal as Record<string, Prisma.InputJsonValue>), followUpsTriedAt: new Date().toISOString() } },
      }).catch((error) => console.error('[return-cases] the time of a failed follow-up was not noted', row.refundId, error))
      // A warning that cannot be written is counted: nobody has been told.
      if (await warnFollowUpOwed(row.orderId, row.refundId, failure).catch(() => true)) result.newlyOwed += 1
    }
    if (Date.now() >= deadline) break
  }
  return result
}

const productIdsOf = (lines: ReadonlyArray<{ productId: string | null }>): string[] => [...new Set(lines.map((line) => line.productId).filter((id): id is string => id !== null))]

/**
 * The units are owed again, so they are reserved again, also while the case holds the order and after part of it has been
 * sent. A step that failed is tried again by the sweep, and when the withdrawal is asked again (`retry`). Stock that has gone is not a
 * failure: the order waits for it like any other back order.
 */
type WithdrawnLine = { productId: string | null; qty?: unknown }

/** Whether the withdrawn request had cancelled units, which the order now owes again. */
const tookUnits = (lines: ReadonlyArray<WithdrawnLine>): boolean => lines.some((line) => Number(line.qty) > 0)

const SHIPPED_STATUSES: readonly string[] = ['SHIPPED', 'COMPLETED', 'DELIVERED']

async function reserveAgain(orderId: string, productIds: string[], units: boolean): Promise<{ warning?: string; retry: boolean }> {
  let warning: string | undefined
  let retry = false
  const notReserved = 'The order\'s stock could not be reserved again. Allocate it from the order page.'
  try {
    const { autoAllocateOrder } = await import('@/app/actions/allocation')
    const allocated = await autoAllocateOrder(orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS, requireStatusUnderLock: ['PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING', 'ON_HOLD'] })
    if (!allocated.success && (allocated.failed || allocated.waitingForRefund)) {
      warning = notReserved
      retry = true
    } else if (units && allocated.skipped && SHIPPED_STATUSES.includes(allocated.skippedStatus ?? '')) {
      // Nothing to retry: a shipped order is not allocated again.
      warning = 'The order is already marked as shipped, so these units were not reserved again. Send them by hand, or cancel them in a new case.'
    } else if ((allocated.unallocatedQty ?? 0) > 0) warning = 'Some units could not be reserved again: the order waits for stock.'
  } catch {
    warning = notReserved
    retry = true
  }
  if (productIds.length > 0) {
    try {
      const { enqueueStockSync } = await import('@/lib/shopping')
      await enqueueStockSync(productIds, 'IMS_CHANGE')
    } catch {
      warning = warning ?? 'The shop\'s stock figure was not queued for an update.'
      retry = true
    }
  }
  return { warning, retry }
}
