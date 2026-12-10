/**
 * WooCommerce orders that HOLD stock in the store but are not (yet) reserved in IMS.
 *
 * WHY. The stock push writes an ABSOLUTE `stock_quantity` = quantity - reservedQty. Reservations
 * exist only for orders IMS has imported and allocated. WooCommerce core, though, lowers stock
 * when an order enters `on-hold` (BACS / cheque) as well as `processing`. IMS imports only the
 * operator's selected statuses (default `processing`), and an order can also be imported late or
 * refused (tax block, FX queue, store-credit refusal, admission refusal row). For every such order
 * the store has already taken the units off, IMS has not, and an absolute push puts them back:
 * the next customer can buy stock that does not exist.
 *
 * THE RULE (cannot oversell). Before a push, read the store's `on-hold` and `processing` orders
 * (walked to the end: a short page proves it) and, per order, work out what IMS does NOT hold:
 *   - an order IMS has not imported: every line unit;
 *   - an order IMS HAS imported (a ShoppingOrderLink exists): a link does not prove stock is
 *     reserved, because the importer tolerates no or partial allocation. For each product the order
 *     needs (a KIT line is expanded into its components, recursively, because a kit's WooCommerce
 *     stock is derived from them), subtract what IMS holds against the order for that product
 *     (the larger of its OrderAllocation rows, which are kept after dispatch, and its shipped
 *     ShipmentLine quantity) and keep the unallocated remainder.
 * The remainders are treated as extra reservations against those products.
 *
 * A line IMS cannot resolve (a variation id that matches no IMS product by variation id or SKU is
 * NEVER charged to its parent: the parent is VARIABLE and not stocked) makes the variations of that
 * parent `blocked`: they are not pushed this run, everything else is.
 *
 * COMPLETED ORDERS. WooCommerce also reduces stock for `completed` orders, and the default import
 * filter is `processing` only, so an unimported completed order would be given back too. Completed
 * orders are read as well, bounded by a window: modified since the order-sweep cursor
 * (the older of last_wc_order_sync_at / last_wc_order_reconcile_at) minus WC_COMPLETED_OVERLAP_MS.
 * Older completed orders have been imported or are covered by the reconcile. The same rule applies
 * (unimported: in full; imported: unallocated remainder). If EITHER cursor is missing the window
 * cannot be bounded, so completed orders are read EXHAUSTIVELY (no modified_after) under the same
 * completeness proof. A store whose completed history exceeds the walk ceiling, or whose total cannot
 * be proven, is then reported `incomplete` and only forced-zero pushes go out, which is the safe answer.
 * This is deliberate: an install that never runs a reconcile sweep (poll mode) would otherwise either
 * be blocked from positive pushes forever or push on an unproven picture.
 *
 * THE COVERED-HISTORY BOUNDARY (poll mode). An exhaustive completed read that is PROVEN complete AND finds every completed order
 * fully accounted for (imported, nothing unallocated, no unresolved line) proves that all completed history older than the walk's
 * start is settled. That instant is returned as `completedHistoryCoveredAtMs`; the caller persists it, and later runs bound the
 * completed read by it (minus the overlap) when a sweep cursor is missing, instead of rereading the store's whole history on
 * every push. A walk that is incomplete, or that found a completed order IMS does not hold, never sets it, so a boundary exists only
 * once it is proven and positive pushes stay disabled until then.
 *
 * COMPLETENESS. A numbered-page walk over a live result can leave holes (an order changing status
 * mid-walk shifts every later page). The WooCommerce REST orders endpoint has no id cursor, so each
 * walk is ordered by id ascending and PROVEN: ids must be strictly ascending, the collected count
 * must equal the `X-WP-Total` read with page 1, and a count read AFTER the walk must still match.
 * Anything else (a missing header, a changed total, a repeated or out-of-order id, or the page
 * ceiling WC_HELD_ORDERS_MAX_PAGES = 10,000 orders) marks the picture `incomplete`: unread orders
 * could name any product, so no positive quantity can be proven safe. The caller then pushes only
 * forced-zero products (0 can never oversell) and reports it; the next run retries.
 *
 * WHEN THE ORDER DATA CANNOT BE TRUSTED (the read fails, an unreadable page, more pages than the
 * walk allows) the loader reports `ok: false` and the caller pushes NOTHING for the run. Skipping is
 * the only choice that cannot oversell: any quantity IMS wrote could erase a decrement it cannot
 * see, while leaving WooCommerce's own figure untouched can never be stale-high because of this
 * code. The run is reported as an error, so the queue retries and the daily reconcile covers it.
 *
 * WHEN THE DATA IS STALE rather than missing (an order moved to `completed` or `cancelled` in the
 * moment between the read and the push) the error is on the safe side: a cancelled order's units
 * are held back for one cycle (under-push, corrected by the next push), never given away.
 *
 * Deliberately conservative: WooCommerce does not expose whether it actually reduced stock for an
 * order (the `_order_stock_reduced` meta is private), so every unimported on-hold/processing line
 * is assumed reduced. Over-holding self-corrects once IMS imports the order; under-holding
 * oversells.
 *
 * Pure parts are exported for tests; the loader takes its I/O as arguments so it runs offline.
 */

