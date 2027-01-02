import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { ReportDatePresets, reportWindowText } from '@/app/(dashboard)/analytics/_components/report-date-window'
import { FinanceAnalyticsReportPage } from '@/app/(dashboard)/analytics/_components/finance-analytics-report'
import { StockPositionReportPage } from '@/app/(dashboard)/analytics/_components/stock-position-report'
import { SalesAnalyticsReportPage } from '@/app/(dashboard)/analytics/_components/sales-analytics-report'
import { londonPeriod } from '@/lib/domain/math/london-period'
import { inventoryLedgerWindow } from '@/lib/domain/inventory/inventory-ledger-reports'
import { reportDatePresets } from '@/lib/reports/date-presets'

const byKey = (today: string) => Object.fromEntries(reportDatePresets(today).map((p) => [p.key, `${p.dateFrom}..${p.dateTo}`]))
const pageInfo = { page: 1, pageSize: 100, totalRows: 0, totalPages: 1, hasNextPage: false, hasPreviousPage: false }
const page = { title: 'T', description: 'D', filters: {}, pageInfo, rows: [], rowKey: () => 'k', columns: [], summary: [] }
const input = (html: string, id: string) => html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))?.[0]

test('presets count inclusive days across month, year and leap boundaries', () => {
  assert.deepEqual(byKey('2027-01-02'), {
    'last-7-days': '2026-12-27..2027-01-02',
    'last-30-days': '2026-12-04..2027-01-02',
    'last-90-days': '2026-10-05..2027-01-02',
    'this-month': '2027-01-01..2027-01-02',
    'last-month': '2026-12-01..2026-12-31',
    'this-year': '2027-01-01..2027-01-02',
    'last-year': '2026-01-01..2026-12-31',
  })
  assert.equal(byKey('2028-03-31')['last-month'], '2028-02-01..2028-02-29')
})

test('"Last 30 days" is the window a report uses when no date is given', () => {
  // 23:30 UTC on 30 June is already 1 July in London.
  const window = londonPeriod({}, new Date('2026-06-30T23:30:00Z'), 30)
  const label = (d: Date) => d.toISOString().slice(0, 10)
  assert.equal(byKey('2026-07-01')['last-30-days'], `${label(window.fromLabel)}..${label(window.toLabel)}`)
})

test('the window is put into words, including open and as-of windows', () => {
  assert.equal(reportWindowText({ dateFrom: '2026-10-01', dateTo: '2026-11-10' }, 'range'), 'Period: 1 Oct 2026 – 10 Nov 2026')
  assert.equal(reportWindowText({ dateFrom: null, dateTo: null }, 'range'), 'Period: all dates')
  assert.equal(reportWindowText({ dateFrom: '2026-10-01', dateTo: null }, 'range'), 'Period: from 1 Oct 2026')
  assert.equal(reportWindowText({ dateFrom: null, dateTo: '2026-10-01' }, 'range'), 'Period: up to 1 Oct 2026')
  // The last instant of a BST day is still that day.
  assert.equal(reportWindowText({ asOf: '2026-07-01T22:59:59.999Z' }, 'as-of'), 'As of 1 Jul 2026')
})

test('a preset link keeps the other filters, returns to page 1 and marks the window in use', () => {
  const html = renderToStaticMarkup(React.createElement(ReportDatePresets, {
    params: new URLSearchParams({ groupBy: 'customer', page: '3' }),
    resolved: { dateFrom: '2026-12-01', dateTo: '2026-12-31' },
    today: '2027-01-02',
  }))
  const current = html.match(/<a[^>]*aria-current="true"[^>]*>/g) ?? []
  assert.equal(current.length, 1)
  assert.match(current[0]!, /href="\?groupBy=customer&amp;page=1&amp;dateFrom=2026-12-01&amp;dateTo=2026-12-31"/)
})

test('the ledger window is open on a side with no readable date', () => {
  assert.deepEqual(inventoryLedgerWindow({ dateFrom: 'nonsense', dateTo: '2026-03-01' }), { dateFrom: null, dateTo: '2026-03-01' })
})

test('with no dates in the address the inputs, the chip and the CSV link carry the window the report used', () => {
  const html = renderToStaticMarkup(React.createElement(SalesAnalyticsReportPage, {
    ...page, reportKey: 'fulfillment', resolved: { dateFrom: '2026-12-04', dateTo: '2027-01-02' },
  }))
  assert.match(input(html, 'dateFrom')!, /value="2026-12-04"/)
  assert.match(input(html, 'dateTo')!, /value="2027-01-02"/)
  assert.match(html, /Period: 4 Dec 2026 – 2 Jan 2027/)
  assert.match(html, /\/api\/export\/sales-analytics\?[^"]*dateFrom=2026-12-04&amp;dateTo=2027-01-02/)
})

test('a stock report with no day chosen leaves the as-of box empty, so another filter does not turn "now" into the end of today', () => {
  const html = (asOf?: string) => renderToStaticMarkup(React.createElement(StockPositionReportPage, {
    ...page, filters: { asOf }, filterOptions: { warehouses: [], categories: [], suppliers: [], productTypes: [] }, reportKey: 'dead-stock', dateMode: 'as-of',
    resolved: { asOf: '2027-01-02T10:15:00.000Z' },
  }))
  assert.match(input(html(), 'asOf')!, /value=""/)
  assert.match(html(), /As of 2 Jan 2027/)
  assert.match(input(html('2027-01-02'), 'asOf')!, /value="2027-01-02"/)
  assert.match(input(html('nonsense'), 'asOf')!, /value=""/)
})

test('an as-of finance balance offers its end date only, and no range presets', () => {
  const html = renderToStaticMarkup(React.createElement(FinanceAnalyticsReportPage, {
    ...page, reportKey: 'grir', resolved: { dateFrom: '2026-12-04', dateTo: '2027-01-02' },
  }))
  assert.equal(input(html, 'dateFrom'), undefined)
  assert.match(input(html, 'dateTo')!, /value="2027-01-02"/)
  assert.match(html, /As of 2 Jan 2027/)
  assert.doesNotMatch(html, /Date presets/)
  assert.doesNotMatch(html, /\/api\/export\/finance-analytics\?[^"]*dateFrom/)
})
