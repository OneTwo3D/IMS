/** The slice of a currency row the default needs. */
export type DefaultableCurrency = { code: string; latestRate: number | null }

/**
 * The currency the create-order dialog may default to for a manufacturer: the manufacturer's own currency, but only when picking it will not
 * block Create. That is the base currency (rate 1), or an active currency whose row carries a usable fx_rates table rate. Anything else
 * returns null, so the dialog leaves the order currency alone instead of switching it to one with no rate.
 */
export function supplierCurrencyDefault(input: {
  supplierCurrency: string | null | undefined
  baseCurrency: string
  /** Active currencies, as the dialog loaded them. */
  currencies: readonly DefaultableCurrency[]
}): string | null {
  const code = input.supplierCurrency?.trim().toUpperCase()
  if (!code) return null
  if (code === input.baseCurrency.trim().toUpperCase()) return code
  const row = input.currencies.find((c) => c.code === code)
  return row && row.latestRate != null && Number.isFinite(row.latestRate) && row.latestRate > 0 ? code : null
}
