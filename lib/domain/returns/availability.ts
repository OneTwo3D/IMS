/**
 * WHAT CAN STILL BE RETURNED OR CANCELLED on an order, per order line: ordered, less what refunds outside a case already
 * took, less what return cases hold; split into units not yet shipped and units shipped. Whoever acts on the figure reads
 * it under the order lock (lib/domain/returns/service.ts does).
 */
import type { Prisma, ReturnCaseRoute } from '@/app/generated/prisma/client'
import { coverOf } from '@/lib/domain/returns/case-cover'
import { FULLY_SHIPPED_TERMINAL_STATUSES } from '@/lib/domain/accounting/revenue-recognition'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { neverShippingLineIds } from '@/lib/domain/returns/stage'
import { loadNettedRefundLines } from '@/lib/domain/sales/refund-demand-netting'
import { refundLimits } from '@/lib/domain/sales/refund-limits'
import { lineFulfillmentRequirements } from '@/lib/products/fulfillment-requirement-snapshot'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'

export type LineUnits = {
  salesOrderLineId: string
  productId: string | null
  sku: string | null
  description: string
  ordered: Decimal
  /** Whole line units that have left, in part or in full. Always 0 for a line that never ships. */
  shipped: Decimal
  /** Of `shipped`, units that left with every part: only those can come back whole. Absent: all of them. */
  shippedWhole?: Decimal
  /** What has left of each thing the line is made of, in units of that thing. */
  despatched: ReadonlyMap<string, Decimal>
  /** A shipment of this line carries goods the line is not made of: nothing of it can be counted, and only it is blocked. */
  unreadable: boolean
  neverShips: boolean
  /** What one unit of the line is made of. A kit has several parts, or one with a factor other than 1. */
  requirements: ReadonlyArray<{ productId: string; factor: Decimal }>
  /** Units refunds made outside a case refunded, and the part of them that cancelled rather than came back. */
  refundedOutside: Decimal
  cancelledOutside: Decimal
}

/** What a case line holds of an order line. `route` is null while the case is undecided and the request named none. */
export type UnitClaim = {
  salesOrderLineId: string
  componentProductId: string | null
  route: ReturnCaseRoute | null
  qty: Decimal
}

export type LineAvailability = {
  unshipped: Decimal
  shipped: Decimal
  /** Parts of one kit component that may still come back on their own, in units of the component. */
  component: (productId: string) => Decimal
}

const ZERO = toDecimal(0)
const atLeastZero = (value: Decimal): Decimal => (value.gt(0) ? value : ZERO)
const smaller = (a: Decimal, b: Decimal): Decimal => (a.lt(b) ? a : b)

/** Said with a refusal when a kit of the line was sent only in part. */
export function partSentHint(line: LineUnits): string {
  return line.shippedWhole && line.shippedWhole.lt(line.shipped) ? ' A kit of which only part has been sent cannot come back whole: claim the single parts that left.' : ''
}

export function isKitLine(line: LineUnits): boolean {
  return line.requirements.length > 1 || line.requirements.some((requirement) => !requirement.factor.eq(1))
}

