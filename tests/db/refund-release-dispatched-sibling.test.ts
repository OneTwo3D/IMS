import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import { Prisma } from '../../app/generated/prisma/client'
import { allocateSalesOrder } from '../../lib/domain/sales/allocation-service'
import { resolveRefundReservationReleaseOutbox } from '../../lib/domain/sales/refund-reservation-release-outbox'

/**
 * THE REFUND RESERVATION RELEASE ON AN ORDER WITH A DISPATCHED SIBLING, AGAINST A REAL DATABASE.
 *
 * Two shipments were committed (A and B), the order took a partial refund, the operator reopened A for repack (it is a draft again) and B was then
 * DISPATCHED. The release is the one the refund path and its outbox drain run (`refuseIfShipmentsExist` + `trimUnshippedWhenShipmentsExist` +
 * `onReconciledInTx`). It must give back exactly the refunded, undispatched units, never go below what a committed shipment covers, resolve the
 * dead-lettered outbox row in the same transaction, and release nothing a second time.
 * Every test runs inside a transaction that is ROLLED BACK, ALWAYS. Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/refund-release-dispatched-sibling.test.ts would have been skipped. Fix the invocation (npm run test:db).')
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

const D = (value: string) => new Prisma.Decimal(value)

/**
 * One line of 5 units, all allocated. A (2 units) was committed and has been REOPENED (PENDING draft); B (3 units) was committed and has been
 * DISPATCHED, which gave its 3 reserved units back: 2 remain reserved. The refund is for `refundQty` units of the line.
 */
