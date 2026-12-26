/**
 * WHICH UNITS A BOOKING ON A RETURN CASE TAKES, AND WHAT THEY COST WHEN THEY LEFT.
 *
 * The units of an order line are those its shipments carried, in shipment order, each with the cost layer and unit cost
 * of its dispatch. A booking takes the next ones nobody has brought back: not an earlier case booking, and not an old
 * route (a refund that restocked or put goods in transit, a returns-inbox restock, a return scan). Read under the order
 * lock: every route that brings units back takes it first.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { groupBWillCostDispatched } from '@/lib/domain/accounting/daily-batch-group-b-lock'
import { FULLY_SHIPPED_TERMINAL_STATUSES } from '@/lib/domain/accounting/revenue-recognition'
import { isStockTrackedProductType } from '@/lib/domain/inventory/backorder-policy'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { readLiveCaseReceipts } from '@/lib/domain/returns/case-receipts'
import { loadReturnCostPool } from '@/lib/domain/sales/refund-service'
import { loadReturnQuantities } from '@/lib/domain/sales/scanned-return-order'
import { lineFulfillmentRequirements } from '@/lib/products/fulfillment-requirement-snapshot'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'

const ZERO = toDecimal(0)
const smaller = (a: Decimal, b: Decimal): Decimal => (a.lt(b) ? a : b)
const atLeastZero = (value: Decimal): Decimal => (value.gt(0) ? value : ZERO)

export type DispatchedUnits = {
  /** Null on an order finished with no shipment record (an older import). */
  shipmentId: string | null
  shipmentLineId: string | null
  /** Null when the cost of the dispatch is not on record. */
  costLayerId: string | null
  poLineId: string | null
  qty: Decimal
  unitCostBase: Decimal | null
  sentAt: Date
  /** The cost of these units is, or will be, in Cost of goods sold. */
  costed: boolean
}

/** One unit entry a booking recorded (ReturnCaseReceipt.unitCosts). */
export type BookedUnits = { shipmentLineId: string | null; costLayerId: string | null; qty: string; unitCostBase: string | null }

export function bookedUnitsOf(unitCosts: Prisma.JsonValue): BookedUnits[] {
  const units = (unitCosts as { units?: unknown } | null)?.units
  return Array.isArray(units) ? (units as BookedUnits[]) : []
}

export type OrderUnits = {
  orderId: string
  lines: ReadonlyMap<string, { productId: string | null; warrantyReplacement: boolean; requirements: ReadonlyArray<{ productId: string; factor: Decimal }>; unreadable: boolean }>
  /** What left, per (order line, product). */
  dispatched: ReadonlyMap<string, DispatchedUnits[]>
  /** What case bookings took, per (order line, product). */
  caseUnits: ReadonlyMap<string, BookedUnits[]>
  /** What the old routes brought back and name the order line, per (order line, product). */
  oldByLine: ReadonlyMap<string, Decimal>
  /** Everything the old routes brought back, per product (includes what names no line). */
  oldByProduct: ReadonlyMap<string, Decimal>
  /** Which shipments the old refunds say their units came from, per (shipment, product). */
  oldByShipment: ReadonlyMap<string, Decimal>
  /** The unit costs the old routes' restocks entered stock at: per (order line, product), or per product where no line is named. */
  oldCosts: ReadonlyMap<string, ReadonlyArray<{ unitCostBase: Decimal; qty: Decimal }>>
}

export const unitKey = (a: string, b: string): string => `${a}|${b}`

const add = (map: Map<string, Decimal>, key: string, qty: Decimal): void => {
  map.set(key, (map.get(key) ?? ZERO).add(qty))
}

