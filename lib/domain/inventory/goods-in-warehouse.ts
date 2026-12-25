import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { getSettingValue } from '@/lib/settings-store'

/**
 * The goods-in warehouse: where received stock waits until it is sorted onto its shelf or restock/quarantine warehouse.
 * Held in the `settings` table under GOODS_IN_WAREHOUSE_KEY and written only by saveGoodsInWarehouse (app/actions/goods-in.ts).
 */
export const GOODS_IN_WAREHOUSE_KEY = 'goods_in_warehouse_id'

export type GoodsInWarehouse = { id: string; code: string; name: string }

export type GoodsInWarehouseStatus = {
  /** The configured warehouse when it is still suitable; null when none is set or it needs fixing. */
  warehouse: GoodsInWarehouse | null
  /** Why the configured warehouse is no longer suitable (naming what to change); null when none is set or it is fine. */
  problem: string | null
  /** The configured warehouse id as saved, suitable or not (so settings can show it). */
  configuredId: string | null
}

/**
 * The configured goods-in warehouse, revalidated on every read: it was valid when saved, but a later warehouse edit (or a 3PL binding) can
 * make it sellable, store-synced, inactive or WMS-bound. An unsuitable one is reported as a problem, never used.
 */
export async function getGoodsInWarehouseStatus(): Promise<GoodsInWarehouseStatus> {
  const id = await getSettingValue(GOODS_IN_WAREHOUSE_KEY)
  if (!id) return { warehouse: null, problem: null, configuredId: null }
  const warehouse = await db.warehouse.findUnique({ where: { id }, select: { id: true, code: true, name: true } })
  if (!warehouse) return { warehouse: null, problem: null, configuredId: null }
  const problem = await validateGoodsInWarehouse(db, id)
  if (problem) {
    return { warehouse: null, problem: `The goods-in warehouse ${warehouse.code} is no longer suitable. ${problem} Then choose it again under Settings → Inventory → Goods-in warehouse.`, configuredId: id }
  }
  return { warehouse, problem: null, configuredId: id }
}

/** The configured goods-in warehouse, or null when none is set or the chosen one is missing or no longer suitable. */
export async function getGoodsInWarehouse(): Promise<GoodsInWarehouse | null> {
  return (await getGoodsInWarehouseStatus()).warehouse
}

/**
 * Null when a warehouse edit may go ahead. Refuses turning on availableForSale or syncToStore, turning off availableForPurchaseOrders or
 * active, or (via the optional flag) making it 3PL-run, for the warehouse currently set as goods-in: the user must choose another goods-in
 * warehouse first.
 */
export async function goodsInWarehouseEditRefusal(
  client: Pick<Prisma.TransactionClient, 'setting'>,
  warehouseId: string,
  next: { code: string; active?: boolean; availableForSale?: boolean; syncToStore?: boolean; availableForPurchaseOrders?: boolean; wmsBound?: boolean },
): Promise<string | null> {
  const current = await client.setting.findUnique({ where: { key: GOODS_IN_WAREHOUSE_KEY }, select: { value: true } })
  if (current?.value !== warehouseId) return null
  const reasons: string[] = []
  if (next.availableForSale) reasons.push('available for sale')
  if (next.syncToStore) reasons.push('synced to the store')
  if (next.active === false) reasons.push('inactive')
  if (next.availableForPurchaseOrders === false) reasons.push('unable to receive purchase orders')
  if (next.wmsBound) reasons.push('run by the 3PL')
  if (reasons.length === 0) return null
  return `${next.code} is the goods-in warehouse, so it cannot be made ${reasons.join(' or ')}. Choose another goods-in warehouse first under Settings → Inventory → Goods-in warehouse, then save this change.`
}

/**
 * Null when this warehouse can be the goods-in warehouse; otherwise the reason, naming the setting to change. Goods-in stock must not be
 * sellable (it is not sorted yet), must be a valid purchase-order destination (goods are received there), and must not be run by a 3PL
 * (the one-step move is IMS-only).
 */
export async function validateGoodsInWarehouse(
  client: Pick<Prisma.TransactionClient, 'warehouse' | 'externalWmsBinding'>,
  warehouseId: string,
): Promise<string | null> {
  const warehouse = await client.warehouse.findUnique({
    where: { id: warehouseId },
    select: { code: true, active: true, availableForSale: true, syncToStore: true, availableForPurchaseOrders: true },
  })
  if (!warehouse) return 'That warehouse does not exist.'
  if (!warehouse.active) return `${warehouse.code} is inactive. Turn it on in Settings → Inventory → Warehouses, or choose another warehouse.`
  if (warehouse.availableForSale) {
    return `${warehouse.code} is available for sale, so unsorted stock would be sold. Untick "Available for sale" on it in Settings → Inventory → Warehouses, or choose another warehouse.`
  }
  if (warehouse.syncToStore) {
    return `${warehouse.code} is synced to the store, so unsorted stock would be pushed to WooCommerce. Untick "Sync to store" on it in Settings → Inventory → Warehouses, or choose another warehouse.`
  }
  if (!warehouse.availableForPurchaseOrders) {
    return `${warehouse.code} cannot receive purchase orders. Tick "Available for purchase orders" on it in Settings → Inventory → Warehouses, or choose another warehouse.`
  }
  const binding = await client.externalWmsBinding.findFirst({
    where: { active: true, OR: [{ warehouseId }, { returnsWarehouseId: warehouseId }] },
    select: { id: true },
  })
  if (binding) return `${warehouse.code} is run by the 3PL, so stock cannot be moved out of it in one step. Choose a warehouse that IMS manages itself.`
  return null
}
