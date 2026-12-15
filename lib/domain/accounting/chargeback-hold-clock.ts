import type { Prisma } from '@/app/generated/prisma/client'
import { REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK } from '@/lib/domain/accounting/removal-credit-note-lifecycle'
import { REMOVAL_HELD_FOR_CHARGEBACK_ACTION, WITHDRAWN_AHEAD_OF_CHARGEBACK_PHRASE } from '@/lib/domain/accounting/payment-removal-reconciliation'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'

/**
 * THE STALL CLOCK OF A REMOVAL HELD AHEAD OF A CHARGEBACK: when the earliest unresolved hold of an order began.
 *
 * Every hold writes a REMOVAL_HELD_FOR_CHARGEBACK_ACTION stamp in the transaction that makes it, and that stamp starts the clock. A hold made before the stamp existed has none: its withdrawal report is the start
 * time then (when it had a credit note), and with neither, the waiting removal's own creation time, the earliest moment it can have been held. That last fallback is an ESTIMATE ("held since no earlier than"): the
 * removal can have been recorded long before it was held. The one-off backfill (scripts/backfill-chargeback-hold-stamps.ts) stamps those holds, marked with BACKFILLED_HOLD_MARKER, so the clock no longer
 * depends on the fallback and a later stamped hold cannot move it; a backfilled stamp is still an estimate and the alert says "since no earlier than".
 */

export const PENDING_CHARGEBACK_RESOLUTION_ACTIONS = ['payment_removal_withdrawal_reopened', 'payment_removal_withdrawal_released', 'payment_removal_withdrawn_covered_by_reversal', 'payment_removal_withdrawn_without_chargeback']

/** Written into the description of a stamp made by the backfill, so a stamp whose time is an estimate can be told from one written by the hold itself. */
export const BACKFILLED_HOLD_MARKER = 'Backfilled: the hold time is estimated from the removal record, not read from the hold itself.'

export type HoldClockSource = 'stamp' | 'report' | 'removal-record'
export type HoldClock = { since: Date; source: HoldClockSource; estimated: boolean }
type Client = Pick<Prisma.TransactionClient, 'activityLog' | 'paymentRemovalReconciliation'>

/** The clock of an order's unresolved hold ahead of a chargeback, or null when it has none. */
export async function readChargebackHoldClock(client: Client, orderId: string): Promise<HoldClock | null> {
  const resolved = await client.activityLog.findFirst({ where: { entityId: orderId, action: { in: PENDING_CHARGEBACK_RESOLUTION_ACTIONS } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } })
  // Only a stamp or report that BELONGS to the current unresolved hold counts: made after the latest resolution, after the removal now waiting was recorded, and (for the report) worded as the withdrawal ahead of a
  // chargeback. The clock starts at the EARLIEST of the stamp and the report, so a stamped hold that follows a legacy one neither postpones the clock nor alerts the same wait a second time.
  const waiting = await client.paymentRemovalReconciliation.findFirst({ where: { orderId, kind: 'REMOVED', ledgerAction: REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } })
  const stamp = await client.activityLog.findFirst({ where: { entityId: orderId, action: REMOVAL_HELD_FOR_CHARGEBACK_ACTION, createdAt: { ...(waiting ? { gte: waiting.createdAt } : {}), ...(resolved ? { gt: resolved.createdAt } : {}) } }, orderBy: { createdAt: 'asc' }, select: { createdAt: true, description: true } })
  const legacy = waiting ? await client.activityLog.findFirst({
    where: { entityId: orderId, action: 'payment_removal_credit_note_withdrawn', description: { contains: WITHDRAWN_AHEAD_OF_CHARGEBACK_PHRASE }, createdAt: { gte: waiting.createdAt, ...(resolved ? { gt: resolved.createdAt } : {}) } },
    orderBy: { createdAt: 'asc' }, select: { createdAt: true },
  }) : null
  const stampClock = (): HoldClock => ({ since: stamp!.createdAt, source: 'stamp', estimated: (stamp!.description ?? '').includes(BACKFILLED_HOLD_MARKER) })
  if (stamp && legacy) return legacy.createdAt < stamp.createdAt ? { since: legacy.createdAt, source: 'report', estimated: false } : stampClock()
  if (stamp) return stampClock()
  if (legacy) return { since: legacy.createdAt, source: 'report', estimated: false }
  // Neither a stamp nor a matching report: the waiting removal's own creation time (an estimate, see above).
  return waiting ? { since: waiting.createdAt, source: 'removal-record', estimated: true } : null
}

