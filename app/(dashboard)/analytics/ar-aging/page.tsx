import { agingBucketLabels, type AgingBucketLabels } from '@/lib/domain/finance/aging-buckets'
import type { AgingReportRow } from '@/lib/domain/finance/finance-period-analytics'
import { receivableBoundPrefix } from '@/lib/domain/sales/derived-figure-bound'
import { requireFinanceAnalyticsAccess } from '@/lib/security/finance-analytics-page-access'
import { FinanceAnalyticsReportPage, type FinanceAnalyticsColumn } from '../_components/finance-analytics-report'
import { financeAnalyticsFiltersForUi, financeAnalyticsFiltersFromSearch, loadArAgingReportForPage, type FinanceAnalyticsSearchParams } from '../_components/finance-analytics-page-utils'
import { getBaseCurrencyDisplay } from '@/lib/base-currency'

type Props = { searchParams: Promise<FinanceAnalyticsSearchParams> }

const agingColumns = (labels: AgingBucketLabels): Array<FinanceAnalyticsColumn<AgingReportRow>> => [
  { key: 'customer', label: 'Customer', render: (row) => row.partyName },
  { key: 'contact', label: 'Contact', render: (row) => row.contact ?? '' },
  { key: 'docs', label: 'Docs', align: 'right', render: (row) => row.documentCount },
  { key: 'current', kind: 'money', label: 'Current', align: 'right', render: (row) => `${receivableBoundPrefix(row.currentBound ?? 'exact')}${row.current}` },
  { key: 'bucket1', kind: 'money', label: labels.bucket1, align: 'right', render: (row) => `${receivableBoundPrefix(row.bucket1Bound ?? 'exact')}${row.bucket1}` },
  { key: 'bucket2', kind: 'money', label: labels.bucket2, align: 'right', render: (row) => `${receivableBoundPrefix(row.bucket2Bound ?? 'exact')}${row.bucket2}` },
  { key: 'bucket3', kind: 'money', label: labels.bucket3, align: 'right', render: (row) => `${receivableBoundPrefix(row.bucket3Bound ?? 'exact')}${row.bucket3}` },
  { key: 'bucket4', kind: 'money', label: labels.bucket4, align: 'right', render: (row) => `${receivableBoundPrefix(row.bucket4Bound ?? 'exact')}${row.bucket4}` },
  { key: 'outstanding', kind: 'money', label: 'Outstanding', align: 'right', render: (row) => `${receivableBoundPrefix(row.outstandingBound ?? 'exact')}${row.outstandingBase}` },
  { key: 'lastPayment', label: 'Last payment', render: (row) => row.lastPaymentDate ?? '' },
]

export default async function ArAgingAnalyticsPage({ searchParams }: Props) {
  await requireFinanceAnalyticsAccess()
  const filters = financeAnalyticsFiltersFromSearch(await searchParams)
  const report = await loadArAgingReportForPage(filters)
  const baseCurrency = await getBaseCurrencyDisplay()
  return (
    <FinanceAnalyticsReportPage
      title="AR Aging"
      description="Outstanding sales-order balances by customer and configurable aging bucket."
      reportKey="ar-aging"
      baseCurrency={baseCurrency}
      filters={financeAnalyticsFiltersForUi(filters)}
      resolved={report}
      pageInfo={report.pageInfo}
      rows={report.rows}
      rowKey={(row, index) => `${row.partyId ?? row.partyName}:${index}`}
      columns={agingColumns(agingBucketLabels(filters))}
      summary={[
        { kind: 'money', label: 'Outstanding', value: `${receivableBoundPrefix((report.totals.outstandingBound ?? 'exact') as NonNullable<AgingReportRow['outstandingBound']>)}${report.totals.outstandingBase ?? '0'}`, tone: Number(report.totals.outstandingBase ?? 0) > 0 ? 'warning' : 'default' },
        { label: 'Bucket 1 days', value: report.totals.bucket1Days ?? '30' },
        { label: 'Bucket 2 days', value: report.totals.bucket2Days ?? '60' },
        { label: 'Bucket 3 days', value: report.totals.bucket3Days ?? '90' },
      ]}
      notices={report.notices}
      showAgingBuckets
    />
  )
}
