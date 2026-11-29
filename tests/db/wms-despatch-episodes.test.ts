import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * WHOLE-ORDER WAREHOUSE DESPATCH RECORDS ARE BOUND TO ONE WAREHOUSE ORDER (a real database).
 *
 * The no-refund close of a part-shipped order reads WmsDespatchApplication rows (wmsSentScopeDespatched) and releases the reservation when they prove the
 * warehouse was sent nothing more to ship. A re-push gives the link a NEW warehouse order while keeping the link row and its applications; the earlier order's
 * records must not satisfy the new one. The quantity the warehouse was sent is read from the link's own record, not reconstructed from a timestamp.
 * No warehouse is contacted. Fixtures are unique per run and removed afterwards.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/wms-despatch-episodes.test.ts would have been skipped.')
}

async function deps() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, allocation, ext] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/domain/sales/allocation-service.ts'),
    import('../../lib/fulfillment/external-fulfillment.ts'),
  ])
  return { db, allocation, ext }
}
type Deps = Awaited<ReturnType<typeof deps>>

const T0 = new Date('2026-11-01T10:00:00Z')
const at = (hours: number) => new Date(T0.getTime() + hours * 3_600_000)

async function seed(d: Deps, tag: string, opts: { sentLineSkus?: unknown; externalOrderId?: string | null; pushWarehouse?: boolean } = {}) {
  const warehouse = await d.db.warehouse.create({ data: { code: tag.slice(0, 20), name: `${tag} wh`, type: 'STANDARD' }, select: { id: true } })
  const product = await d.db.product.create({ data: { sku: `P-${tag}`, name: `Widget ${tag}` }, select: { id: true } })
  const order = await d.db.salesOrder.create({
    data: {
      orderNumber: `EP-${tag}`, status: 'PROCESSING', paidAt: T0, shipFromWarehouseId: warehouse.id, customerName: 'Pat Example', customerEmail: 'pat@example.com', currency: 'GBP',
      shippingAddress: { line1: '1 Test Street', city: 'Leeds', postcode: 'LS1 1AA', country: 'GB' }, subtotalForeign: 50, totalForeign: 50, subtotalBase: 50, totalBase: 50,
      lines: { create: [{ description: 'Widget', sku: `P-${tag}`, productId: product.id, qty: 5, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 50, totalBase: 50 }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const lineId = order.lines[0]!.id
  const link = await d.db.wmsOrderPushLink.create({
    data: {
      orderId: order.id, connector: 'mintsoft', externalOrderId: opts.externalOrderId === undefined ? 'wo-1' : opts.externalOrderId, state: 'SYNCED', pushedAt: at(1),
      pushWarehouseId: opts.pushWarehouse === false ? null : warehouse.id,
      sentLineSkus: (opts.sentLineSkus ?? { [lineId]: { own: `P-${tag}`, sent: `P-${tag}`, qty: 5 } }) as never,
    },
    select: { id: true },
  })
  return { tag, warehouseId: warehouse.id, productId: product.id, orderId: order.id, lineId, linkId: link.id }
}
type Seeded = Awaited<ReturnType<typeof seed>>

async function cleanup(d: Deps, s: Seeded) {
  await d.db.wmsDespatchApplication.deleteMany({ where: { linkId: s.linkId } })
  await d.db.wmsOrderPushLink.deleteMany({ where: { orderId: s.orderId } })
  await d.db.shipment.deleteMany({ where: { orderId: s.orderId } })
  await d.db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: s.orderId } } })
  await d.db.salesOrderRefund.deleteMany({ where: { orderId: s.orderId } })
  await d.db.salesOrderLine.deleteMany({ where: { orderId: s.orderId } })
  await d.db.salesOrder.deleteMany({ where: { id: s.orderId } })
  await d.db.product.deleteMany({ where: { id: s.productId } })
  await d.db.warehouse.deleteMany({ where: { id: s.warehouseId } })
}

async function shipment(d: Deps, s: Seeded, qty: number, shippedAt: Date) {
  const row = await d.db.shipment.create({
    data: { orderId: s.orderId, warehouseId: s.warehouseId, status: 'SHIPPED', shippedAt, lines: { create: [{ lineId: s.lineId, productId: s.productId, qty }] } },
    select: { id: true },
  })
  return row.id
}
const application = (d: Deps, s: Seeded, shipmentId: string, externalOrderId: string | null) => d.db.wmsDespatchApplication.create({
  data: { linkId: s.linkId, scopeVersion: 1, idempotencyKey: `${s.linkId}:shipment:${shipmentId}`, shipmentIds: [shipmentId], externalOrderId },
})
const items = (d: Deps, s: Seeded, externalOrderId: string, createdAt: Date) => d.db.wmsOrderPushItem.create({
  data: { linkId: s.linkId, externalOrderId, externalItemId: `item-${externalOrderId}`, sku: `P-${s.tag}`, quantity: 5, createdAt },
})
const read = async (d: Deps, s: Seeded) => {
  const link = await d.db.wmsOrderPushLink.findUniqueOrThrow({
    where: { orderId: s.orderId },
    select: { id: true, scopeMode: true, scopeVersion: true, sentLineSkus: true, pushedAt: true, externalOrderId: true, scopeLines: { select: { scopeVersion: true, orderLineId: true, quantity: true } } },
  })
  return d.allocation.wmsSentScopeDespatched(d.db, link, s.orderId)
}
const keys = async (d: Deps, s: Seeded) => (await d.db.wmsDespatchApplication.findMany({ where: { linkId: s.linkId }, select: { idempotencyKey: true, externalOrderId: true }, orderBy: { idempotencyKey: 'asc' } }))

test('records of the current warehouse order prove the despatch; after a re-push (new warehouse order) the earlier order\'s records prove nothing', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `ep${randomUUID().slice(0, 8)}`)
  t.after(() => cleanup(d, s))
  const sh = await shipment(d, s, 5, at(2))
  await application(d, s, sh, 'wo-1')
  assert.equal(await read(d, s), true, 'precondition: wo-1 was despatched in full')
  // Sync Exceptions MISSING_IN_WMS re-push: a new warehouse order, same link, same applications.
  await d.db.wmsOrderPushLink.update({ where: { id: s.linkId }, data: { externalOrderId: 'wo-2' } })
  assert.equal(await read(d, s), false, 'the second warehouse order holds the whole order and has shipped nothing')
  // A row written before the column existed never counts either.
  await d.db.wmsDespatchApplication.updateMany({ where: { linkId: s.linkId }, data: { externalOrderId: null } })
  assert.equal(await read(d, s), false)
})

