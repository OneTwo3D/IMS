import type { Prisma } from '@/app/generated/prisma/client'
import type { db } from '@/lib/db'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'
import { lineFulfillmentRequirements } from '@/lib/products/fulfillment-requirement-snapshot'
import { loadNettedRefundLines } from '@/lib/domain/sales/refund-demand-netting'

/**
 * UNITS ALREADY SHIPPED BEFORE THE WAREHOUSE ORDER IS BUILT (manually, or outside the warehouse).
 *
 * The push sends ordered minus refunded per line. Units a person already shipped (a SHIPPED shipment that no warehouse despatch drove) must not be sent as well, or
 * the warehouse ships them a second time. This reads those units per order line, in WHOLE LINE units, per IMS warehouse and in total (warehouseId `*`). Nothing
 * here touches the warehouse.
 *
 * WHAT COUNTS AS SHIPPED BEFORE THE PUSH:
 *  - a shipment in status SHIPPED that has lines (one with no shipped time counts);
 *  - NOT one the link's CURRENT warehouse order despatched (a despatch application recorded for it; a split link's applications carry no warehouse order, so all
 *    of its applications count as the warehouse's own);
 *  - for a split (MIXED) link whose warehouse order exists, NOT one from the link's own warehouse shipped since the current warehouse order's lines were first read
 *    back (the same bound the despatch record uses): that is the warehouse's own despatch (a retried partly applied one), whose record may not be written yet.
 *    `pushedAt` is deliberately not used: refused amendments and settles move it. A whole-order link has no time bound at all: amendments only apply while the
 *    warehouse order is New, and the current warehouse order's own despatches are excluded by their records, so a hand shipment after the last send is subtracted
 *    by the next amendment.
 *
 * RETURNED UNITS DO NOT COUNT AS SHIPPED. The push sends ordered minus refunded minus shipped. A unit that shipped, came back and was refunded is already taken off
 * by the refund, so it must not be taken off again as shipped: ordered 5, 2 shipped by hand, those 2 returned and refunded, the customer is owed 3 (not 1). The units
 * that came back are the ones every other demand reader measures (refund-demand-netting.ts: a restocking refund's RETURN_INBOUND movements, capped at what shipped;
 * a cancellation, a chargeback and a restock with no movement bring nothing back): the gross refunded quantity of a refund line less its netted quantity. They are
 * taken off the shipped units (never below zero, in whole line units, a kit in whole kits). A restock whose return movements are not written yet cannot be measured:
 * a line with shipped units and such a refund is unreadable (a person has to check it) rather than guessed either way.
 *
 * A KIT ships as components. Components are summed across shipments and warehouses first, and the shipped units are the number of WHOLE kits they make up: every
 * component must equal its factor times one whole number (zero only when none shipped). Anything else (a fractional count, an uneven or partial set of
 * components, a good the recipe does not name) cannot be counted exactly: the entry is unreadable and the push builds nothing from it.
 *
 * FAIL CLOSED: anything that cannot be counted (or a read that fails) is unreadable, and the push builds nothing for the order's line set (it never sends units that
 * may already have shipped).
 */
export type PreShippedUnit = { lineId: string; warehouseId: string; units: number; /** Units of the line that shipped by hand but came back and were refunded, and so are not counted in `units` (a gross figure is `units + returned`). Absent = none. */ returned?: number; /** Set when the units of this line cannot be counted exactly: the operator-facing reason. */ unreadable?: string }
export type PreShippedRead = { ok: true; units: PreShippedUnit[] } | { ok: false; reason: string }

/** The warehouseId of an entry that sums every warehouse. */
export const ALL_WAREHOUSES = '*'

export const PRE_SHIPPED_UNREADABLE_PREFIX = 'Not sent: the units of this order that have already shipped could not be counted'
export const preShippedUnreadableReason = (detail: string): string => `${PRE_SHIPPED_UNREADABLE_PREFIX} (${detail}); nothing was sent to the WMS. A person has to check the order's shipments.`
export const ALL_SHIPPED_REASON = 'Every unit of this order has already shipped outside the warehouse; there is nothing to send to the WMS'

