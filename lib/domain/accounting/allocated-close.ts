import type { Prisma } from '@/app/generated/prisma/client'
import { ACCOUNTING_CONNECTORS } from '@/lib/connectors/accounting-registry'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { parseAllocationDebitPasses } from '@/lib/domain/accounting/allocation-debit-passes'
import { proveAllocationDebitPosting, type AllocationDebitPostingProofClient } from '@/lib/domain/accounting/allocation-debit-posting-proof'
import { LEDGER_STANDING_SELECT } from '@/lib/domain/accounting/ledger-standing'
import { shadowedA2JournalIds, sumRecordedAllocatedRelief } from '@/lib/domain/sales/allocation-service'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'

/**
 * CLOSING ALLOCATED INVENTORY ON AN ORDER'S LAST SHIPMENT.
 *
 * Group A2 debits the account with the cost of the layers pinned to the order; Group B used to credit it with the cost of
 * the layers actually dispatched. The two differ (FIFO at dispatch, a refund relieving another layer, a reservation
 * reduced by hand), and the difference stayed in the account for good. On the order's last shipment Group B therefore
 * credits the whole open balance instead, and books the difference to Inventory.
 *
 * The caller has already established that nothing is left to ship and that this run journals the last dispatched
 * shipment. Everything else is decided here from what is stored, under the order lock; an order with no figure in the
 * result is not closed, and its journal is then what it always was. All the finishing orders of a run are read
 * together, so the batch's transaction does not pay several queries for each of them.
 */
export const INVENTORY_CLOSING_DESCRIPTION = 'Allocated Inventory closed on the last shipment'
export const INVENTORY_CLOSING_WITH_LATE_COST_DESCRIPTION = 'Late landed cost on sold units (with any Allocated Inventory closing difference)'

const PENNY = 0.005

/**
 * An order-level unearned reversal from before per-refund reversals may have credited the account too: such an order is
 * not closed, whether Group B or a refund would be closing it. The connector list is what lets the index serve the read.
 */
export async function ordersWithOrderLevelUnearnedReversal(
  tx: Prisma.TransactionClient,
  orderIds: readonly string[],
): Promise<Set<string>> {
  const rows = await tx.accountingSyncLog.findMany({
    where: {
      connector: { in: ACCOUNTING_CONNECTORS.map((connector) => connector.id) },
      type: 'UNEARNED_REV_REVERSAL',
      referenceType: 'SalesOrder',
      referenceId: { in: [...orderIds] },
    },
    select: { referenceId: true },
  })
  return new Set(rows.map((row) => row.referenceId))
}

export type ClosingOrderInput = {
  orderId: string
  /** This order's shipments that this run is journaling: their relief is not recorded yet. */
  batchShipmentIds: ReadonlySet<string>
  /** What this run is about to credit for those of them other than the closing one. */
  otherBatchRelief: Decimal
  /** What the closing shipment's own journal line would credit if the order is not closed. */
  closingRelief: Decimal
}

type ClosingTarget = { activeConnector: string; allocatedInventoryAccount: string }

