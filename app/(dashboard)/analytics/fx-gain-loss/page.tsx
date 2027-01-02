import type { FxGainLossReportRow } from '@/lib/domain/finance/finance-period-analytics'
import { requireFinanceAnalyticsAccess } from '@/lib/security/finance-analytics-page-access'
import { FinanceAnalyticsReportPage, type FinanceAnalyticsColumn } from '../_components/finance-analytics-report'
import { financeAnalyticsFiltersForUi, financeAnalyticsFiltersFromSearch, loadFxGainLossReportForPage, type FinanceAnalyticsSearchParams } from '../_components/finance-analytics-page-utils'
import { getBaseCurrencyDisplay } from '@/lib/base-currency'

type Props = { searchParams: Promise<FinanceAnalyticsSearchParams> }

const columns: Array<FinanceAnalyticsColumn<FxGainLossReportRow>> = [
  { key: 'side', label: 'Side', render: (row) => row.side },
  { key: 'settlementId', label: 'Settlement', render: (row) => row.settlementId },
  { key: 'reference', label: 'Reference', render: (row) => row.reference },
  { key: 'party', label: 'Party', render: (row) => row.partyName },
  { key: 'currency', label: 'Currency', render: (row) => row.currency },
  { key: 'paidAt', label: 'Paid', render: (row) => row.paidDate },
  { key: 'foreign', kind: 'money', currency: (row) => row.currency, label: 'Foreign amount', align: 'right', render: (row) => row.amountForeign },
  { key: 'bookedRate', label: 'Booked rate', align: 'right', render: (row) => row.bookedRateToBase },
  { key: 'settlementRate', label: 'Settlement rate', align: 'right', render: (row) => row.settlementRateToBase },
  { key: 'gainLoss', kind: 'money', label: 'Gain/loss', align: 'right', render: (row) => (row.outcome === 'not_computable' ? 'Not computable' : row.gainLossBase) },
  { key: 'reason', label: 'Why not computable', render: (row) => row.notComputableReason ?? '' },
  { key: 'account', label: 'FX account', render: (row) => row.fxGainLossAccount || 'Unconfigured' },
]

export default async function FxGainLossAnalyticsPage({ searchParams }: Props) {
  await requireFinanceAnalyticsAccess()
  const filters = financeAnalyticsFiltersFromSearch(await searchParams)
  const report = await loadFxGainLossReportForPage(filters)
  const baseCurrency = await getBaseCurrencyDisplay()
  return (
    <FinanceAnalyticsReportPage
      title="FX Gain/Loss"
      description="Realised FX gain and loss by settled receivable and payable transaction, measured at IMS's rates. Information only: IMS posts no FX journal; Xero books realised and unrealised currency gains itself."
      reportKey="fx-gain-loss"
      baseCurrency={baseCurrency}
      filters={financeAnalyticsFiltersForUi(filters)}
      resolved={report}
      pageInfo={report.pageInfo}
      rows={report.rows}
      rowKey={(row) => `${row.side}:${row.settlementId}`}
      columns={columns}
      summary={[
        { kind: 'money', label: 'Net gain/loss', value: report.totals.gainLossBase ?? '0' },
        { kind: 'money', label: 'Gains', value: report.totals.gainsBase ?? '0' },
        { kind: 'money', label: 'Losses', value: report.totals.lossesBase ?? '0' },
        { label: 'Rows', value: report.totals.rowCount ?? '0' },
        { label: 'Not computable (no rate)', value: report.totals.unconvertedCount ?? '0' },
      ]}
      notices={report.notices}
    />
  )
}
