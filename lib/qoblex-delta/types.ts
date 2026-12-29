/**
 * Shapes of the Qoblex records the delta sync reads (GET only) and of the classification it produces. Only the fields the classification
 * needs are typed; everything else in a Qoblex response is ignored.
 */

import type { QxUnit } from '../first-load/qoblex-api/units'

export interface QxLocationRef { id?: number | null; name?: string | null }
export interface QxVariantRef { id?: number | null; sku?: string | null; name?: string | null }

export interface QxAdjustmentListRow {
  id: number
  number?: string | null
  created_at?: string | null
  reason?: string | null
  status?: string | null
  units?: number | null
  total?: number | null
  type?: string | null
  location?: QxLocationRef | null
}
export interface QxAdjustmentDetail extends QxAdjustmentListRow {
  comments?: string | null
  author_id?: number | null
  agents?: Array<{ id?: number | null; name?: string | null }> | null
}
export interface QxAdjustmentItem {
  id: number
  product_variant?: QxVariantRef | null
  quantity?: number | null
  quantity_variance?: number | null
  previous_quantity?: number | null
  cost?: number | null
  operation?: string | null
}

export interface QxTransferListRow {
  id: number
  number?: string | null
  status?: string | null
  source_location?: QxLocationRef | null
  destination_location?: QxLocationRef | null
  units?: number | null
  created_at?: string | null
  updated_at?: string | null
  received_at?: string | null
}
export interface QxTransferDetail extends QxTransferListRow {
  has_been_in_transit?: boolean | null
  comments?: string | null
  author_id?: number | null
  line_items?: Array<{ product_variant?: QxVariantRef | null; quantity?: number | null; destination_quantity?: number | null }> | null
}

export interface QxPoLine {
  id?: number | null
  product_variant?: QxVariantRef | null
  quantity?: number | null
  received_quantity?: number | null
  price?: number | null
  discount?: number | null
  /** The unit `quantity`, `received_quantity` and `price` are per: "Each" (or blank) for pieces, else a pack such as "20pcs". */
  quantity_unit?: string | null
}
export interface QxGoodsReceiptSummary { id: number; number?: string | null; status?: string | null; location_id?: number | null; received_at?: string | null }
export interface QxRelatedOrder { id?: number | null; number?: string | null; type?: string | null; status?: string | null; link_type?: string | null; direction?: string | null }
export interface QxCustomLine { id?: number | null; name?: string | null; quantity?: number | null; price?: number | null; discount?: number | null; type?: string | null }
export interface QxPurchaseOrder {
  id: number
  number?: string | null
  created_at?: string | null
  last_updated_at?: string | null
  status?: string | null
  receiving_status?: string | null
  type?: string | null
  currency?: string | null
  is_tax_inclusive?: boolean | null
  due_date?: string | null
  shipping_location_id?: number | null
  supplier?: { id?: number | null; name?: string | null } | null
  supplier_reference?: string | null
  line_items?: QxPoLine[] | null
  custom_lines?: QxCustomLine[] | null
  good_receipts?: QxGoodsReceiptSummary[] | null
  supplier_returns?: Array<{ id?: number | null; number?: string | null; status?: string | null }> | null
  /** Returned only with `expand=related_orders`. On a FREIGHT PO an entry with link_type LandedCost and direction Source is the goods PO the freight is spread over. */
  related_orders?: QxRelatedOrder[] | null
  tax_total?: number | null
  /** The order total (product lines plus custom lines, plus tax) in the BASE currency: read it with orderTotalForeign. */
  total?: number | null
  currency_exchange_rate?: number | null
  drop_ship_order?: unknown
  sync_summary?: { integration_name?: string | null } | null
}
export interface QxGoodsReceiptDetail {
  id: number
  number?: string | null
  status?: string | null
  location_id?: number | null
  comments?: string | null
  created_at?: string | null
  authorized_at?: string | null
  /** `quantity` is in packs of the order line's unit, which is on `order_item` (read with `expand=order_items`). */
  line_items?: Array<{ product_variant?: QxVariantRef | null; quantity?: number | null; order_item?: { id?: number | null; quantity_unit?: string | null } | null }> | null
}

export interface QxUser { id: number; name?: string | null; is_virtual?: boolean | null; is_deleted?: boolean | null }

export type DeltaClass = 'apply-adjustment' | 'apply-receipt' | 'apply-new-po' | 'apply-freight-po' | 'apply-transfer' | 'report-only' | 'ignore-sale-or-integration'
export type DeltaKind = 'adjustment' | 'goods-receipt' | 'purchase-order' | 'freight-po' | 'transfer' | 'supplier-return'

