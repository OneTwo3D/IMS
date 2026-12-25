import { quoteCart } from '@/lib/domain/cart/basket/service'
import { bodyOf, cartDto, quoteDto, SHOP_BODY_KEYS } from '@/lib/domain/cart/http/dto'
import { cartValue, refusal, requireCartOwner, shopRoute } from '@/lib/domain/cart/http/shop-route'
import { LiveSettingMissing } from '@/lib/domain/cart/quote/live-deps'
import { shopQuoteDeps } from '@/lib/domain/cart/quote/shop-deps'

/** The sources of one quote. A fee setting that is not stored is named to the shop; a price is never given without it. */
async function quoteSources() {
  try {
    return await shopQuoteDeps()
  } catch (error) {
    if (error instanceof LiveSettingMissing) throw refusal('not_configured', 'Baskets cannot be priced: a setting is not stored.', { setting: error.setting })
    throw error
  }
}

/** POST /api/shop/v1/carts/:id/quote: the price of the basket as it is now. It writes nothing (docs/shop-api.md). */
export const POST = shopRoute<{ id: string }, Record<string, unknown>>(
  { parse: bodyOf(SHOP_BODY_KEYS.quote), allowEmptyBody: true },
  async (req, _ctx, { id }) => {
    const owner = requireCartOwner(req)
    const { cart, quote } = cartValue(await quoteCart(id, owner, await quoteSources(), new Date()))
    return { cart: cartDto(cart), quote: quoteDto(quote) }
  },
)
