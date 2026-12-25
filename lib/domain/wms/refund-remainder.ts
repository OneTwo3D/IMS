import { db } from '@/lib/db'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { loadNettedRefundLines } from '@/lib/domain/sales/refund-demand-netting'
import { isMirroredFeeLine } from './mirrored-fee-line'
import { ALL_WAREHOUSES, readPreShippedUnits } from './pre-shipped'
import { raiseWmsOperatorTask, refundRemainderQuery, warehouseOrderRef, wmsOperatorTaskHash, type WmsOperatorTaskInput } from './operator-tasks'

/** `doneBy` of a remainder task the system closed because a newer one for the same order states the remainder now (never a user id). */
export const REFUND_REMAINDER_SUPERSEDED_ACTOR = 'system:refund-remainder-superseded'

/**
 * THE UNSHIPPED REMAINDER AFTER A SHIPPED-UNITS RETURN AND REFUND (owner decision 2026-11-18, o3d-2q9vp).
 *
 * The warehouse order is pushed (create and amend) as `ordered - GROSS refunded - units shipped by hand that did not come back` per line, while IMS's own demand nets only the units that physically came
 * back, up to the units that shipped (refund-demand-netting.ts). Example: ordered 10, 8 shipped, 2 of the shipped units returned and refunded. The warehouse
 * order holds 8 (all despatched); IMS still owes 2. Pushing the netted figure would ask a live warehouse for 10 with 8 already gone, so IMS does NOT change
 * the quantity: it raises ONE operator task asking the warehouse to send the remainder, and a person raises that query by hand.
 *
 * Per line:  owed       = ordered - netted refund - shipped
 *            sent       = the quantity the warehouse order was last sent with (the link's sent-line record), which is net of refunds AND of the units shipped by hand
 *                         that did not come back (the push, pre-shipped.ts)
 *            stillSent  = max(0, sent - despatched by the warehouse)      what the warehouse order will still send by itself
 *            remainder  = max(0, owed - stillSent)
 *  The warehouse despatched = shipped - shipped by hand (gross, returned ones included): the push does not subtract the warehouse's own despatches. Ordered 5, 2 shipped by
 *  hand and returned and refunded: the push sends 3 (owed 3), nothing despatched by the warehouse, so stillSent 3 and there is no remainder.
 *
 * A line with no recorded sent quantity (never sent, or omitted because it was fully shipped by hand, or the record was cleared) is left alone: no guess is made.
 * A line whose shipped units cannot be counted one-for-one against the line's own product (a kit ships as components) is left alone too.
 * Off by default (`wms_refund_remainder_task_enabled`): it raises tasks for orders that already have such refunds.
 */
export const WMS_REFUND_REMAINDER_TASK_SETTING = 'wms_refund_remainder_task_enabled'

export type RemainderLine = { id: string; sku: string | null; productId: string | null; qty: unknown; wclcFeeKind?: string | null }

export function computeRefundRemainders(input: {
  lines: ReadonlyArray<RemainderLine>
  grossRefundedByLine: ReadonlyMap<string, unknown>
  nettedRefundedByLine: ReadonlyMap<string, unknown>
  /** Units shipped per line, counted one-for-one against the line's own product. A line absent from the map is not measurable and is skipped. */
  shippedByLine: ReadonlyMap<string, unknown>
  /** The quantity the warehouse order was last sent with, per line (sentLineSkus). A line absent from the map is skipped. */
  sentByLine: ReadonlyMap<string, unknown>
  /** Units shipped by hand (outside the warehouse) per line, gross: returned ones included. Absent = none. */
  handShippedByLine: ReadonlyMap<string, unknown>
}): Array<{ sku: string; quantity: number }> {
  const zero = toDecimal(0)
  const out: Array<{ sku: string; quantity: number }> = []
  for (const line of input.lines) {
    if (!line.sku || isMirroredFeeLine(line)) continue
    if (!input.shippedByLine.has(line.id) || !input.sentByLine.has(line.id)) continue
    const ordered = toDecimal(line.qty as never)
    const gross = toDecimal((input.grossRefundedByLine.get(line.id) ?? 0) as never)
    const netted = toDecimal((input.nettedRefundedByLine.get(line.id) ?? 0) as never)
    const shipped = toDecimal(input.shippedByLine.get(line.id) as never)
    if (gross.lte(netted)) continue // nothing returned-and-shipped: the push and IMS agree
    const owed = ordered.minus(netted).minus(shipped)
    if (owed.lte(0)) continue
    const sent = toDecimal(input.sentByLine.get(line.id) as never)
    const despatchedByWarehouse = maxOf(shipped.minus(toDecimal((input.handShippedByLine.get(line.id) ?? 0) as never)), zero)
    const stillSent = maxOf(sent.minus(despatchedByWarehouse), zero)
    const remainder = maxOf(owed.minus(stillSent), zero)
    if (remainder.gt(0)) out.push({ sku: line.sku, quantity: remainder.toNumber() })
  }
  return out
}