export async function openAllocatedBalancesForClosing(
  tx: Prisma.TransactionClient,
  inputs: readonly ClosingOrderInput[],
  target: ClosingTarget,
): Promise<Map<string, Decimal>> {
  const balances = new Map<string, Decimal>()
  if (inputs.length === 0) return balances
  const ids = inputs.map((input) => input.orderId)
  const orders = await tx.salesOrder.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      refundStatus: true,
      inventoryAllocatedDate: true,
      allocationBatchAmount: true,
      allocationBatchPasses: true,
      allocationBatchSyncLogId: true,
      allocationBatchConnector: true,
      allocationBatchAccountCode: true,
      allocationReversalAmount: true,
      shipments: { select: { id: true, status: true, shipmentJournalDate: true, allocatedReliefAmount: true, cogsRelievedFromInventoryAt: true } },
      refunds: { select: { id: true, allocatedReliefAmount: true, accountingRetryRequired: true, reversalStagingState: true } },
    },
  })
  const orderById = new Map(orders.map((order) => [order.id, order]))
  const orderLevelReversals = await ordersWithOrderLevelUnearnedReversal(tx, ids)
  const journalIds = [...new Set(orders.flatMap((order) => (
    (parseAllocationDebitPasses(order.allocationBatchPasses) ?? []).flatMap((pass) => (pass.syncLogId ? [pass.syncLogId] : []))
  )))]
  const journals = journalIds.length === 0 ? [] : await tx.accountingSyncLog.findMany({
    where: { id: { in: journalIds } },
    select: { id: true, connector: true, payload: true, payloadAccountNets: true, ...LEDGER_STANDING_SELECT },
  })
  const journalById = new Map(journals.map((journal) => [journal.id, journal]))
  // The proof asks for one journal at a time: answered from the rows just read.
  const proofClient: AllocationDebitPostingProofClient = {
    allocatedOpeningCoverage: tx.allocatedOpeningCoverage,
    accountingSyncLog: {
      findUnique: async (args) => journalById.get(args.where.id) ?? tx.accountingSyncLog.findUnique(args),
    },
  }

  for (const input of inputs) {
    const order = orderById.get(input.orderId)
    // A full refund has swept the balance itself, less what Group B still relieves at cost: nothing more is taken.
    if (!order || order.refundStatus === 'FULL') continue
    // No stamp: Group A2 has not run, or still owes a further pass for units allocated since.
    if (order.inventoryAllocatedDate == null) continue
    // Some of this order's cost went straight from Inventory to COGS, outside the A2 debit.
    if (order.shipments.some((shipment) => shipment.cogsRelievedFromInventoryAt != null)) continue
    // Refuses a waiting refund, a shipment or refund with no recorded relief, and a dispatch this run does not journal.
    const relief = sumRecordedAllocatedRelief(
      order.shipments.filter((shipment) => shipment.shipmentJournalDate != null || shipment.status === 'SHIPPED'),
      order.refunds,
      input.batchShipmentIds,
    )
    if (relief.unreadable) continue
    if (orderLevelReversals.has(input.orderId)) continue
    const relieved = relief.groupB.add(relief.refunds).add(toDecimal(order.allocationReversalAmount ?? 0)).add(input.otherBatchRelief)

    const basis = await proveAllocationDebitPosting(proofClient, { ...order, orderId: input.orderId }, {
      ...target,
      // Group A2's journal for a second pass is raised in this same run and is still queued; the shipment's own credit
      // already rests on it.
      acceptQueuedJournals: true,
    })
    if (basis.kind !== 'posted') {
      // Not proved (a failed or cancelled journal, another ledger): not closed, and nothing comes back for it later.
      if (basis.kind !== 'none') {
        const left = toDecimal(order.allocationBatchAmount ?? 0).sub(relieved).sub(input.closingRelief).toDecimalPlaces(2)
        if (left.abs().gt(PENNY) && !(await shadowedA2JournalIds(tx, order, target.activeConnector))) {
          const journals = (parseAllocationDebitPasses(order.allocationBatchPasses) ?? []).map((pass) => ({
            amount: toDecimal(pass.amount).toFixed(2),
            batchRef: pass.batchRef,
            status: pass.syncLogId ? journalById.get(pass.syncLogId)?.status : undefined,
          }))
          await reportAllocatedNotClosed(tx, input.orderId, left.toNumber(), relieved.add(input.closingRelief).toDecimalPlaces(2).toNumber(), journals)
        }
      }
      continue
    }

    const open = toDecimal(basis.recordedDebit).sub(relieved).toDecimalPlaces(2)
    // Already below zero: debiting it back would rest on every credit counted having posted. Left as it is, and said.
    if (open.lt(-PENNY)) {
      await reportAllocatedBelowZero(tx, input.orderId, open.sub(input.closingRelief).toDecimalPlaces(2).toNumber())
      continue
    }
    balances.set(input.orderId, open)
  }
  return balances
}

/** {@link openAllocatedBalancesForClosing} for one order; `null` means "do not close". */
export async function openAllocatedBalanceForClosing(
  tx: Prisma.TransactionClient,
  input: ClosingOrderInput & ClosingTarget,
): Promise<Decimal | null> {
  const balances = await openAllocatedBalancesForClosing(tx, [input], input)
  return balances.get(input.orderId) ?? null
}

export const ALLOCATED_BELOW_ZERO_ACTION = 'allocated_inventory_close_below_zero'
export const ALLOCATED_NOT_CLOSED_ACTION = 'allocated_inventory_close_unproven'

/**
 * Has this been said about this order for these figures already? An operator told twice would correct twice. The entry
 * to post also rests on what has been credited, so the same balance with another credit is a new warning.
 */
async function alreadyReported(tx: Prisma.TransactionClient, orderId: string, action: string, balance: number, credited?: number): Promise<boolean> {
  const said = await tx.activityLog.findMany({ where: { entityType: 'SALES_ORDER', entityId: orderId, action }, select: { metadata: true } })
  const same = (recorded: unknown, figure: number) => Math.abs(Number(recorded) - figure) < PENNY
  return said.some((row) => {
    const metadata = row.metadata as { balance?: unknown; credited?: unknown } | null
    return same(metadata?.balance, balance) && (credited === undefined || same(metadata?.credited, credited))
  })
}

