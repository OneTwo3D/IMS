import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { parseDashboardSelection, dashboardSelectionQuery } from '@/lib/domain/dashboard/selection-url'
import { buildPurchaseOrderListWhere, buildSalesOrderListWhere, normaliseStatuses, SO_STATUSES } from '@/lib/domain/lists/order-list-query'
import { INCOMING_PO_STATUSES } from '@/lib/domain/inventory/po-status-sets'
import { NEEDS_ATTENTION_CATEGORIES } from '@/lib/domain/needs-attention/categories'
import { loadWorkRows, type WorkCountDb } from '@/lib/domain/needs-attention/work-counts'
import { OPEN_SALES_STATUSES, salesListHref, WORK_ITEMS, workItemsForRole } from '@/lib/domain/needs-attention/work-items'
import { ROLES } from '@/lib/permissions'

/** The dashboard's "Needs attention" card, the tiles' filters and the period in the address. */

const calls: { model: string; method: string; args: { where?: unknown } | undefined }[] = []
const model = (name: string) => new Proxy({}, {
  get: (_target, method: string) => async (args?: { where?: unknown }) => {
    calls.push({ model: name, method, args })
    if (method === 'count') return 0
    return method.startsWith('findUnique') || method.startsWith('findFirst') ? null : []
  },
})
mock.module('@/lib/db', { namedExports: { db: new Proxy({}, { get: (_target, name: string) => (name.startsWith('$') ? async () => [] : model(name)) }) } })
const session = async () => ({ user: { id: 'u1', role: 'ADMIN' } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: session, requireInternalUser: session, requireAuth: session } })

test('each role is shown only the queues whose page it can open', () => {
  const keys = (role: string) => workItemsForRole(role).map((item) => item.key)
  const all = ['ordersToAllocate', 'ordersToShip', 'stockCountsInProgress']
  assert.deepEqual(Object.fromEntries(ROLES.map((role) => [role, keys(role)])), {
    ADMIN: all,
    MANAGER: all,
    WAREHOUSE: all,
    FINANCE: ['ordersToAllocate', 'ordersToShip'],
    READONLY: ['ordersToAllocate', 'ordersToShip'],
    SUPPLIER: [],
  })
})

test('a queue the role cannot open is not even counted, and an empty queue is left out', async () => {
  const counted: string[] = []
  const db: WorkCountDb = {
    salesOrder: { count: async () => { counted.push('salesOrder'); return 0 } },
    stockCount: { count: async () => { counted.push('stockCount'); return 2 } },
  }
  assert.deepEqual(await loadWorkRows(db, 'FINANCE'), [])
  assert.deepEqual(counted, ['salesOrder', 'salesOrder'])
  counted.length = 0
  assert.deepEqual((await loadWorkRows(db, 'WAREHOUSE')).map((row) => [row.key, row.count]), [['stockCountsInProgress', 2]])
})

test('the sales links carry exactly the statuses that are counted', async () => {
  const counted: unknown[] = []
  await loadWorkRows({
    salesOrder: { count: async ({ where }) => { counted.push(where); return 1 } },
    stockCount: { count: async () => 0 },
  }, 'FINANCE')
  const listed = WORK_ITEMS.filter((item) => item.permission === 'sales').map((item) => {
    const status = new URL(item.href, 'http://x').searchParams.get('status')
    return buildSalesOrderListWhere({ statuses: normaliseStatuses(status, SO_STATUSES) })
  })
  assert.deepEqual(counted, listed)
})

test('the Open Orders and Open POs tiles are read with the filter their link opens', async () => {
  const { getDashboardData } = await import('@/app/actions/dashboard')
  calls.length = 0
  await getDashboardData('this_month', 'previous_period')
  const wheres = (name: string) => calls.filter((c) => c.model === name && c.method === 'findMany').map((c) => JSON.stringify(c.args?.where))
  const status = new URL(salesListHref(OPEN_SALES_STATUSES), 'http://x').searchParams.get('status')
  assert.ok(wheres('salesOrder').includes(JSON.stringify(buildSalesOrderListWhere({ statuses: normaliseStatuses(status, SO_STATUSES) }))))
  assert.ok(wheres('purchaseOrder').includes(JSON.stringify(buildPurchaseOrderListWhere({ statuses: [...INCOMING_PO_STATUSES] }))))
})

test('the period and comparison round-trip through the address, and nonsense falls back to the default', () => {
  assert.deepEqual(parseDashboardSelection({}), { period: 'this_month', compare: 'previous_period' })
  assert.equal(dashboardSelectionQuery(parseDashboardSelection({})), '')
  const chosen = { period: 'custom', compare: 'previous_year', from: '2026-01-01', to: '2026-01-31' } as const
  assert.deepEqual(parseDashboardSelection(Object.fromEntries(new URLSearchParams(dashboardSelectionQuery(chosen)))), chosen)
  assert.deepEqual(parseDashboardSelection({ period: 'forever', compare: ['x'] }), { period: 'this_month', compare: 'previous_period' })
  assert.deepEqual(parseDashboardSelection({ period: 'custom', from: '2026-02-01', to: '2026-01-01' }), { period: 'this_month', compare: 'previous_period' })
})

test('the card says nothing needs attention only when both reads succeeded and found nothing', async () => {
  const { NeedsAttentionCard } = await import('@/components/dashboard/needs-attention-card')
  const html = (props: Parameters<typeof NeedsAttentionCard>[0]) => renderToStaticMarkup(createElement(NeedsAttentionCard, props))
  const empty = { rows: [], total: 0 }
  assert.match(html({ view: empty, work: [] }), /Nothing needs attention/)
  for (const props of [{ view: null, work: [] }, { view: empty, work: null }]) {
    assert.doesNotMatch(html(props), /Nothing needs attention/)
    assert.match(html(props), /could not be loaded/)
  }
})

test('the card lists urgent problems first, then the work queues, each with its severity in words', async () => {
  const { NeedsAttentionCard } = await import('@/components/dashboard/needs-attention-card')
  const row = (key: string) => ({ ...NEEDS_ATTENTION_CATEGORIES.find((c) => c.key === key)!, count: 3 })
  const html = renderToStaticMarkup(createElement(NeedsAttentionCard, {
    view: { rows: [row('operatorTasks'), row('failedAccounting')], total: 6 },
    work: [{ ...WORK_ITEMS[0], count: 4 }],
  }))
  assert.ok(html.indexOf('Urgent') < html.indexOf('Check') && html.indexOf('Check') < html.indexOf('To do'))
  assert.match(html, /6(<!-- -->)? in total/)
  assert.ok(html.includes(`href="${WORK_ITEMS[0].href}"`))
  assert.doesNotMatch(html, /Nothing needs attention/)
})

test('a chart with no figures in any series is treated as empty', async () => {
  const { hasSeries } = await import('@/app/(dashboard)/dashboard/dashboard-client')
  assert.equal(hasSeries([{ netSales: 0, compNetSales: 0 }], ['netSales', 'compNetSales']), false)
  assert.equal(hasSeries([], ['netSales']), false)
  assert.equal(hasSeries([{ netSales: 0, compNetSales: 5 }], ['netSales', 'compNetSales']), true)
  assert.equal(hasSeries([{ value: -2 }], ['value']), true)
})
