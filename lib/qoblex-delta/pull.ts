import { QoblexApiError, type QoblexClient } from '../first-load/qoblex-api/client'
import type { QxUnitsResponse } from '../first-load/qoblex-api/units'
import type { DeltaSnapshot, QxUser, QxAdjustmentDetail, QxAdjustmentItem, QxAdjustmentListRow, QxGoodsReceiptDetail, QxPurchaseOrder, QxTransferDetail, QxTransferListRow } from './types'

/**
 * READ-ONLY pull of everything the delta sync classifies. Only GET requests exist on the client (it refuses every other method before anything is
 * sent), requests are sequential and spaced, a 429 backs off, and the first refusal aborts the whole run (the error propagates; nothing is partial).
 *
 * The list endpoints are walked in full and filtered here, because the server-side filter syntax is not worth guessing at against a live account
 * (an unsupported filter is answered 422). Details are fetched ONLY for records inside the window, so the request count stays small.
 */
export interface PullOptions {
  cutoff: Date
  /** Ids of pre-cutoff transfers IMS recorded as not having left their source at the cut-off (empty without a database). */
  transfersNotLeftAtCutoff?: ReadonlySet<string>
  /** Ids of pre-cutoff adjustments/stocktakes seen as drafts: one that is Authorized now is kept (with its detail) so it is reported as authorised after the cut-off. */
  adjustmentDraftsSeen?: ReadonlySet<string>
  log?: (line: string) => void
}

const after = (value: string | null | undefined, cutoff: Date): boolean => {
  if (!value || value.startsWith('0001-')) return false
  const ms = Date.parse(value)
  return !Number.isNaN(ms) && ms > cutoff.getTime()
}

