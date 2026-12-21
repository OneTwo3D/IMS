import type { QoblexClient } from '../first-load/qoblex-api/client'
import type { DeltaSnapshot, QxAdjustmentDetail, QxAdjustmentItem, QxAdjustmentListRow, QxGoodsReceiptDetail, QxPurchaseOrder, QxTransferDetail, QxTransferListRow } from './types'

/**
 * READ-ONLY pull of everything the delta sync classifies. Only GET requests exist on the client (it refuses every other method before anything is
 * sent), requests are sequential and spaced, a 429 backs off, and the first refusal aborts the whole run (the error propagates; nothing is partial).
 *
 * The list endpoints are walked in full and filtered here, because the server-side filter syntax is not worth guessing at against a live account
 * (an unsupported filter is answered 422). Details are fetched ONLY for records inside the window, so the request count stays small.
 */
export interface PullOptions { cutoff: Date; log?: (line: string) => void }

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
  log(`locations=${locations.length} adjustment_reasons=${adjustmentReasons.length}`)

  const adjList = await client.getPaged<QxAdjustmentListRow>('/v1/adjustments', 'lines')
  const adjustments: DeltaSnapshot['adjustments'] = []
  for (const row of adjList.records) {
    const inWindow = after(row.created_at, cutoff)
    // A draft of any age is kept (its authorisation time is not exposed), without its detail.
    if (!inWindow && !(row.status && row.status !== 'Authorized')) continue
    let detail: QxAdjustmentDetail | null = null
    let items: QxAdjustmentItem[] = []
    if (inWindow) {
      detail = await client.get<QxAdjustmentDetail>(`/v1/adjustments/${row.id}`)
      items = (await client.getPaged<QxAdjustmentItem>(`/v1/adjustments/${row.id}/items`, 'lines')).records
    }
    adjustments.push({ row, detail, items })
  }
  log(`adjustments listed=${adjList.count} kept=${adjustments.length}`)

  const trList = await client.getPaged<QxTransferListRow>('/v1/transfers', 'lines')
  const transfers: DeltaSnapshot['transfers'] = []
  for (const row of trList.records) {
    if (!after(row.created_at, cutoff) && !after(row.updated_at, cutoff)) continue
    transfers.push({ row, detail: await client.get<QxTransferDetail>(`/v1/transfers/${row.id}`) })
  }
  log(`transfers listed=${trList.count} kept=${transfers.length}`)

  const poList = await client.getPaged<QxPurchaseOrder>('/v1/purchase_orders', 'lines', { expand: 'supplier,grns,line_items.product_variant' })
  const purchaseOrders = poList.records.filter((po) => after(po.created_at, cutoff) || after(po.last_updated_at, cutoff))
  const receipts: DeltaSnapshot['receipts'] = []
  for (const po of purchaseOrders) {
    for (const summary of po.good_receipts ?? []) {
      // Draft receipts are listed without a detail read; an authorised one is read only when it could be after the cut-off.
      let detail: QxGoodsReceiptDetail | null = null
      if (summary.status !== 'Draft' && after(summary.received_at, cutoff)) {
        detail = await client.get<QxGoodsReceiptDetail>(`/v1/purchase_orders/${po.id}/goods_receipt_notes/${summary.id}`)
      }
      receipts.push({ poId: po.id, poNumber: po.number ?? null, summary, detail })
    }
  }
  log(`purchase_orders listed=${poList.count} kept=${purchaseOrders.length} receipts=${receipts.length}`)
  return { cutoff, locations, adjustmentReasons, adjustments, transfers, purchaseOrders, receipts }
}
