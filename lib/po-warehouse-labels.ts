/** Display label for a receipt/return line's warehouse: the name, or the id when the warehouse no longer exists. */
export function warehouseLabel(
  warehouseId: string | null,
  namesById: ReadonlyMap<string, string>,
): string | null {
  if (!warehouseId) return null
  return namesById.get(warehouseId) ?? warehouseId
}
