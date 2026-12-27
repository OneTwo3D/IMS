/**
 * THE HOLD A RETURN CASE PUTS ON ITS ORDER while units on it are not to be sent.
 *
 * The case has its own mark (`holdSetAt` / `holdReleasedAt`); the order carries `returnHoldAt` while any case holds it,
 * and the warehouse paths read that column beside the withdrawal hold (create-eligibility.ts). The hold stays until the
 * units are off the order: a refund of them, the case ending, the order being cancelled, or the units turning out to have
 * left already (return-dispatch.ts). A confirmed stop does not lift it: the order still asks for those units.
 *
 * The order is moved to ON_HOLD only from a status in which it could ship, and is moved back only by the case that put it
 * there, only when no hold of any kind is left. An order that was on hold already is released only
 * when that hold is known to have been for its payment, and the payment is in. Nothing here calls the storefront or the warehouse: the push sweep sees
 * the order on hold and pulls it back by its own rules.
 *
 * Called by `restageReturnCase` (stage.ts) before the stage is derived; the caller holds the order lock.
 */
import type { Prisma, SalesOrderStatus } from '@/app/generated/prisma/client'
import { toDecimal } from '@/lib/domain/math/decimal'
import { coverOf, orderRoom, type OrderRoomRow } from '@/lib/domain/returns/case-cover'
import { markWmsScopeDirtyInTx } from '@/lib/domain/wms/scope-dirty'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { claimAndQueueConfirmationOnReleaseInTx } from '@/lib/storefront-customer-email'
import { STOREFRONT_CONFIRMATION_KIND } from '@/lib/domain/storefront-customer-email/constants'

type Tx = Prisma.TransactionClient

/** Statuses the hold moves to ON_HOLD (each has that edge, and each can lead to a dispatch). */
const HOLDABLE: ReadonlySet<SalesOrderStatus> = new Set<SalesOrderStatus>(['PENDING_PAYMENT', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING'])

type HoldFacts = {
  id: string
  orderId: string
  decidedAt: Date | null
  rejectedAt: Date | null
  withdrawnAt: Date | null
  order: { status: SalesOrderStatus; noRefundClosedAt: Date | null } & OrderRoomRow
  lines: ReadonlyArray<{ id: string; salesOrderLineId: string; componentProductId: string | null; route: string | null; approvedQty: Prisma.Decimal | null; refundLines: ReadonlyArray<{ qty: Prisma.Decimal | null }> }>
}

/** True while the case has units of goods that are not to be sent and that no refund has taken off the order. */
function needsHold(row: HoldFacts, neverShips: ReadonlySet<string>): boolean {
  if (row.decidedAt === null || row.rejectedAt !== null || row.withdrawnAt !== null || row.order.status === 'CANCELLED') return false
  // Closed without a refund: nothing of the order ships any more, so nothing is left to hold back.
  if (row.order.noRefundClosedAt !== null) return false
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

async function claimConfirmation(tx: Tx, orderId: string, paidAt: Date, now: Date, nothingLeft: boolean): Promise<void> {
  if (nothingLeft) {
    // Nothing of the order is left to confirm. The claim is used up, so no later move of the order sends it either.
    await tx.salesOrder.updateMany({ where: { id: orderId, confirmationOnReleasePendingAt: { not: null } }, data: { confirmationOnReleasePendingAt: null } })
    return
  }
  // The payment decides whether the shop or IMS owes the e-mail; its age runs from now, because until now the case held the order.
  const claim = await claimAndQueueConfirmationOnReleaseInTx(tx, orderId, { releasedAt: paidAt, heldUntil: now })
  if (!claim.queued) return
  // Recorded here, in the same transaction: there is no step after the commit on this path.
  await tx.activityLog.create({
    data: {
      entityType: 'SALES_ORDER', entityId: orderId, action: 'storefront_customer_email_queued', tag: 'sales', level: 'INFO',
      description: 'Queued the order confirmation e-mail when the return case released its hold',
      metadata: { kind: STOREFRONT_CONFIRMATION_KIND },
    },
  })
}

/**
 * Whether an order that was on hold before a case took it over was waiting for its payment. Only on positive evidence written with the hold
 * itself (`holdAwaitsPaymentSince`: the storefront import; any later change of status clears it). No evidence means no: it stays on hold.
 */
async function holdAwaitedPayment(tx: Tx, orderId: string): Promise<boolean> {
  const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { holdAwaitsPaymentSince: true } })
  return order.holdAwaitsPaymentSince !== null
}

async function warnLeftOnHold(tx: Tx, orderId: string, caseId: string): Promise<void> {
  const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { id: true, orderNumber: true, externalOrderNumber: true } })
  await tx.activityLog.create({
    data: {
      entityType: 'SALES_ORDER', entityId: orderId, action: 'return_hold_left_on_hold', tag: 'sales', level: 'WARNING',
      description: `Order ${getSalesOrderReference(order)} was on hold before the return case and is now paid: check it and release it.`,
      metadata: { returnCaseId: caseId },
    },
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
    // ON_HOLD already, with no case holding it: remembered, so the release can judge whether that hold was for a payment that is
    // in by then (a bank transfer imported as on hold, paid before or while the case holds it).
    const heldAlready = order.status === 'ON_HOLD' && order.returnHoldAt === null
    await tx.returnCase.update({ where: { id: row.id }, data: { holdSetAt: now, holdReleasedAt: null, statusBeforeHold: move || heldAlready ? order.status : null } })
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
  let status = before
  if (restore && order.paidAt) {
    if (before === 'PENDING_PAYMENT') status = 'PROCESSING'
    // On hold before the case, and paid since: released only when that hold was for the payment. A person's hold stays a person's.
    else if (before === 'ON_HOLD') {
      if (await holdAwaitedPayment(tx, row.orderId)) status = 'PROCESSING'
      else await warnLeftOnHold(tx, row.orderId, row.id)
    }
  }
  await tx.salesOrder.update({
    where: { id: row.orderId },
    data: { returnHoldAt: null, ...(restore ? { status: status! } : {}) },
  })
  // Released into a status it can be despatched from, and paid: the order confirmation a held import owes its customer, claimed with the move.
  if (restore && order.paidAt && status !== 'ON_HOLD' && status !== 'PENDING_PAYMENT') {
    const room = orderRoom(row.order)
    await claimConfirmation(tx, row.orderId, order.paidAt, now, row.order.lines.length > 0 && row.order.lines.every((line) => !room.units(line.id).gt(0)))
  }
  await markWmsScopeDirtyInTx(tx, row.orderId)
  return true
}
