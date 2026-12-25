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
import { splitReturnedProductsByProof } from '../../lib/domain/inventory/physical-return-proof'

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
  const layerId = (await tx.costLayer.create({ data: { productId: product.id, warehouseId: warehouse.id, receivedQty: D(3), remainingQty: D(0), unitCostBase: D(10) }, select: { id: true } })).id as string
  const refund = await tx.salesOrderRefund.create({
    data: {
      orderId: order.id, creditNoteNumber: `CN-ITR-${suffix}`, totalForeign: D(50), totalBase: D(50),
      returnWarehouseId: warehouse.id, returnInTransit: true,
      lines: { create: [{ salesOrderLineId: orderLine.id, productId: product.id, description: 'line', qty: D(2), unitPriceBase: D(25), totalBase: D(50), costLayerSnapshot: [{ costLayerId: layerId, qty: '2', unitCostBase: '10', source: 'shipment' }] }] },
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

test('[db] erasure removes the parcel proof (order-wide: every row of the order goes), whatever warehouse the row was restocked into; units a document already RECEIVED stay back', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const quarantine = (await tx.warehouse.create({ data: { code: `Q${fx.suffix}`, name: 'Quarantine', type: 'QUARANTINE' }, select: { id: true } })).id
    const ordinary = (await tx.warehouse.create({ data: { code: `O${fx.suffix}`, name: 'Main', type: 'STANDARD' }, select: { id: true } })).id
    const restockedRows: string[] = []
    const restocked = async (warehouseId: string) => {
      const row = await tx.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `ITR-${randomUUID()}`, orderId: fx.orderId, productId: fx.productId, qty: D(1), status: 'NEW' } })
      // The row stays NEW (logged): a RESTOCKED row is spent and can never stand behind an OPEN document unit (#1444), the arrival would have cleared the document.
      await applyReturnInboundStockTx(tx, { referenceType: 'WmsReturnsInbox', referenceId: row.id, warehouseId, rows: [{ productId: fx.productId, qty: 1, unitCostBase: 10 }], note: 'test restock' })
      restockedRows.push(row.id)
    }
    await restocked(ordinary)
    await restocked(quarantine)
    assert.equal(await cancelled(tx, fx), 0, 'two logged parcels prove both refunded units')
    // Erasure works order-wide: every row of the order goes, so nothing proves the open units any more (the booking elsewhere is no proof for a document).
    await tx.wmsReturnsInbox.updateMany({ where: { orderId: fx.orderId }, data: { erasedAt: new Date() } })
    assert.equal(await cancelled(tx, fx), 2, 'erased parcels prove nothing: hold, never release')
    // Units the document RECEIVED stay back whatever happened to the log afterwards.
    await tx.returnExpectationLine.updateMany({ where: { expectation: { refundId: fx.refundId } }, data: { qtyReceived: D(1) } })
    assert.equal(await cancelled(tx, fx), 1)
  })
})

/**
 * A free-form in-transit refund: `lines` are the refund lines (the product the line names, its snapshot entries, the return-document rows it
 * produced, keyed by COMPONENT product). Layers are real cost layers, each of a given product, so the reader can tell which component a layer is.
 */
