import type { Prisma } from '@/app/generated/prisma/client'
import { logActivityInTransaction } from '@/lib/activity-log'
import { isAssertedJournalRefusal } from '@/lib/domain/accounting/allocation-debit-posting-proof'
import { lockSalesOrder, reverseOrphanedAllocationPosting } from '@/lib/domain/sales/allocation-service'
import type { db } from '@/lib/db'

/**
 * RELEASING A FULL REFUND'S WITHHELD ALLOCATED INVENTORY REVERSAL AFTER THE JOURNAL IT WAITED ON WAS CHECKED IN THE LEDGER.
 *
 * `stageRefundAccountingReversals` withholds a refund's Allocated Inventory credit when a journal it depends on (the Group A2 debit, or an
 * earlier relief) rests on an operator's assertion, and records the reason in `allocationBasisUnresolved`. On a FULL refund nothing ever
 * re-runs that staging (it is a one-way un-stage), so once the journal is confirmed (`confirmJournalVerifiedInLedger`, which makes it read as
 * a ledger fact) this is the one step that raises the credit.
 *
 * It does not re-derive the refund's own arithmetic. It asks the order's WHOLE-OPEN-DEBIT reversal (`reverseOrphanedAllocationPosting`'s
 * whole-open-debit mode, the same one a cancel, a no-refund close and the nightly unwind use): proved against the ledger standing, capped by
 * every relief already recorded (Group B, earlier refunds, earlier reversals), credited once. For a FULL refund the whole open debit IS what
 * the refund owed, so the two agree by construction. Where the proof still refuses (another journal still asserted, the ledger cannot be
 * established, ...) nothing is queued, the refund keeps its note and the refusal says why; a later confirmation retries.
 *
 * A PARTIAL refund is deliberately NOT released here: the order's open debit also covers units the customer still holds, so crediting it
 * would over-reverse. Once its journal is confirmed, the order's own later cancel / close / refund / unwind reverses the whole open debit,
 * which now proves.
 *
 * NO DOUBLE RELEASE: one transaction under the order lock re-reads the refund, runs the reversal and clears the note together. A second run
 * finds no note (or finds nothing open: the reversal is net of its own earlier journal) and does nothing.
 */
export type WithheldRefundReleaseResult = {
  released: Array<{ refundId: string; orderId: string; outcome: 'reversed' | 'nothing_open' }>
  stillWithheld: Array<{ refundId: string; orderId: string; reason: string }>
}

const RELEASE_TX_OPTIONS = { maxWait: 30_000, timeout: 60_000 } as const
const MAX_CANDIDATES = 50

export async function releaseWithheldFullRefundAllocationReversals(
  client: Pick<typeof db, '$transaction' | 'salesOrderRefund'>,
  options: { userId: string | null; userLabel: string; reason: string },
): Promise<WithheldRefundReleaseResult> {
  const candidates = await client.salesOrderRefund.findMany({
    where: { deletedAt: null, allocationBasisUnresolved: { not: null }, order: { refundStatus: 'FULL' } },
    orderBy: { createdAt: 'asc' },
    take: MAX_CANDIDATES,
    select: { id: true, orderId: true, allocationBasisUnresolved: true },
  })
  const result: WithheldRefundReleaseResult = { released: [], stillWithheld: [] }
  // One order's whole open debit is reversed once: the first refund of the order that releases clears every refund's note on it.
  const doneOrders = new Set<string>()
  for (const candidate of candidates) {
    if (doneOrders.has(candidate.orderId)) continue
    // Only a refund withheld on an operator's assertion is this action's to release (every other unresolved reason has its own remedy).
    if (!candidate.allocationBasisUnresolved || !isAssertedJournalRefusal(candidate.allocationBasisUnresolved)) continue
    const outcome = await releaseOne(client, candidate.id, candidate.orderId, options)
    if (outcome.released) {
      doneOrders.add(candidate.orderId)
      result.released.push({ refundId: candidate.id, orderId: candidate.orderId, outcome: outcome.outcome })
    } else {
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

    const reversal = await reverseOrphanedAllocationPosting(tx, orderId, [], {
      why: `full refund ${refundId}: the journal it was withheld on was checked in the ledger`,
    })
    if (reversal === 'not_reversed') {
      return { released: false as const, reason: 'the reversal is still refused (see the Allocated Inventory reversal finding on the order): another journal it depends on may still rest on an operator assertion, or the open balance cannot be established. Confirm that journal and retry.' }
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