export function computeAvailability(line: LineUnits, claims: readonly UnitClaim[]): LineAvailability {
  if (line.unreadable) return { unshipped: ZERO, shipped: ZERO, component: () => ZERO }
  const mine = claims.filter((claim) => claim.salesOrderLineId === line.salesOrderLineId)
  const sum = (rows: readonly UnitClaim[]) => rows.reduce((total, claim) => total.add(claim.qty), ZERO)
  const whole = mine.filter((claim) => claim.componentProductId === null)
  const cancel = sum(whole.filter((claim) => claim.route === 'CANCEL'))
  const back = sum(whole.filter((claim) => claim.route === 'RETURN'))
  const undecided = sum(whole.filter((claim) => claim.route === null))
  const partClaimed = (productId: string) => sum(mine.filter((claim) => claim.componentProductId === productId))
  // Kit units broken into by single parts coming back.
  let brokenKits = ZERO
  for (const requirement of line.requirements) {
    if (!requirement.factor.gt(0)) continue
    const units = partClaimed(requirement.productId).div(requirement.factor).ceil()
    if (units.gt(brokenKits)) brokenKits = units
  }
  // An undecided claim takes unshipped units first, as approval does.
  const split = (broken: Decimal) => {
    const available = atLeastZero(line.ordered.sub(line.refundedOutside).sub(cancel).sub(back).sub(undecided).sub(broken))
    const unshipped = smaller(available, atLeastZero(line.ordered.sub(line.shipped).sub(line.cancelledOutside).sub(cancel).sub(undecided)))
    return { unshipped, shipped: available.sub(unshipped) }
  }
  const free = split(brokenKits)
  const shippedBeforeParts = split(ZERO).shipped
  // Whole units on their way back or paid back: what they take of each part is no longer there for another claim.
  const takenWhole = atLeastZero(line.shipped.sub(shippedBeforeParts))
  // A kit only part of which was sent cannot be waited for whole. The whole ones left are those every part of which left and
  // is claimed by nobody: a part claimed on its own comes out of the half sent kit where that one has it.
  let shipped = free.shipped
  if (line.shippedWhole && line.despatched.size > 0) {
    for (const requirement of line.requirements) {
      if (!requirement.factor.gt(0)) continue
      const loose = (line.despatched.get(requirement.productId) ?? ZERO).sub(takenWhole.mul(requirement.factor)).sub(partClaimed(requirement.productId))
      shipped = smaller(shipped, atLeastZero(loose.div(requirement.factor).floor()))
    }
  }
  return {
    unshipped: free.unshipped,
    shipped,
    component: (productId) => {
      const factor = line.requirements.find((requirement) => requirement.productId === productId)?.factor ?? ZERO
      // A part comes back only as far as that part was despatched, less what whole units on their way back already take.
      const despatched = atLeastZero((line.despatched.get(productId) ?? ZERO).sub(takenWhole.mul(factor)))
      return atLeastZero(smaller(shippedBeforeParts.mul(factor), despatched).sub(partClaimed(productId)))
    },
  }
}

/** Of these case lines, those of a case that was withdrawn or rejected. */
export async function deadCaseLineIds(client: Prisma.TransactionClient, caseLineIds: readonly string[]): Promise<Set<string>> {
  if (caseLineIds.length === 0) return new Set()
  const rows = await client.returnCaseLine.findMany({
    where: { id: { in: [...caseLineIds] }, returnCase: { OR: [{ rejectedAt: { not: null } }, { withdrawnAt: { not: null } }] } },
    select: { id: true },
  })
  return new Set(rows.map((row) => row.id))
}

