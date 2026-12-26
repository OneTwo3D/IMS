/**
 * THE HOLD A RETURN CASE PUTS ON ITS ORDER while units on it are not to be sent.
 *
 * The case has its own mark (`holdSetAt` / `holdReleasedAt`); the order carries `returnHoldAt` while any case holds it,
 * and the warehouse paths read that column beside the withdrawal hold (create-eligibility.ts). The hold stays until the
 * units are off the order: a refund of them, the case ending, the order being cancelled, or the units turning out to have
 * left already (return-dispatch.ts). A confirmed stop does not lift it: the order still asks for those units.
 *
 * The order is moved to ON_HOLD only from a status in which it could ship, and is moved back only by the case that put it
 * there, only when no hold of any kind is left. Nothing here calls the storefront or the warehouse: the push sweep sees
 * the order on hold and pulls it back by its own rules.
 *
 * Called by `restageReturnCase` (stage.ts) before the stage is derived; the caller holds the order lock.
 */
import type { Prisma, SalesOrderStatus } from '@/app/generated/prisma/client'
import { toDecimal } from '@/lib/domain/math/decimal'
import { coverOf, orderRoom, type OrderRoomRow } from '@/lib/domain/returns/case-cover'
import { markWmsScopeDirtyInTx } from '@/lib/domain/wms/scope-dirty'

type Tx = Prisma.TransactionClient

/** Statuses the hold moves to ON_HOLD (each has that edge, and each can lead to a dispatch). */
const HOLDABLE: ReadonlySet<SalesOrderStatus> = new Set<SalesOrderStatus>(['PENDING_PAYMENT', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING'])

type HoldFacts = {
  id: string
  orderId: string
  decidedAt: Date | null
  rejectedAt: Date | null
  withdrawnAt: Date | null
  order: { status: SalesOrderStatus } & OrderRoomRow
  lines: ReadonlyArray<{ id: string; salesOrderLineId: string; componentProductId: string | null; route: string | null; approvedQty: Prisma.Decimal | null; refundLines: ReadonlyArray<{ qty: Prisma.Decimal | null }> }>
}

/** True while the case has units of goods that are not to be sent and that no refund has taken off the order. */
function needsHold(row: HoldFacts, neverShips: ReadonlySet<string>): boolean {
  if (row.decidedAt === null || row.rejectedAt !== null || row.withdrawnAt !== null || row.order.status === 'CANCELLED') return false
  const room = orderRoom(row.order)
  const cover = coverOf(row.order.refunds)
  return row.lines.some((line) => {
    if (line.route !== 'CANCEL' || neverShips.has(line.salesOrderLineId)) return false
    // Every unit of the line already refunded, by this case or otherwise: there is nothing left to hold back.
    if (line.componentProductId === null && !room.units(line.salesOrderLineId).gt(0)) return false
    const refunded = cover.filter((part) => part.caseLineId === line.id).reduce(
      (sum, part) => sum.add(toDecimal(part.qty)),
      line.refundLines.reduce((sum, entry) => sum.add(toDecimal(entry.qty ?? 0)), toDecimal(0)),
    )
    return toDecimal(line.approvedQty ?? 0).gt(refunded)
  })
}

/** Set or release the case's hold to match its facts. Returns true when it released one. */
export async function syncReturnHold(tx: Tx, row: HoldFacts, neverShips: ReadonlySet<string>, now: Date): Promise<boolean> {
  const needed = needsHold(row, neverShips)
  // Read again: an earlier case of the same order may have changed the order in this transaction.
  const mine = await tx.returnCase.findUniqueOrThrow({
    where: { id: row.id },
    select: { holdSetAt: true, holdReleasedAt: true, statusBeforeHold: true, order: { select: { status: true, paidAt: true, returnHoldAt: true, withdrawalHoldAt: true, withdrawalApprovedAt: true } } },
  })
  const holding = mine.holdSetAt !== null && mine.holdReleasedAt === null
  const order = mine.order

  if (needed) {
    if (holding && order.returnHoldAt !== null) return false
    const move = HOLDABLE.has(order.status)
    // ON_HOLD already, with no payment and no case holding it: it waits for its payment (a bank transfer imported as on hold). The
    // payment cannot move it while this case holds it, so the release has to.
    const awaitingPayment = order.status === 'ON_HOLD' && order.paidAt === null && order.returnHoldAt === null
    await tx.returnCase.update({ where: { id: row.id }, data: { holdSetAt: now, holdReleasedAt: null, statusBeforeHold: move || awaitingPayment ? order.status : null } })
    await tx.salesOrder.update({
      where: { id: row.orderId },
      data: { returnHoldAt: order.returnHoldAt ?? now, ...(move ? { status: 'ON_HOLD' as const } : {}) },
    })
    await markWmsScopeDirtyInTx(tx, row.orderId)
    return false
  }

  if (!holding) return false
  await tx.returnCase.update({ where: { id: row.id }, data: { holdReleasedAt: now } })
  const other = await tx.returnCase.findFirst({
    where: { orderId: row.orderId, id: { not: row.id }, holdSetAt: { not: null }, holdReleasedAt: null },
    orderBy: { holdSetAt: 'asc' },
    select: { id: true, holdSetAt: true, statusBeforeHold: true },
  })
  if (other) {
    // The order stays held for the other case, which takes over the duty of moving it back. A status recorded later than
    // the other's (a person had lifted the hold in between) replaces it.
    if (mine.statusBeforeHold !== null && (other.statusBeforeHold === null || mine.holdSetAt! > other.holdSetAt!)) {
      await tx.returnCase.update({ where: { id: other.id }, data: { statusBeforeHold: mine.statusBeforeHold } })
    }
    return true
  }
  const before = mine.statusBeforeHold as SalesOrderStatus | null
  // A withdrawal hold placed meanwhile keeps the order where it is: a person releases that one.
  const restore = before !== null && order.status === 'ON_HOLD' && order.withdrawalHoldAt === null && order.withdrawalApprovedAt === null
  await tx.salesOrder.update({
    where: { id: row.orderId },
    data: { returnHoldAt: null, ...(restore ? { status: (before === 'PENDING_PAYMENT' || before === 'ON_HOLD') && order.paidAt ? 'PROCESSING' : before } : {}) },
  })
  await markWmsScopeDirtyInTx(tx, row.orderId)
  return true
}
