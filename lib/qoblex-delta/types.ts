/**
 * Shapes of the Qoblex records the delta sync reads (GET only) and of the classification it produces. Only the fields the classification
 * needs are typed; everything else in a Qoblex response is ignored.
 */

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
}
export interface QxGoodsReceiptSummary { id: number; number?: string | null; status?: string | null; location_id?: number | null; received_at?: string | null }
export interface QxPurchaseOrder {
  id: number
  number?: string | null
  created_at?: string | null
  last_updated_at?: string | null
  status?: string | null
  receiving_status?: string | null
  type?: string | null
  currency?: string | null
  shipping_location_id?: number | null
  supplier?: { id?: number | null; name?: string | null } | null
  supplier_reference?: string | null
  line_items?: QxPoLine[] | null
  custom_lines?: unknown[] | null
  good_receipts?: QxGoodsReceiptSummary[] | null
  supplier_returns?: Array<{ id?: number | null; number?: string | null; status?: string | null }> | null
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
  line_items?: Array<{ product_variant?: QxVariantRef | null; quantity?: number | null; order_item?: { id?: number | null } | null }> | null
}

export type DeltaClass = 'apply-adjustment' | 'apply-receipt' | 'apply-new-po' | 'apply-transfer' | 'report-only' | 'ignore-sale-or-integration'
export type DeltaKind = 'adjustment' | 'goods-receipt' | 'purchase-order' | 'transfer' | 'supplier-return'

export interface DeltaLine { sku: string | null; quantity: number | null; variance?: number | null; previous?: number | null; cost?: number | null; poLineId?: number | null }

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
  location?: string | null
  fromLocation?: string | null
  toLocation?: string | null
  supplier?: { id: number | null; name: string | null } | null
  poNumber?: string | null
  currency?: string | null
  lines: DeltaLine[]
}

export interface DeltaSnapshot {
  cutoff: Date
  locations: Array<{ id: number; name: string; type: string }>
  adjustmentReasons: string[]
  adjustments: Array<{ row: QxAdjustmentListRow; detail: QxAdjustmentDetail | null; items: QxAdjustmentItem[] }>
  transfers: Array<{ row: QxTransferListRow; detail: QxTransferDetail | null }>
  purchaseOrders: QxPurchaseOrder[]
  receipts: Array<{ poId: number; poNumber: string | null; summary: QxGoodsReceiptSummary; detail: QxGoodsReceiptDetail | null }>
}