export async function readOrderUnits(tx: Prisma.TransactionClient, orderId: string): Promise<OrderUnits> {
  const order = await tx.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      id: true, status: true, shippedAt: true, externalCreatedAt: true, createdAt: true,
      revenueDeferredDate: true, accountingInvoiceId: true,
      lines: {
        select: {
          id: true, productId: true, qty: true, fulfillmentRequirements: true, warrantyReplacement: true,
          product: { select: { type: true } },
        },
      },
    },
  })
  const graph = await loadFulfillmentProductGraph(tx, order.lines.flatMap((line) => (line.productId ? [line.productId] : [])))
  const shipments = await tx.shipment.findMany({
    where: { orderId, status: 'SHIPPED', releaseOnly: false },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true, shippedAt: true, createdAt: true, shipmentJournalDate: true, cogsRelievedFromInventoryAt: true,
      lines: { orderBy: { id: 'asc' }, select: { id: true, lineId: true, productId: true, qty: true, costLayerSnapshot: true } },
    },
  })
  const willCost = groupBWillCostDispatched(order)

  const dispatched = new Map<string, DispatchedUnits[]>()
  const push = (key: string, units: DispatchedUnits) => dispatched.set(key, [...(dispatched.get(key) ?? []), units])
  for (const shipment of shipments) {
    const sentAt = shipment.shippedAt ?? shipment.createdAt
    const costed = willCost || shipment.shipmentJournalDate !== null || shipment.cogsRelievedFromInventoryAt !== null
    for (const line of shipment.lines) {
      const key = unitKey(line.lineId, line.productId)
      const pool = (await loadReturnCostPool(tx, [{ id: shipment.id, lines: [line] }])).get(key) ?? []
      let left = toDecimal(line.qty)
      for (const entry of pool) {
        const qty = smaller(toDecimal(entry.qty), left)
        if (!qty.gt(0)) continue
        left = left.sub(qty)
        push(key, {
          shipmentId: shipment.id, shipmentLineId: line.id, costLayerId: entry.costLayerId, poLineId: entry.poLineId,
          qty, unitCostBase: toDecimal(entry.unitCostBase), sentAt, costed,
        })
      }
      if (left.gt(0)) {
        push(key, { shipmentId: shipment.id, shipmentLineId: line.id, costLayerId: null, poLineId: null, qty: left, unitCostBase: null, sentAt, costed })
      }
    }
  }

  const finished = (FULLY_SHIPPED_TERMINAL_STATUSES as readonly string[]).includes(order.status)
  const lines: Map<string, OrderUnits['lines'] extends ReadonlyMap<string, infer V> ? V : never> = new Map()
  for (const line of order.lines) {
    const requirements = line.productId
      ? lineFulfillmentRequirements({ id: line.id, productId: line.productId, fulfillmentRequirements: line.fulfillmentRequirements }, graph)
      : []
    const carried = shipments.flatMap((shipment) => shipment.lines.filter((row) => row.lineId === line.id))
    const unreadable = carried.some((row) => !requirements.some((requirement) => requirement.productId === row.productId && requirement.factor.gt(0)))
    lines.set(line.id, { productId: line.productId, warrantyReplacement: line.warrantyReplacement === true, requirements, unreadable })
    // No shipment record says what left: an order finished without any (older imports), or a line without stock
    // tracking, which never gets a shipment line. Everything on it counts as sent, at a cost that is not on record.
    const tracked = !line.product || isStockTrackedProductType(line.product.type)
    const sentWithoutRecord = shipments.length === 0 ? finished : !tracked && carried.length === 0
    if (!sentWithoutRecord) continue
    for (const requirement of requirements) {
      push(unitKey(line.id, requirement.productId), {
        shipmentId: null, shipmentLineId: null, costLayerId: null, poLineId: null,
        qty: toDecimal(line.qty).mul(requirement.factor), unitCostBase: null,
        sentAt: order.shippedAt ?? order.externalCreatedAt ?? order.createdAt, costed: true,
      })
    }
  }

  const caseUnits = new Map<string, BookedUnits[]>()
  for (const receipt of await readLiveCaseReceipts(tx, orderId)) {
    const key = unitKey(receipt.salesOrderLineId, receipt.productId)
    caseUnits.set(key, [...(caseUnits.get(key) ?? []), ...bookedUnitsOf(receipt.unitCosts)])
  }

  return { orderId, lines, dispatched, caseUnits, ...(await readOldRouteUnits(tx, order, lines)) }
}

/**
 * What the old routes brought back, or have on the way back:
 *  - the stock movements of refunds that restocked and of returns-inbox and scan restocks (net of the same units twice);
 *  - units a refund has in transit that have not arrived (its return expectation);
 *  - a refund that asked for a restock which has not been booked yet (its accounting is to be retried): what it will take.
 * A refund deleted later gives its units back, because it then drops out of all three.
 */
