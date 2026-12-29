import { createHash } from 'node:crypto'
import { orderCost, orderTotalCheck, orderTotalForeign } from '../first-load/qoblex-api/custom-lines'
import { lineUnit, piecePriceOf, piecesOf, type LineUnit, type QxUnit } from '../first-load/qoblex-api/units'
import { reasonRule } from './reasons'
import type { DeltaLine, DeltaRecord, DeltaSnapshot, FreightPlan, GoodsPoCutoffState, QxAdjustmentItem, QxGoodsReceiptDetail, QxPurchaseOrder, QxTransferDetail } from './types'

/**
 * PURE classification of Qoblex records read after the opening-stock cut-off. No I/O. The rules come from what the Qoblex API really returns (see the
 * delta-sync plan): sales and integration stock movements are NOT adjustments in Qoblex, so the sale/integration rules are evidence-based tripwires
 * (an agent on the adjustment, a sale/integration reason or comment, a sales integration on a PO) rather than a type that is always present.
 * Anything no rule recognises is report-only with `unrecognised: true`, never applied.
 */

// ONE list of sales-integration names, shared by the adjustment rules (reason / comment text) and the PO rule (sync_summary.integration_name) so they cannot drift.
const INTEGRATION_WORDS = 'mintsoft|woo ?commerce|woo|shopify' // wms-connector-boundary-ok: 2026-12-21: matches the names of Qoblex-side integrations in Qoblex data, not a WMS connector
const SALE_REASON = new RegExp(`\\b(sale|sales|order|fulfil|fulfill|dispatch|shipment|shipped|${INTEGRATION_WORDS})\\b`, 'i')
const INTEGRATION_TEXT = new RegExp(`\\b(${INTEGRATION_WORDS}|integration|sale order|sales order)\\b`, 'i')
const INTEGRATION_NAME = new RegExp(INTEGRATION_WORDS, 'i')
/** True when a PO's sync_summary.integration_name names a sales integration (any of INTEGRATION_WORDS above). */
export const isSalesIntegrationName = (name: string | null | undefined): boolean => !!name && INTEGRATION_NAME.test(name)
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
      if (row.status && row.status !== 'Authorized') out.push({ ...base, class: 'report-only', draftAtCutoff: true, reason: `draft adjustment created before the cut-off (status ${row.status}); not applied: the API does not expose when it is authorised, so a human decides if it was authorised after the cut-off. It is recorded when applying, so that its authorisation is reported`, evidence })
      // A draft seen earlier that is Authorized now: authorised after it was first seen, so after the cut-off if it was a draft then. NEVER applied: the opening count may or may not already include it.
      else if (row.status === 'Authorized' && snapshot.adjustmentDraftsSeen.has(String(row.id))) out.push({ ...base, class: 'report-only', reason: 'authorized after cut-off — review: created before the cut-off as a draft, now authorised; not applied because the opening count may or may not already include it', evidence: { ...evidence, authorizedAfterCutoff: true } })
      continue
    }
    const comments = s((d as { comments?: string | null }).comments)
    const reasonHit = SALE_REASON.exec(row.reason ?? '')?.[0] ?? null
    const commentHit = comments ? INTEGRATION_TEXT.exec(comments)?.[0] ?? null : null
    const agents = detail?.agents ?? []
    const authorId = detail?.author_id ?? null
    const author = authorId === null ? null : snapshot.users[String(authorId)] ?? null
    if (author?.is_virtual === true) {
      out.push({ ...base, class: 'ignore-sale-or-integration', reason: 'adjustment written by a virtual (integration) Qoblex user: never copied', evidence: { ...evidence, authorIsVirtual: true } })
      continue
    }
    if (agents.length > 0 || reasonHit || commentHit) {
      out.push({ ...base, class: 'ignore-sale-or-integration', reason: 'stock movement raised by a sale or an integration (never copied)', evidence: { ...evidence, matchedReasonKeyword: reasonHit, matchedCommentKeyword: commentHit, agentCount: agents.length } })
      continue
    }
    if (!KNOWN_ADJUSTMENT_TYPES.has(row.type ?? '')) { out.push({ ...base, class: 'report-only', unrecognised: true, reason: `unrecognised adjustment type ${JSON.stringify(row.type ?? null)}`, evidence }); continue }
    if (row.status !== 'Authorized') { out.push({ ...base, class: 'report-only', reason: `adjustment not authorised yet (status ${row.status ?? 'unknown'}); copied once authorised`, evidence }); continue }
    if (authorId === null || author === null) { out.push({ ...base, class: 'report-only', reason: 'the adjustment author could not be read, so it cannot be told from an integration write', evidence }); continue }
    const rule = reasonRule(row.reason)
    if (rule === null) { out.push({ ...base, class: 'report-only', reason: `adjustment reason ${JSON.stringify(row.reason ?? null)} is not in the reason table`, evidence }); continue }
    if (rule.kind === 'never') { out.push({ ...base, class: 'report-only', reason: rule.why, evidence }); continue }
    if (items.length === 0) { out.push({ ...base, class: 'report-only', reason: 'authorised adjustment with no item lines', evidence }); continue }
    if (items.some((i) => skuOf(i.product_variant) === null)) { out.push({ ...base, class: 'report-only', reason: 'an item has no SKU', evidence }); continue }
    if (items.some((i) => typeof i.quantity_variance !== 'number')) { out.push({ ...base, class: 'report-only', unrecognised: true, reason: 'an item has no numeric quantity_variance', evidence }); continue }
    out.push({ ...base, class: 'apply-adjustment', imsReason: rule.imsReason, reason: 'authorised stock adjustment/stocktake created after the cut-off', evidence })
  }
  return out
}

