/** The slice of a currency row the default needs. `usable` is the server's verdict from the real FX lookup (which applies the FX source setting). */
export type DefaultableCurrency = { code: string; usable?: boolean }

/**
 * The currency the create-order dialog may default to for a manufacturer: the manufacturer's own currency, but only when picking it will not
 * block Create. That is the base currency (rate 1), or an active currency the real lookup can rate (`usable`, computed by getCurrencies with
 * the same resolver Create uses, so an ECB-only currency under the Aelia source does not qualify). Anything else returns null, so the dialog
 * leaves the order currency alone instead of switching it to one with no rate.
 */
export function supplierCurrencyDefault(input: {
  supplierCurrency: string | null | undefined
  baseCurrency: string
  /** Active currencies, as the dialog loaded them. */
  currencies: readonly DefaultableCurrency[]
  /** Currencies whose rate came back missing after they were defaulted: never defaulted to again in this dialog. */
  rejected?: ReadonlySet<string>
}): string | null {
  const code = input.supplierCurrency?.trim().toUpperCase()
  if (!code) return null
  if (code === input.baseCurrency.trim().toUpperCase()) return code
  if (input.rejected?.has(code)) return null
  const row = input.currencies.find((c) => c.code === code)
  return row?.usable === true ? code : null
}

export type CurrencyDefaultDecision =
  | { action: 'none' }
  | { action: 'set'; currency: string; source: string }
  | { action: 'reset' }

/**
 * What the dialog does with the order currency on this render. Pure, so it is table-tested.
 * - The user picked a currency, or the reference data is still loading: nothing.
 * - The chosen manufacturer has a defaultable currency: set it (the source name also follows a change of manufacturer that shares the currency).
 * - Otherwise, when the currency had been set from an earlier manufacturer: back to base.
 */
export function decideCurrencyDefault(input: {
  touched: boolean
  loading: boolean
  supplier: { name: string; currency: string | null | undefined } | undefined
  baseCurrency: string
  currencies: readonly DefaultableCurrency[]
  rejected?: ReadonlySet<string>
  currency: string
  /** The manufacturer the current currency was last set from, or null when it was not set from one. */
  currencySource: string | null
}): CurrencyDefaultDecision {
  if (input.touched || input.loading) return { action: 'none' }
  const target = input.supplier
    ? supplierCurrencyDefault({ supplierCurrency: input.supplier.currency, baseCurrency: input.baseCurrency, currencies: input.currencies, rejected: input.rejected })
    : null
  if (input.supplier && target) {
    if (target !== input.currency || (input.currencySource !== null && input.currencySource !== input.supplier.name)) {
      return { action: 'set', currency: target, source: input.supplier.name }
    }
    return { action: 'none' }
  }
  return input.currencySource ? { action: 'reset' } : { action: 'none' }
}

/**
 * The missing-rate backstop: a currency that was defaulted from a manufacturer and whose rate then comes back missing goes back to base,
 * and the operator is told why (a silent revert would look like the manufacturer's currency was ignored). A rate that could not be READ
 * (`lookupFailed`, a transient fault) is not proof the currency has no rate, so it neither reverts nor rejects the currency for the dialog.
 */
export function missingRateBackstop(input: {
  touched: boolean
  currencySource: string | null
  /** The rate in hand belongs to the current currency (not a previous one). */
  fxCurrent: boolean
  fx: { state: string; lookupFailed?: boolean } | null
  currency: string
  baseCurrency: string
}): { action: 'revert'; reject: string; note: string } | null {
  if (input.touched || !input.currencySource || !input.fxCurrent || input.fx?.state !== 'missing' || input.fx.lookupFailed) return null
  return {
    action: 'revert',
    reject: input.currency,
    note: `${input.currencySource}'s currency ${input.currency} has no exchange rate, so the order is left in ${input.baseCurrency}.`,
  }
}
