/**
 * WHAT IS LEFT TO GIVE BACK ON AN ORDER, AS THE CASES SEE IT.
 *
 * A refund made outside a case that gives back units the case claims is recorded on the refund itself (`returnCaseCover`): a
 * refund row may answer several cases, or only part of one, so it cannot carry a single case line. The rows of that record
 * read like case refund rows (`coverRows`). The refund's own rows still count its units and money once.
 *
 * ROOM is what no refund has taken: of each order line's units and money, of the shipping and of the order as a whole. A case
 * owes nothing that no longer has room, so it can always end.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { PAID_UNITS_SELECT, paidUnitsOf } from '@/lib/domain/returns/case-paid-units'
import { REFUND_ROOM_ORDER_SELECT, refundLimitsOfOrder } from '@/lib/domain/sales/refund-limits'

export type CaseCover = { caseLineId: string; salesOrderLineId: string; route: 'CANCEL' | 'RETURN'; qty: string; foreign: string }

export function coverOf(refunds: ReadonlyArray<{ returnCaseCover?: unknown }>): CaseCover[] {
  return refunds.flatMap((refund) => (Array.isArray(refund.returnCaseCover) ? (refund.returnCaseCover as CaseCover[]) : []))
}

/** The covered parts as rows of a case refund: a unit not to be sent is a quantity, a returned one is paid for. */
export function coverRows(refunds: ReadonlyArray<{ returnCaseCover?: unknown }>) {
  return coverOf(refunds).map((cover) => ({
    returnCaseLineId: cover.caseLineId,
    salesOrderLineId: cover.salesOrderLineId,
    lineKind: 'sale',
    qty: cover.route === 'CANCEL' ? toDecimal(cover.qty) : toDecimal(0),
    paidForQty: cover.route === 'CANCEL' ? null : toDecimal(cover.qty),
    totalForeign: toDecimal(cover.foreign),
  }))
}

export const ORDER_ROOM_SELECT = {
  ...REFUND_ROOM_ORDER_SELECT,
  shippingBase: true,
  lines: { select: { id: true, qty: true, totalForeign: true, taxForeign: true } },
  refunds: {
    where: { deletedAt: null },
    select: {
      totalBase: true, totalsBasis: true, returnCaseCover: true,
      lines: { select: { salesOrderLineId: true, lineKind: true, qty: true, totalForeign: true, totalBase: true, ...PAID_UNITS_SELECT } },
    },
  },
} satisfies Prisma.SalesOrderSelect

export type OrderRoomRow = Prisma.SalesOrderGetPayload<{ select: typeof ORDER_ROOM_SELECT }>

export type OrderRoom = {
  /** Units of an order line that no refund has cancelled or paid for. */
  units(lineId: string): Decimal
  /** Money of one order line, or of any line when none is named, that no refund has given back. */
  money(lineId: string | null): boolean
  /** The same for goodwill and fees, which are paid out of what the items were paid: the shipping not yet refunded is not theirs. */
  itemMoney(lineId: string | null): boolean
  shipping(): boolean
}

export function orderRoom(order: OrderRoomRow): OrderRoom {
  const rows = order.refunds.flatMap((refund) => refund.lines)
  const itemRows = rows.filter((row) => row.lineKind !== 'shipping' && row.lineKind !== 'discount')
  // Whether money is left at all is judged by the order's own total, as `isRefundedInFull` does. The pennies its parts may lie above
  // it (`stillRefundableToCeiling`) only size a refund that is still due; they are not money a case can wait for.
  const { stillRefundable } = refundLimitsOfOrder(order, order.refunds)
  const orderHasMoney = stillRefundable > 0.005
  const shippingLeftBase = rows.filter((row) => row.lineKind === 'shipping')
    .reduce((left, row) => left.sub(toDecimal(row.totalBase)), toDecimal(order.shippingBase))
  const itemsHaveMoney = orderHasMoney && toDecimal(stillRefundable).sub(shippingLeftBase.gt(0) ? shippingLeftBase : toDecimal(0)).gt(0.005)
  const money = (lineId: string | null) => orderHasMoney && (lineId ? lineMoney(lineId) : order.lines.some((line) => lineMoney(line.id)))
  const lines = new Map(order.lines.map((line) => [line.id, line]))
  const lineMoney = (lineId: string) => {
    const line = lines.get(lineId)
    if (!line) return false
    return itemRows.filter((row) => row.salesOrderLineId === lineId).reduce((left, row) => left.sub(toDecimal(row.totalForeign ?? 0)), toDecimal(line.totalForeign)).gt(0.005)
  }
  return {
    units(lineId) {
      const left = itemRows.filter((row) => row.salesOrderLineId === lineId).reduce(
        (sum, row) => sum.sub(toDecimal(row.qty).gt(0) ? toDecimal(row.qty) : toDecimal(paidUnitsOf(row))),
        toDecimal(lines.get(lineId)?.qty ?? 0),
      )
      return left.gt(0) ? left : toDecimal(0)
    },
    money,
    itemMoney: (lineId) => itemsHaveMoney && money(lineId),
    shipping: () => orderHasMoney && rows.filter((row) => row.lineKind === 'shipping')
      .reduce((left, row) => left.sub(toDecimal(row.totalForeign ?? 0)), toDecimal(order.shippingForeign)).gt(0.005),
  }
}