import type { WcFullOrder } from './types'

/** The statuses in which WooCommerce core holds stock (wc_maybe_reduce_stock_levels). */
export const WC_STOCK_HOLDING_ORDER_STATUSES = ['on-hold', 'processing'] as const

/** Setting key: the persisted covered-history boundary (ISO instant), see THE COVERED-HISTORY BOUNDARY. */
export const WC_COMPLETED_HISTORY_COVERED_KEY = 'wc_completed_history_covered_at'

/**
 * Setting key: when the last transaction reset began (ISO). The reset deletes the IMS orders and allocations that justified any
 * covered-history boundary, so a boundary whose walk started before it is void; the reset sets this BEFORE it deletes and never clears it.
 */
export const WC_ORDER_RESET_MARKER_KEY = 'wc_order_reset_at'

/**
 * DIRTY ORDERS (see stock-dirty-orders.ts): orders whose IMS allocation was released, reduced or deleted. Whatever the boundary says, EVERY one
 * is charged on every run like an unimported completed order, from one of two sources:
 *   - live: fetched from WooCommerce by id (`include`, WC_DIRTY_FETCH_BATCH per request), and then remembered on the entry (its line quantities
 *     and status) by the caller;
 *   - the remembered snapshot of an earlier live read, for the rest. At most WC_DIRTY_MAX_FETCH_PER_RUN orders are fetched per run, the caller
 *     orders entries never-fetched first and then least recently fetched, so a large persistent set is refreshed in a rotating slice and
 *     never blocks: only an entry with NO snapshot yet that this run could not fetch (error, not returned, over budget) makes the picture
 *     incomplete (its units are unknown), and the next run fetches those first, so it always progresses.
 * A refresh that fails keeps charging the snapshot (never less than the last proven picture). An entry is SETTLED (the caller may clear it) only
 * when WooCommerce no longer holds the order, or IMS accounts for it again.
 */
export const WC_DIRTY_FETCH_BATCH = 100
export const WC_DIRTY_MAX_FETCH_PER_RUN = 500

export const WC_HELD_ORDERS_PAGE_SIZE = 100
/** Safety ceiling only; the walk normally ends on a short page. */
export const WC_HELD_ORDERS_MAX_PAGES = 100

/**
 * Setting key: when an UNBOUNDED completed read last came back incomplete (page ceiling, unprovable total, churn), bound to the connection
 * generation like the boundary. While it is fresh, later pushes do NOT repeat the 100-page read: they report the same incomplete (forced-zero
 * only) picture without it, which is the answer the repeat would have given. See THE RETRY THROTTLE.
 */
export const WC_COMPLETED_FULL_READ_INCOMPLETE_KEY = 'wc_completed_full_read_incomplete_at'
/** How long an incomplete unbounded completed read is reused before the full read is tried again. */
export const WC_COMPLETED_FULL_READ_RETRY_MS = 6 * 60 * 60 * 1000

/** The stored form of the incomplete-read marker. */
export function encodeIncompleteFullReadMarker(atMs: number, settingsVersion: string): string {
  return JSON.stringify({ at: new Date(atMs).toISOString(), v: settingsVersion })
}

/** True when a marker of THIS connection generation is younger than the retry interval (and not from the future: an unreadable or future marker throttles nothing). */
export function incompleteFullReadIsFresh(raw: string | null | undefined, currentSettingsVersion: string, nowMs: number): boolean {
  if (!raw) return false
  try {
    const v = JSON.parse(raw) as { at?: unknown; v?: unknown }
    if (typeof v.at !== 'string' || typeof v.v !== 'string' || v.v !== currentSettingsVersion) return false
    const at = Date.parse(v.at)
    return !Number.isNaN(at) && at <= nowMs && nowMs - at < WC_COMPLETED_FULL_READ_RETRY_MS
  } catch {
    return false
  }
}

/** A completed order modified this long before the sweep cursor is still read (the sweep overlaps its own cursor). */
export const WC_COMPLETED_OVERLAP_MS = 24 * 60 * 60 * 1000

const KIT_EXPANSION_MAX_DEPTH = 8

/**
 * The `modified_after` for the completed-order read, from the two sweep cursors, or null when it cannot be bounded.
 * The OLDER cursor is used: completed orders are only proven imported by the sweep that includes them (the reconcile).
 */
