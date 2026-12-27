/**
 * WHICH REFUNDED ORDER LINES ARE GIFT CARDS, AS THE ORDER'S POSTED INVOICE SAYS. Pure.
 *
 * An EU scheme invoice keeps a gift card or voucher line on No VAT (`gift-card-no-tax`, by the shop's flag or an operator's answer), and its credit note must do the same. The invoice lines carry no order line id, so a line is matched
 * on its item code (the SKU), else, for an invoice line without one, on its description; never on a product name. A line with a tax rate, tax or a fee marker is never a gift card. Where the invoice has gift card lines and the match
 * does not settle the question, the answer is `uncertain`: the caller does not guess.
 */
type InvoiceLine = { itemCode?: unknown; description?: unknown; quantity?: unknown; unitAmount?: unknown; noTaxKind?: unknown }

export type GiftCardMatchLine = {
  sku: string | null
  description: string
  qty: unknown
  unitPriceForeign: unknown
  taxRateId: string | null
  taxForeign: unknown
  wclcFeeKind: string | null
}

export type InvoicedGiftCardVerdict = 'gift-card' | 'other' | 'uncertain'

const isCard = (line: InvoiceLine): boolean => line.noTaxKind === 'gift-card-no-tax'
const codeOf = (line: InvoiceLine): string => String(line.itemCode ?? '')

export function invoicedGiftCardVerdict(invoice: Record<string, unknown> | null, line: GiftCardMatchLine): InvoicedGiftCardVerdict {
  const lines = Array.isArray(invoice?.lines) ? (invoice.lines as InvoiceLine[]) : []
  if (!lines.some(isCard)) return 'other'
  if (line.wclcFeeKind != null || line.taxRateId || Number(line.taxForeign ?? 0) !== 0) return 'other'
  let candidates = line.sku ? lines.filter((l) => codeOf(l) === line.sku) : []
  if (candidates.length === 0) candidates = lines.filter((l) => codeOf(l) === '' && l.description === line.description)
  if (candidates.length === 0) return 'uncertain'
  const verdictOf = (found: InvoiceLine[]): InvoicedGiftCardVerdict => (found.every(isCard) ? 'gift-card' : found.some(isCard) ? 'uncertain' : 'other')
  if (verdictOf(candidates) !== 'uncertain') return verdictOf(candidates)
  // The same item both as a gift card and not: only the line's own price and quantity can tell them apart.
  const same = candidates.filter((l) => Number(l.unitAmount) === Number(line.unitPriceForeign) && Number(l.quantity) === Number(line.qty))
  return same.length === 0 ? 'uncertain' : verdictOf(same)
}