async function build(tx: Tx, spec: { lines: Array<{ productKey: string; qty: number; snapshot: Array<{ layer: string; qty: number; source: 'shipment' | 'allocation' }>; rows: Array<{ component: string; qty: number }> }>; products: Record<string, string[]> }) {
  const suffix = randomUUID().slice(0, 8)
  const warehouse = await tx.warehouse.create({ data: { code: `IB${suffix}`, name: `itr build ${suffix}` }, select: { id: true } })
  const productIds: Record<string, string> = {}
  for (const key of new Set([...Object.keys(spec.products), ...spec.lines.map((line) => line.productKey), ...spec.lines.flatMap((line) => line.rows.map((row) => row.component))])) {
    productIds[key] = (await tx.product.create({ data: { sku: `ITB-${key}-${suffix}`, name: `itb ${key} ${suffix}`, type: key.startsWith('kit') ? 'KIT' : 'SIMPLE' }, select: { id: true } })).id
  }
  const layerIds: Record<string, string> = {}
  for (const [layer, [component]] of Object.entries(spec.products)) {
    layerIds[layer] = (await tx.costLayer.create({ data: { productId: productIds[component], warehouseId: warehouse.id, receivedQty: D(10), remainingQty: D(0), unitCostBase: D(10) }, select: { id: true } })).id
  }
  const order = await tx.salesOrder.create({
    data: { orderNumber: `ITB-${suffix}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: D(1), subtotalForeign: D(100), totalForeign: D(100), subtotalBase: D(100), taxBase: D(0), totalBase: D(100) },
    select: { id: true },
  })
  const refund = await tx.salesOrderRefund.create({
    data: {
      orderId: order.id, creditNoteNumber: `CN-ITB-${suffix}`, totalForeign: D(50), totalBase: D(50), returnWarehouseId: warehouse.id, returnInTransit: true,
      lines: {
        create: spec.lines.map((line) => ({
          productId: productIds[line.productKey], description: 'line', qty: D(line.qty), unitPriceBase: D(10), totalBase: D(10 * line.qty),
          costLayerSnapshot: line.snapshot.map((entry) => ({ costLayerId: layerIds[entry.layer], qty: String(entry.qty), unitCostBase: '10', source: entry.source })),
        })),
      },
    },
    select: { id: true, lines: { select: { id: true, productId: true }, orderBy: { id: 'asc' } } },
  })
  // The refund lines come back in id order; map them to the spec lines through their (unique) product, or by position when a product repeats.
  const created = spec.lines.map((line) => refund.lines.find((l: { productId: string }) => l.productId === productIds[line.productKey]))
  const lineIdFor = (index: number) => (spec.lines.filter((l) => l.productKey === spec.lines[index].productKey).length > 1
    ? refund.lines[index].id
    : created[index].id) as string
  await createReturnExpectationTx(tx, {
    valued: true, refundId: refund.id, orderId: order.id, creditNoteNumber: `ITB-${suffix}`,
    rows: spec.lines.flatMap((line, index) => line.rows.map((row) => ({ productId: productIds[row.component], qty: row.qty, refundLineId: lineIdFor(index), unitCostBase: '10' }))),
  })
  const log = (component: string, qty: number) =>
    tx.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `ITB-${randomUUID()}`, orderId: order.id, productId: productIds[component], qty: D(qty), status: 'NEW' } })
  const returned = async (...layers: string[]) => {
    const out: Record<string, number> = {}
    for (const layer of layers) out[layer] = Number((await getReturnedQtyForCostLayer(tx, layerIds[layer])).toString())
    return out
  }
  return { log, returned, orderId: order.id as string, refundId: refund.id as string, warehouseId: warehouse.id as string, productIds, layerIds }
}

test('[db] a KIT refund: the proof is per component, so a logged component return counts as returned on the component layer (component units, not kit units)', { skip }, async () => {
  await withRollback(async (tx) => {
    // One kit refunded, the kit holds 2 of component C: the refund line is the kit (qty 1), its snapshot and its return document are component units (2).
    const fx = await build(tx, { products: { LC: ['c'] }, lines: [{ productKey: 'kit', qty: 1, snapshot: [{ layer: 'LC', qty: 2, source: 'shipment' }], rows: [{ component: 'c', qty: 2 }] }] })
    assert.deepEqual(await fx.returned('LC'), { LC: 0 }, 'nothing logged: the customer keeps the kit')
    await fx.log('c', 1)
    assert.deepEqual(await fx.returned('LC'), { LC: 1 })
    await fx.log('c', 1)
    assert.deepEqual(await fx.returned('LC'), { LC: 2 }, 'both component units are back: the whole snapshot counts, not 2 * 2')
    await fx.log('c', 5)
    assert.deepEqual(await fx.returned('LC'), { LC: 2 }, 'a surplus log proves nothing beyond the refunded units')
  })
})

test('[db] a partly shipped line: shipped units are counted by the proof, unshipped allocation entries count in full and are never scaled', { skip }, async () => {
  await withRollback(async (tx) => {
    // Line of 5: 3 shipped (layer L1, the return document covers these 3), 2 never shipped (allocation entry on L2).
    const fx = await build(tx, { products: { L1: ['p'], L2: ['p'] }, lines: [{ productKey: 'p', qty: 5, snapshot: [{ layer: 'L1', qty: 3, source: 'shipment' }, { layer: 'L2', qty: 2, source: 'allocation' }], rows: [{ component: 'p', qty: 3 }] }] })
    assert.deepEqual(await fx.returned('L1', 'L2'), { L1: 0, L2: 2 }, 'nothing proven: the shipped units are not back, the unshipped ones never left')
    await fx.log('p', 1)
    assert.deepEqual(await fx.returned('L1', 'L2'), { L1: 1, L2: 2 })
    await fx.log('p', 2)
    assert.deepEqual(await fx.returned('L1', 'L2'), { L1: 3, L2: 2 }, 'all 3 shipped units back count 3 (not 1.8), the unshipped 2 stay 2 (not 1.2)')
  })
})

test('[db] one proven unit is counted ONCE across the layers: two lines of one product on different layers, and one line spread over two layers', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await build(tx, {
      products: { L1: ['p'], L2: ['p'], L3: ['q'], L4: ['q'] },
      lines: [
        { productKey: 'p', qty: 1, snapshot: [{ layer: 'L1', qty: 1, source: 'shipment' }], rows: [{ component: 'p', qty: 1 }] },
        { productKey: 'p', qty: 1, snapshot: [{ layer: 'L2', qty: 1, source: 'shipment' }], rows: [{ component: 'p', qty: 1 }] },
        { productKey: 'q', qty: 2, snapshot: [{ layer: 'L3', qty: 1, source: 'shipment' }, { layer: 'L4', qty: 1, source: 'shipment' }], rows: [{ component: 'q', qty: 2 }] },
      ],
    })
    await fx.log('p', 1)
    await fx.log('q', 1)
    const one = await fx.returned('L1', 'L2', 'L3', 'L4')
    assert.equal(one.L1 + one.L2, 1, 'one proven unit of p is one returned unit across both layers, not one per layer')
    assert.equal(one.L3 + one.L4, 1, 'one proven unit of q across its line\'s two layers is one unit')
    await fx.log('p', 1)
    await fx.log('q', 1)
    assert.deepEqual(await fx.returned('L1', 'L2', 'L3', 'L4'), { L1: 1, L2: 1, L3: 1, L4: 1 })
  })
})

test('[db] an earlier IN-TRANSIT refund draws on the log: after the switch goes ON -> OFF its logged parcel cannot prove a later restock-at-once refund of another unit', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    // R1 (the seeded in-transit refund of 2 units): one parcel is logged. The switch is then turned OFF, and R2 restocks ANOTHER unit at once.
    await logRow(tx, fx, 1)
    const r2 = await tx.salesOrderRefund.create({
      data: { orderId: fx.orderId, creditNoteNumber: `CN-ITR2-${fx.suffix}`, totalForeign: D(25), totalBase: D(25), returnWarehouseId: fx.warehouseId, createdAt: new Date(Date.now() + 86_400_000), lines: { create: [{ productId: fx.productId, description: 'line', qty: D(1), unitPriceBase: D(25), totalBase: D(25) }] } },
      select: { id: true },
    })
    await tx.stockMovement.create({ data: { type: 'RETURN_INBOUND', productId: fx.productId, toWarehouseId: fx.warehouseId, qty: D(1), referenceType: 'SalesOrderRefund', referenceId: r2.id } })
    const judge = () => splitReturnedProductsByProof(tx, { orderId: fx.orderId, warehouseId: fx.warehouseId, productIds: [fx.productId], quantities: new Map([[fx.productId, 1]]), refundId: r2.id })
    assert.deepEqual((await judge()).unproven, [fx.productId], 'the one logged parcel belongs to R1; R2 is held')
    // R1's document claims 2 units, so two more parcels are needed before R2 has its own.
    await logRow(tx, fx, 1)
    assert.deepEqual((await judge()).unproven, [fx.productId], 'two parcels logged are still R1\'s two units')
    await logRow(tx, fx, 1)
    assert.deepEqual((await judge()).unproven, [], 'three parcels logged: two for R1, one for R2')
    // Units R1 wrote off never came back, so they claim no parcel: with the log back at one parcel R2 would have it.
    await tx.returnExpectationLine.updateMany({ where: { expectation: { refundId: fx.refundId } }, data: { qtyWrittenOff: D(2) } })
    await tx.wmsReturnsInbox.updateMany({ where: { orderId: fx.orderId, productId: fx.productId }, data: { status: 'DISMISSED' } })
    await logRow(tx, fx, 1)
    assert.deepEqual((await judge()).unproven, [], 'a written-off document claims nothing: the one logged parcel proves R2')
  })
})

// ---- One logged parcel must never prove two refunds (the double-proof paths of an in-transit document) -----------------------------------------------

/** A LATER restock-at-once refund of one unit of the seeded product (what the returns-in-transit switch being OFF produces), with its RETURN_INBOUND booking. */
async function restockAtOnce(tx: Tx, orderId: string, productId: string, warehouseId: string, createdAt: Date, qty = 1) {
  const refund = await tx.salesOrderRefund.create({
    data: { orderId, creditNoteNumber: `CN-ITR-R2-${randomUUID().slice(0, 8)}`, totalForeign: D(25), totalBase: D(25), returnWarehouseId: warehouseId, createdAt, lines: { create: [{ productId, description: 'line', qty: D(qty), unitPriceBase: D(25), totalBase: D(25) }] } },
    select: { id: true },
  })
  await tx.stockMovement.create({ data: { type: 'RETURN_INBOUND', productId, toWarehouseId: warehouseId, qty: D(qty), referenceType: 'SalesOrderRefund', referenceId: refund.id } })
  return refund.id as string
}
const judgeRefund = (tx: Tx, orderId: string, warehouseId: string, productId: string, refundId: string, qty = 1) =>
  splitReturnedProductsByProof(tx, { orderId, warehouseId, productIds: [productId], quantities: new Map([[productId, qty]]), refundId })
const tomorrow = () => new Date(Date.now() + 86_400_000)

test('[db] an in-transit refund AIMED at a quarantine warehouse still claims its parcels (its arrival can be restocked into an ordinary warehouse): a later restock-at-once refund is not proven by them', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const quarantine = (await tx.warehouse.create({ data: { code: `Q${fx.suffix}`, name: 'Quarantine', type: 'QUARANTINE' }, select: { id: true } })).id as string
    await tx.salesOrderRefund.update({ where: { id: fx.refundId }, data: { returnWarehouseId: quarantine } })
    await tx.returnExpectation.update({ where: { refundId: fx.refundId }, data: { expectedWarehouseId: quarantine } })
    await logRow(tx, fx, 1)
    await logRow(tx, fx, 1)
    const r2 = await restockAtOnce(tx, fx.orderId, fx.productId, fx.warehouseId, tomorrow())
    assert.deepEqual((await judgeRefund(tx, fx.orderId, fx.warehouseId, fx.productId, r2)).unproven, [fx.productId], 'both parcels are R1\'s two units: nothing is left for R2')
    await logRow(tx, fx, 1)
    assert.deepEqual((await judgeRefund(tx, fx.orderId, fx.warehouseId, fx.productId, r2)).unproven, [], 'a third parcel is R2\'s own')
  })
})

test('[db] a KIT refund in transit aimed at quarantine claims its COMPONENT units; the later restock-at-once refund of a component is held until its own parcel is logged', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await build(tx, { products: { LC: ['c'] }, lines: [{ productKey: 'kit', qty: 1, snapshot: [{ layer: 'LC', qty: 2, source: 'shipment' }], rows: [{ component: 'c', qty: 2 }] }] })
    const quarantine = (await tx.warehouse.create({ data: { code: `QK${randomUUID().slice(0, 8)}`, name: 'Quarantine', type: 'QUARANTINE' }, select: { id: true } })).id as string
    await tx.salesOrderRefund.update({ where: { id: fx.refundId }, data: { returnWarehouseId: quarantine } })
    await fx.log('c', 2)
    const c = fx.productIds.c
    const r2 = await restockAtOnce(tx, fx.orderId, c, fx.warehouseId, tomorrow())
    assert.deepEqual((await judgeRefund(tx, fx.orderId, fx.warehouseId, c, r2)).unproven, [c], 'the two logged component units are the kit refund\'s')
    await fx.log('c', 1)
    assert.deepEqual((await judgeRefund(tx, fx.orderId, fx.warehouseId, c, r2)).unproven, [], 'a third component unit is R2\'s own')
  })
})

test('[db] the later-document FENCE: a parcel logged after a LATER in-transit document existed is that document\'s, so a retry of an earlier restock-at-once refund cannot use it', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    // Real ordering: R2 (restock at once) is from 3 Dec; R1 (the seeded refund, 2 units) and its return document came into being together on 5 Dec.
    await tx.salesOrderRefund.update({ where: { id: fx.refundId }, data: { createdAt: new Date('2026-12-05T10:00:00Z') } })
    await tx.returnExpectation.update({ where: { refundId: fx.refundId }, data: { createdAt: new Date('2026-12-05T10:00:00Z') } })
    const r2 = await restockAtOnce(tx, fx.orderId, fx.productId, fx.warehouseId, new Date('2026-12-03T10:00:00Z'))
    const parcel = (receivedAt: string) => tx.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `ITR-${randomUUID()}`, orderId: fx.orderId, productId: fx.productId, qty: D(1), receivedAt: new Date(receivedAt) } })
    await parcel('2026-12-06T10:00:00Z')
    assert.deepEqual((await judgeRefund(tx, fx.orderId, fx.warehouseId, fx.productId, r2)).unproven, [fx.productId], 'the only parcel was logged after R1\'s document existed: it is R1\'s')
    await parcel('2026-12-04T10:00:00Z')
    assert.deepEqual((await judgeRefund(tx, fx.orderId, fx.warehouseId, fx.productId, r2)).unproven, [], 'a parcel logged BEFORE the later document existed can prove R2')
  })
})

test('[db] a returns-inbox row ADOPTED by a refund is that refund\'s parcel: it is not in the pool a later restock-at-once refund can use', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    // R1 (in transit) is written off, so it claims nothing: the only holder of the parcel is the adopting refund R0.
    await tx.returnExpectationLine.updateMany({ where: { expectation: { refundId: fx.refundId } }, data: { qtyWrittenOff: D(2) } })
    const r0 = await tx.salesOrderRefund.create({
      data: { orderId: fx.orderId, creditNoteNumber: `CN-ITR-R0-${fx.suffix}`, totalForeign: D(25), totalBase: D(25), returnWarehouseId: fx.warehouseId, createdAt: new Date('2026-12-02T10:00:00Z'), lines: { create: [{ productId: fx.productId, description: 'line', qty: D(1), unitPriceBase: D(25), totalBase: D(25) }] } },
      select: { id: true },
    })
    const row = await logRow(tx, fx, 1, 'RESTOCKED')
    await tx.salesOrderRefundInboxAdoption.create({ data: { refundId: r0.id, inboxId: row.id, qty: D(1) } })
    const r3 = await restockAtOnce(tx, fx.orderId, fx.productId, fx.warehouseId, tomorrow())
    assert.deepEqual((await judgeRefund(tx, fx.orderId, fx.warehouseId, fx.productId, r3)).unproven, [fx.productId], 'the adopted parcel is R0\'s, not R3\'s')
    await logRow(tx, fx, 1)
    assert.deepEqual((await judgeRefund(tx, fx.orderId, fx.warehouseId, fx.productId, r3)).unproven, [], 'R3\'s own parcel proves it')
  })
})

test('[db] a RECEIVED in-transit document claims only the restocked rows still in the pool: once its row is erased it stops holding later refunds', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    // R1's document is fully received (2 units): the arrival restocked a returns-inbox row of 2.
    await tx.returnExpectationLine.updateMany({ where: { expectation: { refundId: fx.refundId } }, data: { qtyReceived: D(2) } })
    await tx.returnExpectation.update({ where: { refundId: fx.refundId }, data: { status: 'RECEIVED', closedAt: new Date() } })
    const row = await logRow(tx, fx, 2, 'RESTOCKED')
    const r2 = await restockAtOnce(tx, fx.orderId, fx.productId, fx.warehouseId, tomorrow())
    assert.deepEqual((await judgeRefund(tx, fx.orderId, fx.warehouseId, fx.productId, r2)).unproven, [fx.productId], 'the restocked row is R1\'s received parcel: it still holds')
    // The row is erased: R1 is closed (cannot be written off), so its claim goes with the row, and R2's own parcel proves it.
    await tx.wmsReturnsInbox.update({ where: { id: row.id }, data: { erasedAt: new Date() } })
    await logRow(tx, fx, 1)
    assert.deepEqual((await judgeRefund(tx, fx.orderId, fx.warehouseId, fx.productId, r2)).unproven, [], 'the erased row no longer holds R2\'s own parcel')
  })
})
