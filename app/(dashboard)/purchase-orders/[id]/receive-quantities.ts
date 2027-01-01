/**
 * The quantity boxes of the Receive Goods dialog hold what the operator typed. They start EMPTY: a receipt books what was
 * counted, never the whole order by default. Import-free.
 */
export function receiveQty(text: string): number {
  const value = Number(text)
  return Number.isFinite(value) && value > 0 ? value : 0
}

export function startReceiveLines<T extends { qtyRemaining: number }>(lines: T[]): (T & { qtyText: string })[] {
  return lines.map((l) => ({ ...l, qtyText: '' }))
}

/** "Receive all remaining": every box takes its outstanding quantity. */
export function fillAllRemaining<T extends { qtyRemaining: number }>(lines: T[]): (T & { qtyText: string })[] {
  return lines.map((l) => ({ ...l, qtyText: String(l.qtyRemaining) }))
}
