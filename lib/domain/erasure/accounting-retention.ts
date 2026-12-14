import type { Prisma } from '@/app/generated/prisma/client'
import { computeAccountingRetainUntil, type ErasureRetention } from './erasure-record'

/** Order statuses that mean a storefront order was fulfilled, so the incumbent invoicing plugin (Xeroom) will have invoiced it. */
const FULFILLED_STATUSES = ['SHIPPED', 'COMPLETED', 'DELIVERED'] as const

type PostedClient = Pick<Prisma.TransactionClient, 'salesOrder' | 'salesOrderRefund' | 'shoppingOrderLink' | 'incumbentWriterEvidence'>

/**
 * WHICH OF THE SUBJECT'S ORDERS AND REFUNDS WERE POSTED TO THE LEDGER BY ANYONE, read inside the erasure transaction (IMS only: nothing is read from or written to Xero).
 *
 * Before the switchover the Xeroom plugin, not IMS, posts storefront orders to Xero, so IMS can hold no invoice id while Xero holds the person's invoices. An order counts as posted when
 *   1. it carries an IMS accounting invoice id, or
 *   2. the storefront import recorded a Xeroom marker for its WooCommerce order (incumbent_writer_evidence kind XEROOM_MARKER: Xeroom marks every order it invoices), or
 *   3. (conservative fallback, the marker is best-effort and was not kept for older orders) it is a linked WooCommerce order that is paid or fulfilled and not cancelled.
 * A refund counts when it carries an IMS credit note id, or when its order counts as posted by rule 2 or 3 (Xeroom raises the credit note for it).
 * Soft-deleted refunds are included on purpose (erasure): a posted credit note is still a ledger document.
 */
export async function postedLedgerDocumentsInTx(
  tx: PostedClient,
  orderIds: string[],
  refundIds: string[],
): Promise<{ orders: Array<{ id: string; date: Date }>; refunds: Array<{ date: Date }> }> {
  const [orders, links] = await Promise.all([
    tx.salesOrder.findMany({
      where: { id: { in: orderIds } },
      select: { id: true, accountingInvoiceId: true, status: true, paidAt: true, invoicedAt: true, createdAt: true },
    }),
    tx.shoppingOrderLink.findMany({ where: { connector: 'woocommerce', orderId: { in: orderIds } }, select: { orderId: true, externalOrderId: true } }),
  ])
  const marked = links.length > 0
    ? new Set((await tx.incumbentWriterEvidence.findMany({ where: { connector: 'woocommerce', kind: 'XEROOM_MARKER', externalOrderId: { in: links.map((l) => l.externalOrderId) } }, select: { externalOrderId: true } })).map((e) => e.externalOrderId))
    : new Set<string>()
  const linkedWoo = new Map(links.map((l) => [l.orderId, l.externalOrderId]))
  const externallyPosted = new Set<string>()
  const posted: Array<{ id: string; date: Date }> = []
  for (const o of orders) {
    const woo = linkedWoo.get(o.id)
    const byMarker = woo !== undefined && marked.has(woo)
    const byFallback = woo !== undefined && o.status !== 'CANCELLED' && (o.paidAt !== null || (FULFILLED_STATUSES as readonly string[]).includes(o.status))
    if (byMarker || byFallback) externallyPosted.add(o.id)
    if (o.accountingInvoiceId !== null || byMarker || byFallback) posted.push({ id: o.id, date: o.invoicedAt ?? o.paidAt ?? o.createdAt })
  }
  // soft-delete exception (erasure): includes soft-deleted refunds on purpose, a posted credit note is still a ledger document.
  const refunds = await tx.salesOrderRefund.findMany({
    where: { id: { in: refundIds }, OR: [{ accountingCreditNoteId: { not: null } }, { orderId: { in: [...externallyPosted] } }] },
    select: { refundedAt: true },
  })
  return { orders: posted, refunds: refunds.map((r) => ({ date: r.refundedAt })) }
}

/**
 * THE DELETE-BY DATE OF THE LEDGER'S COPY, read inside the erasure transaction (IMS only: nothing is read from or written to Xero).
 *
 * Owner ruling 2026-12-12: Xero keeps the contact and documents for six years (UK GDPR Art 17(3)(b)). The six years run from the end of the financial year that holds
 * the LATEST document of the subject posted to Xero by anyone (see postedLedgerDocumentsInTx: an IMS invoice id, or the Xeroom plugin's posting as IMS can see it), so the date is taken from:
 *   - the subject's posted orders (the invoice date, else the paid date, else the order's creation date), and
 *   - the subject's posted refunds (the refund date),
 * and, when the ledger holds only a contact (no document), the erasure date itself. The financial-year end ("MM-DD") is the one the account-balance snapshots recorded
 * from Xero's organisation settings at the latest pull; when none was ever stored the document date + 6 years is used and the record's `basis` says so.
 */
export async function accountingRetentionInTx(
  tx: PostedClient & Pick<Prisma.TransactionClient, 'accountingAccountBalanceSnapshot'>,
  orderIds: string[],
  refundIds: string[],
  erasedAt: Date,
): Promise<ErasureRetention> {
  const [docs, snapshot] = await Promise.all([
    postedLedgerDocumentsInTx(tx, orderIds, refundIds),
    tx.accountingAccountBalanceSnapshot.findFirst({ where: { financialYearEnd: { not: null } }, orderBy: [{ fetchedAt: 'desc' }, { id: 'desc' }], select: { financialYearEnd: true } }),
  ])
  const dates = [...docs.orders.map((o) => o.date), ...docs.refunds.map((r) => r.date)]
  const latest = dates.length > 0 ? new Date(Math.max(...dates.map((d) => d.getTime()))) : erasedAt
  return { accounting: computeAccountingRetainUntil({ documentDate: latest, financialYearEnd: snapshot?.financialYearEnd ?? null }) }
}
