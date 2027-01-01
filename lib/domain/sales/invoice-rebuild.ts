/**
 * BUILD THE SALES INVOICE OF A WEBSHOP ORDER AGAIN, after the setting that stopped it was put right. The retry on /sync re-sends the stored document; this builds a
 * new one from the order. WHETHER it may is one function (invoice-rebuild-rule.ts).
 *
 * One transaction: the order row lock, then the order's sales-invoice rows locked and read again, the rows that could still send retired by compare-and-set (a worker
 * that claimed one in between makes it fail), and the new row queued by the same function that queued the first one. Anything that refuses rolls all of it back, so the
 * old rows stand as they were.
 *
 * What refers to a replaced row, and what becomes of it: its mirrored accounting event is voided as one attempt; the number-fence stamp, the outbox job and the
 * settlement and hold records are keyed by the row and stay with it (the job finds the row CANCELLED and ends). Receipts, credit notes and refunds that wait for the
 * invoice are keyed by the ORDER, not by the row, so the follow-ups of the new row serve them.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { logActivityInTransaction } from '@/lib/activity-log'
import { businessDateYmd } from '@/lib/business-date'
import { voidMirroredAccountingEventsForOrder } from '@/lib/domain/accounting/accounting-event-mirror'
import { assertNoPendingDeletion, PendingDocumentDeletionError } from '@/lib/domain/accounting/document-delete-pending'
import { UNCLAIMED_ATTEMPT_REVISION } from '@/lib/domain/accounting/sync-log-attempt'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { invoiceNumberOfPayload, invoiceRebuildRefusal } from '@/lib/domain/sales/invoice-rebuild-rule'
import { ORDER_TX_OPTIONS } from '@/lib/domain/sales/order-creation'
import { recomputeSalesOrderInvoicingState } from '@/lib/domain/sales/invoicing-state-sites'
import { SalesInvoiceDoesNotReconcileError, SalesInvoiceNotQueuedError } from '@/lib/domain/sales/sales-invoice-reconciliation'
import { queueSalesInvoiceForOrder } from '@/lib/domain/sales/sales-invoice-queue'
import { RetiredTaxCodeInPayloadError } from '@/lib/tax/retired-tax-code-guard'

export const INVOICE_REBUILD_NOTE = 'Replaced: the invoice of this order was built again from the order. Nothing was sent from this row.'
const NOTHING_QUEUED = 'IMS queued no invoice, so nothing was changed. Check that Xero sync and the sales invoice posting are switched on, then try again.'
const TAX_CODE_REFUSAL = 'The invoice was not built again, because a VAT rate of this order has a retired tax code or none. Nothing was changed. Check the tax code of the order\'s VAT rates under Integrations, Xero, Tax, then try again.'
const CLAIMED_MEANWHILE = 'This invoice row changed while it was being replaced, so nothing was changed. Reload the page and look at it again.'

/** The order facts the rule reads. */
export const INVOICE_REBUILD_ORDER_SELECT = {
  orderNumber: true,
  externalOrderNumber: true,
  status: true,
  accountingInvoiceId: true,
  euVatRegimeStampedAt: true,
  paidAt: true,
  shoppingLinks: { select: { connector: true, handLinked: true } },
} as const satisfies Prisma.SalesOrderSelect

export const INVOICE_REBUILD_ROWS_WHERE = (orderIds: string[]): Prisma.AccountingSyncLogWhereInput =>
  ({ referenceType: 'SalesOrder', referenceId: { in: orderIds }, type: { in: ['SALES_INVOICE', 'SALES_INVOICE_UPDATE'] } })

/** The listed rows whose invoice can be built again (the rule of the action, asked for what a screen offers or names). */
export async function rebuildableInvoiceRows(
  client: Pick<Prisma.TransactionClient, 'salesOrder' | 'accountingSyncLog'>,
  listed: ReadonlyArray<{ id: string; type: string; status: string; referenceType: string; referenceId: string; attemptRevision: number }>,
): Promise<Set<string>> {
  const failed = listed.filter((r) => r.status === 'FAILED' && r.type === 'SALES_INVOICE' && r.referenceType === 'SalesOrder')
  if (failed.length === 0) return new Set()
  // Only an order a webshop checkout made can be built again, so the others are left at this one query: the screens that list sync rows ask on every load.
  const orders = await client.salesOrder.findMany({
    where: { id: { in: [...new Set(failed.map((r) => r.referenceId))] }, cartCheckout: { isNot: null } },
    select: { id: true, ...INVOICE_REBUILD_ORDER_SELECT },
  })
  if (orders.length === 0) return new Set()
  const rows = await client.accountingSyncLog.findMany({ where: INVOICE_REBUILD_ROWS_WHERE(orders.map((o) => o.id)) })
  return new Set(failed.filter((r) => {
    const order = orders.find((o) => o.id === r.referenceId)
    return order !== undefined && invoiceRebuildRefusal(order, rows.filter((row) => row.referenceId === order.id), { syncLogId: r.id, attemptRevision: r.attemptRevision }) === null
  }).map((r) => r.id))
}

