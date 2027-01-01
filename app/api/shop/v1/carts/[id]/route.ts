import { getCart, updateCart, type CartPatch } from '@/lib/domain/cart/basket/service'
import { bodyOf, cartDto, SHOP_BODY_KEYS } from '@/lib/domain/cart/http/dto'
import { cartValue, requireCartOwner, shopRoute } from '@/lib/domain/cart/http/shop-route'

/** GET and PATCH /api/shop/v1/carts/:id (docs/shop-api.md). */
export const GET = shopRoute<{ id: string }>({}, async (req, _ctx, { id }) => ({ cart: cartDto(cartValue(await getCart(id, requireCartOwner(req)))) }))

export const PATCH = shopRoute<{ id: string }, Record<string, unknown>>({ parse: bodyOf(SHOP_BODY_KEYS.patch) }, async (req, _ctx, { id }, { version, ...patch }) => ({
  cart: cartDto(cartValue(await updateCart(id, requireCartOwner(req), version as number, patch as CartPatch))),
}))
