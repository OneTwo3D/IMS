import type { Prisma } from '@/app/generated/prisma/client'
import { logActivityInTransaction } from '@/lib/activity-log'
import { isAssertedJournalRefusal } from '@/lib/domain/accounting/allocation-debit-posting-proof'
import { JOURNAL_PAYLOAD_SYNC_TYPES } from '@/lib/domain/accounting/journal-account-nets'
import { LEDGER_STANDING_SELECT, ledgerStanding, workSlotStanding } from '@/lib/domain/accounting/ledger-standing'
import { lockSalesOrder, reverseOrphanedAllocationPosting } from '@/lib/domain/sales/allocation-service'
import type { db } from '@/lib/db'

/**
 * RELEASING A FULL REFUND'S WITHHELD ALLOCATED INVENTORY REVERSAL AFTER THE JOURNALS IT WAITED ON WERE CHECKED IN THE LEDGER.
 *
 * `stageRefundAccountingReversals` withholds a refund's Allocated Inventory credit when a journal it depends on rests on an operator's assertion
 * (the Group A2 debit, an order-level reversal, a re-allocation trim's ALLOCATION_REVERSAL, or an earlier refund's reversal) and records the reason in
 * `allocationBasisUnresolved`. On a FULL refund nothing re-runs that staging, so once the journals are confirmed
 * (`confirmJournalVerifiedInLedger`) this is the one step that raises the credit.
 *
 * WHAT MAKES IT SAFE (each of these is a test):
 *   - SCOPED. It runs only for the orders of the journal that was JUST confirmed (`orderIdsOfConfirmedJournal`), never as a sweep, and never on the
 *     idempotent path of an already-confirmed journal (the caller's rule).
 *   - EVERY JOURNAL THE REFUSAL DEPENDS ON MUST READ CONFIRMED. Under the order lock, every journal-type sync row of the order (its own, its refunds',
 *     and the A2 batch row its stamp names) that holds the work slot must stand CONFIRMED_POSTED (`unconfirmedJournalsOfOrder`). One that is still asserted,
 *     live or unknown keeps the refund withheld and the reason names it. The recorded relief figures the whole-open-debit reversal nets are NOT trusted
 *     for this: they carry no standing, so a relief journal that is only an operator's word would be netted at face value.
 *   - ONCE. One transaction under the order lock re-reads the refund, runs the whole-open-debit reversal and clears the note it acts on; a repeat finds
 *     nothing and the reversal is net of its own earlier journal.
 *
 * A PARTIAL refund is deliberately NOT released here (the order's open debit also covers units the customer still holds); the order's own later
 * cancel / close / full refund / unwind reverses the whole open debit, which proves once the journals are confirmed.
 *
 * LIMIT: a Group B (shipment relief) batch journal is a DailyBatch row not tied to one order, so it is not among the rows checked here; the
 * whole-open-debit reversal's own proof still refuses an unreadable relief.
 */
export type WithheldRefundReleaseResult = {
  released: Array<{ refundId: string; orderId: string; outcome: 'reversed' | 'nothing_open' }>
  stillWithheld: Array<{ refundId: string; orderId: string; reason: string }>
}

const RELEASE_TX_OPTIONS = { maxWait: 30_000, timeout: 60_000 } as const
const MAX_ORDERS = 50

/** The orders a confirmed journal row speaks about: its own order, its refund's order, or the orders whose A2 stamp names it. */
export async function orderIdsOfConfirmedJournal(
  client: Pick<typeof db, 'salesOrder' | 'salesOrderRefund'>,
  row: { id: string; referenceType: string; referenceId: string },
): Promise<string[]> {
  if (row.referenceType === 'SalesOrder') return [row.referenceId]
  if (row.referenceType === 'SalesOrderRefund') {
    const refund = await client.salesOrderRefund.findUnique({ where: { id: row.referenceId }, select: { orderId: true } })
    return refund ? [refund.orderId] : []
  }
  const orders = await client.salesOrder.findMany({ where: { allocationBatchSyncLogId: row.id }, select: { id: true }, take: MAX_ORDERS })
  return orders.map((order) => order.id)
}

/** The journals of an order that hold the work slot and do NOT stand CONFIRMED_POSTED (empty = every one is confirmed). */
export async function unconfirmedJournalsOfOrder(
  tx: Pick<Prisma.TransactionClient, 'accountingSyncLog' | 'salesOrder' | 'salesOrderRefund'>,
  orderId: string,
): Promise<Array<{ id: string; type: string; standing: string }>> {
  const order = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { allocationBatchSyncLogId: true } })
  const refunds = await tx.salesOrderRefund.findMany({ where: { orderId }, select: { id: true } })
  const rows = await tx.accountingSyncLog.findMany({
    where: {
      type: { in: [...JOURNAL_PAYLOAD_SYNC_TYPES] as never },
      OR: [
        { referenceType: 'SalesOrder', referenceId: orderId },
        { referenceType: 'SalesOrderRefund', referenceId: { in: refunds.map((refund) => refund.id) } },
        ...(order?.allocationBatchSyncLogId ? [{ id: order.allocationBatchSyncLogId }] : []),
      ],
    },
    select: { id: true, type: true, ...LEDGER_STANDING_SELECT },
  })
  return rows
    .filter((row) => workSlotStanding(row).slot === 'OCCUPIED')
    .map((row) => ({ id: row.id, type: row.type, standing: ledgerStanding(row) }))
    .filter((row) => row.standing !== 'CONFIRMED_POSTED')
}

