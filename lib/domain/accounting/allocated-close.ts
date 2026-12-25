import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { proveAllocationDebitPosting } from '@/lib/domain/accounting/allocation-debit-posting-proof'
import { recordedAllocatedRelief } from '@/lib/domain/sales/allocation-service'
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
 * shipment. Everything else is decided here from what is stored, under the order lock; `null` means "do not close",
 * and the journal is then what it always was.
 */
export const INVENTORY_CLOSING_DESCRIPTION = 'Allocated Inventory closed on the last shipment'
export const INVENTORY_CLOSING_WITH_LATE_COST_DESCRIPTION = 'Late landed cost on sold units (with any Allocated Inventory closing difference)'

const PENNY = 0.005

export async function openAllocatedBalanceForClosing(
  tx: Prisma.TransactionClient,
  input: {
    orderId: string
    /** This order's shipments that this run is journaling: their relief is not recorded yet. */
    batchShipmentIds: ReadonlySet<string>
    /** What this run is about to credit for those of them other than the closing one. */
    otherBatchRelief: Decimal
    activeConnector: string
    allocatedInventoryAccount: string
  },
): Promise<Decimal | null> {
  const order = await tx.salesOrder.findUnique({
    where: { id: input.orderId },
    select: {
      refundStatus: true,
      inventoryAllocatedDate: true,
      allocationBatchAmount: true,
      allocationBatchPasses: true,
      allocationBatchSyncLogId: true,
      allocationBatchConnector: true,
      allocationBatchAccountCode: true,
      allocationReversalAmount: true,
      shipments: { select: { cogsRelievedFromInventoryAt: true } },
    },
  })
  // A full refund has swept the balance itself, less what Group B still relieves at cost: nothing more is taken.
  if (!order || order.refundStatus === 'FULL') return null
  // No stamp: Group A2 has not run, or still owes a further pass for units allocated since.
  if (order.inventoryAllocatedDate == null) return null
  // Some of this order's cost went straight from Inventory to COGS, outside the A2 debit.
  if (order.shipments.some((shipment) => shipment.cogsRelievedFromInventoryAt != null)) return null

  const basis = await proveAllocationDebitPosting(tx, { ...order, orderId: input.orderId }, {
    activeConnector: input.activeConnector,
    allocatedInventoryAccount: input.allocatedInventoryAccount,
  })
  if (basis.kind !== 'posted') return null

  // Refuses a waiting refund, a shipment or refund with no recorded relief, and a dispatch this run does not journal.
  const relief = await recordedAllocatedRelief(tx, input.orderId, input.batchShipmentIds)
  if (relief.unreadable) return null
  // An order-level unearned reversal from before per-refund reversals may have credited the account too.
  const orderLevelReversals = await tx.accountingSyncLog.count({
    where: { type: 'UNEARNED_REV_REVERSAL', referenceType: 'SalesOrder', referenceId: input.orderId },
  })
  if (orderLevelReversals > 0) return null

  const open = toDecimal(basis.recordedDebit)
    .sub(relief.groupB)
    .sub(relief.refunds)
    .sub(toDecimal(order.allocationReversalAmount ?? 0))
    .sub(input.otherBatchRelief)
    .toDecimalPlaces(2)
  // Already below zero: debiting it back would rest on every credit counted having posted. Left as it is, and said.
  if (open.lt(-PENNY)) {
    await reportAllocatedBelowZero(tx, input.orderId, open.toNumber())
    return null
  }
  return open
}

export const ALLOCATED_BELOW_ZERO_ACTION = 'allocated_inventory_close_below_zero'

/** A finished order whose Allocated Inventory has been credited beyond its debit: IMS does not correct it itself. */
export async function reportAllocatedBelowZero(tx: Prisma.TransactionClient, orderId: string, balance: number): Promise<void> {
  await tx.activityLog.create({
    data: {
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: ALLOCATED_BELOW_ZERO_ACTION,
      tag: 'accounting',
      level: 'WARNING',
      description: withLedgerCheck(`Nothing is left to ship on this order, but £${(-balance).toFixed(2)} more has been credited out of Allocated Inventory than was debited for it (before today's journal). IMS has not corrected this. Check the order's journals, then post DR Allocated Inventory / CR Inventory by hand if the difference is real.`),
      metadata: { orderId, balance },
    },
  })
}