/** The order's lines with their ordered, shipped and outside-refunded units. Writes nothing. */
export async function readOrderLineUnits(client: Prisma.TransactionClient, orderId: string): Promise<Map<string, LineUnits>> {
  const order = await client.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      status: true,
      lines: { select: { id: true, productId: true, sku: true, description: true, qty: true, fulfillmentRequirements: true } },
    },
  })
  const graph = await loadFulfillmentProductGraph(client, order.lines.flatMap((line) => (line.productId ? [line.productId] : [])))
  const neverShips = await neverShippingLineIds(client, order.lines.map((line) => line.id))
  const shipmentLines = await client.shipmentLine.findMany({
    where: { shipment: { orderId, status: 'SHIPPED' } },
    select: { lineId: true, productId: true, qty: true },
  })
  // An order finished with no shipment record (older imports): everything physical on it counts as sent.
  const finished = (FULLY_SHIPPED_TERMINAL_STATUSES as readonly string[]).includes(order.status)
  const sentWithoutRecord = shipmentLines.length === 0 && finished

  // Rows of no case, and rows a withdrawn or rejected case no longer claims.
  const where = {
    refund: { orderId, deletedAt: null }, salesOrderLineId: { not: null },
    OR: [{ returnCaseLineId: null }, { returnCaseLine: { returnCase: { OR: [{ rejectedAt: { not: null } }, { withdrawnAt: { not: null } }] } } }],
  }
  const gross = await client.salesOrderRefundLine.findMany({ where, select: { salesOrderLineId: true, qty: true } })
  const netted = gross.length === 0 ? [] : await loadNettedRefundLines(client, where, { awaitedAsReturned: true })
  const perLine = (rows: ReadonlyArray<{ salesOrderLineId: string | null; qty: unknown }>) => {
    const totals = new Map<string, Decimal>()
    for (const row of rows) {
      if (!row.salesOrderLineId) continue
      totals.set(row.salesOrderLineId, (totals.get(row.salesOrderLineId) ?? ZERO).add(toDecimal(row.qty as never)))
    }
    return totals
  }
  const refunded = perLine(gross)
  const cancelled = perLine(netted)
  // A part of a refund made elsewhere that answers a case is that case's claim: not counted twice. A withdrawn or rejected
  // case claims nothing, so what covered it counts as refunded outside a case again.
  const cover = coverOf(await client.salesOrderRefund.findMany({ where: { orderId, deletedAt: null }, select: { returnCaseCover: true } }))
  const dead = await deadCaseLineIds(client, cover.map((part) => part.caseLineId))
  for (const part of cover.filter((each) => !dead.has(each.caseLineId))) {
    for (const totals of part.route === 'CANCEL' ? [refunded, cancelled] : [refunded]) {
      const left = (totals.get(part.salesOrderLineId) ?? ZERO).sub(toDecimal(part.qty))
      totals.set(part.salesOrderLineId, left.gt(0) ? left : ZERO)
    }
  }

  return new Map(order.lines.map((line) => {
    const ordered = toDecimal(line.qty)
    const requirements = line.productId
      ? lineFulfillmentRequirements({ id: line.id, productId: line.productId, fulfillmentRequirements: line.fulfillmentRequirements }, graph)
      : []
    let shipped = ZERO
    let unreadable = false
    const despatched = new Map<string, Decimal>()
    if (!neverShips.has(line.id)) {
      // A line with no product (not recognised at import) has no shipment lines: on a finished order it counts as sent.
      if (sentWithoutRecord || (!line.productId && finished)) {
        shipped = ordered
        for (const requirement of requirements) despatched.set(requirement.productId, ordered.mul(requirement.factor))
      }
      const carried = new Map<string, Decimal>()
      for (const row of shipmentLines) {
        if (row.lineId === line.id) carried.set(row.productId, (carried.get(row.productId) ?? ZERO).add(toDecimal(row.qty)))
      }
      for (const [productId, qty] of carried) {
        const factor = requirements.find((requirement) => requirement.productId === productId)?.factor
        if (!factor?.gt(0)) {
          unreadable = true
          continue
        }
        despatched.set(productId, qty)
        // A kit unit with any part gone can no longer be cancelled.
        const units = qty.div(factor).ceil()
        if (units.gt(shipped)) shipped = units
      }
      shipped = smaller(shipped, ordered)
    }
    let shippedWhole = shipped
    for (const requirement of requirements) {
      if (!requirement.factor.gt(0) || !despatched.size) continue
      shippedWhole = smaller(shippedWhole, (despatched.get(requirement.productId) ?? ZERO).div(requirement.factor).floor())
    }
    return [line.id, {
      salesOrderLineId: line.id,
      productId: line.productId,
      sku: line.sku,
      description: line.description,
      ordered,
      shipped,
      shippedWhole,
      despatched,
      unreadable,
      neverShips: neverShips.has(line.id),
      requirements,
      refundedOutside: refunded.get(line.id) ?? ZERO,
      cancelledOutside: cancelled.get(line.id) ?? ZERO,
    }]
  }))
}

/**
 * What the order's return cases hold. A rejected or withdrawn case holds nothing.
 *
 * A withdrawal is recorded whatever is available, so it may ask for units another case already holds. `approving` names the
 * case being decided: a withdrawal opened AFTER it and not yet decided does not take units away from it.
 */
