import { replaceCartLines } from '@/lib/domain/cart/basket/service'
import { bodyOf, cartDto, SHOP_BODY_KEYS } from '@/lib/domain/cart/http/dto'
import { cartValue, requireCartOwner, shopRoute } from '@/lib/domain/cart/http/shop-route'

/** PUT /api/shop/v1/carts/:id/lines: all the lines of the basket (docs/shop-api.md). */
export const PUT = shopRoute<{ id: string }, Record<string, unknown>>({ parse: bodyOf(SHOP_BODY_KEYS.lines) }, async (req, _ctx, { id }, body) => ({
  cart: cartDto(cartValue(await replaceCartLines(id, requireCartOwner(req), body.version as number, body.lines as { productId: string; quantity: number }[]))),
}))
