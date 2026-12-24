import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import { Prisma } from '../../app/generated/prisma/client'
import { getSalesOrderBackorderReport } from '../../lib/domain/inventory/backorder-report'
import { getBackorderDemandReport } from '../../lib/domain/inventory/replenishment-reports'

/**
 * Both backorder reports against a real database: refunded units are not demand, by the one netting rule
 * (refunds of units that shipped and came back cancel nothing), agreeing with the shipment service.
 * Every test runs inside a transaction that is ROLLED BACK, ALWAYS. Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/refunded-units-demand-reports.test.ts would have been skipped. Fix the invocation (npm run test:db).')
}

class RollbackProbe extends Error {}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = any

async function withRollback(fn: (tx: Tx) => Promise<void>): Promise<void> {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  try {
    await db.$transaction(async (tx: unknown) => {
      await fn(tx as Tx)
      throw new RollbackProbe()
    }, { timeout: 60_000, maxWait: 30_000 })
  } catch (error) {
    if (!(error instanceof RollbackProbe)) throw error
  }
}

const D = (value: string | number) => new Prisma.Decimal(value)

async function product(tx: Tx, type: 'SIMPLE' | 'KIT' = 'SIMPLE') {
  const sku = `RD-${randomUUID().slice(0, 12)}`
  return (await tx.product.create({ data: { sku, name: sku, type }, select: { id: true } })).id as string
}

async function warehouse(tx: Tx) {
  const suffix = randomUUID().slice(0, 8)
  return (await tx.warehouse.create({ data: { code: `R${suffix}`, name: `r ${suffix}` }, select: { id: true } })).id as string
}

async function order(tx: Tx, productId: string, qty: number) {
  const suffix = randomUUID().slice(0, 12)
  const money = { unitPriceForeign: D(10), unitPriceBase: D(10), taxForeign: D(0), taxBase: D(0), totalForeign: D(10), totalBase: D(10) }
  const created = await tx.salesOrder.create({
    data: {
      orderNumber: `RD-${suffix}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: D(1),
      subtotalForeign: D(100), totalForeign: D(100), subtotalBase: D(100), taxBase: D(0), totalBase: D(100),
      lines: { create: [{ productId, description: 'l', qty: D(qty), ...money }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  return { orderId: created.id as string, lineId: created.lines[0].id as string, productId }
}

type Order = Awaited<ReturnType<typeof order>>

async function refund(tx: Tx, fx: Order, qty: number, options: { returnWarehouseId?: string; deleted?: boolean; lineless?: boolean } = {}) {
  const created = await tx.salesOrderRefund.create({
    data: {
      orderId: fx.orderId, totalForeign: D(10), totalBase: D(10),
      returnWarehouseId: options.returnWarehouseId ?? null,
      deletedAt: options.deleted ? new Date() : null,
      ...(options.lineless ? {} : { lines: { create: [{ salesOrderLineId: fx.lineId, productId: fx.productId, description: 'r', qty: D(qty), unitPriceBase: D(10), totalBase: D(10) }] } }),
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  return { refundId: created.id as string, refundLineId: created.lines?.[0]?.id as string }
}

async function allocate(tx: Tx, fx: Order, productId: string, warehouseId: string, qty: number) {
  await tx.orderAllocation.create({ data: { orderId: fx.orderId, lineId: fx.lineId, productId, warehouseId, qty: D(qty) } })
}

async function ship(tx: Tx, fx: Order, productId: string, warehouseId: string, qty: number, status = 'SHIPPED') {
  await tx.shipment.create({ data: { orderId: fx.orderId, warehouseId, status, lines: { create: [{ lineId: fx.lineId, productId, qty: D(qty) }] } } })
}

/** [per-order report unallocated, demand report backorder] for this order's product. */
async function owed(tx: Tx, fx: Order): Promise<[number, number]> {
  const perOrder = await getSalesOrderBackorderReport(fx.orderId, tx)
  const demand = await getBackorderDemandReport({}, { paginate: false, deps: { client: tx } })
  return [perOrder.lines[0].unallocatedQty, Number(demand.rows.find((row) => row.productId === fx.productId)?.backorderQty ?? 0)]
}