class InvoiceRebuildRefused extends Error {}

export type InvoiceRebuildResult = { ok: true; syncLogId: string; invoiceNumber: string | null } | { ok: false; error: string }

export async function rebuildOrderInvoice(input: {
  orderId: string
  /** The FAILED row the person pressed the button on, at the attempt they were shown. */
  clicked: { syncLogId: string; attemptRevision: number }
  userId: string | null
}): Promise<InvoiceRebuildResult> {
  const { orderId } = input
  try {
    return await db.$transaction(async (tx) => {
      await lockSalesOrder(tx, orderId)
      await tx.$queryRaw`SELECT id FROM accounting_sync_logs WHERE "referenceType" = 'SalesOrder' AND "referenceId" = ${orderId} FOR UPDATE`
      const order = await tx.salesOrder.findUnique({ where: { id: orderId }, select: INVOICE_REBUILD_ORDER_SELECT })
      if (!order) throw new InvoiceRebuildRefused('The order of this invoice no longer exists.')
      await assertNoPendingDeletion(orderId, tx)
      const rows = await tx.accountingSyncLog.findMany({ where: INVOICE_REBUILD_ROWS_WHERE([orderId]), orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
      const refusal = invoiceRebuildRefusal(order, rows, input.clicked)
      if (refusal) throw new InvoiceRebuildRefused(refusal)

      const replaced = rows.filter((row) => row.status !== 'CANCELLED')
      for (const row of replaced) {
        const retired = await tx.accountingSyncLog.updateMany({
          where: { id: row.id, status: row.status, attemptRevision: row.attemptRevision, attemptedInvoiceNumber: null, externalTransactionId: null },
          data: {
            status: 'CANCELLED',
            errorMessage: row.errorMessage ? `${INVOICE_REBUILD_NOTE} Prior error: ${row.errorMessage}`.slice(0, 2000) : INVOICE_REBUILD_NOTE,
            processingStartedAt: null,
            // The rule proved above that nothing left IMS on this row.
            abandonedBeforeRemoteCall: true,
            ...(row.attemptRevision !== UNCLAIMED_ATTEMPT_REVISION ? { attemptRevision: { increment: 1 } } : {}),
          },
        })
        if (retired.count !== 1) throw new InvoiceRebuildRefused(CLAIMED_MEANWHILE)
      }
      await voidMirroredAccountingEventsForOrder(tx, { types: ['SALES_INVOICE'], referenceType: 'SalesOrder', referenceId: orderId, reason: INVOICE_REBUILD_NOTE, attemptOnly: true })

      const original = rows.find((row) => row.type === 'SALES_INVOICE' && invoiceNumberOfPayload(row.payload) !== null)
      const originalDate = (original?.payload as { date?: unknown } | null | undefined)?.date
      await queueSalesInvoiceForOrder(orderId, {
        client: tx as unknown as typeof db,
        enqueueInTx: true,
        rebuild: {
          // The replaced row's id, never a count of rows: retention removes old ones, and a row id is not used twice.
          keySuffix: `again:${input.clicked.syncLogId}`,
          invoiceNumber: invoiceNumberOfPayload(original?.payload),
          date: typeof originalDate === 'string' ? originalDate : order.paidAt ? businessDateYmd(order.paidAt) : null,
        },
      })
      const queued = await tx.accountingSyncLog.findFirst({
        where: { ...INVOICE_REBUILD_ROWS_WHERE([orderId]), type: 'SALES_INVOICE', status: 'PENDING', id: { notIn: rows.map((row) => row.id) } },
        select: { id: true, payload: true },
      })
      if (!queued) throw new InvoiceRebuildRefused(NOTHING_QUEUED)
      await recomputeSalesOrderInvoicingState(tx as never, orderId)
      const invoiceNumber = invoiceNumberOfPayload(queued.payload)
      await logActivityInTransaction(tx, {
        userId: input.userId,
        entityType: 'SALES_ORDER',
        entityId: orderId,
        action: 'sales_invoice_built_again',
        tag: 'accounting',
        level: 'INFO',
        description: `The sales invoice ${invoiceNumber ?? ''} of order ${order.orderNumber ?? order.externalOrderNumber ?? orderId} was built again from the order.`,
        metadata: { newSyncLogId: queued.id, replacedSyncLogIds: replaced.map((row) => row.id) },
      })
      return { ok: true as const, syncLogId: queued.id, invoiceNumber }
    }, ORDER_TX_OPTIONS)
  } catch (error) {
    // A setting that is still wrong refuses the build with the same staff sentence as at queueing, and the transaction takes the retirement back with it.
    if (error instanceof InvoiceRebuildRefused || error instanceof SalesInvoiceNotQueuedError || error instanceof SalesInvoiceDoesNotReconcileError) return { ok: false, error: error.message }
    if (error instanceof PendingDocumentDeletionError) return { ok: false, error: error.message }
    // The guard's own text is written for a developer ("rebuild it from the current document"), which is what was just tried.
    if (error instanceof RetiredTaxCodeInPayloadError) return { ok: false, error: TAX_CODE_REFUSAL }
    throw error
  }
}
