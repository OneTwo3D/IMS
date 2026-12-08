/**
 * AN ORDER EDITED IN WOOCOMMERCE AFTER IMPORT IS SURFACED, NOT DROPPED (o3d-hqvrp.84).
 *
 * The update path of `importWcOrder` refreshes addresses, notes and paid state and never rebuilds an order's
 * lines or total (allocation, the warehouse push and the invoice were all built from them). Re-syncing an edit
 * is a design question of its own: allocations, shipments, the posted invoice and the warehouse order all hang
 * off the lines. What was missing was any TRACE: a swapped size, an added item or a changed quantity left no
 * activity row, exception or review state, and IMS went on shipping and invoicing the original content.
 *
 * So the safe minimum: every delivery for a held order compares the payload's goods lines (WooCommerce line
 * id and quantity) and total with what IMS holds. A difference is written as ONE open row per order under
 * Sync > Exceptions (and one WARNING in the order's activity), replaced when the difference changes and
 * deleted when the order agrees again. Nothing about the order is changed: an operator decides.
 *
 * The row lives in `shopping_sync_logs` with its own `recordKind` and its own `entityType`, so none of the
 * other row families' predicates (refund park, held invoice, admission refusal) can select it.
 */

import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { currencyMinorUnits, toDecimal } from '@/lib/domain/math/decimal'
import type { WcFullOrder } from './types'
import { parseWcGmtInstant } from './pre-cutover-order-read'
import { WC_ORDER_EDIT_DRIFT_ENTITY_TYPE, WC_ORDER_EDIT_DRIFT_RECORD_KIND } from '@/lib/domain/sales/wc-sync-row-families'

export { WC_ORDER_EDIT_DRIFT_RECORD_KIND, WC_ORDER_EDIT_DRIFT_ENTITY_TYPE }
/** The order lock can be held by an allocation, posting or paid-transition writer: wait for it (Prisma's 2 s / 5 s defaults are too short for that). */
const DRIFT_LOCK_WAIT_MS = 15_000
const DRIFT_TX_TIMEOUT_MS = 20_000
export const WC_ORDER_EDIT_DRIFT_ACTION = 'wc_order_edited_after_import'

export type WcLineBaseline = { totalForeign: number; lines: Array<{ externalLineItemId: number | null; qty: number; sku: string | null }> }

/** The stored baseline, or null when absent or unreadable (an unreadable baseline compares against the lines, never silences). */
export function parseWcLineBaseline(value: unknown): WcLineBaseline | null {
  const v = value as { totalForeign?: unknown; lines?: unknown } | null
  if (!v || typeof v.totalForeign !== 'number' || !Array.isArray(v.lines)) return null
  return { totalForeign: v.totalForeign, lines: (v.lines as Array<{ externalLineItemId?: unknown; qty?: unknown; sku?: unknown }>).map((l) => ({ externalLineItemId: typeof l.externalLineItemId === 'number' ? l.externalLineItemId : null, qty: Number(l.qty), sku: typeof l.sku === 'string' ? l.sku : null })) }
}

/** Selects the open edit-drift rows. The ONLY place this family is selected. */
export function wcOrderEditDriftWhere() {
  return {
    connector: 'woocommerce',
    direction: 'FROM_CONNECTOR' as const,
    entityType: WC_ORDER_EDIT_DRIFT_ENTITY_TYPE,
    recordKind: WC_ORDER_EDIT_DRIFT_RECORD_KIND,
    status: 'QUARANTINED' as const,
  }
}

export type StoredOrderForDrift = {
  currency: string
  totalForeign: unknown
  lines: ReadonlyArray<{ externalLineItemId: number | null; qty: unknown; sku: string | null }>
}

/**
 * The differences between the payload and the stored order, as stable sentences (empty = they agree).
 * Goods lines only (a line with a WooCommerce line id); fee lines carry none and are compared through the total.
 * A payload without a readable `line_items` array or `total` states nothing, so nothing is compared for it.
 */
