/**
 * Which purchase orders a SUPPLIER login may see, and in what role.
 *
 * A purchase order is the buyer's own work in progress until it is sent. A
 * DRAFT carries quantities, products and prices the buyer is still weighing, and
 * the supplier must not see it, open it, quote on it or download its PDF. Every
 * supplier-facing read and write goes through this module so the rule lives in
 * one place.
 */
import type { Prisma } from '@/app/generated/prisma/client'

/** RFQs the supplier can still answer: the buyer has sent them, no quote is in yet. */
export const SUPPLIER_QUOTABLE_STATUSES = ['RFQ_SENT'] as const

/**
 * RFQs the supplier can open: the quotable ones, plus the ones already quoted
 * (read-only), so submitting a quote lands on a confirmation, not a 404.
 */
export const SUPPLIER_RFQ_VIEWABLE_STATUSES = ['RFQ_SENT', 'QUOTE_RECEIVED'] as const

/**
 * Orders the buyer has actually sent. A DRAFT never qualifies, and neither does a
 * CANCELLED order that was never sent (a draft the buyer abandoned).
 */
export function supplierSentPurchaseOrderWhere(): Prisma.PurchaseOrderWhereInput {
  return {
    status: { not: 'DRAFT' },
    NOT: { status: 'CANCELLED', rfqSentAt: null, poSentAt: null },
  }
}

/** Where an order is still a request for quotation: listed under RFQs, never under Purchase Orders. */
export const SUPPLIER_RFQ_STAGE_STATUSES = ['RFQ_SENT', 'QUOTE_RECEIVED'] as const

/**
 * Purchase orders proper: sent, past the quotation stage. A request for quotation that was cancelled or closed without ever becoming an
 * order is not one. A closed order without `poSentAt` but with receipts was ordered (an old row that was never stamped) and stays listed.
 * Both the supplier's order list and the order detail page read through this.
 */
export function supplierPurchaseOrderWhere(): Prisma.PurchaseOrderWhereInput {
  return {
    AND: [
      supplierSentPurchaseOrderWhere(),
      { status: { notIn: [...SUPPLIER_RFQ_STAGE_STATUSES] } },
      { NOT: { status: 'CANCELLED', poSentAt: null } },
      { NOT: { status: 'CLOSED', poSentAt: null, receipts: { none: {} } } },
    ],
  }
}

/**
 * Whether an order's supplier reference and delivery date must be kept from this supplier: they came with, or may belong to, another
 * supplier's quote. That is the case once the order was reassigned after a quote, and for a quoted order whose sender is not recorded.
 */
export function supplierQuoteWithheld(po: { status: string; supplierQuoteSupplierId?: string | null }, supplierId: string): boolean {
  if (po.supplierQuoteSupplierId != null) return po.supplierQuoteSupplierId !== supplierId
  // A null sender in a later status is not withheld: no quoted order without a recorded sender existed when these columns were added.
  return po.status === 'QUOTE_RECEIVED'
}