/** A finished order whose Allocated Inventory has been credited beyond its debit: IMS does not correct it itself. */
export async function reportAllocatedBelowZero(tx: Prisma.TransactionClient, orderId: string, balance: number): Promise<void> {
  if (await alreadyReported(tx, orderId, ALLOCATED_BELOW_ZERO_ACTION, balance)) return
  await tx.activityLog.create({
    data: {
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: ALLOCATED_BELOW_ZERO_ACTION,
      tag: 'accounting',
      level: 'WARNING',
      description: withLedgerCheck(`Nothing is left to ship on this order, but £${(-balance).toFixed(2)} more has been credited out of Allocated Inventory than was debited for it (counting the journals IMS is raising now). IMS has not corrected this. Check the order's journals, then post DR Allocated Inventory / CR Inventory by hand if the difference is real. If you have already posted this correction, ignore this; if you have corrected an earlier figure for this order, post only the difference.`),
      metadata: { orderId, balance },
    },
  })
}

/**
 * A finished order whose Allocated Inventory was left open because the allocation journal is not proved to have posted.
 * The text does not repeat the proof's own reason: that is written for reversing a debit, not for closing one.
 */
async function reportAllocatedNotClosed(tx: Prisma.TransactionClient, orderId: string, balance: number, credited: number, journals: ReadonlyArray<{ amount: string; batchRef: string | null; status: string | undefined }>): Promise<void> {
  if (await alreadyReported(tx, orderId, ALLOCATED_NOT_CLOSED_ACTION, balance, credited)) return
  const entry = balance > 0 ? 'DR Inventory / CR Allocated Inventory' : 'DR Allocated Inventory / CR Inventory'
  // What the ledger holds depends on whether the journal got there, which IMS cannot see: one entry for each case.
  const debit = (balance + credited).toFixed(2)
  const notPosted = credited > PENNY
    ? ` If none of it was posted, do not post that entry; the correction is DR Allocated Inventory / CR Inventory £${credited.toFixed(2)}, what has already been credited. If only part of it was posted, post the difference between that part and the £${credited.toFixed(2)} credited: DR Inventory / CR Allocated Inventory if the part is larger, DR Allocated Inventory / CR Inventory if it is smaller.`
    : ' If none of it was posted, do not post any entry. If only part of it was posted, post DR Inventory / CR Allocated Inventory for that part.'
  const failed = journals.some((journal) => journal.status === 'FAILED')
  const cancelled = journals.some((journal) => journal.status === 'CANCELLED')
  // A later allocation pass raises its own journal: each is named, and the entries are about their total.
  const several = journals.length > 1
  const theJournal = several ? 'the allocation journals' : 'the allocation journal'
  const cause = failed || cancelled
    ? `${several ? 'one or more of the allocation journals' : theJournal} is ${[failed ? 'FAILED' : null, cancelled ? 'CANCELLED' : null].filter(Boolean).join(' and ')}`
    : `IMS cannot show that ${theJournal} reached the ledger`
  const named = several
    ? ` IMS debited £${debit} in ${journals.length} journals: ${journals.map((journal, pass) => `pass ${pass + 1}, £${journal.amount} (${journal.status ?? 'not found'}${journal.batchRef ? `, ${journal.batchRef}` : ''})`).join('; ')}. The figures below are about what reached the ledger of that total, not of one journal.`
    : ''
  const first = [
    failed ? 'Retry the failed journal on the Sync page first.' : null,
    cancelled ? 'A cancelled journal cannot be retried: check in the ledger whether those pounds were posted another way.' : null,
    !failed && !cancelled ? 'Check in the ledger whether it posted.' : null,
  ].filter(Boolean).join(' ')
  // A refund that finishes an order books the whole open balance itself, so a hand entry made before it is doubled. Only
  // where the journal can still be retried: after a cancelled one no refund closes the account, and neither does the
  // payment of a refund that is already waiting for it.
  const refunds = balance > 0 && failed && !cancelled
    ? ' Before posting anything by hand, check whether a refund has been requested since the retried journal posted: such a refund clears the balance itself, so post nothing if there is one or one is expected. A refund requested before that, including one still waiting for its payment, does not.'
    : ''
  await tx.activityLog.create({
    data: {
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: ALLOCATED_NOT_CLOSED_ACTION,
      tag: 'accounting',
      level: 'WARNING',
      description: withLedgerCheck(`Nothing is left to ship on this order, but IMS did not close its Allocated Inventory: ${cause}. Counting ${several ? 'those journals' : 'that journal'} as posted, by IMS's records £${Math.abs(balance).toFixed(2)} would be left ${balance > 0 ? 'in' : 'overdrawn on'} the account. The daily batch does not come back to this. ${first}${refunds}${named} Then check the order's journals in the ledger. If all £${debit} of ${theJournal} was posted, by ${several ? 'those journals' : 'that journal'} or another way, post ${entry} £${Math.abs(balance).toFixed(2)} by hand if the difference is real.${notPosted} If you have already posted a correction for an earlier warning on this order, post only the difference between it and the entry that applies. Ignore this if you have already posted it.`),
      metadata: { orderId, balance, credited },
    },
  })
}
