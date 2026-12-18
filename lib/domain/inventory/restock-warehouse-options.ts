/** The warehouses the returns-inbox restock dialog offers, as a pure function (so the dialog and its test share one rule). */
export type RestockWarehouseCandidate = { id: string; code: string; type: string | null; active: boolean }

export function restockWarehouseOptions<T extends RestockWarehouseCandidate>(
  warehouses: readonly T[],
  params: { conditionCheck: boolean; condition: '' | 'SELLABLE' | 'UNSELLABLE'; returnsOnly: boolean },
): T[] {
  const active = warehouses.filter((warehouse) => warehouse.active)
  if (!params.conditionCheck) return active
  // An Unsellable return staged in a returns-only warehouse goes to quarantine; everything else keeps the ordinary (non-quarantine) list.
  if (params.condition === 'UNSELLABLE' && params.returnsOnly) return active.filter((warehouse) => warehouse.type === 'QUARANTINE')
  return active.filter((warehouse) => warehouse.type !== 'QUARANTINE')
}

/** The selected warehouse id, kept when it is still offered, else the item's own warehouse when offered, else the first option, else ''. */
export function resolveRestockWarehouseId(options: readonly RestockWarehouseCandidate[], currentId: string, preferredCode: string | null): string {
  if (options.some((warehouse) => warehouse.id === currentId)) return currentId
  return (preferredCode ? options.find((warehouse) => warehouse.code === preferredCode) : undefined)?.id ?? options[0]?.id ?? ''
}
