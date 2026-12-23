import { toDecimal } from '@/lib/domain/math/decimal'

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

/** A product may come in several lines, one per reason; lines with the same product AND reason are one. */
export function mergeSameReason<T extends { productId: string; qty: number; reasonId: string }>(lines: T[]): T[] {
  const merged = new Map<string, T>()
  for (const line of lines) {
    const key = scannedReturnLineKey(line.productId, line.reasonId)
    const known = merged.get(key)
    merged.set(key, known ? { ...known, qty: toDecimal(known.qty).add(toDecimal(line.qty)).toNumber() } : line)
  }
  return [...merged.values()]
}
