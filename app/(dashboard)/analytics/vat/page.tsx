import type { VatReportRow } from '@/lib/domain/finance/finance-period-analytics'
import { requireFinanceAnalyticsAccess } from '@/lib/security/finance-analytics-page-access'
import { FinanceAnalyticsReportPage, type FinanceAnalyticsColumn } from '../_components/finance-analytics-report'
import { financeAnalyticsFiltersForUi, financeAnalyticsFiltersFromSearch, loadVatReportForPage, type FinanceAnalyticsSearchParams } from '../_components/finance-analytics-page-utils'
import { getBaseCurrencyDisplay } from '@/lib/base-currency'

type Props = { searchParams: Promise<FinanceAnalyticsSearchParams> }

const columns: Array<FinanceAnalyticsColumn<VatReportRow>> = [
  { key: 'side', label: 'Side', render: (row) => row.side === 'sales' ? 'Sales' : 'Purchases' },
  { key: 'category', label: 'Reporting category', render: (row) => row.reportingCategory ?? 'Uncategorised' },
  { key: 'jurisdiction', label: 'Jurisdiction', render: (row) => row.jurisdiction },
  { key: 'rate', label: 'Rate', render: (row) => row.taxRateName },
  { key: 'accounting', label: 'Accounting tax type', render: (row) => row.accountingTaxType ?? 'Unmapped' },
  { key: 'ratePct', label: 'Rate %', align: 'right', render: (row) => `${row.ratePct}%` },
  { key: 'lines', label: 'Lines', align: 'right', render: (row) => row.lineCount },
  { key: 'taxable', kind: 'money', label: 'Taxable base', align: 'right', render: (row) => row.taxableBase },
  { key: 'tax', kind: 'money', label: 'Tax base', align: 'right', render: (row) => row.taxBase },
]

export default async function VatAnalyticsPage({ searchParams }: Props) {
  await requireFinanceAnalyticsAccess()
  const filters = financeAnalyticsFiltersFromSearch(await searchParams)
  const report = await loadVatReportForPage(filters)
  const baseCurrency = await getBaseCurrencyDisplay()
  return (
    <FinanceAnalyticsReportPage
      title="VAT"
      description="Output and input VAT by tax rate and jurisdiction for invoiced sales and purchase lines in the selected period."
      reportKey="vat"
      baseCurrency={baseCurrency}
      filters={financeAnalyticsFiltersForUi(filters)}
      resolved={report}
      pageInfo={report.pageInfo}
      rows={report.rows}
      rowKey={(row, index) => `${row.side}:${row.taxRateId ?? 'none'}:${row.jurisdiction}:${row.reportingCategory ?? 'none'}:${index}`}
      columns={columns}
      showReportingCategory
      summary={[
        { kind: 'money', label: 'Taxable base', value: report.totals.taxableBase ?? '0' },
        { kind: 'money', label: 'Sales VAT', value: report.totals.salesTaxBase ?? '0' },
        { kind: 'money', label: 'Purchase VAT', value: report.totals.purchaseTaxBase ?? '0' },
        { kind: 'money', label: 'Net VAT liability', value: report.totals.taxBase ?? '0' },
      ]}
      notices={report.notices}
    />
  )
}
