import { ownedCheckout, requireCheckoutOwner, underReview } from '@/lib/domain/cart/http/checkout-answers'
import { checkoutDto } from '@/lib/domain/cart/http/dto'
import { refusal, shopRoute } from '@/lib/domain/cart/http/shop-route'

/** GET /api/shop/v1/checkouts/:id (docs/shop-api.md). */
export const GET = shopRoute<{ id: string }>({}, async (req, _ctx, { id }) => {
  const found = await ownedCheckout(id, requireCheckoutOwner(req))
  if (found.underReview) throw underReview(id)
  if (found.orderGone) throw refusal('order_gone', 'The order of this checkout no longer exists.')
  return { checkout: checkoutDto(found.checkout) }
})
