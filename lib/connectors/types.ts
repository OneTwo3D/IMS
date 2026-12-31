/**
 * Shared interfaces for platform connectors.
 *
 * Shopping connectors: WooCommerce
 * Accounting connectors: Xero
 */

import type { SalesNoTaxLineKind } from '@/lib/domain/accounting/sales-document-tax-types'
import type { PurchaseNoTaxLineKind } from '@/lib/domain/accounting/purchase-document-tax-types'

// ---------------------------------------------------------------------------
// Shopping Connector
// ---------------------------------------------------------------------------

export type ConnectorCredentials = {
  url: string
  key: string
  secret: string
  [k: string]: string
}

export type SyncDirection = 'TO_PLATFORM' | 'FROM_PLATFORM'
export type SyncStatus = 'PENDING' | 'SYNCED' | 'FAILED'

export type ExternalOrder = {
  externalId: number | string
  orderNumber: string
  status: string
  currency: string
  total: number
  dateCreated: string
  customerName: string
  customerEmail?: string
  billingAddress?: unknown
  shippingAddress?: unknown
  lineItems: ExternalOrderLine[]
  shippingTotal?: number
  shippingService?: string
  notes?: string
}

export type ExternalOrderLine = {
  externalLineId: number | string
  sku: string
  name: string
  quantity: number
  unitPrice: number
  total: number
}

export type ExternalProduct = {
  externalId: number | string
  sku: string
  name: string
  description?: string
  price?: number
  salePrice?: number
  imageUrl?: string
  permalink?: string
  status: string
}

export type StockUpdate = {
  sku: string
  productId: string
  quantity: number
}

export type DeliveryStatus = {
  externalOrderId: number | string
  status: string // 'delivered' | 'in_transit' | 'out_for_delivery' | etc.
  trackingNumber?: string
  carrier?: string
  lastEvent?: string
  lastEventTime?: string
}

/**
 * One row of FX rate data pushed to a shopping platform.
 *
 * Direction matches IMS internal storage: `rate` is "1 unit of base currency
 * = `rate` units of toCurrency" (the frankfurter/ECB output convention).
 * Adapters may invert per-platform if the destination plugin expects the
 * opposite direction.
 */
export type FxRatePush = {
  fromCurrency: string
  toCurrency: string
  rate: number
  fetchedAt: string // ISO timestamp
}

export type FxRatePushResult = {
  /** False if the connector / target plugin does not support multi-currency. */
  supported: boolean
  pushed: number
  errors: string[]
  /** The store refused the push for good (helper plugin 1.3.0 retired the receiver): terminal, not a failure, never retried. */
  retired?: true
}

export interface ShoppingConnector {
  /** Unique connector identifier */
  readonly id: string
  /** Display name */
  readonly name: string

  // --- Configuration ---
  getCredentials(): Promise<ConnectorCredentials | null>
  isConfigured(): Promise<boolean>

  // --- Orders ---
  fetchOrders(params: { status?: string; after?: string; page?: number; perPage?: number }): Promise<{ orders: ExternalOrder[]; totalPages: number }>
  fetchOrder(externalId: number | string): Promise<ExternalOrder | null>

  // --- Products ---
  fetchProduct(sku: string): Promise<ExternalProduct | null>
  fetchProductUrl(sku: string): Promise<string | null>
  syncStockLevels(updates: StockUpdate[]): Promise<{ synced: number; errors: string[] }>

  // --- Delivery ---
  getDeliveryStatus(externalOrderId: number | string): Promise<DeliveryStatus | null>

  // --- FX rates (optional capability) ---
  /**
   * Push the current set of FX rates to the storefront so cart conversions,
   * displayed prices and order currency stamps all use the IMS rate. Optional
   * — connectors that don't support multi-currency may return
   * `{ supported: false }` and the cron fan-out will skip them silently.
   */
  pushFxRates?(rates: FxRatePush[]): Promise<FxRatePushResult>
}

// ---------------------------------------------------------------------------
// Accounting Connector (Xero)
// ---------------------------------------------------------------------------

export type JournalEntry = {
  date: string
  reference: string
  narration: string
  lines: JournalLine[]
}

export type JournalLine = {
  accountCode: string
  description: string
  debit?: number
  credit?: number
  taxType?: string
}

export type SyncResult = {
  success: boolean
  externalId?: string
  error?: string
}