export function completedOrdersModifiedAfter(
  syncCursor: string | null | undefined,
  reconcileCursor: string | null | undefined,
  /** The persisted covered-history boundary (see THE COVERED-HISTORY BOUNDARY); used only when the sweep cursors cannot bound the read. */
  coveredHistoryAt?: string | null,
): string | null {
  const parse = (v: string | null | undefined): number | null => {
    if (!v) return null
    const t = Date.parse(v)
    return Number.isNaN(t) ? null : t
  }
  const sync = parse(syncCursor)
  const reconcile = parse(reconcileCursor)
  // A MISSING reconcile cursor is NOT "no reconcile needed": completed orders are proven imported only by the reconcile sweep, so
  // without it nothing says an older completed order was ever imported. Falling back to the poll cursor alone read just the last
  // day yet reported a complete picture (o3d-hqvrp.362). It is unbounded instead; the caller reads completed orders exhaustively.
  if (sync === null || reconcile === null) {
    const covered = parse(coveredHistoryAt)
    return covered === null ? null : new Date(covered - WC_COMPLETED_OVERLAP_MS).toISOString()
  }
  const oldest = Math.min(sync, reconcile)
  return new Date(oldest - WC_COMPLETED_OVERLAP_MS).toISOString()
}

/** The stored form of the boundary: the instant, bound to the connection generation (`wc_settings_version`) it was proven under. */
export function encodeCoveredHistoryBoundary(atMs: number, settingsVersion: string, baselineMs: number | null = null): string {
  // `b` is the stock baseline the proof was made under (null = none): the proof exempted orders completed before it, so it stands only while the baseline is unchanged.
  return JSON.stringify({ at: new Date(atMs).toISOString(), v: settingsVersion, b: baselineMs })
}

/**
 * The boundary to TRUST, or null: it must parse, carry the CURRENT connection generation (a rebind or cache reset bumps it), and its
 * walk must have started no earlier than the last transaction reset (which deleted the orders it relied on). Anything else is exhaustive.
 */
export function trustedCoveredHistoryBoundary(
  raw: string | null | undefined,
  currentSettingsVersion: string,
  resetMarker: string | null | undefined,
  /** The CURRENT trusted stock baseline (epoch ms) or null; a boundary proven under any other baseline, moved earlier or later, is not trusted. */
  currentBaselineMs: number | null = null,
): string | null {
  if (!raw) return null
  let at: string
  try {
    const v = JSON.parse(raw) as { at?: unknown; v?: unknown; b?: unknown }
    if (typeof v.at !== 'string' || typeof v.v !== 'string' || v.v !== currentSettingsVersion) return null
    if ((typeof v.b === 'number' ? v.b : null) !== currentBaselineMs) return null
    at = v.at
  } catch {
    return null
  }
  const atMs = Date.parse(at)
  if (Number.isNaN(atMs)) return null
  if (resetMarker) {
    const resetMs = Date.parse(resetMarker)
    // An unreadable marker means a reset happened that cannot be dated: trust nothing.
    if (Number.isNaN(resetMs) || atMs < resetMs) return null
  }
  return at
}

/** Setting key: the operator's STOCK BASELINE (see BASELINE-COVERED COMPLETED ORDERS), stored with the connection generation it was set under. */
export const WC_STOCK_BASELINE_KEY = 'wc_stock_baseline_at'

/** The stored form of the stock baseline: the instant, bound to the connection generation (a rebind has no baseline until it is set again). */
export function encodeStockBaseline(atMs: number, settingsVersion: string): string {
  return JSON.stringify({ at: new Date(atMs).toISOString(), v: settingsVersion })
}

/** The baseline (epoch ms) to TRUST, or null: it must parse and carry the CURRENT connection generation. Unset or anything else means no exemption. */
export function trustedStockBaselineMs(raw: string | null | undefined, currentSettingsVersion: string): number | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as { at?: unknown; v?: unknown }
    if (typeof v.at !== 'string' || typeof v.v !== 'string' || v.v !== currentSettingsVersion) return null
    const at = Date.parse(v.at)
    return Number.isNaN(at) ? null : at
  } catch {
    return null
  }
}

/**
 * BASELINE-COVERED COMPLETED ORDERS. The boundary needs every completed order accounted for, but `completed` is not in the default import
 * filter, so a store that never imports completed orders could never prove one. The operator may record a STOCK BASELINE: the moment IMS
 * on-hand was counted/opened for this store. IMS on-hand drops only when an order ships, so an order the store COMPLETED before that moment
 * had already left the shelf when IMS counted it: IMS cannot give those units back. A completed order IMS never imported whose
 * `date_completed_gmt` is strictly before the baseline therefore does not stop the boundary. (Creation date is NOT used: an order created
 * early but completed after the count is still on the shelf in IMS.) It is still CHARGED on the run that reads it. A missing or unreadable
 * `date_completed_gmt`, an imported order with an unallocated remainder, and a store with no baseline all still block, exactly as before.
 */
