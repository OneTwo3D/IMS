import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import { Prisma } from '../../app/generated/prisma/client'
import { getReturnedQtyForCostLayer } from '../../lib/cost-layers'
import { ALL_WAREHOUSES, readPreShippedUnits } from '../../lib/domain/wms/pre-shipped'
import { loadNettedRefundLines } from '../../lib/domain/sales/refund-demand-netting'
import { applyReturnInboundStockTx } from '../../lib/domain/sales/refund-service'
import { createReturnExpectationTx } from '../../lib/domain/sales/return-expectation'

/**
 * RETURNS IN TRANSIT: the readers that net refunded units out of demand (and the cost-layer return exclusion) count an in-transit refund's units as
 * returned ONLY when they are physically proven back (quarantine / RESTOCK-type booking, or a logged non-dismissed Fulfillable return), and
 * only up to the quantity the proof covers. A refund quantity or its return warehouse alone proves nothing.
 *
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db). Every test runs in a transaction that rolls back.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/in-transit-returned-units.test.ts would have been skipped. Fix the invocation (npm run test:db).')
}

class RollbackProbe extends Error {}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = any

async function withRollback<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  let captured: T | undefined
  try {
    await db.$transaction(async (tx: unknown) => {
      captured = await fn(tx as Tx)
      throw new RollbackProbe()
    }, { timeout: 60_000, maxWait: 30_000 })
  } catch (error) {
    if (!(error instanceof RollbackProbe)) throw error
  }
  return captured as T
}

const D = (v: string | number) => new Prisma.Decimal(String(v))

/** An order of 3 units of P, 2 of them SHIPPED, and ONE in-transit refund of those 2 units (no stock booked) with its return document. */
async function seed(tx: Tx) {
  const suffix = randomUUID().slice(0, 8)
  const product = await tx.product.create({ data: { sku: `ITR-${suffix}`, name: `itr ${suffix}`, type: 'SIMPLE' }, select: { id: true } })
  const warehouse = await tx.warehouse.create({ data: { code: `IT${suffix}`, name: `itr ${suffix}` }, select: { id: true } })
  const order = await tx.salesOrder.create({
    data: {
      orderNumber: `ITR-${suffix}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: D(1),
      subtotalForeign: D(100), totalForeign: D(100), subtotalBase: D(100), taxBase: D(0), totalBase: D(100),
    },
    select: { id: true },
  })
  const orderLine = await tx.salesOrderLine.create({
    data: { orderId: order.id, productId: product.id, description: 'line', sku: `ITR-${suffix}`, qty: D(3), unitPriceForeign: D(25), unitPriceBase: D(25), totalForeign: D(75), totalBase: D(75) },
    select: { id: true },
  })
  const shipment = await tx.shipment.create({ data: { orderId: order.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: new Date('2026-12-01T00:00:00Z') }, select: { id: true } })
  await tx.shipmentLine.create({ data: { shipmentId: shipment.id, lineId: orderLine.id, productId: product.id, qty: D(2) } })
  const layerId = `layer-${suffix}`
  const refund = await tx.salesOrderRefund.create({
    data: {
      orderId: order.id, creditNoteNumber: `CN-ITR-${suffix}`, totalForeign: D(50), totalBase: D(50),
      returnWarehouseId: warehouse.id, returnInTransit: true,
      lines: { create: [{ salesOrderLineId: orderLine.id, productId: product.id, description: 'line', qty: D(2), unitPriceBase: D(25), totalBase: D(50), costLayerSnapshot: [{ costLayerId: layerId, qty: '2', unitCostBase: '10' }] }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  await createReturnExpectationTx(tx, {
    valued: true, refundId: refund.id, orderId: order.id, creditNoteNumber: `ITR-${suffix}`,
    rows: [{ productId: product.id, qty: 2, refundLineId: refund.lines[0].id, unitCostBase: '10' }],
  })
  return { suffix, productId: product.id as string, warehouseId: warehouse.id as string, orderId: order.id as string, refundId: refund.id as string, layerId }
}
type Fx = Awaited<ReturnType<typeof seed>>

const logRow = (tx: Tx, fx: Fx, qty: number, status: 'NEW' | 'DISMISSED' | 'RESTOCKED' = 'NEW') =>
  tx.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `ITR-${randomUUID()}`, orderId: fx.orderId, productId: fx.productId, qty: D(qty), status } })
const cancelled = async (tx: Tx, fx: Fx) => (await loadNettedRefundLines(tx, { refund: { orderId: fx.orderId, deletedAt: null } })).map((line) => Number(line.qty))[0]
const preShippedUnits = async (tx: Tx, fx: Fx) => {
  const read = (await readPreShippedUnits(tx, [fx.orderId])).get(fx.orderId)
  assert.ok(read && read.ok, 'the shipped units are countable')
  return read.units.filter((unit: { warehouseId: string }) => unit.warehouseId === ALL_WAREHOUSES).reduce((sum: number, unit: { units: number }) => sum + unit.units, 0)
}

test('[db] an in-transit refund with nothing proven back: its whole quantity is a cancellation, no shipped unit is taken off, the cost layer sees no return', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    assert.equal(await cancelled(tx, fx), 2)
    assert.equal(await preShippedUnits(tx, fx), 2, 'both shipped units stay counted as shipped')
    assert.equal((await getReturnedQtyForCostLayer(tx, fx.layerId)).toString(), '0', 'a return warehouse on the refund is not a return')
    // A dismissed row is not a return either.
    await logRow(tx, fx, 2, 'DISMISSED')
    assert.equal(await cancelled(tx, fx), 2)
    assert.equal((await getReturnedQtyForCostLayer(tx, fx.layerId)).toString(), '0')
  })
})

test('[db] only the units a logged Fulfillable return proves count as returned: netting, the pre-shipped read and the cost layer all follow the quantity', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await logRow(tx, fx, 1)
    assert.equal(await cancelled(tx, fx), 1, 'one of the two refunded units is proven back, so only one nets as a cancellation')
    assert.equal(await preShippedUnits(tx, fx), 1, 'the proven returned unit comes off the shipped count')
    assert.equal((await getReturnedQtyForCostLayer(tx, fx.layerId)).toString(), '1', 'half of the 2-unit snapshot')
    await logRow(tx, fx, 1)
    assert.equal(await cancelled(tx, fx), 0)
    assert.equal(await preShippedUnits(tx, fx), 0)
    assert.equal((await getReturnedQtyForCostLayer(tx, fx.layerId)).toString(), '2')
    // A third logged unit proves nothing beyond what the refund returned.
    await logRow(tx, fx, 5)
    assert.equal(await cancelled(tx, fx), 0)
    assert.equal((await getReturnedQtyForCostLayer(tx, fx.layerId)).toString(), '2')
  })
})

test('[db] a restock into a quarantine or RESTOCK-type warehouse proves the units even where the log line was erased; an ordinary warehouse restock of an erased row does not', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const quarantine = (await tx.warehouse.create({ data: { code: `Q${fx.suffix}`, name: 'Quarantine', type: 'QUARANTINE' }, select: { id: true } })).id
    const ordinary = (await tx.warehouse.create({ data: { code: `O${fx.suffix}`, name: 'Main', type: 'STANDARD' }, select: { id: true } })).id
    const restocked = async (warehouseId: string) => {
      const row = await tx.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `ITR-${randomUUID()}`, orderId: fx.orderId, productId: fx.productId, qty: D(1), status: 'RESTOCKED', erasedAt: new Date(), resolvedAt: new Date() } })
      await applyReturnInboundStockTx(tx, { referenceType: 'WmsReturnsInbox', referenceId: row.id, warehouseId, rows: [{ productId: fx.productId, qty: 1, unitCostBase: 10 }], note: 'test restock' })
    }
    await restocked(ordinary)
    assert.equal(await cancelled(tx, fx), 2, 'an erased row restocked into an ordinary warehouse proves nothing')
    await restocked(quarantine)
    assert.equal(await cancelled(tx, fx), 1, 'the quarantine booking proves one unit')
  })
})
