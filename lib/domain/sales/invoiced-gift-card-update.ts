/**
 * A GIFT CARD ON AN UPDATE OF AN IMPORTED ORDER'S POSTED INVOICE (an order edit, an exchange). The import posted the card on No VAT (`gift-card-no-tax`) and stores its line with no VAT rate and no VAT; left to the
 * ordinary rules, the edit would choose a rate for the line and the update would send it on the order's default code, and the card's credit note would be refused afterwards.
 *
 * WHICH INVOICE RECORD IS READ: the CREATE that posted the document (readImportedInvoiceEvidence), which the EU treatment and the EU credit note also read; never the newest row, which after an earlier update that
 * lost the marker (or one still queued) no longer says the line was a card. A card an operator later gave a VAT rate is not one any more (invoicedGiftCardVerdict: a line with a rate or VAT is 'other').
 * Which lines are cards is invoicedGiftCardVerdict's answer; there is no second matching rule.
 */
import type { db } from '@/lib/db'
import { isStampedGiftCardLine } from '@/lib/domain/accounting/gift-card-lines'
import { NO_TAX_TYPE } from '@/lib/domain/accounting/sales-document-tax-types'
import { toDecimal } from '@/lib/domain/math/decimal'
import type { DiscountTaxSplitEntry } from './discount-tax-split'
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

type SentLine = { taxType?: string | null; noTaxKind?: string }
type SentPart = { amount: number; taxType?: string; noTaxKind?: string }

/**
 * THE GIFT CARDS OF AN INVOICE UPDATE, for queueSalesInvoiceForOrder.
 *
 * `isCardDiscountGroup`: the discount split's no-rate group when every line with no rate is a card of the posted invoice. Its share goes on No VAT with the cards, so it needs no accounting tax code.
 *
 * `apply` (not for a document the EU treatment built, which has decided its own): each matched card line of `sent` (one per order line, in order) goes on No VAT, naming why; so does the cards' share of a discount split
 * by tax code, taken out of the part of the code that group would otherwise have gone on (the other parts are not touched). Returns the descriptions of the lines that may be a card ('uncertain'), carry no rate and
 * would be sent with no tax code.
 */
export async function invoicedGiftCardsOnUpdate(client: EvidenceReader, order: InvoicedOrder & { lines: ReadonlyArray<GiftCardMatchLine & { taxRateId: string | null }> }) {
  const verdicts = await invoicedGiftCardUpdateVerdicts(client, order, order.lines)
  const unrated = order.lines.flatMap((line, index) => (line.taxRateId ? [] : [verdicts[index]]))
  const cardsOnly = unrated.length > 0 && unrated.every((verdict) => verdict === 'gift-card')
  const isCardDiscountGroup = (entry: DiscountTaxSplitEntry): boolean => cardsOnly && entry.taxRateId === null && entry.rate === 0
  return {
    isCardDiscountGroup,
    apply(
      payload: { lines: ReadonlyArray<SentLine & { description: string }>; discountParts?: ReadonlyArray<SentPart>; lineAmountsIncludeTax: boolean },
      split: ReadonlyArray<DiscountTaxSplitEntry> | null,
      partTaxTypeOf: (entry: DiscountTaxSplitEntry) => string | null,
    ): string[] {
      payload.lines.forEach((line, index) => {
        if (verdicts[index] === 'gift-card') Object.assign(line, { taxType: NO_TAX_TYPE, noTaxKind: 'gift-card-no-tax' as const })
      })
      const card = split?.find(isCardDiscountGroup)
      if (card && payload.discountParts) {
        const code = partTaxTypeOf(card)
        const from = payload.discountParts.find((part) => (part.taxType ?? null) === code && (code !== null || !Object.keys(part).some((key) => key.endsWith('RateId'))))
        if (from) {
          // Where no other group shares the part it is the cards' whole, rounding penny included.
          const shared = split!.some((entry) => !isCardDiscountGroup(entry) && partTaxTypeOf(entry) === code)
          const amount = shared ? toDecimal(card.netForeign).add(payload.lineAmountsIncludeTax ? card.taxForeign : 0).toDecimalPlaces(2).toNumber() : from.amount
          const rest = toDecimal(from.amount).sub(amount).toDecimalPlaces(2).toNumber()
          const cardPart = { amount, taxType: NO_TAX_TYPE, noTaxKind: 'gift-card-no-tax' }
          Object.assign(payload, { discountParts: payload.discountParts.flatMap((part) => (part !== from ? [part] : [...(rest > 0 ? [{ ...part, amount: rest }] : []), ...(amount > 0 ? [cardPart] : [])])) })
        }
      }
      return payload.lines.filter((line, index) => verdicts[index] === 'uncertain' && !order.lines[index]!.taxRateId && !line.taxType?.trim()).map((line) => line.description)
    },
  }
}

/**
 * The edited lines (by position) that must stay without VAT: each sends no rate of its own and continues a saved line that is a card on the posted invoice, or may be one ('uncertain': choosing a rate would be a
 * guess, and the update's reconciliation then refuses the edit). A rate the operator picked on the line is respected.
 * On an order that was not imported, the same goes for a continued line that the order's stamp names a gift card and that is stored with no rate (an export or EU business sale at the webshop checkout).
 */
export async function editedLinesKeptWithoutVat(
  client: Pick<typeof db, 'salesOrder' | 'accountingSyncLog'>,
  orderId: string,
  edited: ReadonlyArray<{ productId: string; orderLineId?: string; taxRateId?: string | null }>,
): Promise<Set<number>> {
  const order = await client.salesOrder.findUnique({
    where: { id: orderId },
    select: {
      id: true, accountingInvoiceId: true, euVatRegimeBasis: true, shoppingLinks: { select: { connector: true, handLinked: true } },
      lines: { orderBy: { id: 'asc' }, select: { id: true, productId: true, sku: true, description: true, qty: true, unitPriceForeign: true, taxRateId: true, taxForeign: true, wclcFeeKind: true } },
    },
  })
  if (!order) return new Set()
  const verdicts = await invoicedGiftCardUpdateVerdicts(client, order, order.lines)
  const imported = hasImportedWooLink(order.shoppingLinks)
  const kept = new Set(order.lines.filter((line, index) => verdicts[index] !== 'other' || (!imported && !line.taxRateId && isStampedGiftCardLine(order.euVatRegimeBasis, line))).map((line) => line.id))
  return new Set(matchContinuedOrderLines(order.lines, edited).flatMap((lineId, index) => (lineId !== null && kept.has(lineId) && !edited[index]!.taxRateId ? [index] : [])))
}
