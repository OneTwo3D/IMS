/**
 * The ONE way a customer-facing invoice PDF is read: resolve the order's CURRENT document row and stream its immutable, hash-named
 * file. The database decides which version is current (promotion is a single fenced transaction), and the file for a version never
 * changes, so there is no moment at which an older fetch's bytes can be served over a newer one.
 *
 * Integrity: the bytes are hashed on the way out and must equal the row's SHA-256; a missing or altered file is NOT served, and the
 * document is marked due for a re-fetch (the sweep's recheck picks it up and rewrites the file).
 *
 * An order with no document row falls back to the legacy flat file written by the accounting connector's own PDF step (an invoice IMS
 * posted itself). Once a document row exists, the flat file is never read for that order, and it is never read for an invoice IMS makes
 * itself (ims/source.ts): that one is served from its own stored version or not at all.
 */

import { createHash } from 'node:crypto'

import { db } from '@/lib/db'
import { xeroInvoiceNumberIdentity } from '@/lib/domain/accounting/invoice-number-ownership'
import { otherOrdersHoldingInvoiceNumber } from './number-uniqueness'
import { IMS_ORDER_EVIDENCE_SELECT, ORDER_EVIDENCE_SELECT, imsEvidenceFingerprint, orderEvidenceFingerprint } from './order-fingerprint'
import { resolveInvoicePdfSource } from './ims/source'
import { loadInvoiceDocumentFile, loadInvoicePdf } from '@/lib/invoice-pdf'

async function markDue(orderId: string): Promise<void> {
  await db.invoiceDocumentFetchState.updateMany({
    where: { orderId, kind: 'INVOICE', refundId: null, status: { not: 'NEEDS_ATTENTION' } },
    data: { nextAttemptAt: new Date(0) },
  }).catch(() => { /* the integrity scan finds it too */ })
}

/** Has the order moved on from what the stored version was judged against? An IMS-made one also prints language and addresses. */
async function orderChangedSince(orderId: string, current: { source: string; evidenceKey: string | null; order: Parameters<typeof orderEvidenceFingerprint>[0] }, creditNoteNumber: string | null = null): Promise<boolean> {
  if (!current.evidenceKey) return false
  if (current.source !== 'IMS') return current.evidenceKey !== orderEvidenceFingerprint(current.order, creditNoteNumber)
  const order = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { ...IMS_ORDER_EVIDENCE_SELECT, erasedAt: true, customer: { select: { gdprAnonymisedAt: true } } } })
  // AN ERASURE IS NOT A CORRECTION of the order: the issued document stays as issued.
  if (order.erasedAt || order.customer?.gdprAnonymisedAt) return false
  return current.evidenceKey !== imsEvidenceFingerprint(order, creditNoteNumber)
}

/** What a download name of the current invoice carries after the number: nothing, or "-v2", "-v3"... for an amended invoice IMS made. */
export async function currentInvoiceFileSuffix(orderId: string): Promise<string> {
  const current = await db.salesOrderInvoiceDocument.findFirst({
    where: { orderId, kind: 'INVOICE', refundId: null, supersededAt: null },
    select: { version: true },
    orderBy: { fetchedAt: 'desc' },
  })
  return current && current.version > 1 ? `-v${current.version}` : ''
}

/** The same for the refund's current credit note. */
export async function currentCreditNoteFileSuffix(refundId: string): Promise<string> {
  const current = await db.salesOrderInvoiceDocument.findFirst({
    where: { refundId, kind: 'CREDIT_NOTE', supersededAt: null },
    select: { version: true },
    orderBy: { fetchedAt: 'desc' },
  })
  return current && current.version > 1 ? `-v${current.version}` : ''
}

export type InvoiceUnavailableReason = 'withdrawn' | 'number-shared' | 'order-changed'

/**
 * Why the order's current invoice document is NOT shown to the customer although IMS holds it, or null when it is available: the ledger
 * withdrew it (voided on a live order, or an ownership conflict), or another order now carries the same invoice number. For the staff label.
 */
export async function currentInvoiceUnavailableReason(orderId: string): Promise<InvoiceUnavailableReason | null> {
  const current = await db.salesOrderInvoiceDocument.findFirst({
    where: { orderId, kind: 'INVOICE', refundId: null, supersededAt: null },
    select: { withdrawnAt: true, documentNumber: true, evidenceKey: true, source: true, order: { select: ORDER_EVIDENCE_SELECT } },
    orderBy: { fetchedAt: 'desc' },
  })
  if (!current) return null
  if (current.withdrawnAt) return 'withdrawn'
  if (await orderChangedSince(orderId, current)) return 'order-changed'
  return (await otherOrdersHoldingInvoiceNumber(db, orderId, current.documentNumber)) > 0 ? 'number-shared' : null
}

/** Kept for the staff routes' label: true when the document is held back from the customer for either reason. */
export async function currentInvoiceIsWithdrawn(orderId: string): Promise<boolean> {
  return (await currentInvoiceUnavailableReason(orderId)) !== null
}

async function flagNumberCollision(orderId: string): Promise<void> {
  await db.invoiceDocumentFetchState.updateMany({
    where: { orderId, kind: 'INVOICE', refundId: null, status: { not: 'NEEDS_ATTENTION' } },
    data: { status: 'NEEDS_ATTENTION', lastError: 'another IMS order carries this invoice number, so the stored document can no longer be tied to this order' },
  }).catch(() => { /* the next read flags it again */ })
}

/**
 * `includeWithdrawn` is for the staff routes only: a document the ledger voided on a live order is kept, and staff can still open it
 * (labelled); no customer-facing reader asks for it.
 */