export async function pullDelta(client: QoblexClient, options: PullOptions): Promise<DeltaSnapshot> {
  const { cutoff } = options
  const log = options.log ?? (() => {})
  const locations = await client.get<Array<{ id: number; name: string; type: string }>>('/v1/account/locations')
  const adjustmentReasons = await client.get<string[]>('/v1/account/adjustment_reasons')
  const unitList = await client.get<QxUnitsResponse>('/v1/account/units_of_measure')
  // Without a list no pack line can be turned into pieces, so each is refused; lines in "Each" are unaffected.
  const units = Array.isArray(unitList?.units) ? unitList.units : []
  log(`locations=${locations.length} adjustment_reasons=${adjustmentReasons.length} units=${units.length}`)

  const adjList = await client.getPaged<QxAdjustmentListRow>('/v1/adjustments', 'lines')
  const adjustments: DeltaSnapshot['adjustments'] = []
  for (const row of adjList.records) {
    const inWindow = after(row.created_at, cutoff)
    // A draft of any age is kept (its authorisation time is not exposed, so a draft cannot be dated), without its detail. So is a pre-cutoff one we SAW as a draft that is Authorized now,
    // with its items, so that it is reported for review instead of silently dropping out of the created_at filter.
    const wasDraft = !inWindow && row.status === 'Authorized' && (options.adjustmentDraftsSeen?.has(String(row.id)) ?? false)
    if (!inWindow && !wasDraft && !(row.status && row.status !== 'Authorized')) continue
    let detail: QxAdjustmentDetail | null = null
    let items: QxAdjustmentItem[] = []
    if (inWindow || wasDraft) {
      detail = await client.get<QxAdjustmentDetail>(`/v1/adjustments/${row.id}`)
      items = (await client.getPaged<QxAdjustmentItem>(`/v1/adjustments/${row.id}/items`, 'lines')).records
    }
    adjustments.push({ row, detail, items })
  }
  log(`adjustments listed=${adjList.count} kept=${adjustments.length}`)

  const trList = await client.getPaged<QxTransferListRow>('/v1/transfers', 'lines')
  const transfers: DeltaSnapshot['transfers'] = []
  for (const row of trList.records) {
    // Also every transfer still open (Draft or InTransit): where it stood at the cut-off decides whether a later completion may be copied.
    const open = row.status === 'Draft' || row.status === 'InTransit'
    if (!after(row.created_at, cutoff) && !after(row.updated_at, cutoff) && !open) continue
    transfers.push({ row, detail: await client.get<QxTransferDetail>(`/v1/transfers/${row.id}`) })
  }
  log(`transfers listed=${trList.count} kept=${transfers.length}`)

  // Authors of the adjustments and transfers in the window, each read once: a virtual user is an integration.
  const users: Record<string, QxUser> = {}
  const authorIds = new Set<number>()
  for (const a of adjustments) if (a.detail?.author_id != null) authorIds.add(a.detail.author_id)
  for (const t of transfers) if (t.detail?.author_id != null) authorIds.add(t.detail.author_id)
  for (const id of [...authorIds].sort((x, y) => x - y)) {
    try {
      users[String(id)] = await client.get<QxUser>(`/v1/users/${id}`)
    } catch (error) {
      // A user the key may not read is left out; the adjustment it wrote is then report-only, never applied. Any other refusal still stops the run.
      if (error instanceof QoblexApiError && (error.status === 403 || error.status === 404)) { log(`user ${id} not readable (HTTP ${error.status})`); continue }
      throw error
    }
  }
  log(`users read=${authorIds.size}`)

  const poList = await client.getPaged<QxPurchaseOrder>('/v1/purchase_orders', 'lines', { expand: 'supplier,grns,line_items.product_variant,related_orders' })
  const purchaseOrders = poList.records.filter((po) => after(po.created_at, cutoff) || after(po.last_updated_at, cutoff))
  // The goods POs a freight PO in the window is linked to (read from the same walk: no extra request), of any age.
  const byId = new Map(poList.records.map((po) => [po.id, po]))
  const linkedGoodsPos: DeltaSnapshot['linkedGoodsPos'] = {}
  for (const po of purchaseOrders) {
    if (po.type !== 'FreightPO') continue
    for (const related of po.related_orders ?? []) {
      const goods = related.id != null ? byId.get(related.id) : undefined
      if (goods) linkedGoodsPos[String(goods.id)] = goods
    }
  }
  const receipts: DeltaSnapshot['receipts'] = []
  for (const po of purchaseOrders) {
    for (const summary of po.good_receipts ?? []) {
      // Draft receipts are listed without a detail read. Every other receipt on a PO in scope is read: the summary exposes only received_at (a user-editable date), never
      // the authorisation time, so an early received_at proves nothing about when the receipt was authorised. The detail's authorized_at decides in the classification.
      let detail: QxGoodsReceiptDetail | null = null
      // `order_items` is what names the PO line each receipt line is for; without it Qoblex answers `order_item: null`.
      if (summary.status !== 'Draft') {
        detail = await client.get<QxGoodsReceiptDetail>(`/v1/purchase_orders/${po.id}/goods_receipt_notes/${summary.id}`, { expand: 'order_items' })
      }
      receipts.push({ poId: po.id, poNumber: po.number ?? null, summary, detail })
    }
  }
  // The linked goods POs outside the window: their receipts are dated by authorisation time too (the list's received_at is editable), so their details are read as well.
  // These receipts are never classified as receipts of their own (only POs in the window are); they only date the goods PO for the freight rules.
  const inWindow = new Set(purchaseOrders.map((po) => po.id))
  for (const goods of Object.values(linkedGoodsPos)) {
    if (inWindow.has(goods.id)) continue
    for (const summary of goods.good_receipts ?? []) {
      if (summary.status === 'Draft') continue
      const detail = await client.get<QxGoodsReceiptDetail>(`/v1/purchase_orders/${goods.id}/goods_receipt_notes/${summary.id}`)
      receipts.push({ poId: goods.id, poNumber: goods.number ?? null, summary, detail })
    }
  }
  log(`purchase_orders listed=${poList.count} kept=${purchaseOrders.length} receipts=${receipts.length}`)
  return { cutoff, locations, adjustmentReasons, units, adjustments, transfers, purchaseOrders, allPurchaseOrders: poList.records, linkedGoodsPos, receipts, users, transfersNotLeftAtCutoff: options.transfersNotLeftAtCutoff ?? new Set(), adjustmentDraftsSeen: options.adjustmentDraftsSeen ?? new Set() }
}