test('the writer stamps the current warehouse order, re-stamps an older row, and its repair never reaches back before the current warehouse order', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `ep${randomUUID().slice(0, 8)}`, { externalOrderId: 'wo-2' })
  t.after(() => cleanup(d, s))
  const earlier = await shipment(d, s, 2, at(2)) // shipped by wo-1 (or by hand) before wo-2 existed
  await application(d, s, earlier, 'wo-1')
  await items(d, s, 'wo-2', at(10)) // wo-2's lines were read back at +10h
  const driven = await shipment(d, s, 3, at(12))
  const repaired = await shipment(d, s, 0.0001, at(11)) // already SHIPPED within wo-2's life, record missing
  await d.ext.recordWholeOrderDespatchApplications(d.db, s.orderId, [driven], 'wo-2')
  const rows = await keys(d, s)
  assert.deepEqual(rows.map((r) => r.idempotencyKey.split(':shipment:')[1]).sort(), [driven, earlier, repaired].sort())
  assert.equal(rows.find((r) => r.idempotencyKey.endsWith(driven))?.externalOrderId, 'wo-2')
  assert.equal(rows.find((r) => r.idempotencyKey.endsWith(repaired))?.externalOrderId, 'wo-2')
  assert.equal(rows.find((r) => r.idempotencyKey.endsWith(earlier))?.externalOrderId, 'wo-1', 'a shipment from before the warehouse order is not re-claimed')
  assert.equal(await read(d, s), false, 'wo-2 shipped 3.0001 of 5')
  // Replaying the same despatch is a no-op.
  await d.ext.recordWholeOrderDespatchApplications(d.db, s.orderId, [driven], 'wo-2')
  assert.equal((await keys(d, s)).length, 3)
})

