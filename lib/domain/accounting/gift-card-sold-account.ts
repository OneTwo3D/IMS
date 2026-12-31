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
  | { account: string }
  /** `handPost`: nothing will ever establish the account, so the credit note is settled by hand. Without it a retry can succeed. */
  | { problem: string; handPost?: true }

/**
 * THE ACCOUNT A REFUNDED GIFT CARD IS CREDITED BACK TO: the one the order's invoice used, never today's setting for a document that already
 * exists. `posted` is the record of the posted invoice (null = posted but no usable record); `queuedAccounts` the card accounts of an invoice
 * built and not yet posted. A posted or queued invoice that names no gift card line booked the card as an ordinary sale (it predates the
 * liability treatment, or the card was not marked), so the credit note reverses it on Sales.
 */
export function refundedGiftCardAccount(input: {
  invoicePosted: boolean
  posted: { giftCardAccounts?: ReadonlyArray<string> } | null
  recordPending: boolean
  queuedAccounts: ReadonlyArray<string> | null
  accounts: GiftCardAccounts
}): RefundedGiftCardAccount {
  const several = withHandPostSafety('The invoice carries gift card lines on more than one account, so IMS cannot tell which one this refund reverses. Settle this credit note by hand.')
  if (input.invoicePosted) {
    if (input.posted === null) {
      return input.recordPending
        ? { problem: 'An update of this order\'s invoice is still being sent, so the account its gift card is on is not yet known. Retry once it has posted.' }
        : { problem: withHandPostSafety('This refunds a gift card, but IMS has no record of which account the posted invoice put it on. Settle this credit note by hand.'), handPost: true }
    }
    const used = input.posted.giftCardAccounts ?? []
    if (used.length > 1) return { problem: several, handPost: true }
    return { account: used[0] ?? input.accounts.salesAccount?.trim() ?? '' }
  }
  if (input.queuedAccounts !== null) {
    if (input.queuedAccounts.length > 1) return { problem: several, handPost: true }
    if (input.queuedAccounts[0]) return { account: input.queuedAccounts[0] }
  }
  const problem = giftCardSoldAccountProblem(input.accounts)
  return problem === null ? { account: giftCardSoldAccountCode(input.accounts) } : { problem }
}
