/**
 * WHAT A REFUND IS TOLD ABOUT GIFT CARDS. Pure, so the refund writer, the return case proposal and the sync exceptions preview say the same thing.
 */
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'

/**
 * A GIFT CARD AND A DISCOUNT OVER THE WHOLE ORDER: nothing says how much of the discount the card bore, so only a refund of every sale line's whole net (which reverses the whole discount) is certain.
 * The refusal, or null when this refund is not affected.
 */
export function giftCardDiscountRefusal(input: {
  /** How many discount reversal parts this refund carries. */
  reversalParts: number
  refundedNetByLine: ReadonlyMap<string, number>
  lines: ReadonlyArray<{ id: string; totalForeign: unknown }>
  giftCardLineIds: ReadonlySet<string> | undefined
  /** A line of the order already has a refund, so one refund of every line is no longer possible and is not advised. */
  alreadyRefunded: boolean
}): string | null {
  if (input.reversalParts === 0 || ![...input.refundedNetByLine.keys()].some((id) => input.giftCardLineIds?.has(id))) return null
  if (input.lines.every((line) => (input.refundedNetByLine.get(line.id) ?? 0) >= Number(line.totalForeign) - 0.005)) return null
  const everyLine = input.alreadyRefunded ? '' : ', or refund every line of the order in one refund'
  return withLedgerCheck(`This order has a discount over the whole order, and IMS cannot tell how much of it belongs to the gift card, so a part refund that includes the gift card cannot be worked out and no refund was created. Raise this credit note by hand in the accounting system (the gift card on No VAT)${everyLine}.`)
}

/** Whether the order's invoice has posted: it decides what a refusal can advise. */
export type GiftCardAdvice = 'posted' | 'unposted'

/**
 * MAY THE ORDER HOLD A GIFT CARD THAT THE REFUND COULD NOT PROVE? A card line carries no rate and no VAT, so it takes such a line that no posted code answers for. A posted record with no gift card line says the order has none.
 * Null: say nothing about gift cards.
 */
export function giftCardAdvice(input: {
  accountingInvoiceId: string | null | undefined
  postedCodes: { giftCardsOnNoVat: boolean } | null | undefined
  lines: ReadonlyArray<{ id: string; taxRate?: unknown; taxForeign: unknown; wclcFeeKind?: string | null }>
  postedTaxTypeByLineId: ReadonlyMap<string, string>
}): GiftCardAdvice | null {
  if (input.postedCodes && !input.postedCodes.giftCardsOnNoVat) return null
  if (!input.lines.some((line) => !line.taxRate && Number(line.taxForeign ?? 0) === 0 && !line.wclcFeeKind && !input.postedTaxTypeByLineId.has(line.id))) return null
  return input.accountingInvoiceId ? 'posted' : 'unposted'
}

export function giftCardAdviceText(advice: GiftCardAdvice): string {
  return advice === 'posted'
    ? withLedgerCheck('Do not set a VAT rate on a gift card: IMS cannot match this line for certain to a gift card on the posted invoice, so raise the credit note by hand in the accounting system (the gift card on No VAT).')
    : withLedgerCheck('Do not set a VAT rate on a gift card: a gift card is credited on No VAT once the order\'s invoice has posted it that way, so record this refund again after the invoice has posted, or else raise the credit note by hand in the accounting system.')
}
