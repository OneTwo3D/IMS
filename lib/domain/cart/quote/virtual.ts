import type { QuoteFacts, QuoteLine } from './types'

/**
 * The lines that are virtual goods (gift cards, downloads): never shipped and never across a border, so they take no part in the customs value, the
 * duty request, the flat customs fees or the choice of the shipping's VAT rate. A product not known to be virtual (null) counts as physical here, and
 * the shipping step keeps such a quote incomplete (`hasUnknownVirtual`), so the reading never reaches a complete one.
 */
export function virtualLines(facts: QuoteFacts): (line: Pick<QuoteLine, 'productId'>) => boolean {
  const ids = new Set((facts.products ?? []).filter((product) => product.virtual === true).map((product) => product.productId))
  return (line) => ids.has(line.productId)
}

/**
 * Whether a priced line is of a product that is not known to be virtual or not. The customs value, the EU scheme, the shipping request and the VAT of a
 * voucher depend on it. The shipping step (4) is the one that decides what it means for the quote; the gathering asks this to spare the provider.
 */
export function hasUnknownVirtual(facts: QuoteFacts, lines: Pick<QuoteLine, 'productId'>[]): boolean {
  return unknownVirtualLines(facts, lines).length > 0
}

export function unknownVirtualLines<T extends Pick<QuoteLine, 'productId'>>(facts: QuoteFacts, lines: T[]): T[] {
  const unknown = new Set((facts.products ?? []).filter((product) => typeof product.virtual !== 'boolean').map((product) => product.productId))
  return lines.filter((line) => unknown.has(line.productId))
}
