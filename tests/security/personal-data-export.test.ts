import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { NextRequest } from 'next/server'

import { hasPermission, ROLES } from '@/lib/permissions'
import { personalDataExportName } from '@/lib/security/personal-data-export'

// Exports that carry customer personal data need an export permission (ADMIN and MANAGER; FINANCE for its four finance reports only),
// a recent sign-in, and leave an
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

mock.module('next/navigation', { namedExports: { useRouter: () => ({ refresh: () => {} }) } })
mock.module('@/components/auth/use-step-up-reauth', {
  namedExports: { useStepUpReauth: () => ({ promptReauth: async () => false, stepUpDialog: null }) },
})
const passThrough = ({ children }: { children?: unknown }) => children ?? null
mock.module('@/components/ui/dropdown-menu', {
  namedExports: { DropdownMenu: passThrough, DropdownMenuContent: passThrough, DropdownMenuItem: passThrough, DropdownMenuTrigger: passThrough },
})
mock.module('@/components/ui/csv-import-flow', {
  namedExports: { CsvImportFlow: ({ children }: { children: (c: { busy: boolean; openFilePicker: () => void }) => unknown }) => children({ busy: false, openFilePicker: () => {} }) },
})

const twoRows = (source: string) => async () => {
  state.reads.push(source)
  const money = { toFixed: () => '1.00' }
  const row = { invoicedAt: '2026-01-01', createdAt: '2026-01-01', totalBase: money, balance: money, salesTotal: money, refundsTotal: money,
    dueAmount: money, overdue0_30: money, overdue31_60: money, overdue61_90: money, overdue91plus: money }
  return [row, row]
}
const twoRowReport = (source: string) => async () => {
  state.reads.push(source)
  return { rows: [{}, {}], pageInfo: { totalRows: 2 } }
}
mock.module('@/app/actions/sales-stats', {
  namedExports: {
    getProductSalesStats: twoRows('products'), getShipments: twoRows('shipments'), getDetails: twoRows('details'),
    getInvoiceStats: twoRows('invoices'), getRefundStats: twoRows('refunds'), getCustomerAging: twoRows('aging'),
  },
})
mock.module('@/lib/domain/finance/finance-period-analytics', {
  namedExports: {
    getArAgingReport: twoRowReport('ar-aging'), getFxGainLossReport: twoRowReport('fx-gain-loss'),
    getApAgingReport: twoRowReport('ap-aging'), getCurrencySummaryReport: twoRowReport('currency-summary'),
    getGrirReport: twoRowReport('grir'), getVatReport: twoRowReport('vat'),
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
  assert.deepEqual(ROLES.filter((role) => hasPermission(role, 'export.personal_data.finance')), ['ADMIN', 'MANAGER', 'FINANCE'])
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

// Every personal-data export: its route, address, recorded name, and whether FINANCE may take it.
const ALL_EXPORTS = [
  { name: 'contacts', href: '/api/export/contacts', load: () => import('@/app/api/export/contacts/route'), finance: false },
  { name: 'sales-orders', href: '/api/export/sales', load: () => import('@/app/api/export/sales/route'), finance: false },
  { name: 'sales-stats-shipments', href: '/api/export/analytics?type=shipments', load: () => import('@/app/api/export/analytics/route'), finance: false },
  { name: 'sales-stats-details', href: '/api/export/analytics?type=details', load: () => import('@/app/api/export/analytics/route'), finance: false },
  { name: 'sales-stats-invoices', href: '/api/export/analytics?type=invoices', load: () => import('@/app/api/export/analytics/route'), finance: true },
  { name: 'sales-stats-aging', href: '/api/export/analytics?type=aging', load: () => import('@/app/api/export/analytics/route'), finance: true },
  { name: 'sales-analytics-customers', href: '/api/export/sales-analytics?report=customers', load: () => import('@/app/api/export/sales-analytics/route'), finance: false },
  { name: 'sales-analytics-returns', href: '/api/export/sales-analytics?report=returns', load: () => import('@/app/api/export/sales-analytics/route'), finance: false },
  { name: 'sales-analytics-by-customer', href: '/api/export/sales-analytics?report=sales&groupBy=customer', load: () => import('@/app/api/export/sales-analytics/route'), finance: false },
  { name: 'cogs-by-customer', href: '/api/export/inventory-costing?report=cogs&groupBy=customer', load: () => import('@/app/api/export/inventory-costing/route'), finance: false },
  { name: 'finance-ar-aging', href: '/api/export/finance-analytics?report=ar-aging', load: () => import('@/app/api/export/finance-analytics/route'), finance: true },
  { name: 'finance-fx-gain-loss', href: '/api/export/finance-analytics?report=fx-gain-loss', load: () => import('@/app/api/export/finance-analytics/route'), finance: true },
]

const download = async (item: (typeof ALL_EXPORTS)[number]) => (await item.load()).GET(new NextRequest(`http://ims.test${item.href}`))

test('the list of personal-data exports and their names', () => {
  for (const item of ALL_EXPORTS) assert.equal(personalDataExportName(item.href), item.name, item.href)
})

for (const item of ALL_EXPORTS.filter((entry) => entry.finance)) {
  test(`FINANCE downloads ${item.name} with a recent sign-in, and it is recorded`, async () => {
    reset('FINANCE')
    const res = await download(item)
    assert.equal(res.status, 200)
    assert.equal(state.logs.length, 1)
    assert.deepEqual(state.logs[0].metadata, { export: item.name, rowCount: 2 })
    assert.equal(state.logs[0].userId, 'u1')
  })

  test(`FINANCE is asked to sign in again for ${item.name} when the sign-in is old`, async () => {
    reset('FINANCE', 3600)
    const res = await download(item)
    assert.equal(res.status, 403)
    assert.equal(((await res.json()) as { code?: string }).code, 'fresh_auth_required')
    assert.deepEqual(state.reads, [])
    assert.deepEqual(state.logs, [])
  })
}

for (const item of ALL_EXPORTS) {
  for (const role of item.finance ? ['WAREHOUSE', 'READONLY', 'SUPPLIER'] : ['FINANCE', 'WAREHOUSE', 'READONLY', 'SUPPLIER']) {
    test(`${role} is refused ${item.name}, with nothing read or recorded`, async () => {
      reset(role)
      const res = await download(item)
      assert.equal(res.status, 403)
      assert.notEqual(((await res.json()) as { code?: string }).code, 'fresh_auth_required')
      assert.deepEqual(state.reads, [])
      assert.deepEqual(state.logs, [])
    })
  }
}

test('export buttons are shown exactly where the server would allow the download, for every role and export', async () => {
  const { createElement } = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { ExportLink } = await import('@/components/export/export-link')
  const { CsvBar } = await import('@/components/ui/csv-bar')
  const { PersonalDataExportProvider } = await import('@/components/export/personal-data-export-context')
  const { personalDataExportDenied } = await import('@/lib/security/personal-data-export-guard')

  const shown: string[] = []
  for (const role of ROLES) {
    const session = { user: { id: 'u1', role, sessionAuthTime: Math.floor(Date.now() / 1000) } } as Parameters<typeof personalDataExportDenied>[0]
    for (const item of ALL_EXPORTS) {
      const allowed = personalDataExportDenied(session, `http://ims.test${item.href}`) === null
      for (const [kind, element] of [
        ['link', createElement(ExportLink, { href: item.href, children: 'CSV' })],
        ['bar', createElement(CsvBar, { exportUrl: item.href, templateUrl: '/template' })],
      ] as const) {
        const html = renderToStaticMarkup(createElement(PersonalDataExportProvider, { role, children: element }))
        assert.equal(html.includes(kind === 'link' ? '<a ' : 'Export CSV'), allowed, `${role} ${item.name} ${kind}`)
        // Without a provider nothing is offered.
        assert.equal(renderToStaticMarkup(element).includes(kind === 'link' ? '<a ' : 'Export CSV'), false, `no provider ${item.name} ${kind}`)
      }
      if (allowed) shown.push(`${role}:${item.name}`)
    }
  }
  assert.deepEqual(shown.filter((entry) => entry.startsWith('FINANCE:')), ALL_EXPORTS.filter((item) => item.finance).map((item) => `FINANCE:${item.name}`))
  assert.equal(shown.length, 2 * ALL_EXPORTS.length + 4)
})