function isBaselineCoveredOrder(order: WcFullOrder, isImported: boolean, baselineMs: number | null): boolean {
  if (isImported || baselineMs === null) return false
  const raw = (order as { date_completed_gmt?: unknown }).date_completed_gmt
  if (typeof raw !== 'string' || raw === '') return false
  const completed = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(raw) ? raw : `${raw}Z`)
  return !Number.isNaN(completed) && completed < baselineMs
}

export type HeldLine = { productId: number; variationId: number; sku: string; quantity: number }

export type HeldProductRef = {
  id: string
  sku: string
  type: string
  externalProductId: number | null
  components: { componentId: string; qty: number }[]
}

/** What a dirty entry remembers of its WooCommerce order: the status and the line quantities, as last read live. */
export type DirtyOrderSnapshot = { wcOrderId: string; status: string; lines: HeldLine[] }
/** A dirty entry as the loader receives it, in the order it should be refreshed; `snapshot` is null when it was never read live. */
export type DirtyOrderInput = { wcOrderId: string; snapshot: { status: string; lines: HeldLine[] } | null; /** True once a by-id read confirmed WooCommerce no longer has the order (stock-dirty-orders.ts); it is not asked again. */ deletedConfirmed?: boolean }

export type WcHeldUnitsResult =
  | {
      ok: true
      heldByProduct: Map<string, number>
      /** IMS products that must not be pushed this run (an order line naming them could not be resolved). */
      blockedProductIds: Set<string>
      /** The picture is not proven complete (see COMPLETENESS): only forced-zero pushes are safe. */
      incomplete: boolean
      incompleteReasons: string[]
      ordersConsidered: number
      /**
       * Set only when this run read ALL completed orders, proved that read complete, and found every one fully accounted for in IMS:
       * completed history older than this instant (epoch ms, the walk's start) is settled and later runs may bound their read by it.
       */
      completedHistoryCoveredAtMs: number | null
      /** This run made an unbounded completed read and could not prove it complete: the caller records it so the next pushes do not repeat it at once. */
      unboundedReadIncomplete: boolean
      /** This run made an unbounded completed read and proved it complete: the caller clears the incomplete-read record. */
      unboundedReadComplete: boolean
      /** The dirty WooCommerce order ids (see DIRTY ORDERS) this run re-checked and found settled; the caller clears exactly these entries. */
      settledDirtyWcOrderIds: string[]
      /** Dirty orders read live this run and still held: what the caller remembers on the entry (see DIRTY ORDERS). */
      refreshedDirty: DirtyOrderSnapshot[]
      /**
       * Dirty orders WooCommerce answered a by-id read for with "no such order" (a confirmed 404, never a timeout or 5xx). The caller RECORDS this
       * on the entry so an operator can confirm the deletion; the entry is NOT settled and keeps holding positive pushes until they do.
       */
      deletedConfirmedDirty: string[]
      /** Flagged entries WooCommerce returned live this run: the caller clears the flag (the order exists after all). */
      deletedFlagClearedDirty: string[]
      /** Entries asked by id this run without a confirmed 404 (trashed, failed read): the caller stamps them checked so the budget rotates. */
      byIdAskedDirty: string[]
    }
  | { ok: false; reason: string }

export type WcHeldUnitsDeps = {
  /** One page of `/orders` with these query params; `totalItems` is the X-WP-Total header, null when absent. */
  fetchOrdersPage: (params: Record<string, string>) => Promise<{ data: unknown; error?: string; totalItems?: number | null }>
  /**
   * For these WooCommerce order ids, the orders IMS holds: key present = imported; value = what IMS holds against
   * the order per product (max of allocated and shipped quantity; empty when nothing is allocated).
   */
  findImportedOrders: (externalOrderIds: string[]) => Promise<Map<string, Map<string, number>>>
  /** The IMS products behind these WooCommerce ids (product or variation) or SKUs, PLUS every kit component they reach, nested kits included. */
  findProducts: (externalIds: number[], skus: string[]) => Promise<HeldProductRef[]>
  /** IMS product ids of the variations (children) of these WooCommerce parent product ids. */
  findVariationIdsByParentExternalId: (parentExternalIds: number[]) => Promise<string[]>
  /**
   * One order by id (`/orders/{id}`), used only for a dirty order the `include` read did not return. `notFound` is true ONLY for the store's
   * explicit "no such order" answer (HTTP 404 carrying the order-id error code); every other failure, a timeout, a 5xx, a 404 from a missing
   * route, is `error` with `notFound` false. Optional: without it nothing is ever confirmed deleted.
   */
  fetchOrderById?: (wcOrderId: string) => Promise<{ data?: unknown; error?: string; notFound?: boolean }>
}

/** By-id confirmations per run: the entries it asks about are only those the list read did not return, and a flagged one is never asked again. */
export const WC_DIRTY_MAX_CONFIRM_PER_RUN = 25

