import { Prisma } from '@/app/generated/prisma/client'
import { toDecimal } from '@/lib/domain/math/decimal'
import { loadProvenReturnedUnitsByRefund, loadReturnableUnitsByRefund } from '@/lib/domain/sales/in-transit-returned-units'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'
import { lineFulfillmentRequirementQuantities, refundLineResolvableLine } from '@/lib/products/fulfillment-requirement-snapshot'

/**
 * Which part of a refund line is a CANCELLATION (nets out of outstanding demand) and which part is a
 * RETURN OF GOODS THAT ALREADY SHIPPED (does not).
 *
 * Every IMS demand/dispatch-cap/shortfall reader used to subtract the whole refunded quantity from
 * `ordered - shipped`. For a refund that returned already-dispatched goods that double-counts: line
 * ordered 10, 8 shipped, 2 of the shipped units returned and refunded, leaves 2 still to send; the
 * old arithmetic said 10 - 2 - 8 = 0, so the still-unshipped 2 were refused dispatch, dropped from
 * demand and the order read as complete.
 *
 * The returned portion is MEASURED, never presumed: only the RETURN_INBOUND movements that have
 * committed for a restocking refund, and the returns-inbox units a refund adopted, count, and per order line the cumulative returned units are capped
 * at the units that actually SHIPPED. A chargeback (the customer keeps the goods), a refund with no
 * return warehouse and a refund whose restock is still awaiting an accounting retry (no movement yet)
 * return nothing, so their whole quantity is a cancellation. Everything above the shipped quantity is
 * a cancellation too, so a refund of unshipped or backordered units still nets demand.
 *
 * A refund routed IN TRANSIT (`returnInTransit`, returns-in-transit switch) books no movement of its own, so its returned units are
 * measured by the physical-return proof instead (in-transit-returned-units.ts): only units proven back (booked into quarantine or a RESTOCK-type
 * warehouse, or a logged non-dismissed Fulfillable return) are goods that came back. The refund's quantity or return warehouse proves nothing.
 *
 * ONE computation: every reader goes through `loadNettedRefundLines`, so allocation, coverage, the
 * shipment build and the dispatch cap cannot disagree.
 */
type RefundNettingMarks = {
  returnWarehouseId?: string | null
  chargeback?: boolean | null
  accountingRetryRequired?: boolean | null
  /** Routed in transit: no RETURN_INBOUND of its own; its returned units are the ones the physical-return proof shows back. */
  returnInTransit?: boolean | null
  /** Set on a shop (storefront) refund: its stored unshipped number caps what can have come back. */
  externalRefundId?: number | null
  /** Returns-inbox units this refund adopted. They came back, although the refund keeps no return warehouse and books no movement. */
  inboxAdoptions?: ReadonlyArray<{ qty: Prisma.Decimal | number | string; inbox: { productId: string | null } }> | null
}

export type RefundLineForNetting = {
  /** The refund line's id: what a RETURN_INBOUND movement is attributed to (its idempotency key carries it). */
  id?: string
  salesOrderLineId: string | null
  productId: string | null
  qty: Prisma.Decimal | number | string
  refundId?: string
  refund?: RefundNettingMarks | null
  /** Units of this line recorded as cancelled before shipping (NULL: a refund older than the column). */
  bookedUnshippedQty?: Prisma.Decimal | number | string | null
}

type NettingClient = {
  stockMovement: { findMany: (args: never) => Promise<Array<{ referenceId: string | null; productId: string; qty: unknown; idempotencyKey?: string | null }>> }
  salesOrderLine: { findMany: (args: never) => Promise<Array<{ id: string; productId: string | null; fulfillmentRequirements: unknown }>> }
  shipmentLine: { findMany: (args: never) => Promise<Array<{ lineId: string; productId: string; qty: unknown }>> }
  returnCaseReceipt: { findMany: (args: never) => Promise<Array<{ productId: string; qty: unknown; caseLine: { salesOrderLineId: string } }>> }
}

function mayHaveReturned(refund: RefundNettingMarks | null | undefined): boolean {
  return !!refund && (!!refund.returnWarehouseId || !!refund.inboxAdoptions?.length) && !refund.chargeback
}

export type NettingOptions = {
  /**
   * Count the units of a return that is still awaited as if they had already come back (same shipped cap, same kit rule): an
   * in-transit refund's units not written off, and a restock that is still owed (accounting retry, nothing booked yet). For a
   * decision that cannot be undone, and so must not rest on units that may yet be owed again. Never for demand as it is now.
   */
  awaitedAsReturned?: boolean
}

