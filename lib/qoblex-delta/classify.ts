import type { DeltaLine, DeltaRecord, DeltaSnapshot, QxAdjustmentItem, QxGoodsReceiptDetail, QxPurchaseOrder, QxTransferDetail } from './types'

/**
 * PURE classification of Qoblex records read after the opening-stock cut-off. No I/O. The rules come from what the Qoblex API really returns (see the
 * delta-sync plan): sales and integration stock movements are NOT adjustments in Qoblex, so the sale/integration rules are evidence-based tripwires
 * (an agent on the adjustment, a sale/integration reason or comment, a Mintsoft/WooCommerce integration on a PO) rather than a type that is always present.
 * Anything no rule recognises is report-only with `unrecognised: true`, never applied.
 */

const SALE_REASON = /\b(sale|sales|order|fulfil|fulfill|dispatch|shipment|shipped|mintsoft|woo|shopify)\b/i
const INTEGRATION_TEXT = /\b(mintsoft|woocommerce|woo commerce|shopify|integration|sale order|sales order)\b/i
const INTEGRATION_NAME = /mintsoft|woo/i
/** Adjustment types the rules know. */
const KNOWN_ADJUSTMENT_TYPES = new Set(['Simple'])

function t(value: string | null | undefined): number | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) || value.startsWith('0001-') ? null : ms
}
const after = (value: string | null | undefined, cutoff: Date): boolean => {
  const ms = t(value)
  return ms !== null && ms > cutoff.getTime()
}
const s = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)
const loc = (l: { name?: string | null } | null | undefined): string | null => s(l?.name)
const skuOf = (v: { sku?: string | null } | null | undefined): string | null => s(v?.sku)

function adjustmentLines(items: QxAdjustmentItem[]): DeltaLine[] {
  return items.map((i) => ({ sku: skuOf(i.product_variant), quantity: i.quantity ?? null, variance: i.quantity_variance ?? null, previous: i.previous_quantity ?? null, cost: i.cost ?? null }))
}

export function classifyAdjustments(snapshot: DeltaSnapshot): DeltaRecord[] {
  const out: DeltaRecord[] = []
  for (const { row, detail, items } of snapshot.adjustments) {
    const d = detail ?? row
    const created = after(row.created_at, snapshot.cutoff)
    const base = { kind: 'adjustment' as const, sourceId: String(row.id), number: s(row.number), revision: s(row.created_at), location: loc(row.location), lines: adjustmentLines(items) }
    const evidence: Record<string, unknown> = { reason: row.reason ?? null, status: row.status ?? null, type: row.type ?? null, authorId: detail?.author_id ?? null, agents: (detail?.agents ?? []).map((a) => a.name ?? a.id ?? null), createdAt: row.created_at ?? null }
    if (!created) {
      // Created before the cut-off. Only a not-yet-authorised one can still change stock later (the API exposes no authorisation time).
      if (row.status && row.status !== 'Authorized') out.push({ ...base, class: 'report-only', reason: `draft adjustment created before the cut-off (status ${row.status}); not applied: the API does not expose when it is authorised, so a human decides if it was authorised after the cut-off`, evidence })
      continue
    }
    const comments = s((d as { comments?: string | null }).comments)
    const reasonHit = SALE_REASON.exec(row.reason ?? '')?.[0] ?? null
    const commentHit = comments ? INTEGRATION_TEXT.exec(comments)?.[0] ?? null : null
    const agents = detail?.agents ?? []
    if (agents.length > 0 || reasonHit || commentHit) {
      out.push({ ...base, class: 'ignore-sale-or-integration', reason: 'stock movement raised by a sale or an integration (never copied)', evidence: { ...evidence, matchedReasonKeyword: reasonHit, matchedCommentKeyword: commentHit, agentCount: agents.length } })
      continue
    }
    if (!KNOWN_ADJUSTMENT_TYPES.has(row.type ?? '')) { out.push({ ...base, class: 'report-only', unrecognised: true, reason: `unrecognised adjustment type ${JSON.stringify(row.type ?? null)}`, evidence }); continue }
    if (row.status !== 'Authorized') { out.push({ ...base, class: 'report-only', reason: `adjustment not authorised yet (status ${row.status ?? 'unknown'}); copied once authorised`, evidence }); continue }
    if (items.length === 0) { out.push({ ...base, class: 'report-only', reason: 'authorised adjustment with no item lines', evidence }); continue }
    if (items.some((i) => skuOf(i.product_variant) === null)) { out.push({ ...base, class: 'report-only', reason: 'an item has no SKU', evidence }); continue }
    if (items.some((i) => typeof i.quantity_variance !== 'number')) { out.push({ ...base, class: 'report-only', unrecognised: true, reason: 'an item has no numeric quantity_variance', evidence }); continue }
    out.push({ ...base, class: 'apply-adjustment', reason: 'authorised stock adjustment/stocktake created after the cut-off', evidence })
  }
  return out
}

