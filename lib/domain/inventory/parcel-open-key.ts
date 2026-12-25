/** The value of `stock_transfers.parcelOpenKey`: the unique index on it allows one open scanner parcel per warehouse pair. */
export function parcelOpenKey(fromWarehouseId: string, toWarehouseId: string): string {
  return `${fromWarehouseId}:${toWarehouseId}`
}