/**
 * Returns the same lines with `qty` reduced to the part that is a cancellation (what may net out of
 * demand). Lines of refunds that cannot have returned goods are returned untouched and cost no extra query.
 */
export async function netRefundLinesForDemand<T extends RefundLineForNetting>(
  client: unknown,
  refundLines: T[],
  options: NettingOptions = {},
): Promise<T[]> {
  const returning = refundLines.filter((line) => line.salesOrderLineId && line.productId && mayHaveReturned(line.refund))
  // A refund that brought nothing back itself but is recorded as taking SENT units: they may be back on a return case.
  const onSentUnits = refundLines.filter((line) => line.salesOrderLineId && line.productId && line.refund && !line.refund.chargeback
    && !mayHaveReturned(line.refund) && line.bookedUnshippedQty != null && toDecimal(line.qty as never).gt(toDecimal(line.bookedUnshippedQty as never)))
  if (returning.length === 0 && onSentUnits.length === 0) return refundLines
  const c = client as NettingClient
  const receipts = onSentUnits.length === 0 ? [] : await c.returnCaseReceipt.findMany({
    where: { reversedAt: null, caseLine: { salesOrderLineId: { in: [...new Set(onSentUnits.map((line) => line.salesOrderLineId as string))] } } },
    select: { productId: true, qty: true, caseLine: { select: { salesOrderLineId: true } } },
  } as never)
  const backOnCases = new Set(receipts.map((receipt) => receipt.caseLine.salesOrderLineId))
  const fromCases = new Set(onSentUnits.filter((line) => backOnCases.has(line.salesOrderLineId as string)))
  const marked = [...returning, ...fromCases]
  if (marked.length === 0) return refundLines

  const measurableRefundIds = [...new Set(returning.filter((line) => line.refundId).map((line) => line.refundId as string))]
  const movements = measurableRefundIds.length > 0
    ? await c.stockMovement.findMany({
      where: { type: 'RETURN_INBOUND', referenceType: 'SalesOrderRefund', referenceId: { in: measurableRefundIds } },
      select: { referenceId: true, productId: true, qty: true, idempotencyKey: true },
    } as never)
    : []
  // Each movement is attributed to ITS refund line (the refund service writes one per refund line and
  // component, keyed with the line id), so one line can never take another line's return. A movement whose
  // key carries no line id (legacy) falls into a per-(refund, product) pool that only unattributed lines draw on.
  const REFUND_MOVEMENT_LINE = /:line:([^:]+):warehouse:/
  const markedLineIds = new Set(marked.map((line) => line.id).filter((id): id is string => !!id))
  const budget = new Map<string, Prisma.Decimal>()
  const attributedLines = new Set<string>()
  const budgetKey = (scope: string, productId: string) => `${scope}|${productId}`
  for (const movement of movements) {
    const refundLineId = movement.idempotencyKey?.match(REFUND_MOVEMENT_LINE)?.[1]
    const attributed = !!refundLineId && markedLineIds.has(refundLineId)
    if (attributed) attributedLines.add(refundLineId as string)
    const k = attributed
      ? budgetKey(`line:${refundLineId}`, movement.productId)
      : budgetKey(`refund:${movement.referenceId ?? ''}`, movement.productId)
    budget.set(k, (budget.get(k) ?? new Prisma.Decimal(0)).add(toDecimal(movement.qty as never)))
  }
  // A restock still owed has booked nothing yet (it books all its movements at once).
  const booked = new Set(movements.map((movement) => movement.referenceId))
  const restockAwaited = (line: T) => !!options.awaitedAsReturned && !line.refund?.returnInTransit && !!line.refund?.returnWarehouseId && !!line.refund?.accountingRetryRequired && !booked.has(line.refundId ?? '')
  // Adopted returns-inbox units are this refund's too (once per refund: its lines share one refund record). A pool of their own,
  // on top of a line's own movements: a refund can adopt some units and book in the rest itself.
  const adoptionsAdded = new Set<string>()
  for (const line of marked) {
    if (!line.refundId || adoptionsAdded.has(line.refundId)) continue
    adoptionsAdded.add(line.refundId)
    for (const adoption of line.refund?.inboxAdoptions ?? []) {
      if (!adoption.inbox.productId) continue
      const k = budgetKey(`adopted:${line.refundId}`, adoption.inbox.productId)
      budget.set(k, (budget.get(k) ?? new Prisma.Decimal(0)).add(toDecimal(adoption.qty as never)))
    }
  }
  // Units booked in on a return case: one pool per order line, drawn on by every refund of sent units of that line.
  for (const receipt of receipts) {
    const k = budgetKey(`case:${receipt.caseLine.salesOrderLineId}`, receipt.productId)
    budget.set(k, (budget.get(k) ?? new Prisma.Decimal(0)).add(toDecimal(receipt.qty as never)))
  }
  // In-transit refunds: the units proven physically back are this refund's budget (the unattributed per-refund pool).
  const inTransitRefundIds = [...new Set(marked.filter((line) => line.refund?.returnInTransit && line.refundId).map((line) => line.refundId as string))]
  if (inTransitRefundIds.length > 0) {
    const proven = await (options.awaitedAsReturned ? loadReturnableUnitsByRefund : loadProvenReturnedUnitsByRefund)(client, inTransitRefundIds)
    for (const [key, units] of proven) {
      const [refundId, productId] = key.split('\u0000')
      const k = budgetKey(`refund:${refundId}`, productId)
      budget.set(k, (budget.get(k) ?? new Prisma.Decimal(0)).add(units))
    }
  }

  const orderLineIds = [...new Set(marked.map((line) => line.salesOrderLineId as string))]
  const orderLines = await c.salesOrderLine.findMany({
    where: { id: { in: orderLineIds } },
    select: { id: true, productId: true, fulfillmentRequirements: true },
  } as never)
  const orderLineById = new Map(orderLines.map((line) => [line.id, line]))
  const productIds = [...new Set([
    ...orderLines.map((line) => line.productId).filter((id): id is string => !!id),
    ...marked.map((line) => line.productId as string),
  ])]
  const graph = await loadFulfillmentProductGraph(client as never, productIds)

  // Units that actually SHIPPED, per (order line, leaf product): the ceiling on what can have come back.
  const shippedRows = await c.shipmentLine.findMany({
    where: { lineId: { in: orderLineIds }, shipment: { status: 'SHIPPED' } },
    select: { lineId: true, productId: true, qty: true },
  } as never)
  const shippedByLineProduct = new Map<string, Prisma.Decimal>()
  for (const row of shippedRows) {
    const k = budgetKey(row.lineId, row.productId)
    shippedByLineProduct.set(k, (shippedByLineProduct.get(k) ?? new Prisma.Decimal(0)).add(toDecimal(row.qty as never)))
  }
  // Units of each order line already credited as "returned" by an earlier refund (the shipped cap is cumulative).
  const returnedByLine = new Map<string, Prisma.Decimal>()

  // Stable order (refund, then line id), so the cumulative shipped cap and the legacy pool are drawn down reproducibly.
  const ordered = [...marked].sort((a, b) =>
    (a.refundId ?? '').localeCompare(b.refundId ?? '') || (a.id ?? '').localeCompare(b.id ?? ''))
  const netByLine = new Map<T, Prisma.Decimal>()
  for (const line of ordered) {
    const qty = toDecimal(line.qty as never)
    const lineId = line.salesOrderLineId as string
    const resolvable = refundLineResolvableLine(
      { salesOrderLineId: lineId, productId: line.productId as string },
      orderLineById as never,
    )
    const perUnit = lineFulfillmentRequirementQuantities(resolvable, 1, graph)
    let cameBackUnits = qty
    let anyRequirement = false
    let shippedUnits: Prisma.Decimal | null = null
    const fromCase = fromCases.has(line)
    const budgetScope = fromCase ? `case:${lineId}` : line.id && attributedLines.has(line.id) ? `line:${line.id}` : `refund:${line.refundId ?? ''}`
    const isKit = perUnit.size > 1 || [...perUnit.values()].some((factor) => !factor.eq(1))
    for (const [componentId, factor] of perUnit) {
      if (!factor.gt(0)) continue
      anyRequirement = true
      const available = (budget.get(budgetKey(budgetScope, componentId)) ?? new Prisma.Decimal(0))
        .add(budget.get(budgetKey(`adopted:${line.refundId ?? ''}`, componentId)) ?? new Prisma.Decimal(0))
      if (!restockAwaited(line)) cameBackUnits = Prisma.Decimal.min(cameBackUnits, available.div(factor))
      const shipped = (shippedByLineProduct.get(budgetKey(lineId, componentId)) ?? new Prisma.Decimal(0)).div(factor)
      shippedUnits = shippedUnits === null ? shipped : Prisma.Decimal.min(shippedUnits, shipped)
    }
    if (!anyRequirement) cameBackUnits = new Prisma.Decimal(0)
    // A kit comes back in whole kits.
    if (isKit) cameBackUnits = cameBackUnits.floor()
    // At most what actually shipped, across every refund on the line.
    const shippedRoom = (shippedUnits ?? new Prisma.Decimal(0)).sub(returnedByLine.get(lineId) ?? new Prisma.Decimal(0))
    cameBackUnits = Prisma.Decimal.min(cameBackUnits, shippedRoom)
    // A shop refund recorded how many of these units had not shipped: at most the rest came back. The same for units back on a case.
    if ((fromCase || line.refund?.externalRefundId != null) && line.bookedUnshippedQty != null) {
      cameBackUnits = Prisma.Decimal.min(cameBackUnits, qty.sub(toDecimal(line.bookedUnshippedQty as never)))
    }
    if (cameBackUnits.lt(0)) cameBackUnits = new Prisma.Decimal(0)
    returnedByLine.set(lineId, (returnedByLine.get(lineId) ?? new Prisma.Decimal(0)).add(cameBackUnits))
    for (const [componentId, factor] of perUnit) {
      if (!factor.gt(0)) continue
      // Its own movements first, the rest from the adopted pool, so no adopted unit serves two lines.
      const own = budgetKey(budgetScope, componentId)
      const pooled = budgetKey(`adopted:${line.refundId ?? ''}`, componentId)
      const used = cameBackUnits.mul(factor)
      const fromOwn = Prisma.Decimal.min(used, Prisma.Decimal.max(new Prisma.Decimal(0), budget.get(own) ?? new Prisma.Decimal(0)))
      budget.set(own, (budget.get(own) ?? new Prisma.Decimal(0)).sub(fromOwn))
      budget.set(pooled, (budget.get(pooled) ?? new Prisma.Decimal(0)).sub(used.sub(fromOwn)))
    }
    netByLine.set(line, Prisma.Decimal.max(new Prisma.Decimal(0), qty.sub(cameBackUnits)))
  }

  return refundLines.map((line) => {
    const net = netByLine.get(line)
    return net === undefined ? line : { ...line, qty: net }
  })
}