export async function loadCurrentInvoicePdf(orderId: string, options: { includeWithdrawn?: boolean } = {}): Promise<Buffer | null> {
  const current = await db.salesOrderInvoiceDocument.findFirst({
    where: { orderId, kind: 'INVOICE', refundId: null, supersededAt: null },
    select: { sha256: true, documentNumber: true, withdrawnAt: true, evidenceKey: true, source: true, order: { select: ORDER_EVIDENCE_SELECT } },
    orderBy: { fetchedAt: 'desc' },
  })
  if (!current) return (await resolveInvoicePdfSource(orderId)) === 'IMS' ? null : loadInvoicePdf(orderId)

  // WITHDRAWN: the ledger voided it on an order that is still live. Kept, never served to the customer.
  if (current.withdrawnAt && !options.includeWithdrawn) return null
  // THE NUMBER MUST STILL BE THE ORDER'S: the importer can correct an order's invoice number, and a document fetched under the old one is
  // not this order's invoice any more. Not served, and made due so the sweep fetches the one under the corrected number.
  if (xeroInvoiceNumberIdentity(current.order.invoiceNumber ?? '') !== xeroInvoiceNumberIdentity(current.documentNumber)) {
    await markDue(orderId)
    return null
  }

  // THE ORDER MUST STILL BE WHAT THE DOCUMENT WAS JUDGED AGAINST: customer, currency, gross total (incl. store credit), cancelled or not and
  // the order numbers. A change after storage means the document may no longer be this order's; it is not served to the customer, the
  // document is made due for a re-fetch (which re-judges it and refreshes the fingerprint), and staff can still open it.
  // A row with no fingerprint predates the column and cannot be checked.
  if (await orderChangedSince(orderId, current)) {
    await markDue(orderId)
    if (!options.includeWithdrawn) return null
  }

  // NOR MAY ANOTHER ORDER HOLD THAT NUMBER NOW: the storefront's number is not unique in IMS, so a collision arriving after the document was
  // stored means it can no longer be tied to this order. Refused for the customer (staff can still open it, labelled) and flagged for a person.
  if ((await otherOrdersHoldingInvoiceNumber(db, orderId, current.documentNumber)) > 0) {
    await flagNumberCollision(orderId)
    if (!options.includeWithdrawn) return null
  }

  const bytes = await loadInvoiceDocumentFile(orderId, current.sha256)
  if (bytes && createHash('sha256').update(bytes).digest('hex') === current.sha256) return bytes

  // The current version's file is missing or does not match its hash. Serve nothing, and make the document due for a re-fetch.
  await markDue(orderId)
  return null
}

/**
 * THE CUSTOMER-FACING READER FOR A CREDIT NOTE: the refund's CURRENT stored credit note document (kind CREDIT_NOTE, tied to that refund),
 * under the same refusals as the invoice reader and none looser: not withdrawn; the order unchanged since it was judged (the fingerprint
 * includes the refund's credit note number); no other refund carrying the same credit note number; and the bytes must hash to the row's
 * SHA-256. There is no legacy flat-file fallback: a credit note exists only as a stored document row, so no row means null.
 *
 * `refundId` MUST belong to `orderId`: a refund of another order is never read through this one.
 */
export async function loadCurrentCreditNotePdf(orderId: string, refundId: string): Promise<Buffer | null> {
  // soft-delete exception: the credit-note PDF of a deleted refund stays retrievable for audit.
  const refund = await db.salesOrderRefund.findFirst({ where: { id: refundId, orderId }, select: { creditNoteNumber: true } })
  if (!refund) return null
  const current = await db.salesOrderInvoiceDocument.findFirst({
    where: { orderId, refundId, kind: 'CREDIT_NOTE', supersededAt: null },
    select: { sha256: true, documentNumber: true, withdrawnAt: true, evidenceKey: true, source: true, order: { select: ORDER_EVIDENCE_SELECT } },
    orderBy: { fetchedAt: 'desc' },
  })
  if (!current) return null
  const markCreditNoteDue = async (): Promise<void> => {
    await db.invoiceDocumentFetchState.updateMany({
      where: { orderId, refundId, kind: 'CREDIT_NOTE', status: { not: 'NEEDS_ATTENTION' } },
      data: { nextAttemptAt: new Date(0) },
    }).catch(() => { /* the integrity scan finds it too */ })
  }
  if (current.withdrawnAt) return null
  // THE NUMBER MUST STILL BE THE REFUND'S.
  if ((refund.creditNoteNumber ?? '').trim().toLowerCase() !== current.documentNumber.trim().toLowerCase()) {
    await markCreditNoteDue()
    return null
  }
  if (await orderChangedSince(orderId, current, refund.creditNoteNumber ?? '')) {
    await markCreditNoteDue()
    return null
  }
  // NOR MAY ANOTHER REFUND HOLD THAT NUMBER.
  const sharing = await db.salesOrderRefund.count({ where: { id: { not: refundId }, creditNoteNumber: { equals: current.documentNumber, mode: 'insensitive' } } })
  if (sharing > 0) {
    await db.invoiceDocumentFetchState.updateMany({
      where: { orderId, refundId, kind: 'CREDIT_NOTE', status: { not: 'NEEDS_ATTENTION' } },
      data: { status: 'NEEDS_ATTENTION', lastError: 'another refund carries this credit note number, so the stored document can no longer be tied to this refund' },
    }).catch(() => { /* the next read flags it again */ })
    return null
  }
  const bytes = await loadInvoiceDocumentFile(orderId, current.sha256)
  if (bytes && createHash('sha256').update(bytes).digest('hex') === current.sha256) return bytes
  await markCreditNoteDue()
  return null
}
