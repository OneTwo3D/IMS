import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { isAnyWmsConnectorEnabled } from '@/lib/domain/wms/product-sync-dispatch'
import { buildSyncMarkSql } from '@/lib/products/csv-roundtrip/store'
import type { StatusChange } from '@/lib/products/status-inheritance'
import { enqueueStockSync } from '@/lib/shopping'

const BATCH = 100

const LABELS = { DRAFT: 'Draft', ACTIVE: 'Active', EOL: 'End of life', ARCHIVED: 'Archived' } as const

/**
 * What a change of a parent's status owes its variations. Call AFTER the transaction has committed, with the variations
 * whose shown status changed. Never throws: the status is already saved.
 *
 * Stock sync is forced when a variation enters OR leaves Archived (the shop stock is zeroed, then restored). The
 * warehouse product sync goes through the product-sync marks, so a large family is sent in the drain's paced batches.
 * `warehouse` has no default: a person without the `sync` permission never queues a warehouse push (as for a single
 * product); system callers pass true.
 */
export async function runStatusChangeSideEffects(changes: readonly StatusChange[], options: { warehouse: boolean; userId?: string }): Promise<void> {
  if (changes.length === 0) return
  const attempt = async (work: () => Promise<unknown>) => {
    try {
      await work()
    } catch (error) {
      console.error(error)
    }
  }

  const byParent = new Map<string, StatusChange[]>()
  for (const change of changes) {
    if (change.parentId) byParent.set(change.parentId, [...(byParent.get(change.parentId) ?? []), change])
  }
  for (const [parentId, family] of byParent) {
    await attempt(async () => {
      const parent = await db.product.findUnique({ where: { id: parentId }, select: { sku: true, lifecycleStatus: true } })
      if (!parent) return
      const count = `${family.length} variation${family.length === 1 ? '' : 's'}`
      await logActivity({
        entityType: 'PRODUCT',
        entityId: parentId,
        action: 'variation_status_followed_parent',
        tag: 'inventory',
        level: 'INFO',
        description: parent.lifecycleStatus === 'ACTIVE'
          ? `${parent.sku} is Active: ${count} show their own status again`
          : `${parent.sku} is ${LABELS[parent.lifecycleStatus]}: ${count} now show ${LABELS[parent.lifecycleStatus]}`,
        metadata: { sku: parent.sku, parentStatus: parent.lifecycleStatus, variations: family.length },
        ...(options.userId ? { userId: options.userId } : { resolveUser: false }),
      })
    })
  }

  const forced = changes.filter((change) => change.from === 'ARCHIVED' || change.to === 'ARCHIVED').map((change) => change.id)
  const forcedSet = new Set(forced)
  const plain = changes.filter((change) => !forcedSet.has(change.id)).map((change) => change.id)
  for (const [ids, force] of [[plain, false], [forced, true]] as const) {
    for (let start = 0; start < ids.length; start += BATCH) {
      await attempt(() => enqueueStockSync(ids.slice(start, start + BATCH), 'IMS_CHANGE', { force }))
    }
  }

  if (!options.warehouse) return
  await attempt(async () => {
    if (!await isAnyWmsConnectorEnabled()) return
    await db.$executeRaw(buildSyncMarkSql(changes.map((change) => change.id), true, { storefront: false }))
  })
}
