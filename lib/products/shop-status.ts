/**
 * A product that is Archived or a Component in IMS is switched off in the shop, and switched on again when it becomes Active
 * ONLY if IMS had switched it off. One that the shop later shows as published is switched off again (up to
 * {@link SWITCH_OFF_WRITES_PER_DAY} writes a day). Status only: never name, price, barcode or content, and independent of the
 * product sync direction.
 *
 * A product without a parent is judged by the status it shows. A variation is switched off when its OWN Archived or Component
 * status is the one it shows (effectiveStatus): own Archived under any parent, own Component under an Active, End of life or
 * Component parent. A status that shows only because of the parent sends nothing (the shop product is handled through the
 * parent), and a variation is switched on again only under an Active parent. End of life and Draft send nothing. A product
 * the shop does not have is never created there.
 *
 * Every writer of a status calls {@link queueShopStatusSync} on its transaction, and {@link kickShopStatusSync} after the
 * commit. The connector's job (WooCommerce: sync/product-status-jobs.ts) re-reads all of this before it sends.
 */
import type { Prisma, ProductLifecycleStatus } from '@/app/generated/prisma/client'
import { effectiveStatus } from '@/lib/products/effective-status'
import { deriveLifecycleStatusFromWooStatus } from '@/lib/products/lifecycle'
import { ownStatusOf } from '@/lib/products/status-inheritance'

export type ShopStatusAction = 'hide' | 'show'

/**
 * How many status writes of one product (made, or given up) in 24 hours stop IMS undoing a publication. Without a bound,
 * something that publishes the product after every write of ours would keep the two systems writing for ever.
 */
export const SWITCH_OFF_WRITES_PER_DAY = 3

export function wantedShopStatus(product: {
  isVariation: boolean
  own: ProductLifecycleStatus
  shown: ProductLifecycleStatus
  parentShown: ProductLifecycleStatus | null
  hiddenByIms: boolean
}): ShopStatusAction | null {
  const status = product.isVariation ? product.own : product.shown
  if (status === 'ARCHIVED' || status === 'COMPONENT') {
    return !product.isVariation || effectiveStatus(status, product.parentShown) === status ? 'hide' : null
  }
  if (product.isVariation && product.parentShown !== 'ACTIVE') return null
  return status === 'ACTIVE' && product.hiddenByIms ? 'show' : null
}

export const SHOP_STATUS_SELECT = {
  id: true,
  sku: true,
  parentId: true,
  lifecycleStatus: true,
  ownLifecycleStatus: true,
  externalProductId: true,
  shopHiddenByImsAt: true,
  shopWriteUnconfirmedAt: true,
  parent: { select: { sku: true, lifecycleStatus: true, externalProductId: true } },
} satisfies Prisma.ProductSelect

/**
 * How long a status write whose answer never came may still take effect in the shop. Longer than the attempt deadline and
 * the drain lease, so a write given up on, or left by a worker that died, is not assumed lost while it could be running.
 */
export const SHOP_WRITE_SETTLE_MS = 15 * 60_000

/** Milliseconds until an unconfirmed write can no longer arrive; 0 when there is none. */
export function shopWriteUnsettledMs(unconfirmedAt: Date | null | undefined): number {
  return unconfirmedAt ? Math.max(0, unconfirmedAt.getTime() + SHOP_WRITE_SETTLE_MS - Date.now()) : 0
}

export type ShopStatusRow = Prisma.ProductGetPayload<{ select: typeof SHOP_STATUS_SELECT }>

export function wantedShopStatusOfRow(row: ShopStatusRow): ShopStatusAction | null {
  return wantedShopStatus({
    isVariation: row.parentId !== null,
    own: ownStatusOf(row),
    shown: row.lifecycleStatus,
    parentShown: row.parent?.lifecycleStatus ?? null,
    hiddenByIms: row.shopHiddenByImsAt !== null,
  })
}

/**
 * Queue the shop write owed by the named products, whose status has just been written on `tx`, and by their variations.
 * Returns the ids queued, for {@link kickShopStatusSync}. Call only for a product whose own or shown status changed: an
 * unrelated edit must not override a status somebody has since set in the shop.
 * `except` names products that are not queued even as a variation of a named one.
 */
