import { formatMoney, formatMoneyCode } from '@/lib/utils'
import type { SymbolPos } from '@/lib/money-symbol'

export type CurrencySymbol = { code: string; symbol: string; symbolPosition: SymbolPos }

/** An amount held in `code`, written as the sales order list writes it. An unknown code keeps its separators too. */
export function formatInCurrency(amount: number, code: string, currencies: readonly CurrencySymbol[] = []): string {
  const currency = currencies.find((c) => c.code === code)
  return currency ? formatMoney(amount, currency.symbol, currency.symbolPosition) : formatMoneyCode(amount, code)
}
