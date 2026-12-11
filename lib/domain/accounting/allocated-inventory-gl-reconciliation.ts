import { db } from '@/lib/db'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { getActiveAccountingConnectorInfo, getAccountingSettingsFor } from '@/lib/accounting'
import { toDecimal } from '@/lib/domain/math/decimal'
import {
  AccountBalanceMovementWithheldError,
  balanceDateString,
  findLatestConfiguredAccountBalanceSnapshot,
  glLegProvenance,
} from './account-balance-snapshots'
import {
  DEFAULT_GL_SWEEP_LIMIT,
  evaluateAccountGlReconciliation,
  type AccountGlReconciliation,
  type GlLegProvenance,
} from './account-gl-reconciliation'

/**
 * Allocated Inventory on its own (ACC-M6).
 *
 * The Inventory reconciliation compares Inventory + Allocated Inventory COMBINED with the cost-layer subledger, so a drift that
 * moves value between the two accounts (Group A2 debits Allocated at the PINNED layer cost, Group B credits it at the dispatch
 * cost; a landed-cost revaluation moves one side only) nets to nothing there and is invisible. This reads the Allocated account
 * by itself, in two checks that need no cost-layer data:
 *
 *  1. NEGATIVE BALANCE. Allocated Inventory is debited by A2 and only ever credited by what was debited (dispatch, refund,
 *     orphan reversal), so a GL balance below zero means more was credited out than went in. Judged on the GL snapshot alone.
 *  2. GL vs ALLOCATION SUBLEDGER. The pounds IMS has open on the contra: Σ order allocationBatchAmount − allocationReversalAmount
 *     − shipment allocatedReliefAmount − refund allocatedReliefAmount (the same arithmetic the per-order standing findings use),
 *     compared with the GL balance. Not comparable when the order-side columns moved after the GL snapshot was read (they carry
 *     no per-day history), so that comparison is withheld by name and the negative-balance check still runs.
 *
 * Plus a residue scan: a SHIPPED order's open Allocated amount should be nil once every shipment is journaled. A remainder is
 * the pin-vs-dispatch cost difference (or a rounding / edit cause) stranded on an order that will never relieve it. This does
 * NOT need the GL, so it works while the GL balance is unavailable.
 *
 * Nothing here posts: it reports. A correcting journal is an accounting decision.
 */

export type AllocatedInventoryGlReconciliationUnavailableReason =
  | 'no_account_configured'
  | 'no_gl_snapshot'
  | 'account_identity_unproven'
  | 'gl_balance_unproven'

export type AllocatedInventorySubledgerWithheldReason = 'activity_after_gl_snapshot' | 'batch_journals_in_flight'

export type AllocatedInventoryGlReconciliationResult =
  | { available: false; reason: AllocatedInventoryGlReconciliationUnavailableReason }
  | {
      available: true
      balanceDate: string
      accountCode: string
      glBalance: number
      glProvenance: GlLegProvenance
      /** True when the GL balance is below zero (beyond half a penny). */
      negative: boolean
      /** The GL vs allocation subledger comparison; absent when withheld (see `subledgerWithheld`). */
      comparison?: AccountGlReconciliation
      subledgerWithheld?: AllocatedInventorySubledgerWithheldReason
    }

export type AllocatedOpenRow = {
  allocationBatchAmount: unknown
  allocationReversalAmount: unknown
  shipments?: ReadonlyArray<{ allocatedReliefAmount: unknown }>
  refunds?: ReadonlyArray<{ allocatedReliefAmount: unknown }>
}

/** What is still open on the Allocated Inventory contra for one order: the A2 debit less every recorded credit. 2dp. */
export function openAllocatedForOrder(row: AllocatedOpenRow): number {
  let open = toDecimal(Number(row.allocationBatchAmount ?? 0) || 0).sub(Number(row.allocationReversalAmount ?? 0) || 0)
  for (const credit of [...(row.shipments ?? []), ...(row.refunds ?? [])]) open = open.sub(Number(credit.allocatedReliefAmount ?? 0) || 0)
  return Math.round(open.toNumber() * 100) / 100
}

