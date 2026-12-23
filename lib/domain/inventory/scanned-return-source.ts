/**
 * Where a returns-inbox row booked by the handheld scanner says it came from. It is not a warehouse system: the warehouse (Mintsoft) screens and
 * sync select their own connector and never see these rows.
 */
export const SCANNED_RETURN_CONNECTOR = 'cambridge-scan'

/** Every row of one scan is `<requestId>:<productId>`. */
export const scannedReturnIdPrefix = (requestId: string) => `${requestId}:`
