/**
 * STOPPING THE SHIPMENT: confirming that units a case does not want sent will not be. A person confirms
 * (`confirmStopped`, the caller checks `sales.process`), or IMS does where it is on record: the warehouse confirmed the
 * cancellation of the order, or the order was never sent to a warehouse.
 *
 * Nothing here talks to a warehouse. The case's hold (return-hold.ts) keeps the order back, and the push sweep pulls a
 * held order back by its own rules.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { coverOf, orderRoom, ORDER_ROOM_SELECT } from '@/lib/domain/returns/case-cover'
import { readOrderLineUnits } from '@/lib/domain/returns/availability'
import { ReturnCaseError } from '@/lib/domain/returns/errors'
import { restageReturnCase, unstoppedQty, type DerivedStage } from '@/lib/domain/returns/stage'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'

type Tx = Prisma.TransactionClient
type Client = Pick<typeof db, '$transaction'>

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const

const CHANGED_SINCE_LOADED = 'these units changed since the page was loaded: reload the page and check before confirming'

/** Is it on record that the warehouse will not send this order? Asked under the order lock. */
async function warehouseWillNotShip(tx: Tx, orderId: string): Promise<boolean> {
  if (await tx.shipment.count({ where: { orderId, status: { not: 'SHIPPED' } } }) > 0) return false
  const link = await tx.wmsOrderPushLink.findUnique({
    where: { orderId },
    select: { state: true, externalOrderId: true, attempts: true, dispatchedCallFloor: true, lastAttemptAt: true, cancelledAt: true },
  })
  if (link) {
    // The warehouse's own confirmation of a hold or a cancellation.
    if ((link.state === 'HELD' || link.state === 'CANCELLED') && link.cancelledAt !== null) return true
    // Queued and never tried: nothing has left IMS, and the hold keeps it that way.
    return link.state === 'PENDING_CREATE' && link.externalOrderId === null && link.attempts === 0 && link.dispatchedCallFloor === 0 && link.lastAttemptAt === null
  }
  // No link. With a warehouse system connected the order may have reached it by another route: a person confirms.
  return await tx.wmsConnection.count({ where: { active: true } }) === 0
}

/** CANCEL lines of goods of a case that are not yet confirmed stopped. */
async function linesToStop(tx: Tx, caseId: string) {
  const lines = await tx.returnCaseLine.findMany({
    where: { caseId, route: 'CANCEL' },
    select: {
      id: true, salesOrderLineId: true, componentProductId: true, approvedQty: true, stoppedQty: true,
      refundLines: { where: { refund: { deletedAt: null } }, select: { qty: true } },
      returnCase: { select: { order: { select: ORDER_ROOM_SELECT } } },
    },
  })
  return lines.filter((line) => {
    const { order } = line.returnCase
    if (line.componentProductId === null && !orderRoom(order).units(line.salesOrderLineId).gt(0)) return false
    const refunded = coverOf(order.refunds).filter((part) => part.caseLineId === line.id).reduce(
      (sum, part) => sum.add(toDecimal(part.qty)),
      line.refundLines.reduce((sum, row) => sum.add(toDecimal(row.qty ?? 0)), toDecimal(0)),
    )
    const settled = refunded.gt(line.stoppedQty) ? refunded : toDecimal(line.stoppedQty)
    return toDecimal(line.approvedQty ?? 0).gt(settled)
  })
}

async function markStopped(tx: Tx, lines: ReadonlyArray<{ id: string; approvedQty: Prisma.Decimal | null }>): Promise<void> {
  for (const line of lines) await tx.returnCaseLine.update({ where: { id: line.id }, data: { stoppedQty: line.approvedQty ?? 0 } })
}

/**
 * Confirm a case's units where nobody has to. The caller holds the order lock, has decided the case, and restages it
 * afterwards. Returns true when something was confirmed.
 */
export async function autoConfirmStoppedInTx(tx: Tx, orderId: string, caseId: string): Promise<boolean> {
  const lines = await linesToStop(tx, caseId)
  if (lines.length === 0 || !(await warehouseWillNotShip(tx, orderId))) return false
  await markStopped(tx, lines)
  return true
}

/** Every case still stopping: confirm what is now on record. One order lock per case, never two at once. */
export async function autoConfirmStoppedCases(client: typeof db = db, now: Date = new Date()): Promise<number> {
  const waiting = await client.returnCase.findMany({ where: { stage: 'STOPPING' }, select: { id: true, orderId: true }, orderBy: { id: 'asc' } })
  let confirmed = 0
  for (const { id, orderId } of waiting) {
    confirmed += await client.$transaction(async (tx) => {
      await lockSalesOrder(tx, orderId)
      const found = await tx.returnCase.findUnique({ where: { id }, select: { stage: true } })
      if (found?.stage !== 'STOPPING' || !(await autoConfirmStoppedInTx(tx, orderId, id))) return 0
      await restageReturnCase(tx, id, { code: 'stop_confirmed', now, data: { automatic: true } })
      return 1
    }, TX_OPTIONS)
  }
  return confirmed
}

/**
 * A person says the warehouse will not send these units. `caseLineIds` absent: every line of the case still to be stopped.
 * `lines` confirms some units of a line: `units` more than are confirmed or refunded now, at most what is left to stop.
 * `shown` is what was left to stop when the person looked: when that has changed, nothing is confirmed.
 * With `requestId`, asking the same again (a lost answer, a double press) confirms nothing more, and asking something else is refused.
 */
