import type { Metadata } from 'next'
import { requireRole } from '@/lib/auth/server'
import { boundWords, type DerivedFigureBound } from '@/lib/domain/sales/derived-figure-bound'
import type { SalesReportRow } from '@/lib/domain/sales/sales-fulfillment-analytics'
import { SalesAnalyticsReportPage, type SalesAnalyticsColumn } from '../_components/sales-analytics-report'
import { loadSalesReportForPage, salesAnalyticsFiltersForUi, salesAnalyticsFiltersFromSearch, type SalesAnalyticsSearchParams } from '../_components/sales-analytics-page-utils'

export const metadata: Metadata = { title: 'Sales Analytics' }

export default async function SalesAnalyticsPage({ searchParams }: { searchParams: Promise<SalesAnalyticsSearchParams> }) {
  await requireRole('ADMIN', 'MANAGER', 'FINANCE')
  const filters = salesAnalyticsFiltersFromSearch(await searchParams)
  const report = await loadSalesReportForPage(filters)
  const bound = (value: string | undefined) => boundWords((value ?? 'exact') as DerivedFigureBound)
  const columns: Array<SalesAnalyticsColumn<SalesReportRow>> = [
    { key: 'group', label: 'Group', render: (row) => row.label, footer: 'Totals' },
    { key: 'currency', label: 'Currency', render: (row) => row.currency },
    { key: 'orders', label: 'Orders', align: 'right', render: (row) => row.orderCount.toLocaleString() },
    { key: 'lines', label: 'Lines', align: 'right', render: (row) => row.lineCount.toLocaleString() },
    { key: 'revenue', label: 'Revenue (goods ex VAT)', align: 'right', render: (row) => row.revenue, footer: report.totals.revenue },
    // o3d-kyey: the refund-aware figure sits BESIDE the invoiced one rather than replacing it — this
    // report's contract is that its totals reconcile to SalesOrder totals, and a figure net of credit
    // notes cannot also do that. A figure that is not exact says so in words; the notices give the reason.
    { key: 'netRevenue', label: 'Net revenue', align: 'right', render: (row) => `${boundWords(row.netRevenueBound)}${row.netRevenue}`, footer: `${bound(report.totals.netRevenueBound)}${report.totals.netRevenue}` },
    { key: 'tax', label: 'Tax', align: 'right', render: (row) => row.tax, footer: report.totals.tax },
    { key: 'shipping', label: 'Shipping', align: 'right', render: (row) => row.shipping, footer: report.totals.shipping },
    { key: 'discount', label: 'Discount', align: 'right', render: (row) => row.discount, footer: report.totals.discount },
    { key: 'creditGross', label: 'Credit (gross basis)', align: 'right', render: (row) => row.refundsGrossBasis, footer: report.totals.refundsGrossBasis },
    { key: 'creditNet', label: 'Credit (net basis)', align: 'right', render: (row) => row.refundsNetBasis, footer: report.totals.refundsNetBasis },
    { key: 'creditUnknown', label: 'Credit (unproven basis)', align: 'right', render: (row) => row.refundsUnknownBasis, footer: report.totals.refundsUnknownBasis },
  ]

  return (
    <SalesAnalyticsReportPage
      title="Sales Analytics"
      description="Goods revenue excluding VAT, VAT, shipping and discount grouped by product, category, customer or channel, with net revenue after same-basis credit beside them."
      reportKey="sales"
      filters={salesAnalyticsFiltersForUi(filters)}
      pageInfo={report.pageInfo}
      rows={report.rows}
      rowKey={(row) => row.key}
      columns={columns}
      summary={[
        { label: 'Revenue (goods ex VAT)', value: report.totals.revenue },
        { label: 'Net revenue', value: `${bound(report.totals.netRevenueBound)}${report.totals.netRevenue}` },
        { label: 'Tax', value: report.totals.tax },
        { label: 'Shipping', value: report.totals.shipping },
        { label: 'Duty and fees charged to customers', value: report.totals.dutyAndFees ?? '0' },
        { label: 'Gift cards sold (not sales)', value: report.totals.giftCards ?? '0' },
        { label: 'Order total (incl. VAT)', value: report.totals.orderTotal ?? '0' },
        { label: 'Rows', value: report.pageInfo.totalRows.toLocaleString() },
      ]}
      notices={report.notices}
      showGroupBy
      showCurrencyMode
    />
  )
}
