import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { NextRequest } from 'next/server'

import {
  financeAnalyticsFiltersForUi,
  financeAnalyticsFiltersFromSearch,
} from '../../app/(dashboard)/analytics/_components/finance-analytics-page-utils.ts'
import { appendParams, currentParams } from '../../app/(dashboard)/analytics/_components/report-utils.ts'

// Every filter the finance report pages carry into their CSV link must reach the report the file is built from.

let seen: Record<string, unknown> = {}
const capture = async (filters: Record<string, unknown>) => {
  seen = filters
  return { rows: [], pageInfo: { totalRows: 0 } }
}

mock.module('@/lib/auth/server', { namedExports: { requireApiAuth: async () => ({ user: { id: 'u1', role: 'ADMIN', sessionAuthTime: Math.floor(Date.now() / 1000) } }) } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {}, logActivityPersisted: async () => true } })
mock.module('@/lib/security/finance-analytics-access', { namedExports: { canAccessFinanceAnalytics: () => true } })
mock.module('@/lib/domain/finance/finance-period-analytics', {
  namedExports: {
    getVatReport: capture, getArAgingReport: capture, getApAgingReport: capture,
    getCurrencySummaryReport: capture, getFxGainLossReport: capture, getGrirReport: capture,
  },
})

const SCREEN = {
  dateFrom: '2026-04-01', dateTo: '2026-06-30', pageSize: '50',
  bucket1Days: '15', bucket2Days: '45', bucket3Days: '75', vatReportingCategory: 'OSS',
}

test('the CSV of every finance report is read with the filters on screen, the VAT reporting category included', async () => {
  const { GET } = await import('../../app/api/export/finance-analytics/route.ts')
  const onScreen = financeAnalyticsFiltersForUi(financeAnalyticsFiltersFromSearch(SCREEN))
  for (const report of ['vat', 'ar-aging', 'ap-aging', 'currency-summary', 'fx-gain-loss', 'grir']) {
    seen = {}
    const href = `/api/export/finance-analytics?${appendParams(currentParams(onScreen), { report })}`
    const response = await GET(new NextRequest(new URL(href, 'http://localhost')))
    assert.equal(response.status, 200, report)
    for (const [key, value] of Object.entries(onScreen)) {
      // The export takes every row, so the page size is its own row cap, not the screen's.
      if (key === 'pageSize') continue
      assert.equal(String(seen[key]), String(value), `${report}: ${key}`)
    }
  }
})

test('a blank reporting category means all categories', async () => {
  const { GET } = await import('../../app/api/export/finance-analytics/route.ts')
  await GET(new NextRequest('http://localhost/api/export/finance-analytics?report=vat&vatReportingCategory=%20'))
  assert.equal(seen.vatReportingCategory, undefined)
})