export type HoldBackfillItem = { orderId: string; orderNumber: string; stampAt: Date }

const PAGE = 200

/** Orders holding a removal ahead of a chargeback whose clock rests on the fallback alone (no stamp, no report). Read only. */
export async function planChargebackHoldBackfill(client: Prisma.TransactionClient | (Client & Pick<Prisma.TransactionClient, never>)): Promise<HoldBackfillItem[]> {
  const out: HoldBackfillItem[] = []
  let after: string | null = null
  for (;;) {
    const rows: Array<{ orderId: string; order: { orderNumber: string | null; externalOrderNumber: string | null } }> = await client.paymentRemovalReconciliation.findMany({
      where: { kind: 'REMOVED', ledgerAction: REMOVAL_LEDGER_ACTION_WITHDRAWN_FOR_CHARGEBACK, ...(after ? { orderId: { gt: after } } : {}) },
      select: { orderId: true, order: { select: { orderNumber: true, externalOrderNumber: true } } },
      distinct: ['orderId'], orderBy: { orderId: 'asc' }, take: PAGE,
    })
    for (const r of rows) {
      const clock = await readChargebackHoldClock(client, r.orderId)
      if (clock?.source === 'removal-record') out.push({ orderId: r.orderId, orderNumber: r.order.orderNumber ?? r.order.externalOrderNumber ?? r.orderId, stampAt: await stampTimeFor(client, r.orderId, clock.since) })
    }
    if (rows.length < PAGE) break
    after = rows[rows.length - 1]!.orderId
  }
  return out
}

/** The time a backfilled stamp carries: the waiting removal's creation, or just after the latest resolution when that is later (a stamp at or before it would not count for the current hold). */
async function stampTimeFor(client: Client, orderId: string, waitingAt: Date): Promise<Date> {
  const resolved = await client.activityLog.findFirst({ where: { entityId: orderId, action: { in: PENDING_CHARGEBACK_RESOLUTION_ACTIONS } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } })
  return resolved && resolved.createdAt >= waitingAt ? new Date(resolved.createdAt.getTime() + 1) : waitingAt
}

/**
 * Stamps every planned order. Idempotent: each order is re-read under its lock and stamped only while its clock still rests on the fallback, so a re-run, or a hold stamped meanwhile, writes nothing.
 * Returns the order ids stamped.
 */
export async function applyChargebackHoldBackfill(client: Pick<Prisma.TransactionClient, '$transaction'> & Client & { $transaction: (fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => Promise<unknown> }, items: HoldBackfillItem[]): Promise<string[]> {
  const stamped: string[] = []
  for (const item of items) {
    const did = await client.$transaction(async (tx) => {
      await lockSalesOrder(tx, item.orderId)
      const clock = await readChargebackHoldClock(tx, item.orderId)
      if (clock?.source !== 'removal-record') return false
      const at = await stampTimeFor(tx, item.orderId, clock.since)
      await tx.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: item.orderId, action: REMOVAL_HELD_FOR_CHARGEBACK_ACTION, tag: 'accounting', level: 'INFO', createdAt: at, description: `A removal of order ${item.orderNumber} is held while the full reversal's chargeback is pending, since no earlier than ${at.toISOString().slice(0, 10)} (the exact time of the hold was not recorded). ${BACKFILLED_HOLD_MARKER}` } })
      return true
    })
    if (did) stamped.push(item.orderId)
  }
  return stamped
}
