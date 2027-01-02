import { NextRequest, NextResponse } from 'next/server'
import { requireApiAuth } from '@/lib/auth/server'
import { personalDataExportDenied, recordPersonalDataExport } from '@/lib/security/personal-data-export-guard'
import { csvReportResponse, toCsv } from '@/lib/csv'
import {
  getApAgingReport,
  getArAgingReport,
  getCurrencySummaryReport,
  getFxGainLossReport,
  getGrirReport,
  getVatReport,
  type FinanceAnalyticsFilters,
} from '@/lib/domain/finance/finance-period-analytics'
import { agingBucketLabels } from '@/lib/domain/finance/aging-buckets'
import { canAccessFinanceAnalytics } from '@/lib/security/finance-analytics-access'
import { sourceLimitCsvResponse } from '@/lib/csv-source-limit'
import { isSourceScanTooLargeError } from '@/lib/security/source-scan-error'

const EXPORT_COLUMNS: Record<string, string[]> = {
  'vat': ['side', 'jurisdiction', 'taxRateName', 'accountingTaxType', 'ratePct', 'lineCount', 'taxableBase', 'taxBase'],
  'ar-aging': ['partyName', 'contact', 'documentCount', 'current', 'bucket1', 'bucket2', 'bucket3', 'bucket4', 'outstandingBase', 'lastPaymentDate', 'currentBound', 'bucket1Bound', 'bucket2Bound', 'bucket3Bound', 'bucket4Bound', 'outstandingBound'],
  'ap-aging': ['partyName', 'contact', 'documentCount', 'current', 'bucket1', 'bucket2', 'bucket3', 'bucket4', 'outstandingBase', 'lastPaymentDate'],
  'currency-summary': ['currency', 'salesDocumentCount', 'salesForeign', 'salesBase', 'arOutstandingForeign', 'arOutstandingBase', 'arOutstandingBound', 'purchaseDocumentCount', 'purchasesForeign', 'purchasesBase', 'apOutstandingForeign', 'apOutstandingBase'],
  'grir': ['supplierName', 'poReference', 'poStatus', 'receivedNotBilledBase', 'receivedNotBilledQty', 'billedNotReceivedBase', 'billedNotReceivedQty', 'creditNotesBase', 'netBase', 'priceVarianceBase', 'fxVarianceBase', 'oldestOpenDate', 'ageDays'],
  'fx-gain-loss': ['side', 'settlementId', 'documentId', 'reference', 'partyName', 'currency', 'paidAt', 'paidDate', 'amountForeign', 'bookedRateToBase', 'settlementRateToBase', 'bookedBase', 'settlementBase', 'gainLossBase', 'outcome', 'notComputableReason', 'controlAccount', 'fxGainLossAccount'],
}

const FINANCE_ANALYTICS_CSV_ROW_LIMIT = 50000

function one(req: NextRequest, key: string): string | undefined {
  return req.nextUrl.searchParams.get(key) ?? undefined
}

