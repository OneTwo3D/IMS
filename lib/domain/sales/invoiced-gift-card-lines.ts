/**
 * WHICH REFUNDED ORDER LINES ARE GIFT CARDS, AS THE ORDER'S POSTED INVOICE SAYS. Pure.
 *
 * An EU scheme invoice keeps a gift card or voucher line on No VAT (`gift-card-no-tax`, by the shop's flag or an operator's answer), and its credit note must do the same. The invoice lines carry no order line id, so a line is matched
 * on its item code (the SKU), else, for an invoice line without one, on its description; never on a product name. A line with no product was sent without an item code, so it is matched on the description first. A line with a tax rate, tax or a fee marker is never a gift card. Where the invoice has gift card lines and the match
 * does not settle the question, the answer is `uncertain`: the caller does not guess.
 */
type InvoiceLine = { itemCode?: unknown; description?: unknown; quantity?: unknown; unitAmount?: unknown; noTaxKind?: unknown; accountCode?: unknown }

export type GiftCardMatchLine = {
  /** Null: the invoice line was sent without an item code (the code is the SKU of a matched product only). */
  productId: string | null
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
  const bySku = () => (line.sku ? lines.filter((l) => codeOf(l) === line.sku) : [])
  const byDescription = () => lines.filter((l) => codeOf(l) === '' && l.description === line.description)
  let candidates = line.productId ? bySku() : byDescription()
  if (candidates.length === 0 && line.productId) candidates = byDescription()
  if (candidates.length === 0) {
    // Nothing matched. A record compacted by retention has no descriptions: a line sent without an item code is still not a card where every card has one, or where a marked fee is exactly its amount and no card without a code is.
    if (!line.productId && lines.filter(isCard).every((l) => codeOf(l) !== '')) return 'other'
    const sameAmount = lines.filter((l) => codeOf(l) === '' && Number(l.unitAmount) === Number(line.unitPriceForeign) && Number(l.quantity) === Number(line.qty))
    if (sameAmount.some((l) => l.noTaxKind === 'fee-no-tax') && !sameAmount.some(isCard)) return 'other'
    if (!line.productId) candidates = bySku()
  }
  if (candidates.length === 0) return 'uncertain'
  const verdictOf = (found: InvoiceLine[]): InvoicedGiftCardVerdict => (found.every(isCard) ? 'gift-card' : found.some(isCard) ? 'uncertain' : 'other')
  if (verdictOf(candidates) !== 'uncertain') return verdictOf(candidates)
  // The same item both as a gift card and not: only the line's own price and quantity can tell them apart.
  const same = candidates.filter((l) => Number(l.unitAmount) === Number(line.unitPriceForeign) && Number(l.quantity) === Number(line.qty))
  return same.length === 0 ? 'uncertain' : verdictOf(same)
}

export type InvoicedAccountMatchLine = Pick<GiftCardMatchLine, 'productId' | 'sku' | 'description' | 'qty' | 'unitPriceForeign'>

/**
 * THE ACCOUNT A RECORDED INVOICE PUT ONE ORDER LINE ON, for a refunded card the invoice may not mark as one. Matched as above (SKU, else the description of a line without an item code); a record
 * compacted by retention has no descriptions, so a line with no product is then matched on its price and quantity. Every candidate must name the same account: null where none matches, none is
 * named, or they differ (the line's own price and quantity narrow them first). `marked`: the invoice posted it as a gift card.
 */
export function invoicedLineAccount(invoiceLines: ReadonlyArray<unknown>, line: InvoicedAccountMatchLine): { account: string; marked: boolean } | null {
  const lines = (invoiceLines as InvoiceLine[]).filter((l) => typeof l === 'object' && l !== null && l.noTaxKind !== 'fee-no-tax')
  const samePrice = (l: InvoiceLine) => Number(l.unitAmount) === Number(line.unitPriceForeign) && Number(l.quantity) === Number(line.qty)
  let candidates = line.productId && line.sku ? lines.filter((l) => codeOf(l) === line.sku) : []
  if (candidates.length === 0) candidates = lines.filter((l) => codeOf(l) === '' && l.description === line.description)
  if (candidates.length === 0 && !line.productId) candidates = lines.filter((l) => codeOf(l) === '' && l.description === undefined && samePrice(l))
  const accountOf = (l: InvoiceLine): string => (typeof l.accountCode === 'string' ? l.accountCode.trim() : '')
  if (new Set(candidates.map(accountOf)).size > 1) candidates = candidates.filter(samePrice)
  const accounts = new Set(candidates.map(accountOf))
  const [account] = accounts
  return accounts.size === 1 && account ? { account, marked: candidates.some(isCard) } : null
}
