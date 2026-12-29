import { db } from '@/lib/db'
import { publicationDifferences } from './copy/publish'

/**
 * THE PRODUCT LIST'S "SHOP" COLUMN: of the products on a page, which have a published webshop page and which of those have changes that publishing would carry. The number of queries does not
 * depend on the number of products. `changes_waiting` as the editor offers publishing: a published language that is merely no longer approved is nothing to publish. A published product kept out of the shop lists is not plainly published.
 */
export type ShopStatus = 'not_published' | 'published' | 'published_unlisted' | 'changes_waiting'

export async function shopStatuses(productIds: readonly string[]): Promise<Record<string, ShopStatus>> {
  if (productIds.length === 0) return {}
  const rows = await db.productPublication.findMany({ where: { productId: { in: [...productIds] } }, distinct: ['productId'], select: { productId: true } })
  const published = rows.map((row) => row.productId)
  const waiting = await publicationDifferences(published)
  const unlisted = new Set((await db.product.findMany({ where: { id: { in: published }, catalogueVisible: false }, select: { id: true } })).map((row) => row.id))
  const result: Record<string, ShopStatus> = Object.fromEntries(productIds.map((id) => [id, 'not_published' as const]))
  for (const id of published) {
    const difference = waiting.get(id)
    result[id] = difference && (difference.texts.length > 0 || difference.media || difference.taxonomy || difference.product) ? 'changes_waiting' : unlisted.has(id) ? 'published_unlisted' : 'published'
  }
  return result
}
