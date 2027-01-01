/**
 * Screen formatting of report money. Imports only the import-free symbol rule: safe in server and browser code.
 *
 * The input is the report's own text: a plain decimal string, possibly with a bound mark or words around it
 * ("at most 12.5", "12.5 ≤") or several amounts ("1 / 2 / 3"). Every number in it is formatted in place and
 * the rest is kept, so a bound stays attached to its figure. Text with no number ("Withheld") is unchanged.
 *
 * Nothing is rounded: the digits are read as the decimal string they are (never through a double), padded
 * to two decimals, and a figure with more (a unit cost) keeps them, without trailing zeros.
 */

import { formatIntlMoney, placeSymbol } from '@/lib/money-symbol'

/** The organisation's base currency symbol, a foreign ISO code, or null for a sum that has no one currency. */
export type ReportMoneyCurrency = { symbol: string } | { code: string } | null

const NUMBER = /-?\d+(?:\.\d+)?/g

function formatAmount(token: string, currency: ReportMoneyCurrency): string {
  const negative = token.startsWith('-')
  const digits = negative ? token.slice(1) : token
  const options = {
    minimumFractionDigits: 2,
    // Trailing zeros beyond two decimals say nothing (9.600000 is 9.60); every other digit is kept.
    maximumFractionDigits: Math.max(2, digits.split('.')[1]?.replace(/0+$/, '').length ?? 0),
  }
  const isZero = !/[1-9]/.test(digits)
  const sign = negative && !isZero ? '-' : ''
  const exact = digits as `${number}`
  if (currency && 'code' in currency) {
    // 'symbol', not 'narrowSymbol': US$ and CA$ stay distinct from a base currency of $.
    if (/^[A-Z]{3}$/.test(currency.code)) {
      return `${sign}${formatIntlMoney(new Intl.NumberFormat('en-GB', { ...options, style: 'currency', currency: currency.code, currencyDisplay: 'symbol' }), exact)}`
    }
    return `${sign}${new Intl.NumberFormat('en-GB', options).format(exact)}`
  }
  const grouped = new Intl.NumberFormat('en-GB', options).format(exact)
  return `${sign}${currency ? placeSymbol(grouped, currency.symbol) : grouped}`
}

export function formatReportMoney(text: string, currency: ReportMoneyCurrency): string {
  return text.replace(NUMBER, (token) => formatAmount(token, currency))
}

/**
 * The currency a row or total is in. `undefined` = the base currency. A code equal to the base code is the
 * base currency; anything that is not one currency ("Multiple", null) gets no symbol at all.
 */
export function reportMoneyCurrency(
  code: string | null | undefined,
  base: { code: string; symbol: string } | undefined,
): ReportMoneyCurrency {
  if (code === undefined || (base && code === base.code)) return base ? { symbol: base.symbol } : null
  if (code === null || !/^[A-Z]{3}$/.test(code)) return null
  return { code }
}