/** Thrown when the shipped units of an order cannot be counted: the line set is not built. */
export class PreShippedUnreadableError extends Error {}
/** Thrown when nothing is left to send because everything not refunded already shipped. */
export class AllShippedError extends Error {}

type ReadClient = Pick<typeof db, 'shipment' | 'wmsOrderPushLink' | 'wmsDespatchApplication' | 'salesOrderLine' | 'wmsOrderPushItem' | 'salesOrderRefundLine' | 'stockMovement' | 'shipmentLine'>

const EPS = 1e-6
const isWhole = (n: number) => Math.abs(n - Math.round(n)) < EPS

/** Units shipped per order line over every warehouse (the whole-order view). Unreadable entries are skipped: callers that send must use {@link requirePreShippedByLine}. */
export function preShippedByLine(read: PreShippedRead | undefined): Map<string, number> {
  const out = new Map<string, number>()
  if (!read || !read.ok) return out
  for (const entry of read.units) {
    if (entry.warehouseId !== ALL_WAREHOUSES || entry.unreadable) continue
    if (entry.units <= 0) continue
    out.set(entry.lineId, (out.get(entry.lineId) ?? 0) + entry.units)
  }
  return out
}

/** The whole-order map for the payload builders; throws {@link PreShippedUnreadableError} (the operator-facing reason) when any of it could not be counted. */
export function requirePreShippedByLine(read: PreShippedRead | undefined): Map<string, number> | undefined {
  if (!read) return undefined
  if (!read.ok) throw new PreShippedUnreadableError(read.reason)
  const bad = read.units.find((entry) => entry.warehouseId === ALL_WAREHOUSES && entry.unreadable)
  if (bad) throw new PreShippedUnreadableError(bad.unreadable)
  return preShippedByLine(read)
}

/** The whole batch fails closed together: every order carries the same unreadable verdict. */
function allUnreadable(orderIds: readonly string[], detail: string): Map<string, PreShippedRead> {
  return new Map(orderIds.map((id) => [id, { ok: false as const, reason: preShippedUnreadableReason(detail) }]))
}

type Counted = { units: number } | { unreadable: string }

/** The whole line units a set of carried goods makes up, or why it cannot be said. */
function wholeLineUnits(lineId: string, line: { productId: string | null }, requirements: Array<{ productId: string; factor: Decimal }>, byProduct: Map<string, Decimal>): Counted {
  if (requirements.length === 0) {
    if (!line.productId || [...byProduct.keys()].some((productId) => productId !== line.productId)) return { unreadable: preShippedUnreadableReason(`a shipment of line ${lineId} carries goods the line is not made of`) }
    const n = (byProduct.get(line.productId) ?? toDecimal(0)).toNumber()
    if (!Number.isFinite(n) || !isWhole(n)) return { unreadable: preShippedUnreadableReason(`line ${lineId} has a shipped quantity that is not a whole number`) }
    return { units: Math.round(n) }
  }
  const factors = new Map<string, Decimal>()
  for (const requirement of requirements) factors.set(requirement.productId, (factors.get(requirement.productId) ?? toDecimal(0)).add(requirement.factor))
  if ([...byProduct.keys()].some((productId) => !factors.has(productId))) return { unreadable: preShippedUnreadableReason(`a shipment of line ${lineId} carries goods the line's recipe does not name`) }
  const positive = [...factors].filter(([, factor]) => factor.gt(0))
  if (positive.length === 0) return { unreadable: preShippedUnreadableReason(`line ${lineId} has a recipe with no quantity`) }
  const [firstProduct, firstFactor] = positive[0]!
  const k = (byProduct.get(firstProduct) ?? toDecimal(0)).div(firstFactor).toNumber()
  const uneven = preShippedUnreadableReason(`the shipped components of line ${lineId} do not make up a whole number of kits`)
  if (!Number.isFinite(k) || !isWhole(k)) return { unreadable: uneven }
  const whole = Math.round(k)
  for (const [productId, factor] of positive) {
    const carried = (byProduct.get(productId) ?? toDecimal(0)).toNumber()
    if (Math.abs(carried - factor.toNumber() * whole) > EPS) return { unreadable: uneven }
  }
  return { units: whole }
}