export function detectWcOrderEditDrift(wcOrder: Pick<WcFullOrder, 'line_items' | 'total'>, stored: StoredOrderForDrift, options: { ignoreTotal?: boolean } = {}): string[] {
  const differences: string[] = []

  if (Array.isArray(wcOrder.line_items)) {
    const wc = new Map<number, { qty: number; sku: string }>()
    for (const item of wcOrder.line_items as Array<{ id?: unknown; quantity?: unknown; sku?: unknown }>) {
      if (typeof item?.id !== 'number' || typeof item.quantity !== 'number') continue
      const prior = wc.get(item.id)
      wc.set(item.id, { qty: (prior?.qty ?? 0) + item.quantity, sku: typeof item.sku === 'string' ? item.sku : (prior?.sku ?? '') })
    }
    const ims = new Map<number, { qty: number; sku: string }>()
    for (const line of stored.lines) {
      if (line.externalLineItemId === null || line.externalLineItemId === undefined) continue
      const prior = ims.get(line.externalLineItemId)
      ims.set(line.externalLineItemId, { qty: (prior?.qty ?? 0) + Number(line.qty), sku: line.sku ?? prior?.sku ?? '' })
    }
    for (const [id, line] of [...wc].sort((a, b) => a[0] - b[0])) {
      const held = ims.get(id)
      if (!held) differences.push(`WooCommerce line ${id}${line.sku ? ` (${line.sku})` : ''} x ${line.qty} is not on the IMS order`)
      else {
        if (held.sku.trim() !== '' && line.sku.trim() !== '' && held.sku.trim().toLowerCase() !== line.sku.trim().toLowerCase()) {
        // The same WooCommerce line id, a different product or variation (quantity and total may be unchanged). The SKU is the
        // identity IMS stores for the line; the product and variation ids are not stored, so they cannot be compared.
        differences.push(`WooCommerce line ${id} is now ${line.sku}; IMS holds ${held.sku}`)
        }
        if (held.qty !== line.qty) differences.push(`WooCommerce line ${id}${line.sku ? ` (${line.sku})` : ''} is x ${line.qty}; IMS holds x ${held.qty}`)
      }
    }
    for (const [id, line] of [...ims].sort((a, b) => a[0] - b[0])) {
      if (!wc.has(id)) differences.push(`IMS line ${id}${line.sku ? ` (${line.sku})` : ''} x ${line.qty} is no longer on the WooCommerce order`)
    }
  }

  if (!options.ignoreTotal && wcOrder.total !== undefined && wcOrder.total !== null && String(wcOrder.total).trim() !== '') {
    try {
      const dp = currencyMinorUnits(stored.currency)
      const wcTotal = toDecimal(wcOrder.total).toFixed(dp)
      const imsTotal = toDecimal(stored.totalForeign as never).toFixed(dp)
      if (wcTotal !== imsTotal) differences.push(`WooCommerce total is ${wcTotal}; IMS holds ${imsTotal} (${stored.currency})`)
    } catch {
      // an unreadable total is no evidence of an edit
    }
  }
  return differences
}

/**
 * Compare and record. Idempotent: the same difference seen on a redelivery refreshes the row's age (so retention does not
 * expire a live exception) and writes nothing else; a changed difference replaces the row and notes it once; agreement clears it.
 * Best effort by design: a failure here is logged and never fails the delivery whose real work already committed.
 */
