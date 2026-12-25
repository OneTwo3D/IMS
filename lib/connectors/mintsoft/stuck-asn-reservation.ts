/**
 * RETIRING AN ASN RESERVATION THAT NOTHING CAN RECONCILE (purchase order or stock transfer).
 *
 * A pending reservation the warehouse may hold (stamped CREATE_PENDING, or a CREATE_IN_FLIGHT whose claim went stale) refuses manual
 * receipt of a purchase order (po-receipt-asn-guard) and dispatch cancellation of a transfer (transfer-dispatch-cancel-asn). The only
 * thing that reconciles it is another ASN create, and the create refuses a missing or inactive warehouse binding (or a disabled connector) before it reaches the reservation. This is the operator's way out, and it is
 * ONLY for that state: while the create path is available the reservation is left to it.
 *
 * Remote absence is checked by the action (a network read, so outside the transaction); this module re-decides everything local under
 * the established locks and disposes through `disposePendingAsnReservation` (retire when credited, delete when not).
 */

import type { Prisma } from '@/app/generated/prisma/client'
import { logActivityInTransaction } from '@/lib/activity-log'
import { disposePendingAsnReservation, type PendingAsnParent } from '@/lib/domain/wms/pending-asn-retirement'
import { lockPurchaseOrders, lockStockTransfers } from '@/lib/domain/wms/transfer-asn-lock-order'

/** How long a CREATE_IN_FLIGHT claim is treated as a create still running (the creators use the same figure). */
export const ASN_CREATE_IN_FLIGHT_GRACE_MS = 5 * 60 * 1000

export type StuckAsnReservationShape = {
  externalAsnId: string
  status: string
  closedAt: Date | null
  remoteCreateAttemptedAt: Date | null
  updatedAt: Date
}

/** Is this row a reservation that blocks manual receipt (or a transfer's dispatch cancellation) and that only an ASN create would otherwise reconcile? */
export function isStuckAsnReservation(row: StuckAsnReservationShape, now: Date = new Date()): boolean {
  if (row.closedAt !== null || !row.externalAsnId.startsWith('pending:')) return false
  if (row.status === 'CREATE_PENDING') return row.remoteCreateAttemptedAt !== null
  return row.status === 'CREATE_IN_FLIGHT' && row.updatedAt.getTime() <= now.getTime() - ASN_CREATE_IN_FLIGHT_GRACE_MS
}

type BindingReader = Pick<Prisma.TransactionClient, 'externalWmsBinding'>

/** The same binding the ASN create requires: an active Mintsoft binding, on an active connection, for the destination warehouse. */
export async function hasActiveMintsoftBinding(client: BindingReader, warehouseId: string | null): Promise<boolean> {
  if (!warehouseId) return false
  const binding = await client.externalWmsBinding.findFirst({
    where: { connector: 'mintsoft', warehouseId, active: true, connection: { active: true } },
    select: { id: true },
  })
  return binding !== null
}

export type RetireStuckAsnReservationResult =
  | { kind: 'done'; disposal: 'retired' | 'deleted' }
  | { kind: 'refused'; error: string }

export const STUCK_ASN_RESERVATION_CHANGED = 'This ASN reservation changed while you were retiring it. Reload the purchase order and check it again.'

/**
 * The order or transfer behind a reservation: its reference and the warehouse the ASN delivers to. `error` = nothing here to retire
 * (a transfer that is no longer in transit has no dispatch left to cancel, and its ASN create would refuse it too).
 */
export async function readStuckAsnParent(
  client: Pick<Prisma.TransactionClient, 'purchaseOrder' | 'stockTransfer'>,
  parent: PendingAsnParent,
): Promise<{ reference: string; warehouseId: string | null } | { error: string }> {
  if (parent.kind === 'PURCHASE_ORDER') {
    const po = await client.purchaseOrder.findUnique({ where: { id: parent.id }, select: { reference: true, destinationWarehouseId: true } })
    return po ? { reference: po.reference, warehouseId: po.destinationWarehouseId } : { error: 'Purchase order not found.' }
  }
  const transfer = await client.stockTransfer.findUnique({ where: { id: parent.id }, select: { reference: true, toWarehouseId: true, status: true } })
  if (!transfer) return { error: 'Transfer not found.' }
  if (transfer.status !== 'IN_TRANSIT') return { error: 'This transfer is no longer in transit, so there is no reservation to retire for it.' }
  return { reference: transfer.reference, warehouseId: transfer.toWarehouseId }
}