/**
 * The dedupe basis of a remainder task: per SKU, the RETURNED-AND-REFUNDED shipped units (gross refunded minus the netted refund), the episode marker. It is stable while the warehouse delivers the remainder
 * and while an owed UNSHIPPED unit is refunded (gross and netted both move by one), and moves when a further shipped unit comes back. Pure.
 */
export function refundRemainderBasis(remainder: ReadonlyArray<{ sku: string }>, lines: ReadonlyArray<Pick<RemainderLine, 'id' | 'sku'>>, grossRefundedByLine: ReadonlyMap<string, unknown>, nettedRefundedByLine: ReadonlyMap<string, unknown>): string {
  const returnedBySku = new Map<string, Decimal>()
  for (const line of lines) {
    if (!line.sku) continue
    const returned = toDecimal((grossRefundedByLine.get(line.id) ?? 0) as never).minus(toDecimal((nettedRefundedByLine.get(line.id) ?? 0) as never))
    returnedBySku.set(line.sku, (returnedBySku.get(line.sku) ?? toDecimal(0)).plus(returned))
  }
  return `remainder:${JSON.stringify(remainder.map((line) => [line.sku, (returnedBySku.get(line.sku) ?? toDecimal(0)).toString()] as const).sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)))}`
}

/** The recorded quantity per line out of a link's sent-line record; entries without a usable quantity are absent. */
function sentQtyOf(record: unknown): Map<string, number> {
  const out = new Map<string, number>()
  if (!record || typeof record !== 'object') return out
  for (const [lineId, entry] of Object.entries(record as Record<string, unknown>)) {
    const qty = entry && typeof entry === 'object' ? Number((entry as { qty?: unknown }).qty) : NaN
    if (Number.isFinite(qty) && qty >= 0) out.set(lineId, qty)
  }
  return out
}

function maxOf(a: Decimal, b: Decimal): Decimal {
  return a.gt(b) ? a : b
}

export type RefundRemainderDeps = {
  isEnabled(): Promise<boolean>
  /** Orders after `afterOrderId` (null: from the start), in a stable order, so a sweep can page through all of them instead of re-reading the same first ones. */
  candidates(connector: string, limit: number, afterOrderId?: string | null): Promise<Array<{
    orderId: string; orderNumber: string | null; externalOrderId: string; externalOrderNumber: string | null; lines: RemainderLine[]
    /** The link's sent-line record: the quantity per line the warehouse order was last sent with. */
    sentQtyByLine: Map<string, number>
  }>>
  refundTotals(orderId: string): Promise<{ gross: Map<string, unknown>; netted: Map<string, unknown> }>
  shipped(orderId: string, lines: ReadonlyArray<RemainderLine>): Promise<Map<string, unknown>>
  /** Units shipped by hand per line, gross (returned ones included). Throws when they cannot be counted (the order is skipped and retried). */
  handShipped(orderId: string): Promise<Map<string, unknown>>
  raise(task: WmsOperatorTaskInput): Promise<boolean>
  /** Close every OPEN remainder task of the order except the one with `keepContentHash`: the new task states the whole remainder, so an earlier open one would double the request. Returns how many were closed. */
  supersedeEarlier?(input: { connector: string; orderId: string; keepContentHash: string }): Promise<number>
  /** The sweep cursor: the last order examined, so the next sweep continues after it. */
  readCursor?(connector: string): Promise<string | null>
  writeCursor?(connector: string, orderId: string | null): Promise<void>
}

