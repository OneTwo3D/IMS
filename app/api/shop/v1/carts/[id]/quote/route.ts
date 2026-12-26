import { quoteCart } from '@/lib/domain/cart/basket/service'
import { bodyOf, cartDto, quoteDto, SHOP_BODY_KEYS } from '@/lib/domain/cart/http/dto'
import { shopQuoteSources } from '@/lib/domain/cart/http/quote-sources'
import { cartValue, requireCartOwner, shopRoute } from '@/lib/domain/cart/http/shop-route'

/** POST /api/shop/v1/carts/:id/quote: the price of the basket as it is now. It writes nothing (docs/shop-api.md). */
export const POST = shopRoute<{ id: string }, Record<string, unknown>>(
  { parse: bodyOf(SHOP_BODY_KEYS.quote), allowEmptyBody: true },
  async (req, _ctx, { id }) => {
    const owner = requireCartOwner(req)
    const { cart, quote } = cartValue(await quoteCart(id, owner, shopQuoteSources, new Date()))
    return { cart: cartDto(cart), quote: quoteDto(quote) }
  },
)
