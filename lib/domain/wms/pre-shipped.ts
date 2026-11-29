import type { Prisma } from '@/app/generated/prisma/client'
import type { db } from '@/lib/db'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'
import { lineFulfillmentRequirements } from '@/lib/products/fulfillment-requirement-snapshot'

/**
 * UNITS ALREADY SHIPPED BEFORE THE WAREHOUSE ORDER IS BUILT (manually, or outside the warehouse).
 *
 * The push sends ordered minus refunded per line. Units a person already shipped (a SHIPPED shipment that no warehouse despatch drove) must not be sent as well, or
 * the warehouse ships them a second time. This reads those units per order line and per IMS warehouse, in LINE units (a kit counts as the whole units its shipped
 * components make up). Nothing here touches the warehouse.
 *
 * WHAT COUNTS AS SHIPPED BEFORE THE PUSH:
 *  - a shipment in status SHIPPED that has lines;
 *  - NOT one the link's CURRENT warehouse order despatched (a despatch application of the link's current externalOrderId): that is the warehouse's own work, and it
 *    is the very thing the despatch record counts as cover;
 *  - when a warehouse order already exists (an amendment), not one shipped AFTER the link was last sent (`pushedAt`): the warehouse order is built from what was
 *    shipped by then, and a later shipment (possibly the warehouse's own despatch whose record is not written yet) is not subtracted. A shipment with no
 *    shipped time cannot be placed in time and counts as shipped.
 *
 * FAIL CLOSED: anything that cannot be counted (a shipped component the line's recipe does not name, a quantity that is not a number, a read that fails) makes the
 * whole order's read unreadable, and the push builds nothing for it (it never sends units that may already have shipped).
 */
export type PreShippedUnit = { lineId: string; warehouseId: string; units: number }
export type PreShippedRead = { ok: true; units: PreShippedUnit[] } | { ok: false; reason: string }

export const PRE_SHIPPED_UNREADABLE_PREFIX = 'Not sent: the units of this order that have already shipped could not be counted'
export const preShippedUnreadableReason = (detail: string): string => `${PRE_SHIPPED_UNREADABLE_PREFIX} (${detail}); nothing was sent to the WMS.`
export const ALL_SHIPPED_REASON = 'Every unit of this order has already shipped outside the warehouse; there is nothing to send to the WMS'

type ReadClient = Pick<typeof db, 'shipment' | 'wmsOrderPushLink' | 'wmsDespatchApplication' | 'salesOrderLine'>

const EPS = 1e-6

/** Units shipped per order line, summed over the given warehouses (all warehouses when none is named). A read that is not ok has no units: callers must check it first. */
export function preShippedByLine(read: PreShippedRead | undefined, warehouseId?: string | null): Map<string, number> {
  const out = new Map<string, number>()
  if (!read || !read.ok) return out
  for (const entry of read.units) {
    if (warehouseId && entry.warehouseId !== warehouseId) continue
    out.set(entry.lineId, (out.get(entry.lineId) ?? 0) + entry.units)
  }
  return out
}

/** The read of one order as a map for the payload builders; throws the operator-facing reason when it could not be read (nothing is built). */
export function requirePreShippedByLine(read: PreShippedRead | undefined): Map<string, number> | undefined {
  if (!read) return undefined
  if (!read.ok) throw new Error(read.reason)
  return preShippedByLine(read)
}

