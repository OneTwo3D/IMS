import { enabledCurrencyCodes } from '@/lib/domain/cart/basket/service'
import { SHOP_API_VERSION, shopRoute } from '@/lib/domain/cart/http/shop-route'
import { STOCK_HOLD_MINUTES } from '@/lib/domain/cart/settings'

/** GET /api/shop/v1/meta -> what the shop needs to know before its first basket. */
export const GET = shopRoute({}, async () => ({ apiVersion: SHOP_API_VERSION, currencies: await enabledCurrencyCodes(), holdMinutes: STOCK_HOLD_MINUTES }))
