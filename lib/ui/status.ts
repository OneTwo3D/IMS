import {
  AlertTriangle, ArchiveX, Ban, CheckCircle2, CircleDashed, Clock, FileEdit, Hourglass, Info, Loader2,
  PackageCheck, PauseCircle, PackageOpen, RotateCcw, Send, ShieldAlert, Truck, XCircle, FileText, Factory, ClipboardList, Undo2,
  Puzzle, type LucideIcon,
} from 'lucide-react'
import type {
  AccountingSyncStatus, EmailOutboxStatus, ProductLifecycleStatus, ProductionOrderStatus, PurchaseOrderStatus,
  ReturnCaseStage, ReturnExpectationStatus, SalesOrderStatus, ShipmentStatus, ShoppingSyncStatus, StockCountStatus, StockTransferStatus,
  SupplierCreditNoteStatus, WmsAsnStatus, WmsMutationOutcome, WmsOrderPushState, WmsReturnsInboxStatus, WmsSyncJobStatus,
  XeroPaymentMatchStatus,
} from '@/app/generated/prisma/enums'
import type { NegativeStockReportRow } from '@/lib/domain/inventory/stock-position-reports'
import type { IntegrationOutboxStatus } from '@/lib/domain/integrations/outbox'
import { STAGE_LABELS } from '@/lib/domain/returns/next-step'
import { INVOICING_STATE_LABELS, type InvoicingState } from '@/lib/domain/sales/invoicing-state-labels'
import type { FulfilmentTone } from '@/lib/domain/sales/fulfilment-summary'

/**
 * THE one status -> (colour, icon, label) map (docs/ui-guidelines.md).
 *
 * A colour always means the same thing on every screen:
 *   danger  = needs action / error          (red)
 *   warning = attention, not yet an error   (amber)
 *   success = done / OK                     (green)
 *   info    = in progress / informational   (blue)
 *   neutral = no state to act on: draft, closed, cancelled, archived
 *   cat-1..cat-8 = categories (never a state), used for tags, chart series, product types
 * Colour is never the only cue: every entry carries an icon and a plain-language label.
 *
 * Add a new status HERE, not as a private colour map in a screen (tests/ui/private-status-map.test.ts fails on one).
 * A map keyed by a Prisma enum is `satisfies Record<ThatEnum, ...>`, so a new enum value fails the type check until it has a word.
 * This file is imported by client components: only type imports and import-free modules.
 */
export type Tone = 'danger' | 'warning' | 'success' | 'info' | 'neutral'
export type CategoryTone = 'cat-1' | 'cat-2' | 'cat-3' | 'cat-4' | 'cat-5' | 'cat-6' | 'cat-7' | 'cat-8'
export type AnyTone = Tone | CategoryTone

export type StatusSpec = { tone: AnyTone; icon: LucideIcon; label: string }

