/**
 * The Request for Quotation email: the queue-time facts (recipient, subject) and the send-time body with the RFQ PDF attached.
 * Queued on the email outbox with kind RFQ and referenceType PurchaseOrder; the outbox drain calls `buildRfqEmail` (via prepareQueuedEmail),
 * so the address and the document are those of the order AT SEND TIME and nothing is delivered except by the drain, under the
 * installation's SMTP settings and suppression list.
 *
 * THE SWITCH. An RFQ is mail to a supplier, so it is behind the same switch as the purchase order email (Settings > Documents, default OFF),
 * read when it is queued and again at send time.
 */
import { db } from '@/lib/db'
import { EmailKindDisabledError } from '@/lib/email-kind-disabled'
import { isPurchaseOrderEmailEnabled, PURCHASE_ORDER_EMAIL_REFERENCE_TYPE } from '@/lib/purchase-order-email'
import { renderEmailHtml } from '@/lib/email-template'
import { getDisplayTimeZone } from '@/lib/display-timezone'
import { formatDateTime } from '@/lib/format-datetime'
import { getBranding } from '@/lib/pdf'
import { loadRfqDocumentTemplate, renderRfqPdfBuffer, RFQ_PO_SELECT } from '@/lib/purchase-rfq-pdf'

export const RFQ_EMAIL_KIND = 'RFQ'
export const RFQ_EMAIL_REFERENCE_TYPE = PURCHASE_ORDER_EMAIL_REFERENCE_TYPE

/** An RFQ is only sent while the order is still at the quotation stage. */
const RFQ_STATUSES = new Set(['DRAFT', 'RFQ_SENT'])

export const RFQ_EMAIL_DISABLED_REASON = 'Not sent: emailing suppliers is switched off (Settings > Documents)'

export async function getRfqQueueData(id: string): Promise<{ reference: string; status: string; supplierEmail: string | null; subject: string }> {
  const po = await db.purchaseOrder.findUnique({ where: { id }, select: { reference: true, status: true, supplier: { select: { email: true } } } })
  if (!po) throw new Error('PO not found')
  return { reference: po.reference, status: po.status, supplierEmail: po.supplier.email, subject: `Request for Quotation ${po.reference}` }
}

export async function buildRfqEmail(id: string) {
  // Checked at SEND time, so a row queued before the switch was turned off is refused too.
  if (!(await isPurchaseOrderEmailEnabled())) throw new EmailKindDisabledError(RFQ_EMAIL_DISABLED_REASON)
  const po = await db.purchaseOrder.findUnique({ where: { id }, select: { ...RFQ_PO_SELECT, status: true } })
  if (!po) throw new Error('PO not found')
  if (!RFQ_STATUSES.has(po.status)) throw new Error(`PO ${po.reference} is ${po.status}; the RFQ email is only sent while the order is at the quotation stage`)
  const to = po.supplier.email?.trim()
  if (!to) throw new Error('No supplier email address')

  const [branding, tpl, tz] = await Promise.all([getBranding(), loadRfqDocumentTemplate(), getDisplayTimeZone()])
  const pdf = await renderRfqPdfBuffer(po, tpl)
  const subject = `Request for Quotation ${po.reference}`
  const html = await renderEmailHtml(branding, {
    recipientName: po.supplier.contactName || po.supplier.name,
    recipientEmail: to,
    reference: po.reference,
    date: formatDateTime(po.createdAt, { day: 'numeric', month: 'long', year: 'numeric' }, tz),
    subject,
    bodyLines: [
      `Please find attached our request for quotation ${po.reference}.`,
      'We would appreciate your best pricing, lead time, and shipping costs for the items listed.',
    ],
  }, 'rfq')
  return { to, subject, html, attachments: [{ filename: `RFQ-${po.reference}.pdf`, content: pdf }] }
}