/** The whole batch fails closed together: every order carries the same unreadable verdict. */
function allUnreadable(orderIds: readonly string[], detail: string): Map<string, PreShippedRead> {
  return new Map(orderIds.map((id) => [id, { ok: false as const, reason: preShippedUnreadableReason(detail) }]))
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
    const links = await c.wmsOrderPushLink.findMany({ where: { orderId: { in: ids } }, select: { id: true, orderId: true, externalOrderId: true, pushedAt: true } })
    const linkByOrder = new Map(links.map((link) => [link.orderId, link]))
    const applications = links.length === 0 ? [] : await c.wmsDespatchApplication.findMany({
      where: { linkId: { in: links.map((link) => link.id) }, externalOrderId: { not: null } },
      select: { linkId: true, externalOrderId: true, shipmentIds: true },
    })
    const drivenByLink = new Map<string, Set<string>>()
    for (const application of applications) {
      const link = links.find((candidate) => candidate.id === application.linkId)
      // Only the CURRENT warehouse order's despatches are the warehouse's own work for this build.
      if (!link || !link.externalOrderId || application.externalOrderId !== link.externalOrderId) continue
      const set = drivenByLink.get(link.id) ?? new Set<string>()
      for (const id of Array.isArray(application.shipmentIds) ? application.shipmentIds : []) if (typeof id === 'string') set.add(id)
      drivenByLink.set(link.id, set)
    }
    const counted = withGoods.filter((shipment) => {
      const link = linkByOrder.get(shipment.orderId)
      if (!link) return true
      if (drivenByLink.get(link.id)?.has(shipment.id)) return false
      // An amendment (a warehouse order exists): only what shipped by the time of the last send.
      if (link.externalOrderId && link.pushedAt && shipment.shippedAt && shipment.shippedAt.getTime() > link.pushedAt.getTime()) return false
      return true
    })
    const lineIds = [...new Set(counted.flatMap((shipment) => shipment.lines.map((line) => line.lineId)))]
    const lines = lineIds.length === 0 ? [] : await c.salesOrderLine.findMany({ where: { id: { in: lineIds } }, select: { id: true, productId: true, fulfillmentRequirements: true } })
    const lineById = new Map(lines.map((line) => [line.id, line]))
    const graph = await loadFulfillmentProductGraph(client as never, lines.map((line) => line.productId).filter((id): id is string => !!id))
    for (const id of ids) {
      const mine = counted.filter((shipment) => shipment.orderId === id)
      const units: PreShippedUnit[] = []
      let unreadable: string | null = null
      // Per warehouse and line: the components carried, then the whole line units they make up.
      const carried = new Map<string, Map<string, Decimal>>()
      for (const shipment of mine) {
        for (const row of shipment.lines) {
          const key = `${shipment.warehouseId}\u0000${row.lineId}`
          const byProduct = carried.get(key) ?? new Map<string, Decimal>()
          const qty = toDecimal(row.qty as never)
          if (!qty.isFinite() || qty.lt(0)) { unreadable = `a shipment line of ${row.lineId} has an unreadable quantity`; break }
          byProduct.set(row.productId, (byProduct.get(row.productId) ?? toDecimal(0)).add(qty))
          carried.set(key, byProduct)
        }
        if (unreadable) break
      }
      if (!unreadable) {
        for (const [key, byProduct] of carried) {
          const [warehouseId, lineId] = key.split('\u0000') as [string, string]
          const line = lineById.get(lineId)
          if (!line) { unreadable = `line ${lineId} of a shipment is not on the order`; break }
          const requirements = line.productId ? lineFulfillmentRequirements({ id: line.id, productId: line.productId, fulfillmentRequirements: line.fulfillmentRequirements }, graph) : []
          let lineUnits: Decimal
          if (requirements.length === 0) {
            // A line with no recipe ships as itself: every shipped row must be its own product.
            if (!line.productId || [...byProduct.keys()].some((productId) => productId !== line.productId)) { unreadable = `a shipment of line ${lineId} carries goods the line is not made of`; break }
            lineUnits = byProduct.get(line.productId) ?? toDecimal(0)
          } else {
            const factors = new Map<string, Decimal>()
            for (const requirement of requirements) factors.set(requirement.productId, (factors.get(requirement.productId) ?? toDecimal(0)).add(requirement.factor))
            if ([...byProduct.keys()].some((productId) => !factors.has(productId))) { unreadable = `a shipment of line ${lineId} carries goods the line's recipe does not name`; break }
            let min: Decimal | null = null
            for (const [productId, factor] of factors) {
              if (factor.lte(0)) continue
              const units = (byProduct.get(productId) ?? toDecimal(0)).div(factor)
              if (min === null || units.lt(min)) min = units
            }
            lineUnits = min ?? toDecimal(0)
          }
          const n = lineUnits.toNumber()
          if (!Number.isFinite(n)) { unreadable = `line ${lineId} has an unreadable shipped quantity`; break }
          if (n > EPS) units.push({ lineId, warehouseId, units: n })
        }
      }
      out.set(id, unreadable ? { ok: false, reason: preShippedUnreadableReason(unreadable) } : { ok: true, units })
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
