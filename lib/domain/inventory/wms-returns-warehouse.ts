import type { Prisma } from '@/app/generated/prisma/client'
import { isQuarantineWarehouseType, readReturnConditionCheckEnabled } from '@/lib/domain/inventory/quarantine-warehouse'

export const WMS_RETURNS_QUARANTINE_REFUSAL =
  'A quarantine warehouse cannot receive warehouse-system returns while the return condition check is on: a return at the 3PL is restocked as Sellable only.'

type Client = Pick<Prisma.TransactionClient, 'warehouse' | 'externalWmsBinding' | 'setting'>

/**
 * The returns warehouse of a binding (where its polled returns are staged and restocked by default). Refused when:
 *  - it is not an active warehouse (an unchanged, since-deactivated value may stay so the binding's other settings can still be saved);
 *  - it is a quarantine warehouse while the return condition check is on (the same rule the restock dialog applies: a 3PL return is
 *    restocked as Sellable only, never into quarantine);
 *  - it is ANOTHER ACTIVE binding's main warehouse: that warehouse's stock is mastered by its own warehouse system, so booking this binding's
 *    returns there would be counted by the wrong sync.
 * Pointing at the binding's OWN warehouse is allowed (the default, spelled out).
 */
export async function validateWmsReturnsWarehouse(
  client: Client,
  input: { returnsWarehouseId: string; bindingId: string | null; unchanged: boolean },
): Promise<string | null> {
  const warehouse = await client.warehouse.findUnique({ where: { id: input.returnsWarehouseId }, select: { active: true, type: true } })
  if (!warehouse) return 'The returns warehouse no longer exists.'
  if (!warehouse.active && !input.unchanged) return 'The returns warehouse must be an active warehouse.'
  if (isQuarantineWarehouseType(warehouse.type) && await readReturnConditionCheckEnabled(client)) return WMS_RETURNS_QUARANTINE_REFUSAL
  const other = await client.externalWmsBinding.findFirst({
    where: { warehouseId: input.returnsWarehouseId, active: true, ...(input.bindingId ? { id: { not: input.bindingId } } : {}) },
    select: { id: true },
  })
  if (other) return 'That warehouse is the main warehouse of another warehouse binding, whose stock is synced by its own warehouse system. Choose a warehouse that is not bound.'
  return null
}
