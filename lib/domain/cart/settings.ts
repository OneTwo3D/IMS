import { getSettingValue } from '@/lib/settings-store'

/**
 * The cart engine's switches. Both are off by default and read on only for the exact string `true`. They are registered in
 * lib/domain/settings/system-switches.ts (literals there: that registry must not load the database client).
 */
export const CART_ENGINE_SWITCH_KEY = 'cart_engine_enabled'
export const CART_COMPARISON_SWITCH_KEY = 'cart_comparison_enabled'

/** The currency surcharges, a reserved row that is not a switch; its parser is quote/shop-rate.ts. */
export { CART_CURRENCY_SURCHARGES_KEY } from './quote/shop-rate'

/** The shop's free shipping methods, a reserved row that is not a switch; its parser is quote/free-shipping.ts. */
export { CART_FREE_SHIPPING_METHODS_KEY } from './quote/free-shipping'

export async function isCartEngineEnabled(): Promise<boolean> {
  return (await getSettingValue(CART_ENGINE_SWITCH_KEY)) === 'true'
}

/** The comparison run needs the engine: its own row alone does not switch it on. */
export async function isCartComparisonEnabled(): Promise<boolean> {
  return (await isCartEngineEnabled()) && (await getSettingValue(CART_COMPARISON_SWITCH_KEY)) === 'true'
}
