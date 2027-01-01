import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/** Who gets which group, and what is read from the database, with a stand-in for it. Real queries: tests/db/global-search.test.ts. */
type Args = { where: unknown; select: Record<string, unknown>; take: number }
const calls: Array<{ model: string; args: Args }> = []
const ROWS: Record<string, unknown> = {
  salesOrder: { id: 'o1', orderNumber: 'SO-1', externalOrderNumber: null, customerName: 'Ann Lee ann@buyer.test' },
  product: { id: 'p1', sku: 'SKU-1', name: 'Reel', barcode: null, lifecycleStatus: 'ACTIVE' },
  purchaseOrder: { id: 'po1', reference: 'PO-1', supplier: { name: 'Parts <orders@parts.test>' } },
  customer: { id: 'c1', firstName: '', lastName: '', company: null, email: 'a@x.test', addressLine1: '1 High Street' },
  supplier: { id: 's1', name: 'Parts', active: false, email: 'orders@parts.test' },
}
const model = (name: string) => ({
  findMany: async (args: Args) => {
    calls.push({ model: name, args })
    return [ROWS[name]]
  },
})
const dbDouble = { salesOrder: model('salesOrder'), product: model('product'), purchaseOrder: model('purchaseOrder'), customer: model('customer'), supplier: model('supplier') }
mock.module('@/lib/db', { namedExports: { db: dbDouble, prisma: dbDouble } })

const load = () => import('../../lib/shell/global-search.ts')

const GROUP_PERMISSION = { orders: 'sales', products: 'inventory', customers: 'sales', purchaseOrders: 'purchasing', suppliers: 'purchasing' } as const

test('each group is there exactly when the role holds the permission of the page it leads to', async () => {
  const { globalSearch } = await load()
  const { ROLES, hasPermission } = await import('../../lib/permissions.ts')
  for (const role of [...ROLES, 'NOBODY']) {
    const keys = (await globalSearch(role, 'abc')).map((g) => g.key).sort()
    const expected = Object.entries(GROUP_PERMISSION)
      .filter(([, permission]) => hasPermission(role, 'internal') && hasPermission(role, permission))
      .map(([key]) => key)
      .sort()
    assert.deepEqual(keys, expected, role)
  }
})

test('a supplier account, and a role without permissions, reads nothing from the database', async () => {
  const { globalSearch } = await load()
  calls.length = 0
  assert.deepEqual(await globalSearch('SUPPLIER', 'abc'), [])
  assert.deepEqual(await globalSearch('NOBODY', 'abc'), [])
  assert.equal(calls.length, 0)
})

test('a query shorter than three characters searches nothing, and a long one is cut', async () => {
  const { globalSearch, normaliseQuery } = await load()
  calls.length = 0
  assert.deepEqual(await globalSearch('ADMIN', '  ab  '), [])
  assert.equal(calls.length, 0)
  assert.equal(normaliseQuery('x'.repeat(500)).length, 80)
})

test('results are capped, e-mail addresses are neither selected nor shown, and an address never', async () => {
  const { globalSearch } = await load()
  calls.length = 0
  const groups = await globalSearch('ADMIN', 'abc')
  assert.ok(calls.every((c) => c.args.take <= 5))
  assert.ok(calls.every((c) => !Object.keys(c.args.select).some((field) => /email|address|postcode|city|phone/i.test(field))))
  assert.doesNotMatch(JSON.stringify(groups), /@|High Street/)
  const by = Object.fromEntries(groups.map((g) => [g.key, g.hits[0]]))
  assert.equal(by.orders.detail, 'Ann Lee')
  assert.equal(by.customers.label, 'Customer')
  assert.equal(by.purchaseOrders.detail, 'Parts')
  assert.equal(by.suppliers.detail, 'Inactive')
})

test('"see all" leads to the list\'s own search address, with the query encoded', async () => {
  const { globalSearch } = await load()
  const links = Object.fromEntries((await globalSearch('ADMIN', '50% a&b')).map((g) => [g.key, g.moreHref]))
  assert.deepEqual(links, {
    orders: '/sales?q=50%25%20a%26b',
    products: '/inventory?search=50%25%20a%26b&type=ALL',
    purchaseOrders: '/purchase-orders?q=50%25%20a%26b',
    customers: '/sales/contacts?search=50%25%20a%26b',
    suppliers: '/purchase-orders/suppliers?search=50%25%20a%26b',
  })
})
