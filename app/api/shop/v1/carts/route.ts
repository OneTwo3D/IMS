import { createCart } from '@/lib/domain/cart/basket/service'
import { bodyOf, cartDto, SHOP_BODY_KEYS } from '@/lib/domain/cart/http/dto'
import { cartValue, shopReply, shopRoute } from '@/lib/domain/cart/http/shop-route'

/** POST /api/shop/v1/carts -> a new basket; a guest's comes with its token, which no other answer holds (docs/shop-api.md). */
export const POST = shopRoute({ parse: bodyOf(SHOP_BODY_KEYS.create) }, async (_req, _ctx, _params, body) => {
  const { cart, guestToken } = cartValue(await createCart({
    // Only a customer id that is left out makes a guest basket: null or an empty one is a fault.
    owner: body.customerId === undefined ? { kind: 'guest' } : { kind: 'customer', customerId: body.customerId as string },
    currency: body.currency as string,
    channel: body.channel as string | undefined,
  }))
  return shopReply(201, { cart: cartDto(cart), ...(guestToken === null ? {} : { guestToken }) })
})
