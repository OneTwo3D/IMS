import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * scripts/list-component-suggestions.ts against a real database: which products it suggests, that it writes nothing, and that
 * it also runs where the own-status column does not exist yet. Scoped to this run's products.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/component-suggestions.test.ts would have been skipped')
}

class Rollback extends Error {}

test('suggests parts used in a kit or assembly, Draft or under a parent that is not Active, and never sold', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { findComponentSuggestions } = await import('@/scripts/lib/component-suggestions')
  const RUN = `CS-${process.pid}-${randomUUID().slice(0, 8)}`

  const make = (name: string, data: Record<string, unknown> = {}) =>
    db.product.create({ data: { sku: `${RUN}-${name}`, name, type: 'SIMPLE', lifecycleStatus: 'DRAFT', ...data } })
  const kit = await make('KIT', { type: 'KIT', lifecycleStatus: 'ACTIVE' })
  const parent = await make('PARENT', { type: 'VARIABLE', lifecycleStatus: 'DRAFT' })
  const parts = {
    draft: await make('DRAFT'),
    underDraft: await make('UNDER', { type: 'VARIANT', parentId: parent.id }),
    active: await make('ACTIVE', { lifecycleStatus: 'ACTIVE' }),
    sold: await make('SOLD'),
    soldOnCancelled: await make('CANCELLED'),
    archived: await make('ARCHIVED', { lifecycleStatus: 'ARCHIVED' }),
    already: await make('ALREADY', { lifecycleStatus: 'COMPONENT' }),
    unused: await make('UNUSED'),
  }
  for (const [key, part] of Object.entries(parts)) {
    if (key !== 'unused') await db.productComponent.create({ data: { productId: kit.id, componentId: part.id, qty: 1 } })
  }
  const order = (status: 'PROCESSING' | 'CANCELLED', productId: string) => db.salesOrder.create({
    data: {
      orderNumber: `${RUN}-${status}`, status, currency: 'GBP', fxRateToBase: 1, subtotalForeign: 1, subtotalBase: 1, totalForeign: 1, totalBase: 1,
      lines: { create: [{ productId, description: 'x', qty: 1, unitPriceForeign: 1, unitPriceBase: 1, totalForeign: 1, totalBase: 1, taxForeign: 0, taxBase: 0 }] },
    },
  })
  const orders = [await order('PROCESSING', parts.sold.id), await order('CANCELLED', parts.soldOnCancelled.id)]

  t.after(async () => {
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: orders.map((o) => o.id) } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orders.map((o) => o.id) } } })
    await db.productComponent.deleteMany({ where: { productId: kit.id } })
    await db.product.deleteMany({ where: { parentId: parent.id } })
    await db.product.deleteMany({ where: { sku: { startsWith: RUN } } })
  })

  const mine = async (client: Parameters<typeof findComponentSuggestions>[0]) =>
    (await findComponentSuggestions(client)).filter((row) => row.sku.startsWith(RUN))

  const found = await mine(db)
  assert.deepEqual(found.map((row) => row.sku.slice(RUN.length + 1)), ['CANCELLED', 'DRAFT', 'UNDER'])
  assert.equal(found[1]!.status, 'Draft')
  assert.equal(found[1]!.why, 'used in 1 kit; it is Draft; no sales of its own')
  assert.match(found[2]!.why, /parent .*-PARENT is Draft/)

  // Without the own-status column (an older version's database), inside a transaction that is rolled back.
  await assert.rejects(db.$transaction(async (tx) => {
    await tx.$executeRaw`ALTER TABLE "products" DROP COLUMN "ownLifecycleStatus"`
    assert.deepEqual((await mine(tx)).map((row) => row.sku), found.map((row) => row.sku))
    throw new Rollback()
  }), Rollback)

  // It runs inside a read-only transaction, as the script runs it.
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`
    assert.equal((await mine(tx)).length, 3)
  })
})
