/**
 * What a supplier's quote must say about the lines of the order, shared by the portal form and submitSupplierQuote (which enforces it
 * under the order lock). A quote rewrites the buyer's unit costs, so it must name every line exactly once, each with a price above 0
 * unless the supplier states that the line is free of charge: a forgotten price must never overwrite a cost with 0.00.
 */
export type QuotableOrderLine = { id: string; label: string }

export type QuotedLine = {
  lineId: string
  /** null = no price entered yet (the form); the server's payload always carries a number. */
  unitPrice: number | null
  freeOfCharge?: boolean
}

/** Unit costs are stored to 6 decimal places: a price that rounds to 0 there is a zero price. */
const SMALLEST_UNIT_PRICE = 0.0000005

export const NOTHING_TO_QUOTE_MESSAGE = 'This request has no items to quote. Contact the buyer.'

/** The reason the quote is refused, or null when it covers the order. */
export function supplierQuoteLinesRefusal(
  orderLines: ReadonlyArray<QuotableOrderLine>,
  quoted: ReadonlyArray<QuotedLine>,
): string | null {
  if (orderLines.length === 0) return NOTHING_TO_QUOTE_MESSAGE
  const byId = new Map(orderLines.map((line) => [line.id, line]))
  const seen = new Set<string>()
  for (const line of quoted) {
    const orderLine = byId.get(line.lineId)
    if (!orderLine) return 'The quote contains an item that is not on this request. Reload the page and try again.'
    if (seen.has(line.lineId)) return `${orderLine.label} is quoted more than once. Quote every item exactly once.`
    seen.add(line.lineId)
  }
  const missing = orderLines.filter((line) => !seen.has(line.id))
  if (missing.length > 0) return `Every item must be quoted. Missing: ${missing.map((line) => line.label).join(', ')}.`
  for (const line of quoted) {
    const label = byId.get(line.lineId)!.label
    const hasPrice = line.unitPrice !== null && line.unitPrice >= SMALLEST_UNIT_PRICE
    if (line.freeOfCharge) {
      if (line.unitPrice !== null && line.unitPrice !== 0) return `${label} is marked free of charge but has a price. Remove the price or untick "Free of charge".`
    } else if (!hasPrice) {
      return `Enter a unit price for ${label}, or tick "Free of charge" if you are supplying it at no cost.`
    }
  }
  return null
}
