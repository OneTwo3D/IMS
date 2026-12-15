import assert from 'node:assert/strict'
import test from 'node:test'

import {
  PO_STATUSES, SO_INVOICING_FILTERS, SO_STATUSES, buildListPage, buildPurchaseOrderListWhere, buildSalesOrderListWhere,
  buildPurchaseOrderListOrderBy, normalisePoSort, normaliseListQuery, normalisePage, normaliseStatuses, poListHidesArchived, soListHides,
} from '@/lib/domain/lists/order-list-query'
import { EMPTY_ORDER_LIST_URL_STATE, orderListHref, orderListRangeLabel } from '@/lib/domain/lists/order-list-url'

const json = (v: unknown) => JSON.stringify(v)

test('sales default view hides completed/delivered and archived orders, and says it hides them', () => {
  assert.deepEqual(soListHides({}), { completed: true, archived: true })
  const where = json(buildSalesOrderListWhere({}))
  assert.ok(where.includes('"notIn":["COMPLETED","DELIVERED"]'))
  assert.ok(where.includes('"archived":{"not":true}'))
})

test('a sales search always includes completed, delivered and archived orders', () => {
  const filter = { q: 'T584' }
  assert.deepEqual(soListHides(filter), { completed: false, archived: false })
  const where = json(buildSalesOrderListWhere(filter))
  assert.ok(!where.includes('notIn'), 'no status exclusion while searching')
  assert.ok(!where.includes('"archived"'), 'no archived exclusion while searching')
})

test('a sales search covers number, external number, customer, email, tracking, SKU and shipment tracking', () => {
  const where = json(buildSalesOrderListWhere({ q: 'abc' }))
  for (const field of ['orderNumber', 'externalOrderNumber', 'customerName', 'customerEmail', 'trackingNumber', 'shoppingLinks', 'externalOrderId', '"sku"', 'shipments']) {
    assert.ok(where.includes(field), `search covers ${field}`)
  }
  assert.ok(where.includes('"mode":"insensitive"'))
})

test('showing completed, or picking a completed status, lifts the completed exclusion; archived stays hidden', () => {
  assert.deepEqual(soListHides({ showCompleted: true }), { completed: false, archived: true })
  assert.deepEqual(soListHides({ statuses: ['COMPLETED'] }), { completed: false, archived: true })
  const where = json(buildSalesOrderListWhere({ statuses: ['COMPLETED'] }))
  assert.ok(where.includes('"status":{"in":["COMPLETED"]}'))
  assert.ok(!where.includes('notIn'))
  assert.ok(where.includes('"archived":{"not":true}'))
})

test('including archived shows archived orders without a search', () => {
  assert.equal(soListHides({ includeArchived: true }).archived, false)
  assert.ok(!json(buildSalesOrderListWhere({ includeArchived: true })).includes('"archived"'))
})

test('purchase order search covers reference, supplier, supplier ref, tracking and SKU, and includes archived', () => {
  assert.equal(poListHidesArchived({}), true)
  assert.equal(poListHidesArchived({ q: 'PO-1' }), false)
  const where = json(buildPurchaseOrderListWhere({ q: 'PO-1' }))
  for (const field of ['reference', 'supplierRef', 'trackingNumber', '"supplier":{"name"', '"sku"']) assert.ok(where.includes(field), field)
  assert.ok(!where.includes('"archived"'))
  assert.ok(json(buildPurchaseOrderListWhere({})).includes('"archived":{"not":true}'))
})

test('purchase order invoiced and returned filters run in the database', () => {
  const where = json(buildPurchaseOrderListWhere({ invoiced: true, returned: true }))
  assert.ok(where.includes('"invoices":{"some":{}}'))
  assert.ok(where.includes('"qtyReturned":{"gt":0}'))
})

test('input normalisation: trims and caps the query, clamps the page, drops unknown statuses', () => {
  assert.equal(normaliseListQuery('  hi  '), 'hi')
  assert.equal(normaliseListQuery('x'.repeat(500)).length, 100)
  assert.equal(normaliseListQuery(undefined), '')
  assert.equal(normalisePage('0'), 1)
  assert.equal(normalisePage('abc'), 1)
  assert.equal(normalisePage('3'), 3)
  assert.deepEqual(normaliseStatuses('PROCESSING, NOPE ,SHIPPED,PROCESSING', SO_STATUSES), ['PROCESSING', 'SHIPPED'])
  assert.deepEqual(normaliseStatuses(['RETURNED', 'x'], PO_STATUSES), ['RETURNED'])
  assert.deepEqual(buildListPage(1, 50, 0), { page: 1, pageSize: 50, total: 0, pageCount: 1 })
  assert.equal(buildListPage(1, 50, 201).pageCount, 5)
})

