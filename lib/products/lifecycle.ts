import type { ProductLifecycleStatus } from '@/app/generated/prisma/client'

/**
 * COMPONENT is a part that is never sold on its own. It is a Draft for selling, buying, reordering, counting, moving, kits,
 * assemblies and the shop stock push. It differs in three ways: the shop import never changes it, it is switched off in the
 * shop as an archived product is (lib/products/shop-status.ts), and the dashboard's stock alerts include it.
 * It is never archived automatically. Anything that later marks a warehouse product as archived must unmark it when a
 * product goes from Archived to Component.
 */

/** Never shown by the webshop, whatever is published: a retired product, and a part that is never sold on its own. */
export const WEBSHOP_HIDDEN_PRODUCT_STATUSES: ProductLifecycleStatus[] = ['ARCHIVED', 'COMPONENT']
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