async function readOldRouteUnits(
  tx: Prisma.TransactionClient,
  order: { id: string; status: string },
  lines: OrderUnits['lines'],
): Promise<Pick<OrderUnits, 'oldByLine' | 'oldByProduct' | 'oldByShipment' | 'oldCosts'>> {
  const oldByLine = new Map<string, Decimal>()
  const oldByProduct = new Map<string, Decimal>()
  const oldByShipment = new Map<string, Decimal>()
  const booked = await loadReturnQuantities(tx, order, { includeCaseReceipts: false })
  for (const [productId, quantities] of booked) add(oldByProduct, productId, quantities.returned)

  const refunds = await tx.salesOrderRefund.findMany({
    where: { orderId: order.id, deletedAt: null },
    select: {
      id: true, returnWarehouseId: true, chargeback: true, returnShipmentQty: true, accountingRetryRequired: true,
      returnExpectation: { select: { lines: { select: { refundLineId: true, productId: true, qty: true, qtyReceived: true } } } },
      lines: { select: { id: true, salesOrderLineId: true, productId: true, qty: true, bookedUnshippedQty: true } },
    },
  })
  const orderLineOfRefundLine = new Map(refunds.flatMap((refund) => refund.lines.map((line) => [line.id, line.salesOrderLineId] as const)))
  const attribute = (refundLineId: string | null | undefined, productId: string, qty: Decimal) => {
    const orderLineId = refundLineId ? orderLineOfRefundLine.get(refundLineId) : null
    if (orderLineId) add(oldByLine, unitKey(orderLineId, productId), qty)
  }
  const inbox = await tx.wmsReturnsInbox.findMany({ where: { orderId: order.id }, select: { id: true } })
  const restocks = await tx.stockMovement.findMany({
    where: {
      type: 'RETURN_INBOUND',
      OR: [
        { referenceType: 'SalesOrderRefund', referenceId: { in: refunds.map((refund) => refund.id) } },
        { referenceType: 'WmsReturnsInbox', referenceId: { in: inbox.map((row) => row.id) } },
      ],
    },
    select: { id: true, productId: true, qty: true, referenceType: true, referenceId: true, idempotencyKey: true },
  })
  const movements = restocks.filter((movement) => movement.referenceType === 'SalesOrderRefund')
  const refundLineOf = (movement: { idempotencyKey: string | null }) => movement.idempotencyKey?.match(/:line:([^:]+):/)?.[1]
  for (const movement of movements) attribute(refundLineOf(movement), movement.productId, toDecimal(movement.qty))

  const oldCosts = new Map<string, Array<{ unitCostBase: Decimal; qty: Decimal }>>()
  const restockById = new Map(restocks.map((movement) => [movement.id, movement]))
  const layers = await tx.costLayer.findMany({
    where: { returnMovementId: { in: restocks.map((movement) => movement.id) } },
    select: { returnMovementId: true, receivedQty: true, unitCostBase: true },
    orderBy: [{ createdSeq: 'asc' }],
  })
  for (const layer of layers) {
    const movement = restockById.get(layer.returnMovementId!)!
    const refundLineId = movement.referenceType === 'SalesOrderRefund' ? refundLineOf(movement) : undefined
    const orderLineId = refundLineId ? orderLineOfRefundLine.get(refundLineId) : null
    const key = orderLineId ? unitKey(orderLineId, movement.productId) : movement.productId
    oldCosts.set(key, [...(oldCosts.get(key) ?? []), { unitCostBase: toDecimal(layer.unitCostBase), qty: toDecimal(layer.receivedQty) }])
  }

  const moved = new Set(movements.map((movement) => movement.referenceId))
  for (const refund of refunds) {
    if (Array.isArray(refund.returnShipmentQty)) {
      for (const entry of refund.returnShipmentQty as Array<{ shipmentId?: string; productId?: string; qty?: number }>) {
        if (entry?.shipmentId && entry.productId && Number(entry.qty) > 0) add(oldByShipment, unitKey(entry.shipmentId, entry.productId), toDecimal(Number(entry.qty)))
      }
    }
    if (refund.returnExpectation) {
      for (const line of refund.returnExpectation.lines) {
        const awaited = atLeastZero(toDecimal(line.qty).sub(line.qtyReceived))
        if (!awaited.gt(0)) continue
        add(oldByProduct, line.productId, awaited)
        attribute(line.refundLineId, line.productId, awaited)
      }
      continue
    }
    if (!refund.returnWarehouseId || refund.chargeback || refund.returnShipmentQty !== null || moved.has(refund.id) || !refund.accountingRetryRequired) continue
    for (const line of refund.lines) {
      if (!line.salesOrderLineId) continue
      const units = atLeastZero(toDecimal(line.qty).sub(line.bookedUnshippedQty ?? 0))
      for (const requirement of lines.get(line.salesOrderLineId)?.requirements ?? []) {
        const qty = units.mul(requirement.factor)
        if (!qty.gt(0)) continue
        add(oldByProduct, requirement.productId, qty)
        add(oldByLine, unitKey(line.salesOrderLineId, requirement.productId), qty)
      }
    }
  }
  return { oldByLine, oldByProduct, oldByShipment, oldCosts }
}

const total = (rows: ReadonlyArray<{ qty: Decimal | string }>): Decimal => rows.reduce((sum, row) => sum.add(toDecimal(row.qty)), ZERO)

/**
 * The next `qty` units of an order line that nobody has brought back, or how many there are when there are fewer.
 *
 * Old-route units that name no line are limited per product over the whole order, and are taken off the lines in the
 * order they were sent.
 */
