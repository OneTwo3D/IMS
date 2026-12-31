import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * BUNDLES (KIT) IN REORDER PLANNING AGAINST A REAL DATABASE: a bundle is never planned itself. Sales booked on a bundle are split
 * into its parts before demand is worked out, a part that is made (BOM) drives its own parts, and a bundle that cannot be split is
 * named. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/bundle-reorder.test.ts would have been skipped.')
}

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: null, role: 'ADMIN' } }),
    requireApiAuth: async () => ({ user: { id: 'u', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'u', role: 'ADMIN' } }),
  },
})
mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

test('bundles in reorder planning on a real database', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const { getReorderReport, loadReorderChartSources } = await import('@/lib/domain/inventory/replenishment-reports')
  const { createReorderPOs, generateForecasts } = await import('@/app/actions/forecasting')

  const RUN = `BR${randomUUID().slice(0, 8)}`.toUpperCase()
  const productIds: string[] = []
  const supplierIds: string[] = []

  t.after(async () => {
    await db.stockMovement.deleteMany({ where: { productId: { in: productIds } } })
    await db.bomItem.deleteMany({ where: { parentProductId: { in: productIds } } })
    await db.bom.deleteMany({ where: { productId: { in: productIds } } })
    await db.productComponent.deleteMany({ where: { OR: [{ productId: { in: productIds } }, { componentId: { in: productIds } }] } })
    await db.supplierProduct.deleteMany({ where: { productId: { in: productIds } } })
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.supplier.deleteMany({ where: { id: { in: supplierIds } } })
  })

  const supplier = await db.supplier.create({ data: { name: `${RUN} supplier` }, select: { id: true } })
  supplierIds.push(supplier.id)
  const product = async (name: string, type: 'SIMPLE' | 'KIT' | 'BOM' = 'SIMPLE', data: Record<string, unknown> = {}) => {
    const row = await db.product.create({ data: { sku: `${RUN}-${name}`, name: `${name} fixture`, type, ...data }, select: { id: true } })
    productIds.push(row.id)
    return row.id
  }
  const recipe = async (productId: string, parts: Array<[string, string]>) => {
    await db.productComponent.createMany({ data: parts.map(([componentId, qty], sortOrder) => ({ productId, componentId, qty, sortOrder })) })
  }
  const bom = async (productId: string, parts: Array<[string, string]>) => {
    const row = await db.bom.create({ data: { name: `${RUN} ${productId}`, productId }, select: { id: true } })
    await db.bomItem.createMany({ data: parts.map(([componentProductId, qty], sortOrder) => ({ bomId: row.id, parentProductId: productId, componentProductId, qty, sortOrder })) })
  }
  const sell = async (productId: string, qty: number) => {
    await db.stockMovement.create({
      data: { type: 'SALE_DISPATCH', productId, qty, referenceType: 'WcHistorical', totalValueBase: 0, unitCostBase: 0, createdAt: new Date(Date.now() - 5 * 86400000) },
    })
  }
  const fromSupplier = async (productId: string) => {
    await db.supplierProduct.create({ data: { supplierId: supplier.id, productId, lastUnitCost: 1, currency: 'GBP' } })
  }

  const motor = await product('MOTOR')
  const lane = await product('LANE', 'BOM')
  const rail = await product('RAIL')
  const kit = await product('KIT', 'KIT', { reorderPoint: 50, reorderQty: 50 })
  const station = await product('STATION', 'BOM', { reorderPoint: 5, reorderQty: 5 })
  const holder = await product('HOLDER')
  const clip = await product('CLIP')
  const inner = await product('INNER', 'KIT')
  const outer = await product('OUTER', 'KIT')
  const empty = await product('EMPTY', 'KIT')
  const loopA = await product('LOOPA', 'KIT')
  const loopB = await product('LOOPB', 'KIT')
  for (const id of [motor, rail, holder, clip]) await fromSupplier(id)
  await recipe(kit, [[motor, '1'], [lane, '2']])
  await recipe(inner, [[clip, '1.5']])
  await recipe(outer, [[inner, '2'], [holder, '1']])
  await recipe(loopA, [[loopB, '1']])
  await recipe(loopB, [[loopA, '1']])
  await bom(lane, [[rail, '3']])
  await bom(station, [[kit, '1']])

  for (let i = 0; i < 4; i += 1) await sell(kit, 1)
  await sell(motor, 2)
  await sell(outer, 2)
  await sell(empty, 1)
  await sell(loopA, 1)

  const sku = (name: string) => `${RUN}-${name}`
  const rowsById = async (filters: Parameters<typeof getReorderReport>[0]) => {
    const report = await getReorderReport(filters, { paginate: false })
    return { report, rows: new Map(report.rows.map((row) => [row.productId, row])) }
  }
  const demand = (units: number) => units / 90
  const assertDemand = (actual: string | undefined, units: number, label: string) => {
    assert.ok(actual !== undefined && Math.abs(Number(actual) - demand(units)) < 0.001, `${label}: expected ${demand(units)}, got ${actual}`)
  }

  await t.test('no bundle row, even with every product shown or the type asked for', async () => {
    for (const filters of [{ includeZero: true }, { includeZero: true, productType: 'KIT' as const }]) {
      const { report } = await rowsById(filters)
      assert.deepEqual(report.rows.filter((row) => row.productType === 'KIT'), [])
      assert.ok(report.rows.some((row) => row.productId === motor))
    }
  })

  await t.test('bundle sales are demand for the parts, beside sales booked on the parts', async () => {
    const { rows } = await rowsById({ includeZero: true })
    assertDemand(rows.get(motor)?.averageDailyDemand, 6, 'motor: 4 in bundles + 2 on its own')
    assertDemand(rows.get(lane)?.averageDailyDemand, 8, 'lane: 2 per bundle')
    assertDemand(rows.get(clip)?.averageDailyDemand, 6, 'clip: nested 2 x 2 x 1.5')
    assertDemand(rows.get(holder)?.averageDailyDemand, 2, 'holder')
    assert.deepEqual(rows.get(motor)?.neededFor, ['Direct sales', `Bundle ${sku('KIT')}`, `BOM ${sku('STATION')}`])
    assert.ok(rows.get(lane)?.neededFor.includes(`Bundle ${sku('KIT')}`))
    assert.ok(!rows.get(lane)?.neededFor.includes('Direct sales'), 'a part sold only inside bundles has no direct sales')
  })

  await t.test('a part that is made drives its own parts, and a bundle inside a recipe is split too', async () => {
    const { rows } = await rowsById({ includeZero: true })
    const built = Number(rows.get(lane)?.suggestedReorderQty)
    assert.ok(built > 0)
    assert.ok(rows.get(rail)?.neededFor.includes(`BOM ${sku('LANE')}`))
    assert.equal(Number(rows.get(rail)?.suggestedReorderQty), built * 3)
    assert.ok(rows.get(lane)?.neededFor.includes(`BOM ${sku('STATION')}`), 'the station recipe lists the bundle, so the bundle parts are needed')
  })

  await t.test('a supplier filter on a part finds demand that came through a bundle', async () => {
    const { rows } = await rowsById({ supplierId: supplier.id, includeZero: true })
    assertDemand(rows.get(motor)?.averageDailyDemand, 6, 'motor under its supplier')
    assert.equal(rows.has(lane), false)
  })

  await t.test('notices name the bundles that cannot be split, and say the recipe used is today\'s', async () => {
    const { report } = await rowsById({ supplierId: supplier.id })
    const notices = report.notices.join('\n')
    assert.match(notices, new RegExp(`${sku('EMPTY')} \\(no recipe\\)`))
    assert.match(notices, new RegExp(`${sku('LOOPA')} \\(circular recipe\\)`))
    assert.match(notices, /split into parts with the recipe the bundle has today/)
  })

  await t.test('the demand chart of a part includes its bundle sales', async () => {
    const sources = await loadReorderChartSources({}, lane, 90)
    assert.equal(sources.sales.reduce((sum, sale) => sum + Number(sale.qty), 0), 8)
    assert.ok(sources.sales.every((sale) => sale.productId === lane))
  })

  await t.test('Generate given a bundle refuses it', async () => {
    const result = await createReorderPOs([kit])
    assert.equal(result.success, true, result.error)
    assert.equal(result.poCount, 0)
    assert.deepEqual(result.skippedProducts, [{ productId: kit, reason: 'not_in_report' }])
    assert.equal(await db.purchaseOrderLine.count({ where: { productId: kit } }), 0)
  })

  await t.test('the forecast has no bundle row and counts bundle sales for the parts', async () => {
    const forecasts = new Map((await generateForecasts()).map((row) => [row.productId, row]))
    assert.equal(forecasts.has(kit), false)
    assert.ok((forecasts.get(lane)?.avgDailyDemand ?? 0) > 0)
  })

  await t.test('a bundle whose sales fall on an archived part is named, whatever the report is filtered to', async () => {
    const gone = await product('GONE', 'SIMPLE', { lifecycleStatus: 'ARCHIVED', active: false })
    const old = await product('OLD', 'KIT')
    await recipe(old, [[holder, '1'], [gone, '1']])
    const notice = async (filters: Parameters<typeof getReorderReport>[0]) => (await rowsById(filters)).report.notices.join('\n')
    const named = new RegExp(`${sku('OLD')} \\(archived: ${sku('GONE')}\\)`)
    assert.doesNotMatch(await notice({}), named, 'no sale of it yet')
    await sell(old, 1)
    assert.match(await notice({}), named)
    assert.match(await notice({ supplierId: supplier.id }), named)
    assert.equal((await rowsById({ includeZero: true })).rows.has(gone), false, 'still not planned')
  })

  await t.test('an archived bundle nested in a sold bundle is named once, and only there', async () => {
    const archived = { lifecycleStatus: 'ARCHIVED', active: false }
    const part = await product('NPART', 'SIMPLE', archived)
    const nested = await product('NESTED', 'KIT', archived)
    const middle = await product('MIDDLE', 'KIT')
    const top = await product('TOP', 'KIT')
    const unsold = await product('UNSOLD', 'KIT')
    const unsoldNested = await product('UNSOLDNESTED', 'KIT', archived)
    await recipe(nested, [[holder, '1'], [part, '1']])
    await recipe(middle, [[nested, '1']])
    // The nested bundle is reached twice.
    await recipe(top, [[middle, '1'], [nested, '2']])
    await recipe(unsoldNested, [[holder, '1']])
    await recipe(unsold, [[unsoldNested, '1']])
    await sell(top, 1)
    await sell(top, 1)
    const notices = (await rowsById({})).report.notices.join('\n')
    assert.ok(notices.includes(`${sku('TOP')} (archived: ${sku('NESTED')}, ${sku('NPART')})`), notices)
    assert.ok(!notices.includes(sku('UNSOLDNESTED')), 'not in the recipe of anything sold')
  })
})