export const activeBindingRefusal = (parent: PendingAsnParent) =>
  'The destination warehouse has an active Mintsoft binding. Use Create ASN instead: it finds or replaces this reservation.'
  + (parent.kind === 'STOCK_TRANSFER' ? ' (The button is on the transfer\'s ASN dialog.)' : '')

export async function retireStuckAsnReservation(
  tx: Prisma.TransactionClient,
  input: {
    parent: PendingAsnParent
    asnMapId: string
    /** What the row said when the warehouse was looked up: a create that claimed it since then writes a new stamp. */
    observed: { status: string; remoteCreateAttemptedAt: Date | null }
    /** Read here, under the parent's lock: the connector can be switched back on after the action's own check. */
    isPluginEnabled: () => Promise<boolean>
    now: Date
    audit: { userId: string | null; reason: string; remoteCheck: 'verified_absent' | 'operator_confirmed'; remoteCheckDetail: string | null }
  },
): Promise<RetireStuckAsnReservationResult> {
  const { parent } = input
  // Step 2 first: the ASN creators, the book-in, the alignment, the manual receipt and the dispatch cancel all take this row before
  // anything of the ASN.
  if (parent.kind === 'PURCHASE_ORDER') await lockPurchaseOrders(tx, [parent.id])
  else await lockStockTransfers(tx, [parent.id])

  const source = await readStuckAsnParent(tx, parent)
  if ('error' in source) return { kind: 'refused', error: source.error }
  if (await input.isPluginEnabled() && await hasActiveMintsoftBinding(tx, source.warehouseId)) {
    return { kind: 'refused', error: activeBindingRefusal(parent) }
  }

  const row = await tx.wmsAsnMap.findFirst({
    where: { id: input.asnMapId, connector: 'mintsoft', sourceType: parent.kind, sourceId: parent.id },
    select: {
      externalAsnId: true, status: true, closedAt: true, remoteCreateAttemptedAt: true, updatedAt: true,
      lines: { select: { sourceLineId: true, sku: true, expectedQty: true }, orderBy: [{ id: 'asc' }] },
    },
  })
  if (!row || !isStuckAsnReservation(row, input.now)) return { kind: 'refused', error: STUCK_ASN_RESERVATION_CHANGED }

  const disposal = await disposePendingAsnReservation(tx, {
    parent,
    asnMapId: input.asnMapId,
    // Re-applied under the header lock, so a claim (a single UPDATE of this row) that won the race makes this match nothing.
    reservationWhere: {
      connector: 'mintsoft',
      closedAt: null,
      status: input.observed.status as Prisma.WmsAsnMapWhereInput['status'],
      remoteCreateAttemptedAt: input.observed.remoteCreateAttemptedAt,
      externalAsnId: { startsWith: 'pending:' },
    },
  })
  if (disposal === 'absent') return { kind: 'refused', error: STUCK_ASN_RESERVATION_CHANGED }

  // In the same transaction: the record of who released the block, and on what evidence, cannot be lost.
  await logActivityInTransaction(tx, {
    userId: input.audit.userId,
    entityType: parent.kind,
    entityId: parent.id,
    tag: 'sync',
    action: 'mintsoft_asn_reservation_retired',
    level: 'WARNING',
    description: `Retired the unconfirmed Mintsoft ASN reservation on ${source.reference} `
      + (input.audit.remoteCheck === 'verified_absent'
        ? '(Mintsoft was checked and holds no ASN for it)'
        : '(NOT checked in Mintsoft: an administrator confirmed there is no ASN)')
      + `: ${input.audit.reason}`,
    metadata: {
      asnMapId: input.asnMapId,
      reservationId: row.externalAsnId,
      status: row.status,
      remoteCreateAttemptedAt: row.remoteCreateAttemptedAt?.toISOString() ?? null,
      disposal,
      reason: input.audit.reason,
      remoteCheck: input.audit.remoteCheck,
      remoteCheckDetail: input.audit.remoteCheckDetail,
      lines: row.lines.map((line) => ({ sourceLineId: line.sourceLineId, sku: line.sku, expectedQty: String(line.expectedQty) })),
    },
  })
  return { kind: 'done', disposal }
}
