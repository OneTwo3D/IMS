import { completeCheckout } from '@/lib/domain/cart/checkout/complete'
import { completeAnswer, ownedCheckout, requireCheckoutOwner } from '@/lib/domain/cart/http/checkout-answers'
import { bodyOf, SHOP_BODY_KEYS } from '@/lib/domain/cart/http/dto'
import { shopRoute } from '@/lib/domain/cart/http/shop-route'

/** POST /api/shop/v1/checkouts/:id/complete: the order of a paid checkout; repeated, the same order number (docs/shop-api.md). */
export const POST = shopRoute<{ id: string }, Record<string, unknown>>(
  { parse: bodyOf(SHOP_BODY_KEYS.complete), allowEmptyBody: true },
  async (req, _ctx, { id }) => {
    const owner = requireCheckoutOwner(req)
    await ownedCheckout(id, owner) // the service completes any checkout: whose it is is judged here
    return completeAnswer(await completeCheckout(id, new Date()), id, owner)
  },
)