export type InvoiceLine = {
  itemCode?: string
  /**
   * Product name, used when the item needs to be created in the accounting
   * system (e.g. first time the SKU is sold through Xero). Falls back to
   * `description` if omitted.
   */
  itemName?: string
  description: string
  quantity: number
  unitAmount: number
  accountCode: string
  taxType?: string
  /**
   * Supplier bills only (per-event purchase FX PPV split, lib/domain/purchasing/purchase-bill-fx.ts): the line's exact 2dp amount and tax, sent as
   * Xero's LineAmount and TaxAmount so that the stock line plus its price-variance line total exactly what the supplier's single line did. Absent =
   * the ledger computes them, as for every other line.
   */
  lineAmount?: number
  taxAmount?: number
  /**
   * Why this SALES line may carry no tax (taxType NONE). A sales invoice or credit-note line with no `taxType` is refused, and an
   * explicit NONE is refused unless this names an allowed kind: lib/domain/accounting/sales-document-tax-types.ts. Never sent to
   * the accounting system. A supplier bill or supplier credit-note line follows the same rule with its own kinds (lib/domain/accounting/purchase-document-tax-types.ts).
   */
  noTaxKind?: SalesNoTaxLineKind | PurchaseNoTaxLineKind
  /**
   * Sales CREDIT NOTES in the coupon-discount shape only (lib/domain/accounting/coupon-discount-shape.ts): the coupon discount this line hands back, in whole pennies. The line's `unitAmount`
   * stays what the netted credit note would post; the connector sends the goods line at its full price (`unitAmount x quantity` plus this) and this amount as its own line on the discount
   * account at the same tax type, the document's total and tax unchanged. Absent = the netted line, as ever.
   */
  couponDiscountShare?: number
  /**
   * Per-line discount amount (in the invoice currency, same tax convention
   * as `unitAmount`). Generic across connectors — each connector decides how
   * to represent it in its target system:
   *   - Xero sales invoices (ACCREC) → sent as `DiscountAmount`, unconverted. It used to be turned
   *     into a `DiscountRate` percentage, which Xero stores to 2dp — so a small absolute discount
   *     rounded to 0.00 and vanished (o3d-y14).
   *   - Xero bills (ACCPAY) → applied by reducing `UnitAmount` (ACCPAY takes no line discount)
   */
  discountAmount?: number
  /**
   * Sales invoices in the coupon-discount shape only: the part of `discountAmount` that came from a storefront coupon. Only that part is moved to the discount account; the rest of the line
   * discount (one an operator added by hand) stays netted on the line. Absent = the whole `discountAmount` is the coupon's.
   */
  couponDiscountAmount?: number
}

/**
 * Generic FX rate stamped on accounting documents so the accounting platform
 * does not substitute its own daily rate.
 *
 * Convention used here, across all accounting connectors:
 *   `currencyRateToBase` = how many units of the **document currency** equal
 *   1 unit of the **base currency**. e.g. base GBP, doc EUR, 1 GBP = 1.18 EUR
 *   ⇒ `currencyRateToBase = 1.18`. This matches IMS's stored `fxRateToBase`.
 *
 * Each adapter inverts/translates as needed:
 *   - Xero `CurrencyRate` is ALSO `1 base = X doc-ccy` → `currencyRateToBase` as is (6 dp), never inverted.
 */