export function pickReturnUnits(
  units: OrderUnits,
  salesOrderLineId: string,
  productId: string,
  qty: Decimal,
): { picked: DispatchedUnits[] } | { available: Decimal } {
  const key = unitKey(salesOrderLineId, productId)
  const sent = units.dispatched.get(key) ?? []
  const keys = [...units.dispatched.keys()].filter((other) => other.endsWith(`|${productId}`))
  const caseTaken = (lineKey: string) => total(units.caseUnits.get(lineKey) ?? [])
  const sentOf = (lineKey: string) => total(units.dispatched.get(lineKey) ?? [])
  const attributed = (lineKey: string) => smaller(units.oldByLine.get(lineKey) ?? ZERO, atLeastZero(sentOf(lineKey).sub(caseTaken(lineKey))))
  const lineFree = atLeastZero(sentOf(key).sub(caseTaken(key)).sub(attributed(key)))
  const oldTotal = units.oldByProduct.get(productId) ?? ZERO
  const productFree = atLeastZero(keys.reduce((sum, other) => sum.add(sentOf(other)).sub(caseTaken(other)), ZERO).sub(oldTotal))
  const available = smaller(lineFree, productFree)
  if (qty.gt(available)) return { available }

  let unattributed = atLeastZero(oldTotal.sub(keys.reduce((sum, other) => sum.add(attributed(other)), ZERO)))
  let share = ZERO
  const inSendingOrder = [...keys].sort((a, b) => (units.dispatched.get(a)![0].sentAt.getTime() - units.dispatched.get(b)![0].sentAt.getTime()) || a.localeCompare(b))
  for (const other of inSendingOrder) {
    const takes = smaller(unattributed, atLeastZero(sentOf(other).sub(caseTaken(other)).sub(attributed(other))))
    unattributed = unattributed.sub(takes)
    if (other === key) share = takes
  }

  // Take off what is gone: first exactly what case bookings recorded, then the old routes' count, from the shipments
  // their refunds name and otherwise from the first sent.
  const left = sent.map((entry) => entry.qty)
  for (const booked of units.caseUnits.get(key) ?? []) {
    let remaining = toDecimal(booked.qty)
    for (const exact of [true, false]) {
      sent.forEach((entry, i) => {
        const same = entry.shipmentLineId === booked.shipmentLineId && entry.costLayerId === booked.costLayerId
        if (exact ? !same : entry.shipmentLineId !== booked.shipmentLineId) return
        const take = smaller(remaining, left[i])
        left[i] = left[i].sub(take)
        remaining = remaining.sub(take)
      })
    }
  }
  let skip = attributed(key).add(smaller(share, atLeastZero(lineFree.sub(qty))))
  const named = new Map(units.oldByShipment)
  const fromNamed = (entry: DispatchedUnits) => (entry.shipmentId ? named.get(unitKey(entry.shipmentId, productId)) ?? ZERO : ZERO)
  const drop = (i: number, qtyGone: Decimal): Decimal => {
    const take = smaller(smaller(qtyGone, left[i]), skip)
    if (!take.gt(0)) return ZERO
    left[i] = left[i].sub(take)
    skip = skip.sub(take)
    const shipmentId = sent[i]!.shipmentId
    if (shipmentId) named.set(unitKey(shipmentId, productId), atLeastZero(fromNamed(sent[i]!).sub(take)))
    return take
  }
  // First the units whose cost an old restock is known to have entered stock at, so that no dispatched cost is brought
  // back twice; then, for the rest of the count, the shipments the refunds name, and then the first sent.
  for (const gone of [...(units.oldCosts.get(key) ?? []), ...(units.oldCosts.get(productId) ?? [])]) {
    let remaining = gone.qty
    for (const namedOnly of [true, false]) {
      sent.forEach((entry, i) => {
        if (entry.unitCostBase === null || !entry.unitCostBase.eq(gone.unitCostBase)) return
        if (namedOnly && !fromNamed(entry).gt(0)) return
        remaining = remaining.sub(drop(i, namedOnly ? smaller(remaining, fromNamed(entry)) : remaining))
      })
    }
  }
  sent.forEach((entry, i) => { drop(i, fromNamed(entry)) })
  sent.forEach((_, i) => { drop(i, left[i]!) })

  const picked: DispatchedUnits[] = []
  let wanted = qty
  sent.forEach((entry, i) => {
    const take = smaller(wanted, left[i])
    if (!take.gt(0)) return
    picked.push({ ...entry, qty: take })
    wanted = wanted.sub(take)
  })
  return wanted.gt(0) ? { available: qty.sub(wanted) } : { picked }
}
