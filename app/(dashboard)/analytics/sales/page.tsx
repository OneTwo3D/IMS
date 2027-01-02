import type { Metadata } from 'next'
import { requireRole } from '@/lib/auth/server'
import { boundWords, type DerivedFigureBound } from '@/lib/domain/sales/derived-figure-bound'
import type { SalesReportRow } from '@/lib/domain/sales/sales-fulfillment-analytics'
import { SalesAnalyticsReportPage, type SalesAnalyticsColumn } from '../_components/sales-analytics-report'
import { loadSalesReportForPage, salesAnalyticsFiltersForUi, salesAnalyticsFiltersFromSearch, type SalesAnalyticsSearchParams } from '../_components/sales-analytics-page-utils'
import { getBaseCurrencyDisplay } from '@/lib/base-currency'
import { ProductIdentity } from '@/components/inventory/product-identity'

export const metadata: Metadata = { title: 'Sales Analytics' }

export default async function SalesAnalyticsPage({ searchParams }: { searchParams: Promise<SalesAnalyticsSearchParams> }) {
  await requireRole('ADMIN', 'MANAGER', 'FINANCE')
  const filters = salesAnalyticsFiltersFromSearch(await searchParams)
  const report = await loadSalesReportForPage(filters)
  // In the original-currency view a row is in its own currency, and each total is given once per currency.
  const rowCurrency = (row: SalesReportRow) => row.currency
  const perCurrency = report.totalsByCurrency?.length ? report.totalsByCurrency : undefined
  const amounts = (key: string, text: (totals: Record<string, string>) => string = (totals) => totals[key] ?? '0') =>
    perCurrency?.map(({ currency, totals }) => ({ currency, value: text(totals) }))
  const boundedWordsText = (totals: Record<string, string>) => `${boundWords((totals.netRevenueBound ?? 'exact') as DerivedFigureBound)}${totals.netRevenue}`
  const columns: Array<SalesAnalyticsColumn<SalesReportRow>> = [
    { key: 'group', label: 'Group', render: (row) => { const product = report.productByKey?.[row.key]; return product ? <ProductIdentity name={product.name} sku={product.sku} /> : row.label }, footer: 'Totals' },
    { key: 'currency', label: 'Currency', render: (row) => row.currency, footer: perCurrency ? perCurrency.map(({ currency }) => <span key={currency} className="block">{currency}</span>) : undefined },
    { key: 'orders', label: 'Orders', align: 'right', render: (row) => row.orderCount.toLocaleString() },
    { key: 'lines', label: 'Lines', align: 'right', render: (row) => row.lineCount.toLocaleString() },
    { key: 'revenue', kind: 'money', currency: rowCurrency, label: 'Revenue (goods ex VAT)', align: 'right', render: (row) => row.revenue, footer: report.totals.revenue, footerAmounts: amounts('revenue') },
    // o3d-kyey: the refund-aware figure sits BESIDE the invoiced one rather than replacing it — this
    // report's contract is that its totals reconcile to SalesOrder totals, and a figure net of credit
    // notes cannot also do that. A figure that is not exact says so in words; the notices give the reason.
    { key: 'netRevenue', kind: 'money', currency: rowCurrency, label: 'Net revenue', align: 'right', render: (row) => `${boundWords(row.netRevenueBound)}${row.netRevenue}`, footer: boundedWordsText(report.totals), footerAmounts: amounts('netRevenue', boundedWordsText) },
    { key: 'tax', kind: 'money', currency: rowCurrency, label: 'Tax', align: 'right', render: (row) => row.tax, footer: report.totals.tax, footerAmounts: amounts('tax') },
    { key: 'shipping', kind: 'money', currency: rowCurrency, label: 'Shipping', align: 'right', render: (row) => row.shipping, footer: report.totals.shipping, footerAmounts: amounts('shipping') },
    { key: 'discount', kind: 'money', currency: rowCurrency, label: 'Discount', align: 'right', render: (row) => row.discount, footer: report.totals.discount, footerAmounts: amounts('discount') },
    { key: 'creditGross', kind: 'money', currency: rowCurrency, label: 'Credit (gross basis)', align: 'right', render: (row) => row.refundsGrossBasis, footer: report.totals.refundsGrossBasis, footerAmounts: amounts('refundsGrossBasis') },
    { key: 'creditNet', kind: 'money', currency: rowCurrency, label: 'Credit (net basis)', align: 'right', render: (row) => row.refundsNetBasis, footer: report.totals.refundsNetBasis, footerAmounts: amounts('refundsNetBasis') },
    { key: 'creditUnknown', kind: 'money', currency: rowCurrency, label: 'Credit (unproven basis)', align: 'right', render: (row) => row.refundsUnknownBasis, footer: report.totals.refundsUnknownBasis, footerAmounts: amounts('refundsUnknownBasis') },
  ]

  const baseCurrency = await getBaseCurrencyDisplay()
  return (
    <SalesAnalyticsReportPage
      title="Sales Analytics"
      description="Goods revenue excluding VAT, VAT, shipping and discount grouped by product, category, customer or channel, with net revenue after same-basis credit beside them."
      reportKey="sales"
      baseCurrency={baseCurrency}
      filters={salesAnalyticsFiltersForUi(filters)}
      resolved={report}
      pageInfo={report.pageInfo}
      rows={report.rows}
      rowKey={(row) => row.key}
      columns={columns}
      summary={[
        { kind: 'money', amounts: amounts('revenue'), label: 'Revenue (goods ex VAT)', value: report.totals.revenue },
        { kind: 'money', amounts: amounts('netRevenue', boundedWordsText), label: 'Net revenue', value: boundedWordsText(report.totals) },
        { kind: 'money', amounts: amounts('tax'), label: 'Tax', value: report.totals.tax },
        { kind: 'money', amounts: amounts('shipping'), label: 'Shipping', value: report.totals.shipping },
        { kind: 'money', amounts: amounts('dutyAndFees'), label: 'Duty and fees charged to customers', value: report.totals.dutyAndFees ?? '0' },
        { kind: 'money', amounts: amounts('giftCards'), label: 'Gift cards sold (not sales)', value: report.totals.giftCards ?? '0' },
        { kind: 'money', amounts: amounts('orderTotal'), label: 'Order total (incl. VAT)', value: report.totals.orderTotal ?? '0' },
        { label: 'Rows', value: report.pageInfo.totalRows.toLocaleString() },
      ]}
      notices={report.notices}
      showGroupBy
      showCurrencyMode
    />
  )
}