export async function loadAllocatedInventoryGlReconciliation(options?: { now?: Date; sweepLimit?: number }): Promise<AllocatedInventoryGlReconciliationResult> {
  const connectorInfo = await getActiveAccountingConnectorInfo()
  if (!connectorInfo) return { available: false, reason: 'no_account_configured' }
  const connector = connectorInfo.id
  const settings = await getAccountingSettingsFor(connector)
  const allocatedAccount = settings.allocatedInventoryAccount?.trim()
  if (!allocatedAccount) return { available: false, reason: 'no_account_configured' }

  let snapshot
  try {
    snapshot = await findLatestConfiguredAccountBalanceSnapshot({
      connector,
      accountCode: allocatedAccount,
      balanceDate: options?.now ?? new Date(),
      currency: await getBaseCurrencyCode(),
    })
  } catch (error) {
    if (error instanceof AccountBalanceMovementWithheldError) return { available: false, reason: error.reason === 'balance_provenance_unproven' ? 'gl_balance_unproven' : 'account_identity_unproven' }
    throw error
  }
  if (!snapshot) return { available: false, reason: 'no_gl_snapshot' }

  const glBalance = Number(snapshot.amountBase)
  const base = {
    available: true as const,
    balanceDate: balanceDateString(snapshot.balanceDate),
    accountCode: allocatedAccount,
    glBalance,
    glProvenance: glLegProvenance(snapshot),
    negative: Math.round(glBalance * 100) / 100 < -0.005,
  }

  // The order-side columns are running totals with no per-day history, so they are comparable with a dated GL balance only
  // while nothing moved after the snapshot was read, and while no journal is still on its way to the ledger.
  const after = snapshot.fetchedAt
  const [movedOrders, movedShipments, movedRefunds, inFlight] = await Promise.all([
    db.salesOrder.count({ where: { inventoryAllocatedDate: { gt: after } } }),
    db.shipment.count({ where: { shipmentJournalDate: { gt: after } } }),
    db.salesOrderRefund.count({ where: { allocatedReliefAmount: { not: null }, createdAt: { gt: after } } }),
    db.accountingSyncLog.count({ where: { type: { in: ['DAILY_BATCH_INVENTORY_ALLOC', 'DAILY_BATCH_GROUP_B', 'ALLOCATION_REVERSAL'] }, status: { in: ['PENDING', 'PROCESSING'] } } }),
  ])
  if (movedOrders + movedShipments + movedRefunds > 0) return { ...base, subledgerWithheld: 'activity_after_gl_snapshot' }
  if (inFlight > 0) return { ...base, subledgerWithheld: 'batch_journals_in_flight' }

  const [debits, shipmentRelief, refundRelief] = await Promise.all([
    db.salesOrder.aggregate({ _sum: { allocationBatchAmount: true, allocationReversalAmount: true }, where: { allocationBatchAmount: { not: null } } }),
    db.shipment.aggregate({ _sum: { allocatedReliefAmount: true }, where: { allocatedReliefAmount: { not: null }, order: { allocationBatchAmount: { not: null } } } }),
    db.salesOrderRefund.aggregate({ _sum: { allocatedReliefAmount: true }, where: { deletedAt: null, allocatedReliefAmount: { not: null }, order: { allocationBatchAmount: { not: null } } } }),
  ])
  const subledgerValue = toDecimal(debits._sum.allocationBatchAmount ?? 0)
    .sub(debits._sum.allocationReversalAmount ?? 0)
    .sub(shipmentRelief._sum.allocatedReliefAmount ?? 0)
    .sub(refundRelief._sum.allocatedReliefAmount ?? 0)
    .toNumber()
  return {
    ...base,
    comparison: evaluateAccountGlReconciliation({ subledgerValue, glBalance, sweepLimit: options?.sweepLimit ?? DEFAULT_GL_SWEEP_LIMIT }),
  }
}

export type ShippedOrderAllocatedResidue = { orderId: string; orderRef: string; open: number }

export type ShippedOrderAllocatedResidueScan = {
  /** Orders with a residue beyond the tolerance. */
  orders: ShippedOrderAllocatedResidue[]
  /** Σ of the positive residues (stranded in the account) and of the negative ones (credited out more than was debited). */
  strandedTotal: number
  overCreditedTotal: number
}

/**
 * Shipped orders whose Allocated Inventory should be nil and is not. Only COMPLETED / DELIVERED orders whose every shipped
 * shipment is journaled by Group B (so nothing is still to relieve it) and that carry no unresolved refund basis are read.
 */
export async function scanShippedOrderAllocatedResidue(options?: { tolerance?: number; batchSize?: number }): Promise<ShippedOrderAllocatedResidueScan> {
  const tolerance = options?.tolerance ?? 0.05
  const batchSize = options?.batchSize ?? 500
  const orders: ShippedOrderAllocatedResidue[] = []
  let stranded = 0
  let over = 0
  let cursor: string | undefined
  for (;;) {
    const rows = await db.salesOrder.findMany({
      where: { status: { in: ['COMPLETED', 'DELIVERED'] }, allocationBatchAmount: { not: null }, noRefundClosedAt: null },
      select: {
        id: true, orderNumber: true, externalOrderNumber: true, allocationBatchAmount: true, allocationReversalAmount: true,
        shipments: { where: { status: 'SHIPPED' }, select: { allocatedReliefAmount: true, shipmentJournalDate: true } },
        refunds: { where: { deletedAt: null }, select: { allocatedReliefAmount: true, allocationBasisUnresolved: true } },
      },
      orderBy: { id: 'asc' },
      take: batchSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    if (rows.length === 0) break
    cursor = rows[rows.length - 1]!.id
    for (const row of rows) {
      if (row.shipments.length === 0 || row.shipments.some((s) => s.shipmentJournalDate == null)) continue
      if (row.refunds.some((r) => r.allocationBasisUnresolved)) continue
      const open = openAllocatedForOrder(row)
      if (Math.abs(open) <= tolerance) continue
      orders.push({ orderId: row.id, orderRef: row.orderNumber ?? row.externalOrderNumber ?? row.id.slice(0, 8), open })
      if (open > 0) stranded += open
      else over += -open
    }
    if (rows.length < batchSize) break
  }
  return { orders, strandedTotal: Math.round(stranded * 100) / 100, overCreditedTotal: Math.round(over * 100) / 100 }
}
