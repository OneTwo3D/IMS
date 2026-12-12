import type { Prisma } from '@/app/generated/prisma/client'
import { computeAccountingRetainUntil, type ErasureRetention } from './erasure-record'

/**
 * THE DELETE-BY DATE OF THE LEDGER'S COPY, read inside the erasure transaction (IMS only: nothing is read from or written to Xero).
 *
 * Owner ruling 2026-12-12: Xero keeps the contact and documents for six years (UK GDPR Art 17(3)(b)). The six years run from the end of the financial year that holds
 * the LATEST Xero-posted document of the subject, so the date is taken from:
 *   - the subject's orders that carry an accounting invoice id (the invoice date, else the order's creation date), and
 *   - the subject's refunds that carry an accounting credit note id (the refund date),
 * and, when the ledger holds only a contact (no document), the erasure date itself. The financial-year end ("MM-DD") is the one the account-balance snapshots recorded
 * from Xero's organisation settings at the latest pull; when none was ever stored the document date + 6 years is used and the record's `basis` says so.
 */
export async function accountingRetentionInTx(
  tx: Pick<Prisma.TransactionClient, 'salesOrder' | 'salesOrderRefund' | 'accountingAccountBalanceSnapshot'>,
  orderIds: string[],
  refundIds: string[],
  erasedAt: Date,
): Promise<ErasureRetention> {
  const [orders, refunds, snapshot] = await Promise.all([
    tx.salesOrder.findMany({ where: { id: { in: orderIds }, accountingInvoiceId: { not: null } }, select: { invoicedAt: true, createdAt: true } }),
    // soft-delete exception (erasure): includes soft-deleted refunds on purpose, a posted credit note is still a ledger document.
    tx.salesOrderRefund.findMany({ where: { id: { in: refundIds }, accountingCreditNoteId: { not: null } }, select: { refundedAt: true } }),
    tx.accountingAccountBalanceSnapshot.findFirst({ where: { financialYearEnd: { not: null } }, orderBy: [{ fetchedAt: 'desc' }, { id: 'desc' }], select: { financialYearEnd: true } }),
  ])
  const dates = [...orders.map((o) => o.invoicedAt ?? o.createdAt), ...refunds.map((r) => r.refundedAt)]
  const latest = dates.length > 0 ? new Date(Math.max(...dates.map((d) => d.getTime()))) : erasedAt
  return { accounting: computeAccountingRetainUntil({ documentDate: latest, financialYearEnd: snapshot?.financialYearEnd ?? null }) }
}
