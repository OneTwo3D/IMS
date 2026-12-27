/**
 * A REFUND OF A CANCELLED ORDER. Nothing is recorded automatically: IMS cannot know whether the posted invoice was already credited by hand
 * (the CANCELLED_POSTED_INVOICE task asks for exactly that). A shop refund is parked for a person; the one way to record it is "Record manually",
 * which the writer accepts only for an order with a posted invoice (`recordOnCancelledOrder`).
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { REVERSAL_STAGING_NOT_STAGED } from '@/lib/domain/sales/refund-reversal-record'

export const CANCELLED_ORDER_REFUND_REFUSAL = withLedgerCheck(
  'This order is cancelled, so IMS cannot refund it. Nothing was saved. If its invoice is already in the accounting system, credit it there by hand; the task on this order says how.',
)

export const CANCELLED_ORDER_NO_INVOICE_REFUSAL =
  'This order is cancelled and IMS holds no posted invoice for it, so there is nothing to credit: recording the refund would leave the customer\'s account out of balance. Nothing was saved. Mark the refund as "Settled outside IMS" instead.'

export const CANCELLED_ORDER_CREDIT_NOTES_OFF_REFUSAL = withLedgerCheck(
  'This order is cancelled and credit note posting is switched off, so IMS cannot credit its invoice. Nothing was saved. Credit it in the accounting system by hand, then mark the refund as "Settled outside IMS".',
)

export const CANCELLED_ORDER_CHARGEBACK_MESSAGE = withLedgerCheck(
  'The payment was taken back on a cancelled order. IMS recorded nothing; credit the invoice by hand.',
)

/** How the sync exceptions page recognises the two holds below. */
export const CANCELLED_ORDER_PARK_MARK = 'this order is cancelled in IMS'
export const UNFINISHED_REFUND_PARK_MARK = 'IMS holds an unfinished record of this refund'

export function cancelledOrderParkMessage(refundId: number | string, amount: string, currency: string): string {
  return withLedgerCheck(
    `WooCommerce refund ${refundId} of ${amount} ${currency} was NOT recorded: ${CANCELLED_ORDER_PARK_MARK}, so nothing was saved. ` +
    'If its invoice was posted to the accounting system and nobody has credited it, use "Record manually"; otherwise mark it as "Settled outside IMS". ' +
    `The money has ALREADY been returned in the storefront (refund ${refundId}) - do NOT issue another storefront refund.`,
  )
}

export function unfinishedCancelledRefundMessage(creditNoteNumber: string | null): string {
  return withLedgerCheck(
    `${UNFINISHED_REFUND_PARK_MARK}${creditNoteNumber ? ` (number ${creditNoteNumber})` : ''}, saved although ${CANCELLED_ORDER_PARK_MARK}: nothing was posted to the accounting system for it, so it is not recorded. ` +
    'If its invoice was posted and nobody has credited it, credit it there by hand, then mark this refund as "Settled outside IMS".',
  )
}

/**
 * A refund row on a cancelled order that was saved WITHOUT its books: an earlier fault refused the refund after writing it. Its mark is that the
 * order's refund status was never written, or that the row still owes its first accounting and no attempt has spoken for it; and no credit note
 * was ever queued for it. A refund recorded properly before the cancel has the status written and is finished, so it is not one.
 */
export async function findUnfinishedCancelledRefund(
  tx: Pick<Prisma.TransactionClient, 'salesOrderRefund' | 'accountingSyncLog'>,
  refundId: string,
  order: { status: string; refundStatus: string },
): Promise<{ creditNoteNumber: string | null } | null> {
  if (order.status !== 'CANCELLED') return null
  const refund = await tx.salesOrderRefund.findUnique({
    where: { id: refundId },
    select: { creditNoteNumber: true, accountingCreditNoteId: true, accountingRetryRequired: true, accountingRetrySyncs: true, reversalStagingState: true, accountingWarning: true },
  })
  if (!refund || refund.accountingCreditNoteId) return null
  const neverStaged = refund.accountingRetryRequired && refund.accountingRetrySyncs == null
    && refund.reversalStagingState === REVERSAL_STAGING_NOT_STAGED && refund.accountingWarning == null
  if (order.refundStatus !== 'NONE' && !neverStaged) return null
  const creditNote = await tx.accountingSyncLog.findFirst({ where: { type: 'CREDIT_NOTE', referenceId: refundId }, select: { id: true } })
  return creditNote ? null : { creditNoteNumber: refund.creditNoteNumber }
}

/**
 * After a refund recorded by hand on a cancelled order, in the refund's own transaction: a full one closes the "credit this invoice" task, a
 * partial one re-words it with what is left, so nobody credits the whole invoice by hand on top of the credit note just raised.
 */
export async function settleCancelledInvoiceTask(
  tx: Prisma.TransactionClient,
  input: { orderId: string; full: boolean; creditNoteNumber: string | null },
): Promise<void> {
  const where = { orderId: input.orderId, reason: 'CANCELLED_POSTED_INVOICE' as const, status: 'OPEN' as const }
  if (input.full) {
    await tx.wmsOperatorTask.updateMany({ where, data: { status: 'DONE', doneAt: new Date() } })
    return
  }
  const order = await tx.salesOrder.findUniqueOrThrow({
    where: { id: input.orderId },
    select: { orderNumber: true, externalOrderNumber: true, currency: true, totalForeign: true, taxForeign: true, refunds: { where: { deletedAt: null }, select: { creditNoteNumber: true, totalForeign: true } } },
  })
  const left = order.refunds.reduce((rest, refund) => rest - Number(refund.totalForeign), Number(order.totalForeign) - Number(order.taxForeign))
  const numbers = order.refunds.map((refund) => refund.creditNoteNumber).filter(Boolean).join(', ')
  await tx.wmsOperatorTask.updateMany({
    where,
    data: {
      queryText: withLedgerCheck(
        `Order ${order.orderNumber ?? order.externalOrderNumber ?? input.orderId} is cancelled and its invoice is only partly credited (credit note ${numbers}). ` +
        `Still to credit: ${Math.max(0, left).toFixed(2)} ${order.currency} before VAT, plus its VAT. ` +
        'Credit that rest in the accounting system by hand, not the whole invoice; a further WooCommerce refund held under Sync > Exceptions can be recorded with "Record manually" instead. ' +
        'A part refund of a cancelled order does not reverse its inventory allocation journal (if one was posted): that stays until further refunds complete the order, or reverse it by hand.',
      ),
    },
  })
}