/** Static class strings (Tailwind only emits classes it can see in source). Soft = tinted badge, solid = filled. */
export const TONE_CLASSES: Record<AnyTone, { soft: string; solid: string; dot: string; ink: string }> = {
  danger: { soft: 'bg-danger-soft text-danger-ink', solid: 'bg-danger-solid text-danger-solid-fg', dot: 'bg-danger-solid', ink: 'text-danger-ink' },
  warning: { soft: 'bg-warning-soft text-warning-ink', solid: 'bg-warning-solid text-warning-solid-fg', dot: 'bg-warning-solid', ink: 'text-warning-ink' },
  success: { soft: 'bg-success-soft text-success-ink', solid: 'bg-success-solid text-success-solid-fg', dot: 'bg-success-solid', ink: 'text-success-ink' },
  info: { soft: 'bg-info-soft text-info-ink', solid: 'bg-info-solid text-info-solid-fg', dot: 'bg-info-solid', ink: 'text-info-ink' },
  neutral: { soft: 'bg-neutral-soft text-neutral-ink', solid: 'bg-neutral-solid text-neutral-solid-fg', dot: 'bg-neutral-solid', ink: 'text-neutral-ink' },
  'cat-1': { soft: 'bg-cat-1-soft text-cat-1-ink', solid: 'bg-cat-1 text-white', dot: 'bg-cat-1', ink: 'text-cat-1-ink' },
  'cat-2': { soft: 'bg-cat-2-soft text-cat-2-ink', solid: 'bg-cat-2 text-white', dot: 'bg-cat-2', ink: 'text-cat-2-ink' },
  'cat-3': { soft: 'bg-cat-3-soft text-cat-3-ink', solid: 'bg-cat-3 text-white', dot: 'bg-cat-3', ink: 'text-cat-3-ink' },
  'cat-4': { soft: 'bg-cat-4-soft text-cat-4-ink', solid: 'bg-cat-4 text-white', dot: 'bg-cat-4', ink: 'text-cat-4-ink' },
  'cat-5': { soft: 'bg-cat-5-soft text-cat-5-ink', solid: 'bg-cat-5 text-white', dot: 'bg-cat-5', ink: 'text-cat-5-ink' },
  'cat-6': { soft: 'bg-cat-6-soft text-cat-6-ink', solid: 'bg-cat-6 text-white', dot: 'bg-cat-6', ink: 'text-cat-6-ink' },
  'cat-7': { soft: 'bg-cat-7-soft text-cat-7-ink', solid: 'bg-cat-7 text-white', dot: 'bg-cat-7', ink: 'text-cat-7-ink' },
  'cat-8': { soft: 'bg-cat-8-soft text-cat-8-ink', solid: 'bg-cat-8 text-white', dot: 'bg-cat-8', ink: 'text-cat-8-ink' },
}

/** Generic tone -> icon + default word, for pills that have no domain status (status bar, alerts). */
export const TONE_META: Record<Tone, { icon: LucideIcon; label: string }> = {
  danger: { icon: XCircle, label: 'Needs action' },
  warning: { icon: AlertTriangle, label: 'Warning' },
  success: { icon: CheckCircle2, label: 'OK' },
  info: { icon: Info, label: 'In progress' },
  neutral: { icon: CircleDashed, label: 'No action' },
}

const s = (tone: AnyTone, icon: LucideIcon, label: string): StatusSpec => ({ tone, icon, label })

const SALES_ORDER = {
  DRAFT: s('neutral', FileEdit, 'Draft'),
  PENDING_PAYMENT: s('warning', Clock, 'Pending Payment'),
  ON_HOLD: s('warning', PauseCircle, 'On Hold'),
  PROCESSING: s('info', Loader2, 'Processing'),
  ALLOCATED: s('info', PackageOpen, 'Allocated'),
  PICKING: s('info', ClipboardList, 'Picking'),
  PACKING: s('info', PackageOpen, 'Packing'),
  SHIPPED: s('info', Truck, 'Shipped'),
  COMPLETED: s('success', CheckCircle2, 'Completed'),
  DELIVERED: s('success', PackageCheck, 'Delivered'),
  CANCELLED: s('neutral', Ban, 'Cancelled'),
} satisfies Record<SalesOrderStatus, StatusSpec>

const PURCHASE_ORDER = {
  DRAFT: s('neutral', FileEdit, 'Draft'),
  RFQ_SENT: s('warning', Send, 'RFQ Sent'),
  QUOTE_RECEIVED: s('info', FileText, 'Quote Received'),
  PO_SENT: s('info', Send, 'PO Sent'),
  SHIPPED: s('info', Truck, 'Shipped'),
  PARTIALLY_RECEIVED: s('warning', PackageOpen, 'Partially received'),
  RECEIVED: s('success', PackageCheck, 'Received'),
  CLOSED: s('success', CheckCircle2, 'Closed'),
  INVOICED: s('success', FileText, 'Invoiced'),
  PARTIALLY_RETURNED: s('warning', RotateCcw, 'Partially returned'),
  RETURNED: s('neutral', RotateCcw, 'Returned'),
  CANCELLED: s('neutral', Ban, 'Cancelled'),
} satisfies Record<PurchaseOrderStatus, StatusSpec>

const TRANSFER = {
  DRAFT: s('neutral', FileEdit, 'Draft'),
  IN_TRANSIT: s('info', Truck, 'In Transit'),
  RECEIVED: s('success', PackageCheck, 'Received'),
  CANCELLED: s('neutral', Ban, 'Cancelled'),
} satisfies Record<StockTransferStatus, StatusSpec>

