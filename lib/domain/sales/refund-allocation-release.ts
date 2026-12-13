import type { Prisma } from '@/app/generated/prisma/client'
import { logActivityInTransaction } from '@/lib/activity-log'
import { isAssertedJournalRefusal } from '@/lib/domain/accounting/allocation-debit-posting-proof'
import { parseAllocationDebitPasses } from '@/lib/domain/accounting/allocation-debit-passes'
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
 * The journals checked also include the Group B shipment-relief batch rows the order's shipments name (`Shipment.allocatedReliefSyncLogId`) and every A2
 * pass journal the order records (`allocationBatchPasses`), not only the latest A2 row.
 *
 * RETRYABLE ON ITS OWN TERMS. The release is an idempotent, gated check, so it runs from three places: the confirmation of a journal (for that journal's
 * orders), the per-order "Retry release" action, and the accounting cron's re-check of every withheld full refund (`sweepWithheldFullRefunds`). A refund
 * withheld because a reversal was still queued, or because the release failed after the confirmation, is therefore picked up automatically once everything it
 * waits on is confirmed; nobody needs to "confirm again".
 */
export type WithheldRefundReleaseResult = {
  released: Array<{ refundId: string; orderId: string; outcome: 'reversed' | 'nothing_open' }>
  stillWithheld: Array<{ refundId: string; orderId: string; reason: string }>
}

const RELEASE_TX_OPTIONS = { maxWait: 30_000, timeout: 60_000 } as const
const PAGE = 200

/**
 * The orders a confirmed journal row speaks about: its own order, its refund's order, the orders whose latest A2 stamp names it, and the orders of
 * the shipments whose Group B relief it is. Paged, never truncated. (An EARLIER A2 pass is not mapped here: the cron re-check and the retry action cover it.)
 */
export async function orderIdsOfConfirmedJournal(
  client: Pick<typeof db, 'salesOrder' | 'salesOrderRefund' | 'shipment'>,
  row: { id: string; referenceType: string; referenceId: string },
): Promise<string[]> {
  const ids = new Set<string>()
  if (row.referenceType === 'SalesOrder') ids.add(row.referenceId)
  if (row.referenceType === 'SalesOrderRefund') {
    const refund = await client.salesOrderRefund.findUnique({ where: { id: row.referenceId }, select: { orderId: true } })
    if (refund) ids.add(refund.orderId)
  }
  for (let cursor: string | undefined; ;) {
    const page = await client.salesOrder.findMany({
      where: { allocationBatchSyncLogId: row.id },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    for (const order of page) ids.add(order.id)
    if (page.length < PAGE) break
    cursor = page[page.length - 1].id
  }
  for (let cursor: string | undefined; ;) {
    const page = await client.shipment.findMany({
      where: { allocatedReliefSyncLogId: row.id },
      select: { id: true, orderId: true },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    for (const shipment of page) ids.add(shipment.orderId)
    if (page.length < PAGE) break
    cursor = page[page.length - 1].id
  }
  return [...ids]
}

/** Every order with a FULL refund still withheld on an operator assertion. Paged by refund id, never truncated. */
export async function withheldFullRefundOrderIds(client: Pick<typeof db, 'salesOrderRefund'>): Promise<string[]> {
  const ids = new Set<string>()
  for (let cursor: string | undefined; ;) {
    const page = await client.salesOrderRefund.findMany({
      where: { deletedAt: null, allocationBasisUnresolved: { contains: 'operator', mode: 'insensitive' }, order: { refundStatus: 'FULL' } },
      select: { id: true, orderId: true },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    for (const refund of page) ids.add(refund.orderId)
    if (page.length < PAGE) break
    cursor = page[page.length - 1].id
  }
  return [...ids]
}

/** The journals of an order that hold the work slot and do NOT stand CONFIRMED_POSTED (empty = every one is confirmed). */
export async function unconfirmedJournalsOfOrder(
  tx: Pick<Prisma.TransactionClient, 'accountingSyncLog' | 'salesOrder' | 'salesOrderRefund' | 'shipment'>,
  orderId: string,
): Promise<Array<{ id: string; type: string; standing: string }>> {
  const order = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { allocationBatchSyncLogId: true, allocationBatchPasses: true } })
  const refunds = await tx.salesOrderRefund.findMany({ where: { orderId }, select: { id: true } })
  // The Group B shipment-relief journals the order's shipments name, and every A2 pass journal (not only the latest): each is relief or debit the credit nets.
  const shipments = await tx.shipment.findMany({ where: { orderId }, select: { allocatedReliefSyncLogId: true } })
  const namedIds = new Set<string>()
  for (const shipment of shipments) if (shipment.allocatedReliefSyncLogId) namedIds.add(shipment.allocatedReliefSyncLogId)
  if (order?.allocationBatchSyncLogId) namedIds.add(order.allocationBatchSyncLogId)
  for (const pass of parseAllocationDebitPasses(order?.allocationBatchPasses) ?? []) if (pass.syncLogId) namedIds.add(pass.syncLogId)
  const rows = await tx.accountingSyncLog.findMany({
    where: {
      type: { in: [...JOURNAL_PAYLOAD_SYNC_TYPES] as never },
      OR: [
        { referenceType: 'SalesOrder', referenceId: orderId },
        { referenceType: 'SalesOrderRefund', referenceId: { in: refunds.map((refund) => refund.id) } },
        ...(namedIds.size > 0 ? [{ id: { in: [...namedIds] } }] : []),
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
  const orderIds = [...new Set(options.orderIds)]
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
        reason: `another journal on this order is not confirmed in the ledger yet (${unconfirmed.map((row) => `${row.type} ${row.id}: ${row.standing}`).join('; ')}); the credit is raised automatically once every one of them is confirmed or has posted`,
      }
    }

    const reversal = await reverseOrphanedAllocationPosting(tx, orderId, [], {
      why: `full refund ${refundId}: the journals it was withheld on were checked in the ledger`,
    })
    if (reversal === 'not_reversed') {
      return { released: false as const, reason: 'the reversal is still refused (see the Allocated Inventory reversal finding on the order): the open balance cannot be established. It is retried automatically; check the finding on the order.' }
    }
    // Credited (or nothing was open): every refund of the order withheld on an assertion is resolved by the order's whole open debit being reversed.
    // The A2 stamp is cleared with it, exactly as a full refund whose basis resolved does.
    const cleared = await tx.salesOrderRefund.updateMany({
      // Only the notes this release resolves: a note withheld for another reason keeps its own remedy.
      where: { orderId, deletedAt: null, allocationBasisUnresolved: { contains: 'operator', mode: 'insensitive' } },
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

/**
 * THE SCHEDULED RE-CHECK: every withheld full refund, in pages, through the same gated release. Idempotent and safe to run on every tick: an order whose
 * journals are not all confirmed is left untouched (the gate refuses before anything is queued), and a released order has no note left to find.
 */
export async function sweepWithheldFullRefunds(
  client: Pick<typeof db, '$transaction' | 'salesOrderRefund'>,
): Promise<{ orders: number; released: number; stillWithheld: number }> {
  const orderIds = await withheldFullRefundOrderIds(client)
  const result = await releaseWithheldFullRefundAllocationReversals(client, { orderIds, userId: null, userLabel: 'the scheduled re-check', reason: 'scheduled re-check of withheld full refunds' })
  return { orders: orderIds.length, released: result.released.length, stillWithheld: result.stillWithheld.length }
}
