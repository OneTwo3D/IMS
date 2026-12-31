import type { Metadata } from 'next'
import { requireRole } from '@/lib/auth/server'
import { boundWords, type DerivedFigureBound } from '@/lib/domain/sales/derived-figure-bound'
import { INCONSISTENT_CELL_TEXT, WITHHELD_CELL_TEXT } from '@/lib/analytics/withheld-figure-cell'
import type { CustomerReportRow } from '@/lib/domain/sales/sales-fulfillment-analytics'
import { SalesAnalyticsReportPage, type SalesAnalyticsColumn } from '../_components/sales-analytics-report'
import { loadCustomerAnalyticsReportForPage, salesAnalyticsFiltersForUi, salesAnalyticsFiltersFromSearch, type SalesAnalyticsSearchParams } from '../_components/sales-analytics-page-utils'
import { getBaseCurrencyDisplay } from '@/lib/base-currency'

export const metadata: Metadata = { title: 'Customer Mix' }

export default async function CustomerAnalyticsPage({ searchParams }: { searchParams: Promise<SalesAnalyticsSearchParams> }) {
  await requireRole('ADMIN', 'MANAGER', 'FINANCE')
  const filters = salesAnalyticsFiltersFromSearch(await searchParams)
  const report = await loadCustomerAnalyticsReportForPage(filters)
  // o3d-kyey: the bound travels with every figure it qualifies, on the row AND in the footer, so a
  // reader cannot see the number without seeing what it is. It is said in words ("at most ..."), and
  // the notices above the table give the reason.
  const bound = (value: string | undefined) => boundWords((value ?? 'exact') as DerivedFigureBound)
  const columns: Array<SalesAnalyticsColumn<CustomerReportRow>> = [
    { key: 'customer', label: 'Customer', render: (row) => row.customerName, footer: 'Totals' },
    { key: 'email', label: 'Email', render: (row) => row.customerEmail ?? '' },
    { key: 'orders', label: 'Orders', align: 'right', render: (row) => row.orderCount.toLocaleString() },
    { key: 'revenue', kind: 'money', label: 'Revenue (goods ex VAT)', align: 'right', render: (row) => row.revenueBase, footer: report.totals.revenueBase },
    { key: 'netRevenue', kind: 'money', label: 'Net revenue', align: 'right', render: (row) => `${boundWords(row.netRevenueBaseBound)}${row.netRevenueBase}`, footer: `${bound(report.totals.netRevenueBaseBound)}${report.totals.netRevenueBase}` },
    { key: 'netRevenueExVat', kind: 'money', label: 'Net revenue of costed orders', align: 'right', render: (row) => `${boundWords(row.netRevenueExVatBaseBound)}${row.netRevenueExVatBase}`, footer: `${bound(report.totals.netRevenueExVatBaseBound)}${report.totals.netRevenueExVatBase}` },
    // A WITHHELD FIGURE MUST NOT LOOK LIKE A MEASURED ZERO (o3d-8u4h): the word, not a dash, and
    // the reason is in the notices above the table rather than under a hover. o3d-7jfq round 2: the
    // notice names three causes and only one of them is repaired by a person, so the row says which
    // it is — a count in the summary cannot tell an operator WHICH customer to go and look at.
    { key: 'profit', kind: 'money', label: 'Gross profit', align: 'right', render: (row) => row.grossProfitBase == null ? (row.costEvidence === 'inconsistent' ? INCONSISTENT_CELL_TEXT : WITHHELD_CELL_TEXT) : `${boundWords(row.grossProfitBaseBound)}${row.grossProfitBase}`, footer: `${bound(report.totals.grossProfitBaseBound)}${report.totals.grossProfitBase}` },
    { key: 'ar', kind: 'money', label: 'AR exposure', align: 'right', render: (row) => `${boundWords(row.arExposureBaseBound)}${row.arExposureBase}`, footer: `${bound(report.totals.arExposureBaseBound)}${report.totals.arExposureBase}` },
    { key: 'share', label: 'Share', align: 'right', render: (row) => `${boundWords(row.shareOfRevenuePctBound)}${row.shareOfRevenuePct}%` },
    { key: 'creditNet', kind: 'money', label: 'Credit (net basis)', align: 'right', render: (row) => row.refundsNetBasis, footer: report.totals.refundsNetBasis },
    { key: 'creditGross', kind: 'money', label: 'Credit (gross basis)', align: 'right', render: (row) => row.refundsGrossBasis, footer: report.totals.refundsGrossBasis },
    { key: 'creditUnknown', kind: 'money', label: 'Credit (unproven basis)', align: 'right', render: (row) => row.refundsUnknownBasis, footer: report.totals.refundsUnknownBasis },
    // THE END OF THE ROUTE THE NOTICE STARTS (o3d-7jfq r9). The contradiction notice names its rows
    // by `group=<token>`; until now that token existed NOWHERE else, so an operator holding one had
    // to find the row by reading the name — and for the guest rows the notice exists to separate,
    // the names are exactly what can be identical. The same token is on the row here, so the route
    // is: select the cell (`select-all` selects the whole token on one click), copy, and match — or
    // search the page for it. No digit is ever compared by eye. `break-all` because the token is
    // long and a truncated identifier is not an identifier; last, because it is the field an
    // operator uses least often. It reads `row.groupToken`, the same field the notice prints, so
    // the cell and the notice cannot disagree about which row is meant.
    { key: 'groupToken', label: 'Group token', render: (row) => <code className="select-all break-all font-mono text-[11px] text-muted-foreground">{row.groupToken}</code> },
  ]

  const baseCurrency = await getBaseCurrencyDisplay()
  return (
    <SalesAnalyticsReportPage
      title="Customer Mix"
      description="Top customers by net revenue, gross profit, unpaid AR exposure, and share of selected-period sales, with the credit that could not be netted off stated beside each figure."
      reportKey="customers"
      baseCurrency={baseCurrency}
      filters={salesAnalyticsFiltersForUi(filters)}
      pageInfo={report.pageInfo}
      rows={report.rows}
      // The group token IS the row's identity — distinct per Map key by construction — so the React
      // key no longer has to fall back to a name plus a position, which was unique only by accident
      // of ordering. Same field as the cell and the notice.
      rowKey={(row) => row.groupToken}
      columns={columns}
      summary={[
        { kind: 'money', label: 'Revenue (goods ex VAT)', value: report.totals.revenueBase },
        { kind: 'money', label: 'Net revenue', value: `${bound(report.totals.netRevenueBaseBound)}${report.totals.netRevenueBase}` },
        { kind: 'money', label: 'Gross profit', value: `${bound(report.totals.grossProfitBaseBound)}${report.totals.grossProfitBase}` },
        { label: 'Costed customers', value: `${report.totals.costCapturedRows ?? '0'}/${report.pageInfo.totalRows.toLocaleString()}` },
        { kind: 'money', label: 'AR exposure', value: `${bound(report.totals.arExposureBaseBound)}${report.totals.arExposureBase}`, tone: 'warning' },
        { kind: 'money', label: 'Shipping (not in revenue)', value: report.totals.shipping ?? '0' },
        { kind: 'money', label: 'Duty and fees charged to customers', value: report.totals.dutyAndFees ?? '0' },
        { kind: 'money', label: 'Gift cards sold (not sales)', value: report.totals.giftCards ?? '0' },
        { label: 'Customers', value: report.pageInfo.totalRows.toLocaleString() },
      ]}
      notices={report.notices}
    />
  )
}
