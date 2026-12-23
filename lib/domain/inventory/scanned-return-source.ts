/**
 * Where a returns-inbox row booked by the handheld scanner says it came from. It is not a warehouse system: the warehouse system's screens and sync
 * select their own connector and never see these rows.
 */
export const SCANNED_RETURN_CONNECTOR = 'cambridge-scan'

/**
 * A return whose arrival an operator books by hand (Book arrival): the same booking as a scan, under its own value so the two are told apart.
 */
export const MANUAL_ARRIVAL_CONNECTOR = 'manual-arrival'

/** Every connector value under which a request id books returns-inbox rows of its own. */
export const RETURN_BOOKING_CONNECTORS = [SCANNED_RETURN_CONNECTOR, MANUAL_ARRIVAL_CONNECTOR]

/** Every row of one scan or booked arrival starts with `<requestId>:`. */
export const scannedReturnIdPrefix = (requestId: string) => `${requestId}:`

/** What tells the rows of one request apart: one per product and reason. */
export function scannedReturnLineKey(productId: string, reasonId: string): string {
  return `${productId}:${reasonId}`
}
