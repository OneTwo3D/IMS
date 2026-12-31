import { db } from '@/lib/db'
import type { RefreshProduct, TextChange } from './shop-text-refresh'

export async function loadRefreshProducts(): Promise<RefreshProduct[]> {
  const rows = await db.product.findMany({
    where: { externalProductId: { not: null } },
    select: { id: true, sku: true, name: true, description: true, externalProductId: true, parent: { select: { externalProductId: true } } },
    orderBy: { sku: 'asc' },
  })
  return rows.map((p) => ({
    id: p.id,
    sku: p.sku,
    name: p.name,
    description: p.description,
    externalProductId: String(p.externalProductId),
    parentExternalProductId: p.parent?.externalProductId == null ? null : String(p.parent.externalProductId),
  }))
}

/** Writes each change only while the stored text is still the one the plan read; returns how many were written. */
export async function applyShopTextRefresh(changes: TextChange[]): Promise<number> {
  let written = 0
  for (const change of changes) {
    // The two fields are written out so that the product writer census can read what is written.
    const { count } = change.field === 'name'
      ? await db.product.updateMany({ where: { id: change.productId, name: change.from }, data: { name: change.to } })
      : await db.product.updateMany({ where: { id: change.productId, description: change.from }, data: { description: change.to } })
    written += count
  }
  return written
}