function toLines(order: WcFullOrder): HeldLine[] | null {
  if (!Array.isArray(order.line_items)) return null
  const lines: HeldLine[] = []
  for (const item of order.line_items) {
    const quantity = Number(item.quantity)
    if (!Number.isFinite(quantity)) return null
    if (quantity <= 0) continue
    lines.push({
      productId: Number(item.product_id) || 0,
      variationId: Number(item.variation_id) || 0,
      sku: typeof item.sku === 'string' ? item.sku.trim() : '',
      quantity,
    })
  }
  return lines
}

/**
 * Pure: turn order lines into per-IMS-product units. KIT lines expand into their components
 * (nested kits included); a kit itself is never charged, its stock is derived.
 *
 * Matching: a line with a variation id matches the variation id, then the SKU, and NEVER falls
 * back to its (VARIABLE) parent; no match makes the line `unresolved`. A plain line matches the
 * product id, then the SKU; a plain line matching nothing is not an IMS product and is ignored.
 */
export function aggregateHeldUnits(
  lines: HeldLine[],
  products: HeldProductRef[],
): { held: Map<string, number>; unresolvedLines: HeldLine[] } {
  const byId = new Map<string, HeldProductRef>(products.map((p) => [p.id, p]))
  const byExternal = new Map<number, HeldProductRef>()
  const bySku = new Map<string, HeldProductRef>()
  for (const p of products) {
    if (p.externalProductId != null) byExternal.set(p.externalProductId, p)
    if (p.sku) bySku.set(p.sku, p)
  }
  const held = new Map<string, number>()
  const unresolvedLines: HeldLine[] = []
  const charge = (product: HeldProductRef, qty: number, depth: number, trail: Set<string>): void => {
    if (product.type === 'KIT') {
      // A cycle or absurd nesting cannot be resolved here; availability flags it separately.
      if (depth >= KIT_EXPANSION_MAX_DEPTH || trail.has(product.id)) return
      const next = new Set(trail).add(product.id)
      for (const c of product.components) {
        const component = byId.get(c.componentId)
        if (component) charge(component, qty * Number(c.qty), depth + 1, next)
        else held.set(c.componentId, (held.get(c.componentId) ?? 0) + qty * Number(c.qty))
      }
      return
    }
    held.set(product.id, (held.get(product.id) ?? 0) + qty)
  }
  for (const line of lines) {
    let product: HeldProductRef | undefined
    if (line.variationId) {
      product = byExternal.get(line.variationId) ?? (line.sku ? bySku.get(line.sku) : undefined)
      if (!product || product.type === 'VARIABLE') {
        unresolvedLines.push(line)
        continue
      }
    } else {
      product = (line.productId ? byExternal.get(line.productId) : undefined) ?? (line.sku ? bySku.get(line.sku) : undefined)
      if (!product) continue
      if (product.type === 'VARIABLE') {
        unresolvedLines.push(line)
        continue
      }
    }
    charge(product, line.quantity, 0, new Set())
  }
  return { held, unresolvedLines }
}

/** Pure: what is left of `demand` once what IMS holds against the order is taken off, per product. */
export function unallocatedRemainder(
  demand: ReadonlyMap<string, number>,
  coverage: ReadonlyMap<string, number> | undefined,
): Map<string, number> {
  const out = new Map<string, number>()
  for (const [productId, qty] of demand) {
    const rest = qty - (coverage?.get(productId) ?? 0)
    if (rest > 1e-9) out.set(productId, rest)
  }
  return out
}

type WalkResult = { orders: WcFullOrder[]; fatal?: string; incompleteReasons: string[]; startedAtMs: number }

/** Clock-skew margin for the churn probe: orders modified this long before the walk began also count as changed. */
export const WC_WALK_CHURN_MARGIN_MS = 60 * 1000

