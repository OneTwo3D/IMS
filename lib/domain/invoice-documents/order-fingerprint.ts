import { createHash } from 'node:crypto'

export type OrderEvidenceRow = {
  status: string
  invoiceNumber: string | null
  orderNumber: string | null
  externalOrderNumber: string | null
  customerName: string | null
  currency: string
  totalForeign: unknown
  storeCreditForeign: unknown
  storeCreditAssessment: unknown
}

/** The columns a document's ownership and expected gross are computed from. Selected the same way by the fetch, the promotion and the reader. */
export const ORDER_EVIDENCE_SELECT = {
  status: true,
  invoiceNumber: true,
  orderNumber: true,
  externalOrderNumber: true,
  customerName: true,
  currency: true,
  totalForeign: true,
  storeCreditForeign: true,
  storeCreditAssessment: true,
} as const

/**
 * Everything the ownership check and the expected gross were computed from, as one comparable string. The importer can correct an order's
 * invoice number (while no ledger invoice is linked), its credit or its customer while a fetch is in flight or after a document is stored.
 */
export function orderEvidenceKey(order: OrderEvidenceRow, creditNoteNumber: string | null): string {
  return JSON.stringify([
    order.status === 'CANCELLED',
    (order.invoiceNumber ?? '').trim().toLowerCase(),
    creditNoteNumber === null ? null : creditNoteNumber.trim().toLowerCase(),
    order.orderNumber,
    order.externalOrderNumber,
    order.customerName,
    order.currency,
    String(order.totalForeign),
    String(order.storeCreditForeign),
    order.storeCreditAssessment ?? null,
  ])
}

/** What is stored on the document row: a hash, so no customer name or amount is copied into the table. */
export function orderEvidenceFingerprint(order: OrderEvidenceRow, creditNoteNumber: string | null): string {
  return createHash('sha256').update(orderEvidenceKey(order, creditNoteNumber)).digest('hex')
}

/**
 * AN IMS-MADE DOCUMENT also prints the order's language and addresses, so a change of either (or of the VAT) makes it stale too. A separate
 * fingerprint: the ledger documents' one stays as it is, so nothing already stored changes.
 */
export const IMS_ORDER_EVIDENCE_SELECT = {
  ...ORDER_EVIDENCE_SELECT,
  language: true,
  billingAddress: true,
  shippingAddress: true,
  customerVatNumber: true,
  taxForeign: true,
} as const

export type ImsOrderEvidenceRow = OrderEvidenceRow & {
  language: string | null
  billingAddress: unknown
  shippingAddress: unknown
  customerVatNumber: string | null
  taxForeign: unknown
}

/** A JSON value with its object keys in order, so the database's key order never reads as a change. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (!value || typeof value !== 'object') return value ?? null
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, canonical(v)]))
}

export function imsEvidenceKey(order: ImsOrderEvidenceRow, creditNoteNumber: string | null): string {
  return JSON.stringify([
    orderEvidenceKey(order, creditNoteNumber),
    order.language,
    canonical(order.billingAddress),
    canonical(order.shippingAddress),
    order.customerVatNumber,
    String(order.taxForeign),
  ])
}

export function imsEvidenceFingerprint(order: ImsOrderEvidenceRow, creditNoteNumber: string | null): string {
  return createHash('sha256').update(imsEvidenceKey(order, creditNoteNumber)).digest('hex')
}
