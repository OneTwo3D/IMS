import { isQuarantineWarehouseType } from '@/lib/domain/inventory/quarantine-warehouse-type'

/** The warehouses the returns-inbox restock dialog offers, as a pure function (so the dialog and its test share one rule). */
export type RestockWarehouseCandidate = { id: string; code: string; type: string | null; active: boolean }

export function restockWarehouseOptions<T extends RestockWarehouseCandidate>(
  warehouses: readonly T[],
  params: { conditionCheck: boolean; condition: '' | 'SELLABLE' | 'UNSELLABLE'; returnsOnly: boolean },
): T[] {
  const active = warehouses.filter((warehouse) => warehouse.active)
  if (!params.conditionCheck) return active
  // An Unsellable return staged in a returns-only warehouse goes to quarantine; everything else keeps the ordinary (non-quarantine) list.
  if (params.condition === 'UNSELLABLE' && params.returnsOnly) return active.filter((warehouse) => isQuarantineWarehouseType(warehouse.type))
  return active.filter((warehouse) => !isQuarantineWarehouseType(warehouse.type))
}

/** The selected warehouse id, kept when it is still offered, else the item's own warehouse when offered, else the first option, else ''. */
export function resolveRestockWarehouseId(options: readonly RestockWarehouseCandidate[], currentId: string, preferredCode: string | null): string {
  if (options.some((warehouse) => warehouse.id === currentId)) return currentId
  return (preferredCode ? options.find((warehouse) => warehouse.code === preferredCode) : undefined)?.id ?? options[0]?.id ?? ''
}

/**
 * The warehouse the dialog preselects when it opens. The condition is not chosen yet, so only the warehouses the server would accept for an
 * ordinary (not returns-only) return are candidates: the one the return is staged in when offered, else the first offered. With the condition
 * check on this never lands on a quarantine warehouse (the server refuses a Sellable or still-unchosen condition there).
 */
export function initialRestockWarehouseId<T extends RestockWarehouseCandidate>(
  warehouses: readonly T[],
  params: { conditionCheck: boolean; itemWarehouseCode: string | null },
): string {
  const options = restockWarehouseOptions(warehouses, { conditionCheck: params.conditionCheck, condition: '', returnsOnly: false })
  return resolveRestockWarehouseId(options, '', params.itemWarehouseCode)
}
