'use server'

import { db } from '@/lib/db'
import { requireInternalUser } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import type { ProductLifecycleStatus, ProductType, TaxCategory } from '@/app/generated/prisma/client'
import {
  PICKER_SEARCH_LIMIT,
  buildPickerBestMatchWhere,
  buildPickerSearchWhere,
  isPickerProfile,
  pickerExcludedIds,
  pickerQueryTokens,
  type ProductPickerProfile,
} from '@/lib/products/picker-search'
import type { StockLevelMap } from '@/lib/domain/inventory/stock-level-map'
import { getAvgCogsMap, getScopedStockLevelMap } from './stock'

/** What a picker needs of a product: identity, the type and status the picker's rules used, price and tax for the line it adds. */
export type PickerProduct = {
  id: string
  sku: string
  name: string
  type: ProductType
  lifecycleStatus: ProductLifecycleStatus
  taxCategory: TaxCategory
  salesPriceBase: string | null
  salePriceBase: string | null
  salesPriceTaxInclusive: boolean
  imageUrl: string | null
  /** The product is a gift card: its order line starts on the No VAT rate. */
  giftCard?: boolean
  /** The product's "When out of stock" answer: true = "Continue selling". */
  oversellAllowed?: boolean
}

export type PickerSearchResult = {
  products: PickerProduct[]
  /** Stock per warehouse for exactly these products (never the whole catalogue). */
  stockLevels: StockLevelMap
  /** Weighted-average remaining cost per product; null when the role may not see unit costs. */
  avgCogs: Record<string, number> | null
}

const PICKER_SELECT = {
  id: true,
  sku: true,
  name: true,
  type: true,
  lifecycleStatus: true,
  taxCategory: true,
  oversellAllowed: true,
  salesPriceBase: true,
  salePriceBase: true,
  salesPriceTaxInclusive: true,
  giftCard: true,
  imageUrl: true,
  parent: { select: { imageUrl: true } },
} as const

type PickerRow = {
  id: string; sku: string; name: string; type: ProductType; lifecycleStatus: ProductLifecycleStatus; taxCategory: TaxCategory
  salesPriceBase: { toString(): string } | null; salePriceBase: { toString(): string } | null; salesPriceTaxInclusive: boolean
  giftCard: boolean | null; oversellAllowed: boolean; imageUrl: string | null; parent: { imageUrl: string | null } | null
}

/** Prices are the inventory.prices roles' data, exactly as in listProducts: every other role gets null (the price fields are not even selected into the result). */
function toPickerProduct(row: PickerRow, canSeePrices: boolean): PickerProduct {
  return {
    id: row.id,
    sku: row.sku,
    name: row.name,
    type: row.type,
    lifecycleStatus: row.lifecycleStatus,
    taxCategory: row.taxCategory,
    salesPriceBase: canSeePrices ? row.salesPriceBase?.toString() ?? null : null,
    salePriceBase: canSeePrices ? row.salePriceBase?.toString() ?? null : null,
    salesPriceTaxInclusive: row.salesPriceTaxInclusive,
    imageUrl: row.imageUrl ?? row.parent?.imageUrl ?? null,
    ...(row.giftCard === true ? { giftCard: true } : {}),
    oversellAllowed: row.oversellAllowed,
  }
}

async function withPickerData(products: PickerProduct[]): Promise<PickerSearchResult> {
  const ids = products.map((p) => p.id)
  const [stockLevels, avgCogs] = await Promise.all([
    getScopedStockLevelMap({ productIds: ids }),
    getAvgCogsMap(ids),
  ])
  return { products, stockLevels, avgCogs }
}

/**
 * Server-side product search for every picker: SKU, name, barcode (GTIN) or MPN, case-insensitive, the picker's own type and
 * status rules, at most PICKER_SEARCH_LIMIT rows. A SKU that starts with the query (or a scanned barcode) comes first. The
 * stock levels and unit costs come back for the matches only.
 */
export async function searchPickerProducts(input: {
  query: string
  profile: ProductPickerProfile
  limit?: number
  /** Products this picker must not offer (the ones already on the document, a kit itself). Left out before the cap, so they never crowd out other matches. */
  excludeIds?: string[]
}): Promise<PickerSearchResult> {
  const session = await requireInternalUser()
  const canSeePrices = hasPermission(session.user.role, 'inventory.prices')
  if (!isPickerProfile(input.profile)) throw new Error('Unknown product picker')
  const query = typeof input.query === 'string' ? input.query : ''
  if (pickerQueryTokens(query).length === 0) return { products: [], stockLevels: {}, avgCogs: null }
  const limit = Math.min(PICKER_SEARCH_LIMIT, Math.max(1, Math.floor(Number(input.limit) || PICKER_SEARCH_LIMIT)))

  const excludeIds = pickerExcludedIds(input.excludeIds)

  const best = await db.product.findMany({
    where: { AND: [buildPickerBestMatchWhere(input.profile, query), { id: { notIn: excludeIds } }] },
    select: PICKER_SELECT,
    orderBy: [{ name: 'asc' }, { sku: 'asc' }, { id: 'asc' }],
    take: limit,
  })
  const rows: PickerRow[] = [...best]
  if (rows.length < limit) {
    const rest = await db.product.findMany({
      where: { AND: [buildPickerSearchWhere(input.profile, query), { id: { notIn: [...excludeIds, ...rows.map((r) => r.id)] } }] },
      select: PICKER_SELECT,
      orderBy: [{ name: 'asc' }, { sku: 'asc' }, { id: 'asc' }],
      take: limit - rows.length,
    })
    rows.push(...rest)
  }
  return withPickerData(rows.map((row) => toPickerProduct(row, canSeePrices)))
}

/**
 * The products already on a document (its lines), with the same stock and cost figures a search returns, so an edit form can
 * price and tax them without the catalogue. No profile rules apply: a line keeps its product whatever the product's status is now.
 */
export async function getPickerProductsByIds(input: { ids: string[]; /** Default true. False skips the stock and cost reads for a caller that only needs the product rows. */ withFigures?: boolean }): Promise<PickerSearchResult> {
  const session = await requireInternalUser()
  const canSeePrices = hasPermission(session.user.role, 'inventory.prices')
  const ids = Array.from(new Set((Array.isArray(input.ids) ? input.ids : []).filter((id): id is string => typeof id === 'string' && id.length > 0)))
  if (ids.length === 0) return { products: [], stockLevels: {}, avgCogs: null }
  const rows = await db.product.findMany({ where: { id: { in: ids } }, select: PICKER_SELECT, orderBy: { sku: 'asc' } })
  const products = rows.map((row) => toPickerProduct(row, canSeePrices))
  return input.withFigures === false ? { products, stockLevels: {}, avgCogs: null } : withPickerData(products)
}
