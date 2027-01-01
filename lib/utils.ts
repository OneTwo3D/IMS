import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"
import { roundScaledForBound, type DerivedFigureBound } from '@/lib/domain/sales/derived-figure-bound'
import { formatIntlMoney, placeSymbol, type SymbolPos } from '@/lib/money-symbol'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

// ---------------------------------------------------------------------------
// Currency formatting
// ---------------------------------------------------------------------------
// Where the symbol goes is one shared rule, in lib/money-symbol.ts.
export type { SymbolPos }

/**
 * THE screen money formatter: en-GB grouping, the symbol where its currency puts it, a leading minus.
 *
 *   formatMoney(12345.67, '£')  -> "£12,345.67"
 *   formatMoney(23.99, '€')     -> "€23.99"      (same as formatMoneyCode(23.99, 'EUR'))
 *   formatMoney(-5, '£')        -> "-£5.00"
 *   formatMoney(null, '£')      -> "—"
 *
 * The digits are the caller's (`digits`, default 2); pass the currency's own precision for JPY (0) or KWD (3),
 * or use `formatMoneyCode`, which reads it from the currency code. `position` (the stored one) decides only for
 * a symbol the shared rule does not know. Documents (PDF, e-mail, invoice) go through
 * `formatMoneyDocument`.
 */
export function formatMoney(
  amount: number | null | undefined,
  symbol: string,
  position?: SymbolPos,
  digits: number = 2,
): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '\u2014'
  const abs = new Intl.NumberFormat('en-GB', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(Math.abs(amount))
  const isZero = Number(abs.replace(/,/g, '')) === 0
  return `${amount < 0 && !isZero ? '-' : ''}${placeSymbol(abs, symbol, position)}`
}

/**
 * The DOCUMENT money formatter (PDF, e-mail, invoice, credit note): UK English like the screens, "€1,250.50", with the
 * digits rounded by toFixed.
 *
 * Pass `position` whenever it's available on the current Currency row: it decides for a symbol the shared rule
 * does not know.
 */
export function formatMoneyDocument(
  amount: number,
  symbol: string,
  position?: SymbolPos,
  digits: number = 2,
): string {
  const abs = Math.abs(amount).toFixed(digits).replace(/\B(?<!\.\d*)(?=(\d{3})+(?!\d))/g, ',')
  const sign = amount < 0 ? '-' : ''
  return `${sign}${placeSymbol(abs, symbol, position)}`
}

/**
 * `formatMoney` for a decimal STRING already rounded to its display precision (o3d-0868): the digits are printed
 * as they are, never through a Number. Refuses nothing: the caller rounds, in its figure's own direction.
 */
export function formatMoneyDecimalString(
  amount: string,
  symbol: string,
  position?: SymbolPos,
): string {
  const negative = amount.startsWith('-')
  const abs = negative ? amount.slice(1) : amount
  const sign = negative ? '-' : ''
  return `${sign}${placeSymbol(abs, symbol, position)}`
}

type MoneyCodeOptions = {
  locale?: string
  minimumFractionDigits?: number
  maximumFractionDigits?: number
  notation?: 'standard' | 'compact'
}

export function formatMoneyCode(
  amount: number,
  currencyCode: string,
  options?: MoneyCodeOptions,
): string {
  return formatMoneyCodeOfValue(amount, currencyCode, options)
}

/**
 * `formatMoneyCode` FOR A FIGURE THAT MUST NOT PASS THROUGH FLOAT64 (o3d-rv4a r3, Codex round 3 HIGH).
 *
 * `Intl.NumberFormat#format` accepts a DECIMAL STRING and reads it as an exact mathematical value
 * (Intl.NumberFormat v3, ES2023). `Number(...)` on the same text first snaps it to the nearest double,
 * and NEAREST is the one direction a bounded figure cannot survive: `Number('90071992547409.990000')`
 * is 90071992547409.984375, so a COGS row whose true completed-basis revenue is 90071992547409.989917
 * printed a ceiling of 90071992547409.98 — below the truth it claimed to be at or above. The defect is
 * invisible below 2^53 and unavoidable above it, because there the gap between representable doubles
 * (0.015625 at 9e13) is wider than the hundredth being rounded to.
 *
 * AND THE PRECISION IS THE CURRENCY'S, PINNED, SO NOTHING HERE ROUNDS AGAIN (o3d-rv4a r4, Codex round 4
 * HIGH). Round 3 rounded every amount to two decimals and then let `Intl` apply the currency's own
 * precision on top: a yen ceiling of 100.004 went to 100.01 and printed `¥100 ≤`, below the figure, and
 * an exact dinar figure of 100.004 printed `KWD 100.000`. So the caller rounds in its bound's direction
 * to `moneyCodeFractionDigits(currency)` — the digits THIS formatter prints for that currency — and
 * this function pins minimum and maximum fraction digits to exactly that and REFUSES a string with
 * more decimals, because pinning alone would let `Intl` round a longer string to nearest in silence.
 */
