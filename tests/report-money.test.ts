import assert from 'node:assert/strict'
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { compareNameSkuId } from '@/lib/ui/by-product-name'
import { formatReportMoney, reportMoneyCurrency } from '@/lib/ui/report-money'
import { ProductIdentity } from '@/components/inventory/product-identity'
import { reportCell, reportFooter, reportSummaryValue } from '@/app/(dashboard)/analytics/_components/report-money'

const GBP = { code: 'GBP', symbol: '£' }
const base = { symbol: '£' }

test('money gets the symbol, thousands separators and two decimals, with the minus first', () => {
  assert.equal(formatReportMoney('1234567.5', base), '£1,234,567.50')
  assert.equal(formatReportMoney('-1', base), '-£1.00')
  assert.equal(formatReportMoney('0', base), '£0.00')
  assert.equal(formatReportMoney('-0.00', base), '£0.00')
})

test('nothing is rounded: a unit cost keeps its decimals and a large figure keeps its last digit', () => {
  assert.equal(formatReportMoney('0.123456', base), '£0.123456')
  assert.equal(formatReportMoney('90071992547409.99', base), '£90,071,992,547,409.99')
})

test('trailing zeros of a unit cost are trimmed, never below two decimals', () => {
  assert.equal(formatReportMoney('9.600000', base), '£9.60')
  assert.equal(formatReportMoney('11.237500', base), '£11.2375')
  assert.equal(formatReportMoney('-3.000000', base), '-£3.00')
  assert.equal(formatReportMoney('at most 1200.5000', base), 'at most £1,200.50')
})

test('a total over several currencies is one line per currency, each with its own symbol', () => {
  const amounts = [{ currency: 'EUR', value: '1200' }, { currency: 'GBP', value: '5' }]
  const html = (node: React.ReactNode) => renderToStaticMarkup(React.createElement('div', null, node))
  const expected = '<div><span class="block">1,200.00\u00a0€</span><span class="block">£5.00</span></div>'
  assert.equal(html(reportFooter<unknown>({ kind: 'money', footer: '1205', footerAmounts: amounts }, GBP)), expected)
  assert.equal(html(reportSummaryValue({ kind: 'money', value: '1205', amounts }, GBP)), expected)
})

test('bound marks and words stay with their figure, and text without a figure is unchanged', () => {
  assert.equal(formatReportMoney('at most 1200', base), 'at most £1,200.00')
  assert.equal(formatReportMoney('≤ 5', base), '≤ £5.00')
  assert.equal(formatReportMoney('12 ?', base), '£12.00 ?')
  assert.equal(formatReportMoney('12 ≥', base), '£12.00 ≥')
  assert.equal(formatReportMoney('1 / -2 / 3', base), '£1.00 / -£2.00 / £3.00')
  assert.equal(formatReportMoney('Withheld', base), 'Withheld')
  assert.equal(formatReportMoney('Mixed basis', base), 'Mixed basis')
})

test('a foreign amount carries its own currency, never the base symbol', () => {
  assert.equal(formatReportMoney('1234', reportMoneyCurrency('EUR', GBP)), '1,234.00\u00a0€')
  assert.equal(formatReportMoney('at most -1200', reportMoneyCurrency('EUR', GBP)), 'at most -1,200.00\u00a0€')
  assert.equal(formatReportMoney('12 ≥', { symbol: '€' }), '12.00\u00a0€ ≥')
  assert.equal(formatReportMoney('-5', reportMoneyCurrency('USD', GBP)), '-US$5.00')
  assert.equal(formatReportMoney('1000', reportMoneyCurrency('JPY', GBP)), 'JP¥1,000.00')
  assert.equal(formatReportMoney('7', reportMoneyCurrency('GBP', GBP)), '£7.00')
  // A sum over several currencies has no symbol at all.
  assert.equal(formatReportMoney('1234', reportMoneyCurrency('Multiple', GBP)), '1,234.00')
  assert.equal(formatReportMoney('1234', reportMoneyCurrency(null, GBP)), '1,234.00')
})

test('only a money column or card is formatted: quantities and percentages are untouched', () => {
  type Row = { value: string }
  const row = { value: '1234.5' }
  assert.equal(reportCell<Row>({ kind: 'money', render: (r) => r.value }, row, GBP), '£1,234.50')
  assert.equal(reportCell<Row>({ render: (r) => r.value }, row, GBP), '1234.5')
  assert.equal(reportFooter<Row>({ kind: 'money', footer: '2000' }, GBP), '£2,000.00')
  assert.equal(reportFooter<Row>({ kind: 'money', footer: '2000', footerCurrency: null }, GBP), '2,000.00')
  assert.equal(reportSummaryValue({ value: '12' }, GBP), '12')
  assert.equal(reportSummaryValue({ kind: 'money', value: '12' }, GBP), '£12.00')
})

test('every report page with a money column hands the base currency to its table', () => {
  const root = path.join(process.cwd(), 'app/(dashboard)/analytics')
  const pages = readdirSync(root)
    .map((name) => path.join(root, name, 'page.tsx'))
    .filter((file) => existsSync(file))
    .filter((file) => readFileSync(file, 'utf8').includes("kind: 'money'"))
  assert.ok(pages.length >= 15, `only ${pages.length} pages found with money columns`)
  for (const file of pages) assert.match(readFileSync(file, 'utf8'), /baseCurrency=\{baseCurrency\}/, file)
})

test('a product is named first and bold, with the SKU smaller after it; the SKU alone stays small', () => {
  const both = renderToStaticMarkup(React.createElement(ProductIdentity, { name: 'Example hotend', sku: 'EX-1' }))
  assert.ok(both.indexOf('Example hotend') < both.indexOf('EX-1'), both)
  assert.match(both, /text-sm font-semibold[^"]*">Example hotend/)
  assert.match(both, /text-xs[^"]*">EX-1/)
  const skuOnly = renderToStaticMarkup(React.createElement(ProductIdentity, { name: '', sku: 'EX-1' }))
  assert.match(skuOnly, /^<span class="font-mono text-xs[^"]*">EX-1<\/span>$/)
})

test('screen lists order by name ignoring case, then SKU, then id', () => {
  const rows = [{ name: 'beta', sku: 'B', id: '2' }, { name: 'Alpha', sku: 'C', id: '3' }, { name: 'alpha', sku: 'A', id: '1' }]
  assert.deepEqual([...rows].sort(compareNameSkuId).map((row) => row.id), ['1', '3', '2'])
})
