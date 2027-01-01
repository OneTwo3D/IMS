import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { orderListHref, withSearchQuery, EMPTY_ORDER_LIST_URL_STATE } from '@/lib/domain/lists/order-list-url'

let search = ''
mock.module('next/navigation', {
  namedExports: {
    useRouter: () => ({ push() {}, refresh() {}, replace() {} }),
    usePathname: () => '/sales',
    useSearchParams: () => new URLSearchParams(search),
  },
})
mock.module('@/components/providers/base-currency-provider', {
  namedExports: { useBaseCurrency: () => ({ code: 'GBP', symbol: '£', symbolPosition: 'PREFIX' }) },
})
mock.module('@/components/providers/timezone-provider', { namedExports: { useFormatDateTime: () => () => '1 Jan 2027' } })
mock.module('@/components/sales/so-bulk-actions', { namedExports: { SoBulkActionBar: () => null } })

const row = { id: '1', orderNumber: 'SO-1', displayOrderNumber: 'SO-1', customerName: 'Customer', status: 'DRAFT', currency: 'GBP', totalForeign: 1, totalBase: 1, lineCount: 1, shipmentStatuses: [], createdAt: '2026-01-01T00:00:00.000Z' }
const list = { rows: [row], total: 1, page: 1, pageSize: 50, pageCount: 1, queryTooShort: false, hides: {}, hiddenArchivedCount: 0, hiddenCompletedCount: 0, customFieldFilters: [], appliedCustomField: null }

async function render(query: string): Promise<string> {
  search = query
  const { SoListClient } = await import('@/app/(dashboard)/sales/so-list-client')
  return renderToStaticMarkup(React.createElement(SoListClient, { list: list as never }))
}

const header = (html: string, label: string) => new RegExp(`<th[^>]*>(?:(?!</th>).)*>${label}<`, 's').exec(html)?.[0] ?? ''

test('the sorted column says so with aria-sort; other sortable headings are buttons without it', async () => {
  const opened = await render('')
  assert.match(header(opened, 'Created'), /aria-sort="descending"/)
  assert.equal(opened.match(/aria-sort=/g)?.length, 1)
  assert.match(header(opened, 'Total'), /<button type="button"/)

  const byTotal = await render('sort=total&dir=asc')
  assert.match(header(byTotal, 'Total'), /aria-sort="ascending"/)
  assert.doesNotMatch(header(byTotal, 'Created'), /aria-sort/)
  assert.equal(byTotal.match(/aria-sort=/g)?.length, 1)
})

test('a phone, which has no column headings, gets a named Sort list showing the order in use', async () => {
  const html = await render('sort=customer&dir=desc')
  const select = /<select aria-label="Sort orders"[\s\S]*?<\/select>/.exec(html)?.[0] ?? ''
  assert.match(select, /md:hidden/)
  assert.match(select, /<option value="customer:desc" selected="">Sort: Customer, descending<\/option>/)
})

test('the sort travels in the address with the filters, and a new search keeps it', () => {
  const href = orderListHref('/sales', { ...EMPTY_ORDER_LIST_URL_STATE, statuses: ['ON_HOLD'], sort: 'total', dir: 'asc', page: 3 })
  assert.equal(href, '/sales?status=ON_HOLD&sort=total&dir=asc&page=3')
  assert.equal(withSearchQuery('/sales', href.slice(href.indexOf('?')), 'smith'), '/sales?status=ON_HOLD&sort=total&dir=asc&q=smith')
})
