/**
 * WHO MAKES THIS ORDER'S INVOICE PDF: IMS, or the accounting system (`LEDGER`). The one place that decides it.
 *
 * `IMS` once marked on the document's fetch state, and that mark is never taken back: an invoice IMS makes never falls back to the ledger's PDF,
 * also after the switch is turned off again. With the switch on, an invoice POSTED at or after the start instant is IMS's: the instant IMS's own
 * post was confirmed, or for an invoice another system posted, the ledger's invoice date (a calendar day, so the start day counts as after).
 * An order not posted yet that was created after the start is IMS's too, so that nothing is sent for it before its document exists.
 */
import { db } from '@/lib/db'
import { IMS_INVOICE_PDF_STARTED_AT_KEY, IMS_INVOICE_PDF_SWITCH_KEY } from './switch'

export type InvoicePdfSource = 'IMS' | 'LEDGER'

export function invoiceSubjectKeyFor(orderId: string): string {
  return `${orderId}:INVOICE:-`
}

/** The start instant, or null while the switch is off (or the instant unreadable). */
export async function imsInvoicePdfStartedAt(): Promise<Date | null> {
  const rows = await db.setting.findMany({ where: { key: { in: [IMS_INVOICE_PDF_SWITCH_KEY, IMS_INVOICE_PDF_STARTED_AT_KEY] } }, select: { key: true, value: true } })
  const byKey = new Map(rows.map((row) => [row.key, row.value]))
  if (byKey.get(IMS_INVOICE_PDF_SWITCH_KEY) !== 'true') return null
  const at = new Date(byKey.get(IMS_INVOICE_PDF_STARTED_AT_KEY) ?? '')
  return Number.isNaN(at.getTime()) ? null : at
}

async function mark(orderId: string): Promise<void> {
  const subjectKey = invoiceSubjectKeyFor(orderId)
  await db.invoiceDocumentFetchState.createMany({ data: [{ subjectKey, orderId, kind: 'INVOICE', source: 'IMS' }], skipDuplicates: true })
  await db.invoiceDocumentFetchState.updateMany({ where: { subjectKey, source: { not: 'IMS' } }, data: { source: 'IMS' } })
}

export async function resolveInvoicePdfSource(orderId: string, options: { /** The ledger's invoice date, for an invoice IMS did not post. */ ledgerDate?: string } = {}): Promise<InvoicePdfSource> {
  const state = await db.invoiceDocumentFetchState.findUnique({ where: { subjectKey: invoiceSubjectKeyFor(orderId) }, select: { source: true } })
  if (state?.source === 'IMS') return 'IMS'
  const startedAt = await imsInvoicePdfStartedAt()
  if (!startedAt) return 'LEDGER'
  const order = await db.salesOrder.findUnique({ where: { id: orderId }, select: { accountingInvoiceId: true, invoiceNumber: true, createdAt: true } })
  if (!order) return 'LEDGER'

  if (order.accountingInvoiceId) {
    const posted = await db.accountingSyncLog.findFirst({
      where: { connector: 'xero', type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: orderId, externalTransactionId: order.accountingInvoiceId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { syncedAt: true, createdAt: true },
    })
    if (posted) {
      if ((posted.syncedAt ?? posted.createdAt) < startedAt) return 'LEDGER'
      await mark(orderId)
      return 'IMS'
    }
  }

  // A document already taken from the ledger stays the ledger's.
  const held = await db.salesOrderInvoiceDocument.findFirst({ where: { orderId, kind: 'INVOICE', refundId: null, supersededAt: null }, select: { id: true } })
  if (held) return 'LEDGER'
  if (options.ledgerDate) {
    if (options.ledgerDate.slice(0, 10) < startedAt.toISOString().slice(0, 10)) return 'LEDGER'
    await mark(orderId)
    return 'IMS'
  }
  // Not posted by IMS and not yet seen in the ledger: nothing is marked, the ledger's own date will decide.
  return !order.accountingInvoiceId && order.invoiceNumber && order.createdAt >= startedAt ? 'IMS' : 'LEDGER'
}