const cursorKey = (connector: string) => `wms_refund_remainder_cursor:${connector}`

const LIVE_STATUSES = ['PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING'] as const

export const defaultRefundRemainderDeps: RefundRemainderDeps = {
  async isEnabled() {
    const row = await db.setting.findUnique({ where: { key: WMS_REFUND_REMAINDER_TASK_SETTING }, select: { value: true } })
    return row?.value === 'true'
  },
  async candidates(connector, limit, afterOrderId) {
    const links = await db.wmsOrderPushLink.findMany({
      where: {
        connector,
        state: 'SYNCED',
        externalOrderId: { not: null },
        order: { ...(afterOrderId ? { id: { gt: afterOrderId } } : {}), status: { in: [...LIVE_STATUSES] }, erasedAt: null, refunds: { some: { returnWarehouseId: { not: null }, chargeback: { not: true } } } },
      },
      select: {
        externalOrderId: true, externalOrderNumber: true, sentLineSkus: true,
        order: { select: { id: true, orderNumber: true, lines: { select: { id: true, sku: true, productId: true, qty: true, wclcFeeKind: true } } } },
      },
      orderBy: { orderId: 'asc' },
      take: limit,
    })
    return links.map((link) => ({
      orderId: link.order.id,
      orderNumber: link.order.orderNumber,
      externalOrderId: link.externalOrderId as string,
      externalOrderNumber: link.externalOrderNumber,
      lines: link.order.lines,
      sentQtyByLine: sentQtyOf(link.sentLineSkus),
    }))
  },
  async refundTotals(orderId) {
    const rows = await db.salesOrderRefundLine.findMany({ where: { refund: { orderId, deletedAt: null } }, select: { salesOrderLineId: true, qty: true } })
    const gross = new Map<string, unknown>()
    for (const row of rows) {
      if (!row.salesOrderLineId) continue
      gross.set(row.salesOrderLineId, toDecimal(gross.get(row.salesOrderLineId) as never ?? 0).plus(toDecimal(row.qty)))
    }
    const netted = new Map<string, unknown>()
    for (const row of await loadNettedRefundLines(db, { refund: { orderId, deletedAt: null } })) {
      if (!row.salesOrderLineId) continue
      netted.set(row.salesOrderLineId, toDecimal(netted.get(row.salesOrderLineId) as never ?? 0).plus(toDecimal(row.qty as never)))
    }
    return { gross, netted }
  },
  async shipped(orderId, lines) {
    const rows = await db.shipmentLine.findMany({ where: { lineId: { in: lines.map((l) => l.id) }, shipment: { status: 'SHIPPED' } }, select: { lineId: true, productId: true, qty: true } })
    const out = new Map<string, unknown>()
    for (const line of lines) {
      if (!line.productId) continue
      const own = rows.filter((row) => row.lineId === line.id)
      // A line whose shipped rows are all its own product is countable; a kit's component rows are not.
      if (own.some((row) => row.productId !== line.productId)) continue
      out.set(line.id, own.reduce((sum, row) => sum.plus(toDecimal(row.qty)), toDecimal(0)))
    }
    void orderId
    return out
  },
  async handShipped(orderId) {
    const read = (await readPreShippedUnits(db, [orderId])).get(orderId)
    if (!read || !read.ok) throw new Error(read && !read.ok ? read.reason : 'the shipped units of the order could not be read')
    const bad = read.units.find((entry) => entry.unreadable)
    if (bad) throw new Error(bad.unreadable)
    const out = new Map<string, unknown>()
    for (const entry of read.units) if (entry.warehouseId === ALL_WAREHOUSES) out.set(entry.lineId, toDecimal(entry.units).plus(toDecimal(entry.returned ?? 0)))
    return out
  },
  async raise(task) {
    return raiseWmsOperatorTask(db, task)
  },
  async supersedeEarlier({ connector, orderId, keepContentHash }) {
    const { count } = await db.wmsOperatorTask.updateMany({
      where: { connector, orderId, reason: 'REFUND_REMAINDER_DUE', status: 'OPEN', contentHash: { not: keepContentHash } },
      data: { status: 'DONE', doneAt: new Date(), doneBy: REFUND_REMAINDER_SUPERSEDED_ACTOR },
    })
    return count
  },
  async readCursor(connector) {
    const row = await db.setting.findUnique({ where: { key: cursorKey(connector) }, select: { value: true } })
    return row?.value ? row.value : null
  },
  async writeCursor(connector, orderId) {
    await db.setting.upsert({ where: { key: cursorKey(connector) }, create: { key: cursorKey(connector), value: orderId ?? '' }, update: { value: orderId ?? '' } })
  },
}

