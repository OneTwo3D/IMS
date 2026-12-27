/**
 * MAY THE SALES INVOICE OF AN ORDER MADE HERE BE BUILT AGAIN FROM THE ORDER? One function, asked both by the button on /sync and by the action behind it.
 *
 * THE FACT IT RELIES ON, for a FAILED Xero SALES_INVOICE row: the poster stamps `attemptedInvoiceNumber` on the row, inside the claim it holds, as the last step
 * before `POST /Invoices`, and a stamp that cannot be written sends nothing (sync-processor.ts, the number fence). No retry clears it. So a FAILED row with no number
 * stamp never reached Xero. That is true only because of WHICH ROWS are asked about: only an order made here (stamped, no imported WooCommerce link) qualifies, and the
 * code that creates such orders is newer than the number stamp, so no version that posted without stamping can have processed their rows. The scope check is therefore
 * part of the rule, inside the one exported function, and must not be separated from it or widened to imported orders.
 *
 * Custody of attempts (`attemptStampingCustodyAt`) is NOT asked of a FAILED row: the poster renews its lease on every entry without it, so every row it has processed
 * has none. A never-claimed PENDING row still needs it: there it is what says nothing else has claimed the row.
 *
 * WHY `classifyXeroSyncRow` DOES NOT ANSWER IT: that one (and `accountingSyncRowIsProvablyUnsent`) proves "never sent" from rows that were never claimed, for every
 * posting type; a sales invoice refused by the poster was claimed, so for it they can only say "unknown". The number stamp is specific to sales invoices.
 *
 * Every unknown or missing fact refuses, and ONE row of the order that may have been sent refuses the whole order.
 */
import { isParallelDraftSyncRow } from '@/lib/domain/accounting/parallel-draft-invoice'
import { ledgerStanding } from '@/lib/domain/accounting/ledger-standing'
import { hasImportedWooLink, type ShoppingLinkBasis } from '@/lib/domain/sales/imported-woo-link'

export type InvoiceRebuildOrder = {
  status: string
  accountingInvoiceId: string | null
  euVatRegimeStampedAt: Date | null
  shoppingLinks: ReadonlyArray<ShoppingLinkBasis>
  paidAt: Date | null
  cartCheckout: { id: string } | null
}

/** Every sales-invoice row of the order (create and update rows), of every connector. */
export type InvoiceRebuildRow = {
  id: string
  connector: string
  type: string
  status: string
  externalTransactionId: string | null
  settlementBasis: string | null
  abandonedBeforeRemoteCall: boolean | null
  attemptRevision: number
  attemptStampingCustodyAt: Date | null
  remoteAttemptedAt: Date | null
  attemptedInvoiceNumber: string | null
  attemptedInvoiceNumberAt: Date | null
  processingStartedAt: Date | null
  retryCount: number
  payload: unknown
}

export function invoiceNumberOfPayload(payload: unknown): string | null {
  const value = typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? (payload as Record<string, unknown>).invoiceNumber : null
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

/** Why this row does not let the invoice be built again, or null when it proves that nothing of it is in Xero or on its way there. */
function rowRefusal(row: InvoiceRebuildRow): string | null {
  const number = row.attemptedInvoiceNumber?.trim() || invoiceNumberOfPayload(row.payload)
  const look = number ? `Look in Xero for invoice ${number}` : 'Look in Xero for this order\'s invoice'
  if (row.connector !== 'xero') return `An invoice row of this order belongs to another accounting connector (${row.connector}), so IMS does not build the invoice again.`
  if (isParallelDraftSyncRow(row)) return 'This order has a parallel-phase draft invoice row, so IMS does not build the invoice again.'
  if (row.externalTransactionId !== null || row.status === 'SYNCED') return `An invoice of this order is recorded as posted, so IMS does not build it again. ${look} and check the row on this page.`
  if (row.status === 'PROCESSING') return 'The invoice of this order is being sent now, so IMS does not build it again. Wait until the row has finished, then reload this page.'
  if (row.status === 'CANCELLED') {
    const standing = ledgerStanding(row)
    return standing === 'PROVEN_NOT_POSTED' || standing === 'ASSERTED_NOT_POSTED'
      ? null
      : `An earlier invoice row of this order was cancelled without proof that nothing was sent. ${look} before anything is built.`
  }
  if (row.attemptedInvoiceNumber !== null || row.attemptedInvoiceNumberAt !== null) {
    return `IMS may have sent this invoice to Xero, so it does not build it again. ${look} first, then settle the row on this page.`
  }
  const cannotTell = `IMS cannot tell whether an earlier attempt at this invoice reached Xero. ${look} and settle the row on this page.`
  if (row.remoteAttemptedAt !== null || row.settlementBasis !== null) return cannotTell
  if (row.status === 'PENDING') {
    if (row.attemptStampingCustodyAt === null) return cannotTell
    return row.attemptRevision === 0 && row.retryCount === 0 && row.processingStartedAt === null
      ? null
      : 'The invoice is waiting to be sent again automatically. Wait until its row shows Failed, then build it again.'
  }
  if (row.status !== 'FAILED') return cannotTell
  return row.type === 'SALES_INVOICE' ? null : 'An update of this invoice failed, so IMS does not build the invoice again. Check the order\'s invoice in Xero.'
}

/**
 * The sentence that refuses, or null. `clicked` is the FAILED row the person was shown, at the attempt they were shown it: a second press (or a retry in between)
 * finds it changed and does nothing.
 */
export function invoiceRebuildRefusal(order: InvoiceRebuildOrder, rows: ReadonlyArray<InvoiceRebuildRow>, clicked?: { syncLogId: string; attemptRevision: number }): string | null {
  if (order.euVatRegimeStampedAt === null || hasImportedWooLink(order.shoppingLinks)) return 'IMS builds an invoice again only for an order made in IMS or in its webshop, not for an imported one.'
  if (order.accountingInvoiceId !== null) return 'This order already has an invoice in Xero, so IMS does not build it again.'
  if (order.status === 'CANCELLED') return 'This order is cancelled, so no invoice is built for it.'
  if (clicked) {
    const shown = rows.find((row) => row.id === clicked.syncLogId)
    if (!shown || shown.status !== 'FAILED' || shown.attemptRevision !== clicked.attemptRevision) return 'This row has changed since the page was loaded. Reload the page and look at it again; nothing was changed.'
  }
  if (rows.length === 0 && !(order.cartCheckout && order.paidAt)) return 'IMS has no invoice row for this order and cannot tell that one was due, so it builds none.'
  for (const row of rows) {
    const refusal = rowRefusal(row)
    if (refusal) return refusal
  }
  return null
}
