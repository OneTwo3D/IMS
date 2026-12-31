import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { isAnyWmsConnectorEnabled } from '@/lib/domain/wms/product-sync-dispatch'
import { buildSyncMarkSql } from '@/lib/products/csv-roundtrip/store'
import type { StatusChange } from '@/lib/products/status-inheritance'
import { enqueueStockSync } from '@/lib/shopping'

const BATCH = 100

const LABELS = { DRAFT: 'Draft', ACTIVE: 'Active', EOL: 'End of life', ARCHIVED: 'Archived', COMPONENT: 'Component' } as const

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
  const attempt = async (what: string, productId: string | null | undefined, work: () => Promise<unknown>) => {
    try {
      await work()
    } catch (error) {
      console.error(error)
      await logActivity({
        entityType: 'PRODUCT',
        entityId: productId ?? undefined,
        action: 'variation_status_follow_up_failed',
        tag: 'sync',
        level: 'WARNING',
        description: `The status of the variations is saved, but ${what} failed: ${error instanceof Error ? error.message : String(error)}`,
        resolveUser: false,
      }).catch((logError) => console.error(logError))
    }
  }

  const byParent = new Map<string, StatusChange[]>()
  for (const change of changes) {
    if (change.parentId) byParent.set(change.parentId, [...(byParent.get(change.parentId) ?? []), change])
  }
  for (const [parentId, family] of byParent) {
    await attempt('the entry in the parent\'s activity log', parentId, async () => {
      const parent = await db.product.findUnique({ where: { id: parentId }, select: { sku: true, lifecycleStatus: true } })
      if (!parent) return
      const count = `${family.length} variation${family.length === 1 ? '' : 's'}`
      // Under a parent that is not Active a variation need not show the parent's status (effectiveStatus).
      const shownAs = new Map<StatusChange['to'], number>()
      for (const change of family) shownAs.set(change.to, (shownAs.get(change.to) ?? 0) + 1)
      const allAsParent = shownAs.size === 1 && shownAs.has(parent.lifecycleStatus)
      const tally = [...shownAs].map(([status, n]) => `${n} now ${n === 1 ? 'shows' : 'show'} ${LABELS[status]}`).join(', ')
      await logActivity({
        entityType: 'PRODUCT',
        entityId: parentId,
        action: 'variation_status_followed_parent',
        tag: 'inventory',
        level: 'INFO',
        description: parent.lifecycleStatus === 'ACTIVE'
          ? `${parent.sku} is Active: ${count} show their own status again`
          : allAsParent
            ? `${parent.sku} is ${LABELS[parent.lifecycleStatus]}: ${count} now show ${LABELS[parent.lifecycleStatus]}`
            : `${parent.sku} is ${LABELS[parent.lifecycleStatus]}: ${tally}`,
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
      const batch = ids.slice(start, start + BATCH)
      const parentId = changes.find((change) => change.id === batch[0])?.parentId
      await attempt(`queueing the shop stock update of ${batch.length} variation${batch.length === 1 ? '' : 's'}`, parentId, () => enqueueStockSync(batch, 'IMS_CHANGE', { force }))
    }
  }

  if (!options.warehouse) return
  await attempt('queueing the warehouse product update', changes[0]!.parentId, async () => {
    if (!await isAnyWmsConnectorEnabled()) return
    await db.$executeRaw(buildSyncMarkSql(changes.map((change) => change.id), true, { storefront: false }))
  })
}
