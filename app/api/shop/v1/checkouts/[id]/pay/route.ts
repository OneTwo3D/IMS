import { checkPayValues } from '@/lib/domain/cart/checkout/input'
import { payCheckout } from '@/lib/domain/cart/checkout/pay'
import { ownedCheckout, payAnswer, requireCheckoutOwner } from '@/lib/domain/cart/http/checkout-answers'
import { bodyOf, SHOP_BODY_KEYS } from '@/lib/domain/cart/http/dto'
import { refusal, shopRoute } from '@/lib/domain/cart/http/shop-route'
import { resolvePaymentProvider } from '@/lib/domain/cart/providers/payment'

/** POST /api/shop/v1/checkouts/:id/pay (docs/shop-api.md). The return address and the hint go to the provider and nowhere else. */
export const POST = shopRoute<{ id: string }, Record<string, unknown>>(
  { parse: bodyOf(SHOP_BODY_KEYS.pay), allowEmptyBody: true },
  async (req, _ctx, { id }, body) => {
    const owner = requireCheckoutOwner(req)
    await ownedCheckout(id, owner)
    const provider = await resolvePaymentProvider()
    const { faults, returnUrl, hint } = checkPayValues(body, provider?.id === 'dummy')
    if (faults.length > 0) throw refusal('invalid', 'The request is not accepted.', { faults })
    return payAnswer(await payCheckout({ checkoutId: id, owner, returnUrl, hint, now: new Date(), provider }), id, owner)
  },
)
