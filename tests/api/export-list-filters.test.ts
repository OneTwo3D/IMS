import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { NextRequest } from 'next/server'

import { purchaseListExport, salesListExport, searchListExport } from '@/lib/domain/lists/list-export'

// The list exports follow the list's filters. With none set, the address and the query are the ones from before.

type Query = { where?: unknown; take?: number }
const asked: Record<string, Query> = {}
let orderRows = 0
const order = (n: number) => ({
  id: `o${n}`, orderNumber: `SO-${n}`, reference: `PO-${n}`, currency: 'GBP', fxRateToBase: 1, createdAt: new Date('2026-01-01'),
  supplier: { name: 'S' }, lines: [], freightCostLines: [],
})
const model = (name: string, rows: () => unknown[]) => ({ findMany: async (query: Query) => { asked[name] = query; return rows() } })

mock.module('@/lib/auth/server', { namedExports: { requireApiAuth: async () => ({ user: { id: 'u1', role: 'ADMIN', sessionAuthTime: Math.floor(Date.now() / 1000) } }) } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {}, logActivityPersisted: async () => true } })
mock.module('@/lib/custom-fields/values-service', { namedExports: { loadActiveDefinitions: async () => [] } })
mock.module('@/lib/db', {
  namedExports: {
    db: {
      salesOrder: model('sales', () => Array.from({ length: orderRows }, (_, n) => order(n))),
      purchaseOrder: model('purchase', () => Array.from({ length: orderRows }, (_, n) => order(n))),
      customer: model('contacts', () => []),
      supplier: model('suppliers', () => []),
      supplierProduct: model('supplierProducts', () => []),
    },
  },
})

const routes = {
  sales: () => import('../../app/api/export/sales/route.ts'),
  purchase: () => import('../../app/api/export/purchase-orders/route.ts'),
  contacts: () => import('../../app/api/export/contacts/route.ts'),
  suppliers: () => import('../../app/api/export/suppliers/route.ts'),
  supplierProducts: () => import('../../app/api/export/supplier-products/route.ts'),
}

async function get(route: keyof typeof routes, href: string): Promise<Response> {
  const { GET } = await routes[route]()
  return GET(new NextRequest(new URL(href, 'http://localhost')))
}

const address = (query: string) => new URLSearchParams(query)

test('an unfiltered list keeps the plain address', () => {
  for (const query of ['', 'page=3', 'completed=1&archived=1', 'sort=total&dir=asc', 'status=NOPE', 'q=%20%20', 'cf=gone&cfv=x']) {
    assert.deepEqual(salesListExport(address(query), false), { exportUrl: '/api/export/sales', filtered: false }, query)
    assert.deepEqual(purchaseListExport(address(query)), { exportUrl: '/api/export/purchase-orders', filtered: false }, query)
  }
  assert.deepEqual(searchListExport('/api/export/suppliers', '  '), { exportUrl: '/api/export/suppliers', filtered: false })
})

test('an unfiltered export reads what it always read', async () => {
  orderRows = 0
  for (const route of Object.keys(routes) as Array<keyof typeof routes>) {
    const { exportUrl } = { exportUrl: `/api/export/${{ sales: 'sales', purchase: 'purchase-orders', contacts: 'contacts', suppliers: 'suppliers', supplierProducts: 'supplier-products' }[route]}` }
    assert.equal((await get(route, exportUrl)).status, 200, route)
  }
  assert.equal(asked.sales!.where, undefined)
  assert.equal(asked.sales!.take, 5000)
  assert.equal(asked.purchase!.where, undefined)
  assert.equal(asked.purchase!.take, 5000)
  assert.deepEqual(asked.contacts!.where, { active: true })
  assert.deepEqual(asked.suppliers!.where, { active: true })
  assert.equal(asked.supplierProducts!.where, undefined)
})

test('a filtered export asks for the rows the list asks for', async () => {
  orderRows = 1
  const { buildSalesOrderListWhere, buildPurchaseOrderListWhere } = await import('@/lib/domain/lists/order-list-query')
  const { supplierSearchWhere } = await import('@/lib/domain/lists/supplier-search')
  const { customerSearchWhere } = await import('@/lib/domain/lists/directory-search')

  const sales = salesListExport(address('q=acme&status=SHIPPED&completed=1&page=2'), false)
  assert.equal(sales.filtered, true)
  assert.equal((await get('sales', sales.exportUrl)).status, 200)
  assert.deepEqual(asked.sales!.where, buildSalesOrderListWhere({ q: 'acme', statuses: ['SHIPPED'], invoicing: [], showCompleted: true, includeArchived: false, quotesOnly: false }))

  const purchase = purchaseListExport(address('returned=1&archived=1'))
  assert.equal((await get('purchase', purchase.exportUrl)).status, 200)
  assert.deepEqual(asked.purchase!.where, buildPurchaseOrderListWhere({ q: '', statuses: [], invoiced: false, returned: true, includeArchived: true }))

  await get('contacts', searchListExport('/api/export/contacts', 'ann lee').exportUrl)
  assert.deepEqual(asked.contacts!.where, { active: true, archived: { not: true }, ...customerSearchWhere('ann lee') })
  await get('suppliers', searchListExport('/api/export/suppliers', 'acme').exportUrl)
  assert.deepEqual(asked.suppliers!.where, { active: true, ...supplierSearchWhere('acme') })
  await get('supplierProducts', searchListExport('/api/export/supplier-products', 'acme').exportUrl)
  assert.deepEqual(asked.supplierProducts!.where, { supplier: supplierSearchWhere('acme') })
})

test('a filtered order export over the cap is refused, not cut short', async () => {
  orderRows = 5001
  for (const [route, href] of [['sales', '/api/export/sales?q=acme'], ['purchase', '/api/export/purchase-orders?q=acme']] as const) {
    const response = await get(route, href)
    assert.equal(response.status, 413, route)
    assert.match(((await response.json()) as { error: string }).error, /capped at 5,000/)
    assert.equal(asked[route]!.take, 5001)
  }
})
