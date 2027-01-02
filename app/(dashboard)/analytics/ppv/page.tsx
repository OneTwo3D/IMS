import type { PurchasePriceVarianceReportRow } from '@/lib/domain/purchasing/purchasing-analytics'
import { requirePurchasingAnalyticsAccess } from '@/lib/security/purchasing-analytics-page-access'
import { PurchasingAnalyticsReportPage, type PurchasingAnalyticsColumn } from '../_components/purchasing-analytics-report'
import { loadPurchasePriceVarianceReportForPage, purchasingAnalyticsFiltersForUi, purchasingAnalyticsFiltersFromSearch, type PurchasingAnalyticsSearchParams } from '../_components/purchasing-analytics-page-utils'
import { getBaseCurrencyDisplay } from '@/lib/base-currency'
import { ProductLink } from '@/components/inventory/product-link'

type Props = {
  searchParams: Promise<PurchasingAnalyticsSearchParams>
}

const columns: Array<PurchasingAnalyticsColumn<PurchasePriceVarianceReportRow>> = [
  { key: 'product', label: 'Product', render: (row) => <ProductLink productId={row.productId} sku={row.sku} name={row.productName} /> },
  { key: 'supplier', label: 'Supplier', render: (row) => row.supplierName },
  { key: 'po', label: 'PO', render: (row) => row.poReference },
  { key: 'received', label: 'Received', render: (row) => row.receivedAt ?? 'Unknown' },
  { key: 'actual', kind: 'money', label: 'Actual unit', align: 'right', render: (row) => row.actualLandedUnitCostBase },
  { key: 'reference', kind: 'money', label: 'Reference unit', align: 'right', render: (row) => row.referenceUnitCostBase },
  { key: 'variance', kind: 'money', label: 'Variance/unit', align: 'right', render: (row) => row.variancePerUnitBase },
  { key: 'total', kind: 'money', label: 'Variance total', align: 'right', render: (row) => row.varianceTotalBase },
  { key: 'pct', label: 'Variance %', align: 'right', render: (row) => `${row.variancePct}%` },
]

export default async function PurchasePriceVarianceAnalyticsPage({ searchParams }: Props) {
  await requirePurchasingAnalyticsAccess()
  const filters = purchasingAnalyticsFiltersFromSearch(await searchParams)
  const report = await loadPurchasePriceVarianceReportForPage(filters)
  const baseCurrency = await getBaseCurrencyDisplay()
  return (
    <PurchasingAnalyticsReportPage
      title="Purchase Price Variance"
      description="Actual landed unit cost compared with the previous received PO line for the same supplier and SKU."
      reportKey="ppv"
      baseCurrency={baseCurrency}
      filters={purchasingAnalyticsFiltersForUi(filters)}
      resolved={report}
      pageInfo={report.pageInfo}
      rows={report.rows}
      rowKey={(row, index) => `${row.supplierId}:${row.productId}:${row.poReference}:${index}`}
      columns={columns}
      summary={[
        { kind: 'money', label: 'Variance total', value: report.totals.varianceTotalBase ?? '0', tone: 'warning' },
        { label: 'Rows', value: report.totals.rowCount ?? '0' },
      ]}
      notices={report.notices}
    />
  )
}
