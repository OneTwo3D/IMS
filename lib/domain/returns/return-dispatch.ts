/**
 * A DISPATCH ARRIVED FOR AN ORDER WITH RETURN CASES. Units a case wanted stopped that have left after all become units
 * that must come back (so the case is not left in "stopping" for ever); units already refunded as never sent that have
 * left reopen the case with a question for a person.
 *
 * Runs inside the dispatch transaction, after the shipment is marked shipped; the caller holds the order lock. An order
 * without a case is one read and no write.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { readOrderLineUnits } from '@/lib/domain/returns/availability'
import { coverRows } from '@/lib/domain/returns/case-cover'
import { restageReturnCase } from '@/lib/domain/returns/stage'

type Tx = Prisma.TransactionClient

export const SHIPPED_AFTER_REFUND_QUESTION = 'shipped_after_refund'

const ZERO = toDecimal(0)
const smaller = (a: Decimal, b: Decimal): Decimal => (a.lt(b) ? a : b)

/** Returns true when the order was held by a case and no longer is. */
export async function applyDispatchToReturnCases(tx: Tx, orderId: string, now: Date = new Date()): Promise<boolean> {
  const cases = await tx.returnCase.findMany({
    where: { orderId, decidedAt: { not: null }, rejectedAt: null, withdrawnAt: null },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true, openQuestion: true,
      lines: { where: { route: 'CANCEL', componentProductId: null }, orderBy: { id: 'asc' } },
    },
  })
  if (cases.every((found) => found.lines.length === 0)) return false
  const before = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { returnHoldAt: true } })
  const units = await readOrderLineUnits(tx, orderId)
  const marked = await tx.salesOrderRefundLine.findMany({
    where: { refund: { orderId, deletedAt: null }, returnCaseLine: { route: 'CANCEL' } },
    select: { returnCaseLineId: true, qty: true },
  })
  // And the parts a refund made elsewhere covered; a RETURN part has quantity 0 here.
  const refunds = await tx.salesOrderRefund.findMany({ where: { orderId, deletedAt: null }, select: { returnCaseCover: true } })
  const refundLines = [...marked, ...coverRows(refunds)]
  const refundedOf = (caseLineId: string) => refundLines.filter((row) => row.returnCaseLineId === caseLineId).reduce((sum, row) => sum.add(toDecimal(row.qty ?? 0)), ZERO)
  const changes = new Map<string, Array<{ salesOrderLineId: string; qty: string }>>()
  const questions = new Set<string>()

  for (const [salesOrderLineId, orderLine] of units) {
    const mine = cases.flatMap((found) => found.lines.filter((line) => line.salesOrderLineId === salesOrderLineId).map((line) => ({ found, line, refunded: refundedOf(line.id) })))
    if (mine.length === 0 || orderLine.neverShips || orderLine.shipped.isZero()) continue
    const open = mine.reduce((sum, entry) => sum.add(toDecimal(entry.line.approvedQty ?? 0).sub(entry.refunded)), ZERO)
    const refunded = mine.reduce((sum, entry) => sum.add(entry.refunded), ZERO)
    const gone = orderLine.shipped.add(orderLine.cancelledOutside).add(refunded)
    if (refunded.gt(0) && gone.gt(orderLine.ordered)) for (const entry of mine) if (entry.refunded.gt(0) && !entry.found.openQuestion) questions.add(entry.found.id)
    // How many of the units still to be stopped have left: the newest case gives way first.
    let left = smaller(smaller(open, orderLine.shipped), gone.add(open).sub(orderLine.ordered))
    for (const { found, line, refunded: covered } of mine) {
      if (!left.gt(0)) break
      const approved = toDecimal(line.approvedQty ?? 0)
      const moved = smaller(left, approved.sub(covered))
      if (!moved.gt(0)) continue
      left = left.sub(moved)
      if (moved.eq(approved)) {
        await tx.returnCaseLine.update({ where: { id: line.id }, data: { route: 'RETURN', stoppedQty: 0 } })
      } else {
        // Two lines from here: the agreed amount is divided by quantity, the rounding rest with the units that left.
        const kept = approved.sub(moved)
        const agreed = line.agreedNet === null ? null : toDecimal(line.agreedNet)
        const keptAgreed = agreed === null ? null : agreed.mul(kept).div(approved).toDecimalPlaces(4)
        await tx.returnCaseLine.update({
          where: { id: line.id },
          data: { approvedQty: kept, requestedQty: toDecimal(line.requestedQty).sub(moved), agreedNet: keptAgreed, stoppedQty: smaller(toDecimal(line.stoppedQty), kept) },
        })
        await tx.returnCaseLine.create({
          data: {
            caseId: found.id, salesOrderLineId, reasonId: line.reasonId, requestedQty: moved, requestedRoute: line.requestedRoute,
            route: 'RETURN', approvedQty: moved, agreedNet: agreed === null ? null : agreed.sub(keptAgreed!),
          },
        })
      }
      changes.set(found.id, [...(changes.get(found.id) ?? []), { salesOrderLineId, qty: moved.toFixed() }])
    }
  }

  for (const found of cases) {
    const moved = changes.get(found.id)
    const ask = questions.has(found.id)
    if (!moved && !ask) continue
    await tx.returnCase.update({
      where: { id: found.id },
      data: { ...(ask ? { openQuestion: SHIPPED_AFTER_REFUND_QUESTION } : {}) },
    })
    if (moved) await tx.returnCase.updateMany({ where: { id: found.id, rmaIssuedAt: null }, data: { rmaIssuedAt: now } })
    await restageReturnCase(tx, found.id, {
      code: moved ? 'dispatched_while_stopping' : SHIPPED_AFTER_REFUND_QUESTION,
      now,
      data: { lines: moved ?? [] },
    })
  }
  if (!before.returnHoldAt) return false
  const after = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { returnHoldAt: true } })
  return after.returnHoldAt === null
}