/** Walk one filtered, id-ascending result to its end and PROVE it complete (see COMPLETENESS). */
async function walkOrders(deps: WcHeldUnitsDeps, label: string, filter: Record<string, string>, opts: { churnProbe?: boolean } = {}): Promise<WalkResult> {
  const startedAtMs = Date.now()
  const orders: WcFullOrder[] = []
  const reasons: string[] = []
  const base = { ...filter, orderby: 'id', order: 'asc' }
  let firstTotal: number | null | undefined
  let ended = false
  for (let page = 1; page <= WC_HELD_ORDERS_MAX_PAGES; page++) {
    let response: { data: unknown; error?: string; totalItems?: number | null }
    try {
      response = await deps.fetchOrdersPage({ ...base, per_page: String(WC_HELD_ORDERS_PAGE_SIZE), page: String(page) })
    } catch (e) {
      return { orders, incompleteReasons: reasons, startedAtMs, fatal: `reading WooCommerce ${label} orders threw: ${e instanceof Error ? e.message : String(e)}` }
    }
    if (response.error) return { orders, incompleteReasons: reasons, startedAtMs, fatal: `reading WooCommerce ${label} orders failed: ${response.error}` }
    if (!Array.isArray(response.data)) return { orders, incompleteReasons: reasons, startedAtMs, fatal: `WooCommerce ${label} orders answer was not a list` }
    if (page === 1) firstTotal = response.totalItems
    orders.push(...(response.data as WcFullOrder[]))
    if (response.data.length < WC_HELD_ORDERS_PAGE_SIZE) {
      ended = true
      break
    }
  }
  if (!ended) reasons.push(`${label}: more than ${WC_HELD_ORDERS_MAX_PAGES * WC_HELD_ORDERS_PAGE_SIZE} orders (page ceiling)`)

  // Strictly ascending ids: a repeat or a step back means pages overlapped or shifted under the walk.
  let last = -Infinity
  for (const o of orders) {
    const id = Number(o?.id)
    if (!Number.isFinite(id) || id <= last) {
      reasons.push(`${label}: order ids were not strictly ascending (pages shifted during the walk)`)
      break
    }
    last = id
  }
  if (ended) {
    if (firstTotal == null) reasons.push(`${label}: WooCommerce sent no X-WP-Total, so completeness cannot be proven`)
    else {
      if (orders.length !== firstTotal) reasons.push(`${label}: read ${orders.length} orders but WooCommerce reported ${firstTotal}`)
      try {
        const after = await deps.fetchOrdersPage({ ...base, per_page: '1', page: '1' })
        if (after.error || after.totalItems == null) reasons.push(`${label}: the closing count read failed`)
        else if (after.totalItems !== firstTotal) reasons.push(`${label}: the total changed during the walk (${firstTotal} to ${after.totalItems})`)
      } catch {
        reasons.push(`${label}: the closing count read threw`)
      }
      if (opts.churnProbe) {
        // An unchanged total does NOT prove an unchanged set: one order leaving the status while another enters it keeps the count and
        // shifts every later order onto a page already read. Any order that ENTERED the status was modified at that moment, so a
        // modified-since count over the walk's span must be 0; anything else means the walk may have a hole.
        const since = new Date(startedAtMs - WC_WALK_CHURN_MARGIN_MS).toISOString()
        try {
          const probe = await deps.fetchOrdersPage({ ...filter, modified_after: since, orderby: 'modified', order: 'asc', per_page: '1', page: '1' })
          if (probe.error || probe.totalItems == null) reasons.push(`${label}: the changed-during-the-walk check could not be read`)
          else if (probe.totalItems > 0) reasons.push(`${label}: ${probe.totalItems} order(s) changed while the walk was running, so a shifted page cannot be ruled out`)
        } catch {
          reasons.push(`${label}: the changed-during-the-walk check threw`)
        }
      }
    }
  }
  return { orders, incompleteReasons: reasons, startedAtMs }
}

const HOLDING_OR_COMPLETED = new Set<string>([...WC_STOCK_HOLDING_ORDER_STATUSES, 'completed'])
/** The statuses the dirty-order guard charges (units taken off by WooCommerce that deleting the order does not give back). */
export const WC_HELD_STATUS_SET: ReadonlySet<string> = HOLDING_OR_COMPLETED

const pseudoOrder = (id: string, snapshot: { status: string; lines: HeldLine[] }): WcFullOrder => ({
  id: Number(id),
  status: snapshot.status,
  line_items: snapshot.lines.map((l) => ({ product_id: l.productId, variation_id: l.variationId, sku: l.sku, quantity: l.quantity })),
}) as unknown as WcFullOrder

/**
 * Charge every dirty order (see DIRTY ORDERS): fetch a budgeted slice by id and add the ones WooCommerce still holds to `orders` (once each: an
 * order the walks already read is not added twice); everything else is charged from its snapshot. Orders in another status are settled at once.
 * `pending` gets the held ones, decided after they are charged.
 */
