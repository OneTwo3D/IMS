/**
 * WHO MAKES THIS ORDER'S INVOICE PDF: IMS, or the accounting system (`LEDGER`). The one place that decides it.
 *
 * `IMS` once marked on the document's fetch state, and that mark is never taken back: an invoice IMS makes never falls back to the ledger's PDF,
 * also after the switch is turned off again. With the switch on, an invoice POSTED at or after the start instant is IMS's: the instant IMS's own
 * post was confirmed, or for an invoice another system posted, the ledger's invoice date (a calendar day, so the start day counts as after).
 * An order not posted yet that was created after the start is IMS's too, so that nothing is sent for it before its document exists.
 */
import { db } from '@/lib/db'
import { IMS_CREDIT_NOTE_PDF_STARTED_AT_KEY, IMS_CREDIT_NOTE_PDF_SWITCH_KEY, IMS_INVOICE_PDF_STARTED_AT_KEY, IMS_INVOICE_PDF_SWITCH_KEY } from './switch'

export type InvoicePdfSource = 'IMS' | 'LEDGER'

export function invoiceSubjectKeyFor(orderId: string): string {
  return `${orderId}:INVOICE:-`
}

async function startedAtOf(switchKey: string, startedKey: string): Promise<Date | null> {
  const rows = await db.setting.findMany({ where: { key: { in: [switchKey, startedKey] } }, select: { key: true, value: true } })
  const byKey = new Map(rows.map((row) => [row.key, row.value]))
  if (byKey.get(switchKey) !== 'true') return null
  const at = new Date(byKey.get(startedKey) ?? '')
  return Number.isNaN(at.getTime()) ? null : at
}

/** The start instant, or null while the switch is off (or the instant unreadable). */
export function imsInvoicePdfStartedAt(): Promise<Date | null> {
  return startedAtOf(IMS_INVOICE_PDF_SWITCH_KEY, IMS_INVOICE_PDF_STARTED_AT_KEY)
}

export function imsCreditNotePdfStartedAt(): Promise<Date | null> {
  return startedAtOf(IMS_CREDIT_NOTE_PDF_SWITCH_KEY, IMS_CREDIT_NOTE_PDF_STARTED_AT_KEY)
}

export function creditNoteSubjectKeyFor(orderId: string, refundId: string): string {
  return `${orderId}:CREDIT_NOTE:${refundId}`
}

/**
 * The refunds whose credit note was first posted at or after `startedAt`, whenever the refund itself was made: the same instant
 * resolveCreditNotePdfSource judges by (the first row carrying a ledger id, its confirmation time else its creation).
 */
export async function refundsWithCreditNotePostedSince(startedAt: Date): Promise<string[]> {
  const rows = await db.accountingSyncLog.findMany({
    where: {
      connector: 'xero', type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', externalTransactionId: { not: null },
      OR: [{ syncedAt: { gte: startedAt } }, { syncedAt: null, createdAt: { gte: startedAt } }],
    },
    select: { referenceId: true },
  })
  const since = [...new Set(rows.map((row) => row.referenceId))]
  if (since.length === 0) return []
  const earlier = await db.accountingSyncLog.findMany({
    where: {
      connector: 'xero', type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: { in: since }, externalTransactionId: { not: null },
      OR: [{ syncedAt: { lt: startedAt } }, { syncedAt: null, createdAt: { lt: startedAt } }],
    },
    select: { referenceId: true },
  })
  const postedBefore = new Set(earlier.map((row) => row.referenceId))
  return since.filter((id) => !postedBefore.has(id))
}

async function markCreditNote(orderId: string, refundId: string): Promise<void> {
  const subjectKey = creditNoteSubjectKeyFor(orderId, refundId)
  await db.invoiceDocumentFetchState.createMany({ data: [{ subjectKey, orderId, refundId, kind: 'CREDIT_NOTE', source: 'IMS' }], skipDuplicates: true })
  await db.invoiceDocumentFetchState.updateMany({ where: { subjectKey, source: { not: 'IMS' } }, data: { source: 'IMS' } })
}

/**
 * WHO MAKES THIS REFUND'S CREDIT NOTE PDF, decided as for the invoice and by a switch of its own: a credit note POSTED at or after the start
 * instant is IMS's (the time IMS's own post was confirmed, else the ledger's credit note date), and a refund made after the start that is not
 * posted yet is IMS's too. `IMS` once marked is never taken back.
 *
 * `UNDECIDED`: the refund is linked to a credit note IMS has no record of posting, and the ledger's date of it was not given. Only that date
 * can tell, so nothing is marked and IMS renders and shows nothing until it has been read (fetch-service.ts).
 */
export async function resolveCreditNotePdfSource(orderId: string, refundId: string, options: { /** The ledger's credit note date, for one IMS did not post. */ ledgerDate?: string } = {}): Promise<InvoicePdfSource | 'UNDECIDED'> {
  const state = await db.invoiceDocumentFetchState.findUnique({ where: { subjectKey: creditNoteSubjectKeyFor(orderId, refundId) }, select: { source: true } })
  if (state?.source === 'IMS') return 'IMS'
  const startedAt = await imsCreditNotePdfStartedAt()
  if (!startedAt) return 'LEDGER'
  const refund = await db.salesOrderRefund.findFirst({ where: { id: refundId, orderId }, select: { createdAt: true, accountingCreditNoteId: true } }) // soft-delete exception: a deleted refund's credit note keeps the source it had
  if (!refund) return 'LEDGER'

  const posted = await db.accountingSyncLog.findFirst({
    where: { connector: 'xero', type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: refundId, externalTransactionId: refund.accountingCreditNoteId ?? { not: null } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { syncedAt: true, createdAt: true },
  })
  if (posted) {
    if ((posted.syncedAt ?? posted.createdAt) < startedAt) return 'LEDGER'
    await markCreditNote(orderId, refundId)
    return 'IMS'
  }
  const held = await db.salesOrderInvoiceDocument.findFirst({ where: { orderId, refundId, kind: 'CREDIT_NOTE', supersededAt: null }, select: { id: true } })
  if (held) return 'LEDGER'
  if (options.ledgerDate) {
    if (options.ledgerDate.slice(0, 10) < startedAt.toISOString().slice(0, 10)) return 'LEDGER'
    await markCreditNote(orderId, refundId)
    return 'IMS'
  }
  // Linked, and not by a post of IMS's: how long ago the refund was made says nothing about when its credit note was posted.
  if (refund.accountingCreditNoteId) return 'UNDECIDED'
  return refund.createdAt >= startedAt ? 'IMS' : 'LEDGER'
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
