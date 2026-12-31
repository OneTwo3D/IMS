import { createElement, type ReactNode } from 'react'
import { formatReportMoney, reportMoneyCurrency } from '@/lib/ui/report-money'

export type ReportBaseCurrency = { code: string; symbol: string }

/** One amount per currency, for a total that would otherwise add currencies together. */
export type CurrencyAmounts = Array<{ currency: string; value: string }>

/** The `money` kind on a report column. */
export type ReportMoneyColumn<Row> = {
  kind?: 'money'
  /** The row's currency code. Left out = the base currency; null = no single currency. */
  currency?: (row: Row) => string | null
  /** The totals row's currency, the same way. */
  footerCurrency?: string | null
  /** The totals row, one line per currency. Used instead of `footer` when set. */
  footerAmounts?: CurrencyAmounts
}

/** The `money` kind on a summary card. */
export type ReportMoneySummaryItem = {
  kind?: 'money'
  currency?: string | null
  /** One line per currency. Used instead of `value` when not empty. */
  amounts?: CurrencyAmounts
}

function money(node: ReactNode, code: string | null | undefined, base: ReportBaseCurrency | undefined): ReactNode {
  if (typeof node !== 'string' && typeof node !== 'number') return node
  return formatReportMoney(String(node), reportMoneyCurrency(code, base))
}

/** One line per currency, each with its own symbol. */
function stacked(amounts: CurrencyAmounts, base: ReportBaseCurrency | undefined): ReactNode {
  return amounts.map(({ currency, value }) => createElement('span', { key: currency, className: 'block' }, money(value, currency, base)))
}

export function reportCell<Row>(column: ReportMoneyColumn<Row> & { render: (row: Row) => ReactNode }, row: Row, base?: ReportBaseCurrency): ReactNode {
  const node = column.render(row)
  return column.kind === 'money' ? money(node, column.currency?.(row), base) : node
}

export function reportFooter<Row>(column: ReportMoneyColumn<Row> & { footer?: ReactNode }, base?: ReportBaseCurrency): ReactNode {
  if (column.kind !== 'money') return column.footer
  if (column.footerAmounts?.length) return stacked(column.footerAmounts, base)
  return money(column.footer, column.footerCurrency, base)
}

export function reportSummaryValue(item: ReportMoneySummaryItem & { value: string }, base?: ReportBaseCurrency): ReactNode {
  if (item.kind !== 'money') return item.value
  if (item.amounts?.length) return stacked(item.amounts, base)
  return money(item.value, item.currency, base)
}
