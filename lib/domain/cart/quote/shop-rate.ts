import { toDecimal } from '@/lib/domain/math/decimal'
import { requireDecimal, toMoney } from './money'
import type { FxFact, Money } from './types'

/**
 * The currency surcharge setting and the one conversion of a GBP amount into the quote currency. Pure: the stored text is passed in.
 *
 * Checks on the shop's currency plugin (Aelia 5.4.2.261102), answered 2026-12-23 from its source and the live options; repeat them if it is updated.
 *
 * P1. In what form is `rate_markup` held for EUR, USD and NOK: a percentage or an amount added to the rate?
 *     It was an amount (0.02, added to the rate) and was changed to the text `2%` on 2026-12-23 at 13:56 UTC (owner's decision); live prices confirm it.
 *     Only a text with a percent sign multiplies the rate. The engine takes a percentage of the rate. File:
 *     lib/classes/settings/wc-aelia-currencyswitcher-settings.php, lines 394-412, and the option read. For an order from before the change, an amount m on a
 *     rate r is the percentage m / r x 100 to 2 decimals.
 * P2. Is the marked-up rate rounded, and how is a converted price rounded?
 *     The rate is not rounded. The unit price is rounded once, half away from zero, to 2 decimals, then multiplied by the quantity; no other rounding is
 *     active. File: plugin-main.php, lines 307-365. PHP rounds a binary float, so an exact half could differ there by 0.01; this code rounds the exact decimal.
 * P3. Which amounts are converted with the marked-up rate?
 *     Fixed coupons, store credit, minimum and maximum spend: yes, unless the coupon holds a value for the currency. Percent coupons and the flat amounts of
 *     discount rules: not converted. Files: lib/classes/multiprice/WC27/wc-aelia-currencyprices-manager.php, lines 716-718 and 2044-2127;
 *     Smart Coupons compat/class-wc-sc-aelia-cs-compatibility.php, line 62; Discount Rules Compatibility/AeliaCurrencySwitcherByAelia.php.
 */

export const CART_CURRENCY_SURCHARGES_KEY = 'cart_currency_surcharges'
export const MAX_SURCHARGE_PERCENT = '20'

type Rate = Extract<FxFact, { ok: true }>

/**
 * The stored setting: a JSON object of currency code to percentage as decimal text. No row names no currency. Anything that does not parse is
 * `ok: false`, which a caller must treat as "no usable rate" for every currency but the base, never as "no surcharge".
 */
export function parseSurcharges(raw: string | null, baseCurrency: string): { ok: true; byCurrency: Record<string, string> } | { ok: false } {
  if (raw === null) return { ok: true, byCurrency: {} }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false }
  const byCurrency: Record<string, string> = {}
  for (const [currency, percent] of Object.entries(parsed)) {
    if (!/^[A-Z]{3}$/.test(currency) || currency === baseCurrency) return { ok: false }
    if (typeof percent !== 'string' || !/^\d+(\.\d{1,2})?$/.test(percent) || toDecimal(percent).gt(MAX_SURCHARGE_PERCENT)) return { ok: false }
    byCurrency[currency] = percent
  }
  return { ok: true, byCurrency }
}

/** rate x (1 + surcharge / 100), not rounded. */
export function shopRate(fx: Rate): string {
  return requireDecimal(fx.rate).mul(requireDecimal(fx.surchargePercent).div(100).add(1)).toFixed()
}

/** The rate of the facts where one can be used: a missing rate and one of zero or less are no rate. */
export function usableRate(facts: { fx?: FxFact }): Rate | null {
  return facts.fx?.ok && toDecimal(facts.fx.rate).gt(0) ? facts.fx : null
}

/** A GBP amount in the quote currency, rounded once. */
export function toQuoteCurrency(amountBase: string, fx: Rate): Money {
  return toMoney(requireDecimal(amountBase).mul(shopRate(fx)))
}