/** `ignoreTotal`: the total (and currency) disagreement of a paid delivery is already carried by the paid-block obligation row; lines are still compared. */
export async function surfaceWcOrderEditDrift(orderId: string, wcOrder: WcFullOrder, options: { ignoreTotal?: boolean } = {}): Promise<void> {
  try {
    const incomingAt = parseWcGmtInstant(wcOrder.date_modified_gmt)
    const rowWhere = { ...wcOrderEditDriftWhere(), entityId: orderId }
    // Read, compare and write under the order row lock (the same lock the completion-refusal raise and settle paths take), so two deliveries of one order cannot interleave
    // between reading the open row and replacing or clearing it.
    const attempt = () => db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${orderId} FOR UPDATE`
      const stored = await tx.salesOrder.findUnique({
        where: { id: orderId },
        select: { currency: true, totalForeign: true, externalOrderNumber: true, wcLineBaseline: true, lines: { select: { externalLineItemId: true, qty: true, sku: true } } },
      })
      if (!stored) return null
      // An order whose LINES an operator edited in IMS (owner-ruled desync) is expected to differ from WooCommerce's copy, so it is compared against the baseline taken at that edit (what the store held), not against the edited lines:
      // the IMS edit raises nothing, and a later change made in WooCommerce still does. An order with no baseline (never line-edited, including an address or notes edit) is compared with its lines as before.
      const baseline = parseWcLineBaseline(stored.wcLineBaseline)
      const differences = detectWcOrderEditDrift(wcOrder, baseline ? { currency: stored.currency, totalForeign: baseline.totalForeign, lines: baseline.lines } : stored, options)
      const existing = await tx.shoppingSyncLog.findFirst({ where: rowWhere, select: { id: true, payload: true } })
      // FENCED by the store's modification time: an open row carries the time of the payload that raised it, and only a payload at least that new may replace or clear it
      // (an inbox retry of an OLDER event must not undo what a NEWER edit raised). A payload with no readable time never replaces or clears a row that is there (fail closed);
      // a legacy row with no stored time is replaced or cleared by any dated payload, as before.
      const existingAtRaw = (existing?.payload as { wcModifiedAt?: unknown } | null)?.wcModifiedAt
      const existingAt = typeof existingAtRaw === 'string' ? parseWcGmtInstant(existingAtRaw) : null
      if (existing) {
        if (existingAt && (!incomingAt || incomingAt < existingAt)) return null
        // date_modified_gmt has one-second precision: an AGREEING payload from the very second the row was raised may be the older of two saves in that second, so only a strictly newer one clears.
        if (existingAt && differences.length === 0 && incomingAt && incomingAt.getTime() === existingAt.getTime()) return null
        if (!existingAt && differences.length === 0 && !incomingAt) return null
      }
      if (differences.length === 0) {
        if (existing) await tx.shoppingSyncLog.deleteMany({ where: rowWhere })
        return null
      }
      const fingerprint = JSON.stringify(differences)
      if (existing && (existing.payload as { fingerprint?: string } | null)?.fingerprint === fingerprint) {
        // Same difference: refresh the age and, if this payload is newer than the stored time, the time too.
        const keepAt = incomingAt && (!existingAt || incomingAt > existingAt) ? incomingAt : existingAt
        await tx.shoppingSyncLog.update({ where: { id: existing.id }, data: { createdAt: new Date(), payload: { fingerprint, differences, ...(keepAt ? { wcModifiedAt: keepAt.toISOString() } : {}) } } })
        return null
      }
      const summary = `Edited in WooCommerce after import: ${differences.join('; ')}`
      await tx.shoppingSyncLog.deleteMany({ where: rowWhere })
      await tx.shoppingSyncLog.create({
        data: {
          connector: 'woocommerce',
          direction: 'FROM_CONNECTOR',
          status: 'QUARANTINED',
          entityType: WC_ORDER_EDIT_DRIFT_ENTITY_TYPE,
          recordKind: WC_ORDER_EDIT_DRIFT_RECORD_KIND,
          entityId: orderId,
          externalId: String(wcOrder.id),
          errorMessage: summary,
          payload: { fingerprint, differences, ...(incomingAt ? { wcModifiedAt: incomingAt.toISOString() } : {}) },
        },
      })
      return { summary, differences }
    }, { maxWait: DRIFT_LOCK_WAIT_MS, timeout: DRIFT_TX_TIMEOUT_MS })
    // One retry: the usual failure is the order lock held by another writer past the wait, which a second try mostly clears.
    const recorded = await attempt().catch(async (first) => {
      console.error('wc_order_edit_drift: transaction failed, retrying once', { orderId, error: first instanceof Error ? first.constructor.name : typeof first })
      return attempt()
    })
    if (!recorded) return
    const { summary, differences } = recorded
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: WC_ORDER_EDIT_DRIFT_ACTION,
      tag: 'sync',
      level: 'WARNING',
      description: `WooCommerce order ${wcOrder.number} no longer matches the order IMS holds. IMS does not rewrite an imported order's lines or total, so it keeps allocating, pushing and invoicing the original content until an operator decides (listed under Sync > Exceptions). ${summary}`,
      metadata: { connector: 'woocommerce', externalOrderId: String(wcOrder.id), differences },
      resolveUser: false,
    })
  } catch (e) {
    // Best effort by design (the delivery's real work already committed, and the caller has no retry channel for this step): never silent, so an unsurfaced edit is traceable to its order.
    console.error('wc_order_edit_drift: could not record; the edit is not surfaced until a later delivery of this order', { orderId, error: e instanceof Error ? e.constructor.name : typeof e })
  }
}
