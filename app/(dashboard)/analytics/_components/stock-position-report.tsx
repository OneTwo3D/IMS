import { Fragment } from 'react'
import Link from 'next/link'
import { Download } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { ProductType } from '@/app/generated/prisma/client'
import type { PageInfo, StockPositionFilterOptions } from '@/lib/domain/inventory/stock-position-reports'
import { cn } from '@/lib/utils'
import { ReportPageTitle } from './report-page-title'
import { ReportDatePresets, ReportWindowChip, chosenAsOfDay, type ResolvedReportWindow } from './report-date-window'
import { ReportRowLimitAlert, REPORT_NOT_COMPUTED_TEXT } from './report-row-limit-alert'
import { hasSourceLimitNotice, withoutSourceLimitNotices } from '@/lib/security/source-scan-error'
import { StockPositionFilterCombobox } from './stock-position-filter-combobox'
import { BUSINESS_DAY_ZONE_LABEL } from '@/lib/business-date'
import { appendParams, currentParams, toneClass, type SummaryTone, reportCsvHref } from './report-utils'

export type StockPositionColumn<Row> = {
  key: string
  label: string
  align?: 'left' | 'right'
  render: (row: Row) => React.ReactNode
  footer?: React.ReactNode
}

/**
 * Optional leading selection column. The page supplies the header and per-row
 * cell content (e.g. checkboxes) — this component renders the `<th>`/`<td>`
 * shells and keeps colSpans aligned. Defaults to undefined so every other
 * report renders unchanged.
 */
export type StockPositionSelectionColumn<Row> = {
  header: React.ReactNode
  cell: (row: Row, index: number) => React.ReactNode
}

export type StockPositionFilterValues = {
  asOf?: string
  dateFrom?: string
  dateTo?: string
  warehouseId?: string
  categoryId?: string
  supplierId?: string
  productType?: string
  includeZero?: boolean
  thresholdDays?: string
  pageSize?: string
  demandWindowDays?: string
  // audit-00o7: reorder-report-only filters (other reports leave these undefined).
  abcClass?: string
  urgency?: string
  search?: string
  targetCoverWeeks?: string
  // o3d-s8n.3: reorder-only. Remove stockout days from the demand average.
  ignoreStockouts?: boolean
  // reorder-only: 'supplier' lays the rows out supplier by supplier.
  groupBy?: string
  // reorder-only growth percentage, carried as typed so the page address and CSV link keep it.
  growthPercent?: string
  // slow-stock only: carried so the page address, Reset-free pagination and CSV link keep them.
  perWarehouse?: boolean
  minAgeDays?: string
  noSaleDays?: string
  minValue?: string
}

/** Optional grouped layout: each group is a header row (spanning every column) followed by its rows. Reorder uses it for the supplier view. */
export type StockPositionRowGroup<Row> = {
  key: string
  header: React.ReactNode
  /** 'warning' shades the header amber (the no-supplier group). */
  tone?: 'default' | 'warning'
  rows: Row[]
}

/** A report with a date filter must say which window it used (`resolved`). */
type StockPositionDateProps =
  | { dateMode: 'as-of' | 'range'; resolved: ResolvedReportWindow }
  | { dateMode: 'none'; resolved?: never }

type StockPositionReportPageProps<Row> = StockPositionDateProps & {
  title: string
  description: string
  reportKey: 'stock-on-hand' | 'stock-allocations' | 'negative-stock' | 'inventory-aging' | 'dead-stock' | 'slow-stock' | 'reorder' | 'backorder' | 'component-shortage'
  exportBasePath?: string
  filters: StockPositionFilterValues
  filterOptions: StockPositionFilterOptions
  pageInfo: PageInfo
  rows: Row[]
  rowKey: (row: Row, index: number) => string
  columns: StockPositionColumn<Row>[]
  summary: Array<{ label: string; value: string; tone?: SummaryTone }>
  notices?: string[]
  showIncludeZero?: boolean
  includeZeroLabel?: string
  showThresholdDays?: boolean
  showDemandWindowDays?: boolean
  // audit-00o7: extra report-specific filter controls rendered inside the GET
  // <form> (so Apply/Reset/pagination keep working). Reorder uses this for
  // ABC class / urgency / text search.
  extraFilters?: React.ReactNode
  headerActions?: React.ReactNode
  /** Optional leading checkbox/selection column (reorder report only today). */
  selectionColumn?: StockPositionSelectionColumn<Row>
  /** When set, `rows` is rendered grouped (in these groups) instead of as one flat list. */
  groups?: StockPositionRowGroup<Row>[]
}

