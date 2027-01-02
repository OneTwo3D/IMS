import type { CurrencySummaryReportRow } from '@/lib/domain/finance/finance-period-analytics'
import { receivableBoundPrefix } from '@/lib/domain/sales/derived-figure-bound'
import { requireFinanceAnalyticsAccess } from '@/lib/security/finance-analytics-page-access'
import { FinanceAnalyticsReportPage, type FinanceAnalyticsColumn } from '../_components/finance-analytics-report'
import { financeAnalyticsFiltersForUi, financeAnalyticsFiltersFromSearch, loadCurrencySummaryReportForPage, type FinanceAnalyticsSearchParams } from '../_components/finance-analytics-page-utils'
import { getBaseCurrencyDisplay } from '@/lib/base-currency'

type Props = { searchParams: Promise<FinanceAnalyticsSearchParams> }

const columns: Array<FinanceAnalyticsColumn<CurrencySummaryReportRow>> = [
  { key: 'currency', label: 'Currency', render: (row) => row.currency },
  { key: 'salesCount', label: 'Sales docs', align: 'right', render: (row) => row.salesDocumentCount },
  { key: 'salesForeign', kind: 'money', currency: (row) => row.currency, label: 'Sales foreign', align: 'right', render: (row) => row.salesForeign },
  { key: 'salesBase', kind: 'money', label: 'Sales base', align: 'right', render: (row) => row.salesBase },
  { key: 'arForeign', kind: 'money', currency: (row) => row.currency, label: 'AR foreign', align: 'right', render: (row) => `${receivableBoundPrefix(row.arOutstandingBound)}${row.arOutstandingForeign}` },
  { key: 'arBase', kind: 'money', label: 'AR base', align: 'right', render: (row) => `${receivableBoundPrefix(row.arOutstandingBound)}${row.arOutstandingBase}` },
  { key: 'purchaseCount', label: 'Purchase docs', align: 'right', render: (row) => row.purchaseDocumentCount },
  { key: 'purchasesForeign', kind: 'money', currency: (row) => row.currency, label: 'Purchases foreign', align: 'right', render: (row) => row.purchasesForeign },
  { key: 'purchasesBase', kind: 'money', label: 'Purchases base', align: 'right', render: (row) => row.purchasesBase },
  { key: 'apForeign', kind: 'money', currency: (row) => row.currency, label: 'AP foreign', align: 'right', render: (row) => row.apOutstandingForeign },
  { key: 'apBase', kind: 'money', label: 'AP base', align: 'right', render: (row) => row.apOutstandingBase },
]

export default async function CurrencySummaryAnalyticsPage({ searchParams }: Props) {
  await requireFinanceAnalyticsAccess()
  const filters = financeAnalyticsFiltersFromSearch(await searchParams)
  const report = await loadCurrencySummaryReportForPage(filters)
  const baseCurrency = await getBaseCurrencyDisplay()
  return (
    <FinanceAnalyticsReportPage
      title="Currency Summary"
      description="Sales, purchases, AR and AP grouped by document currency with foreign and base-equivalent totals."
      reportKey="currency-summary"
      baseCurrency={baseCurrency}
      filters={financeAnalyticsFiltersForUi(filters)}
      resolved={report}
      pageInfo={report.pageInfo}
      rows={report.rows}
      rowKey={(row) => row.currency}
      columns={columns}
      summary={[
        { kind: 'money', label: 'Sales base', value: report.totals.salesBase ?? '0' },
        { kind: 'money', label: 'AR base', value: `${receivableBoundPrefix((report.totals.arOutstandingBound ?? 'exact') as CurrencySummaryReportRow['arOutstandingBound'])}${report.totals.arOutstandingBase ?? '0'}` },
        { kind: 'money', label: 'Purchases base', value: report.totals.purchasesBase ?? '0' },
        { kind: 'money', label: 'AP base', value: report.totals.apOutstandingBase ?? '0' },
      ]}
      notices={report.notices}
    />
  )
}
