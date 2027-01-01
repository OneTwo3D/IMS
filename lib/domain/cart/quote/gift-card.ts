import type { TaxCategory } from '@/app/generated/prisma/client'

/**
 * WHETHER A LINE OF THE BASKET SELLS A GIFT CARD: the product's own mark (`Product.giftCard`, lib/domain/sales/gift-card-product.ts). Pure.
 *
 * - yes: a card, whether it is sent by post or not. Its product belongs in the ZERO tax category (no VAT is due when a card is sold): set up
 *   otherwise it would be taxed, so it is not sold (`tax_category`).
 * - no: goods like any other.
 * - nobody has said (null): never read as no. A virtual product in the ZERO category may be a card or a zero-rated download, and the two are booked
 *   differently: it is priced as a card and not sold until the box is answered (`unmarked`). Anything else is goods.
 *
 * The answer is taken ONCE, when the checkout starts, and kept in the frozen quote (`voucher`): the order is written from it, whatever the product
 * says by then (checkout/order-from-quote.ts).
 */
export type GiftCardReading = { voucher: boolean; unsettled: 'unmarked' | 'tax_category' | null }

export function giftCardReading({ giftCard, virtual, taxCategory }: { giftCard?: boolean | null; virtual: boolean | null; taxCategory: TaxCategory }): GiftCardReading {
  const voucher = giftCard ?? (virtual === true && taxCategory === 'ZERO')
  const unsettled = giftCard === true && taxCategory !== 'ZERO' ? 'tax_category' : giftCard == null && voucher ? 'unmarked' : null
  return { voucher, unsettled }
}