test('URL state round-trips and the range label states the total, never a silent cap', () => {
  assert.equal(orderListHref('/sales', EMPTY_ORDER_LIST_URL_STATE), '/sales')
  assert.equal(
    orderListHref('/sales', { ...EMPTY_ORDER_LIST_URL_STATE, q: 'a b', statuses: ['SHIPPED', 'COMPLETED'], page: 3, showCompleted: true, includeArchived: true }),
    '/sales?q=a+b&status=SHIPPED%2CCOMPLETED&completed=1&archived=1&page=3',
  )
  assert.equal(orderListRangeLabel(2, 50, 120, 'sales orders'), 'Showing 51–100 of 120 sales orders')
  assert.equal(orderListRangeLabel(1, 50, 0, 'sales orders'), 'No sales orders')
})

test('a 1-2 character search is not a substring scan: exact number match only, and flagged as too short', async () => {
  const { isShortListQuery } = await import('@/lib/domain/lists/order-list-query')
  assert.equal(isShortListQuery('a'), true)
  assert.equal(isShortListQuery('ab'), true)
  assert.equal(isShortListQuery('abc'), false)
  assert.equal(isShortListQuery(''), false)
  const so = json(buildSalesOrderListWhere({ q: 'a' }))
  assert.ok(!so.includes('contains'), 'no substring scan')
  assert.ok(so.includes('"equals":"a"'))
  assert.ok(!so.includes('customerEmail'))
  assert.ok(!json(buildSalesOrderListWhere({ q: 'a' })).includes('notIn'), 'still searches completed orders')
  const po = json(buildPurchaseOrderListWhere({ q: 'ab' }))
  assert.ok(!po.includes('contains') && po.includes('"equals":"ab"'))
  assert.ok(json(buildSalesOrderListWhere({ q: 'abc' })).includes('contains'))
})

test('debounced search keeps a filter changed during the debounce, and resyncs only on outside navigation', async () => {
  const { withSearchQuery, shouldResyncSearchInput } = await import('@/lib/domain/lists/order-list-url')
  // The status was ticked after the timer started: the live query string already has it.
  assert.equal(withSearchQuery('/sales', '?status=SHIPPED&completed=1&page=4', 'smith'), '/sales?status=SHIPPED&completed=1&q=smith')
  assert.equal(withSearchQuery('/sales', '?q=old&archived=1', ''), '/sales?archived=1')
  assert.equal(withSearchQuery('/sales', '', 'x y'), '/sales?q=x+y')
  assert.equal(shouldResyncSearchInput('back-q', 'typed'), true, 'Back changed q')
  assert.equal(shouldResyncSearchInput('typed', 'typed'), false, 'our own push does not clobber the box')
})

test('purchase-order includeArchived shows archived orders with no search; the exact short match is case-insensitive', () => {
  assert.equal(poListHidesArchived({ includeArchived: true }), false)
  assert.ok(!json(buildPurchaseOrderListWhere({ includeArchived: true })).includes('"archived"'))
  assert.ok(json(buildSalesOrderListWhere({ q: 'a' })).includes('"equals":"a","mode":"insensitive"'))
  assert.ok(json(buildPurchaseOrderListWhere({ q: 'a' })).includes('"equals":"a","mode":"insensitive"'))
})

test('the sales Invoicing filter selects on the invoicingState column, never on the status, so a cancelled order stays findable by it', () => {
  const where = buildSalesOrderListWhere({ invoicing: ['NOT_INVOICED', 'PARTIALLY_INVOICED'] })
  const text = json(where)
  assert.ok(text.includes('"invoicingState":{"in":["NOT_INVOICED","PARTIALLY_INVOICED"]}'), text)
  assert.ok(!text.includes('CANCELLED'), 'the filter does not exclude cancelled orders')
  assert.deepEqual(json(buildSalesOrderListWhere({ invoicing: [] })), json(buildSalesOrderListWhere({})))
  assert.deepEqual(json(buildSalesOrderListWhere({ invoicing: ['FULLY_INVOICED'], statuses: ['CANCELLED'] }).AND), json([
    { archived: { not: true } }, { status: { in: ['CANCELLED'] } }, { invoicingState: { in: ['FULLY_INVOICED'] } },
  ]), 'it combines with a status pick')
})

