/**
 * Which number a sales order's accounting invoice is posted under (o3d-k26m.1).
 *
 * ONE ORDER, ONE NUMBER. IMS reaches the accounting connector by two routes — the WooCommerce
 * importer, and `queueSalesInvoiceForOrder` when an order is finalised from the IMS side — and
 * they used to derive the number independently: `INWC-<wc order number>` from the importer,
 * `INV-<order number>` from the finaliser. Both are "correct" in isolation and they disagree,
 * which matters because the Xero sales-invoice create is an UPSERT ON InvoiceNumber: two routes
 * with two numbers for one order is two documents, not one document posted twice.
 *
 * So the persisted `SalesOrder.invoiceNumber` wins whenever it exists. For a WooCommerce order
 * that is WooCommerce's own `_wcpdf_invoice_number` — the number on the customer's PDF and on
 * every historical xeroom document. For a manual order it is whatever `generateInvoiceNumber`
 * minted, which IMS already prints on its own invoice and which, until now, was NOT the number
 * Xero received.
 */

export type SalesInvoiceNumberSource = 'persisted' | 'derived'

export function resolveSalesInvoiceNumberForPost(params: {
  /** SalesOrder.invoiceNumber — WooCommerce's number, or one minted by generateInvoiceNumber. */
  persistedInvoiceNumber: string | null | undefined
  /** Prefix from Settings → Company → Numbering (`inv_prefix`). */
  fallbackPrefix: string
  /** The order reference the fallback is derived from (getSalesOrderReference). */
  orderReference: string
}): { invoiceNumber: string; source: SalesInvoiceNumberSource } {
  const persisted = params.persistedInvoiceNumber?.trim()
  if (persisted) return { invoiceNumber: persisted, source: 'persisted' }
  return { invoiceNumber: `${params.fallbackPrefix}${params.orderReference}`, source: 'derived' }
}

/**
 * Shopping connectors that SUPPLY the invoice number rather than receiving one.
 *
 * For these, `SalesOrder.invoiceNumber` is not a slot IMS may fill — it is where the storefront's
 * own number is recorded, and the accounting document is posted under it. Minting a number into
 * that slot does two kinds of damage at once: the order posts to the ledger under a number the
 * customer's own invoice does not carry, and the backfill that captures the real number (guarded
 * on `invoiceNumber: null`) never fires again, so the mistake is permanent.
 */
export const EXTERNAL_INVOICE_NUMBER_CONNECTORS: readonly string[] = ['woocommerce']

export function invoiceNumberIsExternallySupplied(connectors: readonly string[]): boolean {
  return connectors.some((c) => EXTERNAL_INVOICE_NUMBER_CONNECTORS.includes(c))
}

/** A SALES_INVOICE sync row reduced to the number it was queued under and the document id it posted as. */
export type QueuedInvoiceRow = { invoiceNumber: string | null | undefined; externalId: string | null | undefined }

/**
 * o3d-hqvrp.69: which number `generateInvoiceNumber` records on an order that has none yet.
 *
 * An order finalised from the IMS side queues its SALES_INVOICE at creation, and that payload already carries the number Xero will be posted under
 * (the persisted number, else `inv_prefix` + the order reference). Minting a SECOND, sequential number for the same order made the customer's PDF
 * carry a number that the accounting back-reference then overwrote with the queued one: the number printed on the PDF vanished and the counter
 * kept a gap. So while a sales invoice is queued or posted for the order, THAT number is the order's number and nothing is minted. A FAILED
 * invoice that can still be retried owns its number too (a retry re-sends the stored payload as it is), but only after every queued or posted
 * row: the caller passes only the failed rows a retry could still send. With nothing to adopt (sync off, or the invoice not raised yet) the
 * sequential number is minted as before, and the later enqueue then posts under it.
 */
export function resolveInvoiceNumberToRecord(params: {
  /** The order's current `accountingInvoiceId` (null before the back-reference of a post, and after a delete/void has cleared it). */
  orderAccountingInvoiceId: string | null | undefined
  /** Ledger document ids of this order's completed or pending document deletions (`AccountingDocumentDeletion.externalDocumentId`). */
  deletedExternalIds: readonly string[]
  /** This order's SALES_INVOICE rows that occupy the work slot, newest first. */
  queuedInvoices: readonly QueuedInvoiceRow[]
  /** This order's FAILED SALES_INVOICE rows that can still be retried and that no queued or posted row supersedes, newest first. */
  failedInvoices?: readonly QueuedInvoiceRow[]
}): { action: 'adopt-queued' | 'adopt-failed'; invoiceNumber: string } | { action: 'mint' } {
  const deleted = new Set(params.deletedExternalIds)
  const adoptable = (rows: readonly QueuedInvoiceRow[]): string | null => {
    for (const row of rows) {
      const number = row.invoiceNumber?.trim()
      if (!number) continue
      if (row.externalId) {
        // A deleted or voided invoice: its number was freed in the ledger.
        if (deleted.has(row.externalId)) continue
        // The order points at a different document now. (An order with NO link yet and a row that has posted is "posted, not yet back-referenced": adopted.)
        if (params.orderAccountingInvoiceId && row.externalId !== params.orderAccountingInvoiceId) continue
      }
      return number
    }
    return null
  }
  const queued = adoptable(params.queuedInvoices)
  if (queued !== null) return { action: 'adopt-queued', invoiceNumber: queued }
  const failed = adoptable(params.failedInvoices ?? [])
  if (failed !== null) return { action: 'adopt-failed', invoiceNumber: failed }
  return { action: 'mint' }
}
