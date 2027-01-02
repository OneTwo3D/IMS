import type { Metadata } from 'next'
import { ProductLink } from '@/components/inventory/product-link'
import { requireRole } from '@/lib/auth/server'
import { boundSuffix, type DerivedFigureBound } from '@/lib/domain/sales/derived-figure-bound'
import type { MarginReportRow } from '@/lib/domain/sales/sales-fulfillment-analytics'
import { SalesAnalyticsReportPage, type SalesAnalyticsColumn } from '../_components/sales-analytics-report'
import { loadMarginAnalyticsReportForPage, salesAnalyticsFiltersForUi, salesAnalyticsFiltersFromSearch, type SalesAnalyticsSearchParams } from '../_components/sales-analytics-page-utils'
import { getBaseCurrencyDisplay } from '@/lib/base-currency'
import { ProductIdentity } from '@/components/inventory/product-identity'

export const metadata: Metadata = { title: 'Gross Margin' }

export default async function MarginAnalyticsPage({ searchParams }: { searchParams: Promise<SalesAnalyticsSearchParams> }) {
  await requireRole('ADMIN', 'MANAGER', 'FINANCE')
  const filters = salesAnalyticsFiltersFromSearch(await searchParams)
  const report = await loadMarginAnalyticsReportForPage(filters)
  // o3d-kyey: `≤` = the true figure is at most the one shown; `?` = a bound exists but its direction is not
  // established (a ratio moves its numerator and denominator together). See derived-figure-bound.ts.
  const bound = (value: string | undefined) => boundSuffix((value ?? 'exact') as DerivedFigureBound)
  const columns: Array<SalesAnalyticsColumn<MarginReportRow>> = [
    { key: 'product', label: 'Product', render: (row) => row.productId ? <ProductLink productId={row.productId} sku={row.sku} name={row.productName} /> : <ProductIdentity name={row.productName} sku={row.sku} />, footer: 'Totals' },
    { key: 'category', label: 'Category', render: (row) => row.categoryName ?? 'Uncategorised' },
    { key: 'lines', label: 'Lines', align: 'right', render: (row) => row.lineCount.toLocaleString() },
    { key: 'revenue', kind: 'money', label: 'Revenue (net of credit)', align: 'right', render: (row) => `${row.revenueBase}${boundSuffix(row.revenueBaseBound)}`, footer: `${report.totals.revenueBase}${bound(report.totals.revenueBaseBound)}` },
    { key: 'cogs', kind: 'money', label: 'COGS', align: 'right', render: (row) => row.cogsBase, footer: report.totals.cogsBase },
    { key: 'profit', kind: 'money', label: 'Gross profit', align: 'right', render: (row) => `${row.grossProfitBase}${boundSuffix(row.grossProfitBaseBound)}`, footer: `${report.totals.grossProfitBase}${bound(report.totals.grossProfitBaseBound)}` },
    { key: 'margin', label: 'Margin', align: 'right', render: (row) => `${row.marginPct}%${boundSuffix(row.marginPctBound)}`, footer: `${report.totals.marginPct}%${bound(report.totals.marginPctBound)}` },
    { key: 'contribution', label: 'Contribution', align: 'right', render: (row) => `${row.contributionPct}%${boundSuffix(row.contributionPctBound)}` },
    { key: 'creditNet', kind: 'money', label: 'Credit (net basis)', align: 'right', render: (row) => row.refundsNetBasis, footer: report.totals.refundsNetBasis },
    { key: 'creditGross', kind: 'money', label: 'Credit (gross basis)', align: 'right', render: (row) => row.refundsGrossBasis, footer: report.totals.refundsGrossBasis },
    { key: 'creditUnknown', kind: 'money', label: 'Credit (unproven basis)', align: 'right', render: (row) => row.refundsUnknownBasis, footer: report.totals.refundsUnknownBasis },
  ]

  const baseCurrency = await getBaseCurrencyDisplay()
  return (
    <SalesAnalyticsReportPage
      title="Gross Margin"
      description="SKU-level revenue net of the period’s net-basis credit against posted COGS, with the credit that could not be netted off stated beside the figures."
      reportKey="margin"
      baseCurrency={baseCurrency}
      filters={salesAnalyticsFiltersForUi(filters)}
      resolved={report}
      pageInfo={report.pageInfo}
      rows={report.rows}
      rowKey={(row, index) => row.productId ?? `${row.sku}:${index}`}
      columns={columns}
      summary={[
        { kind: 'money', label: 'Revenue (net of credit)', value: `${report.totals.revenueBase}${bound(report.totals.revenueBaseBound)}` },
        { kind: 'money', label: 'COGS', value: report.totals.cogsBase },
        { kind: 'money', label: 'Duty and fees charged to customers', value: report.totals.dutyAndFees ?? '0' },
        { kind: 'money', label: 'Gross profit', value: `${report.totals.grossProfitBase}${bound(report.totals.grossProfitBaseBound)}` },
        { label: 'Margin', value: `${report.totals.marginPct}%${bound(report.totals.marginPctBound)}` },
        // Credit that reached no product row, ON ITS BASIS. Three amounts and not one sum: a NET
        // and a GROSS credit differ by VAT, so a combined figure would be in no unit at all — and
        // a negative on one basis would hide a real credit on another. A zero across all three is
        // the claim that every credit reached a row.
        { kind: 'money', label: 'Credit off-report — no product (net / gross / unproven)', value: `${report.totals.refundsUnattributedNetBasis ?? '0'} / ${report.totals.refundsUnattributedGrossBasis ?? '0'} / ${report.totals.refundsUnattributedUnknownBasis ?? '0'}`, tone: 'warning' },
        { kind: 'money', label: 'Credit off-report — product outside report (net / gross / unproven)', value: `${report.totals.refundsOutsideReportNetBasis ?? '0'} / ${report.totals.refundsOutsideReportGrossBasis ?? '0'} / ${report.totals.refundsOutsideReportUnknownBasis ?? '0'}`, tone: 'warning' },
      ]}
      notices={report.notices}
    />
  )
}
