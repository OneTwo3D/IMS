import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { mountClientComponent } from './fixtures/render-client-component'

/** The stock counts list's status filter follows `?status=` for as long as the page is open: a link to it, and Back. */

let search = ''
const replaced: string[] = []
mock.module('next/navigation', {
  namedExports: {
    useRouter: () => ({ replace: (href: string) => { replaced.push(href) }, refresh: () => {} }),
    usePathname: () => '/stock-control/stock-counts',
    useSearchParams: () => new URLSearchParams(search),
  },
})
const action = async () => ({})
mock.module('@/app/actions/stock-counts', {
  namedExports: Object.fromEntries(['createStockCount', 'createPreparedStockCount', 'addStockCountLines', 'removeStockCountLines', 'saveStockCountCounts',
    'reconcileStockCount', 'bulkAcceptStockCountLines', 'saveStockCountSmallVarianceThreshold', 'saveStockCountRollingSize', 'postStockCount',
    'cancelStockCount', 'searchStockCountProducts'].map((name) => [name, action])),
})

test('the selector and rows follow the address after the page is mounted', async () => {
  const { StockCountsClient } = await import('@/app/(dashboard)/stock-control/stock-counts/stock-counts-client')
  const count = (reference: string, status: string) => ({
    id: reference, reference, status, warehouseId: 'w', warehouseCode: 'W', warehouseName: 'W', lines: [], prepared: false, kind: null,
    createdAt: '2026-01-01T00:00:00.000Z', notes: null,
  })
  const view = mountClientComponent(StockCountsClient as unknown as (props: unknown) => unknown, {
    initialCounts: [count('SC-OPEN', 'IN_PROGRESS'), count('SC-DONE', 'COMPLETED')], warehouses: [], reasons: [],
    smallVarianceThreshold: { units: 0, percent: 0 }, initialVarianceTab: 'ALL', initialVarianceSort: 'DEFAULT', initialOpenCountId: null, rollingSize: 10,
  })
  const shown = () => {
    // Twice: React re-renders after a state change made during render, the harness does not.
    view.render()
    const { html } = view.render()
    return {
      selected: /<option value="(ALL|DRAFT|IN_PROGRESS|COMPLETED|CANCELLED)" selected="">/.exec(html)![1],
      rows: ['SC-OPEN', 'SC-DONE'].filter((reference) => html.includes(reference)),
    }
  }
  assert.deepEqual(shown(), { selected: 'ALL', rows: ['SC-OPEN', 'SC-DONE'] })
  search = 'status=IN_PROGRESS'
  assert.deepEqual(shown(), { selected: 'IN_PROGRESS', rows: ['SC-OPEN'] })
  search = ''
  assert.deepEqual(shown(), { selected: 'ALL', rows: ['SC-OPEN', 'SC-DONE'] })

  // Choosing in the selector shows at once and writes the address.
  view.render().controls.find((control) => control.label.includes('All statuses'))!.onChange!({ target: { value: 'COMPLETED' } })
  assert.deepEqual(shown(), { selected: 'COMPLETED', rows: ['SC-DONE'] })
  assert.equal(replaced.at(-1), '/stock-control/stock-counts?status=COMPLETED')
})