export type NettedRefundLine = {
  id: string
  salesOrderLineId: string | null
  productId: string | null
  qty: Prisma.Decimal | number | string
  refundId: string
  refund: RefundNettingMarks & { orderId: string; returnWarehouseId: string | null; chargeback: boolean | null; accountingRetryRequired: boolean | null }
  bookedUnshippedQty?: Prisma.Decimal | number | string | null
}

type RefundLineReader = {
  salesOrderRefundLine: { findMany: (args: never) => Promise<NettedRefundLine[]> }
}

/**
 * THE one way every demand reader (allocation, unshipped trim, coverage selector, shipment build,
 * dispatch cap) loads an order's refund lines: read them, then net the returned-shipped-goods part out
 * of the quantity that cancels demand. Sites must not call `netRefundLinesForDemand` themselves.
 */
export async function loadNettedRefundLines(client: unknown, where: unknown, options?: NettingOptions): Promise<NettedRefundLine[]> {
  const rows = await (client as RefundLineReader).salesOrderRefundLine.findMany({
    where,
    select: {
      id: true,
      salesOrderLineId: true,
      productId: true,
      qty: true,
      refundId: true,
      bookedUnshippedQty: true,
      refund: {
        select: {
          orderId: true, returnWarehouseId: true, chargeback: true, accountingRetryRequired: true, returnInTransit: true,
          externalRefundId: true,
          inboxAdoptions: { select: { qty: true, inbox: { select: { productId: true } } } },
        },
      },
    },
  } as never)
  return netRefundLinesForDemand(client, rows, options)
}