export function StockPositionReportPage<Row>({
  title,
  description,
  reportKey,
  exportBasePath = '/api/export/stock-position',
  filters,
  filterOptions,
  pageInfo,
  rows,
  rowKey,
  columns,
  summary,
  notices = [],
  dateMode,
  resolved,
  showIncludeZero = true,
  includeZeroLabel = 'Include zero rows',
  showThresholdDays = false,
  showDemandWindowDays = false,
  extraFilters,
  headerActions,
  selectionColumn,
  groups,
}: StockPositionReportPageProps<Row>) {
  const params = currentParams(filters)
  const csvHref = reportCsvHref(exportBasePath, params, { type: reportKey, ...(dateMode === 'range' ? { dateFrom: resolved.dateFrom ?? undefined, dateTo: resolved.dateTo ?? undefined } : {}) })
  const previousHref = `?${appendParams(params, { page: pageInfo.page - 1 })}`
  const nextHref = `?${appendParams(params, { page: pageInfo.page + 1 })}`

  const notComputed = hasSourceLimitNotice(notices)
  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <ReportPageTitle title={title} description={description} notices={withoutSourceLimitNotices(notices)} />
          {dateMode !== 'none' && <ReportWindowChip resolved={resolved} mode={dateMode} />}
        </div>
        <div className="flex w-fit items-center gap-2">
          {headerActions}
          <a href={csvHref} className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'w-fit')}>
            <Download className="mr-2 h-4 w-4" />
            CSV
          </a>
        </div>
      </div>

      <ReportRowLimitAlert notices={notices} />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {summary.map((item) => (
          <div key={item.label} className="rounded-md border p-3">
            <p className="text-xs text-muted-foreground">{item.label}</p>
            <p className={`mt-1 text-xl font-semibold tabular-nums ${toneClass(item.tone)}`}>{notComputed ? '—' : item.value}</p>
          </div>
        ))}
      </div>

      <form className="rounded-md border bg-muted/20 p-3">
        <input type="hidden" name="page" value="1" />
        {dateMode === 'range' && <ReportDatePresets params={params} resolved={resolved} />}
        <div className="grid gap-3 md:grid-cols-3 lg:grid-cols-6">
          {dateMode === 'as-of' && (
            <div className="space-y-1.5">
              <Label htmlFor="asOf">As of ({BUSINESS_DAY_ZONE_LABEL})</Label>
              <Input key={chosenAsOfDay(resolved, filters.asOf)} id="asOf" name="asOf" type="date" defaultValue={chosenAsOfDay(resolved, filters.asOf)} className="h-9" />
            </div>
          )}
          {dateMode === 'range' && (
            <>
              <div className="space-y-1.5">
                <Label htmlFor="dateFrom">From ({BUSINESS_DAY_ZONE_LABEL})</Label>
                <Input key={resolved.dateFrom ?? ''} id="dateFrom" name="dateFrom" type="date" defaultValue={resolved.dateFrom ?? ''} className="h-9" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="dateTo">To ({BUSINESS_DAY_ZONE_LABEL})</Label>
                <Input key={resolved.dateTo ?? ''} id="dateTo" name="dateTo" type="date" defaultValue={resolved.dateTo ?? ''} className="h-9" />
              </div>
            </>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="warehouseId">Warehouse</Label>
            <StockPositionFilterCombobox
              key={`warehouse:${filters.warehouseId ?? ''}`}
              id="warehouseId"
              name="warehouseId"
              type="warehouse"
              allLabel="All warehouses"
              value={filters.warehouseId}
              initialOptions={filterOptions.warehouses}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="categoryId">Category</Label>
            <StockPositionFilterCombobox
              key={`category:${filters.categoryId ?? ''}`}
              id="categoryId"
              name="categoryId"
              type="category"
              allLabel="All categories"
              value={filters.categoryId}
              initialOptions={filterOptions.categories}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="supplierId">Supplier</Label>
            <StockPositionFilterCombobox
              key={`supplier:${filters.supplierId ?? ''}`}
              id="supplierId"
              name="supplierId"
              type="supplier"
              allLabel="All suppliers"
              value={filters.supplierId}
              initialOptions={filterOptions.suppliers}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="productType">Type</Label>
            <select id="productType" name="productType" defaultValue={filters.productType ?? ''} className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
              <option value="">All types</option>
              {filterOptions.productTypes.map((type: ProductType) => (
                <option key={type} value={type}>{type}</option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pageSize">Rows</Label>
            <select id="pageSize" name="pageSize" defaultValue={filters.pageSize ?? '100'} className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
              <option value="50">50</option>
              <option value="100">100</option>
              <option value="250">250</option>
              <option value="500">500</option>
            </select>
          </div>
          {showThresholdDays && (
            <div className="space-y-1.5">
              <Label htmlFor="thresholdDays">No sales for</Label>
              <Input id="thresholdDays" name="thresholdDays" type="number" min="1" step="1" list="thresholdDaysOptions" defaultValue={filters.thresholdDays ?? '90'} className="h-9" />
              <datalist id="thresholdDaysOptions">
                <option value="30" />
                <option value="60" />
                <option value="90" />
                <option value="180" />
                <option value="365" />
                <option value="730" />
              </datalist>
            </div>
          )}
          {showDemandWindowDays && (
            <div className="space-y-1.5">
              <Label htmlFor="thresholdDays">Demand window</Label>
              <Input id="thresholdDays" name="thresholdDays" type="number" min="1" step="1" list="demandWindowOptions" defaultValue={filters.thresholdDays ?? filters.demandWindowDays ?? '90'} className="h-9" />
              <datalist id="demandWindowOptions">
                <option value="30" />
                <option value="60" />
                <option value="90" />
                <option value="180" />
                <option value="365" />
              </datalist>
            </div>
          )}
          {extraFilters}
        </div>
        <div className="mt-3 flex items-center justify-between gap-3">
          {showIncludeZero ? (
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              <input type="checkbox" name="includeZero" value="1" defaultChecked={filters.includeZero} className="rounded border-input" />
              {includeZeroLabel}
            </label>
          ) : <span />}
          <div className="flex gap-2">
            <Link href={`/analytics/${reportKey}`} className={buttonVariants({ variant: 'outline', size: 'sm' })}>Reset</Link>
            <Button size="sm" type="submit">Apply</Button>
          </div>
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
              {selectionColumn && (
                <TableHead className="w-10 text-center">{selectionColumn.header}</TableHead>
              )}
              {columns.map((column) => (
                <TableHead key={column.key} className={column.align === 'right' ? 'text-right' : ''}>{column.label}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {(groups ?? [{ key: '__flat__', header: null, rows }]).map((group) => (
              <Fragment key={group.key}>
                {groups && (
                  <TableRow className={group.tone === 'warning' ? 'bg-amber-50 hover:bg-amber-50' : 'bg-muted/40 hover:bg-muted/40'} data-testid="report-group-header">
                    <TableCell colSpan={columns.length + (selectionColumn ? 1 : 0)} className="py-2 text-sm font-medium">{group.header}</TableCell>
                  </TableRow>
                )}
                {group.rows.map((row, index) => (
                  <TableRow key={rowKey(row, index)}>
                    {selectionColumn && (
                      <TableCell className="text-center">{selectionColumn.cell(row, index)}</TableCell>
                    )}
                    {columns.map((column) => (
                      <TableCell key={column.key} className={column.align === 'right' ? 'text-right tabular-nums whitespace-nowrap' : ''}>
                        {column.render(row)}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </Fragment>
            ))}
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={columns.length + (selectionColumn ? 1 : 0)} className="py-10 text-center text-sm text-muted-foreground">{notComputed ? REPORT_NOT_COMPUTED_TEXT : 'No rows match the current filters.'}</TableCell>
              </TableRow>
            )}
          </TableBody>
          {columns.some((column) => column.footer != null) && (
            <tfoot className="border-t bg-muted/30 font-medium">
              <tr>
                {selectionColumn && <td className="px-3 py-2" />}
                {columns.map((column) => (
                  <td key={column.key} className={`px-3 py-2 text-sm ${column.align === 'right' ? 'text-right tabular-nums whitespace-nowrap' : ''}`}>
                    {notComputed ? (column.footer != null ? '—' : null) : (column.footer ?? null)}
                  </td>
                ))}
              </tr>
            </tfoot>
          )}
        </Table>
      </div>

      <div className="flex items-center justify-end gap-2">
        <Link
          href={pageInfo.hasPreviousPage ? previousHref : '#'}
          aria-disabled={!pageInfo.hasPreviousPage}
          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), !pageInfo.hasPreviousPage && 'pointer-events-none opacity-50')}
        >
          Previous
        </Link>
        <Link
          href={pageInfo.hasNextPage ? nextHref : '#'}
          aria-disabled={!pageInfo.hasNextPage}
          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), !pageInfo.hasNextPage && 'pointer-events-none opacity-50')}
        >
          Next
        </Link>
      </div>
    </div>
  )
}