const STOCK_COUNT = {
  DRAFT: s('neutral', FileEdit, 'Not started'),
  IN_PROGRESS: s('info', Loader2, 'Counting in progress'),
  COMPLETED: s('success', CheckCircle2, 'Posted'),
  CANCELLED: s('neutral', Ban, 'Cancelled'),
} satisfies Record<StockCountStatus, StatusSpec>

const MANUFACTURING = {
  DRAFT: s('neutral', FileEdit, 'Draft'),
  IN_PROGRESS: s('info', Factory, 'In Progress'),
  COMPLETED: s('success', CheckCircle2, 'Completed'),
  CANCELLED: s('neutral', Ban, 'Cancelled'),
} satisfies Record<ProductionOrderStatus, StatusSpec>

const SHIPMENT = {
  PENDING: s('warning', Hourglass, 'Pending'),
  PICKING: s('info', ClipboardList, 'Picking'),
  PACKED: s('info', PackageOpen, 'Packed'),
  SHIPPED: s('success', Truck, 'Shipped'),
} satisfies Record<ShipmentStatus, StatusSpec>

const PRODUCT_LIFECYCLE = {
  DRAFT: s('neutral', FileEdit, 'Draft'),
  ACTIVE: s('success', CheckCircle2, 'Active'),
  EOL: s('warning', ShieldAlert, 'End of life'),
  ARCHIVED: s('neutral', ArchiveX, 'Archived'),
  COMPONENT: s('info', Puzzle, 'Component'),
} satisfies Record<ProductLifecycleStatus, StatusSpec>

/** Purchase order statuses in the supplier's words (the supplier portal). Colour and icon are the purchase order's. */
const po = (status: PurchaseOrderStatus, label: string): StatusSpec => ({ ...PURCHASE_ORDER[status], label })
const SUPPLIER_PURCHASE_ORDER = {
  DRAFT: po('DRAFT', 'Draft'),
  RFQ_SENT: po('RFQ_SENT', 'Awaiting your quote'),
  QUOTE_RECEIVED: po('QUOTE_RECEIVED', 'Quote submitted'),
  PO_SENT: po('PO_SENT', 'Ordered'),
  SHIPPED: po('SHIPPED', 'Shipped'),
  PARTIALLY_RECEIVED: po('PARTIALLY_RECEIVED', 'Partly delivered'),
  RECEIVED: po('RECEIVED', 'Delivered'),
  INVOICED: po('INVOICED', 'Delivered'),
  CLOSED: po('CLOSED', 'Closed'),
  PARTIALLY_RETURNED: po('PARTIALLY_RETURNED', 'Partly returned'),
  RETURNED: po('RETURNED', 'Returned'),
  CANCELLED: po('CANCELLED', 'Cancelled'),
} satisfies Record<PurchaseOrderStatus, StatusSpec>

/** Refund state of a sales order (orthogonal to its status; NONE shows nothing). */
const REFUND = {
  FULL: s('warning', Undo2, 'Fully refunded'),
  PARTIAL: s('warning', Undo2, 'Partially refunded'),
} satisfies Record<'FULL' | 'PARTIAL', StatusSpec>

/** Payment state of a sales order as the order list and reports word it (derived, not a stored enum). */
const ORDER_PAYMENT = {
  PAID: s('success', CheckCircle2, 'Paid'),
  PART_PAID: s('warning', Hourglass, 'Part paid'),
  UNPAID: s('warning', Clock, 'Unpaid'),
  INVOICED: s('info', FileText, 'Invoiced'),
  PENDING: s('neutral', Clock, 'Pending'),
} satisfies Record<string, StatusSpec>

const SALES_INVOICING = {
  NOT_INVOICED: s('neutral', FileText, INVOICING_STATE_LABELS.NOT_INVOICED),
  PARTIALLY_INVOICED: s('warning', FileText, INVOICING_STATE_LABELS.PARTIALLY_INVOICED),
  FULLY_INVOICED: s('success', FileText, INVOICING_STATE_LABELS.FULLY_INVOICED),
} satisfies Record<InvoicingState, StatusSpec>