/**
 * Units each order line no longer owes because they were refunded (netted, in the line's own units), for a
 * set of order lines from any number of orders, with ONE refund-line read. Demand reports use this.
 *
 * A refund line counts only under its own order, the line it names and that line's product, which is what
 * the shipment service's netting amounts to. Deleted refunds are ignored.
 */
export async function loadRefundedUnitsByOrderLine(
  client: unknown,
  lines: ReadonlyArray<{ id: string; orderId: string; productId: string | null }>,
  options?: NettingOptions,
): Promise<Map<string, Prisma.Decimal>> {
  const refunded = new Map<string, Prisma.Decimal>()
  if (lines.length === 0) return refunded
  const lineById = new Map(lines.map((line) => [line.id, line]))
  const orderIds = [...new Set(lines.map((line) => line.orderId))]
  for (const row of await loadNettedRefundLines(client, { refund: { orderId: { in: orderIds }, deletedAt: null } }, options)) {
    const line = row.salesOrderLineId ? lineById.get(row.salesOrderLineId) : undefined
    if (!line || line.orderId !== row.refund.orderId || line.productId !== row.productId) continue
    refunded.set(line.id, (refunded.get(line.id) ?? new Prisma.Decimal(0)).add(toDecimal(row.qty as never)))
  }
  return refunded
}
