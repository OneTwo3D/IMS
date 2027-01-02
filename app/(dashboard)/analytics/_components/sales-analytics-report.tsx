import Link from 'next/link'
import { Download } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { Input } from '@/components/ui/input'
import { ExportLink } from '@/components/export/export-link'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { PageInfo } from '@/lib/domain/inventory/stock-position-reports'
import type { SalesAnalyticsGroupBy, SalesCurrencyMode } from '@/lib/domain/sales/sales-fulfillment-analytics'
import { cn } from '@/lib/utils'
import { ReportPageTitle } from './report-page-title'
import { ReportDatePresets, ReportWindowChip, type ResolvedReportWindow } from './report-date-window'
import { ReportRowLimitAlert, REPORT_NOT_COMPUTED_TEXT } from './report-row-limit-alert'
import { hasSourceLimitNotice, withoutSourceLimitNotices } from '@/lib/security/source-scan-error'
import { BUSINESS_DAY_ZONE_LABEL } from '@/lib/business-date'
import { appendParams, currentParams, toneClass, type SummaryTone, reportCsvHref } from './report-utils'
import { reportCell, reportFooter, reportSummaryValue, type ReportBaseCurrency, type ReportMoneyColumn, type ReportMoneySummaryItem } from './report-money'

export type SalesAnalyticsFilterValues = {
  dateFrom?: string
  dateTo?: string
  groupBy?: SalesAnalyticsGroupBy
  currencyMode?: SalesCurrencyMode
  pageSize?: string
}

export type SalesAnalyticsColumn<Row> = ReportMoneyColumn<Row> & {
  key: string
  label: string
  align?: 'left' | 'right'
  render: (row: Row) => React.ReactNode
  footer?: React.ReactNode
}

type SalesAnalyticsReportPageProps<Row> = {
  title: string
  description: string
  reportKey: 'sales' | 'customers' | 'margin' | 'returns' | 'fulfillment' | 'throughput'
  filters: SalesAnalyticsFilterValues
  pageInfo: PageInfo
  rows: Row[]
  rowKey: (row: Row, index: number) => string
  columns: Array<SalesAnalyticsColumn<Row>>
  summary: Array<ReportMoneySummaryItem & { label: string; value: string; tone?: SummaryTone }>
  /** Needed by every page with a `money` column or summary. */
  baseCurrency?: ReportBaseCurrency
  notices?: string[]
  /** The window the report used: fills the date inputs, the chip under the title and the CSV link. */
  resolved: ResolvedReportWindow
  showGroupBy?: boolean
  groupByOptions?: ReadonlyArray<{ value: SalesAnalyticsGroupBy; label: string }>
  showCurrencyMode?: boolean
}

const DEFAULT_GROUP_BY_OPTIONS: Array<{ value: SalesAnalyticsGroupBy; label: string }> = [
  { value: 'product', label: 'Product' },
  { value: 'category', label: 'Category' },
  { value: 'customer', label: 'Customer' },
  { value: 'channel', label: 'Channel' },
]

