import type { QuoteFacts, QuoteLine } from './types'

/**
 * The lines that are virtual goods (gift cards, downloads): never shipped and never across a border, so they take no part in the customs value, the
 * duty request, the flat customs fees or the choice of the shipping's VAT rate. A product not known to be virtual (null) counts as physical.
 */
export function virtualLines(facts: QuoteFacts): (line: Pick<QuoteLine, 'productId'>) => boolean {
  const ids = new Set((facts.products ?? []).filter((product) => product.virtual === true).map((product) => product.productId))
  return (line) => ids.has(line.productId)
}
