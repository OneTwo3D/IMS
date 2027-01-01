import type { Prisma } from '@/app/generated/prisma/client'
import { resolveEuVatRegime, type EuVatRegimeInput } from '@/lib/domain/accounting/eu-vat-regime'
import { stampEuVatRegime } from '@/lib/domain/accounting/eu-vat-regime-stamp'
import { iossFieldsFromRegime } from '@/lib/domain/accounting/shop-ioss-number'
import type { CompleteQuote } from '../quote/types'
import { readRateMappings } from './regime-facts'
import { regimeAgreesWithQuote, regimeInputFromQuote, type RegimeAccounts } from './regime-input'
import type { FrozenInput } from './support'

/** The VAT rules answer another scheme than the one the shopper paid for. The code and the reason name rates and accounts, never a person. */
export class RegimeDisagrees extends Error {
  override readonly name = 'RegimeDisagrees'
  constructor(readonly code: string, readonly reason: string) { super('cart_order_regime_disagrees') }
}

/** What the order's VAT decision needs that is read before the transaction. */
export type RegimeShop = { accounts: RegimeAccounts; iossNumber: string | null }

/**
 * THE ORDER'S SCHEME, decided and stamped once from the frozen quote (docs/cart-engine.md, "The VAT scheme of an order"), before its invoice is
 * queued; with it the IOSS number and delivery term it says. Anything but the quote's own scheme ends the transaction.
 */
export async function stampScheme(tx: Prisma.TransactionClient, orderId: string, quote: CompleteQuote, input: FrozenInput, shop: RegimeShop, now: Date) {
  const treatment = quote.treatment! // a complete quote has one
  const rates = await readRateMappings(tx, quote)
  const decided: EuVatRegimeInput = regimeInputFromQuote({ quote, input, rates, accounts: shop.accounts })
  const decision = resolveEuVatRegime(decided)
  const agreement = regimeAgreesWithQuote(decision, quote, rates)
  if (!agreement.ok) throw new RegimeDisagrees(agreement.code, agreement.reason)
  const outcome = await stampEuVatRegime(tx, orderId, () => decided, now)
  if (outcome.kind !== 'stamped') throw new RegimeDisagrees(outcome.kind, `the scheme of the new order could not be stamped (${outcome.kind})`)
  // The stamp decides again, from the same input: what it wrote must be what was compared with the quote.
  const compared = decision.kind === 'SCHEME' ? decision.regime : null
  if (outcome.stamp.regime !== compared) throw new RegimeDisagrees('stamp_differs', 'the scheme stamped on the new order is not the one compared with its quote')
  await recordGiftCards(tx, orderId, quote)
  const fields = iossFieldsFromRegime(outcome.stamp.regime, shop.iossNumber)
  // An export with the duty paid is outside the EU scheme, so the stamp says no term; the sale was made delivered duty paid. Where nothing is shipped
  // (downloads only: the quote has no shipping) there is nothing to deliver.
  const paidExport = treatment.scheme === 'export' && treatment.deliveryTerms === 'DDP' && quote.shipping !== null
  const deliveryTerm = fields.deliveryTerm ?? (paidExport ? 'DDP' : null)
  await tx.salesOrder.update({ where: { id: orderId }, data: { iossNumber: fields.iossNumber, deliveryTerm } })
}

/** Which products of the order were sold as gift cards, kept in the stamp's basis for the VAT treatment of a webshop order. The order line's own mark (`giftCard`) is what decides its account and No VAT, and what the reports read. */
async function recordGiftCards(tx: Prisma.TransactionClient, orderId: string, quote: CompleteQuote) {
  const giftCardProductIds = [...new Set(quote.lines.flatMap((line) => (line.voucher ? [line.productId] : [])))]
  if (giftCardProductIds.length === 0) return
  const { euVatRegimeBasis } = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { euVatRegimeBasis: true } })
  await tx.salesOrder.update({ where: { id: orderId }, data: { euVatRegimeBasis: { ...(euVatRegimeBasis as Prisma.JsonObject), giftCardProductIds } } })
}