export async function confirmStopped(
  input: { caseId: string; caseLineIds?: readonly string[]; lines?: ReadonlyArray<{ caseLineId: string; units: number; shown: number }>; requestId?: string; actorId: string | null },
  now: Date,
  client: Client = db,
): Promise<DerivedStage> {
  return client.$transaction(async (tx) => {
    const located = await tx.returnCase.findUnique({ where: { id: input.caseId }, select: { orderId: true } })
    if (!located) throw new ReturnCaseError('case_not_found', 'return case not found')
    await lockSalesOrder(tx, located.orderId)
    const found = await tx.returnCase.findUniqueOrThrow({ where: { id: input.caseId }, select: { decidedAt: true, rejectedAt: true, withdrawnAt: true } })
    if (!found.decidedAt || found.rejectedAt || found.withdrawnAt) throw new ReturnCaseError('not_stoppable', 'this case has no units waiting to be stopped')
    const asked = JSON.stringify([[...(input.caseLineIds ?? [])].sort(), (input.lines ?? []).map((line) => [line.caseLineId, line.units]).sort()])
    if (input.requestId) {
      const events = await tx.returnCaseEvent.findMany({ where: { caseId: input.caseId, code: 'stop_confirmed' }, select: { data: true } })
      const before = events.map((event) => event.data as { requestId?: string; asked?: string } | null).find((data) => data?.requestId === input.requestId)
      if (before) {
        if (before.asked !== asked) throw new ReturnCaseError('idempotency_conflict', 'this retry key was used for a different confirmation')
        const now = await tx.returnCase.findUniqueOrThrow({ where: { id: input.caseId }, select: { stage: true, outcome: true } })
        return { stage: now.stage, outcome: now.outcome }
      }
    }
    const all = await linesToStop(tx, input.caseId)
    const named = input.lines ? input.lines.map((line) => line.caseLineId) : input.caseLineIds
    if (input.lines && (new Set(named).size !== input.lines.length || input.lines.some((line) => !all.some((each) => each.id === line.caseLineId)))) {
      throw new ReturnCaseError('not_stoppable', CHANGED_SINCE_LOADED)
    }
    const lines = (named ? all.filter((line) => named.includes(line.id)) : all).map((line) => {
      const approved = toDecimal(line.approvedQty ?? 0)
      const asked = input.lines?.find((each) => each.caseLineId === line.id)
      const refunded = line.refundLines.reduce((sum, row) => sum.add(toDecimal(row.qty ?? 0)), coverOf(line.returnCase.order.refunds)
        .filter((part) => part.caseLineId === line.id).reduce((sum, part) => sum.add(toDecimal(part.qty)), toDecimal(0)))
      const settled = refunded.gt(line.stoppedQty) ? refunded : toDecimal(line.stoppedQty)
      // What the page shows: never more than the order line still has (stage.ts).
      const waiting = unstoppedQty({
        route: 'CANCEL', approvedQty: approved, stoppedQty: toDecimal(line.stoppedQty), refundedQty: refunded,
        unitsLeft: line.componentProductId === null ? orderRoom(line.returnCase.order).units(line.salesOrderLineId) : undefined,
      })
      // Only what is confirmed is stored: should the order line get room again, the rest asks for its own confirmation.
      if (!asked) return { ...line, stopped: settled.add(waiting), confirmed: waiting }
      if (!waiting.equals(asked.shown)) throw new ReturnCaseError('not_stoppable', CHANGED_SINCE_LOADED)
      if (!Number.isInteger(asked.units) || asked.units <= 0 || toDecimal(asked.units).gt(waiting)) {
        throw new ReturnCaseError('not_stoppable', `enter how many will not be sent, from 1 to ${waiting.toFixed()}`)
      }
      return { ...line, stopped: settled.add(asked.units), confirmed: toDecimal(asked.units) }
    }).filter((line) => line.confirmed.gt(0))
    if (lines.length === 0) throw new ReturnCaseError('not_stoppable', 'this case has no units waiting to be stopped')

    // Units that have already left cannot be stopped: the dispatch turns them into units that come back.
    const units = await readOrderLineUnits(tx, located.orderId)
    for (const line of lines) {
      const orderLine = units.get(line.salesOrderLineId)
      const left: Decimal | undefined = orderLine?.ordered.sub(orderLine.shipped).sub(orderLine.cancelledOutside)
      if (!orderLine || (!orderLine.neverShips && left!.lt(line.stopped))) {
        throw new ReturnCaseError('not_stoppable', 'some of these units are no longer waiting to be sent: check the order before confirming')
      }
    }
    for (const line of lines) await tx.returnCaseLine.update({ where: { id: line.id }, data: { stoppedQty: line.stopped } })
    return restageReturnCase(tx, input.caseId, {
      code: 'stop_confirmed',
      now,
      actorId: input.actorId,
      data: {
        lines: lines.map((line) => ({ caseLineId: line.id, qty: line.confirmed.toFixed() })),
        ...(input.requestId ? { requestId: input.requestId, asked } : {}),
      },
    })
  }, TX_OPTIONS)
}
