/**
 * WHERE THE CURRENCY SYMBOL GOES. No imports: safe in server and browser code.
 *
 * Staff screens and the older PDFs are in UK English: "£1,190.00", "€1,190.00", "$5.00", "C$5.00" in front without a
 * space; "12.00 kr" behind, with a no-break space so a narrow column never wraps between the number and the symbol.
 * A minus sign is always first ("-€1,190.00"). What a customer reads in their own language goes through
 * lib/domain/shop-emails/locale.ts, which puts the euro behind in German, French and Spanish.
 */
export type SymbolPos = 'PREFIX' | 'POSTFIX'

/** Known symbols. This map wins over the stored Currency.symbolPosition, which is PREFIX on every row. */
const CANONICAL_POSITIONS = new Map<string, SymbolPos>([
  ['£', 'PREFIX'],
  ['$', 'PREFIX'],
  ['C$', 'PREFIX'],
  ['€', 'PREFIX'],
  ['kr', 'POSTFIX'],
  ['zł', 'POSTFIX'],
  ['Kč', 'POSTFIX'],
  ['Ft', 'POSTFIX'],
  ['лв', 'POSTFIX'],
  ['kn', 'POSTFIX'],
])

const NBSP = '\u00a0'

/** `stored` decides only for a symbol the canonical map does not know. */
export function symbolPosition(symbol: string, stored?: SymbolPos): SymbolPos {
  return CANONICAL_POSITIONS.get(symbol) ?? stored ?? 'PREFIX'
}

/** `digits` (unsigned, already formatted) with its symbol in the right place. */
export function placeSymbol(digits: string, symbol: string, stored?: SymbolPos): string {
  return symbolPosition(symbol, stored) === 'POSTFIX' ? `${digits}${NBSP}${symbol}` : `${symbol}${digits}`
}

/**
 * A currency-style `Intl.NumberFormat` with the same position rule. The digits are the formatter's own text, so a
 * decimal STRING stays exact and compact notation keeps its suffix ("1.2K kr"); only a symbol that belongs behind
 * is moved.
 */
export function formatIntlMoney(formatter: Intl.NumberFormat, value: number | string): string {
  // The cast is TypeScript's and not the runtime's: the runtime reads any numeric string exactly.
  const formatted = formatter.format(value as number)
  const symbol = formatter.formatToParts(0).find((part) => part.type === 'currency')?.value
  if (!symbol || CANONICAL_POSITIONS.get(symbol) !== 'POSTFIX') return formatted
  // Symbols in the map hold no regular-expression characters.
  return `${formatted.replace(new RegExp(`\\s*${symbol}\\s*`), '')}${NBSP}${symbol}`
}