export function formatMoneyCodeExact(
  amount: string,
  currencyCode: string,
  options: { fractionDigits: number; locale?: string },
): string {
  const { fractionDigits } = options
  const match = /^-?\d+(?:\.(\d+))?$/.exec(amount)
  if (!match) throw new RangeError(`formatMoneyCodeExact needs a plain decimal string, got ${JSON.stringify(amount)}`)
  const decimals = match[1]?.length ?? 0
  if (decimals > fractionDigits) {
    throw new RangeError(
      `formatMoneyCodeExact would have to round ${amount} to ${fractionDigits} decimals for ${currencyCode}; round it in the figure's own direction first`,
    )
  }
  return formatMoneyCodeOfValue(amount, currencyCode, {
    locale: options.locale,
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  })
}

/**
 * THE FRACTION DIGITS `formatMoneyCodeExact` PRINTS FOR A CURRENCY — read off the formatter itself.
 *
 * Deliberately NOT `currencyMinorUnits` (lib/domain/math/decimal.ts). That is the ISO 4217 table, and
 * ICU's currency data disagrees with it on seventeen currencies: HUF, IDR, COP, PKR and others are two
 * decimals in ISO and printed with none. A bound rounded to the ISO digits and printed at ICU's would be
 * rounded twice, which is round 4's defect again. The only precision a second rounding cannot undo is
 * the one the formatter will print.
 */
export function moneyCodeFractionDigits(currencyCode: string, options?: { locale?: string }): number {
  return new Intl.NumberFormat(options?.locale ?? 'en-GB', {
    style: 'currency',
    currency: currencyCode,
    currencyDisplay: 'narrowSymbol',
  }).resolvedOptions().maximumFractionDigits ?? 2
}

function formatMoneyCodeOfValue(
  amount: number | string,
  currencyCode: string,
  options?: MoneyCodeOptions,
): string {
  const formatter = new Intl.NumberFormat(options?.locale ?? 'en-GB', {
    style: 'currency',
    currency: currencyCode,
    currencyDisplay: 'narrowSymbol',
    minimumFractionDigits: options?.minimumFractionDigits,
    maximumFractionDigits: options?.maximumFractionDigits,
    notation: options?.notation,
  })
  return formatIntlMoney(formatter, amount)
}

export function formatCompactMoneyCode(
  amount: number,
  currencyCode: string,
  options?: {
    locale?: string
    maximumFractionDigits?: number
  },
): string {
  return formatMoneyCode(amount, currencyCode, {
    locale: options?.locale,
    notation: 'compact',
    maximumFractionDigits: options?.maximumFractionDigits ?? 1,
  })
}

export function formatCompactMoney(
  amount: number,
  symbol: string,
  position?: SymbolPos,
  maximumFractionDigits: number = 1,
  /** The figure's bound mark, where it carries one: the shortened figure is rounded toward it, not to nearest. */
  bound?: DerivedFigureBound,
): string {
  const abs = Math.abs(amount)
  let value = abs
  let suffix = ''
  let unit = 1
  if (abs >= 1_000_000) {
    unit = 1_000_000
    suffix = 'M'
  } else if (abs >= 1_000) {
    unit = 1_000
    suffix = 'K'
  }
  value = abs / unit
  const digits = suffix ? maximumFractionDigits : 2
  // The direction applies to the SIGNED figure: an upper bound on a negative one shrinks its size.
  if (bound === 'upper' || bound === 'lower') {
    const scale = 10 ** digits
    value = Math.abs(roundScaledForBound((amount / unit) * scale, scale, bound))
  }
  if (!Number.isFinite(value)) return formatMoney(value, symbol)
  const sign = amount < 0 ? '-' : ''
  // The suffix belongs to the digits, so the symbol is placed after it is attached ("1.2K kr").
  const figure = new Intl.NumberFormat('en-GB', { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(Math.abs(value))
  return `${sign}${placeSymbol(`${figure}${suffix}`, symbol, position)}`
}
