import { agingBucketLabels, type AgingBucketLabels } from '@/lib/domain/finance/aging-buckets'
import type { AgingReportRow } from '@/lib/domain/finance/finance-period-analytics'
import { requireFinanceAnalyticsAccess } from '@/lib/security/finance-analytics-page-access'
import { FinanceAnalyticsReportPage, type FinanceAnalyticsColumn } from '../_components/finance-analytics-report'
import { financeAnalyticsFiltersForUi, financeAnalyticsFiltersFromSearch, loadApAgingReportForPage, type FinanceAnalyticsSearchParams } from '../_components/finance-analytics-page-utils'
import { getBaseCurrencyDisplay } from '@/lib/base-currency'

type Props = { searchParams: Promise<FinanceAnalyticsSearchParams> }

const agingColumns = (labels: AgingBucketLabels): Array<FinanceAnalyticsColumn<AgingReportRow>> => [
  { key: 'supplier', label: 'Supplier', render: (row) => row.partyName },
  { key: 'contact', label: 'Contact', render: (row) => row.contact ?? '' },
  { key: 'docs', label: 'Docs', align: 'right', render: (row) => row.documentCount },
  { key: 'current', kind: 'money', label: 'Current', align: 'right', render: (row) => row.current },
  { key: 'bucket1', kind: 'money', label: labels.bucket1, align: 'right', render: (row) => row.bucket1 },
  { key: 'bucket2', kind: 'money', label: labels.bucket2, align: 'right', render: (row) => row.bucket2 },
  { key: 'bucket3', kind: 'money', label: labels.bucket3, align: 'right', render: (row) => row.bucket3 },
  { key: 'bucket4', kind: 'money', label: labels.bucket4, align: 'right', render: (row) => row.bucket4 },
  { key: 'outstanding', kind: 'money', label: 'Outstanding', align: 'right', render: (row) => row.outstandingBase },
]

export default async function ApAgingAnalyticsPage({ searchParams }: Props) {
  await requireFinanceAnalyticsAccess()
  const filters = financeAnalyticsFiltersFromSearch(await searchParams)
  const report = await loadApAgingReportForPage(filters)
  const baseCurrency = await getBaseCurrencyDisplay()
  return (
    <FinanceAnalyticsReportPage
      title="AP Aging"
      description="Outstanding supplier invoice balances by configurable aging bucket."
      reportKey="ap-aging"
      baseCurrency={baseCurrency}
      filters={financeAnalyticsFiltersForUi(filters)}
      resolved={report}
      pageInfo={report.pageInfo}
      rows={report.rows}
      rowKey={(row, index) => `${row.partyId ?? row.partyName}:${index}`}
      columns={agingColumns(agingBucketLabels(filters))}
      summary={[
        { kind: 'money', label: 'Outstanding', value: report.totals.outstandingBase ?? '0', tone: Number(report.totals.outstandingBase ?? 0) > 0 ? 'warning' : 'default' },
        { label: 'Bucket 1 days', value: report.totals.bucket1Days ?? '30' },
        { label: 'Bucket 2 days', value: report.totals.bucket2Days ?? '60' },
        { label: 'Bucket 3 days', value: report.totals.bucket3Days ?? '90' },
      ]}
      notices={report.notices}
      showAgingBuckets
    />
  )
}
