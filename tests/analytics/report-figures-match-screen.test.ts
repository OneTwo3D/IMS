import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import React from 'react'
import { NextRequest } from 'next/server'

import { Prisma } from '@/app/generated/prisma/client'

// Stock Adjustments, Customer Mix and the aging reports: the screen and the CSV show the same figures
// under the same names.

const D = (value: string) => new Prisma.Decimal(value)

mock.module('@/lib/security/inventory-ledger-access', {
  namedExports: { requireInventoryLedgerReportAccess: async () => ({ user: { id: 'u1', role: 'ADMIN' } }), inventoryLedgerApiAccessDenied: () => null },
})
mock.module('@/lib/security/finance-analytics-page-access', { namedExports: { requireFinanceAnalyticsAccess: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requireRole: async () => ({ user: { id: 'u1', role: 'ADMIN' } }),
    requireApiAuth: async () => ({ user: { id: 'u1', role: 'ADMIN', sessionAuthTime: Math.floor(Date.now() / 1000) } }),
  },
})
mock.module('@/lib/security/personal-data-export-guard', { namedExports: { personalDataExportDenied: () => null, recordPersonalDataExport: async () => null } })
mock.module('@/app/actions/company', { namedExports: { getOrganisation: async () => ({ baseCurrency: 'GBP' }) } })
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyDisplay: async () => ({ code: 'GBP', symbol: '£' }) } })

function movement(id: string, direction: 'in' | 'out', value: string) {
  return {
    id, createdAt: new Date('2026-06-01T12:00:00.000Z'), type: 'ADJUSTMENT', productId: 'p1', qty: D('1'),
    totalValueBase: D(value), unitCostBase: D(value), referenceType: null, referenceId: null, note: 'Damaged',
    product: { sku: 'SKU-1', name: 'Widget', stockUnit: 'pcs' },
    fromWarehouseId: direction === 'out' ? 'w1' : null,
    toWarehouseId: direction === 'in' ? 'w1' : null,
    fromWarehouse: direction === 'out' ? { code: 'MAIN', name: 'Main' } : null,
    toWarehouse: direction === 'in' ? { code: 'MAIN', name: 'Main' } : null,
  }
}

// Two increases (100 and 40) and one decrease (25): net +115.
const MOVEMENTS = [movement('m1', 'in', '100'), movement('m2', 'out', '25'), movement('m3', 'in', '40')]
const ledgerClient = {
  stockMovement: {
    count: async () => MOVEMENTS.length,
    findMany: async () => MOVEMENTS,
    aggregate: async ({ where }: { where: unknown }) => {
      // The negative side is the only one that asks for a null destination.
      const out = JSON.stringify(where).includes('"toWarehouseId":null')
      const rows = MOVEMENTS.filter((row) => (row.toWarehouseId === null) === out)
      const sum = (key: 'qty' | 'totalValueBase') => D(String(rows.reduce((total, row) => total + Number(row[key].toString()), 0)))
      return { _sum: { qty: sum('qty'), totalValueBase: sum('totalValueBase') } }
    },
    groupBy: async () => [],
  },
  adjustmentReason: { findMany: async () => [{ name: 'Damaged' }] },
  product: { findMany: async () => [] },
  wmsAsnMap: { findMany: async () => [] },
} as never

type Ledger = typeof import('@/lib/domain/inventory/inventory-ledger-reports')

let ledgerLoaded: Promise<Ledger['getStockAdjustmentReport']> | undefined
/** The real report over the fake client, also put in place of the one the page and the export import. */
function adjustmentReport(): Promise<Ledger['getStockAdjustmentReport']> {
  ledgerLoaded ??= (async () => {
    const stockReports = await import('@/lib/domain/inventory/stock-position-reports')
    mock.module('@/lib/domain/inventory/stock-position-reports', {
      namedExports: { ...stockReports, getStockPositionFilterOptions: async () => ({ warehouses: [], products: [] }), stockPositionSelectedFilterOptionInputs: () => ({}) },
    })
    const ledger = await import('@/lib/domain/inventory/inventory-ledger-reports')
    const report: Ledger['getStockAdjustmentReport'] = (filters, options = {}) => ledger.getStockAdjustmentReport(filters, { ...options, client: ledgerClient })
    mock.module('@/lib/domain/inventory/inventory-ledger-reports', { namedExports: { ...ledger, getStockAdjustmentReport: report } })
    return report
  })()
  return ledgerLoaded
}

type Column = { key: string; label: string; render: (row: never) => React.ReactNode; footer?: React.ReactNode }
type Element = { props: { columns: Column[]; rows: never[]; summary: Array<{ label: string; value: string }> } }

test('stock adjustments: write-off value counts decreases only, increases and net are separate', async () => {
  const getReport = await adjustmentReport()
  const report = await getReport({ includeCost: true })
  assert.equal(report.totals.writeOffValueBase, '25')
  assert.equal(report.totals.increaseValueBase, '140')
  assert.equal(report.totals.movementValueBase, '115')
  assert.deepEqual(report.rows.map((row) => [row.writeOffValueBase, row.increaseValueBase]), [[null, '100'], ['25', null], [null, '40']])

  const hidden = await getReport({})
  assert.equal('writeOffValueBase' in hidden.totals, false)
  assert.equal('writeOffValueBase' in hidden.rows[0]!, false)
})