async function recheckDirtyOrders(
  deps: WcHeldUnitsDeps,
  dirtyInput: readonly DirtyOrderInput[],
  orders: WcFullOrder[],
  settled: Set<string>,
  pending: Set<string>,
  refreshed: DirtyOrderSnapshot[],
  reasons: string[],
  deletedConfirmed: string[],
  flagCleared: string[],
  byIdAsked: string[],
): Promise<void> {
  const seen = new Set<string>()
  const entries = dirtyInput.filter((e) => e.wcOrderId !== '' && !seen.has(e.wcOrderId) && seen.add(e.wcOrderId))
  if (entries.length === 0) return
  const have = new Set(orders.map((o) => String(o?.id ?? '')))
  let unknown = 0
  let readError = ''
  const fromSnapshot = (e: DirtyOrderInput): void => {
    if (!e.snapshot) { unknown++; return }
    pending.add(e.wcOrderId)
    if (!have.has(e.wcOrderId)) {
      orders.push(pseudoOrder(e.wcOrderId, e.snapshot))
      have.add(e.wcOrderId)
    }
  }
  let confirmBudget = WC_DIRTY_MAX_CONFIRM_PER_RUN
  const slice = entries.slice(0, WC_DIRTY_MAX_FETCH_PER_RUN)
  for (const e of entries.slice(WC_DIRTY_MAX_FETCH_PER_RUN)) fromSnapshot(e)
  for (let i = 0; i < slice.length; i += WC_DIRTY_FETCH_BATCH) {
    const batch = slice.slice(i, i + WC_DIRTY_FETCH_BATCH)
    let response: { data: unknown; error?: string } | null = null
    try {
      response = await deps.fetchOrdersPage({ include: batch.map((e) => e.wcOrderId).join(','), per_page: String(WC_DIRTY_FETCH_BATCH), page: '1' })
    } catch (e) {
      readError = `re-check read threw: ${e instanceof Error ? e.message : String(e)}`
    }
    if (response && (response.error || !Array.isArray(response.data))) {
      readError = `re-check read failed: ${response.error ?? 'the answer was not a list'}`
      response = null
    }
    if (!response) {
      for (const e of batch) fromSnapshot(e)
      continue
    }
    const returned = new Map<string, WcFullOrder>()
    for (const o of response.data as WcFullOrder[]) returned.set(String(o?.id ?? ''), o)
    for (const e of batch) {
      const order = returned.get(e.wcOrderId)
      if (!order) {
        // The list read succeeded and did not return it: a hard-deleted order looks exactly like this. Ask by id, ONCE, to tell a confirmed
        // "no such order" from anything else; either way the entry is charged exactly as before (nothing is settled here).
        if (deps.fetchOrderById && !e.deletedConfirmed && confirmBudget > 0) {
          confirmBudget--
          try {
            const byId = await deps.fetchOrderById(e.wcOrderId)
            if (byId.notFound === true) deletedConfirmed.push(e.wcOrderId)
            else byIdAsked.push(e.wcOrderId)
          } catch { /* a failed confirmation is a fetch failure: the entry behaves as it always did */ }
        }
        fromSnapshot(e)
        continue
      }
      if (!HOLDING_OR_COMPLETED.has(String(order.status))) {
        settled.add(e.wcOrderId)
        continue
      }
      if (e.deletedConfirmed) flagCleared.push(e.wcOrderId)
      pending.add(e.wcOrderId)
      const lines = toLines(order)
      if (lines !== null) refreshed.push({ wcOrderId: e.wcOrderId, status: String(order.status), lines })
      if (!have.has(e.wcOrderId)) {
        orders.push(order)
        have.add(e.wcOrderId)
      }
    }
  }
  if (unknown > 0) reasons.push(`dirty orders: ${unknown} released order(s) could not be read from WooCommerce and have no earlier reading, so their units are unknown${readError ? ` (${readError})` : ''}`)
}

