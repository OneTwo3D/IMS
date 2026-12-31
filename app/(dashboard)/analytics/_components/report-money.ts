import type { ReactNode } from 'react'
import { formatReportMoney, reportMoneyCurrency } from '@/lib/ui/report-money'

export type ReportBaseCurrency = { code: string; symbol: string }

/** The `money` kind on a report column. */
export type ReportMoneyColumn<Row> = {
  kind?: 'money'
  /** The row's currency code. Left out = the base currency; null = no single currency. */
  currency?: (row: Row) => string | null
  /** The totals row's currency, the same way. */
  footerCurrency?: string | null
}

/** The `money` kind on a summary card. */
export type ReportMoneySummaryItem = {
  kind?: 'money'
  currency?: string | null
}

function money(node: ReactNode, code: string | null | undefined, base: ReportBaseCurrency | undefined): ReactNode {
  if (typeof node !== 'string' && typeof node !== 'number') return node
  return formatReportMoney(String(node), reportMoneyCurrency(code, base))
}

export function reportCell<Row>(column: ReportMoneyColumn<Row> & { render: (row: Row) => ReactNode }, row: Row, base?: ReportBaseCurrency): ReactNode {
  const node = column.render(row)
  return column.kind === 'money' ? money(node, column.currency?.(row), base) : node
}

export function reportFooter<Row>(column: ReportMoneyColumn<Row> & { footer?: ReactNode }, base?: ReportBaseCurrency): ReactNode {
  return column.kind === 'money' ? money(column.footer, column.footerCurrency, base) : column.footer
}

export function reportSummaryValue(item: ReportMoneySummaryItem & { value: string }, base?: ReportBaseCurrency): ReactNode {
  return item.kind === 'money' ? money(item.value, item.currency, base) : item.value
}
