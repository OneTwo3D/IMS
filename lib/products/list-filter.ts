import type { Prisma, ProductLifecycleStatus, ProductType } from '@/app/generated/prisma/client'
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
  /** Only products on which, or on a variation of which, nobody has said whether it is a gift card. */
  giftCard?: 'unanswered'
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
  giftCard: (value) => (value === 'unanswered' ? 'unanswered' : undefined),
}

/** The list's filter as "Edit by CSV" and "Export CSV" receive it, or the reason it cannot be read. */
export function parseProductListFilter(raw: Record<string, unknown>): ProductListFilter | string {
  const type = str(raw.type)
  const lifecycleStatus = str(raw.lifecycleStatus)
  if (type && !PRODUCT_TYPES.has(type)) return 'Unknown product type filter.'
  if (lifecycleStatus && !LIFECYCLES.has(lifecycleStatus)) return 'Unknown lifecycle filter.'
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
    // AND, not a second OR: the search above already uses OR.
    ...(params.giftCard === 'unanswered'
      ? { AND: [{ OR: [{ giftCard: null }, { variants: { some: { giftCard: null } } }] }] }
      : {}),
  }
}
