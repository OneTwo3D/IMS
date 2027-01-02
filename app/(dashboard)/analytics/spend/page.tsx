import type { SpendReportRow } from '@/lib/domain/purchasing/purchasing-analytics'
import { requirePurchasingAnalyticsAccess } from '@/lib/security/purchasing-analytics-page-access'
import { PurchasingAnalyticsReportPage, type PurchasingAnalyticsColumn } from '../_components/purchasing-analytics-report'
import { loadSpendReportForPage, purchasingAnalyticsFiltersForUi, purchasingAnalyticsFiltersFromSearch, type PurchasingAnalyticsSearchParams } from '../_components/purchasing-analytics-page-utils'
import { getBaseCurrencyDisplay } from '@/lib/base-currency'

type Props = {
  searchParams: Promise<PurchasingAnalyticsSearchParams>
}

const columns: Array<PurchasingAnalyticsColumn<SpendReportRow>> = [
  { key: 'period', label: 'Period', render: (row) => row.period },
  { key: 'supplier', label: 'Supplier', render: (row) => row.supplierName },
  { key: 'category', label: 'Category', render: (row) => row.categoryName },
  { key: 'pos', label: 'POs', align: 'right', render: (row) => row.poCount },
  { key: 'spend', kind: 'money', label: 'Spend', align: 'right', render: (row) => row.spendBase },
]

export default async function SpendAnalyticsPage({ searchParams }: Props) {
  await requirePurchasingAnalyticsAccess()
  const filters = purchasingAnalyticsFiltersFromSearch(await searchParams)
  const report = await loadSpendReportForPage(filters)
  const baseCurrency = await getBaseCurrencyDisplay()
  return (
    <PurchasingAnalyticsReportPage
      title="Spend"
      description="Spend by supplier, product category, and month, reconciled to received purchase-order base totals."
      reportKey="spend"
      baseCurrency={baseCurrency}
      filters={purchasingAnalyticsFiltersForUi(filters)}
      resolved={report}
      pageInfo={report.pageInfo}
      rows={report.rows}
      rowKey={(row, index) => `${row.period}:${row.supplierId}:${row.categoryName}:${index}`}
      columns={columns}
      summary={[
        { kind: 'money', label: 'Spend', value: report.totals.spendBase ?? '0' },
        { label: 'POs', value: report.totals.poCount ?? '0' },
      ]}
      notices={report.notices}
    />
  )
}
