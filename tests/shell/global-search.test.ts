import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

const seen: { customerWhere?: { OR: Record<string, { contains: string }>[] } } = {}
const none = { findMany: async () => [] }
const dbDouble = {
  salesOrder: none,
  product: none,
  purchaseOrder: none,
  customer: {
    findMany: async (args: { where: { OR: Record<string, { contains: string }>[] } }) => {
      seen.customerWhere = args.where
      return [{ id: 'c1', firstName: 'Ann', lastName: 'Lee', company: null, email: 'a@x.test' }]
    },
  },
}
mock.module('@/lib/db', { namedExports: { db: dbDouble, prisma: dbDouble } })

test('escapeLikePattern escapes %, _ and the backslash', async () => {
  const { escapeLikePattern } = await import('../../lib/shell/global-search.ts')
  assert.equal(escapeLikePattern('50%_off\\'), '50\\%\\_off\\\\')
  assert.equal(escapeLikePattern('plain'), 'plain')
})

test('customers search matches wildcards literally and "see all" keeps the query', async () => {
  const { globalSearch } = await import('../../lib/shell/global-search.ts')
  const groups = await globalSearch('ADMIN', '50%_x')
  for (const clause of seen.customerWhere!.OR) assert.equal(Object.values(clause)[0].contains, '50\\%\\_x')
  const customers = groups.find((g) => g.key === 'customers')!
  assert.equal(customers.moreHref, '/sales/contacts?search=50%25_x')
})

test('a query shorter than three characters searches nothing', async () => {
  const { globalSearch } = await import('../../lib/shell/global-search.ts')
  seen.customerWhere = undefined
  assert.deepEqual(await globalSearch('ADMIN', 'ab'), [])
  assert.equal(seen.customerWhere, undefined)
})