export async function readCaseClaims(client: Prisma.TransactionClient, orderId: string, approving?: { id: string; createdAt: Date }): Promise<UnitClaim[]> {
  const rows = await client.returnCaseLine.findMany({
    where: { returnCase: { orderId, rejectedAt: null, withdrawnAt: null, ...(approving ? { id: { not: approving.id } } : {}) } },
    select: {
      salesOrderLineId: true, componentProductId: true, route: true, requestedRoute: true, requestedQty: true, approvedQty: true,
      receivedQty: true, scrappedQty: true,
      salesOrderLine: { select: { qty: true } },
      returnCase: { select: { id: true, kind: true, createdAt: true, decidedAt: true } },
    },
  })
  const later = (other: { id: string; createdAt: Date }) => approving !== undefined
    && (other.createdAt.getTime() - approving.createdAt.getTime() || other.id.localeCompare(approving.id)) > 0
  return rows
    .filter((row) => !(row.returnCase.decidedAt === null && row.returnCase.kind === 'WITHDRAWAL' && later(row.returnCase)))
    .map((row) => {
      const decided = row.returnCase.decidedAt !== null
      // Goods booked in are held even beyond what was asked or approved: they came back.
      const agreed = toDecimal((decided ? row.approvedQty : row.requestedQty) ?? 0)
      // A withdrawal keeps what the customer asked for, but holds at most the line's quantity.
      const held = row.componentProductId === null ? smaller(agreed, toDecimal(row.salesOrderLine.qty)) : agreed
      const arrived = toDecimal(row.receivedQty).add(row.scrappedQty)
      return {
        salesOrderLineId: row.salesOrderLineId,
        componentProductId: row.componentProductId,
        route: arrived.gt(0) ? 'RETURN' : decided ? row.route : row.requestedRoute,
        qty: arrived.gt(held) ? arrived : held,
      }
    })
}

/** An order that sold for money and has none of it left to give back. A free order (a warranty replacement) is not one. */
export async function isRefundedInFull(client: Prisma.TransactionClient, orderId: string): Promise<boolean> {
  const order = await client.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: { totalBase: true, taxBase: true, storeCreditForeign: true, storeCreditAssessment: true, fxRateToBase: true, refunds: { where: { deletedAt: null }, select: { totalBase: true, totalsBasis: true } } },
  })
  const limits = refundLimits(order, order.refunds)
  // A legacy refund stored with its VAT cannot be taken off the net total: only the gross total covered says that nothing is left.
  if (!limits.allNet) return limits.netOrderTotal > 0 && limits.refunded >= limits.grossOrderTotal - 0.005
  return limits.netOrderTotal > 0 && limits.stillRefundable < 0.005
}

export type ReturnableLine = {
  salesOrderLineId: string
  sku: string | null
  description: string
  ordered: string
  /** Units that can still be cancelled (not shipped) and returned (shipped). */
  unshipped: string
  shipped: string
  neverShips: boolean
  /** What has shipped of this line cannot be counted: nothing of it is offered. */
  unreadable: boolean
}

/** "What can be returned" for one order. A figure to show; opening a case counts again under the order lock. */
export async function readReturnableLines(client: Prisma.TransactionClient, orderId: string): Promise<ReturnableLine[]> {
  const units = await readOrderLineUnits(client, orderId)
  const claims = await readCaseClaims(client, orderId)
  // Money refunded in full, by amount or by units: there is nothing left to claim.
  const spent = await isRefundedInFull(client, orderId)
  return [...units.values()].map((line) => {
    const free = spent ? { unshipped: ZERO, shipped: ZERO } : computeAvailability(line, claims)
    return {
      salesOrderLineId: line.salesOrderLineId,
      sku: line.sku,
      description: line.description,
      ordered: line.ordered.toFixed(),
      unshipped: free.unshipped.toFixed(),
      shipped: free.shipped.toFixed(),
      neverShips: line.neverShips,
      unreadable: line.unreadable,
    }
  })
}
