/** The posting follow-up of an invoice IMS makes itself: done only when the document is stored. */
import { db } from '@/lib/db'
import { ensureInvoiceDocument, type InvoiceDocumentDeps } from '../fetch-service'
import { invoiceSubjectKeyFor } from './source'

export async function makeImsInvoiceDocument(orderId: string, deps: InvoiceDocumentDeps): Promise<{ success: true } | { success: false; error: string }> {
  // A finding that stopped an earlier attempt is looked at again: this row is retried by the queue, or by a person who has put it right.
  await db.invoiceDocumentFetchState.updateMany({ where: { subjectKey: invoiceSubjectKeyFor(orderId), status: 'NEEDS_ATTENTION' }, data: { status: 'PENDING', nextAttemptAt: null } })
  const outcome = await ensureInvoiceDocument({ orderId, kind: 'INVOICE', ignoreBackoff: true }, deps)
  // Done also where there will never be a document (the customer was erased): the queue does not retry it, and the e-mail drain refuses the recipient.
  if (outcome.status === 'stored' || (outcome.status === 'not-applicable' && outcome.final)) return { success: true }
  const reason = 'reason' in outcome ? outcome.reason : outcome.status === 'busy' ? 'another worker is making it' : 'it is not due yet'
  return { success: false, error: `The invoice PDF was not made: ${reason}` }
}
