/**
 * A GIFT CARD ON AN UPDATE OF AN IMPORTED ORDER'S POSTED INVOICE (an order edit, an exchange). The import posted the card on No VAT (`gift-card-no-tax`) and stores its line with no VAT rate and no VAT; left to the
 * ordinary rules, the edit would choose a rate for the line and the update would send it on the order's default code, and the card's credit note would be refused afterwards.
 *
 * WHICH INVOICE RECORD IS READ: the CREATE that posted the document (readImportedInvoiceEvidence), which the EU treatment and the EU credit note also read; never the newest row, which after an earlier update that
 * lost the marker (or one still queued) no longer says the line was a card. A card an operator later gave a VAT rate is not one any more (invoicedGiftCardVerdict: a line with a rate or VAT is 'other').
 * Which lines are cards is invoicedGiftCardVerdict's answer; there is no second matching rule.
 */
import type { db } from '@/lib/db'
import { NO_TAX_TYPE } from '@/lib/domain/accounting/sales-document-tax-types'
import { readImportedInvoiceEvidence, type EvidenceReader } from './imported-order-invoice-evidence'
import { hasImportedWooLink, type ShoppingLinkBasis } from './imported-woo-link'
import { invoicedGiftCardVerdict, type GiftCardMatchLine, type InvoicedGiftCardVerdict } from './invoiced-gift-card-lines'
import { matchContinuedOrderLines } from './order-edit-lines'

type InvoicedOrder = { id: string; accountingInvoiceId: string | null; shoppingLinks: ReadonlyArray<ShoppingLinkBasis> }

/** Each order line's verdict, in order. Every line is 'other' for an order that was not imported or has no posted invoice IMS sent. */
export async function invoicedGiftCardUpdateVerdicts(client: EvidenceReader, order: InvoicedOrder, lines: ReadonlyArray<GiftCardMatchLine>): Promise<InvoicedGiftCardVerdict[]> {
  const invoice = order.accountingInvoiceId && hasImportedWooLink(order.shoppingLinks)
    ? (await readImportedInvoiceEvidence(client, order.id, order.accountingInvoiceId)).original
    : null
  return lines.map((line) => invoicedGiftCardVerdict(invoice, line))
}

/** Puts each card line of the built update (aligned with `lines`) back on No VAT with its marker. A line whose verdict is uncertain is left as built: it is not guessed, and the reconciliation to the order total judges it. */
export async function markInvoicedGiftCards(client: EvidenceReader, order: InvoicedOrder & { lines: ReadonlyArray<GiftCardMatchLine> }, sent: ReadonlyArray<{ taxType?: string | null; noTaxKind?: string }>): Promise<void> {
  const verdicts = await invoicedGiftCardUpdateVerdicts(client, order, order.lines)
  verdicts.forEach((verdict, index) => {
    if (verdict === 'gift-card') Object.assign(sent[index]!, { taxType: NO_TAX_TYPE, noTaxKind: 'gift-card-no-tax' })
  })
}

/**
 * The edited lines (by position) that must stay without VAT: each sends no rate of its own and continues a saved line that is a card on the posted invoice, or may be one ('uncertain': choosing a rate would be a
 * guess, and the update's reconciliation then refuses the edit). A rate the operator picked on the line is respected.
 */
export async function editedLinesKeptWithoutVat(
  client: Pick<typeof db, 'salesOrder' | 'accountingSyncLog'>,
  orderId: string,
  edited: ReadonlyArray<{ productId: string; orderLineId?: string; taxRateId?: string | null }>,
): Promise<Set<number>> {
  const order = await client.salesOrder.findUnique({
    where: { id: orderId },
    select: {
      id: true, accountingInvoiceId: true, shoppingLinks: { select: { connector: true, handLinked: true } },
      lines: { orderBy: { id: 'asc' }, select: { id: true, productId: true, sku: true, description: true, qty: true, unitPriceForeign: true, taxRateId: true, taxForeign: true, wclcFeeKind: true } },
    },
  })
  if (!order) return new Set()
  const verdicts = await invoicedGiftCardUpdateVerdicts(client, order, order.lines)
  const kept = new Set(order.lines.filter((_, index) => verdicts[index] !== 'other').map((line) => line.id))
  return new Set(matchContinuedOrderLines(order.lines, edited).flatMap((lineId, index) => (lineId !== null && kept.has(lineId) && !edited[index]!.taxRateId ? [index] : [])))
}