export function classifyTransfers(snapshot: DeltaSnapshot): DeltaRecord[] {
  const out: DeltaRecord[] = []
  for (const { row, detail } of snapshot.transfers) {
    const d: QxTransferDetail = detail ?? row
    const created = after(row.created_at, snapshot.cutoff)
    const updated = after(row.updated_at, snapshot.cutoff)
    if (!created && !updated) continue
    const lines: DeltaLine[] = (d.line_items ?? []).map((l) => ({ sku: skuOf(l.product_variant), quantity: l.quantity ?? null }))
    const base = { kind: 'transfer' as const, sourceId: String(row.id), number: s(row.number), revision: s(row.updated_at) ?? s(row.created_at), fromLocation: loc(row.source_location), toLocation: loc(row.destination_location), lines }
    const evidence: Record<string, unknown> = { status: row.status ?? null, createdAt: row.created_at ?? null, updatedAt: row.updated_at ?? null, receivedAt: row.received_at ?? null, hasBeenInTransit: detail?.has_been_in_transit ?? null, authorId: detail?.author_id ?? null }
    const commentHit = s(d.comments) ? INTEGRATION_TEXT.exec(d.comments as string)?.[0] ?? null : null
    if (commentHit) { out.push({ ...base, class: 'ignore-sale-or-integration', reason: 'transfer comment names an integration (never copied)', evidence: { ...evidence, matchedCommentKeyword: commentHit } }); continue }
    if (!created) {
      out.push({ ...base, class: 'report-only', reason: `transfer created before the cut-off but changed after it (status ${row.status ?? 'unknown'}): part of the movement may already be in the opening stock, so a human decides`, evidence })
      continue
    }
    if (row.status === 'Received') {
      if (!after(row.received_at, snapshot.cutoff)) { out.push({ ...base, class: 'report-only', reason: 'received without a received_at after the cut-off', evidence }); continue }
      if (lines.length === 0 || lines.some((l) => l.sku === null)) { out.push({ ...base, class: 'report-only', reason: 'transfer lines missing or a line has no SKU', evidence }); continue }
      out.push({ ...base, class: 'apply-transfer', reason: 'transfer created and received after the cut-off', evidence })
      continue
    }
    if (row.status === 'Draft' || row.status === 'InTransit') { out.push({ ...base, class: 'report-only', reason: `transfer not completed yet (status ${row.status}); copied once Received`, evidence }); continue }
    out.push({ ...base, class: 'report-only', unrecognised: true, reason: `unrecognised transfer status ${JSON.stringify(row.status ?? null)}`, evidence })
  }
  return out
}

function poLines(po: QxPurchaseOrder): DeltaLine[] {
  return (po.line_items ?? []).map((l) => ({ sku: skuOf(l.product_variant), quantity: l.quantity ?? null, cost: l.price ?? null, poLineId: l.id ?? null }))
}
function receiptLines(d: QxGoodsReceiptDetail): DeltaLine[] {
  return (d.line_items ?? []).map((l) => ({ sku: skuOf(l.product_variant), quantity: l.quantity ?? null, poLineId: l.order_item?.id ?? null }))
}

