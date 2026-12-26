import { startCheckout } from '@/lib/domain/cart/checkout/start'
import { checkStartValues } from '@/lib/domain/cart/checkout/input'
import { startRefusal } from '@/lib/domain/cart/http/checkout-answers'
import { bodyOf, checkoutDto, quoteDto, SHOP_BODY_KEYS } from '@/lib/domain/cart/http/dto'
import { shopQuoteSources } from '@/lib/domain/cart/http/quote-sources'
import { refusal, requireCartOwner, shopReply, shopRoute } from '@/lib/domain/cart/http/shop-route'

/** POST /api/shop/v1/carts/:id/checkout: freezes the quote and holds the stock (docs/shop-api.md). */
export const POST = shopRoute<{ id: string }, Record<string, unknown>>({ parse: bodyOf(SHOP_BODY_KEYS.checkout) }, async (req, _ctx, { id }, body) => {
  const owner = requireCartOwner(req)
  const faults = checkStartValues(body)
  if (faults.length > 0) throw refusal('invalid', 'The request is not accepted.', { faults })
  const result = await startCheckout({
    cartId: id, owner, expectedTotal: body.expectedTotal as string, expectedCurrency: body.expectedCurrency as string, deps: shopQuoteSources, now: new Date(),
  })
  if (!result.ok) throw startRefusal(result)
  return shopReply(201, { checkout: checkoutDto(result.checkout, result.resumed), quote: quoteDto(result.quote) })
})
