import { isTransportMode, parseCountryList } from '@/lib/domain/settings/cart-setting-values'
import { getSettingValue } from '@/lib/settings-store'
import { parseEuFeeSettings, type EuFeeConfigFact } from './quote/steps/duty-fees'

import type { DutyConfigFact } from './quote/types'

/**
 * The cart engine's switches. Both are off by default and read on only for the exact string `true`. They are registered in
 * lib/domain/settings/system-switches.ts (literals there: that registry must not load the database client).
 */
export const CART_ENGINE_SWITCH_KEY = 'cart_engine_enabled'
export const CART_COMPARISON_SWITCH_KEY = 'cart_comparison_enabled'

/** The payment provider of a webshop checkout: '' (none, the default) or 'dummy' (providers/payment.ts). */
export const CART_PAYMENT_PROVIDER_KEY = 'cart_payment_provider'

/** How long a checkout holds stock. */
export const STOCK_HOLD_MINUTES = 15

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

export const CART_DUTY_SETTINGS = {
  ddpCountries: 'cart_duty_ddp_countries', transportMode: 'cart_duty_transport_mode',
  preferentialRates: 'cart_duty_preferential_rates', includeHandling: 'cart_duty_include_handling',
} as const

/** The EU customs fee settings, a reserved row that is not a switch; its parser is in quote/steps/duty-fees.ts. No row is no setting: never a default. */
export const CART_EU_FEE_SETTINGS_KEY = 'cart_eu_fee_settings'

const storedRow = async (key: string): Promise<string | null> => {
  const { db } = await import('@/lib/db')
  return (await db.setting.findUnique({ where: { key } }))?.value ?? null
}

/** The stored EU customs fee settings, from their row. No row, or one that cannot be read, is no setting: a quote then has no fee figure. */
export async function readStoredEuFeeSettings(
  read: (key: string) => Promise<string | null> = storedRow,
): Promise<{ state: 'absent' | 'unreadable' } | { state: 'stored'; value: EuFeeConfigFact }> {
  const value = await read(CART_EU_FEE_SETTINGS_KEY)
  if (value === null) return { state: 'absent' }
  const parsed = parseEuFeeSettings(value)
  return parsed.ok ? { state: 'stored', value: parsed.value } : { state: 'unreadable' }
}

/** The country the goods leave from. Not a setting: every parcel of the shop's duty quotes leaves Great Britain. */
const EXPORT_COUNTRY = 'GB'

/** Whether the duty settings have been entered: the row of the countries quoted delivered duty paid exists, empty or not. */
export async function isDutyConfigStored(): Promise<boolean> {
  const { db } = await import('@/lib/db')
  return (await db.setting.findUnique({ where: { key: CART_DUTY_SETTINGS.ddpCountries } })) !== null
}

/**
 * The stored duty settings. A value that cannot be read is refused with an error that names the setting, so that a quote goes without duty
 * settings and is incomplete. Handling is null without its row (or one that is not exactly `true` or `false`): there is no safe default.
 */
export async function readDutyConfig(read: (key: string) => Promise<string | null> = getSettingValue): Promise<DutyConfigFact> {
  const [countries, mode, preferential, handling] = await Promise.all(Object.values(CART_DUTY_SETTINGS).map((key) => read(key)))
  const ddpCountries = parseCountryList(countries ?? '')
  if (ddpCountries === null) throw new Error(`${CART_DUTY_SETTINGS.ddpCountries} is not a list of country codes`)
  const transportMode = mode ?? 'courier'
  if (!isTransportMode(transportMode)) throw new Error(`${CART_DUTY_SETTINGS.transportMode} is not a transport mode`)
  return {
    ddpCountries, transportMode,
    includeHandling: handling === 'true' ? true : handling === 'false' ? false : null,
    preferentialRates: preferential === 'true',
    exportCountry: EXPORT_COUNTRY,
  }
}
