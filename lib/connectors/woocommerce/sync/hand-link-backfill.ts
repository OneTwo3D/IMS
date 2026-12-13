import { db } from '@/lib/db'
import { WC_HAND_LINKED_STATUS_ENTITY_TYPE, WC_HAND_LINKED_STATUS_RECORD_KIND } from '@/lib/domain/sales/wc-sync-row-families'
import { readInWarehouse, writeHandLinkedStatusRowOutcome, type HandLinkedStatusKind } from './hand-link'

/**
 * ONE-OFF, IDEMPOTENT BACKFILL for the open hand-linked status rows the data migration moved out of the order-edit-drift family. Those rows carry no warehouse
 * state and raised no operator task, so an order that is already in the warehouse had a "held" row and nobody was told to stop it there.
 *
 * For every OPEN row of the family whose payload does not yet say `inWarehouse: true`, it reads the order's warehouse push link under the order lock (the same
 * rule the live writer uses) and, when the order may be in the warehouse, raises the operator task and records `inWarehouse: true` on the row. It goes through the
 * ONE writer (`writeHandLinkedStatusRow`), so the task dedupes and a second run finds every row already done and does nothing. A row whose kind is "unverified"
 * raises no task (it is a hold, not a known cancellation). Rows of orders not in the warehouse are left as they are. Never calls the warehouse or WooCommerce.
 */
export type HandLinkedBackfillResult = { scanned: number; inWarehouse: number; raised: number; needsManualCheck: number; failed: number; orders: Array<{ orderId: string; kind: string; status: string; inWarehouse: boolean }> }

export async function backfillHandLinkedWarehouseState(options: { apply: boolean }): Promise<HandLinkedBackfillResult> {
  const rows = await db.shoppingSyncLog.findMany({
    where: { connector: 'woocommerce', direction: 'FROM_CONNECTOR', entityType: WC_HAND_LINKED_STATUS_ENTITY_TYPE, recordKind: WC_HAND_LINKED_STATUS_RECORD_KIND, status: 'QUARANTINED' },
    select: { id: true, entityId: true, externalId: true, errorMessage: true, payload: true },
    orderBy: { createdAt: 'asc' },
  })
  const result: HandLinkedBackfillResult = { scanned: 0, inWarehouse: 0, raised: 0, needsManualCheck: 0, failed: 0, orders: [] }
  for (const row of rows) {
    const payload = (row.payload ?? {}) as { kind?: string; handLinkedStatus?: string; inWarehouse?: boolean }
    if (!row.entityId || !row.externalId || payload.inWarehouse === true) continue
    const kind = (payload.kind === 'withdrawal' || payload.kind === 'unverified' ? payload.kind : 'cancelled') as HandLinkedStatusKind
    const status = payload.handLinkedStatus ?? kind
    result.scanned += 1
    try {
      const inWarehouse = (await readInWarehouse(row.entityId)) !== null
      result.orders.push({ orderId: row.entityId, kind, status, inWarehouse })
      if (!inWarehouse) continue
      result.inWarehouse += 1
      // A hold of unknown status raises no task (it is not a known cancellation): listed for a manual check instead.
      if (kind === 'unverified') { result.needsManualCheck += 1; continue }
      if (!options.apply) continue
      const label = /^(.*?) (?:was cancelled in WooCommerce|reports a right-of-withdrawal)/.exec(row.errorMessage ?? '')?.[1] ?? `WooCommerce order ${row.externalId}`
      const entityId = row.entityId
      const externalId = row.externalId
      // The row's arrival time is kept (this is a re-surface, not a new delivery); only a task that was really written is counted.
      const outcome = await db.$transaction((tx) => writeHandLinkedStatusRowOutcome(tx, { orderId: entityId, externalOrderId: externalId, label, kind, status, keepCreatedAt: true }), { maxWait: 15_000, timeout: 20_000 })
      if (outcome.raised) result.raised += 1
    } catch (error) {
      result.failed += 1
      console.error('[hand-link-backfill] order failed; rerun is safe', { orderId: row.entityId, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return result
}
