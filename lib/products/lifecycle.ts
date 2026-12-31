import type { ProductLifecycleStatus } from '@/app/generated/prisma/client'
import { effectiveStatus } from '@/lib/products/effective-status'

/**
 * COMPONENT is a part that is never sold on its own. It is a Draft for selling, buying, reordering, counting, moving, kits,
 * assemblies and the shop stock push. It differs in three ways: the shop import never changes it, it is switched off in the
 * shop as an archived product is (lib/products/shop-status.ts), and the dashboard's stock alerts include it.
 * It is never archived automatically. The warehouse system's discontinued mark of an archived product is removed when it
 * goes from Archived to Component (lib/domain/wms/product-discontinue.ts).
 */

/** Never shown by the webshop, whatever is published: a retired product, and a part that is never sold on its own. */
export const WEBSHOP_HIDDEN_PRODUCT_STATUSES: ProductLifecycleStatus[] = ['ARCHIVED', 'COMPONENT']
/** A product's two statuses as stored: the effective one, and its own (lib/products/effective-status.ts; null or absent: the same). */
export type ProductStatuses = { lifecycleStatus: string; ownLifecycleStatus?: string | null } // ProductLifecycleStatus values; a frozen fact holds them as text
export type WebshopStatus = {
  /** Both may be sold. */
  sold: boolean
  /** One of them is never shown by the webshop: the effective one where both are. */
  hidden: 'ARCHIVED' | 'COMPONENT' | null
  /** One of them is Component: it gets no publication. */
  component: boolean
  /** The own status, where it alone stands in the way of selling or showing. */
  ownBlocks: 'DRAFT' | 'ARCHIVED' | 'COMPONENT' | null
}

/**
 * WHAT THE WEBSHOP MAKES OF A PRODUCT'S STATUSES, the one answer for the cart, what is shown, publication, the import and translation. It is the
 * status the IMS shows (`effectiveStatus`, the one rule), with one thing more: a variation set to Component under a Draft or Archived parent shows
 * the parent's status and is still a part, never shown and never sold.
 *
 * The rule is applied to what is stored once more: it changes nothing on a row saved under it, and reads a row saved before the own status could
 * win (scripts/rederive-variation-statuses.ts not yet run) the same way.
 */
export function webshopStatus(product: ProductStatuses): WebshopStatus {
  const stored = product.lifecycleStatus as ProductLifecycleStatus
  const own = (product.ownLifecycleStatus ?? product.lifecycleStatus) as ProductLifecycleStatus
  const status = effectiveStatus(own, stored)
  const hides = (value: ProductLifecycleStatus) => (WEBSHOP_HIDDEN_PRODUCT_STATUSES.includes(value) ? (value as 'ARCHIVED' | 'COMPONENT') : null)
  const component = status === 'COMPONENT' || own === 'COMPONENT'
  const sold = isSellableProductStatus(status)
  const hidden = hides(status) ?? (component ? 'COMPONENT' : null)
  const ownBlocks = (isSellableProductStatus(stored) && !sold) || (hides(stored) === null && hidden !== null)
  return { sold, hidden, component, ownBlocks: ownBlocks ? (own as 'DRAFT' | 'ARCHIVED' | 'COMPONENT') : null }
}

/** The products neither of whose statuses is hidden, as a condition on their rows. */
export const WEBSHOP_STATUS_NOT_HIDDEN = {
  lifecycleStatus: { notIn: WEBSHOP_HIDDEN_PRODUCT_STATUSES },
  AND: [{ OR: [{ ownLifecycleStatus: null }, { ownLifecycleStatus: { notIn: WEBSHOP_HIDDEN_PRODUCT_STATUSES } }] }],
}

export const SELLABLE_PRODUCT_STATUSES: ProductLifecycleStatus[] = ['ACTIVE', 'EOL']
export const PURCHASABLE_PRODUCT_STATUSES: ProductLifecycleStatus[] = ['ACTIVE', 'DRAFT', 'COMPONENT']
export const REORDER_ELIGIBLE_PRODUCT_STATUSES: ProductLifecycleStatus[] = ['ACTIVE', 'DRAFT', 'COMPONENT']
export const OPERATIONAL_PRODUCT_STATUSES: ProductLifecycleStatus[] = ['DRAFT', 'ACTIVE', 'EOL', 'COMPONENT']
/** The statuses a product may have to be used IN a kit or assembly (not the status COMPONENT alone). */
export const COMPONENT_PRODUCT_STATUSES: ProductLifecycleStatus[] = ['DRAFT', 'ACTIVE', 'EOL', 'COMPONENT']
export const WOO_STOCK_SYNC_PRODUCT_STATUSES: ProductLifecycleStatus[] = ['DRAFT', 'ACTIVE', 'EOL', 'ARCHIVED', 'COMPONENT']

export function isSellableProductStatus(status: ProductLifecycleStatus): boolean {
  return status === 'ACTIVE' || status === 'EOL'
}

export function isPurchasableProductStatus(status: ProductLifecycleStatus): boolean {
  return status === 'ACTIVE' || status === 'DRAFT' || status === 'COMPONENT'
}

export function isReorderEligibleProductStatus(status: ProductLifecycleStatus): boolean {
  return status === 'ACTIVE' || status === 'DRAFT' || status === 'COMPONENT'
}

export function isOperationalProductStatus(status: ProductLifecycleStatus): boolean {
  return status !== 'ARCHIVED'
}

export function isComponentEligibleProductStatus(status: ProductLifecycleStatus): boolean {
  return status !== 'ARCHIVED'
}

export function shouldSyncStockToWoo(status: ProductLifecycleStatus): boolean {
  return status === 'ACTIVE' || status === 'EOL' || status === 'ARCHIVED'
}

export function shouldForceWooDraft(status: ProductLifecycleStatus): boolean {
  return status === 'DRAFT' || status === 'ARCHIVED' || status === 'COMPONENT'
}

export function shouldForceWooZeroStock(status: ProductLifecycleStatus): boolean {
  return status === 'ARCHIVED'
}

export function deriveLifecycleStatusFromLegacyActive(active: boolean): ProductLifecycleStatus {
  return active ? 'ACTIVE' : 'EOL'
}

export function deriveLegacyActiveFromLifecycleStatus(status: ProductLifecycleStatus): boolean {
  return status !== 'ARCHIVED'
}

/**
 * The OWN status after a shop import. `currentStatus` is the product's own status, never one inherited from a parent.
 * End of life, Archived and Component are set in IMS and the shop never learns of them as such (it only knows publish, draft
 * and private), so they stay until changed in IMS. Draft and Active follow the shop.
 */
export function deriveLifecycleStatusFromWooStatus(
  externalStatus: string,
  currentStatus?: ProductLifecycleStatus | null,
): ProductLifecycleStatus {
  if (currentStatus === 'ARCHIVED') return 'ARCHIVED'
  if (currentStatus === 'EOL') return 'EOL'
  if (currentStatus === 'COMPONENT') return 'COMPONENT'
  return externalStatus === 'publish' ? 'ACTIVE' : 'DRAFT'
}

/** The dashboard's low-stock and out-of-stock counts. */
export function countsForStockAlerts(status: ProductLifecycleStatus): boolean {
  return status === 'ACTIVE' || status === 'COMPONENT'
}
