/**
 * REFRESHING product names and descriptions imported before the shop's text was cleaned properly. IMS text only: nothing is written to the shop and
 * no status, price or stock figure changes. A text is replaced only when the stored one is EXACTLY what the old import made of the shop's current
 * value, which proves nobody has edited it in IMS since (and that the shop has not changed it). Any other difference is listed and left alone.
 */
import { cleanShopDescription } from '@/lib/products/shop-description'
import { cleanShopName } from '@/lib/products/shop-name'

export type RefreshProduct = {
  id: string
  sku: string
  name: string
  description: string | null
  externalProductId: string
  /** The shop id of the parent, for a variation. */
  parentExternalProductId: string | null
}

export type ShopProductText = {
  id: number
  sku?: string | null
  name?: string | null
  description?: string | null
  short_description?: string | null
  attributes?: Array<{ option?: string | null }> | null
}

export type ShopRead = (path: string, params: Record<string, string>) => Promise<{ data: unknown; error?: string }>

export type TextChange = { productId: string; sku: string; field: 'name' | 'description'; from: string; to: string }
export type TextSkip = { productId: string; sku: string; field: 'name' | 'description' | 'product'; reason: string }

/** What the previous import stored for a text of the shop (kept only to recognise its own work). */
export function previousImportText(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function variationName(parentName: string, attributes: ShopProductText['attributes'], clean: (value: string) => string): string {
  const suffix = (attributes ?? []).map((a) => clean(a.option ?? '')).filter(Boolean).join(' / ')
  return suffix ? `${parentName} — ${suffix}` : parentName
}

async function readByIds(read: ShopRead, path: string, ids: string[]): Promise<Map<string, ShopProductText>> {
  const found = new Map<string, ShopProductText>()
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await read(path, { include: ids.slice(i, i + 100).join(','), per_page: '100' })
    if (error || !Array.isArray(data)) throw new Error(`Could not read ${path} from the shop: ${error ?? 'unreadable response'}`)
    for (const row of data as ShopProductText[]) found.set(String(row.id), row)
  }
  return found
}

export async function planShopTextRefresh(products: RefreshProduct[], read: ShopRead): Promise<{ changes: TextChange[]; skipped: TextSkip[] }> {
  const changes: TextChange[] = []
  const skipped: TextSkip[] = []
  const variations = products.filter((p) => p.parentExternalProductId !== null)
  const parentIds = [...new Set([
    ...products.filter((p) => p.parentExternalProductId === null).map((p) => p.externalProductId),
    ...variations.map((p) => p.parentExternalProductId!),
  ])]
  const parents = await readByIds(read, '/products', parentIds)
  const children = new Map<string, ShopProductText>()
  for (const parentId of new Set(variations.map((p) => p.parentExternalProductId!))) {
    if (!parents.has(parentId)) continue
    const ids = variations.filter((p) => p.parentExternalProductId === parentId).map((p) => p.externalProductId)
    for (const [id, row] of await readByIds(read, `/products/${parentId}/variations`, ids)) children.set(id, row)
  }

  for (const product of products) {
    const isVariation = product.parentExternalProductId !== null
    const shop = isVariation ? children.get(product.externalProductId) : parents.get(product.externalProductId)
    const parent = isVariation ? parents.get(product.parentExternalProductId!) : undefined
    if (!shop || (isVariation && !parent)) {
      skipped.push({ productId: product.id, sku: product.sku, field: 'product', reason: 'not found in the shop' })
      continue
    }
    if ((shop.sku ?? '').trim() !== product.sku.trim()) {
      skipped.push({ productId: product.id, sku: product.sku, field: 'product', reason: `the shop item has another SKU ("${shop.sku ?? ''}")` })
      continue
    }
    const rawDescription = isVariation ? shop.description || '' : shop.short_description || shop.description || ''
    const texts = [
      {
        field: 'name' as const,
        stored: product.name,
        before: isVariation
          ? variationName(parent!.name ?? '', shop.attributes, (v) => v.trim())
          : shop.name ?? '',
        after: isVariation
          ? variationName(cleanShopName(parent!.name), shop.attributes, cleanShopName)
          : cleanShopName(shop.name),
      },
      { field: 'description' as const, stored: product.description ?? '', before: previousImportText(rawDescription), after: cleanShopDescription(rawDescription) },
    ]
    for (const text of texts) {
      // An empty result never replaces a text: the refresh cleans, it does not remove.
      if (!text.after || text.stored === text.after) continue
      if (text.stored !== text.before) {
        skipped.push({ productId: product.id, sku: product.sku, field: text.field, reason: 'edited in IMS or changed in the shop since it was imported' })
        continue
      }
      changes.push({ productId: product.id, sku: product.sku, field: text.field, from: text.stored, to: text.after })
    }
  }
  return { changes, skipped }
}
