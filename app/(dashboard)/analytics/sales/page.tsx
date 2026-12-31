import type { Metadata } from 'next'
import { requireRole } from '@/lib/auth/server'
import { boundWords, type DerivedFigureBound } from '@/lib/domain/sales/derived-figure-bound'
import type { SalesReportRow } from '@/lib/domain/sales/sales-fulfillment-analytics'
import { SalesAnalyticsReportPage, type SalesAnalyticsColumn } from '../_components/sales-analytics-report'
import { loadSalesReportForPage, salesAnalyticsFiltersForUi, salesAnalyticsFiltersFromSearch, type SalesAnalyticsSearchParams } from '../_components/sales-analytics-page-utils'
import { getBaseCurrencyDisplay } from '@/lib/base-currency'

export const metadata: Metadata = { title: 'Sales Analytics' }

export default async function SalesAnalyticsPage({ searchParams }: { searchParams: Promise<SalesAnalyticsSearchParams> }) {
  await requireRole('ADMIN', 'MANAGER', 'FINANCE')
  const filters = salesAnalyticsFiltersFromSearch(await searchParams)
  const report = await loadSalesReportForPage(filters)
  // In the original-currency view a row is in its own currency ('Multiple' has none), and the totals add
  // several currencies together, so they carry no symbol.
  const rowCurrency = (row: SalesReportRow) => row.currency
  const totalCurrency = filters.currencyMode === 'foreign' ? null : undefined
  const bound = (value: string | undefined) => boundWords((value ?? 'exact') as DerivedFigureBound)
  const columns: Array<SalesAnalyticsColumn<SalesReportRow>> = [
    { key: 'group', label: 'Group', render: (row) => row.label, footer: 'Totals' },
    { key: 'currency', label: 'Currency', render: (row) => row.currency },
    { key: 'orders', label: 'Orders', align: 'right', render: (row) => row.orderCount.toLocaleString() },
    { key: 'lines', label: 'Lines', align: 'right', render: (row) => row.lineCount.toLocaleString() },
    { key: 'revenue', kind: 'money', currency: rowCurrency, footerCurrency: totalCurrency, label: 'Revenue (goods ex VAT)', align: 'right', render: (row) => row.revenue, footer: report.totals.revenue },
    // o3d-kyey: the refund-aware figure sits BESIDE the invoiced one rather than replacing it — this
    // report's contract is that its totals reconcile to SalesOrder totals, and a figure net of credit
    // notes cannot also do that. A figure that is not exact says so in words; the notices give the reason.
    { key: 'netRevenue', kind: 'money', currency: rowCurrency, footerCurrency: totalCurrency, label: 'Net revenue', align: 'right', render: (row) => `${boundWords(row.netRevenueBound)}${row.netRevenue}`, footer: `${bound(report.totals.netRevenueBound)}${report.totals.netRevenue}` },
    { key: 'tax', kind: 'money', currency: rowCurrency, footerCurrency: totalCurrency, label: 'Tax', align: 'right', render: (row) => row.tax, footer: report.totals.tax },
    { key: 'shipping', kind: 'money', currency: rowCurrency, footerCurrency: totalCurrency, label: 'Shipping', align: 'right', render: (row) => row.shipping, footer: report.totals.shipping },
    { key: 'discount', kind: 'money', currency: rowCurrency, footerCurrency: totalCurrency, label: 'Discount', align: 'right', render: (row) => row.discount, footer: report.totals.discount },
    { key: 'creditGross', kind: 'money', currency: rowCurrency, footerCurrency: totalCurrency, label: 'Credit (gross basis)', align: 'right', render: (row) => row.refundsGrossBasis, footer: report.totals.refundsGrossBasis },
    { key: 'creditNet', kind: 'money', currency: rowCurrency, footerCurrency: totalCurrency, label: 'Credit (net basis)', align: 'right', render: (row) => row.refundsNetBasis, footer: report.totals.refundsNetBasis },
    { key: 'creditUnknown', kind: 'money', currency: rowCurrency, footerCurrency: totalCurrency, label: 'Credit (unproven basis)', align: 'right', render: (row) => row.refundsUnknownBasis, footer: report.totals.refundsUnknownBasis },
  ]

  const baseCurrency = await getBaseCurrencyDisplay()
  return (
    <SalesAnalyticsReportPage
      title="Sales Analytics"
      description="Goods revenue excluding VAT, VAT, shipping and discount grouped by product, category, customer or channel, with net revenue after same-basis credit beside them."
      reportKey="sales"
      baseCurrency={baseCurrency}
      filters={salesAnalyticsFiltersForUi(filters)}
      pageInfo={report.pageInfo}
      rows={report.rows}
      rowKey={(row) => row.key}
      columns={columns}
      summary={[
        { kind: 'money', currency: totalCurrency, label: 'Revenue (goods ex VAT)', value: report.totals.revenue },
        { kind: 'money', currency: totalCurrency, label: 'Net revenue', value: `${bound(report.totals.netRevenueBound)}${report.totals.netRevenue}` },
        { kind: 'money', currency: totalCurrency, label: 'Tax', value: report.totals.tax },
        { kind: 'money', currency: totalCurrency, label: 'Shipping', value: report.totals.shipping },
        { kind: 'money', currency: totalCurrency, label: 'Duty and fees charged to customers', value: report.totals.dutyAndFees ?? '0' },
        { kind: 'money', currency: totalCurrency, label: 'Gift cards sold (not sales)', value: report.totals.giftCards ?? '0' },
        { kind: 'money', currency: totalCurrency, label: 'Order total (incl. VAT)', value: report.totals.orderTotal ?? '0' },
        { label: 'Rows', value: report.pageInfo.totalRows.toLocaleString() },
      ]}
      notices={report.notices}
      showGroupBy
      showCurrencyMode
    />
  )
}
