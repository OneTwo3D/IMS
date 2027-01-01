/**
 * Which warehouses an order's units can be allocated from. One rule, read by the allocator (allocation-service.ts) and by the
 * screens that say whether free stock exists, so a screen never counts stock the allocator would not use.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { sellableWarehouseWhere } from '@/lib/domain/inventory/quarantine-warehouse'

export function allocatableWarehouseWhere(input: { isShoppingOrder: boolean; conditionCheckEnabled: boolean }): Prisma.WarehouseWhereInput {
  return {
    active: true,
    availableForSale: true,
    // A shop order ships only from warehouses whose stock the shop sells.
    ...(input.isShoppingOrder ? { syncToStore: true } : {}),
    ...sellableWarehouseWhere(input.conditionCheckEnabled),
  }
}
