import type { fetchWooDiscountRuleRows } from '@/lib/connectors/woocommerce/cart-reference'

import { ProviderGuard } from './provider-guard'
import { Remembered } from './remembered'
import type { WooCatalogue } from './woo-catalogue'

/**
 * WHAT ALL BASKETS OF THIS PROCESS SHARE (quote/shop-deps.ts). Held on `globalThis`, as lib/db keeps its client: Next bundles routes separately,
 * and each bundle has its own copy of this module.
 */

export const MAX_REMEMBERED_CUSTOMERS = 1000

const fresh = () => ({
  catalogue: new Remembered<{ ok: true; value: WooCatalogue } | { ok: false; code: string }>(1, (answer) => answer.ok),
  rules: new Remembered<Awaited<ReturnType<typeof fetchWooDiscountRuleRows>>>(1, (answer) => answer.ok),
  roles: new Remembered<string[]>(MAX_REMEMBERED_CUSTOMERS),
  shipping: new ProviderGuard('shipping'),
  duty: new ProviderGuard('duty'),
})

const globalForShop = globalThis as unknown as { cartShopState?: ReturnType<typeof fresh> }

export const shopState = () => (globalForShop.cartShopState ??= fresh())

/** For tests only: everything is forgotten. */
export function resetShopStateForTests(): void {
  globalForShop.cartShopState = undefined
}
