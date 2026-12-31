import { db } from '@/lib/db'
import { SHOWN_TO_PUBLIC } from '../copy/publish'
import { isTemporarySlug, TEMPORARY_SLUG_PREFIX } from '../copy/service'
import { getProductMasterMap, getOnceImsGroups } from '../settings'

/** WHAT THE IMS HOLDS of everything an import compares with, read once, in bulk. */
export type ImportState = Awaited<ReturnType<typeof readState>>
export type StoredProduct = ImportState['products'][number]

export const CONNECTOR = 'woocommerce'

const PRODUCT = { id: true, sku: true, name: true, type: true, parentId: true, barcode: true, categoryId: true, catalogueVisible: true, brandId: true, lifecycleStatus: true, ownLifecycleStatus: true, shopHiddenSince: true, hiddenByPersonAt: true } as const

/** Not archived, by either status (an own Archived wins; lib/products/effective-status.ts). */
const NOT_ARCHIVED = { lifecycleStatus: { not: 'ARCHIVED' as const }, AND: [{ OR: [{ ownLifecycleStatus: null }, { ownLifecycleStatus: { not: 'ARCHIVED' as const } }] }] }

export async function readState(skus: readonly string[], gtins: readonly string[]) {
  const options = await db.product.findMany({
    where: { options: { some: {} }, parentId: null, lifecycleStatus: { not: 'ARCHIVED' } },
    select: { ...PRODUCT, options: { select: { name: true, values: true, sortOrder: true } }, variants: { where: NOT_ARCHIVED, select: PRODUCT, orderBy: { sku: 'asc' } } },
    orderBy: { sku: 'asc' },
  })
  const named = await db.product.findMany({ where: { sku: { in: [...skus] } }, select: PRODUCT })
  const products = [...new Map([...named, ...options, ...options.flatMap((row) => row.variants)].map((row) => [row.id, row])).values()]
  const ids = products.map((row) => row.id)
  const [copies, media, assignments, categoryLinks, tagLinks, brands, tags, attributes, categories, categoryCopies, links, barcodes] = await Promise.all([
    db.productCopy.findMany({ where: { productId: { in: ids } } }),
    db.productMedia.findMany({ where: { productId: { in: ids }, kind: 'image' }, select: { id: true, productId: true, sourceUrl: true, sourceAliases: true, externalImageId: true, alt: true, position: true }, orderBy: { position: 'asc' } }),
    db.productAttributeAssignment.findMany({ where: { productId: { in: ids } } }),
    db.productCategoryLink.findMany({ where: { productId: { in: ids } }, select: { productId: true, categoryId: true } }),
    db.productTagLink.findMany({ where: { productId: { in: ids } }, select: { productId: true, tagId: true } }),
    db.brand.findMany(),
    db.productTag.findMany(),
    db.productAttribute.findMany({ include: { values: true } }),
    db.productCategory.findMany({ select: { id: true, name: true, nameNormalized: true } }),
    db.productCategoryCopy.findMany(),
    db.shoppingTermLink.findMany({ where: { connector: CONNECTOR } }),
    db.product.findMany({ where: { barcode: { in: [...gtins] } }, select: { id: true, sku: true, barcode: true } }),
  ])
  // What the variants of these products hold, also of those the shop no longer has: their parent cannot drop it (R305).
  const childAssignments = await db.productAttributeAssignment.findMany({
    where: { product: { parentId: { in: ids } }, valueId: { not: null } },
    select: { productId: true, attributeId: true, valueId: true, product: { select: { sku: true, parentId: true } } },
  })
  // The slugs of other products' copies, which a copy of the same language may not take.
  const slugs = await db.productCopy.findMany({ select: { productId: true, locale: true, slug: true } })
  // Every product the webshop could show: one the shop no longer has is withdrawn.
  const webshop = await db.product.findMany({
    where: { OR: [{ publications: { some: {} } }, { copies: { some: {} } }, { shopHiddenSince: { not: null } }] },
    select: { ...PRODUCT, externalProductId: true, parent: { select: { lifecycleStatus: true, ownLifecycleStatus: true, shopHiddenSince: true, hiddenByPersonAt: true } } },
    orderBy: { sku: 'asc' },
  })
  const published = new Set((await db.productPublication.groupBy({ by: ['productId'] })).map((row) => row.productId))
  // By language, what the newest publication of each product says.
  const publications = await db.$queryRaw<{ productId: string; locales: Partial<Record<string, { slug?: string }>> | null }[]>`
    SELECT DISTINCT ON ("productId") "productId", "snapshot" -> 'locales' AS locales FROM "product_publications" ORDER BY "productId", "version" DESC`
  // The shop's ids the IMS holds, of every product: some may be a translation's.
  const shopIds = (await db.product.findMany({ where: { externalProductId: { not: null } }, select: { externalProductId: true } })).map((row) => String(row.externalProductId))
  const shown = await db.product.findMany({ where: SHOWN_TO_PUBLIC, select: { id: true, parentId: true } })
  const temporarySlugs = (await db.productCopy.findMany({ where: { slug: { startsWith: TEMPORARY_SLUG_PREFIX } }, select: { slug: true, locale: true, product: { select: { sku: true, name: true } } }, orderBy: { slug: 'asc' } })).filter((row) => isTemporarySlug(row.slug))
  const byProduct = <T extends { productId: string }>(rows: T[]) => {
    const map = new Map<string, T[]>()
    for (const row of rows) map.set(row.productId, [...(map.get(row.productId) ?? []), row])
    return map
  }
  return {
    masters: await getProductMasterMap(),
    onceIms: await getOnceImsGroups(),
    products,
    optionParents: options,
    copies: byProduct(copies),
    media: byProduct(media),
    assignments: byProduct(assignments),
    categoryLinks: byProduct(categoryLinks),
    tagLinks: byProduct(tagLinks),
    brands,
    tags,
    attributes,
    categories,
    categoryCopies,
    links,
    barcodes,
    slugs,
    webshop,
    published,
    publishedSlugs: new Map(publications.map((row) => [row.productId, row.locales ?? {}])),
    shopIds,
    shown,
    // The attributes products hold something of: their type and use for variations cannot change.
    childAssignments,
    usedAttributes: new Set((await db.productAttributeAssignment.findMany({ distinct: ['attributeId'], select: { attributeId: true } })).map((row) => row.attributeId)),
    temporarySlugs,
  }
}