function positiveInteger(value: string | undefined): number | undefined {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

function filtersFromRequest(req: NextRequest): FinanceAnalyticsFilters {
  return {
    dateFrom: one(req, 'dateFrom'),
    dateTo: one(req, 'dateTo'),
    pageSize: positiveInteger(one(req, 'pageSize')) ?? 100,
    bucket1Days: positiveInteger(one(req, 'bucket1Days')),
    bucket2Days: positiveInteger(one(req, 'bucket2Days')),
    bucket3Days: positiveInteger(one(req, 'bucket3Days')),
    // Only the VAT report reads it; the same reading as the page's, so the file holds the rows on screen.
    vatReportingCategory: one(req, 'vatReportingCategory')?.trim() || undefined,
  }
}

function rejectOversizedExport(totalRows: number): NextResponse | null {
  return totalRows > FINANCE_ANALYTICS_CSV_ROW_LIMIT
    ? NextResponse.json(
      { error: `Finance analytics CSV exports are capped at ${FINANCE_ANALYTICS_CSV_ROW_LIMIT.toLocaleString()} rows. Narrow the filters and retry.` },
      { status: 413 },
    )
    : null
}

/** The aging CSVs head their bucket columns with the same words as the screen, for the buckets asked for. */
export function agingCsvColumns(report: 'ar-aging' | 'ap-aging', filters: FinanceAnalyticsFilters): Array<{ key: string; header: string }> {
  const labels: Record<string, string> = agingBucketLabels(filters)
  return EXPORT_COLUMNS[report]!.map((key) => {
    const bucket = key.replace(/Bound$/, '')
    const label = labels[bucket]
    return { key, header: label ? (bucket === key ? label : `${label} bound`) : key }
  })
}

function agingCsv(report: 'ar-aging' | 'ap-aging', filters: FinanceAnalyticsFilters, rows: Record<string, unknown>[]): string {
  const columns = agingCsvColumns(report, filters)
  return toCsv(rows.map((row) => Object.fromEntries(columns.map(({ key, header }) => [header, row[key]]))), columns.map((column) => column.header))
}

export async function GET(req: NextRequest) {
  const session = await requireApiAuth()
  if (session instanceof NextResponse) return session
  if (!canAccessFinanceAnalytics(session.user.role)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const denied = personalDataExportDenied(session, req.url)
  if (denied) return denied

  const filters = filtersFromRequest(req)
  const reportType = req.nextUrl.searchParams.get('report') ?? 'vat'
  const date = new Date().toISOString().slice(0, 10)

  try {
    switch (reportType) {
    case 'vat': {
      const report = await getVatReport({ ...filters, pageSize: FINANCE_ANALYTICS_CSV_ROW_LIMIT }, { paginate: false })
      const oversized = rejectOversizedExport(report.pageInfo.totalRows)
      if (oversized) return oversized
      return csvReportResponse(toCsv(report.rows, EXPORT_COLUMNS['vat']), `vat-${date}.csv`)
    }
    case 'ar-aging': {
      const report = await getArAgingReport({ ...filters, pageSize: FINANCE_ANALYTICS_CSV_ROW_LIMIT }, { paginate: false })
      const oversized = rejectOversizedExport(report.pageInfo.totalRows)
      if (oversized) return oversized
      const unrecorded = await recordPersonalDataExport(session, req.url, report.rows.length)
      if (unrecorded) return unrecorded
      return csvReportResponse(agingCsv('ar-aging', filters, report.rows), `ar-aging-${date}.csv`)
    }
    case 'ap-aging': {
      const report = await getApAgingReport({ ...filters, pageSize: FINANCE_ANALYTICS_CSV_ROW_LIMIT }, { paginate: false })
      const oversized = rejectOversizedExport(report.pageInfo.totalRows)
      if (oversized) return oversized
      return csvReportResponse(agingCsv('ap-aging', filters, report.rows), `ap-aging-${date}.csv`)
    }
    case 'currency-summary': {
      const report = await getCurrencySummaryReport({ ...filters, pageSize: FINANCE_ANALYTICS_CSV_ROW_LIMIT }, { paginate: false })
      const oversized = rejectOversizedExport(report.pageInfo.totalRows)
      if (oversized) return oversized
      return csvReportResponse(toCsv(report.rows, EXPORT_COLUMNS['currency-summary']), `currency-summary-${date}.csv`)
    }
    case 'fx-gain-loss': {
      const report = await getFxGainLossReport({ ...filters, pageSize: FINANCE_ANALYTICS_CSV_ROW_LIMIT }, { paginate: false })
      const oversized = rejectOversizedExport(report.pageInfo.totalRows)
      if (oversized) return oversized
      const unrecorded = await recordPersonalDataExport(session, req.url, report.rows.length)
      if (unrecorded) return unrecorded
      return csvReportResponse(toCsv(report.rows, EXPORT_COLUMNS['fx-gain-loss']), `fx-gain-loss-${date}.csv`)
    }
    case 'grir': {
      const report = await getGrirReport({ ...filters, pageSize: FINANCE_ANALYTICS_CSV_ROW_LIMIT }, { paginate: false })
      const oversized = rejectOversizedExport(report.pageInfo.totalRows)
      if (oversized) return oversized
      return csvReportResponse(toCsv(report.rows, EXPORT_COLUMNS['grir']), `grir-${date}.csv`)
    }
    default:
      return NextResponse.json({ error: 'Unknown finance analytics export type' }, { status: 400 })
    }
  } catch (error) {
    if (isSourceScanTooLargeError(error)) return sourceLimitCsvResponse(error, reportType === 'ar-aging' || reportType === 'ap-aging'
      ? agingCsvColumns(reportType, filters).map((column) => column.header)
      : EXPORT_COLUMNS[reportType] ?? [], `${reportType}-${date}.csv`)
    throw error
  }
}