export function classifyTransfers(snapshot: DeltaSnapshot): DeltaRecord[] {
  const out: DeltaRecord[] = []
  for (const { row, detail } of snapshot.transfers) {
    const d: QxTransferDetail = detail ?? row
    const created = after(row.created_at, snapshot.cutoff)
    const updated = after(row.updated_at, snapshot.cutoff)
    const open = row.status === 'Draft' || row.status === 'InTransit'
    // Created and last touched before the cut-off and not finished: kept only to record where it stood at the cut-off.
    if (!created && !updated && !open) continue
    const lines: DeltaLine[] = (d.line_items ?? []).map((l) => ({ sku: skuOf(l.product_variant), quantity: l.quantity ?? null }))
    const base = { kind: 'transfer' as const, sourceId: String(row.id), number: s(row.number), revision: s(row.updated_at) ?? s(row.created_at), fromLocation: loc(row.source_location), toLocation: loc(row.destination_location), lines }
    const evidence: Record<string, unknown> = { status: row.status ?? null, createdAt: row.created_at ?? null, updatedAt: row.updated_at ?? null, receivedAt: row.received_at ?? null, hasBeenInTransit: detail?.has_been_in_transit ?? null, authorId: detail?.author_id ?? null }
    const commentHit = s(d.comments) ? INTEGRATION_TEXT.exec(d.comments as string)?.[0] ?? null : null
    if (commentHit) { out.push({ ...base, class: 'ignore-sale-or-integration', reason: 'transfer comment names an integration (never copied)', evidence: { ...evidence, matchedCommentKeyword: commentHit } }); continue }
    if (!created) {
      // A transfer created before the cut-off. Whole-transfer copy is allowed only if it had NOT left its source at the cut-off, judged by dates:
      //   - untouched since before the cut-off and still a Draft: it never left (a status change bumps updated_at);
      //   - completed after the cut-off: it is copied only if an earlier run recorded it as not having left (the API keeps no dispatch time).
      if (!updated) {
        if (row.status === 'Draft') out.push({ ...base, class: 'report-only', notLeftAtCutoff: true, reason: 'draft transfer untouched since before the cut-off: it had not left its source at the cut-off; copied if it is completed later', evidence: { ...evidence, stateAtCutoff: 'not-left-source' } })
        else out.push({ ...base, class: 'report-only', reason: 'transfer in transit and untouched since before the cut-off: the stock had left its source at the cut-off, so it is not copied', evidence: { ...evidence, stateAtCutoff: 'left-source' } })
        continue
      }
      if (row.status === 'Received' && after(row.received_at, snapshot.cutoff) && snapshot.transfersNotLeftAtCutoff.has(String(row.id))) {
        if (lines.length === 0 || lines.some((l) => l.sku === null)) { out.push({ ...base, class: 'report-only', reason: 'transfer lines missing or a line has no SKU', evidence }); continue }
        out.push({ ...base, class: 'apply-transfer', reason: 'transfer created before the cut-off, recorded as not having left its source at the cut-off, completed after it: copied whole', evidence: { ...evidence, stateAtCutoff: 'not-left-source (recorded)' } })
        continue
      }
      out.push({ ...base, class: 'report-only', reason: `transfer created before the cut-off and changed after it (status ${row.status ?? 'unknown'}): it cannot be shown not to have left its source at the cut-off, so a human decides`, evidence: { ...evidence, stateAtCutoff: 'unknown' } })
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

/** A line's figures in pieces. A line whose unit cannot be told keeps Qoblex's figures and says why. */
function inPieces(line: DeltaLine, unit: LineUnit): DeltaLine {
  if (unit.kind === 'pieces') return line
  if (unit.kind === 'refused') return { ...line, unitProblem: unit.reason }
  if (typeof line.quantity !== 'number') return { ...line, unitProblem: `a line in ${unit.name} has no quantity` }
  const price = line.cost
  return {
    ...line,
    quantity: piecesOf(line.quantity, unit.factor),
    ...(typeof price === 'number' && Number.isFinite(price) ? { cost: piecePriceOf(price, unit.factor) } : {}),
    pack: { unit: unit.name, factor: unit.factor, packs: line.quantity, ...(price !== undefined ? { packPrice: price } : {}) },
  }
}

function poLines(po: QxPurchaseOrder, units: readonly QxUnit[]): DeltaLine[] {
  return (po.line_items ?? []).map((l) => inPieces({ sku: skuOf(l.product_variant), quantity: l.quantity ?? null, cost: l.price ?? null, discountPct: l.discount ?? null, poLineId: l.id ?? null }, lineUnit(l.quantity_unit, units)))
}

/**
 * A receipt line's quantity is in packs of its order line's unit. `order_item` names that line and its unit; where either cannot be told, and the order has any line
 * in packs, the receipt line is marked, never read as pieces.
 */
function receiptLines(d: QxGoodsReceiptDetail, po: QxPurchaseOrder, units: readonly QxUnit[]): DeltaLine[] {
  const orderLines = po.line_items ?? []
  const hasPackLine = orderLines.some((l) => lineUnit(l.quantity_unit, units).kind !== 'pieces')
  const said = (name: string | null | undefined) => JSON.stringify(name ?? 'Each')
  return (d.line_items ?? []).map((l) => {
    const line: DeltaLine = { sku: skuOf(l.product_variant), quantity: l.quantity ?? null, poLineId: l.order_item?.id ?? null }
    const unit = lineUnit(l.order_item?.quantity_unit, units)
    const ordered = l.order_item?.id == null ? undefined : orderLines.find((o) => o.id === l.order_item?.id)
    if (!ordered) {
      if (!hasPackLine && unit.kind === 'pieces') return line
      return { ...line, unitProblem: 'a receipt line names no line of the order, so its unit is unknown, and lines in packs are involved' }
    }
    const orderUnit = lineUnit(ordered.quantity_unit, units)
    if (orderUnit.kind === 'refused') return { ...line, unitProblem: orderUnit.reason }
    if (orderUnit.kind === 'pack' && !l.order_item?.quantity_unit?.trim()) return { ...line, unitProblem: `a receipt line does not say its unit and its order line is in ${said(ordered.quantity_unit)}` }
    if (unit.kind === 'refused') return { ...line, unitProblem: unit.reason }
    const size = (u: typeof unit) => (u.kind === 'pack' ? u.factor : 1)
    if (size(unit) !== size(orderUnit)) return { ...line, unitProblem: `a receipt line is in ${said(l.order_item?.quantity_unit)} and its order line in ${said(ordered.quantity_unit)}` }
    return inPieces(line, unit)
  })
}

/**
 * The part of the order's fingerprint a line's unit adds: nothing for a line in pieces (so fingerprints already stored for such orders stay equal), otherwise the
 * unit's name and size, so that changing the unit of a line in Qoblex is seen.
 */
function unitFingerprint(unitName: string | null | undefined, units: readonly QxUnit[]): Array<string | number | null> {
  const unit = lineUnit(unitName, units)
  return unit.kind === 'pieces' ? [] : [(unitName as string).trim().toLowerCase(), unit.kind === 'pack' ? unit.factor : null]
}

/**
 * Where a goods PO stood at the cut-off, from its goods receipts, each dated by its authorisation time (the receipt detail's authorized_at, the same time the receipt sync uses; the list's received_at is editable and is not used):
 *   after-cutoff               created after the cut-off, or nothing was received on it before the cut-off: all of its goods arrive after it
 *   received-before-cutoff     received before the cut-off and nothing since, and it is fully received or closed: nothing more will arrive
 *   partly-received-at-cutoff  something received before the cut-off AND more received after it (or still to come)
 *   unknown                    a receipt with no readable authorisation time
 */
export function goodsPoCutoffState(goods: QxPurchaseOrder, cutoff: Date, authorizedAtByReceiptId: ReadonlyMap<number, string | null | undefined> = new Map()): GoodsPoCutoffState {
  if (after(goods.created_at, cutoff)) return 'after-cutoff'
  const receipts = (goods.good_receipts ?? []).filter((r) => r.status !== 'Draft')
  let before = 0
  let later = 0
  for (const r of receipts) {
    // The receipt sync dates a receipt by its AUTHORISATION time; received_at is user-editable and proves nothing, so a receipt whose authorisation time is not known makes the state unknown.
    const ms = t(authorizedAtByReceiptId.get(r.id))
    if (ms === null) return 'unknown'
    if (ms > cutoff.getTime()) later++
    else before++
  }
  if (before === 0) return 'after-cutoff'
  if (later === 0 && (goods.receiving_status === 'FullyReceived' || goods.status === 'Closed')) return 'received-before-cutoff'
  return 'partly-received-at-cutoff'
}

/** The goods POs a freight PO is spread over: its LandedCost related orders pointing at a goods PO (direction Source). */
function linkedGoodsOf(po: QxPurchaseOrder): Array<{ id: number; number: string | null }> {
  return (po.related_orders ?? []).filter((r) => r.link_type === 'LandedCost' && r.direction === 'Source' && r.id != null).map((r) => ({ id: r.id as number, number: s(r.number) }))
}

/**
 * Classifies a freight PO created after the cut-off. Returns the class and, for an apply class, how it is valued.
 * The valuation rules (owner ruling 2026-12-21):
 *   - a linked goods PO fully received before the cut-off: report-only (nothing written). The opening value came from Qoblex and may already include the freight, and a link would let a later receipt or cost
 *     recalculation on that goods PO spread the cost over layers anyway (the landed-cost link is read by every landed-cost path and carries no "do not revalue" marker), so no link is made
 *   - one goods PO whose goods all arrive after the cut-off: copy, link and spread over what IMS receives (the engine's normal path): revalue
 *   - partly received at the cut-off, a mix, or several goods POs: report-only (nothing written). The landed-cost engine spreads a cost over a line's ORDERED quantity and applies a freight order IN FULL to every
 *     goods PO it is linked to, so it cannot spread over only the quantity received after the cut-off, and a link would still add the cost to a later receipt.
 */
function classifyFreight(po: QxPurchaseOrder, snapshot: DeltaSnapshot): { class: 'apply-freight-po' | 'report-only'; reason: string; freight?: FreightPlan; unrecognised?: boolean } {
  const links = linkedGoodsOf(po)
  if (links.length === 0) return { class: 'report-only', reason: 'freight PO linked to no goods PO in Qoblex (no LandedCost related order): not copied until it is linked' }
  const authorizedAt = new Map<number, string | null | undefined>()
  for (const r of snapshot.receipts) if (r.detail?.authorized_at) authorizedAt.set(r.summary.id, r.detail.authorized_at)
  const goodsPos = links.map((l) => {
    const goods = snapshot.linkedGoodsPos[String(l.id)]
    return { id: String(l.id), number: l.number, goods, state: goods ? goodsPoCutoffState(goods, snapshot.cutoff, authorizedAt) : ('unknown' as GoodsPoCutoffState) }
  })
  const states = goodsPos.map((g) => g.state)
  if (goodsPos.some((g) => !g.goods)) return { class: 'report-only', reason: 'a linked goods PO was not found in the Qoblex purchase order list' }
  if (goodsPos.some((g) => g.goods?.type !== 'RegularPO')) return { class: 'report-only', unrecognised: true, reason: 'a linked order is not a regular goods PO' }
  if (po.status === 'Draft') return { class: 'report-only', reason: 'draft freight PO; copied once it is Open' }
  if (po.status !== 'Open' && po.status !== 'Closed') return { class: 'report-only', unrecognised: true, reason: `unrecognised freight PO status ${JSON.stringify(po.status ?? null)}` }
  if (po.is_tax_inclusive === true || (typeof po.tax_total === 'number' && po.tax_total !== 0)) return { class: 'report-only', reason: 'freight PO carries tax: its cost lines are not copied (IMS spreads the net cost)' }
  // Only a known numeric zero is tax-free: an absent or non-numeric tax_total is unknown, never zero.
  if (po.tax_total !== 0) return { class: 'report-only', reason: 'freight PO has no numeric tax total: unknown tax is not zero tax, so it is not copied' }
  const costLines: FreightPlan['costLines'] = []
  for (const line of po.custom_lines ?? []) {
    // A missing price or quantity is an unknown amount, never zero.
    if (typeof line.quantity !== 'number' || !Number.isFinite(line.quantity) || typeof line.price !== 'number' || !Number.isFinite(line.price)) return { class: 'report-only', reason: `freight cost line ${JSON.stringify(s(line.name) ?? 'Freight')} has no numeric price or quantity: an unknown amount is not a zero cost, so the freight PO is not copied` }
    const gross = line.quantity * line.price
    const pct = typeof line.discount === 'number' ? line.discount : 0
    const amount = Math.round(gross * (1 - pct / 100) * 10000) / 10000
    if (line.type !== 'LandedCost' || !Number.isFinite(amount)) return { class: 'report-only', unrecognised: true, reason: `unrecognised cost line type ${JSON.stringify(line.type ?? null)}` }
    costLines.push({ description: s(line.name) ?? 'Freight', amount })
  }
  if (costLines.length === 0) return { class: 'report-only', reason: 'freight PO has no cost lines' }
  if (costLines.reduce((sum, l) => sum + l.amount, 0) < 0) return { class: 'report-only', reason: 'freight PO nets to a credit' }
  if (!po.currency) return { class: 'report-only', reason: 'freight PO has no currency' }
  if (po.supplier?.id == null || !s(po.supplier?.name)) return { class: 'report-only', reason: 'freight PO has no supplier' }
  const plan = (mode: FreightPlan['mode'], modeReason: string): FreightPlan => ({ mode, modeReason, goodsPos: goodsPos.map((g) => ({ id: g.id, number: g.number, state: g.state })), costLines })
  if (states.includes('unknown')) return { class: 'report-only', reason: 'a linked goods PO has a goods receipt with no readable time, so it cannot be told whether it was received before the cut-off' }
  if (states.includes('partly-received-at-cutoff')) return { class: 'report-only', reason: 'the goods PO was partly received at the cut-off: IMS spreads a cost over the ordered quantity and cannot spread it over only the units received after the cut-off, so it is not copied; a human decides' }
  if (states.includes('received-before-cutoff') && goodsPos.length === 1) return { class: 'report-only', reason: 'the goods PO was fully received before the cut-off: the opening value came from Qoblex and may already include this freight, and a landed-cost link would let a later receipt or cost recalculation spread it over layers anyway, so it is not copied or linked; a human decides' }
  if (goodsPos.length > 1 || states.includes('received-before-cutoff')) return { class: 'report-only', reason: 'freight PO linked to several goods POs (or to a mix of received-before and received-after ones): IMS applies a freight order in full to each, so it would be counted more than once; a human decides' }
  return { class: 'apply-freight-po', reason: 'freight PO created after the cut-off on a goods PO whose goods all arrive after it: copied, linked and spread over the goods IMS receives', freight: plan('revalue', 'spread over the goods received in IMS (all after the cut-off)') }
}

export function classifyPurchasing(snapshot: DeltaSnapshot): DeltaRecord[] {
  const out: DeltaRecord[] = []
  const locName = new Map(snapshot.locations.map((l) => [l.id, l.name]))
  const receiptsByPo = new Map<number, DeltaSnapshot['receipts']>()
  for (const r of snapshot.receipts) receiptsByPo.set(r.poId, [...(receiptsByPo.get(r.poId) ?? []), r])

  const units = snapshot.units ?? []
  for (const po of snapshot.purchaseOrders) {
    const created = after(po.created_at, snapshot.cutoff)
    const updated = after(po.last_updated_at, snapshot.cutoff)
    if (!created && !updated) continue
    const supplier = { id: po.supplier?.id ?? null, name: s(po.supplier?.name) }
    const integration = s(po.sync_summary?.integration_name)
    const fingerprint = createHash('sha256').update(JSON.stringify([po.status, po.currency, po.supplier?.id ?? null, (po.line_items ?? []).map((l) => [l.product_variant?.sku ?? null, l.quantity ?? null, l.price ?? null, l.discount ?? null, ...unitFingerprint(l.quantity_unit, units)])])).digest('hex').slice(0, 16)
    const base = { kind: 'purchase-order' as const, fingerprint, sourceId: String(po.id), number: s(po.number), revision: s(po.last_updated_at) ?? s(po.created_at), supplier, poNumber: s(po.number), currency: s(po.currency), location: po.shipping_location_id != null ? locName.get(po.shipping_location_id) ?? `unknown location ${po.shipping_location_id}` : null, lines: poLines(po, units) }
    const evidence: Record<string, unknown> = { type: po.type ?? null, status: po.status ?? null, receivingStatus: po.receiving_status ?? null, createdAt: po.created_at ?? null, lastUpdatedAt: po.last_updated_at ?? null, integration, hasDropShip: po.drop_ship_order != null, pricesIncludeVat: po.is_tax_inclusive === true, lineCount: (po.line_items ?? []).length, customLineCount: (po.custom_lines ?? []).length }

    // The PO-level verdict is computed FIRST and governs its receipts: a receipt on an excluded or report-only PO is never applied, whatever the loop order.
    const hasPoLines = base.lines.length > 0 && !base.lines.some((l) => l.sku === null || l.quantity === null)
    const priceKnown = base.lines.every((l) => typeof l.cost === 'number' && Number.isFinite(l.cost))
    type Verdict = { class: 'ignore-sale-or-integration' | 'report-only' | 'apply-new-po' | 'apply-freight-po'; reason: string; unrecognised?: boolean }
    let freightExtra: Partial<DeltaRecord> | null = null
    let goodsExtra: Partial<DeltaRecord> | null = null
    let verdict: Verdict | null = null // null: a PO that existed at the cut-off and is not excluded (its receipts may apply to the IMS copy)
    if (isSalesIntegrationName(integration)) verdict = { class: 'ignore-sale-or-integration', reason: 'PO synced from a sales integration (never copied)' }
    else if (po.type === 'DropShipPo' || po.drop_ship_order != null) verdict = { class: 'report-only', reason: 'drop-ship PO raised for a sale order: not copied' }
    else if (po.type === 'FreightPO' && created) {
      const fv = classifyFreight(po, snapshot)
      const freightFingerprint = createHash('sha256').update(JSON.stringify([po.status, po.currency, po.supplier?.id ?? null, (po.custom_lines ?? []).map((l) => [l.name ?? null, l.quantity ?? null, l.price ?? null, l.discount ?? null, l.type ?? null]), linkedGoodsOf(po).map((l) => l.id).sort((a, b) => a - b)])).digest('hex').slice(0, 16)
      const goodsNumbers = fv.freight?.goodsPos.map((g) => g.number) ?? linkedGoodsOf(po).map((l) => l.number)
      verdict = { class: fv.class, reason: fv.reason, ...(fv.unrecognised ? { unrecognised: true } : {}) }
      freightExtra = { kind: 'freight-po' as const, fingerprint: freightFingerprint, lines: [], ...(fv.freight ? { freight: fv.freight } : {}), evidence: { ...evidence, goodsPoNumbers: goodsNumbers, freightMode: fv.freight?.mode ?? null, goodsPoStates: fv.freight?.goodsPos.map((g) => g.state) ?? null } }
    }
    else if (po.type === 'FreightPO') verdict = { class: 'report-only', reason: 'freight PO that existed at the cut-off: costs are not copied' }
    else if (po.type !== 'RegularPO') verdict = { class: 'report-only', unrecognised: true, reason: `unrecognised PO type ${JSON.stringify(po.type ?? null)}` }
    else if (created) {
      if (po.status === 'Draft') verdict = { class: 'report-only', reason: 'draft PO; copied once it is Open' }
      else if (po.status !== 'Open' && po.status !== 'Closed') verdict = { class: 'report-only', unrecognised: true, reason: `unrecognised PO status ${JSON.stringify(po.status ?? null)}` }
      else if (!hasPoLines) verdict = { class: 'report-only', reason: 'PO has no lines or a line has no SKU/quantity' }
      else if (!priceKnown) verdict = { class: 'report-only', reason: 'line price unknown: a PO line has no numeric price, so it is never copied (a missing price is not a zero cost)' }
      else if (po.supplier?.id == null || !base.supplier.name) verdict = { class: 'report-only', reason: 'PO has no supplier' }
      else {
        const cost = orderCost(po)
        const totals = orderTotalCheck(po)
        const checked = { ...evidence, qoblexTotal: orderTotalForeign(po), qoblexTaxTotal: po.tax_total ?? null, totalCheck: totals.kind }
        if (cost.kind === 'refused') verdict = { class: 'report-only', ...(cost.code === 'CustomLineTypeUnknown' ? { unrecognised: true } : {}), reason: `${cost.reason}; the PO is not copied, so enter it in IMS by hand` }
        else {
          const warning = totals.kind === 'differs' ? `. CHECK: Qoblex totals ${totals.total} but its lines and cost lines add to ${totals.read}: something on the order is not copied` : ''
          const unitProblem = base.lines.find((l) => l.unitProblem)?.unitProblem
          const refusal = unitProblem ? `. It will be refused: ${unitProblem}` : ''
          verdict = { class: 'apply-new-po', reason: `PO created after the cut-off (supplier created too if IMS has none of that name)${warning}${refusal}` }
          goodsExtra = { evidence: checked, ...(cost.kind === 'cost' ? { costLine: { amount: Number(cost.amount), description: cost.description, shipping: cost.shipping } } : {}) }
        }
      }
    }

    // Receipts (every PO in the window; a receipt is judged by ITS authorisation time, not the PO's).
    let latestReceiptAt = 0
    for (const r of receiptsByPo.get(po.id) ?? []) {
      const dtl = r.detail
      const authorizedAt = s(dtl?.authorized_at) ?? s(r.summary.received_at)
      if (r.summary.status === 'Draft') {
        out.push({ class: 'report-only', kind: 'goods-receipt', sourceId: String(r.summary.id), number: s(r.summary.number), revision: s(dtl?.created_at), reason: 'draft goods receipt on a PO changed after the cut-off; copied once authorised', evidence: { poNumber: po.number ?? null, status: r.summary.status ?? null }, location: r.summary.location_id != null ? locName.get(r.summary.location_id) ?? null : null, poNumber: s(po.number), lines: dtl ? receiptLines(dtl, po, units) : [] })
        continue
      }
      if (t(authorizedAt) === null) {
        out.push({ class: 'report-only', kind: 'goods-receipt', sourceId: String(r.summary.id), number: s(r.summary.number), revision: null, reason: 'goods receipt has no readable authorisation time, so it cannot be dated against the cut-off; not applied', evidence: { poNumber: po.number ?? null, status: r.summary.status ?? null }, location: r.summary.location_id != null ? locName.get(r.summary.location_id) ?? null : null, poNumber: s(po.number), lines: dtl ? receiptLines(dtl, po, units) : [] })
        continue
      }
      if (!after(authorizedAt, snapshot.cutoff)) continue
      latestReceiptAt = Math.max(latestReceiptAt, t(authorizedAt) ?? 0)
      const rEvidence = { poNumber: po.number ?? null, poId: po.id, status: dtl?.status ?? r.summary.status ?? null, authorizedAt, locationId: r.summary.location_id ?? null, comments: null }
      const rBase = { kind: 'goods-receipt' as const, sourceId: String(r.summary.id), number: s(r.summary.number), revision: authorizedAt, location: r.summary.location_id != null ? locName.get(r.summary.location_id) ?? `unknown location ${r.summary.location_id}` : null, poNumber: s(po.number), supplier, currency: s(po.currency), lines: dtl ? receiptLines(dtl, po, units) : [] }
      if (verdict?.class === 'ignore-sale-or-integration') { out.push({ ...rBase, class: 'ignore-sale-or-integration', reason: 'goods receipt on a PO synced from a sales integration', evidence: { ...rEvidence, integration } }); continue }
      if (verdict && verdict.class !== 'apply-new-po' && verdict.class !== 'apply-freight-po') { out.push({ ...rBase, class: 'report-only', ...(verdict.unrecognised ? { unrecognised: true } : {}), reason: `goods receipt on a PO that is report-only (${verdict.reason}); not applied`, evidence: { ...rEvidence, poVerdict: verdict.reason } }); continue }
      if (!dtl) { out.push({ ...rBase, class: 'report-only', reason: 'goods receipt detail was not read', evidence: rEvidence }); continue }
      if (dtl.status !== 'Authorized') { out.push({ ...rBase, class: 'report-only', unrecognised: true, reason: `unrecognised goods receipt status ${JSON.stringify(dtl.status ?? null)}`, evidence: rEvidence }); continue }
      if (rBase.lines.length === 0 || rBase.lines.some((l) => l.sku === null || l.quantity === null)) { out.push({ ...rBase, class: 'report-only', reason: 'goods receipt has no lines or a line has no SKU/quantity', evidence: rEvidence }); continue }
      const unitProblem = rBase.lines.find((l) => l.unitProblem)?.unitProblem
      const reason = created ? 'goods receipt authorised after the cut-off on a PO created after the cut-off' : 'goods receipt authorised after the cut-off on a PO that existed at the cut-off'
      out.push({ ...rBase, class: 'apply-receipt', reason: unitProblem ? `${reason}. It will be refused: ${unitProblem}` : reason, evidence: rEvidence })
    }

    for (const sr of po.supplier_returns ?? []) {
      out.push({ class: 'report-only', kind: 'supplier-return', sourceId: String(sr.id ?? ''), number: s(sr.number), revision: s(po.last_updated_at), reason: 'supplier return: never written automatically', evidence: { poNumber: po.number ?? null, status: sr.status ?? null }, poNumber: s(po.number), supplier, lines: [] })
    }

    if (verdict) { out.push({ ...base, ...verdict, evidence, ...(freightExtra ?? {}), ...(goodsExtra ?? {}) } as DeltaRecord); continue }
    {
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