test('an explicit invoicing pick includes completed orders (a shipped, delivered order that was never invoiced is the point), archived stays hidden', () => {
  assert.deepEqual(soListHides({ invoicing: ['NOT_INVOICED'] }), { completed: false, archived: true })
  assert.ok(!json(buildSalesOrderListWhere({ invoicing: ['NOT_INVOICED'] })).includes('notIn'))
})

test('the invoicing picks round-trip through the address, and unknown values are dropped by the normaliser', () => {
  assert.equal(orderListHref('/sales', { ...EMPTY_ORDER_LIST_URL_STATE, invoicing: ['NOT_INVOICED', 'FULLY_INVOICED'] }), '/sales?invoicing=NOT_INVOICED%2CFULLY_INVOICED')
  assert.equal(orderListHref('/sales', EMPTY_ORDER_LIST_URL_STATE), '/sales')
  assert.deepEqual(normaliseStatuses('NOT_INVOICED,bogus,FULLY_INVOICED', SO_INVOICING_FILTERS), ['NOT_INVOICED', 'FULLY_INVOICED'])
})

test('PO sort: unknown field or direction falls back to newest first', () => {
  assert.deepEqual(normalisePoSort(undefined, undefined), { sort: 'created', dir: 'desc' })
  assert.deepEqual(normalisePoSort('"; drop', 'sideways'), { sort: 'created', dir: 'desc' })
  assert.deepEqual(normalisePoSort('supplier', undefined), { sort: 'supplier', dir: 'asc' })
  assert.deepEqual(normalisePoSort('total', 'desc'), { sort: 'total', dir: 'desc' })
})

test('PO sort: each main column orders in the database with a stable id tiebreak', () => {
  assert.deepEqual(buildPurchaseOrderListOrderBy(), [{ createdAt: 'desc' }, { id: 'desc' }])
  assert.deepEqual(buildPurchaseOrderListOrderBy('created', 'asc'), [{ createdAt: 'asc' }, { id: 'asc' }])
  assert.deepEqual(buildPurchaseOrderListOrderBy('reference', 'asc')[0], { reference: 'asc' })
  assert.deepEqual(buildPurchaseOrderListOrderBy('supplier', 'desc')[0], { supplier: { name: 'desc' } })
  assert.deepEqual(buildPurchaseOrderListOrderBy('status', 'asc')[0], { status: 'asc' })
  assert.deepEqual(buildPurchaseOrderListOrderBy('total', 'desc')[0], { totalBase: 'desc' })
  for (const f of ['reference', 'supplier', 'status', 'total'] as const) {
    assert.deepEqual(buildPurchaseOrderListOrderBy(f, 'asc').slice(1), [{ createdAt: 'desc' }, { id: 'desc' }])
  }
})

test('PO list address keeps sort and page, and drops the sort when none is chosen', () => {
  const base = { ...EMPTY_ORDER_LIST_URL_STATE, q: 'V1', page: 3 }
  assert.equal(orderListHref('/purchase-orders', { ...base, sort: 'total', dir: 'desc' }), '/purchase-orders?q=V1&sort=total&dir=desc&page=3')
  assert.equal(orderListHref('/purchase-orders', EMPTY_ORDER_LIST_URL_STATE), '/purchase-orders')
})

test('list search matches % and _ literally', () => {
  const so = JSON.stringify(buildSalesOrderListWhere({ q: '50%_x' }))
  assert.ok(so.includes('50\\\\%\\\\_x'))
  assert.ok(!so.includes('"contains":"50%_x"'))
  const po = JSON.stringify(buildPurchaseOrderListWhere({ q: '50%_x' }))
  assert.ok(po.includes('50\\\\%\\\\_x'))
})

test('list search matches a backslash literally', () => {
  const so = JSON.stringify(buildSalesOrderListWhere({ q: 'a\\b' }))
  assert.ok(so.includes('a\\\\\\\\b'), 'the backslash is doubled in the LIKE pattern (then JSON-escaped)')
  const po = JSON.stringify(buildPurchaseOrderListWhere({ q: 'a\\b' }))
  assert.ok(po.includes('a\\\\\\\\b'))
})
