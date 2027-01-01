import type { Prisma, ProductLifecycleStatus, ProductType } from '@/app/generated/prisma/client'
import { SHOWN_TO_PUBLIC } from '@/lib/domain/product-master/copy/shown'
import { COMPONENT_PRODUCT_STATUSES } from '@/lib/products/lifecycle'

/**
 * The filter the product list applies, as one pure builder, so the list and the "Edit by CSV" selection ("all products
 * matching the current filter") can never disagree about which rows a filter means. Kept out of the 'use server' action
 * file, which may only export async functions.
 */
export type ProductListFilter = {
  search?: string
  type?: ProductType | 'ALL'
  active?: 'true' | 'false' | 'all'
  lifecycleStatus?: ProductLifecycleStatus | 'ALL'
  categoryId?: string
  supplierId?: string
  /** What the webshop does with the product; offered only while the product editor is switched on. */
  shopVisibility?: ShopVisibility
  /** Only products on which, or on a variation of which, nobody has said whether it is a gift card. */
  giftCard?: 'unanswered'
}

/**
 * `listed`: published, shown to the public and not left out of listings. `hidden` and `withdrawn` count a hidden parent, which keeps its variants from being shown; a product can be under
 * several.
 */
export const SHOP_VISIBILITIES = ['listed', 'unlisted', 'hidden', 'withdrawn'] as const
export type ShopVisibility = (typeof SHOP_VISIBILITIES)[number]
export const SHOP_VISIBILITY_LABELS: Record<ShopVisibility, string> = { listed: 'In shop listings', unlisted: 'Left out of listings', hidden: 'Hidden by a person', withdrawn: 'Not shown by the shop' }

const VISIBILITY_WHERE: Record<ShopVisibility, Prisma.ProductWhereInput> = {
  // Each under AND: a search has an OR of its own.
  listed: { AND: [{ catalogueVisible: true }, SHOWN_TO_PUBLIC] },
  unlisted: { catalogueVisible: false },
  hidden: { AND: [{ OR: [{ hiddenByPersonAt: { not: null } }, { parent: { is: { hiddenByPersonAt: { not: null } } } }] }] },
  withdrawn: { AND: [{ OR: [{ shopHiddenSince: { not: null } }, { parent: { is: { shopHiddenSince: { not: null } } } }] }] },
}

const PRODUCT_TYPES = new Set(['ALL', 'SIMPLE', 'VARIABLE', 'VARIANT', 'KIT', 'BOM', 'NON_INVENTORY'])
const LIFECYCLES = new Set(['ALL', 'DRAFT', 'ACTIVE', 'EOL', 'ARCHIVED', 'COMPONENT'])

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * How each list filter is read from untrusted input (a request body or a URL query). Keyed by every field of
 * `ProductListFilter`, so a new filter does not type check until it says how it is read here.
 */
const FILTER_READERS: { [K in keyof Required<ProductListFilter>]: (value: unknown) => ProductListFilter[K] } = {
  search: str,
  type: (value) => str(value) as ProductType | 'ALL' | undefined,
  // The list page has no such filter.
  active: () => undefined,
  lifecycleStatus: (value) => str(value) as ProductLifecycleStatus | 'ALL' | undefined,
  categoryId: str,
  supplierId: str,
  shopVisibility: (value) => SHOP_VISIBILITIES.find((known) => known === value),
  giftCard: (value) => (value === 'unanswered' ? 'unanswered' : undefined),
}

/** The list's filter as "Edit by CSV" and "Export CSV" receive it, or the reason it cannot be read. */
export function parseProductListFilter(raw: Record<string, unknown>): ProductListFilter | string {
  const type = str(raw.type)
  const lifecycleStatus = str(raw.lifecycleStatus)
  if (type && !PRODUCT_TYPES.has(type)) return 'Unknown product type filter.'
  if (lifecycleStatus && !LIFECYCLES.has(lifecycleStatus)) return 'Unknown lifecycle filter.'
  const shopVisibility = str(raw.shopVisibility)
  if (shopVisibility && !(SHOP_VISIBILITIES as readonly string[]).includes(shopVisibility)) return 'Unknown webshop visibility filter.'
  return Object.fromEntries(Object.entries(FILTER_READERS).map(([key, read]) => [key, read(raw[key])])) as ProductListFilter
}

/** True when the filter narrows nothing ("All Types" and "All Status" are no filter). */
export function isUnfilteredProductList(filter: ProductListFilter): boolean {
  return Object.values(filter).every((value) => value === undefined || value === 'ALL')
}

/** Every product a file for this filter covers: the rows the list matches, plus their variants. */
export function buildProductSelectionWhere(filter: ProductListFilter): Prisma.ProductWhereInput {
  const matching = buildProductListWhere(filter)
  return { OR: [matching, { parent: { is: matching } }] }
}

export function buildProductListWhere(params: ProductListFilter): Prisma.ProductWhereInput {
  const visibility = params.shopVisibility ? VISIBILITY_WHERE[params.shopVisibility] : {}
  // AND, not a second OR: the search below already uses OR. One list, so that no filter's AND replaces another's.
  const and: Prisma.ProductWhereInput[] = [
    ...([visibility.AND ?? []].flat()),
    ...(params.giftCard === 'unanswered' ? [{ OR: [{ giftCard: null }, { variants: { some: { giftCard: null } } }] }] : []),
  ]
  return {
    ...(params.search
      ? {
          OR: [
            { sku: { contains: params.search, mode: 'insensitive' as const } },
            { name: { contains: params.search, mode: 'insensitive' as const } },
            { barcode: { contains: params.search, mode: 'insensitive' as const } },
            { mpn: { contains: params.search, mode: 'insensitive' as const } },
            { variants: { some: { sku: { contains: params.search, mode: 'insensitive' as const } } } },
            { variants: { some: { mpn: { contains: params.search, mode: 'insensitive' as const } } } },
          ],
        }
      : {}),
    // By default exclude VARIANT products; pass type='ALL' to include everything
    ...(params.type === 'ALL'
      ? {}
      : params.type
      ? { type: params.type as ProductType }
      : { parentId: null }),
    ...(params.lifecycleStatus && params.lifecycleStatus !== 'ALL'
      ? { lifecycleStatus: params.lifecycleStatus }
      : params.active === 'true'
      ? { lifecycleStatus: { in: COMPONENT_PRODUCT_STATUSES } }
      : params.active === 'false'
      ? { lifecycleStatus: 'ARCHIVED' as const }
      : {}),
    ...(params.categoryId ? { categoryId: params.categoryId } : {}),
    ...(params.supplierId ? { preferredSupplierId: params.supplierId } : {}),
    ...visibility,
    ...(and.length > 0 ? { AND: and } : {}),
  }
}