test('[db] an order without refunds is unchanged', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await order(tx, await product(tx), 10)
    await allocate(tx, fx, fx.productId, await warehouse(tx), 3)
    assert.deepEqual(await owed(tx, fx), [7, 7])
  })
})

test('[db] partial refund of unshipped units, reservation released: the refunded units are not backordered', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await order(tx, await product(tx), 10)
    await allocate(tx, fx, fx.productId, await warehouse(tx), 6)
    await refund(tx, fx, 4)
    assert.deepEqual(await owed(tx, fx), [0, 0])
  })
})

test('[db] partial refund of unshipped units before the release: nothing is backordered beyond what is still owed', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await order(tx, await product(tx), 10)
    await allocate(tx, fx, fx.productId, await warehouse(tx), 3)
    await refund(tx, fx, 4)
    assert.deepEqual(await owed(tx, fx), [3, 3])
  })
})

test('[db] refund of shipped units that came back cancels nothing still owed', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await order(tx, await product(tx), 10)
    const wh = await warehouse(tx)
    await ship(tx, fx, fx.productId, wh, 8)
    const { refundId, refundLineId } = await refund(tx, fx, 2, { returnWarehouseId: wh })
    await tx.stockMovement.create({
      data: { type: 'RETURN_INBOUND', productId: fx.productId, toWarehouseId: wh, qty: D(2), referenceType: 'SalesOrderRefund', referenceId: refundId, idempotencyKey: `t:${refundId}:line:${refundLineId}:warehouse:${wh}` },
    })
    assert.deepEqual(await owed(tx, fx), [2, 2])
  })
})

test('[db] part shipped, refund of unshipped units', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await order(tx, await product(tx), 10)
    await ship(tx, fx, fx.productId, await warehouse(tx), 4)
    await refund(tx, fx, 3)
    assert.deepEqual(await owed(tx, fx), [3, 3])
  })
})

test('[db] two refunds add up, and more than what is unshipped leaves nothing, never below 0', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await order(tx, await product(tx), 10)
    await refund(tx, fx, 3)
    await refund(tx, fx, 2)
    assert.deepEqual(await owed(tx, fx), [5, 5])
    await ship(tx, fx, fx.productId, await warehouse(tx), 8)
    assert.deepEqual(await owed(tx, fx), [0, 0])
  })
})

test('[db] kit: refunded kits are not demand, in kit units', { skip }, async () => {
  await withRollback(async (tx) => {
    const kit = await product(tx, 'KIT')
    const a = await product(tx)
    const b = await product(tx)
    await tx.productComponent.createMany({ data: [{ productId: kit, componentId: a, qty: D(2) }, { productId: kit, componentId: b, qty: D(1) }] })
    const fx = await order(tx, kit, 5)
    const wh = await warehouse(tx)
    await allocate(tx, fx, a, wh, 2)
    await allocate(tx, fx, b, wh, 1)
    await refund(tx, fx, 2)
    assert.deepEqual(await owed(tx, fx), [2, 2])
  })
})

test('[db] a deleted refund is ignored', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await order(tx, await product(tx), 10)
    await refund(tx, fx, 4, { deleted: true })
    assert.deepEqual(await owed(tx, fx), [10, 10])
  })
})

test('[db] a fully refunded order owes nothing, even when the refund names no line', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await order(tx, await product(tx), 10)
    await refund(tx, fx, 0, { lineless: true })
    await tx.salesOrder.update({ where: { id: fx.orderId }, data: { refundStatus: 'FULL' } })
    assert.deepEqual(await owed(tx, fx), [0, 0])
  })
})
