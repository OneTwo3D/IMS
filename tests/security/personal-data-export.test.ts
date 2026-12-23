import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { NextRequest } from 'next/server'

import { hasPermission, ROLES } from '@/lib/permissions'
import { personalDataExportName } from '@/lib/security/personal-data-export'

// Exports that carry customer personal data need the export permission (ADMIN and MANAGER only), a recent sign-in, and leave an
// activity-log entry saying who exported what and how many rows. The gates are real; only the session, database and log are faked.

const state = {
  role: 'ADMIN',
  authAgeSeconds: 0,
  reads: [] as string[],
  logs: [] as Array<Record<string, unknown>>,
  logWorks: true,
}

mock.module('@/lib/auth', {
  namedExports: {
    auth: async () => ({
      user: { id: 'u1', email: 'u@example.test', name: 'U', role: state.role, sessionAuthTime: Math.floor(Date.now() / 1000) - state.authAgeSeconds },
    }),
  },
})
mock.module('@/lib/db', {
  namedExports: {
    db: {
      customer: {
        findMany: async () => {
          state.reads.push('customer')
          return [{ id: 'c1', firstName: 'Ann', lastName: 'A' }, { id: 'c2', firstName: 'Bob', lastName: 'B' }]
        },
      },
      salesOrder: {
        findMany: async () => {
          state.reads.push('salesOrder')
          const line = { sku: 'S', qty: 1, unitPriceForeign: 1, discountAmount: 0, discountStr: null, taxRate: null }
          return [{ id: 'o1', fxRateToBase: 1, shippingForeign: 0, lines: [line, line, line] }]
        },
      },
    },
  },
})
mock.module('@/lib/activity-log', {
  namedExports: {
    logActivity: async () => {},
    logActivityPersisted: async (entry: Record<string, unknown>) => {
      state.logs.push(entry)
      return state.logWorks
    },
  },
})

function reset(role: string, authAgeSeconds = 0) {
  Object.assign(state, { role, authAgeSeconds, logWorks: true })
  state.reads.length = 0
  state.logs.length = 0
}

const ROUTES = {
  contacts: async (query = '') => (await import('@/app/api/export/contacts/route')).GET(new NextRequest(`http://ims.test/api/export/contacts${query}`)),
  sales: async (query = '') => (await import('@/app/api/export/sales/route')).GET(new NextRequest(`http://ims.test/api/export/sales${query}`)),
}

test('only ADMIN and MANAGER hold the personal-data export permission', () => {
  assert.deepEqual(ROLES.filter((role) => hasPermission(role, 'export.personal_data')), ['ADMIN', 'MANAGER'])
})

test('the exports that carry customer personal data are recognised, and the others are not', () => {
  for (const href of [
    '/api/export/contacts',
    '/api/export/sales',
    '/api/export/analytics?type=shipments',
    '/api/export/analytics?type=details',
    '/api/export/analytics?type=invoices',
    '/api/export/analytics?type=aging',
    '/api/export/sales-analytics?report=customers',
    '/api/export/sales-analytics?report=returns&metadata=1',
    '/api/export/sales-analytics?report=sales&groupBy=customer',
    '/api/export/sales-analytics?groupBy=customer',
    '/api/export/inventory-costing?report=cogs&groupBy=customer',
    '/api/export/finance-analytics?report=ar-aging',
    '/api/export/finance-analytics?report=fx-gain-loss',
  ]) assert.ok(personalDataExportName(href), href)
  for (const href of [
    '/api/export/contacts?template=1',
    '/api/export/sales?template=1',
    '/api/export/analytics',
    '/api/export/analytics?type=refunds',
    '/api/export/analytics?type=po_aging',
    '/api/export/sales-analytics?report=sales&groupBy=product',
    '/api/export/sales-analytics?report=margin&groupBy=customer',
    '/api/export/inventory-costing?report=cogs',
    '/api/export/finance-analytics',
    '/api/export/finance-analytics?report=ap-aging',
    '/api/export/products',
    '/api/export/suppliers',
  ]) assert.equal(personalDataExportName(href), null, href)
})

for (const [name, call] of Object.entries(ROUTES)) {
  for (const role of ['WAREHOUSE', 'FINANCE', 'READONLY', 'SUPPLIER']) {
    test(`${name} export refuses ${role} without reading any row`, async () => {
      reset(role)
      const res = await call()
      assert.equal(res.status, 403)
      assert.deepEqual(state.reads, [])
    })
  }

  test(`${name} export asks a stale session to sign in again, without reading any row`, async () => {
    reset('MANAGER', 3600)
    const res = await call()
    assert.equal(res.status, 403)
    assert.equal(((await res.json()) as { code?: string }).code, 'fresh_auth_required')
    assert.deepEqual(state.reads, [])
    assert.deepEqual(state.logs, [])
  })

  test(`${name} export returns no data when the export cannot be recorded`, async () => {
    reset('ADMIN')
    state.logWorks = false
    const res = await call()
    assert.equal(res.status, 500)
    assert.doesNotMatch(await res.text(), /Ann|,S,/)
  })

  test(`${name} template stays available to a sales role with an old sign-in, and is not logged`, async () => {
    reset('READONLY', 3600)
    const res = await call('?template=1')
    assert.equal(res.status, 200)
    assert.deepEqual(state.logs, [])
  })
}

for (const [name, rows] of [['contacts', 2], ['sales', 3]] as const) {
  test(`${name} export records who exported it and how many rows`, async () => {
    reset('MANAGER')
    const res = await ROUTES[name]()
    assert.equal(res.status, 200)
    assert.equal(state.logs.length, 1)
    assert.equal(state.logs[0].userId, 'u1')
    assert.equal(state.logs[0].level, 'WARNING')
    assert.deepEqual(state.logs[0].metadata, { export: name === 'sales' ? 'sales-orders' : 'contacts', rowCount: rows })
    assert.match(String(state.logs[0].description), new RegExp(`${rows} rows`))
  })
}

const OTHER_ROUTES: Array<[string, () => Promise<{ GET: (req: NextRequest) => Promise<Response> }>, string]> = [
  ['analytics', () => import('@/app/api/export/analytics/route'), '/api/export/analytics?type=aging'],
  ['sales-analytics', () => import('@/app/api/export/sales-analytics/route'), '/api/export/sales-analytics?report=customers'],
  ['inventory-costing', () => import('@/app/api/export/inventory-costing/route'), '/api/export/inventory-costing?report=cogs&groupBy=customer'],
  ['finance-analytics', () => import('@/app/api/export/finance-analytics/route'), '/api/export/finance-analytics?report=ar-aging'],
]

for (const [name, load, href] of OTHER_ROUTES) {
  test(`${name} customer report needs a recent sign-in`, async () => {
    reset('ADMIN', 3600)
    const res = await (await load()).GET(new NextRequest(`http://ims.test${href}`))
    assert.equal(res.status, 403)
    assert.equal(((await res.json()) as { code?: string }).code, 'fresh_auth_required')
  })
}

test('FINANCE keeps analytics access but not the customer reports', async () => {
  reset('FINANCE')
  const res = await (await import('@/app/api/export/finance-analytics/route')).GET(new NextRequest('http://ims.test/api/export/finance-analytics?report=ar-aging'))
  assert.equal(res.status, 403)
})
