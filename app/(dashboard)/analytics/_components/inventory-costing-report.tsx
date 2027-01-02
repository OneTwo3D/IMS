import Link from 'next/link'
import { Download } from 'lucide-react'
import { LandedCostMethod } from '@/app/generated/prisma/client'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { Input } from '@/components/ui/input'
import { ExportLink } from '@/components/export/export-link'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { CogsGroupBy, InventoryCostingFilterUiValues, InventoryCostingGroupBy, InventoryCostingReportType } from '@/lib/domain/inventory/inventory-costing-reports'
import type { PageInfo, StockPositionFilterOptions } from '@/lib/domain/inventory/stock-position-reports'
import { COMBOBOX_THRESHOLD } from '@/lib/ui/select-policy'
import { cn } from '@/lib/utils'
import { ReportPageTitle } from './report-page-title'
import { ReportDatePresets, ReportWindowChip, chosenAsOfDay, type ResolvedReportWindow } from './report-date-window'
import { ReportRowLimitAlert, REPORT_NOT_COMPUTED_TEXT } from './report-row-limit-alert'
import { hasSourceLimitNotice, withoutSourceLimitNotices } from '@/lib/security/source-scan-error'
import { StockPositionFilterCombobox } from './stock-position-filter-combobox'
import { BUSINESS_DAY_ZONE_LABEL } from '@/lib/business-date'
import { appendParams, currentParams, toneClass, type SummaryTone, reportCsvHref } from './report-utils'

export type InventoryCostingColumn<Row> = {
  key: string
  label: string
  align?: 'left' | 'right'
  render: (row: Row) => React.ReactNode
  footer?: React.ReactNode
}

type InventoryCostingReportPageProps<Row> = {
  title: string
  description: string
  reportKey: InventoryCostingReportType
  filters: InventoryCostingFilterUiValues
  filterOptions: StockPositionFilterOptions
  pageInfo: PageInfo
  rows: Row[]
  rowKey: (row: Row, index: number) => string
  columns: Array<InventoryCostingColumn<Row>>
  summary: Array<{ label: string; value: string; tone?: SummaryTone }>
  notices?: string[]
  /** The window the report used: fills the date inputs, the chip under the title and the CSV link. */
  resolved: ResolvedReportWindow
  dateMode: 'as-of' | 'period'
  showGroupBy?: boolean
  groupByOptions?: ReadonlyArray<{ value: InventoryCostingGroupBy; label: string }>
  showLandedCostMethod?: boolean
  showIncludeZero?: boolean
}

const COGS_GROUP_OPTIONS: Array<{ value: CogsGroupBy; label: string }> = [
  { value: 'product', label: 'Product' },
  { value: 'category', label: 'Category' },
  { value: 'warehouse', label: 'Warehouse' },
  { value: 'customer', label: 'Customer' },
  { value: 'channel', label: 'Channel' },
]

export function InventoryCostingReportPage<Row>({
  title,
  description,
  reportKey,
  filters,
  filterOptions,
  pageInfo,
  rows,
  rowKey,
  columns,
  summary,
  notices = [],
  resolved,
  dateMode,
  showGroupBy = false,
  groupByOptions = COGS_GROUP_OPTIONS,
  showLandedCostMethod = false,
  showIncludeZero = false,
}: InventoryCostingReportPageProps<Row>) {
  const params = currentParams(filters)
  const csvHref = reportCsvHref('/api/export/inventory-costing', params, { report: reportKey, ...(dateMode === 'period' ? { dateFrom: resolved.dateFrom ?? undefined, dateTo: resolved.dateTo ?? undefined } : {}) })
  const previousHref = `?${appendParams(params, { page: pageInfo.page - 1 })}`
  const nextHref = `?${appendParams(params, { page: pageInfo.page + 1 })}`

  const notComputed = hasSourceLimitNotice(notices)
  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <ReportPageTitle title={title} description={description} notices={withoutSourceLimitNotices(notices)} />
          <ReportWindowChip resolved={resolved} mode={dateMode === 'as-of' ? 'as-of' : 'range'} />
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
            <p className={`mt-1 text-xl font-semibold tabular-nums ${toneClass(item.tone)}`}>{notComputed ? '—' : item.value}</p>
          </div>
        ))}
      </div>

      <form className="rounded-md border bg-muted/20 p-3">
        <input type="hidden" name="page" value="1" />
        {dateMode === 'period' && <ReportDatePresets params={params} resolved={resolved} />}
        <div className="grid gap-3 md:grid-cols-3 lg:grid-cols-6">
          {dateMode === 'as-of' ? (
            <div className="space-y-1.5">
              <Label htmlFor="asOf">As of ({BUSINESS_DAY_ZONE_LABEL})</Label>
              <Input key={chosenAsOfDay(resolved, filters.asOf)} id="asOf" name="asOf" type="date" defaultValue={chosenAsOfDay(resolved, filters.asOf)} className="h-9" />
            </div>
          ) : (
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
            <Label htmlFor="product">Product</Label>
            <Input id="product" name="product" defaultValue={filters.product ?? ''} className="h-9" placeholder="SKU or name" />
          </div>
          {showGroupBy && (
            <div className="space-y-1.5">
              <Label htmlFor="groupBy">Group by</Label>
              <select id="groupBy" name="groupBy" defaultValue={filters.groupBy ?? 'product'} className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
                {groupByOptions.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </div>
          )}
          {showLandedCostMethod && (
            <div className="space-y-1.5">
              <Label htmlFor="landedCostMethod">Method</Label>
              {/* Native select is intentional for enum filters below COMBOBOX_THRESHOLD options. */}
              <select id="landedCostMethod" name="landedCostMethod" defaultValue={filters.landedCostMethod ?? ''} className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
                <option value="">All methods</option>
                {Object.values(LandedCostMethod).map((method) => (
                  <option key={method} value={method}>{method}</option>
                ))}
              </select>
              <p className="sr-only">Searchable controls start at {COMBOBOX_THRESHOLD + 1} options.</p>
            </div>
          )}
          {showIncludeZero && (
            <label className="flex items-center gap-2 pt-8 text-sm">
              <input type="checkbox" name="includeZero" value="1" defaultChecked={filters.includeZero} className="rounded border-input" />
              Include zero rows
            </label>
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
            {rows.map((row, index) => (
              <TableRow key={rowKey(row, index)}>
                {columns.map((column) => (
                  <TableCell key={column.key} className={column.align === 'right' ? 'text-right tabular-nums whitespace-nowrap' : ''}>
                    {column.render(row)}
                  </TableCell>
                ))}
              </TableRow>
            ))}
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={columns.length} className="py-10 text-center text-sm text-muted-foreground">{notComputed ? REPORT_NOT_COMPUTED_TEXT : 'No rows match the current filters.'}</TableCell>
              </TableRow>
            )}
          </TableBody>
          {columns.some((column) => column.footer != null) && (
            <tfoot className="border-t bg-muted/30 font-medium">
              <tr>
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