test('with no warehouse to scope by, nothing is repaired: only the driven shipments are recorded', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `ep${randomUUID().slice(0, 8)}`, { pushWarehouse: false })
  t.after(() => cleanup(d, s))
  await d.db.salesOrder.update({ where: { id: s.orderId }, data: { shipFromWarehouseId: null } })
  await items(d, s, 'wo-1', at(0))
  const stranger = await shipment(d, s, 5, new Date()) // shipped after the link row existed, so only the missing warehouse scope stops the old repair from claiming it
  const driven = await shipment(d, s, 0.5, at(4))
  await d.ext.recordWholeOrderDespatchApplications(d.db, s.orderId, [driven], 'wo-1')
  assert.deepEqual((await keys(d, s)).map((r) => r.idempotencyKey.split(':shipment:')[1]), [driven])
  assert.notEqual(stranger, driven)
})

test('the quantity the warehouse was SENT is read from the link record: a refused amendment (pushedAt bumped) and a deleted refund change nothing', { skip }, async (t) => {
  const d = await deps()
  const tag = `ep${randomUUID().slice(0, 8)}`
  const s = await seed(d, tag)
  t.after(() => cleanup(d, s))
  // 5 ordered; 2 refunded before the push, so the warehouse was sent 3.
  await d.db.wmsOrderPushLink.update({ where: { id: s.linkId }, data: { sentLineSkus: { [s.lineId]: { own: `P-${tag}`, sent: `P-${tag}`, qty: 3 } } } })
  const refund = await d.db.salesOrderRefund.create({ data: { orderId: s.orderId, totalForeign: 20, totalBase: 20, lines: { create: [{ salesOrderLineId: s.lineId, description: 'Widget', qty: 2, unitPriceBase: 10, totalBase: 20 }] } }, select: { id: true } })
  const sh = await shipment(d, s, 3, at(2))
  await application(d, s, sh, 'wo-1')
  assert.equal(await read(d, s), true, 'shipped 3 covers the 3 sent')
  // A refused (NOT_NEW) amendment only bumps pushedAt: the record is untouched, so the answer is unchanged (the old rule would now stop subtracting the refund).
  await d.db.wmsOrderPushLink.update({ where: { id: s.linkId }, data: { pushedAt: at(-24) } })
  assert.equal(await read(d, s), true)
  // The refund is deleted afterwards: the warehouse still holds a 3-unit order, so the close is not refused forever.
  await d.db.salesOrderRefund.update({ where: { id: refund.id }, data: { deletedAt: new Date() } })
  assert.equal(await read(d, s), true)
  // A record WITHOUT a quantity falls back to ordered minus refunds seen by the push, and fails closed (the refund is deleted, so 5 are owed).
  await d.db.wmsOrderPushLink.update({ where: { id: s.linkId }, data: { sentLineSkus: { [s.lineId]: { own: `P-${tag}`, sent: `P-${tag}` } } } })
  assert.equal(await read(d, s), false)
})

test('a despatch of the EARLIER warehouse order applied after the link moved to a new one records nothing against the link', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `ep${randomUUID().slice(0, 8)}`, { externalOrderId: 'wo-2' })
  t.after(() => cleanup(d, s))
  await items(d, s, 'wo-2', at(0))
  const driven = await shipment(d, s, 5, at(3))
  await d.ext.recordWholeOrderDespatchApplications(d.db, s.orderId, [driven], 'wo-1')
  assert.deepEqual(await keys(d, s), [])
  assert.equal(await read(d, s), false)
})