/** A purchase order or receipt line's `quantity` and `cost` are in PIECES; `pack` keeps what Qoblex stated when its unit is a pack. */
export interface DeltaLine {
  sku: string | null
  quantity: number | null
  variance?: number | null
  previous?: number | null
  cost?: number | null
  discountPct?: number | null
  poLineId?: number | null
  pack?: { unit: string; factor: number; packs: number; packPrice?: number | null }
  /** Why the line's unit cannot be turned into pieces. The record is then refused: `quantity` and `cost` are still Qoblex's own figures. */
  unitProblem?: string
}

/** Where a goods PO stood at the cut-off, judged from its goods receipts (Qoblex data only). */
export type GoodsPoCutoffState = 'after-cutoff' | 'received-before-cutoff' | 'partly-received-at-cutoff' | 'unknown'

/**
 * A freight PO to copy. `mode` is the valuation rule, decided from the goods PO's state at the cut-off:
 *   revalue    the goods PO's goods all arrive after the cut-off: copy, link and spread the cost over the layers IMS lays (the landed-cost engine's normal path)
 */
export interface FreightPlan {
  mode: 'revalue'
  modeReason: string
  goodsPos: Array<{ id: string; number: string | null; state: GoodsPoCutoffState }>
  costLines: Array<{ description: string; amount: number }>
}

export interface DeltaRecord {
  class: DeltaClass
  kind: DeltaKind
  sourceId: string
  number: string | null
  /** The revision stamp of the Qoblex record at read time (updated_at / last_updated_at / authorized_at / created_at). Used by phase 2's exactly-once table. */
  revision: string | null
  /** Why it got this class. */
  reason: string
  /** True when no rule recognised the record; it is then report-only and listed under `unclassifiable`. */
  unrecognised?: boolean
  /** The fields that decided the class: ids, types, statuses, reasons, names of keywords matched. Never customer data. */
  evidence: Record<string, unknown>
  /** The IMS AdjustmentReason name an `apply-adjustment` is booked under (from the reason table). */
  imsReason?: string
  /** A purchase order: a fingerprint of its status, supplier, currency and lines, stored when applied so a later change is reported, not re-applied. */
  fingerprint?: string
  /** A transfer seen, by dates alone, not to have left its source location at the cut-off. Recorded when applying so a later completion can be copied. */
  notLeftAtCutoff?: boolean
  /** An adjustment or stocktake created before the cut-off and still a draft. Recorded when applying so that its later authorisation (which Qoblex does not date) is recognised and reported. */
  draftAtCutoff?: boolean
  location?: string | null
  fromLocation?: string | null
  toLocation?: string | null
  supplier?: { id: number | null; name: string | null } | null
  poNumber?: string | null
  currency?: string | null
  lines: DeltaLine[]
  /** A freight PO (`apply-freight-po`): what to copy and how it is valued. */
  freight?: FreightPlan
  /** A regular PO (`apply-new-po`): its own shipping/discount, carried as ONE non-vatable additional cost. */
  costLine?: { amount: number; description: string; shipping: boolean }
}

export interface DeltaSnapshot {
  cutoff: Date
  locations: Array<{ id: number; name: string; type: string }>
  adjustmentReasons: string[]
  /** GET /v1/account/units_of_measure: the size of each pack unit. */
  units?: QxUnit[]
  adjustments: Array<{ row: QxAdjustmentListRow; detail: QxAdjustmentDetail | null; items: QxAdjustmentItem[] }>
  transfers: Array<{ row: QxTransferListRow; detail: QxTransferDetail | null }>
  purchaseOrders: QxPurchaseOrder[]
  /** EVERY purchase order of the walk, whatever its age: the cost lines of orders IMS already holds are compared (never changed). */
  allPurchaseOrders?: QxPurchaseOrder[]
  /** Every goods PO a freight PO in the window is linked to (by Qoblex id), whatever its age: its receipts decide how the freight is valued. */
  linkedGoodsPos: Record<string, QxPurchaseOrder>
  /** Qoblex users by id, read once each (GET /v1/users/{id}); a user that could not be read is absent. */
  users: Record<string, QxUser>
  /** Ids of pre-cutoff transfers IMS has recorded as not having left their source at the cut-off. */
  transfersNotLeftAtCutoff: ReadonlySet<string>
  /** Ids of pre-cutoff adjustments/stocktakes seen as drafts (recorded by an earlier --apply run, or given with --draft-id). One of them found Authorized now was authorised after it was first seen. */
  adjustmentDraftsSeen: ReadonlySet<string>
  receipts: Array<{ poId: number; poNumber: string | null; summary: QxGoodsReceiptSummary; detail: QxGoodsReceiptDetail | null }>
}
