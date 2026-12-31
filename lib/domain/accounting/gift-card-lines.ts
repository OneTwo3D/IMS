/**
 * WHICH LINES OF A WEBSHOP ORDER ARE GIFT CARDS. A gift card (multi-purpose voucher) is on No VAT on its invoice and on every credit note (owner ruling).
 * The line's own mark (`giftCard`) decides the account and No VAT, for every order. The checkout also keeps the products it sold as gift cards in the stamp's basis
 * (`giftCardProductIds`, lib/domain/cart/checkout/stamp-scheme.ts), for the VAT treatment of a webshop order. Only the webshop (and a clone of its order) writes that
 * field, so an imported order has none. The stamp names a line only where the line's mark says so too, so the two cannot disagree. A line that carries tax is not a gift card line. Pure.
 */
import { toDecimal } from '@/lib/domain/math/decimal'

/** The part of an order's stamp basis a clone takes with its lines' marks: which products were sold as gift cards. Nothing of the VAT scheme. */
export function clonedGiftCardStamp(basis: unknown): { giftCardProductIds: string[] } | null {
  const ids = (basis as { giftCardProductIds?: unknown } | null | undefined)?.giftCardProductIds
  return Array.isArray(ids) && ids.length > 0 ? { giftCardProductIds: ids.filter((id): id is string => typeof id === 'string') } : null
}

export function isStampedGiftCardLine(basis: unknown, line: { productId?: string | null; taxForeign?: unknown; giftCard: boolean | null | undefined }): boolean {
  const ids = (basis as { giftCardProductIds?: unknown } | null | undefined)?.giftCardProductIds
  return line.giftCard === true && Array.isArray(ids) && line.productId != null && ids.includes(line.productId) && toDecimal(String(line.taxForeign ?? 0)).isZero()
}
