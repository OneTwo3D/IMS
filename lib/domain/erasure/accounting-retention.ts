import type { Prisma } from '@/app/generated/prisma/client'
import { computeAccountingRetainUntil, type ErasureRetention } from './erasure-record'

type PostedClient = Pick<Prisma.TransactionClient, 'salesOrder' | 'salesOrderRefund' | 'shoppingOrderLink'>

/**
 * WHICH OF THE SUBJECT'S ORDERS AND REFUNDS WERE (OR MAY HAVE BEEN) POSTED TO THE LEDGER BY ANYONE, read inside the erasure transaction (IMS only: nothing is read from or written to Xero).
 *
 * Before the switchover the Xeroom plugin, not IMS, posts storefront orders to Xero, so IMS can hold no invoice id even though Xero holds the person's invoices. An erasure must never say
 * "not applicable" for an order Xeroom may have invoiced, and IMS holds no proof that a linked order was never invoiced (Xeroom's trigger is configurable, the evidence marker is best-effort and
 * absent for older orders, and a cancelled or unpaid order may still have been invoiced and then voided, which Xero keeps). So an order counts as posted when
 *   1. it carries an IMS accounting invoice id, or
 *   2. it is linked to a WooCommerce storefront order, whatever its status or payment state.
 * A refund counts when it carries an IMS credit note id, or when its order counts under rule 2 (Xeroom raises the credit note). Soft-deleted refunds are included on purpose (erasure).
 * Storefront orders IMS never imported or refused are invisible here; the erasure covers them only through hasStorefrontHistory (below), which sets the verdict AND dates the retention from the erasure date at the latest.
 */
export async function postedLedgerDocumentsInTx(
  tx: PostedClient,
  orderIds: string[],
  refundIds: string[],
): Promise<{ orders: Array<{ id: string; date: Date }>; refunds: Array<{ date: Date }> }> {
  const [orders, links] = await Promise.all([
    tx.salesOrder.findMany({
      where: { id: { in: orderIds } },
      select: { id: true, accountingInvoiceId: true, paidAt: true, invoicedAt: true, shippedAt: true, cancelledAt: true, createdAt: true, externalUpdatedAt: true, outsideImsFulfilmentAt: true, paymentRemovedAt: true },
    }),
    tx.shoppingOrderLink.findMany({ where: { connector: 'woocommerce', orderId: { in: orderIds } }, select: { orderId: true } }),
  ])
  const linked = new Set(links.map((l) => l.orderId))
  const posted: Array<{ id: string; date: Date }> = []
  for (const o of orders) {
    if (o.accountingInvoiceId === null && !linked.has(o.id)) continue
    // The LATEST date the order's ledger document can carry (Xeroom may date it at payment, shipment or cancellation); being late is the safe side.
    // externalUpdatedAt (storefront completion, when Xeroom invoices on completion), outsideImsFulfilmentAt and paymentRemovedAt are included for the same reason.
    const dates = [o.invoicedAt, o.paidAt, o.shippedAt, o.cancelledAt, o.externalUpdatedAt, o.outsideImsFulfilmentAt, o.paymentRemovedAt, o.createdAt].filter((d): d is Date => d instanceof Date)
    posted.push({ id: o.id, date: new Date(Math.max(...dates.map((d) => d.getTime()))) })
  }
  // soft-delete exception (erasure): includes soft-deleted refunds on purpose, a posted credit note is still a ledger document.
  const refunds = await tx.salesOrderRefund.findMany({
    where: { id: { in: refundIds }, OR: [{ accountingCreditNoteId: { not: null } }, { orderId: { in: [...linked] } }] },
    select: { refundedAt: true, settledAt: true },
  })
  // The credit note of a refund that waited for its payment is dated the day it was paid, which may be in a later financial year than the request.
  return { orders: posted, refunds: refunds.map((r) => ({ date: r.settledAt ?? r.refundedAt })) }
}

/**
 * A customer whose erased customer row or orders carry a storefront (WooCommerce) customer id may hold storefront orders IMS never imported or refused (before the import cut-off, or refused
 * at admission) that Xeroom posted to Xero, and IMS cannot see them. The erasure then treats the subject as having a ledger trace (verdict "kept by law", never "not applicable") and dates the
 * retention from the erasure date at the latest (accountingRetentionInTx), which is never earlier than any document the person can hold. IMS makes no call to WooCommerce or Xero to check.
 * Ids are validated like readStorefrontCustomerIds (a positive integer, no "0", no free text).
 */
export function hasStorefrontHistory(storefrontCustomerIds: Array<number | string | null | undefined>): boolean {
  return storefrontCustomerIds.some((id) => id != null && /^[1-9][0-9]*$/.test(String(id).trim()))
}

/** The calendar day of an instant in the ledger's zone (Europe/London), as a UTC-midnight Date, so 31 March 23:30 UTC (1 April BST) falls in the later financial year. */
function ledgerDay(d: Date): Date {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d)
  const n = (t: string) => Number(parts.find((p) => p.type === t)!.value)
  return new Date(Date.UTC(n('year'), n('month') - 1, n('day')))
}

/**
 * THE DELETE-BY DATE OF THE LEDGER'S COPY, read inside the erasure transaction (IMS only: nothing is read from or written to Xero).
 *
 * Owner ruling 2026-12-12: Xero keeps the contact and documents for six years (UK GDPR Art 17(3)(b)). The six years run from the end of the financial year that holds
 * the LATEST document of the subject posted to Xero by anyone (see postedLedgerDocumentsInTx: an IMS invoice id, or any linked storefront order, which Xeroom may have posted), so the date is taken from:
 *   - the subject's posted orders (the latest of its invoice, paid, shipped, cancelled, storefront-updated, outside-IMS-fulfilment, payment-removed and creation dates), and
 *   - the subject's posted refunds (the refund date),
 * and, when the ledger holds only a contact (no document), the erasure date itself. The financial-year end ("MM-DD") is the one the account-balance snapshots recorded
 * from Xero's organisation settings at the latest pull; when none was ever stored the document date + 6 years is used and the record's `basis` says so.
 */
export async function accountingRetentionInTx(
  tx: PostedClient & Pick<Prisma.TransactionClient, 'accountingAccountBalanceSnapshot'>,
  orderIds: string[],
  refundIds: string[],
  erasedAt: Date,
  /** True when hasStorefrontHistory: the erasure date is then a candidate date alongside the posted documents (the later wins). */
  storefrontHistory = false,
): Promise<ErasureRetention> {
  const [docs, snapshot] = await Promise.all([
    postedLedgerDocumentsInTx(tx, orderIds, refundIds),
    tx.accountingAccountBalanceSnapshot.findFirst({ where: { financialYearEnd: { not: null } }, orderBy: [{ fetchedAt: 'desc' }, { id: 'desc' }], select: { financialYearEnd: true } }),
  ])
  const dates = [...docs.orders.map((o) => o.date), ...docs.refunds.map((r) => r.date)]
  if (storefrontHistory) dates.push(erasedAt)
  const latest = dates.length > 0 ? new Date(Math.max(...dates.map((d) => d.getTime()))) : erasedAt
  return { accounting: computeAccountingRetainUntil({ documentDate: ledgerDay(latest), financialYearEnd: snapshot?.financialYearEnd ?? null }) }
}
