/**
 * CLIENT-SAFE CONSTANTS for order attachments (no Node or server imports), shared by the upload validation (lib/security/order-attachment-validation.ts)
 * and the attachments card. The server is the authority: these only shape the file picker and the hint text.
 */

/** The existing upload limit (MAX_INVOICE_UPLOAD_BYTES in lib/security/upload-validation.ts, 20 MB); a test pins that they are equal. */
export const MAX_ORDER_ATTACHMENT_BYTES = 20 * 1024 * 1024

/** Browser-side `accept` list for the file picker (a convenience only: the server decides). */
export const ORDER_ATTACHMENT_ACCEPT = '.pdf,.png,.jpg,.jpeg,.gif,.webp,.csv,.xlsx,.docx,.eml,.msg'

export const ORDER_ATTACHMENT_ALLOWED_TEXT = 'PDF, images (PNG, JPEG, GIF, WebP), CSV, Excel (.xlsx), Word (.docx) and email (.eml, .msg)'

/**
 * DOCUMENT CATEGORY of a purchase-order attachment (mirrors the OrderAttachmentCategory enum in the schema; sales attachments are always OTHER and
 * their category is neither shown nor chosen). Receiving paperwork is the warehouse's: it carries no prices, so it is visible to and uploadable by a role
 * without `inventory.prices`. Everything else (supplier quote, pro-forma, OTHER, and any value this list does not know) is treated as PRICED and needs
 * `inventory.prices`: an unknown category fails safe to hidden.
 */
export const ORDER_ATTACHMENT_CATEGORIES = ['QUOTE', 'PROFORMA', 'PACKING_LIST', 'DELIVERY_NOTE', 'CERTIFICATE', 'OTHER'] as const
export type OrderAttachmentCategoryValue = (typeof ORDER_ATTACHMENT_CATEGORIES)[number]
export const RECEIVING_ORDER_ATTACHMENT_CATEGORIES: readonly OrderAttachmentCategoryValue[] = ['PACKING_LIST', 'DELIVERY_NOTE', 'CERTIFICATE']

export const ORDER_ATTACHMENT_CATEGORY_LABELS: Record<OrderAttachmentCategoryValue, string> = {
  QUOTE: 'Supplier quote',
  PROFORMA: 'Pro-forma invoice',
  PACKING_LIST: 'Packing list',
  DELIVERY_NOTE: 'Delivery note',
  CERTIFICATE: 'Certificate of conformity',
  OTHER: 'Other (priced)',
}

export function parseOrderAttachmentCategory(value: unknown): OrderAttachmentCategoryValue | null {
  return typeof value === 'string' && (ORDER_ATTACHMENT_CATEGORIES as readonly string[]).includes(value) ? (value as OrderAttachmentCategoryValue) : null
}

/** True for a category that carries no prices (receiving paperwork). Anything else, including undefined/unknown, is priced. */
export function isReceivingOrderAttachmentCategory(category: unknown): boolean {
  return typeof category === 'string' && RECEIVING_ORDER_ATTACHMENT_CATEGORIES.includes(category as OrderAttachmentCategoryValue)
}