export function SalesAnalyticsReportPage<Row>({
  title,
  description,
  reportKey,
  filters,
  pageInfo,
  rows,
  rowKey,
  columns,
  summary,
  baseCurrency,
  notices = [],
  resolved,
  showGroupBy = false,
  groupByOptions = DEFAULT_GROUP_BY_OPTIONS,
  showCurrencyMode = false,
}: SalesAnalyticsReportPageProps<Row>) {
  const params = currentParams(filters)
  const csvHref = reportCsvHref('/api/export/sales-analytics', params, { report: reportKey, dateFrom: resolved.dateFrom ?? undefined, dateTo: resolved.dateTo ?? undefined })
  const previousHref = `?${appendParams(params, { page: pageInfo.page - 1 })}`
  const nextHref = `?${appendParams(params, { page: pageInfo.page + 1 })}`

  const notComputed = hasSourceLimitNotice(notices)
  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <ReportPageTitle title={title} description={description} notices={withoutSourceLimitNotices(notices)} />
          <ReportWindowChip resolved={resolved} />
        </div>
        <ExportLink href={csvHref} className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'w-fit')}>
          <Download className="mr-2 h-4 w-4" />
          CSV
        </ExportLink>
      </div>

      <ReportRowLimitAlert notices={notices} />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {summary.map((item) => (
          <div key={item.label} className="rounded-md border p-3">
            <p className="text-xs text-muted-foreground">{item.label}</p>
            <p className={`mt-1 text-xl font-semibold tabular-nums ${toneClass(item.tone)}`}>{notComputed ? '—' : reportSummaryValue(item, baseCurrency)}</p>
          </div>
        ))}
      </div>

      <form className="rounded-md border bg-muted/20 p-3">
        <input type="hidden" name="page" value="1" />
        <ReportDatePresets params={params} resolved={resolved} />
        <div className="grid gap-3 md:grid-cols-3 lg:grid-cols-6">
          <div className="space-y-1.5">
            <Label htmlFor="dateFrom">From ({BUSINESS_DAY_ZONE_LABEL})</Label>
            <Input key={resolved.dateFrom ?? ''} id="dateFrom" name="dateFrom" type="date" defaultValue={resolved.dateFrom ?? ''} className="h-9" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="dateTo">To ({BUSINESS_DAY_ZONE_LABEL})</Label>
            <Input key={resolved.dateTo ?? ''} id="dateTo" name="dateTo" type="date" defaultValue={resolved.dateTo ?? ''} className="h-9" />
          </div>
          {showGroupBy && (
            <div className="space-y-1.5">
              <Label htmlFor="groupBy">Group by</Label>
              <select id="groupBy" name="groupBy" defaultValue={filters.groupBy ?? 'product'} className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
                {groupByOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </div>
          )}
          {showCurrencyMode && (
            <div className="space-y-1.5">
              <Label htmlFor="currencyMode">Currency</Label>
              <select id="currencyMode" name="currencyMode" defaultValue={filters.currencyMode ?? 'base'} className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
                <option value="base">Base currency</option>
                <option value="foreign">Original</option>
              </select>
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="pageSize">Rows</Label>
            <select id="pageSize" name="pageSize" defaultValue={filters.pageSize ?? '100'} className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
              <option value="50">50</option>
              <option value="100">100</option>
              <option value="250">250</option>
              <option value="500">500</option>
            </select>
          </div>
        </div>
        <div className="mt-3 flex justify-end gap-2">
          <Link href={`/analytics/${reportKey}`} className={buttonVariants({ variant: 'outline', size: 'sm' })}>Reset</Link>
          <Button size="sm" type="submit">Apply</Button>
        </div>
      </form>


      <div className="rounded-md border">
        <div className="flex items-center justify-between border-b bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          <span>{notComputed ? 'Report not computed' : `${pageInfo.totalRows.toLocaleString()} rows`}</span>
          {!notComputed && <span>Page {pageInfo.page} of {pageInfo.totalPages}</span>}
        </div>
        <Table containerClassName="max-h-[calc(100vh-22rem)]">
          <TableHeader className="bg-muted/50">
            <TableRow>
              {columns.map((column) => (
                <TableHead key={column.key} className={column.align === 'right' ? 'text-right' : ''}>{column.label}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={columns.length} className="py-8 text-center text-sm text-muted-foreground">{notComputed ? REPORT_NOT_COMPUTED_TEXT : 'No rows for the selected filters.'}</TableCell>
              </TableRow>
            ) : rows.map((row, index) => (
              <TableRow key={rowKey(row, index)}>
                {columns.map((column) => (
                  <TableCell key={column.key} className={column.align === 'right' ? 'text-right tabular-nums whitespace-nowrap' : ''}>{reportCell(column, row, baseCurrency)}</TableCell>
                ))}
              </TableRow>
            ))}
            {rows.length > 0 && columns.some((column) => column.footer != null) && (
              <TableRow className="bg-muted/30 font-medium">
                {columns.map((column) => (
                  <TableCell key={column.key} className={column.align === 'right' ? 'text-right tabular-nums whitespace-nowrap' : ''}>{notComputed ? (column.footer != null ? '—' : null) : (reportFooter(column, baseCurrency) ?? null)}</TableCell>
                ))}
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      <div className="flex items-center justify-end gap-2">
        <Link
          href={previousHref}
          aria-disabled={!pageInfo.hasPreviousPage}
          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), !pageInfo.hasPreviousPage && 'pointer-events-none opacity-50')}
        >
          Previous
        </Link>
        <Link
          href={nextHref}
          aria-disabled={!pageInfo.hasNextPage}
          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), !pageInfo.hasNextPage && 'pointer-events-none opacity-50')}
        >
          Next
        </Link>
      </div>
    </div>
  )
}