/** Derived from a sales order's shipments; the screen passes its own wording ("Partially shipped 1/2"). */
const FULFILMENT = {
  ready: s('warning', Hourglass, 'Ready to ship'),
  picking: s('info', ClipboardList, 'Picking'),
  packed: s('info', PackageOpen, 'Packed'),
  partial: s('warning', Truck, 'Partially shipped'),
  dispatched: s('success', Truck, 'Dispatched'),
} satisfies Record<FulfilmentTone, StatusSpec>

/** Supplier invoice state of a purchase order (derived). */
const PURCHASE_INVOICE = {
  INVOICED: s('success', FileText, 'Invoiced'),
  AWAITING: s('warning', Clock, 'Awaiting Invoice'),
  PARTIAL: s('warning', PackageOpen, 'Partial'),
} satisfies Record<string, StatusSpec>

const SUPPLIER_CREDIT_NOTE = {
  DRAFT: s('neutral', FileEdit, 'Draft'),
  POSTED: s('success', CheckCircle2, 'Posted'),
} satisfies Record<SupplierCreditNoteStatus, StatusSpec>

/** An accounting sync log row. CANCELLED is a row that was retired. */
const ACCOUNTING_SYNC = {
  PENDING: s('neutral', Hourglass, 'Pending'),
  PROCESSING: s('info', Loader2, 'Processing'),
  SYNCED: s('success', CheckCircle2, 'Synced'),
  FAILED: s('danger', XCircle, 'Failed'),
  CANCELLED: s('neutral', ArchiveX, 'Retired'),
} satisfies Record<AccountingSyncStatus, StatusSpec>

const SHOPPING_SYNC = {
  PENDING: s('neutral', Hourglass, 'Pending'),
  SYNCED: s('success', CheckCircle2, 'Synced'),
  FAILED: s('danger', XCircle, 'Failed'),
  QUARANTINED: s('warning', ShieldAlert, 'Quarantined'),
} satisfies Record<ShoppingSyncStatus, StatusSpec>

/** Warehouse dispatch push of a sales order. SHADOWED and PRE_CUTOVER are presentation states, not stored ones. */
const WMS_PUSH = {
  PENDING_CREATE: s('info', Hourglass, 'Queued'),
  PENDING_VERIFY: s('info', Loader2, 'Verifying'),
  SYNCED: s('success', CheckCircle2, 'Pushed'),
  PENDING_CANCEL: s('info', Hourglass, 'Cancelling'),
  CANCELLED: s('neutral', Ban, 'Cancelled'),
  DEAD_LETTER: s('danger', XCircle, 'Push failed'),
  HELD: s('warning', PauseCircle, 'Held'),
  MERGED: s('neutral', PackageOpen, 'Merged'),
  AMBIGUOUS_CREATE: s('danger', ShieldAlert, 'Outcome unknown'),
  VALIDATION_FAILED: s('warning', AlertTriangle, 'Payload invalid'),
  SHADOWED: s('neutral', CircleDashed, 'Not sent (held)'),
  PRE_CUTOVER: s('neutral', CircleDashed, 'Pre-cutover (bridge)'),
} satisfies Record<WmsOrderPushState | 'SHADOWED' | 'PRE_CUTOVER', StatusSpec>

/** The warehouse system's own order status codes (connector text, not an enum); the screen shows the connector's wording. */
const WMS_ORDER = {
  DESPATCHED: s('success', Truck, 'Despatched'),
  INVOICED: s('success', FileText, 'Invoiced'),
  ONBACKORDER: s('warning', Hourglass, 'On back order'),
  CANCELLED: s('neutral', Ban, 'Cancelled'),
  INVOICEFAILED: s('danger', XCircle, 'Invoice failed'),
} satisfies Record<string, StatusSpec>

