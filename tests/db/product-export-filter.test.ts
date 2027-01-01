import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * "Export CSV" exports the product list as filtered, the same set "Edit by CSV" takes for "all products matching the current filter".
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db). The database is shared: every assertion is about this run's own SKUs.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/product-export-filter.test.ts would have been skipped.')
}

mock.module('@/lib/auth/server', { namedExports: { requireApiAuth: async () => ({ user: { id: 'u', role: 'ADMIN' } }) } })

test('the product CSV export follows the list filters', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const { GET } = await import('@/app/api/export/products/route')
  const { loadSelectedProducts } = await import('@/lib/products/csv-roundtrip/selection')
  const { parseCsv } = await import('@/lib/csv')

  const RUN = `XF${randomUUID().slice(0, 8)}`.toUpperCase()
  const category = await db.productCategory.create({ data: { name: RUN, nameNormalized: RUN.toLowerCase() }, select: { id: true } })
  t.after(async () => {
    await db.product.deleteMany({ where: { sku: { startsWith: RUN }, parentId: { not: null } } })
    await db.product.deleteMany({ where: { sku: { startsWith: RUN } } })
    await db.productCategory.delete({ where: { id: category.id } })
  })
  const product = async (suffix: string, data: Record<string, unknown> = {}) =>
    (await db.product.create({ data: { sku: `${RUN}-${suffix}`, name: suffix, ...data }, select: { id: true } })).id

  const parent = await product('PARENT', { type: 'VARIABLE', categoryId: category.id })
  await product('PARENT-S', { type: 'VARIANT', parentId: parent })
  await product('IN', { categoryId: category.id })
  await product('OUT')
  // The shop statuses and the gift card answer, to show that the two filters are joined.
  for (const [suffix, data] of [['UL-OPEN', { catalogueVisible: false }], ['UL-SAID', { catalogueVisible: false, giftCard: false }]] as const) await product(suffix, data)

  const exported = async (query: string) => {
    const res = await GET(new Request(`http://localhost/api/export/products${query}`))
    assert.equal(res.status, 200)
    const rows = parseCsv(await res.text())
    return rows.map((r) => r.sku!).filter((sku) => sku.startsWith(RUN)).sort()
  }
  const skus = (...suffixes: string[]) => suffixes.map((s) => `${RUN}-${s}`).sort()

  // The view parameters (sort, page) filter nothing.
  assert.deepEqual(await exported(`?categoryId=${category.id}&sort=sku&page=2`), skus('IN', 'PARENT', 'PARENT-S'))
  assert.deepEqual(await exported(`?search=${RUN}-OUT`), skus('OUT'))
  assert.deepEqual(await exported(`?search=${RUN}&shopVisibility=unlisted`), skus('UL-OPEN', 'UL-SAID'))
  assert.deepEqual(await exported(`?search=${RUN}&shopVisibility=unlisted&giftCard=unanswered`), skus('UL-OPEN'))
  const joined = await loadSelectedProducts(db, { mode: 'filter', filter: { search: RUN, shopVisibility: 'unlisted', giftCard: 'unanswered' } })
  assert.deepEqual(joined.map((p) => p.sku), skus('UL-OPEN'))
  assert.deepEqual(await exported(`?type=SIMPLE&search=${RUN}`), skus('IN', 'OUT', 'UL-OPEN', 'UL-SAID'))
  const edit = await loadSelectedProducts(db, { mode: 'filter', filter: { categoryId: category.id } })
  assert.deepEqual(edit.map((p) => p.sku).sort(), await exported(`?categoryId=${category.id}`))
  assert.deepEqual(await exported(''), skus('IN', 'OUT', 'PARENT', 'PARENT-S', 'UL-OPEN', 'UL-SAID'))

  const bad = await GET(new Request('http://localhost/api/export/products?type=NOPE'))
  assert.equal(bad.status, 400)
})