/**
 * Raise the remainder task for every pushed order that needs one. Returns how many NEW tasks were recorded and how many orders FAILED (the sweep counts them into
 * its operator-task errors, so the cron reports them). The task is deduplicated on the exact remainder, so the same fact is one task and a changed remainder (a further return) is a new one.
 * Never throws for one order: it is skipped, counted in `failed` and retried by the next sweep.
 */
export async function raiseRefundRemainderTasks(connector: string, limit = 50, deps: RefundRemainderDeps = defaultRefundRemainderDeps): Promise<{ raised: number; failed: number }> {
  if (!(await deps.isEnabled())) return { raised: 0, failed: 0 }
  let raised = 0
  let failed = 0
  // A CURSOR, not "the oldest N": once more than `limit` orders match, the same first ones would be examined on every sweep and the newer ones never. The sweep continues after the last order the previous one
  // examined and wraps to the start when it reaches the end.
  const cursor = deps.readCursor ? await deps.readCursor(connector).catch(() => null) : null
  let batch = await deps.candidates(connector, limit, cursor)
  if (batch.length === 0 && cursor) batch = await deps.candidates(connector, limit, null)
  if (deps.writeCursor) await deps.writeCursor(connector, batch.length >= limit ? (batch[batch.length - 1]?.orderId ?? null) : null).catch(() => undefined)
  for (const candidate of batch) {
    try {
      const totals = await deps.refundTotals(candidate.orderId)
      const remainder = computeRefundRemainders({
        lines: candidate.lines,
        grossRefundedByLine: totals.gross,
        nettedRefundedByLine: totals.netted,
        shippedByLine: await deps.shipped(candidate.orderId, candidate.lines),
        sentByLine: candidate.sentQtyByLine,
        handShippedByLine: await deps.handShipped(candidate.orderId),
      })
      if (remainder.length === 0) continue
      const orderRef = candidate.orderNumber ?? candidate.orderId
      const task: WmsOperatorTaskInput = {
        connector,
        orderId: candidate.orderId,
        externalOrderId: candidate.externalOrderId,
        reason: 'REFUND_REMAINDER_DUE',
        queryText: refundRemainderQuery(warehouseOrderRef(candidate.externalOrderNumber, candidate.externalOrderId), orderRef, remainder),
        payload: { orderNumber: candidate.orderNumber, externalOrderNumber: candidate.externalOrderNumber },
        // Per order, SKU and EPISODE, not per exact remainder: a partly delivered remainder (8 shipped, then 9) changes the quantity and must not raise a second "send 1" task while "send 2" is in progress, but a
        // FURTHER returned-and-refunded unit of the same SKU is a new episode (the returned-and-refunded quantity, gross minus netted, moved) and must raise its own task even though the first one is done. The dedupe also matches finished tasks.
        dedupeBasis: refundRemainderBasis(remainder, candidate.lines, totals.gross, totals.netted),
      }
      const created = await deps.raise(task)
      if (created) {
        raised += 1
        // Each task states the CUMULATIVE remainder, so an earlier task still open ("send 1") plus this one ("send 2") would let an operator ask the warehouse for 3. The new one replaces it.
        if (deps.supersedeEarlier) await deps.supersedeEarlier({ connector, orderId: candidate.orderId, keepContentHash: wmsOperatorTaskHash(task) })
      }
    } catch (error) {
      failed += 1
      console.error('[wms-order-push] could not check the refund remainder of an order', candidate.orderId, error instanceof Error ? error.message : error)
    }
  }
  return { raised, failed }
}
