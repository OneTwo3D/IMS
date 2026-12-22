import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * The five inventory_snapshots CHECK constraints against a real database: each rejection maps to its operator message, and the
 * snapshot writer raises that message. Gated on RUN_DB_RETENTION_TESTS (npm run test:db). No network.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/inventory-snapshot-constraints.test.ts would have been skipped. Fix the invocation (npm run test:db).')
}

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('../../lib/db')
  const { getInventoryConstraintMessage } = await import('../../lib/domain/inventory/prisma-errors')
  const tag = randomUUID().slice(0, 8)
  const product = await db.product.create({ data: { sku: `SNAPCHK-${tag}`, name: 'Snapshot check' } })
  const warehouse = await db.warehouse.create({ data: { code: `SC-${tag}`, name: `Snapshot check ${tag}` } })
  const cleanup = async () => {
    await db.inventorySnapshot.deleteMany({ where: { productId: product.id } })
    await db.costLayer.deleteMany({ where: { productId: product.id } })
    await db.stockLevel.deleteMany({ where: { productId: product.id } })
    await db.product.delete({ where: { id: product.id } })
    await db.warehouse.delete({ where: { id: warehouse.id } })
  }
  return { db, getInventoryConstraintMessage, productId: product.id, warehouseId: warehouse.id, cleanup }
}

test('[db] every inventory_snapshots CHECK rejection maps to its operator message', { skip }, async () => {
  const ctx = await load()
  const good = { snapshotDate: new Date('2021-03-01T00:00:00Z'), productId: ctx.productId, warehouseId: ctx.warehouseId, qty: 1, valueBase: 1, unitCostBase: 1 }
  // Each row breaks one rule, except the negative quantity, which also breaks the pairing: Postgres names the first by name.
  const cases: Array<[Partial<Record<keyof typeof good, unknown>>, RegExp]> = [
    [{ qty: -1 }, /negative stock quantity/],
    [{ valueBase: -1 }, /negative stock value/],
    [{ unitCostBase: -1 }, /negative unit cost/],
    [{ unitCostBase: null }, /needs a unit cost when its quantity is above zero/],
    [{ snapshotDate: new Date('2019-12-31T00:00:00Z') }, /from 1 January 2020/],
  ]
  try {
    for (const [change, expected] of cases) {
      await assert.rejects(
        ctx.db.inventorySnapshot.create({ data: { ...good, ...change } as never }),
        (error: unknown) => expected.test(ctx.getInventoryConstraintMessage(error) ?? String(error)),
        String(expected),
      )
    }
  } finally {
    await ctx.cleanup()
  }
})

test('[db] the daily snapshot raises the operator message, not the database error', { skip }, async () => {
  const ctx = await load()
  const { writeDailyInventorySnapshot } = await import('../../lib/domain/inventory/inventory-snapshot')
  try {
    await ctx.db.stockLevel.create({ data: { productId: ctx.productId, warehouseId: ctx.warehouseId, quantity: 1 } })
    await ctx.db.costLayer.create({ data: { productId: ctx.productId, warehouseId: ctx.warehouseId, receivedQty: 1, remainingQty: 1, unitCostBase: -5 } as never })
    await assert.rejects(
      writeDailyInventorySnapshot({ client: ctx.db, snapshotDate: '2021-03-02' } as never),
      (error: unknown) => error instanceof Error && error.message.startsWith('Inventory snapshot rejected: ') && error.cause !== undefined,
    )
  } finally {
    await ctx.cleanup()
  }
})
