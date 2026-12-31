/**
 * SELLING A GIFT CARD IS NOT A SALE. The money is owed to the holder, so the line goes to the gift-card liability account (setting
 * `xero_store_credit_sold_account`, `AccountingSettings.storeCreditSoldAccount`) with No VAT, never to Sales. The order later paid with
 * the card is the sale, at full value, and its settlement debits the same account (store-credit-settlement.ts, `sold`).
 *
 * A line is a gift card line when the stored flag says so (`SalesOrderLine.giftCard === true`); null means the shop did not say and the
 * line is treated as goods. When the account cannot be used the posting is refused: there is no fallback to Sales.
 *
 * Pure: no database, no network.
 */

import { withHandPostSafety } from '@/lib/domain/accounting/hand-post-instruction'
import { invoicedLineAccount, type InvoicedAccountMatchLine } from '@/lib/domain/sales/invoiced-gift-card-lines'

export const GIFT_CARD_SOLD_ACCOUNT_SETTING = 'xero_store_credit_sold_account'

type GiftCardAccounts = { salesAccount?: string | null; storeCreditSoldAccount?: string | null }

/** Why the liability account cannot take a gift card line, in words an operator can act on; null when it can. */
export function giftCardSoldAccountProblem(accounts: GiftCardAccounts): string | null {
  const sold = accounts.storeCreditSoldAccount?.trim() ?? ''
  const how = `Set "Gift Card Sales (gift cards sold)" (setting ${GIFT_CARD_SOLD_ACCOUNT_SETTING}) in the accounting account mapping to the gift card liability account.`
  if (sold === '') return `This document sells a gift card, which is money owed to its holder and not a sale, and no liability account is set for it, so nothing was posted. ${how}`
  if (sold === (accounts.salesAccount?.trim() ?? '')) return `This document sells a gift card, but the gift card liability account is the Sales account (${sold}), which would book the card as income, so nothing was posted. ${how}`
  return null
}

/** The account a gift card line posts to, or '' when there is none to use: the connector refuses a blank account code. */
export function giftCardSoldAccountCode(accounts: GiftCardAccounts): string {
  return giftCardSoldAccountProblem(accounts) === null ? accounts.storeCreditSoldAccount!.trim() : ''
}

/** A gift card line that carries VAT: it is not posted either way (which account and rate it takes is an accounting decision). */
export function giftCardVatProblem(lineName: string): string {
  return `The line "${lineName}" sells a gift card but carries VAT. A gift card is posted to its liability account with No VAT, so nothing was posted. Correct the VAT on the order line (in the shop for an imported order).`
}

/** The problem of the gift card lines of one document, or null (also when it sells none). */
export function giftCardLinesProblem(
  lines: ReadonlyArray<{ giftCard?: boolean | null; name: string; tax: number }>,
  accounts: GiftCardAccounts,
): string | null {
  const cards = lines.filter((line) => line.giftCard === true)
  if (cards.length === 0) return null
  const taxed = cards.find((line) => line.tax > 0.000001)
  return taxed ? giftCardVatProblem(taxed.name) : giftCardSoldAccountProblem(accounts)
}

export type RefundedGiftCardAccount =
  /** `ordinarySale`: the invoice booked the card as an ordinary sale, so the credit note reverses it there as an ordinary line. */
  | { account: string; ordinarySale?: true }
  /** `handPost`: nothing will ever establish the account, so the credit note is settled by hand. Without it a retry can succeed. */
  | { problem: string; handPost?: true }

/** What the recorded invoice lines say about ALL the refunded card lines: one answer, 'several' accounts, or null where any line cannot be placed. */
function recordedCardAccount(recordedLines: ReadonlyArray<unknown>, refunded: ReadonlyArray<InvoicedAccountMatchLine>): { account: string; ordinarySale?: true } | 'several' | null {
  const found = refunded.map((line) => invoicedLineAccount(recordedLines, line))
  if (found.length === 0 || found.some((match) => match === null)) return null
  const matches = found as Array<NonNullable<(typeof found)[number]>>
  if (new Set(matches.map((m) => m.account)).size > 1 || new Set(matches.map((m) => m.marked)).size > 1) return 'several'
  return { account: matches[0]!.account, ...(matches[0]!.marked ? {} : { ordinarySale: true as const }) }
}

/**
 * THE ACCOUNT A REFUNDED GIFT CARD IS CREDITED BACK TO: the one the order's invoice used, never today's setting for a document that already
 * exists. `posted` is the record of the posted invoice (null = posted but no usable record); `queued` an invoice built and not yet posted.
 * `refundedLines` are the order lines being refunded as cards. The account is read from the invoice's own line, which also covers an invoice
 * that did not mark it as a card (it predates the liability treatment, or the card was not marked): that one is reversed on the account it
 * was booked to. Where the invoice does not show the account, the refund is refused.
 */
export function refundedGiftCardAccount(input: {
  invoicePosted: boolean
  posted: { giftCardAccounts?: ReadonlyArray<string>; recordedLines?: ReadonlyArray<unknown> } | null
  recordPending: boolean
  queued: { giftCardAccounts: ReadonlyArray<string>; recordedLines: ReadonlyArray<unknown> } | null
  refundedLines: ReadonlyArray<InvoicedAccountMatchLine>
  accounts: GiftCardAccounts
}): RefundedGiftCardAccount {
  const several: RefundedGiftCardAccount = { problem: withHandPostSafety('The invoice carries gift card lines on more than one account, so IMS cannot tell which one this refund reverses. Settle this credit note by hand.'), handPost: true }
  if (input.invoicePosted) {
    if (input.posted === null) {
      return input.recordPending
        ? { problem: 'An update of this order\'s invoice is still being sent, so the account its gift card is on is not yet known. Retry once it has posted.' }
        : { problem: withHandPostSafety('This refunds a gift card, but IMS has no record of which account the posted invoice put it on. Settle this credit note by hand.'), handPost: true }
    }
    const recorded = recordedCardAccount(input.posted.recordedLines ?? [], input.refundedLines)
    if (recorded === 'several') return several
    if (recorded) return recorded
    const used = input.posted.giftCardAccounts ?? []
    if (used.length > 1) return several
    if (used[0]) return { account: used[0] }
    return { problem: withHandPostSafety('This refunds a gift card, but IMS cannot tell from its record of the posted invoice which account that line was put on. Settle this credit note by hand.'), handPost: true }
  }
  if (input.queued !== null) {
    const recorded = recordedCardAccount(input.queued.recordedLines, input.refundedLines)
    if (recorded === 'several') return several
    if (recorded) return recorded
    if (input.queued.giftCardAccounts.length > 1) return several
    if (input.queued.giftCardAccounts[0]) return { account: input.queued.giftCardAccounts[0] }
    // A queued card line that was built with no account (none usable at the time) takes today's setting; one that cannot be placed is not guessed.
    const unplaced = input.queued.recordedLines.every((line) => (line as { noTaxKind?: unknown } | null)?.noTaxKind !== 'gift-card-no-tax')
    if (unplaced) return { problem: 'The invoice waiting to be posted does not show which account this gift card is on. Retry once it has posted.' }
  }
  const problem = giftCardSoldAccountProblem(input.accounts)
  return problem === null ? { account: giftCardSoldAccountCode(input.accounts) } : { problem }
}