const WMS_ASN = {
  CREATE_PENDING: s('neutral', Hourglass, 'Create Pending'),
  CREATE_IN_FLIGHT: s('info', Loader2, 'Create In Flight'),
  OPEN: s('info', ClipboardList, 'Open'),
  PARTIALLY_BOOKED_IN: s('warning', PackageOpen, 'Partially Booked In'),
  BOOKED_IN: s('success', PackageCheck, 'Booked In'),
} satisfies Record<WmsAsnStatus, StatusSpec>

const RETURN_EXPECTATION = {
  IN_TRANSIT: s('info', Truck, 'In transit'),
  PARTIALLY_RECEIVED: s('warning', PackageOpen, 'Partially received'),
  RECEIVED: s('success', PackageCheck, 'Received'),
  WRITTEN_OFF: s('neutral', ArchiveX, 'Written off'),
  PARTIALLY_WRITTEN_OFF: s('warning', ArchiveX, 'Partially written off'),
} satisfies Record<ReturnExpectationStatus, StatusSpec>

const WAREHOUSE_RETURN = {
  NEW: s('warning', Info, 'New'),
  UNDER_REVIEW: s('info', ClipboardList, 'Under review'),
  RESTOCKED: s('success', PackageCheck, 'Restocked'),
  QUARANTINED: s('warning', ShieldAlert, 'Quarantined'),
  REFUNDED_ONLY: s('success', Undo2, 'Refunded only'),
  REPLACED: s('success', RotateCcw, 'Replaced'),
  INSPECT: s('warning', AlertTriangle, 'Inspect'),
  DISMISSED: s('neutral', Ban, 'Dismissed'),
} satisfies Record<WmsReturnsInboxStatus, StatusSpec>

const EMAIL = {
  PENDING: s('neutral', Hourglass, 'Pending'),
  PROCESSING: s('info', Loader2, 'Processing'),
  SENT: s('success', Send, 'Sent'),
  FAILED: s('danger', XCircle, 'Failed'),
  PARKED_SEND_CAP: s('warning', PauseCircle, 'Parked (send limit)'),
} satisfies Record<EmailOutboxStatus, StatusSpec>

const PAYMENT_MATCH = {
  WOULD_POST: s('info', Send, 'Would post'),
  UNMATCHED: s('warning', AlertTriangle, 'Not matched'),
  BLOCKED: s('warning', PauseCircle, 'Held back'),
  CLAIMED: s('info', Loader2, 'Being registered'),
  REGISTERED: s('success', CheckCircle2, 'Registered'),
  FAILED: s('danger', XCircle, 'Failed, will retry'),
} satisfies Record<XeroPaymentMatchStatus, StatusSpec>

/** A warehouse sync run (stock, returns, products). */
const WMS_SYNC_JOB = {
  PENDING: s('neutral', Hourglass, 'Pending'),
  RUNNING: s('info', Loader2, 'Running'),
  SUCCEEDED: s('success', CheckCircle2, 'Succeeded'),
  PARTIAL: s('warning', AlertTriangle, 'Partial'),
  FAILED: s('danger', XCircle, 'Failed'),
} satisfies Record<WmsSyncJobStatus, StatusSpec>

/** Outcome of one change sent to, or received from, the warehouse system. */
const WMS_MUTATION = {
  SUCCEEDED: s('success', CheckCircle2, 'Succeeded'),
  FAILED: s('danger', XCircle, 'Failed'),
} satisfies Record<WmsMutationOutcome, StatusSpec>

/** An integration outbox row. SHADOWED is a retired job that was never sent and needs nobody. */
const OUTBOX = {
  PENDING: s('neutral', Hourglass, 'Pending'),
  PROCESSING: s('info', Loader2, 'Processing'),
  SUCCEEDED: s('success', CheckCircle2, 'Succeeded'),
  RETRYABLE_FAILED: s('warning', RotateCcw, 'Failed, will retry'),
  PERMANENT_FAILED: s('danger', XCircle, 'Permanent'),
  SHADOWED: s('neutral', CircleDashed, 'Not sent (held)'),
} satisfies Record<IntegrationOutboxStatus, StatusSpec>