export function classifyPurchasing(snapshot: DeltaSnapshot): DeltaRecord[] {
  const out: DeltaRecord[] = []
  const locName = new Map(snapshot.locations.map((l) => [l.id, l.name]))
  const receiptsByPo = new Map<number, DeltaSnapshot['receipts']>()
  for (const r of snapshot.receipts) receiptsByPo.set(r.poId, [...(receiptsByPo.get(r.poId) ?? []), r])

  for (const po of snapshot.purchaseOrders) {
    const created = after(po.created_at, snapshot.cutoff)
    const updated = after(po.last_updated_at, snapshot.cutoff)
    if (!created && !updated) continue
    const supplier = { id: po.supplier?.id ?? null, name: s(po.supplier?.name) }
    const integration = s(po.sync_summary?.integration_name)
    const base = { kind: 'purchase-order' as const, sourceId: String(po.id), number: s(po.number), revision: s(po.last_updated_at) ?? s(po.created_at), supplier, poNumber: s(po.number), currency: s(po.currency), location: po.shipping_location_id != null ? locName.get(po.shipping_location_id) ?? `unknown location ${po.shipping_location_id}` : null, lines: poLines(po) }
    const evidence: Record<string, unknown> = { type: po.type ?? null, status: po.status ?? null, receivingStatus: po.receiving_status ?? null, createdAt: po.created_at ?? null, lastUpdatedAt: po.last_updated_at ?? null, integration, hasDropShip: po.drop_ship_order != null, lineCount: (po.line_items ?? []).length, customLineCount: (po.custom_lines ?? []).length }

    // Receipts (every PO in the window; a receipt is judged by ITS authorisation time, not the PO's).
    let latestReceiptAt = 0
    for (const r of receiptsByPo.get(po.id) ?? []) {
      const dtl = r.detail
      const authorizedAt = s(dtl?.authorized_at) ?? s(r.summary.received_at)
      if (r.summary.status === 'Draft') {
        out.push({ class: 'report-only', kind: 'goods-receipt', sourceId: String(r.summary.id), number: s(r.summary.number), revision: s(dtl?.created_at), reason: 'draft goods receipt on a PO changed after the cut-off; copied once authorised', evidence: { poNumber: po.number ?? null, status: r.summary.status ?? null }, location: r.summary.location_id != null ? locName.get(r.summary.location_id) ?? null : null, poNumber: s(po.number), lines: dtl ? receiptLines(dtl) : [] })
        continue
      }
      if (!after(authorizedAt, snapshot.cutoff)) continue
      latestReceiptAt = Math.max(latestReceiptAt, t(authorizedAt) ?? 0)
      const rEvidence = { poNumber: po.number ?? null, poId: po.id, status: dtl?.status ?? r.summary.status ?? null, authorizedAt, locationId: r.summary.location_id ?? null, comments: null }
      const rBase = { kind: 'goods-receipt' as const, sourceId: String(r.summary.id), number: s(r.summary.number), revision: authorizedAt, location: r.summary.location_id != null ? locName.get(r.summary.location_id) ?? `unknown location ${r.summary.location_id}` : null, poNumber: s(po.number), supplier, currency: s(po.currency), lines: dtl ? receiptLines(dtl) : [] }
      if (integration && INTEGRATION_NAME.test(integration)) { out.push({ ...rBase, class: 'ignore-sale-or-integration', reason: 'goods receipt on a PO synced from a sales integration', evidence: { ...rEvidence, integration } }); continue }
      if (!dtl) { out.push({ ...rBase, class: 'report-only', reason: 'goods receipt detail was not read', evidence: rEvidence }); continue }
      if (dtl.status !== 'Authorized') { out.push({ ...rBase, class: 'report-only', unrecognised: true, reason: `unrecognised goods receipt status ${JSON.stringify(dtl.status ?? null)}`, evidence: rEvidence }); continue }
      if (rBase.lines.length === 0 || rBase.lines.some((l) => l.sku === null || l.quantity === null)) { out.push({ ...rBase, class: 'report-only', reason: 'goods receipt has no lines or a line has no SKU/quantity', evidence: rEvidence }); continue }
      out.push({ ...rBase, class: 'apply-receipt', reason: created ? 'goods receipt authorised after the cut-off on a PO created after the cut-off' : 'goods receipt authorised after the cut-off on a PO that existed at the cut-off', evidence: rEvidence })
    }

    for (const sr of po.supplier_returns ?? []) {
      out.push({ class: 'report-only', kind: 'supplier-return', sourceId: String(sr.id ?? ''), number: s(sr.number), revision: s(po.last_updated_at), reason: 'supplier return: never written automatically', evidence: { poNumber: po.number ?? null, status: sr.status ?? null }, poNumber: s(po.number), supplier, lines: [] })
    }

    if (integration && INTEGRATION_NAME.test(integration)) { out.push({ ...base, class: 'ignore-sale-or-integration', reason: 'PO synced from a sales integration (never copied)', evidence }); continue }
    if (created) {
      if (po.type === 'DropShipPo' || po.drop_ship_order != null) out.push({ ...base, class: 'report-only', reason: 'drop-ship PO raised for a sale order: not copied', evidence })
      else if (po.type === 'FreightPO') out.push({ ...base, class: 'report-only', reason: 'freight PO (landed cost only, no stock lines): costs are not copied', evidence })
      else if (po.type !== 'RegularPO') out.push({ ...base, class: 'report-only', unrecognised: true, reason: `unrecognised PO type ${JSON.stringify(po.type ?? null)}`, evidence })
      else if (po.status === 'Draft') out.push({ ...base, class: 'report-only', reason: 'draft PO; copied once it is Open', evidence })
      else if (po.status !== 'Open' && po.status !== 'Closed') out.push({ ...base, class: 'report-only', unrecognised: true, reason: `unrecognised PO status ${JSON.stringify(po.status ?? null)}`, evidence })
      else if (base.lines.length === 0 || base.lines.some((l) => l.sku === null || l.quantity === null)) out.push({ ...base, class: 'report-only', reason: 'PO has no lines or a line has no SKU/quantity', evidence })
      else if (po.supplier?.id == null || !base.supplier.name) out.push({ ...base, class: 'report-only', reason: 'PO has no supplier', evidence })
      else out.push({ ...base, class: 'apply-new-po', reason: 'PO created after the cut-off (supplier created too if IMS has none of that name)', evidence })
    } else {
      // Existed at the cut-off. Its receipts were handled above; any other change is report-only. A PO update within 10 minutes of the latest new receipt is that receipt's own bookkeeping.
      const updatedMs = t(po.last_updated_at) ?? 0
      const explained = latestReceiptAt > 0 && updatedMs <= latestReceiptAt + 10 * 60_000
      if (!explained) out.push({ ...base, class: 'report-only', reason: 'PO that existed at the cut-off was edited after it (lines, quantities, status, bills or payments); edits are not copied', evidence })
    }
  }
  return out
}

export function classifySnapshot(snapshot: DeltaSnapshot): DeltaRecord[] {
  return [...classifyPurchasing(snapshot), ...classifyAdjustments(snapshot), ...classifyTransfers(snapshot)]
}
