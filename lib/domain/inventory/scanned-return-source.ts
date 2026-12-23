/**
 * Where a returns-inbox row booked by the handheld scanner says it came from. It is not a warehouse system: the warehouse system's screens and sync
 * select their own connector and never see these rows.
 */
export const SCANNED_RETURN_CONNECTOR = 'cambridge-scan'

/** Every row of one scan starts with `<requestId>:`. */
export const scannedReturnIdPrefix = (requestId: string) => `${requestId}:`

/** What tells the rows of one request apart: one per product and reason. */
export function scannedReturnLineKey(productId: string, reasonId: string): string {
  return `${productId}:${reasonId}`
}
