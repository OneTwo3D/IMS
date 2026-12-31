import {
  AlertTriangle, ArchiveX, Ban, CheckCircle2, CircleDashed, Clock, FileEdit, Hourglass, Info, Loader2,
  PackageCheck, PauseCircle, PackageOpen, RotateCcw, Send, ShieldAlert, Truck, XCircle, FileText, Factory, ClipboardList, Undo2,
  Puzzle, type LucideIcon,
} from 'lucide-react'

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
 * Add a new status HERE, not as a private colour map in a screen.
 */
export type Tone = 'danger' | 'warning' | 'success' | 'info' | 'neutral'
export type CategoryTone = 'cat-1' | 'cat-2' | 'cat-3' | 'cat-4' | 'cat-5' | 'cat-6' | 'cat-7' | 'cat-8'
export type AnyTone = Tone | CategoryTone

export type StatusSpec = { tone: AnyTone; icon: LucideIcon; label: string }

/** Static class strings (Tailwind only emits classes it can see in source). Soft = tinted badge, solid = filled. */
export const TONE_CLASSES: Record<AnyTone, { soft: string; solid: string; dot: string }> = {
  danger: { soft: 'bg-danger-soft text-danger-ink', solid: 'bg-danger-solid text-danger-solid-fg', dot: 'bg-danger-solid' },
  warning: { soft: 'bg-warning-soft text-warning-ink', solid: 'bg-warning-solid text-warning-solid-fg', dot: 'bg-warning-solid' },
  success: { soft: 'bg-success-soft text-success-ink', solid: 'bg-success-solid text-success-solid-fg', dot: 'bg-success-solid' },
  info: { soft: 'bg-info-soft text-info-ink', solid: 'bg-info-solid text-info-solid-fg', dot: 'bg-info-solid' },
  neutral: { soft: 'bg-neutral-soft text-neutral-ink', solid: 'bg-neutral-solid text-neutral-solid-fg', dot: 'bg-neutral-solid' },
  'cat-1': { soft: 'bg-cat-1-soft text-cat-1-ink', solid: 'bg-cat-1 text-white', dot: 'bg-cat-1' },
  'cat-2': { soft: 'bg-cat-2-soft text-cat-2-ink', solid: 'bg-cat-2 text-white', dot: 'bg-cat-2' },
  'cat-3': { soft: 'bg-cat-3-soft text-cat-3-ink', solid: 'bg-cat-3 text-white', dot: 'bg-cat-3' },
  'cat-4': { soft: 'bg-cat-4-soft text-cat-4-ink', solid: 'bg-cat-4 text-white', dot: 'bg-cat-4' },
  'cat-5': { soft: 'bg-cat-5-soft text-cat-5-ink', solid: 'bg-cat-5 text-white', dot: 'bg-cat-5' },
  'cat-6': { soft: 'bg-cat-6-soft text-cat-6-ink', solid: 'bg-cat-6 text-white', dot: 'bg-cat-6' },
  'cat-7': { soft: 'bg-cat-7-soft text-cat-7-ink', solid: 'bg-cat-7 text-white', dot: 'bg-cat-7' },
  'cat-8': { soft: 'bg-cat-8-soft text-cat-8-ink', solid: 'bg-cat-8 text-white', dot: 'bg-cat-8' },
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
  REFUNDED: s('warning', Undo2, 'Refunded'),
  PARTIALLY_REFUNDED: s('warning', Undo2, 'Partially refunded'),
} satisfies Record<string, StatusSpec>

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
} satisfies Record<string, StatusSpec>

const TRANSFER = {
  DRAFT: s('neutral', FileEdit, 'Draft'),
  IN_TRANSIT: s('info', Truck, 'In Transit'),
  RECEIVED: s('success', PackageCheck, 'Received'),
  CANCELLED: s('neutral', Ban, 'Cancelled'),
} satisfies Record<string, StatusSpec>

const STOCK_COUNT = {
  DRAFT: s('neutral', FileEdit, 'Draft'),
  IN_PROGRESS: s('info', Loader2, 'In Progress'),
  COMPLETED: s('success', CheckCircle2, 'Completed'),
  CANCELLED: s('neutral', Ban, 'Cancelled'),
} satisfies Record<string, StatusSpec>

const MANUFACTURING = {
  DRAFT: s('neutral', FileEdit, 'Draft'),
  IN_PROGRESS: s('info', Factory, 'In Progress'),
  COMPLETED: s('success', CheckCircle2, 'Completed'),
  CANCELLED: s('neutral', Ban, 'Cancelled'),
} satisfies Record<string, StatusSpec>

const SHIPMENT = {
  PENDING: s('warning', Hourglass, 'Pending'),
  PICKING: s('info', ClipboardList, 'Picking'),
  PACKED: s('info', PackageOpen, 'Packed'),
  SHIPPED: s('success', Truck, 'Shipped'),
} satisfies Record<string, StatusSpec>

const PRODUCT_LIFECYCLE = {
  DRAFT: s('neutral', FileEdit, 'Draft'),
  ACTIVE: s('success', CheckCircle2, 'Active'),
  EOL: s('warning', ShieldAlert, 'End of life'),
  ARCHIVED: s('neutral', ArchiveX, 'Archived'),
  COMPONENT: s('info', Puzzle, 'Component'),
} satisfies Record<string, StatusSpec>

export const STATUS_MAP = {
  salesOrder: SALES_ORDER,
  purchaseOrder: PURCHASE_ORDER,
  transfer: TRANSFER,
  stockCount: STOCK_COUNT,
  manufacturing: MANUFACTURING,
  shipment: SHIPMENT,
  productLifecycle: PRODUCT_LIFECYCLE,
} as const satisfies Record<string, Record<string, StatusSpec>>

export type StatusDomain = keyof typeof STATUS_MAP

/** Fallback for a status the map has not met yet: neutral, with the raw code made readable. It never throws. */
export function statusSpec(domain: StatusDomain, status: string): StatusSpec {
  const known = (STATUS_MAP[domain] as Record<string, StatusSpec>)[status]
  if (known) return known
  const label = status.toLowerCase().replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
  return { tone: 'neutral', icon: CircleDashed, label }
}