export async function releaseWithheldFullRefundAllocationReversals(
  client: Pick<typeof db, '$transaction' | 'salesOrderRefund'>,
  options: { orderIds: readonly string[]; userId: string | null; userLabel: string; reason: string },
): Promise<WithheldRefundReleaseResult> {
  const result: WithheldRefundReleaseResult = { released: [], stillWithheld: [] }
  const orderIds = [...new Set(options.orderIds)].slice(0, MAX_ORDERS)
  if (orderIds.length === 0) return result
  const candidates = await client.salesOrderRefund.findMany({
    where: {
      orderId: { in: orderIds },
      deletedAt: null,
      allocationBasisUnresolved: { contains: 'operator', mode: 'insensitive' },
      order: { refundStatus: 'FULL' },
    },
    orderBy: { createdAt: 'asc' },
    select: { id: true, orderId: true },
  })
  // One order's whole open debit is reversed once: the first refund of the order that releases clears every refund's note on it.
  const done = new Set<string>()
  for (const candidate of candidates) {
    if (done.has(candidate.orderId)) continue
    const outcome = await releaseOne(client, candidate.id, candidate.orderId, options)
    if (outcome.released) {
      done.add(candidate.orderId)
      result.released.push({ refundId: candidate.id, orderId: candidate.orderId, outcome: outcome.outcome })
    } else if (outcome.reason !== 'already released') {
      result.stillWithheld.push({ refundId: candidate.id, orderId: candidate.orderId, reason: outcome.reason })
    }
  }
  return result
}

async function releaseOne(
  client: Pick<typeof db, '$transaction'>,
  refundId: string,
  orderId: string,
  options: { userId: string | null; userLabel: string; reason: string },
): Promise<{ released: true; outcome: 'reversed' | 'nothing_open' } | { released: false; reason: string }> {
  return client.$transaction(async (tx: Prisma.TransactionClient) => {
    await lockSalesOrder(tx, orderId)
    // Re-read under the lock: a concurrent release (or a staging) may have cleared the note already.
    const refund = await tx.salesOrderRefund.findUnique({
      where: { id: refundId },
      select: { id: true, deletedAt: true, allocationBasisUnresolved: true, order: { select: { refundStatus: true } } },
    })
    if (!refund || refund.deletedAt || !refund.allocationBasisUnresolved) return { released: false as const, reason: 'already released' }
    if (refund.order.refundStatus !== 'FULL') return { released: false as const, reason: 'the order is no longer fully refunded' }
    if (!isAssertedJournalRefusal(refund.allocationBasisUnresolved)) return { released: false as const, reason: 'not withheld on an operator assertion' }

    // EVERY journal the refusal may depend on must read confirmed, judged now, under the lock. Nothing is queued while one does not.
    const unconfirmed = await unconfirmedJournalsOfOrder(tx, orderId)
    if (unconfirmed.length > 0) {
      return {
        released: false as const,
        reason: `another journal on this order is not confirmed in the ledger yet (${unconfirmed.map((row) => `${row.type} ${row.id}: ${row.standing}`).join('; ')}); confirm it too and the credit is raised then`,
      }
    }

    const reversal = await reverseOrphanedAllocationPosting(tx, orderId, [], {
      why: `full refund ${refundId}: the journals it was withheld on were checked in the ledger`,
    })
    if (reversal === 'not_reversed') {
      return { released: false as const, reason: 'the reversal is still refused (see the Allocated Inventory reversal finding on the order): the open balance cannot be established. Check it and confirm again.' }
    }
    // Credited (or nothing was open): every refund of the order withheld on an assertion is resolved by the order's whole open debit being reversed.
    // The A2 stamp is cleared with it, exactly as a full refund whose basis resolved does.
    const cleared = await tx.salesOrderRefund.updateMany({
      where: { orderId, deletedAt: null, allocationBasisUnresolved: { not: null } },
      data: { allocationBasisUnresolved: null },
    })
    await tx.salesOrder.update({
      where: { id: orderId },
      data: { inventoryAllocatedDate: null, inventoryAllocatedBatchRef: null, allocationBatchSyncLogId: null, allocationBatchConnector: null, allocationBatchAccountCode: null },
    })
    await logActivityInTransaction(tx, {
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'refund_allocation_reversal_released_after_ledger_check',
      tag: 'accounting',
      level: 'WARNING',
      description: `${options.userLabel} checked the journal that withheld the Allocated Inventory reversal of full refund ${refundId} (${options.reason}). `
        + (reversal === 'reversed' ? 'The order\'s whole open Allocated Inventory debit was queued for reversal (DR Inventory / CR Allocated Inventory), capped by the relief already recorded.' : 'Nothing was open to reverse.')
        + ` ${cleared.count} refund note(s) on this order were cleared.`,
      metadata: { orderId, refundId, reversal, clearedNotes: cleared.count },
      userId: options.userId,
    })
    return { released: true as const, outcome: reversal }
  }, RELEASE_TX_OPTIONS)
}
