import type { Prisma } from '@/app/generated/prisma/client'
import { isQuarantineWarehouseType, readReturnConditionCheckEnabled } from '@/lib/domain/inventory/quarantine-warehouse'

export const WMS_RETURNS_QUARANTINE_REFUSAL =
  'A quarantine warehouse cannot receive warehouse-system returns while the return condition check is on: a return at the 3PL is restocked as Sellable only.'

export const WMS_RETURNS_FLAGGED_REFUSAL =
  'A returns warehouse must not be available for sale or synced to the store: a returned unit booked there would be offered for sale or pushed to the shop before it is checked. Clear those flags on the warehouse first, or choose a warehouse that is not for sale.'

export const WMS_BINDING_IS_RETURNS_WAREHOUSE_REFUSAL =
  "That warehouse is another warehouse binding's returns warehouse (Returns go to). A warehouse that is synced by a warehouse system cannot also be a returns warehouse. Choose a different warehouse, or change the other binding's Returns go to first."

type Client = Pick<Prisma.TransactionClient, 'warehouse' | 'externalWmsBinding' | 'setting'>

/**
 * The returns warehouse of a binding (where its polled returns are staged and restocked by default). Refused when:
 *  - it is not an active warehouse (an unchanged, since-deactivated value may stay so the binding's other settings can still be saved);
 *  - it is available for sale or synced to the store (a returned unit must not be offered or pushed before it is checked; the binding's own
 *    warehouse, the default, is excepted, and an unchanged, already-saved value may stay);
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
  const warehouse = await client.warehouse.findUnique({ where: { id: input.returnsWarehouseId }, select: { active: true, type: true, availableForSale: true, syncToStore: true } })
  if (!warehouse) return 'The returns warehouse no longer exists.'
  if (!warehouse.active && !input.unchanged) return 'The returns warehouse must be an active warehouse.'
  if ((warehouse.availableForSale || warehouse.syncToStore) && !input.unchanged && !(await isOwnBindingWarehouse(client, input))) return WMS_RETURNS_FLAGGED_REFUSAL
  if (isQuarantineWarehouseType(warehouse.type) && await readReturnConditionCheckEnabled(client)) return WMS_RETURNS_QUARANTINE_REFUSAL
  const other = await client.externalWmsBinding.findFirst({
    where: { warehouseId: input.returnsWarehouseId, active: true, ...(input.bindingId ? { id: { not: input.bindingId } } : {}) },
    select: { id: true },
  })
  if (other) return 'That warehouse is the main warehouse of another warehouse binding, whose stock is synced by its own warehouse system. Choose a warehouse that is not bound.'
  return null
}

async function isOwnBindingWarehouse(client: Client, input: { returnsWarehouseId: string; bindingId: string | null }): Promise<boolean> {
  if (!input.bindingId) return false
  return (await client.externalWmsBinding.count({ where: { id: input.bindingId, warehouseId: input.returnsWarehouseId } })) > 0
}

/**
 * The other direction of the check above: is this warehouse ANOTHER binding's returns warehouse? A binding's main warehouse is stock-synced by its
 * warehouse system, so it cannot also receive another binding's returns (that sync would not count them). Used when a binding is saved or
 * (re)activated with this `warehouseId`. Only ACTIVE bindings count: an inactive binding's returns warehouse is not in use.
 */
export async function isAnotherBindingsReturnsWarehouse(client: Client, warehouseId: string, bindingId: string | null): Promise<boolean> {
  const other = await client.externalWmsBinding.findFirst({
    where: { returnsWarehouseId: warehouseId, active: true, ...(bindingId ? { id: { not: bindingId } } : {}) },
    select: { id: true },
  })
  return other != null
}

/** The refusal shown when re-activating a binding whose kept returns warehouse is no longer valid (a deactivated binding's Returns go to cannot be edited, so the fix is on the warehouse or the other binding). */
export function reactivationReturnsWarehouseRefusal(refusal: string): string {
  return `This binding cannot be re-activated: its Returns go to warehouse is no longer valid. ${refusal} A deactivated binding's Returns go to cannot be edited: fix the cause on the warehouse itself (or on the other binding) and re-activate the binding again.`
}