test('stock adjustments: the screen and the CSV show the same figures under the same headings', async () => {
  await adjustmentReport()
  const { default: Page } = await import('@/app/(dashboard)/analytics/stock-adjustments/page')
  const element = await Page({ searchParams: Promise.resolve({}) }) as unknown as Element
  const values = element.props.columns.filter((column) => / value$/.test(column.label))
  assert.deepEqual(values.map((column) => column.label), ['Write-off value', 'Increase value'])
  assert.deepEqual(values.map((column) => column.footer), ['£25.00', '£140.00'])
  assert.deepEqual(element.props.rows.map((row) => values.map((column) => column.render(row))), [['—', '£100.00'], ['£25.00', '—'], ['—', '£40.00']])
  assert.deepEqual(
    element.props.summary.filter((item) => /value/i.test(item.label)).map((item) => [item.label, item.value]),
    [['Write-off value', '£25.00'], ['Increase value', '£140.00'], ['Net value change', '£115.00']],
  )

  const { getInventoryLedgerExportResponse } = await import('@/app/api/export/inventory-ledger/route')
  const response = await getInventoryLedgerExportResponse(new NextRequest('http://localhost/api/export/inventory-ledger?report=stock-adjustments'), {
    getInventoryLedgerExportRowCount: async () => MOVEMENTS.length,
    loadMpnByProductId: async () => new Map(),
  })
  const { parseCsv } = await import('@/lib/csv')
  const rows = parseCsv(await response.text())
  assert.deepEqual(rows.map((row) => values.map((column) => row[column.label])), [['', '100'], ['25', ''], ['', '40']])
  assert.equal('totalValueBase' in rows[0]!, false)
})

type AgingUtils = typeof import('@/app/(dashboard)/analytics/_components/finance-analytics-page-utils')

let agingUtils: Promise<AgingUtils> | undefined
/** The real filter parsing, with empty reports: only the headings are under test. */
function emptyAgingReports(): Promise<AgingUtils> {
  agingUtils ??= (async () => {
    const utils = await import('@/app/(dashboard)/analytics/_components/finance-analytics-page-utils')
    const empty = async () => ({ rows: [], totals: {}, notices: [], pageInfo: { page: 1, pageSize: 100, totalRows: 0, totalPages: 1, hasNextPage: false, hasPreviousPage: false } })
    mock.module('@/app/(dashboard)/analytics/_components/finance-analytics-page-utils', {
      namedExports: { ...utils, loadArAgingReportForPage: empty, loadApAgingReportForPage: empty },
    })
    return utils
  })()
  return agingUtils
}

for (const report of ['ar-aging', 'ap-aging'] as const) {
  test(`${report}: screen and CSV headings follow the chosen buckets`, async () => {
    const search = { bucket1Days: '14', bucket2Days: '30', bucket3Days: '45' }
    const { financeAnalyticsFiltersFromSearch } = await emptyAgingReports()
    const { default: Page } = await import(`@/app/(dashboard)/analytics/${report}/page`)
    const element = await Page({ searchParams: Promise.resolve(search) }) as unknown as Element
    const screen = element.props.columns.filter((column) => column.key.startsWith('bucket')).map((column) => column.label)
    assert.deepEqual(screen, ['1-14 days', '15-30 days', '31-45 days', 'Over 45 days'])

    const { agingCsvColumns } = await import('@/app/api/export/finance-analytics/route')
    const csv = agingCsvColumns(report, financeAnalyticsFiltersFromSearch(search))
    assert.deepEqual(csv.filter((column) => /^bucket\d$/.test(column.key)).map((column) => column.header), screen)
    if (report === 'ar-aging') {
      assert.deepEqual(csv.filter((column) => /^bucket\dBound$/.test(column.key)).map((column) => column.header), screen.map((label) => `${label} bound`))
    }
  })
}

test('aging headings: defaults, one-day buckets, and a bucket left empty by an ignored value', async () => {
  const { agingBucketLabels } = await import('@/lib/domain/finance/aging-buckets')
  assert.deepEqual(Object.values(agingBucketLabels({})), ['1-30 days', '31-60 days', '61-90 days', 'Over 90 days'])
  assert.deepEqual(Object.values(agingBucketLabels({ bucket1Days: 1, bucket2Days: 2, bucket3Days: 3 })), ['Day 1', 'Day 2', 'Day 3', 'Over 3 days'])
  // bucket2Days 60 is not above 100, so it is ignored for the default 60: nothing can fall in it.
  assert.deepEqual(Object.values(agingBucketLabels({ bucket1Days: 100, bucket2Days: 60, bucket3Days: 120 })), ['1-100 days', 'Bucket 2 (empty)', '101-120 days', 'Over 120 days'])
})
