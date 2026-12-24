/**
 * The one product type change that switches stock tracking: SIMPLE <-> NON_INVENTORY.
 * Free of database imports, so the product form can use it too.
 */
export type StockTrackingChange = 'start' | 'stop'

export function stockTrackingChange(from: string | null | undefined, to: string): StockTrackingChange | null {
  if (from === 'NON_INVENTORY' && to === 'SIMPLE') return 'start'
  if (from === 'SIMPLE' && to === 'NON_INVENTORY') return 'stop'
  return null
}
