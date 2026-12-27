/**
 * WHICH LINES OF A WEBSHOP ORDER ARE GIFT CARDS. A gift card (multi-purpose voucher) is on No VAT on its invoice and on every credit note (owner ruling).
 * Order lines carry no mark of it: the checkout keeps the products sold as gift cards in the stamp's basis (`giftCardProductIds`, lib/domain/cart/checkout/stamp-scheme.ts).
 * Only the webshop writes that field, so an imported order has none. A line that carries tax is not a gift card line. Pure.
 */
import { toDecimal } from '@/lib/domain/math/decimal'

export function isStampedGiftCardLine(basis: unknown, line: { productId?: string | null; taxForeign?: unknown }): boolean {
  const ids = (basis as { giftCardProductIds?: unknown } | null | undefined)?.giftCardProductIds
  return Array.isArray(ids) && line.productId != null && ids.includes(line.productId) && toDecimal(String(line.taxForeign ?? 0)).isZero()
}
