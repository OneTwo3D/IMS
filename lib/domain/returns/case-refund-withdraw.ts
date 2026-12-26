/**
 * WITHDRAWING A REFUND REQUEST THAT HAS NOT BEEN PAID. The caller has checked `sales.refund`.
 *
 * Nothing of the refund's money was posted: the credit note and the revenue pair are dropped with it. The stock entry it sent at the request
 * (DR Inventory / CR Allocated Inventory) is cancelled where it was never sent, else countered. The refund row is kept, marked deleted, with its
 * lines in the deletion record; the case owes the units and the money again, and the order's stock is reserved again. A paid refund is never
 * withdrawn.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { queueAccountingSyncTxWithOutcome } from '@/lib/accounting'
import { isRegisteredAccountingConnector } from '@/lib/connectors/accounting-registry'
import { REFUND_ACCOUNTING_LOCK_KEY } from '@/lib/db/advisory-locks'
import { db } from '@/lib/db'
import { voidMirroredAccountingEventsForOrder } from '@/lib/domain/accounting/accounting-event-mirror'
import { ledgerStanding, mayHaveReachedLedger } from '@/lib/domain/accounting/ledger-standing'
import { ReturnCaseError } from '@/lib/domain/returns/errors'
import { autoConfirmStoppedInTx } from '@/lib/domain/returns/return-stop'
import { restageReturnCase } from '@/lib/domain/returns/stage'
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
      const lines = (record?.reversal as { lines?: Array<{ productId: string | null }> } | null)?.lines ?? []
      return { withdrawnBefore: true, owed: record !== null && record.followUpsDoneAt === null, orderId, productIds: productIdsOf(lines) }
    }
    if (refund.paymentState !== REFUND_PAYMENT_WAITING || refund.externalRefundId !== null || refund.storeCreditRefund || refund.payments.length > 0) {
      refuse('This refund has been paid, so it cannot be withdrawn.')
    }
    if (refund.accountingRetryRequired) refuse('This refund\'s stock entry is still to be queued. Use "Retry Accounting", then withdraw the request.')
    if (refund.accountingCreditNoteId !== null || refund.deferralAdjustmentRef !== null || refund.returnCostSplit !== null || refund.returnInTransit) {
      refuse('This refund has entries that a withdrawal cannot take back. Correct it in the accounts instead.')
    }
    const step = await input.beforeWithdraw?.(tx, { refundId: refund.id, orderId })
    if (step?.refuse) refuse(step.refuse)

    const reversal: Record<string, unknown> = { movements: [], layers: [], retired: [], subledger: [], lines: JSON.parse(JSON.stringify(refund.lines)) }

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
        deletedAt: now, deletedById: input.actorId, deleteReason: 'Refund request withdrawn',
        unearnedReversedAmount: 0, unearnedReversalParkedAmount: null, allocatedReliefAmount: 0,
      },
    })
    await tx.returnCaseAmount.updateMany({ where: { caseId: input.caseId, refundId: refund.id }, data: { refundId: null } })

    // ---- the order's refund state, and the marks a full refund cleared ----
    const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { totalBase: true, taxBase: true, refundStatus: true, ...REFUND_ORDER_STAMP_SELECT } })
    const remaining = await tx.salesOrderRefund.findMany({ where: { orderId, deletedAt: null }, select: { totalBase: true, totalsBasis: true, heldEntries: true } })
    const disposition = refundDispositionAfterDelete({ orderTotalBase: order.totalBase, orderTaxBase: order.taxBase, remaining })
    if (disposition === null) refuse('An earlier refund of this order has no recorded VAT basis, so the order\'s refund state cannot be worked out.')
    const marks = [refund, ...remaining].flatMap((row) => parseRefundHeldEntries(row.heldEntries)?.stampsBefore ?? [])
    await tx.salesOrder.update({
      where: { id: orderId },
      data: { refundStatus: disposition, ...(order.refundStatus === 'FULL' && disposition !== 'FULL' ? orderStampsToRestore(order, marks) : {}) },
    })

    await tx.salesOrderRefundDeletion.create({
      data: {
        refundId: refund.id, orderId, creditNoteNumber: refund.creditNoteNumber, accountingCreditNoteId: null,
        totalBase: refund.totalBase, totalForeign: refund.totalForeign, reason: 'Refund request withdrawn',
        deletedById: input.actorId, deletedAt: now, voidSyncLogId: null, reversal: reversal as Prisma.InputJsonValue,
      },
    })

    // ---- the case ----
    const events = await tx.returnCaseEvent.findMany({ where: { caseId: input.caseId, code: 'refund_requested' }, select: { data: true } })
    const paidEarly = events.map((event) => event.data as { refundId?: string; payBeforeSet?: string[] } | null).find((data) => data?.refundId === refund.id)?.payBeforeSet ?? []
    if (paidEarly.length > 0) await tx.returnCaseLine.updateMany({ where: { id: { in: paidEarly } }, data: { payBeforeGoods: false, payBeforeGoodsReason: null } })
    await autoConfirmStoppedInTx(tx, orderId, input.caseId)
    await restageReturnCase(tx, input.caseId, { code: 'refund_withdrawn', now, actorId: input.actorId, data: { refundId: refund.id } })
    await tx.activityLog.create({
      data: {
        entityType: 'SALES_ORDER', entityId: orderId, action: 'refund_request_withdrawn', tag: 'sales', level: 'INFO', userId: input.actorId,
        description: 'A refund request of a return case was withdrawn before it was paid. No credit note was raised.',
        metadata: { refundId: refund.id, returnCaseId: input.caseId },
      },
    })
    return { withdrawnBefore: false, owed: true, orderId, productIds: productIdsOf(refund.lines) }
  }, { maxWait: 30_000, timeout: 60_000 })

  if (!done.owed) return { alreadyWithdrawn: done.withdrawnBefore }
  const { warning, retry } = await reserveAgain(done.orderId, done.productIds)
  // Marked done only when nothing is left that asking again could do.
  if (!retry) await db.salesOrderRefundDeletion.updateMany({ where: { refundId: input.refundId, followUpsDoneAt: null }, data: { followUpsDoneAt: new Date() } })
  return { alreadyWithdrawn: done.withdrawnBefore, ...(warning ? { warning } : {}) }
}

const productIdsOf = (lines: ReadonlyArray<{ productId: string | null }>): string[] => [...new Set(lines.map((line) => line.productId).filter((id): id is string => id !== null))]

/**
 * The units are owed again, so they are reserved again, also while the case holds the order and after part of it has been
 * sent. A step that failed is tried again when the withdrawal is asked again (`retry`). Stock that has gone is not a
 * failure: the order waits for it like any other back order.
 */
async function reserveAgain(orderId: string, productIds: string[]): Promise<{ warning?: string; retry: boolean }> {
  let warning: string | undefined
  let retry = false
  const notReserved = 'The order\'s stock could not be reserved again. Allocate it from the order page.'
  try {
    const { autoAllocateOrder } = await import('@/app/actions/allocation')
    const allocated = await autoAllocateOrder(orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS, requireStatusUnderLock: ['PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING', 'ON_HOLD'] })
    if (!allocated.success && (allocated.failed || allocated.waitingForRefund)) {
      warning = notReserved
      retry = true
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