export async function loadWcHeldUnitsByProduct(
  deps: WcHeldUnitsDeps,
  /** `modified_after` for the completed-order read (see completedOrdersModifiedAfter); null = cannot be bounded, so read them all. */
  completedModifiedAfter: string | null,
  /** The dirty orders (see DIRTY ORDERS), never-read first and then least recently read. */
  dirtyOrders: readonly DirtyOrderInput[] = [],
  opts: {
    /** The operator's stock baseline, epoch ms (see BASELINE-COVERED COMPLETED ORDERS); null/absent = no exemption. */
    stockBaselineMs?: number | null
    /** Do not walk the completed orders (see THE RETRY THROTTLE); the picture is then reported incomplete. Only honoured for an unbounded read. */
    skipUnboundedCompletedRead?: boolean
  } = {},
): Promise<WcHeldUnitsResult> {
  const statuses = WC_STOCK_HOLDING_ORDER_STATUSES.join(',')
  const open = await walkOrders(deps, statuses, { status: statuses })
  if (open.fatal) return { ok: false, reason: open.fatal }
  const incompleteReasons = [...open.incompleteReasons]
  const orders: WcFullOrder[] = [...open.orders]
  const throttled = completedModifiedAfter === null && opts.skipUnboundedCompletedRead === true
  const completed: WalkResult = throttled
    ? { orders: [], incompleteReasons: ['completed: the full read of all completed orders was incomplete a short while ago and is not repeated on every push (retried every few hours)'], startedAtMs: Date.now() }
    : await walkOrders(deps, 'completed', { status: 'completed', ...(completedModifiedAfter === null ? {} : { modified_after: completedModifiedAfter }) }, { churnProbe: true })
  if (completed.fatal) return { ok: false, reason: completed.fatal }
  incompleteReasons.push(...completed.incompleteReasons.map((r) => (completedModifiedAfter === null && !throttled ? `${r} (a sweep cursor is missing, so ALL completed orders were read)` : r)))
  // An UNBOUNDED read that ran and was not proven complete: the caller remembers it (THE RETRY THROTTLE). A throttled run is not a fresh attempt.
  // Only STRUCTURAL causes (the page ceiling, no X-WP-Total) are worth remembering: a retry would fail the same way. A churn hit or a changed total is
  // transient, so the next push tries again.
  const structural = (r: string) => /page ceiling|no X-WP-Total/.test(r)
  const unboundedReadIncomplete = completedModifiedAfter === null && !throttled && completed.incompleteReasons.length > 0 && completed.incompleteReasons.every(structural)
  const unboundedReadComplete = completedModifiedAfter === null && !throttled && completed.incompleteReasons.length === 0
  orders.push(...completed.orders)
  const settledDirty = new Set<string>()
  const pendingDirty = new Set<string>()
  const refreshedDirty: DirtyOrderSnapshot[] = []
  const deletedConfirmedDirty: string[] = []
  const deletedFlagClearedDirty: string[] = []
  const byIdAskedDirty: string[] = []
  await recheckDirtyOrders(deps, dirtyOrders, orders, settledDirty, pendingDirty, refreshedDirty, incompleteReasons, deletedConfirmedDirty, deletedFlagClearedDirty, byIdAskedDirty)
  const truncated = incompleteReasons.length > 0
  const completedIds = new Set(completed.orders.map((o) => String(o?.id ?? '')))
  let completedSettled = true
  const coveredAtIfSettled = completedModifiedAfter === null && !truncated ? completed.startedAtMs : null

  const ids = [...new Set(orders.map((o) => String(o?.id ?? '')))]
  if (ids.some((id) => id === '')) return { ok: false, reason: 'a WooCommerce order had no id' }
  const imported = await deps.findImportedOrders(ids)
  const perOrderLines: { id: string; lines: HeldLine[]; order: WcFullOrder }[] = []
  for (const order of orders) {
    const id = String(order.id)
    const lines = toLines(order)
    if (lines === null) return { ok: false, reason: `WooCommerce order ${id} had unreadable line items` }
    perOrderLines.push({ id, lines, order })
  }
  const allLines = perOrderLines.flatMap((o) => o.lines)
  const heldByProduct = new Map<string, number>()
  const blockedProductIds = new Set<string>()
  if (allLines.length === 0) {
    for (const id of pendingDirty) settledDirty.add(id) // held but nothing on it: nothing to charge
    return { ok: true, heldByProduct, blockedProductIds, incomplete: truncated, incompleteReasons, ordersConsidered: 0, completedHistoryCoveredAtMs: coveredAtIfSettled, unboundedReadIncomplete, unboundedReadComplete, settledDirtyWcOrderIds: [...settledDirty], refreshedDirty, deletedConfirmedDirty, deletedFlagClearedDirty, byIdAskedDirty }
  }

  const externalIds = [...new Set(allLines.flatMap((l) => [l.variationId, l.productId]).filter((n) => n > 0))]
  const skus = [...new Set(allLines.map((l) => l.sku).filter((s) => s !== ''))]
  const products = await deps.findProducts(externalIds, skus)

  const unresolvedParents = new Set<number>()
  let considered = 0
  for (const { id, lines, order } of perOrderLines) {
    const { held, unresolvedLines } = aggregateHeldUnits(lines, products)
    for (const l of unresolvedLines) if (l.productId > 0) unresolvedParents.add(l.productId)
    const remainder = imported.has(id) ? unallocatedRemainder(held, imported.get(id)) : held
    if (completedIds.has(id) && (remainder.size > 0 || unresolvedLines.length > 0) && !isBaselineCoveredOrder(order, imported.has(id), opts.stockBaselineMs ?? null)) completedSettled = false
    if (remainder.size > 0 || unresolvedLines.length > 0) considered++
    else if (pendingDirty.has(id)) settledDirty.add(id)
    for (const [productId, qty] of remainder) heldByProduct.set(productId, (heldByProduct.get(productId) ?? 0) + qty)
  }
  if (unresolvedParents.size > 0) {
    for (const id of await deps.findVariationIdsByParentExternalId([...unresolvedParents])) blockedProductIds.add(id)
  }
  return { ok: true, heldByProduct, blockedProductIds, incomplete: truncated, incompleteReasons, ordersConsidered: considered, completedHistoryCoveredAtMs: completedSettled ? coveredAtIfSettled : null, unboundedReadIncomplete, unboundedReadComplete, settledDirtyWcOrderIds: [...settledDirty], refreshedDirty, deletedConfirmedDirty, deletedFlagClearedDirty, byIdAskedDirty }
}