export async function readPreShippedUnits(client: ReadClient | Prisma.TransactionClient, orderIds: readonly string[]): Promise<Map<string, PreShippedRead>> {
  const ids = [...new Set(orderIds)]
  const out = new Map<string, PreShippedRead>()
  if (ids.length === 0) return out
  try {
    const c = client as ReadClient
    const shipments = await c.shipment.findMany({
      where: { orderId: { in: ids }, status: 'SHIPPED' },
      select: { id: true, orderId: true, warehouseId: true, shippedAt: true, lines: { select: { lineId: true, productId: true, qty: true } } },
    })
    const withGoods = shipments.filter((shipment) => shipment.lines.length > 0)
    if (withGoods.length === 0) {
      for (const id of ids) out.set(id, { ok: true, units: [] })
      return out
    }
    const links = await c.wmsOrderPushLink.findMany({ where: { orderId: { in: ids } }, select: { id: true, orderId: true, externalOrderId: true, scopeMode: true, pushWarehouseId: true, createdAt: true } })
    const linkByOrder = new Map(links.map((link) => [link.orderId, link]))
    const applications = links.length === 0 ? [] : await c.wmsDespatchApplication.findMany({
      where: { linkId: { in: links.map((link) => link.id) } },
      select: { linkId: true, externalOrderId: true, shipmentIds: true },
    })
    const drivenByLink = new Map<string, Set<string>>()
    for (const application of applications) {
      const link = links.find((candidate) => candidate.id === application.linkId)
      if (!link || !link.externalOrderId) continue
      // A whole-order application belongs to ONE warehouse order: only the current one's are the warehouse's own work. A split link's carry none, so all are.
      if (link.scopeMode !== 'MIXED' && application.externalOrderId !== link.externalOrderId) continue
      const set = drivenByLink.get(link.id) ?? new Set<string>()
      for (const id of Array.isArray(application.shipmentIds) ? application.shipmentIds : []) if (typeof id === 'string') set.add(id)
      drivenByLink.set(link.id, set)
    }
    // Split links with a warehouse order: when the current warehouse order's lines were first read back.
    const episodeStart = new Map<string, Date>()
    // Split links whose current warehouse order's lines were never read back: its own despatch cannot be told from a hand shipment by time.
    const noReadBack = new Set<string>()
    for (const link of links) {
      if (link.scopeMode !== 'MIXED' || !link.externalOrderId) continue
      const first = await c.wmsOrderPushItem.aggregate({ where: { linkId: link.id, externalOrderId: link.externalOrderId }, _min: { createdAt: true } })
      if (first._min.createdAt) episodeStart.set(link.id, first._min.createdAt)
      else noReadBack.add(link.id)
    }
    const cannotTell = new Map<string, string>()
    for (const shipment of withGoods) {
      const link = linkByOrder.get(shipment.orderId)
      if (link && noReadBack.has(link.id) && link.pushWarehouseId && shipment.warehouseId === link.pushWarehouseId && !drivenByLink.get(link.id)?.has(shipment.id)) {
        cannotTell.set(shipment.orderId, 'the warehouse order\'s lines were never read back, so a shipment from its warehouse cannot be told from the warehouse\'s own despatch')
      }
    }
    const counted = withGoods.filter((shipment) => {
      const link = linkByOrder.get(shipment.orderId)
      if (!link) return true
      if (drivenByLink.get(link.id)?.has(shipment.id)) return false
      const start = episodeStart.get(link.id)
      if (start && link.pushWarehouseId && shipment.warehouseId === link.pushWarehouseId && shipment.shippedAt && shipment.shippedAt.getTime() >= start.getTime()) return false
      return true
    })
    const lineIds = [...new Set(counted.flatMap((shipment) => shipment.lines.map((line) => line.lineId)))]
    const lines = lineIds.length === 0 ? [] : await c.salesOrderLine.findMany({ where: { id: { in: lineIds } }, select: { id: true, productId: true, fulfillmentRequirements: true } })
    const lineById = new Map(lines.map((line) => [line.id, line]))
    const graph = await loadFulfillmentProductGraph(client as never, lines.map((line) => line.productId).filter((id): id is string => !!id))
    // Refunded units that came back (gross refund line quantity less the netted one), per order and line, with the warehouse the refund returned them to; and the lines
    // with a restock whose return is not recorded yet.
    const shippedOrderIds = [...new Set(counted.map((shipment) => shipment.orderId))]
    const returnedByOrder = new Map<string, Map<string, Array<{ warehouseId: string | null; units: Decimal }>>>()
    const pendingByOrder = new Map<string, Set<string>>()
    if (shippedOrderIds.length > 0) {
      const where = { refund: { orderId: { in: shippedOrderIds }, deletedAt: null } }
      const gross = await c.salesOrderRefundLine.findMany({ where, select: { id: true, salesOrderLineId: true, qty: true, refund: { select: { orderId: true, returnWarehouseId: true, chargeback: true, accountingRetryRequired: true, returnInTransit: true } } } })
      const netted = new Map((await loadNettedRefundLines(client, where)).map((row) => [row.id, toDecimal(row.qty as never)]))
      for (const row of gross) {
        if (!row.salesOrderLineId || !row.refund) continue
        // An in-transit refund owes no stock return (it books none until a parcel arrives), so it is never "restock not recorded yet": its returned units are the proven ones (loadNettedRefundLines).
        if (row.refund.returnWarehouseId && !row.refund.chargeback && row.refund.accountingRetryRequired && !row.refund.returnInTransit) {
          const set = pendingByOrder.get(row.refund.orderId) ?? new Set<string>()
          set.add(row.salesOrderLineId)
          pendingByOrder.set(row.refund.orderId, set)
        }
        const back = toDecimal(row.qty as never).sub(netted.get(row.id) ?? toDecimal(row.qty as never))
        if (!back.isFinite() || !back.gt(0)) continue
        const byLine = returnedByOrder.get(row.refund.orderId) ?? new Map<string, Array<{ warehouseId: string | null; units: Decimal }>>()
        byLine.set(row.salesOrderLineId, [...(byLine.get(row.salesOrderLineId) ?? []), { warehouseId: row.refund.returnWarehouseId, units: back }])
        returnedByOrder.set(row.refund.orderId, byLine)
      }
    }
    for (const id of ids) {
      if (cannotTell.has(id)) { out.set(id, { ok: false, reason: preShippedUnreadableReason(cannotTell.get(id)!) }); continue }
      const mine = counted.filter((shipment) => shipment.orderId === id)
      const units: PreShippedUnit[] = []
      let failed: string | null = null
      // Components carried per line, per warehouse and in total.
      const carried = new Map<string, Map<string, Decimal>>()
      const add = (key: string, productId: string, qty: Decimal) => {
        const byProduct = carried.get(key) ?? new Map<string, Decimal>()
        byProduct.set(productId, (byProduct.get(productId) ?? toDecimal(0)).add(qty))
        carried.set(key, byProduct)
      }
      for (const shipment of mine) {
        for (const row of shipment.lines) {
          const qty = toDecimal(row.qty as never)
          if (!qty.isFinite() || qty.lt(0)) { failed = `a shipment line of ${row.lineId} has an unreadable quantity`; break }
          add(`${shipment.warehouseId}\u0000${row.lineId}`, row.productId, qty)
          add(`${ALL_WAREHOUSES}\u0000${row.lineId}`, row.productId, qty)
        }
        if (failed) break
      }
      if (failed) { out.set(id, { ok: false, reason: preShippedUnreadableReason(failed) }); continue }
      const returned = returnedByOrder.get(id)
      const pending = pendingByOrder.get(id)
      // Whole line units shipped per (warehouse, line), or why they cannot be counted.
      const counted2 = new Map<string, (Counted & { lineId: string; warehouseId: string })>()
      for (const [key, byProduct] of carried) {
        const [warehouseId, lineId] = key.split('\u0000') as [string, string]
        if (pending?.has(lineId)) {
          counted2.set(key, { lineId, warehouseId, unreadable: preShippedUnreadableReason(`line ${lineId} has a refund booked as returned to stock whose stock return is not recorded yet, so it cannot be told whether its refunded units came back`) })
          continue
        }
        const line = lineById.get(lineId)
        if (!line) { out.set(id, { ok: false, reason: preShippedUnreadableReason(`line ${lineId} of a shipment is not on the order`) }); failed = 'x'; break }
        const requirements = line.productId ? lineFulfillmentRequirements({ id: line.id, productId: line.productId, fulfillmentRequirements: line.fulfillmentRequirements }, graph) : []
        counted2.set(key, { lineId, warehouseId, ...wholeLineUnits(lineId, line, requirements, byProduct) })
      }
      if (failed) continue
      // Returned units come off the shipped ones: in total (never more than shipped), and per warehouse, first the warehouse the refund returned them to, then the others in id order.
      const takenOff = new Map<string, number>()
      for (const [lineId, entries] of returned ?? []) {
        const all = counted2.get(`${ALL_WAREHOUSES}\u0000${lineId}`)
        if (!all || 'unreadable' in all) continue
        const back = entries.reduce((sum, entry) => sum + entry.units.toNumber(), 0)
        if (!Number.isFinite(back)) continue
        let left = Math.min(back, all.units)
        takenOff.set(`${ALL_WAREHOUSES}\u0000${lineId}`, left)
        const warehouses = [...counted2.values()].filter((e) => e.lineId === lineId && e.warehouseId !== ALL_WAREHOUSES && !('unreadable' in e)).sort((x, y) => (x.warehouseId < y.warehouseId ? -1 : 1))
        const room = new Map(warehouses.map((e) => [e.warehouseId, 'units' in e ? e.units : 0]))
        const give = (warehouseId: string, want: number) => {
          const got = Math.min(want, room.get(warehouseId) ?? 0, left)
          if (got <= 0) return
          takenOff.set(`${warehouseId}\u0000${lineId}`, (takenOff.get(`${warehouseId}\u0000${lineId}`) ?? 0) + got)
          room.set(warehouseId, (room.get(warehouseId) ?? 0) - got)
          left -= got
        }
        for (const entry of entries) if (entry.warehouseId && room.has(entry.warehouseId)) give(entry.warehouseId, entry.units.toNumber())
        for (const entry of warehouses) give(entry.warehouseId, left)
      }
      for (const [key, entry] of counted2) {
        if ('unreadable' in entry) { units.push({ lineId: entry.lineId, warehouseId: entry.warehouseId, units: 0, unreadable: entry.unreadable }); continue }
        const off = Math.min(entry.units, takenOff.get(key) ?? 0)
        const net = entry.units - off
        if (net > 0 || off > 0) units.push({ lineId: entry.lineId, warehouseId: entry.warehouseId, units: net, ...(off > 0 ? { returned: off } : {}) })
      }
      if (!failed) out.set(id, { ok: true, units })
    }
    return out
  } catch (error) {
    console.error('[wms-order-push] could not read the shipped units of an order batch:', error instanceof Error ? error.message : error)
    return allUnreadable(ids, 'the shipments could not be read')
  }
}

/** Attach each order's read (a missing order id reads as unreadable) as `preShipped`. */
export async function withPreShipped<T extends { id: string }>(client: ReadClient | Prisma.TransactionClient, orders: T[]): Promise<Array<T & { preShipped: PreShippedRead }>> {
  const reads = await readPreShippedUnits(client, orders.map((order) => order.id))
  return orders.map((order) => ({ ...order, preShipped: reads.get(order.id) ?? { ok: false as const, reason: preShippedUnreadableReason('the order was not read') } }))
}
