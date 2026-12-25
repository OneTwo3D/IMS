import { db } from '@/lib/db'
import { getGoodsInWarehouse } from '@/lib/domain/inventory/goods-in-warehouse'
import { returnsOnlyWarehouseIds } from '@/lib/domain/inventory/quarantine-warehouse'

/**
 * Where the arrival of a customer return may be booked by hand: the active returns-only warehouses that an active warehouse binding names
 * (Returns go to), and the goods-in warehouse. Read again by the booking itself, so a stale dialog cannot choose anything else.
 */

export type ArrivalWarehouse = { id: string; code: string; name: string; kind: 'returns' | 'goods_in' }

export async function listArrivalWarehouses(): Promise<ArrivalWarehouse[]> {
  const bindings = await db.externalWmsBinding.findMany({ where: { active: true, returnsWarehouseId: { not: null } }, select: { returnsWarehouseId: true } })
  const returnsOnly = await returnsOnlyWarehouseIds(db, bindings.map((binding) => binding.returnsWarehouseId))
  const returns = await db.warehouse.findMany({
    where: { id: { in: [...returnsOnly] }, active: true },
    select: { id: true, code: true, name: true },
    orderBy: { code: 'asc' },
  })
  const goodsIn = await getGoodsInWarehouse()
  return [
    ...returns.map((warehouse) => ({ ...warehouse, kind: 'returns' as const })),
    ...(goodsIn && !returnsOnly.has(goodsIn.id) ? [{ ...goodsIn, kind: 'goods_in' as const }] : []),
  ]
}