/** A credit note as the accounting system reports it (connector text, not an enum). */
const LEDGER_CREDIT_NOTE = {
  DRAFT: s('neutral', FileEdit, 'Draft'),
  SUBMITTED: s('warning', Send, 'Submitted'),
  AUTHORISED: s('info', CheckCircle2, 'Authorised'),
  PAID: s('success', CheckCircle2, 'Paid'),
  VOIDED: s('neutral', Ban, 'Voided'),
  DELETED: s('neutral', ArchiveX, 'Deleted'),
  UNKNOWN: s('neutral', CircleDashed, 'Unknown'),
} satisfies Record<string, StatusSpec>

/** A row of the negative stock report (derived). */
const NEGATIVE_STOCK = {
  currently_negative: s('danger', XCircle, 'Currently negative'),
  historical_negative: s('warning', AlertTriangle, 'Historical negative'),
} satisfies Record<NegativeStockReportRow['status'], StatusSpec>

/** Where a return case stands. The words are the return state texts; a closed case adds its outcome (stageLabel). */
const RETURN_STAGE = {
  TO_DECIDE: s('warning', Info, STAGE_LABELS.TO_DECIDE),
  STOPPING: s('warning', PauseCircle, STAGE_LABELS.STOPPING),
  WAITING_GOODS: s('info', Truck, STAGE_LABELS.WAITING_GOODS),
  REFUND_DUE: s('warning', Undo2, STAGE_LABELS.REFUND_DUE),
  CLOSED: s('neutral', CheckCircle2, STAGE_LABELS.CLOSED),
} satisfies Record<ReturnCaseStage, StatusSpec>

/** The stored result of the last "Test Connection" of an integration ('never' shows nothing). */
const CONNECTION_TEST = {
  success: s('success', CheckCircle2, 'Passed'),
  failed: s('danger', XCircle, 'Failed'),
} satisfies Record<'success' | 'failed', StatusSpec>

/** Severity of an activity log entry. */
const ACTIVITY_LEVEL = {
  INFO: s('info', Info, 'Info'),
  WARNING: s('warning', AlertTriangle, 'Warning'),
  ERROR: s('danger', XCircle, 'Error'),
} satisfies Record<'INFO' | 'WARNING' | 'ERROR', StatusSpec>

export const STATUS_MAP = {
  salesOrder: SALES_ORDER,
  purchaseOrder: PURCHASE_ORDER,
  transfer: TRANSFER,
  stockCount: STOCK_COUNT,
  manufacturing: MANUFACTURING,
  shipment: SHIPMENT,
  productLifecycle: PRODUCT_LIFECYCLE,
  supplierPurchaseOrder: SUPPLIER_PURCHASE_ORDER,
  refund: REFUND,
  orderPayment: ORDER_PAYMENT,
  salesInvoicing: SALES_INVOICING,
  fulfilment: FULFILMENT,
  purchaseInvoice: PURCHASE_INVOICE,
  supplierCreditNote: SUPPLIER_CREDIT_NOTE,
  accountingSync: ACCOUNTING_SYNC,
  shoppingSync: SHOPPING_SYNC,
  wmsPush: WMS_PUSH,
  wmsOrder: WMS_ORDER,
  wmsAsn: WMS_ASN,
  returnExpectation: RETURN_EXPECTATION,
  warehouseReturn: WAREHOUSE_RETURN,
  email: EMAIL,
  paymentMatch: PAYMENT_MATCH,
  wmsSyncJob: WMS_SYNC_JOB,
  wmsMutation: WMS_MUTATION,
  outbox: OUTBOX,
  ledgerCreditNote: LEDGER_CREDIT_NOTE,
  negativeStock: NEGATIVE_STOCK,
  returnStage: RETURN_STAGE,
  connectionTest: CONNECTION_TEST,
  activityLevel: ACTIVITY_LEVEL,
} as const satisfies Record<string, Record<string, StatusSpec>>

export type StatusDomain = keyof typeof STATUS_MAP

/** Fallback for a status the map has not met yet: neutral, with the raw code made readable. It never throws. */
export function statusSpec(domain: StatusDomain, status: string): StatusSpec {
  const known = (STATUS_MAP[domain] as Record<string, StatusSpec>)[status]
  if (known) return known
  const label = status.toLowerCase().replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
  return { tone: 'neutral', icon: CircleDashed, label }
}