export type InvoiceData = {
  invoiceNumber: string
  contactName: string
  contactEmail?: string
  date: string
  dueDate?: string
  currency: string
  /**
   * FX rate stamped on the document. See top-level convention comment.
   * Optional ONLY for a base-currency document. A foreign-currency document without a usable rate is
   * refused at the enqueue and again by the connector (o3d-q0x56.3): omitting it would make the
   * accounting platform fall back to its own daily rate, which is what we are trying to avoid.
   */
  currencyRateToBase?: number
  lines: InvoiceLine[]
  shippingAmount?: number
  shippingDescription?: string
  shippingAccountCode?: string
  /**
   * Tax type for the shipping line. REQUIRED when there is shipping: there is no
   * "no tax" default, and an omitted type refuses the document. Pass the accounting
   * tax type that taxes shipping at the rate the shop charged on it.
   */
  shippingTaxType?: string
  discountAmount?: number
  discountAccountCode?: string
  /**
   * Tax type for the order-level discount line. Should match the order's tax
   * rate so the discount reduces the taxable base correctly. REQUIRED when there
   * is a discount: there is no "no tax" default.
   */
  discountTaxType?: string
  /**
   * The order-level discount split by tax code, when its tax was apportioned across the lines' rates: the connector posts one negative discount line per part (same account) instead of one at
   * `discountTaxType`. The amounts add up to `discountAmount`. Absent = the single line, exactly as before.
   */
  discountParts?: Array<{ amount: number; taxType?: string; noTaxKind?: string }>
  /**
   * When true, unit amounts on all lines (products, shipping, discount) are
   * treated as tax-inclusive by the accounting system. Defaults to exclusive.
   * Each connector maps this to its own native flag.
   */
  lineAmountsIncludeTax?: boolean
  /**
   * The IMS order total this document must come to. Set only when the setting `xero_round_to_order_total_enabled` is on: the connector then posts a Rounding line
   * so the document's total equals it (bounded by the reconciliation tolerance). Not part of the document's posting key. Absent = no such line.
   */
  orderTotal?: number
  /**
   * The document MUST total `orderTotal` (a WooCommerce order accepted on the rounding allowance): when the connector cannot establish or post the difference, it refuses the
   * document instead of posting it at its own figure.
   */
  orderTotalRequired?: boolean
  reference?: string
  /**
   * The SHAPE this sales invoice was built in (lib/domain/accounting/coupon-discount-shape.ts). When true, a line's per-line discount is NOT netted into the line: the line is sent at
   * its gross and the discount is a separate negative line on `discountAccountCode` at the line's own tax type, the document's tax unchanged. Recorded on the invoice when it is built,
   * so it never follows the switch as it stands later. Absent = the netted shape, as ever.
   */
  couponDiscountToAccount?: boolean
}

export type BillData = {
  invoiceNumber?: string
  contactName: string
  date: string
  dueDate?: string
  currency: string
  /** See `InvoiceData.currencyRateToBase`. */
  currencyRateToBase?: number
  lines: InvoiceLine[]
  reference?: string
}

export type CreditNoteData = {
  creditNoteNumber: string
  contactName: string
  contactEmail?: string
  date: string
  currency: string
  /** See `InvoiceData.currencyRateToBase`. */
  currencyRateToBase?: number
  lines: InvoiceLine[]
  /**
   * When true, unit amounts are tax-inclusive in the accounting system.
   * Refund lines in IMS are currently stored net, so callers usually pass
   * false/omit this. The flag exists to avoid hard-coding one mode.
   */
  lineAmountsIncludeTax?: boolean
  /**
   * The order total the invoice this credit note FULLY reverses was posted with (the invoice's own order total, not the setting's value now). Set only on a full-refund or chargeback credit note
   * whose invoice carried one: the connector then posts the same Rounding line, so the credit note totals what the invoice does and its allocation does not fail. Absent = none.
   */
  orderTotal?: number
  /** `orderTotal` is a figure IMS added (what is left of the invoice for a closing credit note, or the figure a shop refund was typed as), and `previous` what it replaced. If the Rounding line cannot be planned for it, the document posts with `previous`. */
  closingTarget?: { previous: number | null }
  reference?: string
  /** The SHAPE this credit note was built in, as `InvoiceData.couponDiscountToAccount`: lines carrying a `couponDiscountShare` return it on `discountAccountCode`. Absent = the netted credit note, as ever. */
  couponDiscountToAccount?: boolean
  /** The account the coupon discount returns to (the one the invoice posted it on). Required when `couponDiscountToAccount` is set and a line carries a share. */
  discountAccountCode?: string
}

export interface AccountingConnector {
  readonly id: string
  readonly name: string

  isConfigured(): Promise<boolean>
  isConnected(): Promise<boolean>
  postJournalEntry(entry: JournalEntry): Promise<SyncResult>
  postInvoice(data: InvoiceData): Promise<SyncResult>
  postBill(data: BillData): Promise<SyncResult>
  postCreditNote(data: CreditNoteData): Promise<SyncResult>
  findOrCreateContact(name: string, email?: string, isSupplier?: boolean): Promise<SyncResult>
  findOrCreateItem(code: string, name: string): Promise<SyncResult>
  syncAccounts(): Promise<{ synced: number; errors: string[] }>
}
