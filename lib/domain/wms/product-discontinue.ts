/**
 * A product that is Archived in IMS is marked discontinued in the warehouse system, and unmarked on return ONLY where IMS itself set the mark
 * (`wms_product_links.discontinuedByImsExternalId`). A mark set in the warehouse system by hand stays.
 *
 * The status that counts is the SHOWN one, unlike the shop: each variation is its own warehouse product, so archiving a parent marks every
 * variation, and the parent's return unmarks those whose own status is not Archived. End of life, Draft and Component send nothing by
 * themselves; from Archived they are a return. A product the warehouse system has no link for is left alone.
 *
 * Every writer of a status calls {@link queueWmsDiscontinueSync} on its transaction (tests/product-lifecycle-writer-census.test.ts). There is
 * no attempt from inside the save: the connector's drain sends the job, and re-reads all of this before it does.
 *
 * A person without the `sync` permission never queues a warehouse push (as in lib/products/status-change-effects.ts): the writer passes
 * `warehouse: false`, the status is saved and nothing is queued. Nothing looks for that product later; only its next status change by someone
 * with the permission (or by the system) queues the mark. A job already queued is sent and retried without a permission of its own.
 */
import type { Prisma, ProductLifecycleStatus } from '@/app/generated/prisma/client'

export type WmsDiscontinueAction = 'discontinue' | 'restore'

export function wantedWmsDiscontinue(shown: ProductLifecycleStatus, markedByIms: boolean): WmsDiscontinueAction | null {
  if (shown === 'ARCHIVED') return 'discontinue'
  return markedByIms ? 'restore' : null
}

/** Whether the mark IMS remembers is about the warehouse product the link names now. */
export function isMarkedByIms(link: { externalProductId: string; discontinuedByImsExternalId: string | null }): boolean {
  return link.discontinuedByImsExternalId === link.externalProductId
}

/**
 * Queue the warehouse write owed by the named products, whose status has just been written on `tx`, and by their variations. Call only for a
 * product whose own or shown status changed. A connector without a discontinued mark queues nothing.
 */
export async function queueWmsDiscontinueSync(tx: Prisma.TransactionClient, productIds: readonly string[], options: { warehouse: boolean }): Promise<void> {
  if (!options.warehouse || productIds.length === 0) return
  const rows = await tx.product.findMany({
    where: { OR: [{ id: { in: [...productIds] } }, { parentId: { in: [...productIds] } }] },
    select: {
      id: true,
      lifecycleStatus: true,
      wmsProductLinks: { select: { connector: true, externalProductId: true, discontinuedByImsExternalId: true } },
    },
  })
  const owed = rows.flatMap((row) => (row.wmsProductLinks ?? [])
    .filter((link) => wantedWmsDiscontinue(row.lifecycleStatus, isMarkedByIms(link)) !== null)
    .map((link) => ({ productId: row.id, connector: link.connector })))
  if (owed.length === 0) return
  // Loaded here: the connector registry is not needed by the writers of a status that owe nothing.
  const { getWmsConnectorHooks } = await import('@/lib/connectors/wms/registry')
  const { isWmsConnectorId } = await import('@/lib/connectors/wms/types')
  for (const { productId, connector } of owed) {
    if (!isWmsConnectorId(connector)) continue
    const hook = getWmsConnectorHooks(connector).productDiscontinue
    if (hook) await (await hook()).queue(tx, productId)
  }
}
