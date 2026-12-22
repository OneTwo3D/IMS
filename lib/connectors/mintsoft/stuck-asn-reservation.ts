/**
 * RETIRING A PURCHASE-ORDER ASN RESERVATION THAT NOTHING CAN RECONCILE.
 *
 * A pending reservation the warehouse may hold (stamped CREATE_PENDING, or a CREATE_IN_FLIGHT whose claim went stale) refuses manual
 * receipt (po-receipt-asn-guard). The only thing that reconciles it is another ASN create, and the create refuses a missing or
 * inactive warehouse binding (or a disabled connector) before it reaches the reservation. This is the operator's way out, and it is
 * ONLY for that state: while the create path is available the reservation is left to it.
 *
 * Remote absence is checked by the action (a network read, so outside the transaction); this module re-decides everything local under
 * the established locks and disposes through `disposePendingAsnReservation` (retire when credited, delete when not).
 */

import type { Prisma } from '@/app/generated/prisma/client'
import { logActivityInTransaction } from '@/lib/activity-log'
import { disposePendingAsnReservation } from '@/lib/domain/wms/pending-asn-retirement'
import { lockPurchaseOrders } from '@/lib/domain/wms/transfer-asn-lock-order'

/** How long a CREATE_IN_FLIGHT claim is treated as a create still running (the creators use the same figure). */
export const ASN_CREATE_IN_FLIGHT_GRACE_MS = 5 * 60 * 1000

export type StuckAsnReservationShape = {
  externalAsnId: string
  status: string
  closedAt: Date | null
  remoteCreateAttemptedAt: Date | null
  updatedAt: Date
}

/** Is this row a reservation that blocks manual receipt and that only an ASN create would otherwise reconcile? */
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

export async function retireStuckPurchaseOrderAsnReservation(
  tx: Prisma.TransactionClient,
  input: {
    poId: string
    asnMapId: string
    /** What the row said when the warehouse was looked up: a create that claimed it since then writes a new stamp. */
    observed: { status: string; remoteCreateAttemptedAt: Date | null }
    pluginEnabled: boolean
    now: Date
    audit: { userId: string | null; reason: string; remoteCheck: 'verified_absent' | 'operator_confirmed'; remoteCheckDetail: string | null }
  },
): Promise<RetireStuckAsnReservationResult> {
  // Step 2b first: the ASN creators, the book-in, the alignment and the manual receipt all take this row before anything of the ASN.
  await lockPurchaseOrders(tx, [input.poId])

  const po = await tx.purchaseOrder.findUnique({ where: { id: input.poId }, select: { reference: true, destinationWarehouseId: true } })
  if (!po) return { kind: 'refused', error: 'Purchase order not found.' }
  if (input.pluginEnabled && await hasActiveMintsoftBinding(tx, po.destinationWarehouseId)) {
    return { kind: 'refused', error: 'The destination warehouse has an active Mintsoft binding. Use Create ASN instead: it finds or replaces this reservation.' }
  }

  const row = await tx.wmsAsnMap.findFirst({
    where: { id: input.asnMapId, connector: 'mintsoft', sourceType: 'PURCHASE_ORDER', sourceId: input.poId },
    select: {
      externalAsnId: true, status: true, closedAt: true, remoteCreateAttemptedAt: true, updatedAt: true,
      lines: { select: { sourceLineId: true, sku: true, expectedQty: true }, orderBy: [{ id: 'asc' }] },
    },
  })
  if (!row || !isStuckAsnReservation(row, input.now)) return { kind: 'refused', error: STUCK_ASN_RESERVATION_CHANGED }

  const disposal = await disposePendingAsnReservation(tx, {
    parent: { kind: 'PURCHASE_ORDER', id: input.poId },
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

  // In the same transaction: the record of who released the receipt block, and on what evidence, cannot be lost.
  await logActivityInTransaction(tx, {
    userId: input.audit.userId,
    entityType: 'PURCHASE_ORDER',
    entityId: input.poId,
    tag: 'sync',
    action: 'mintsoft_asn_reservation_retired',
    level: 'WARNING',
    description: `Retired the unconfirmed Mintsoft ASN reservation on ${po.reference} `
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
