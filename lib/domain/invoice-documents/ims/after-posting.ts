/** The posting follow-ups of the documents IMS makes itself. The invoice's is done only when the document is stored; the credit note's is best effort. */
import { logActivity } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { ensureInvoiceDocument, type InvoiceDocumentDeps } from '../fetch-service'
import { imsCreditNotePdfStartedAt, invoiceSubjectKeyFor, resolveCreditNotePdfSource } from './source'

export async function makeImsInvoiceDocument(orderId: string, deps: InvoiceDocumentDeps): Promise<{ success: true } | { success: false; error: string }> {
  // A finding that stopped an earlier attempt is looked at again: this row is retried by the queue, or by a person who has put it right.
  await db.invoiceDocumentFetchState.updateMany({ where: { subjectKey: invoiceSubjectKeyFor(orderId), status: 'NEEDS_ATTENTION' }, data: { status: 'PENDING', nextAttemptAt: null } })
  const outcome = await ensureInvoiceDocument({ orderId, kind: 'INVOICE', ignoreBackoff: true }, deps)
  // Done also where there will never be a document (the customer was erased): the queue does not retry it, and the e-mail drain refuses the recipient.
  if (outcome.status === 'stored' || (outcome.status === 'not-applicable' && outcome.final)) return { success: true }
  const reason = 'reason' in outcome ? outcome.reason : outcome.status === 'busy' ? 'another worker is making it' : 'it is not due yet'
  return { success: false, error: `The invoice PDF was not made: ${reason}` }
}

/**
 * A CREDIT NOTE IS MADE AS SOON AS IT IS POSTED, so that the refund e-mail can carry it. Best effort and never throws: the posting and its other
 * follow-ups do not depend on it, and the invoice_documents sweep tries again what was not stored here.
 */
export async function makeImsCreditNoteAfterPosting(refundId: string, deps: () => Promise<InvoiceDocumentDeps>): Promise<void> {
  let orderId: string | null = null
  try {
    if (await imsCreditNotePdfStartedAt() === null) return
    const refund = await db.salesOrderRefund.findUnique({ where: { id: refundId, deletedAt: null }, select: { orderId: true } })
    if (!refund) return
    orderId = refund.orderId
    if (await resolveCreditNotePdfSource(refund.orderId, refundId) !== 'IMS') return
    await ensureInvoiceDocument({ orderId: refund.orderId, kind: 'CREDIT_NOTE', refundId, ignoreBackoff: true }, await deps())
  } catch (error) {
    console.error(`The credit note PDF of refund ${refundId} was not made after posting`, error)
    await logActivity({
      entityType: orderId ? 'SALES_ORDER' : 'SYSTEM',
      entityId: orderId ?? undefined,
      action: 'credit_note_pdf_not_made',
      tag: 'accounting',
      level: 'WARNING',
      description: `The credit note PDF was not made straight after the credit note was posted: ${error instanceof Error ? error.message : String(error)}. The invoice_documents job tries again.`,
      metadata: { refundId },
      resolveUser: false,
    }).catch(() => { /* logging must never fail the follow-ups of an accepted post */ })
  }
}