async function seed(tx: Tx, options: { refundQty: string; aStatus?: string }) {
  const suffix = randomUUID().slice(0, 8)
  const product = await tx.product.create({ data: { sku: `FX-${suffix}`, name: 'p', type: 'SIMPLE' }, select: { id: true } })
  const wh = await tx.warehouse.create({ data: { code: `F${suffix}`, name: `f ${suffix}` }, select: { id: true } })
  const order = await tx.salesOrder.create({
    data: {
      orderNumber: `FX-${suffix}`, status: 'PACKING', currency: 'GBP', fxRateToBase: D('1'),
      subtotalForeign: D('50'), totalForeign: D('50'), subtotalBase: D('50'), taxBase: D('0'), totalBase: D('50'),
      lines: { create: [{ productId: product.id, description: 'l', qty: D('5'), unitPriceForeign: D('10'), unitPriceBase: D('10'), taxForeign: D('0'), taxBase: D('0'), totalForeign: D('50'), totalBase: D('50') }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const lineId = order.lines[0].id
  await tx.orderAllocation.create({ data: { orderId: order.id, lineId, productId: product.id, warehouseId: wh.id, qty: D('5') } })
  await tx.stockLevel.create({ data: { productId: product.id, warehouseId: wh.id, quantity: D('10'), reservedQty: D('2') } })
  const a = await tx.shipment.create({ data: { orderId: order.id, warehouseId: wh.id, status: options.aStatus ?? 'PENDING', lines: { create: [{ lineId, productId: product.id, qty: D('2') }] } }, select: { id: true } })
  const b = await tx.shipment.create({ data: { orderId: order.id, warehouseId: wh.id, status: 'SHIPPED', shippedAt: new Date(), lines: { create: [{ lineId, productId: product.id, qty: D('3') }] } }, select: { id: true } })
  const refund = await tx.salesOrderRefund.create({
    data: {
      orderId: order.id, totalForeign: D('10'), totalBase: D('10'),
      lines: { create: [{ salesOrderLineId: lineId, productId: product.id, description: 'r', qty: D(options.refundQty), unitPriceBase: D('10'), totalBase: D('10') }] },
    },
    select: { id: true },
  })
  // The backstop row the refund enqueued, dead-lettered by the drain that used to refuse.
  await tx.integrationOutbox.create({
    data: {
      connector: 'sales', operation: 'refund.reservation-release', idempotencyKey: `sales:refund.reservation-release:${refund.id}`,
      payloadJson: { orderId: order.id, refundId: refund.id }, status: 'PERMANENT_FAILED', attempts: 8, lastError: 'refused: a shipment exists',
    },
  })
  return { orderId: order.id, productId: product.id, wh: wh.id, lineId, aId: a.id, bId: b.id, refundId: refund.id }
}

const release = (tx: Tx, fx: { orderId: string; refundId: string }) =>
  allocateSalesOrder(tx, {
    orderId: fx.orderId,
    runInCallerTransaction: true,
    refuseIfShipmentsExist: true,
    trimUnshippedWhenShipmentsExist: true,
    onReconciledInTx: async (inner) => { await resolveRefundReservationReleaseOutbox(fx.refundId, { client: inner as never }) },
  })

const rowQty = async (tx: Tx, fx: { orderId: string; lineId: string }) => (await tx.orderAllocation.findFirst({ where: { orderId: fx.orderId, lineId: fx.lineId } }))?.qty.toFixed(4) ?? null
const reserved = async (tx: Tx, fx: { productId: string; wh: string }) => (await tx.stockLevel.findUnique({ where: { productId_warehouseId: { productId: fx.productId, warehouseId: fx.wh } } })).reservedQty.toFixed(4)
const outboxStatus = async (tx: Tx, fx: { refundId: string }) => (await tx.integrationOutbox.findUnique({ where: { idempotencyKey: `sales:refund.reservation-release:${fx.refundId}` } })).status

test('[db] A reopened, B dispatched, partial refund: the refunded undispatched units are released once, the dead-lettered row resolves, B is untouched', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx, { refundQty: '2' })
    const result = await release(tx, fx)
    assert.equal(result.success, true)
    assert.notEqual(result.refused, true, 'a dispatched sibling no longer makes the release refuse')
    assert.equal(await rowQty(tx, fx), '3.0000', '5 allocated, 3 dispatched, 2 refunded: only the 3 dispatched remain on the row')
    assert.equal(await reserved(tx, fx), '0.0000', 'the 2 reserved units of the refunded, undispatched part are given back')
    assert.equal(await outboxStatus(tx, fx), 'SUCCEEDED', 'the permanently failed backstop row resolves in the same transaction')
    assert.equal((await tx.shipment.findUnique({ where: { id: fx.bId } })).status, 'SHIPPED')
    assert.equal((await tx.shipmentLine.findFirst({ where: { shipmentId: fx.bId } })).qty.toFixed(4), '3.0000')
    assert.equal(await tx.shipment.count({ where: { id: fx.aId } }), 0, 'the reopened draft no longer has rows behind it and is retired')

    // No double release: a replay (the drain after the immediate attempt) changes nothing.
    const replay = await release(tx, fx)
    assert.notEqual(replay.refused, true)
    assert.equal(await rowQty(tx, fx), '3.0000')
    assert.equal(await reserved(tx, fx), '0.0000')
  })
})

test('[db] a refund smaller than the reopened draft releases only the refunded unit; the draft keeps what is still owed and nothing goes below the dispatched quantity', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx, { refundQty: '1' })
    const result = await release(tx, fx)
    assert.equal(result.success, true)
    assert.notEqual(result.refused, true)
    assert.equal(await rowQty(tx, fx), '4.0000', '5 - 1 refunded; 3 dispatched are covered')
    assert.equal(await reserved(tx, fx), '1.0000', 'exactly the refunded unit is released: 2 reserved -> 1')
    assert.equal(await outboxStatus(tx, fx), 'SUCCEEDED')
    assert.equal((await tx.shipment.findUnique({ where: { id: fx.bId } })).status, 'SHIPPED')
    await release(tx, fx)
    assert.equal(await reserved(tx, fx), '1.0000', 'a replay releases nothing more')
  })
})

test('[db] while the sibling is still committed (packed, not reopened) nothing below its quantity is released and the order is not rebuilt', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx, { refundQty: '2', aStatus: 'PACKED' })
    const result = await release(tx, fx)
    assert.notEqual(result.refused, true)
    assert.equal(await rowQty(tx, fx), '5.0000', 'A (packed) + B (dispatched) cover all 5: nothing is freed')
    assert.equal(await reserved(tx, fx), '2.0000')
    assert.equal((await tx.shipment.findUnique({ where: { id: fx.aId } })).status, 'PACKED')
  })
})