export async function queueShopStatusSync(tx: Prisma.TransactionClient, productIds: readonly string[], except?: ReadonlySet<string>): Promise<string[]> {
  if (productIds.length === 0) return []
  const rows = await tx.product.findMany({
    where: { OR: [{ id: { in: [...productIds] } }, { parentId: { in: [...productIds] } }] },
    select: SHOP_STATUS_SELECT,
  })
  const wanted = rows.filter((row) => !except?.has(row.id) && wantedShopStatusOfRow(row) !== null)
  if (wanted.length === 0) return []
  // No shop address: there is no shop to switch anything off in.
  const shop = await tx.setting.findUnique({ where: { key: 'wc_url' }, select: { value: true } })
  if (!shop?.value) return []
  // Loaded here: the shop facade is not needed by the readers of this module.
  const { scheduleShoppingProductStatusPush } = await import('@/lib/shopping')
  const queued: string[] = []
  for (const row of wanted) {
    if (await scheduleShoppingProductStatusPush(tx, row.id)) queued.push(row.id)
  }
  return queued
}

/** One attempt straight after the commit, not awaited. A failure here is nothing lost: the job is queued and the cron takes it. */
export async function kickShopStatusSync(queuedIds: readonly string[]): Promise<void> {
  if (queuedIds.length === 0) return
  try {
    const { processShoppingProductStatusPushes } = await import('@/lib/shopping')
    void processShoppingProductStatusPushes({ productIds: [...queuedIds], limit: 10 }).catch((error) => console.error(error))
  } catch (error) {
    console.error(error)
  }
}

/**
 * The OWN status of an existing product after a shop import, and the end of IMS's claim on a shop status that was changed in
 * the shop. Call with the product's row locked, passing the marks read under that lock (`lockOwnStatuses`).
 *
 *  - A delivery not newer than IMS's last status write says nothing about the status (it may be the state before the write).
 *  - A shop product still switched off because IMS switched it off is not a "Draft" set in the shop.
 *  - An Archived product or a Component read as published is added to `publishedWhileOff`: the caller queues the switch-off
 *    again with {@link queueShopStatusSync} on the same transaction. The draft IMS itself sets reads as draft, so it queues nothing.
 */
export async function ownStatusFromShop(
  tx: Prisma.TransactionClient,
  productId: string,
  shop: { shopStatus: string; modifiedGmt?: string | null; own: ProductLifecycleStatus; isVariation: boolean },
  row: { shopHiddenByImsAt: Date | null; shopStatusWrittenAt: Date | null; shopWriteUnconfirmedAt: Date | null } | undefined,
  publishedWhileOff: Set<string>,
): Promise<ProductLifecycleStatus> {
  const modified = shopTime(shop.modifiedGmt)
  if (row?.shopStatusWrittenAt && modified && modified.getTime() <= row.shopStatusWrittenAt.getTime()) return shop.own
  if ((shop.own === 'ARCHIVED' || shop.own === 'COMPONENT') && shop.shopStatus === 'publish') publishedWhileOff.add(productId)
  if (row?.shopHiddenByImsAt) {
    if (shop.shopStatus === (shop.isVariation ? 'private' : 'draft')) return shop.own
    // A write that may still arrive keeps the claim, or nothing would undo it.
    if (shopWriteUnsettledMs(row.shopWriteUnconfirmedAt) === 0) await tx.product.update({ where: { id: productId }, data: { shopHiddenByImsAt: null } })
  }
  return deriveLifecycleStatusFromWooStatus(shop.shopStatus, shop.own)
}

/** A shop `date_modified_gmt` (UTC without a zone) as a date, or null. */
export function shopTime(value: string | null | undefined): Date | null {
  if (!value) return null
  const date = new Date(/(Z|[+-]\d\d:\d\d)$/.test(value) ? value : `${value}Z`)
  return Number.isNaN(date.getTime()) ? null : date
}
