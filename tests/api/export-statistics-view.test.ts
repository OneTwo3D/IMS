import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'
import { NextRequest } from 'next/server'

import { statExportHref } from '@/lib/analytics/stat-view-export'
import type { AnalyticsFilterRule } from '@/lib/analytics/table-filter-sort'

// The statistics pages filter and sort in the browser; their CSV must hold the same rows in the same order.

const onHand = [
  { sku: 'B-2', name: 'Beta', quantity: 5, reservedQty: 0, available: 5, inventoryValue: 50 },
  { sku: 'A-1', name: 'Alpha', quantity: 20, reservedQty: 1, available: 19, inventoryValue: 200 },
  { sku: 'C-3', name: 'Gamma', quantity: 1, reservedQty: 0, available: 1, inventoryValue: 10 },
]
const none = async () => []

mock.module('@/lib/auth/server', { namedExports: { requireApiAuth: async () => ({ user: { id: 'u1', role: 'ADMIN', sessionAuthTime: Math.floor(Date.now() / 1000) } }) } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {}, logActivityPersisted: async () => true } })
mock.module('@/app/actions/sales-stats', {
  namedExports: { getProductSalesStats: async () => ({ rows: [] }), getShipments: none, getDetails: none, getInvoiceStats: none, getRefundStats: none, getCustomerAging: none },
})
mock.module('@/app/actions/purchase-stats', {
  namedExports: { getPurchaseProductStats: none, getReceivedGoods: none, getPurchaseBills: none, getSupplierAging: none, getPurchaseDetails: none },
})
mock.module('@/app/actions/inventory-stats', {
  namedExports: { getStockOnHand: async () => onHand, getStockMovements: none, getStockAllocations: none, getReorderInventory: none },
})
mock.module('@/app/actions/forecasting', { namedExports: { generateForecasts: none } })

async function skus(href: string): Promise<string[]> {
  const { GET } = await import('../../app/api/export/analytics/route.ts')
  const response = await GET(new NextRequest(new URL(href, 'http://localhost')))
  assert.equal(response.status, 200)
  return (await response.text()).split('\r\n').slice(1).map((line) => line.split(',')[0]!)
}

const rule = (field: string, operator: string, value: string): AnalyticsFilterRule => ({ field, operator, value })

test('the export holds the filtered rows in the sorted order', async () => {
  const href = statExportHref('inv_onhand', { rules: [rule('quantity', '>', '2')], sortCol: 'name', sortDir: 'asc' })
  assert.deepEqual(await skus(href), ['A-1', 'B-2'])
  assert.deepEqual(await skus(statExportHref('inv_onhand', { rules: [], sortCol: 'quantity', sortDir: 'desc' })), ['A-1', 'B-2', 'C-3'])
  assert.deepEqual(await skus(statExportHref('inv_onhand', { rules: [rule('sku', 'contains', 'c-')], sortCol: null, sortDir: 'desc' })), ['C-3'])
})

test('with nothing filtered or sorted the address and the file are the plain ones', async () => {
  const href = statExportHref('inv_onhand', { rules: [rule('sku', 'contains', '')], sortCol: null, sortDir: 'desc' })
  assert.equal(href, '/api/export/analytics?type=inv_onhand')
  assert.deepEqual(await skus(href), ['B-2', 'A-1', 'C-3'])
})

test('rules that cannot be read refuse the export rather than send every row', async () => {
  const { GET } = await import('../../app/api/export/analytics/route.ts')
  for (const rules of ['nonsense', '{}', '[{"field":"sku"}]']) {
    const response = await GET(new NextRequest(`http://localhost/api/export/analytics?type=inv_onhand&rules=${encodeURIComponent(rules)}`))
    assert.equal(response.status, 400, rules)
  }
})

test('every type takes its rows through the view, and every statistics page builds its link from it', () => {
  const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
  const route = read('app/api/export/analytics/route.ts')
  const reads = route.match(/await (get[A-Za-z]+|generateForecasts)\(/g) ?? []
  assert.equal(reads.length, 16)
  assert.equal((route.match(/onScreen\(\(?await /g) ?? []).length, reads.length)
  for (const page of ['sales', 'purchase', 'inventory']) {
    assert.match(read(`app/(dashboard)/analytics/${page}-stats/${page}-stats-client.tsx`), /href=\{statExportHref\(.*rules: filterRules, sortCol/, page)
  }
})
