import { WEBSHOP_STATUS_NOT_HIDDEN } from '@/lib/products/lifecycle'
import type { Prisma, ProductLifecycleStatus, ProductType } from '@/app/generated/prisma/client'

/**
 * The shared product-picker search: which products each picker may offer, and how a typed query matches. Pure, so the
 * server action and its tests share one definition. Every picker (stock transfers, stock adjustments, purchase orders,
 * sales orders, return exchanges, kit/BOM components) searches the catalogue on the server with one of these profiles; none of them loads the
 * whole catalogue into the browser.
 */

/** The most rows one search returns. The pickers show a short list, so a longer one only costs payload. */
export const PICKER_SEARCH_LIMIT = 20

/** The most product ids one search leaves out. Far more lines than any document holds; it only bounds what a request can send. */
export const PICKER_MAX_EXCLUDED_IDS = 2000

/** The product ids a caller asks a search to leave out, as received over the wire: strings only, no repeats, bounded. */
export function pickerExcludedIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const ids = new Set<string>()
  for (const id of value) {
    if (ids.size >= PICKER_MAX_EXCLUDED_IDS) break
    if (typeof id === 'string' && id.length > 0 && id.length <= 64) ids.add(id)
  }
  return [...ids]
}

export type ProductPickerProfile = 'stock-transfer' | 'stock-adjustment' | 'purchase-order' | 'sales-order' | 'exchange' | 'kit-component' | 'webshop-successor'

type ProfileRule = { excludeTypes: readonly ProductType[]; lifecycle: readonly ProductLifecycleStatus[] }

const STOCKED_ONLY: readonly ProductType[] = ['VARIABLE', 'NON_INVENTORY', 'KIT']
const SELLABLE: readonly ProductType[] = ['VARIABLE', 'NON_INVENTORY']

/** The rules each picker had when it filtered a preloaded list: the type exclusions and the lifecycle statuses on offer. */
export const PICKER_PROFILES: Readonly<Record<ProductPickerProfile, ProfileRule>> = {
  'stock-transfer': { excludeTypes: STOCKED_ONLY, lifecycle: ['DRAFT', 'ACTIVE', 'EOL', 'COMPONENT'] },
  'stock-adjustment': { excludeTypes: STOCKED_ONLY, lifecycle: ['DRAFT', 'ACTIVE', 'EOL', 'COMPONENT'] },
  'purchase-order': { excludeTypes: STOCKED_ONLY, lifecycle: ['ACTIVE', 'DRAFT', 'COMPONENT'] },
  'sales-order': { excludeTypes: SELLABLE, lifecycle: ['ACTIVE', 'EOL'] },
  exchange: { excludeTypes: SELLABLE, lifecycle: ['ACTIVE', 'EOL'] },
  // Kit and BOM components: a kit may itself be a component.
  'kit-component': { excludeTypes: SELLABLE, lifecycle: ['DRAFT', 'ACTIVE', 'EOL', 'COMPONENT'] },
  // The successor of a discontinued product in the webshop: any kind, a parent too.
  'webshop-successor': { excludeTypes: [], lifecycle: ['DRAFT', 'ACTIVE', 'EOL'] },
}

export function isPickerProfile(value: unknown): value is ProductPickerProfile {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PICKER_PROFILES, value)
}

const MAX_QUERY_LENGTH = 200
const MAX_TOKENS = 6

/** Whitespace-separated words of the query, lower-cased is left to the database (mode: insensitive). Empty for a blank query. */
export function pickerQueryTokens(query: string): string[] {
  return query.trim().slice(0, MAX_QUERY_LENGTH).split(/\s+/).filter(Boolean).slice(0, MAX_TOKENS)
}

/** The profile's own rules: right types, right lifecycle (so archived and discontinued products never appear). */
export function pickerProfileWhere(profile: ProductPickerProfile): Prisma.ProductWhereInput {
  const rule = PICKER_PROFILES[profile]
  return {
    type: { notIn: [...rule.excludeTypes] },
    lifecycleStatus: { in: [...rule.lifecycle] },
    // The webshop's successor is judged by the own status too (lib/products/lifecycle.ts); no other picker is.
    ...(profile === 'webshop-successor' ? { AND: WEBSHOP_STATUS_NOT_HIDDEN.AND } : {}),
  }
}

/** Every word must match the SKU, name, barcode (GTIN) or MPN, case-insensitively. */
export function buildPickerSearchWhere(profile: ProductPickerProfile, query: string): Prisma.ProductWhereInput {
  const tokens = pickerQueryTokens(query)
  return {
    AND: [
      pickerProfileWhere(profile),
      ...tokens.map((token): Prisma.ProductWhereInput => ({
        OR: [
          { sku: { contains: token, mode: 'insensitive' } },
          { name: { contains: token, mode: 'insensitive' } },
          { barcode: { contains: token, mode: 'insensitive' } },
          { mpn: { contains: token, mode: 'insensitive' } },
        ],
      })),
    ],
  }
}

/** The best matches: a SKU that starts with the whole query, or a barcode that equals it (a scanned code). Shown first. */
export function buildPickerBestMatchWhere(profile: ProductPickerProfile, query: string): Prisma.ProductWhereInput {
  const q = query.trim().slice(0, MAX_QUERY_LENGTH)
  return {
    AND: [
      pickerProfileWhere(profile),
      { OR: [{ sku: { startsWith: q, mode: 'insensitive' } }, { barcode: { equals: q, mode: 'insensitive' } }] },
    ],
  }
}
