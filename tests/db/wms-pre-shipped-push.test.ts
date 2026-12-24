import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * UNITS SHIPPED OUTSIDE THE WAREHOUSE ARE NOT PUSHED TO IT AGAIN (a real database).
 *
 * The whole-order push used to send ordered minus refunded, so a unit a person had already shipped by hand could ship a second time from the warehouse. The
 * quantity sent is now net of those units on create and on an applied amendment, the link's sent-line record carries that quantity (so the no-refund close's
 * despatch cover stays consistent), and a split-warehouse part is net of what shipped from its own warehouse. No warehouse is contacted. Fixtures are unique
 * per run and removed afterwards.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/wms-pre-shipped-push.test.ts would have been skipped.')
}

async function deps() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, sweep, allocation, loader, pre] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/domain/wms/order-push-sweep.ts'),
    import('../../lib/domain/sales/allocation-service.ts'),
    import('../../lib/domain/wms/mixed-scope-loader.ts'),
    import('../../lib/domain/wms/pre-shipped.ts'),
  ])
  return { db, sweep, allocation, loader, pre }
}
type Deps = Awaited<ReturnType<typeof deps>>

const T0 = new Date('2026-11-01T10:00:00Z')
const at = (hours: number) => new Date(T0.getTime() + hours * 3_600_000)

async function seed(d: Deps, tag: string) {
  const warehouse = await d.db.warehouse.create({ data: { code: tag, name: `${tag} wh`, type: 'STANDARD' }, select: { id: true } })
  const other = await d.db.warehouse.create({ data: { code: `${tag}-o`, name: `${tag} other`, type: 'STANDARD' }, select: { id: true } })
  const product = await d.db.product.create({ data: { sku: `P-${tag}`, name: `Widget ${tag}` }, select: { id: true } })
  const product2 = await d.db.product.create({ data: { sku: `Q-${tag}`, name: `Gadget ${tag}` }, select: { id: true } })
  const order = await d.db.salesOrder.create({
    data: {
      orderNumber: `PS-${tag}`, status: 'PROCESSING', paidAt: T0, shipFromWarehouseId: warehouse.id, customerName: 'Pat Example', customerEmail: 'pat@example.com', currency: 'GBP',
      shippingAddress: { line1: '1 Test Street', city: 'Leeds', postcode: 'LS1 1AA', country: 'GB' }, subtotalForeign: 70, totalForeign: 70, subtotalBase: 70, totalBase: 70,
      lines: { create: [
        { description: 'Widget', sku: `P-${tag}`, productId: product.id, qty: 5, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 50, totalBase: 50 },
        { description: 'Gadget', sku: `Q-${tag}`, productId: product2.id, qty: 2, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 20, totalBase: 20 },
      ] },
    },
    select: { id: true, lines: { select: { id: true, sku: true }, orderBy: { sku: 'asc' } } },
  })
  const [line1, line2] = [order.lines.find((l) => l.sku === `P-${tag}`)!.id, order.lines.find((l) => l.sku === `Q-${tag}`)!.id]
  return { tag, warehouseId: warehouse.id, otherId: other.id, productId: product.id, product2Id: product2.id, orderId: order.id, line1, line2, linkId: null as string | null }
}
type Seeded = Awaited<ReturnType<typeof seed>>

async function cleanup(d: Deps, s: Seeded) {
  await d.db.wmsDespatchApplication.deleteMany({ where: { link: { orderId: s.orderId } } })
  await d.db.wmsOrderPushLink.deleteMany({ where: { orderId: s.orderId } })
  await d.db.orderAllocation.deleteMany({ where: { orderId: s.orderId } })
  await d.db.shipment.deleteMany({ where: { orderId: s.orderId } })
  await d.db.stockMovement.deleteMany({ where: { referenceType: 'SalesOrderRefund', referenceId: { in: (await d.db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })).map((r) => r.id) } } })
  await d.db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: s.orderId } } })
  await d.db.salesOrderRefund.deleteMany({ where: { orderId: s.orderId } })
  await d.db.salesOrderLine.deleteMany({ where: { orderId: s.orderId } })
  await d.db.salesOrder.deleteMany({ where: { id: s.orderId } })
  await d.db.product.deleteMany({ where: { id: { in: [s.productId, s.product2Id] } } })
  await d.db.warehouse.deleteMany({ where: { id: { in: [s.warehouseId, s.otherId] } } })
}

const shipLine = (d: Deps, s: Seeded, lineId: string, productId: string, qty: number, shippedAt: Date, warehouseId = s.warehouseId) => d.db.shipment.create({
  data: { orderId: s.orderId, warehouseId, status: 'SHIPPED', shippedAt, lines: { create: [{ lineId, productId, qty }] } },
  select: { id: true },
})
const makeLink = async (d: Deps, s: Seeded, data: Record<string, unknown>) => {
  const link = await d.db.wmsOrderPushLink.create({ data: { orderId: s.orderId, connector: 'mintsoft', state: 'SYNCED', ...data } as never, select: { id: true } })
  s.linkId = link.id
  return link.id
}
const reload = (d: Deps, s: Seeded, forAmendment: boolean) => d.sweep.createPrismaWmsOrderPushPort().reloadOrderForPush!(s.orderId, undefined, 'mintsoft', forAmendment) as Promise<Record<string, unknown>>
const orderFor = async (d: Deps, s: Seeded, forAmendment: boolean) => ({ ...(await reload(d, s, forAmendment)), shipFromWarehouseId: s.warehouseId }) as never

test('create: a shipment of 2 of 5 made by hand before the push is subtracted: the payload sends 3 and the link record says 3', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `ps${randomUUID().slice(0, 8)}`)
  t.after(() => cleanup(d, s))
  await shipLine(d, s, s.line1, s.productId, 2, at(1))
  const order = await orderFor(d, s, false)
  const input = d.sweep.buildPushInput(order, '301')
  assert.deepEqual(input.lines.map((l) => [l.sku, l.quantity]), [[`P-${s.tag}`, 3], [`Q-${s.tag}`, 2]])
  assert.equal(input.lines[0]!.unitPriceExVat, 10, 'the price stays per ORIGINAL unit')
  assert.deepEqual(d.sweep.sentLineSkusOf(order), {
    [s.line1]: { own: `P-${s.tag}`, sent: `P-${s.tag}`, qty: 3 },
    [s.line2]: { own: `Q-${s.tag}`, sent: `Q-${s.tag}`, qty: 2 },
  })
})

test('create: a line shipped in full is left out, refunds add to the shipped units, and an order with every unit shipped builds nothing', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `ps${randomUUID().slice(0, 8)}`)
  t.after(() => cleanup(d, s))
  await shipLine(d, s, s.line2, s.product2Id, 2, at(1))
  assert.deepEqual(d.sweep.buildPushInput(await orderFor(d, s, false), '301').lines.map((l) => [l.sku, l.quantity]), [[`P-${s.tag}`, 5]])
  await d.db.salesOrderRefund.create({ data: { orderId: s.orderId, totalForeign: 10, totalBase: 10, lines: { create: [{ salesOrderLineId: s.line1, description: 'Widget', qty: 1, unitPriceBase: 10, totalBase: 10 }] } } })
  await shipLine(d, s, s.line1, s.productId, 2, at(2))
  assert.deepEqual(d.sweep.buildPushInput(await orderFor(d, s, false), '301').lines.map((l) => [l.sku, l.quantity]), [[`P-${s.tag}`, 2]], '5 ordered, 1 refunded, 2 shipped')
  await shipLine(d, s, s.line1, s.productId, 2, at(3))
  const all = await orderFor(d, s, false)
  assert.throws(() => d.sweep.buildPushInput(all, '301'), /already shipped outside the warehouse/)
})

test('amend: the CURRENT warehouse order\'s despatch is not subtracted; hand shipments are, before or after the last send (a refused amendment moves pushedAt)', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `ps${randomUUID().slice(0, 8)}`)
  t.after(() => cleanup(d, s))
  const linkId = await makeLink(d, s, { externalOrderId: 'wo-2', pushedAt: at(10) })
  await shipLine(d, s, s.line1, s.productId, 2, at(1)) // by hand before the send
  const driven = await shipLine(d, s, s.line1, s.productId, 1, at(5)) // the warehouse's own despatch
  await d.db.wmsDespatchApplication.create({ data: { linkId, scopeVersion: 0, idempotencyKey: `${linkId}:shipment:${driven.id}`, shipmentIds: [driven.id], externalOrderId: 'wo-2' } })
  await shipLine(d, s, s.line1, s.productId, 1, at(20)) // by hand after the last send: counted (no time bound for a whole-order link)
  const earlier = await shipLine(d, s, s.line2, s.product2Id, 1, at(2)) // an EARLIER warehouse order's despatch still counts as shipped
  await d.db.wmsDespatchApplication.create({ data: { linkId, scopeVersion: 0, idempotencyKey: `${linkId}:shipment:${earlier.id}`, shipmentIds: [earlier.id], externalOrderId: 'wo-1' } })
  const order = await orderFor(d, s, true)
  assert.deepEqual(d.sweep.buildPushInput(order, '301').lines.map((l) => [l.sku, l.quantity]), [[`P-${s.tag}`, 2], [`Q-${s.tag}`, 1]])
  assert.deepEqual(d.sweep.sentLineSkusOf(order), {
    [s.line1]: { own: `P-${s.tag}`, sent: `P-${s.tag}`, qty: 2 },
    [s.line2]: { own: `Q-${s.tag}`, sent: `Q-${s.tag}`, qty: 1 },
  })
})

test('close cover: the record written with the net quantity is covered by the warehouse\'s despatch of exactly that quantity (and the old gross record would never be)', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `ps${randomUUID().slice(0, 8)}`)
  t.after(() => cleanup(d, s))
  await shipLine(d, s, s.line1, s.productId, 2, at(1)) // by hand, before the push
  await shipLine(d, s, s.line2, s.product2Id, 2, at(1)) // the other line fully shipped by hand
  const order = await orderFor(d, s, false)
  const record = d.sweep.sentLineSkusOf(order)
  assert.deepEqual(Object.keys(record), [s.line1], 'the fully shipped line is not sent')
  const linkId = await makeLink(d, s, { externalOrderId: 'wo-1', pushedAt: at(2), sentLineSkus: record })
  const driven = await shipLine(d, s, s.line1, s.productId, 3, at(30)) // what the warehouse was sent
  await d.db.wmsDespatchApplication.create({ data: { linkId, scopeVersion: 0, idempotencyKey: `${linkId}:shipment:${driven.id}`, shipmentIds: [driven.id], externalOrderId: 'wo-1' } })
  const link = await d.db.wmsOrderPushLink.findUniqueOrThrow({ where: { orderId: s.orderId }, select: { id: true, scopeMode: true, scopeVersion: true, sentLineSkus: true, pushedAt: true, externalOrderId: true, scopeLines: { select: { scopeVersion: true, orderLineId: true, quantity: true } } } })
  assert.equal(await d.allocation.wmsSentScopeDespatched(d.db, link, s.orderId), true)
  // A despatch short of what was sent still refuses the close.
  await d.db.shipmentLine.updateMany({ where: { shipmentId: driven.id }, data: { qty: 2 } })
  assert.equal(await d.allocation.wmsSentScopeDespatched(d.db, link, s.orderId), false)
})

test('split warehouse: the part is net of what was shipped by hand from the warehouse it serves, not of what the other warehouse shipped', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `ps${randomUUID().slice(0, 8)}`)
  t.after(() => cleanup(d, s))
  const alloc = (lineId: string, productId: string, warehouseId: string, qty: number) => d.db.orderAllocation.create({ data: { orderId: s.orderId, lineId, productId, warehouseId, qty } })
  await alloc(s.line1, s.productId, s.warehouseId, 3)
  await alloc(s.line1, s.productId, s.otherId, 2)
  await alloc(s.line2, s.product2Id, s.warehouseId, 2)
  const part = async () => {
    const scope = await d.loader.loadMixedScopeForOrder(d.db, s.orderId, s.warehouseId)
    assert.equal(scope?.mode, 'MIXED')
    return scope?.mode === 'MIXED' ? scope.lines.map((l) => [l.lineId === s.line1 ? 'l1' : 'l2', l.quantity]) : null
  }
  await shipLine(d, s, s.line1, s.productId, 2, at(1), s.otherId) // the other warehouse's own part
  assert.deepEqual(await part(), [['l1', 3], ['l2', 2]])
  await shipLine(d, s, s.line1, s.productId, 1, at(2)) // by hand from the warehouse this link serves
  assert.deepEqual(await part(), [['l1', 2], ['l2', 2]])
})

test('split warehouse: units shipped by hand, returned and refunded are not sent again (gross refunds against net shipped units)', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `ps${randomUUID().slice(0, 8)}`)
  t.after(async () => { await d.db.stockMovement.deleteMany({ where: { productId: s.productId } }); await cleanup(d, s) })
  const alloc = (lineId: string, productId: string, warehouseId: string, qty: number) => d.db.orderAllocation.create({ data: { orderId: s.orderId, lineId, productId, warehouseId, qty } })
  await alloc(s.line1, s.productId, s.warehouseId, 5)
  await alloc(s.line2, s.product2Id, s.otherId, 2)
  await shipLine(d, s, s.line1, s.productId, 2, at(1)) // by hand from the warehouse this link serves
  const refund = await d.db.salesOrderRefund.create({
    data: { orderId: s.orderId, totalForeign: 20, totalBase: 20, returnWarehouseId: s.warehouseId, lines: { create: [{ salesOrderLineId: s.line1, productId: s.productId, description: 'Widget', qty: 2, unitPriceBase: 10, totalBase: 20 }] } },
    select: { id: true },
  })
  await d.db.stockMovement.create({ data: { type: 'RETURN_INBOUND', productId: s.productId, toWarehouseId: s.warehouseId, qty: 2, referenceType: 'SalesOrderRefund', referenceId: refund.id } as never })
  const scope = await d.loader.loadMixedScopeForOrder(d.db, s.orderId, s.warehouseId)
  assert.deepEqual(scope?.mode === 'MIXED' ? scope.lines.map((l) => [l.lineId, l.quantity]) : null, [[s.line1, 3]], 'the customer is owed 3, not 5')
})

test('unreadable shipped units fail closed: a shipment line whose good the line is not made of refuses the build, and the split read throws', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `ps${randomUUID().slice(0, 8)}`)
  t.after(() => cleanup(d, s))
  await shipLine(d, s, s.line1, s.product2Id, 1, at(1)) // a Gadget on the Widget line
  const order = await orderFor(d, s, false)
  assert.throws(() => d.sweep.buildPushInput(order, '301'), /could not be counted/)
  await d.db.orderAllocation.create({ data: { orderId: s.orderId, lineId: s.line1, productId: s.productId, warehouseId: s.warehouseId, qty: 4 } })
  await d.db.orderAllocation.create({ data: { orderId: s.orderId, lineId: s.line1, productId: s.productId, warehouseId: s.otherId, qty: 1 } })
  await d.db.orderAllocation.create({ data: { orderId: s.orderId, lineId: s.line2, productId: s.product2Id, warehouseId: s.warehouseId, qty: 2 } })
  await assert.rejects(() => d.loader.loadMixedScopeForOrder(d.db, s.orderId, s.warehouseId), /could not be counted/)
})

test('split warehouse: a retried partly applied despatch (the warehouse\'s own shipment, no record yet, pushedAt bumped since) is not subtracted as a hand shipment; a hand shipment before the warehouse order was read back is', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `ps${randomUUID().slice(0, 8)}`)
  t.after(() => cleanup(d, s))
  await d.db.orderAllocation.create({ data: { orderId: s.orderId, lineId: s.line1, productId: s.productId, warehouseId: s.warehouseId, qty: 3 } })
  await d.db.orderAllocation.create({ data: { orderId: s.orderId, lineId: s.line1, productId: s.productId, warehouseId: s.otherId, qty: 2 } })
  await d.db.orderAllocation.create({ data: { orderId: s.orderId, lineId: s.line2, productId: s.product2Id, warehouseId: s.warehouseId, qty: 2 } })
  const linkId = await makeLink(d, s, { externalOrderId: 'wo-1', scopeMode: 'MIXED', scopeVersion: 1, pushWarehouseId: s.warehouseId, pushedAt: at(50) })
  await d.db.wmsOrderPushItem.create({ data: { linkId, externalOrderId: 'wo-1', externalItemId: 'i1', sku: `P-${s.tag}`, quantity: 3, createdAt: at(5) } })
  await shipLine(d, s, s.line1, s.productId, 1, at(2)) // by hand, before the warehouse order was read back
  await shipLine(d, s, s.line1, s.productId, 2, at(10)) // the warehouse's own despatch, applied but its record not written
  const scope = await d.loader.loadMixedScopeForOrder(d.db, s.orderId, s.warehouseId)
  assert.equal(scope?.mode, 'MIXED')
  assert.deepEqual(scope?.mode === 'MIXED' && scope.lines.map((l) => [l.lineId === s.line1 ? 'l1' : 'l2', l.quantity]), [['l1', 2], ['l2', 2]])
})

test('returned units: ordered 5, 2 shipped by hand, both returned and refunded, the push sends 3; a refund with no return, or only one unit back, leaves the rest counted as shipped', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `ps${randomUUID().slice(0, 8)}`)
  t.after(() => cleanup(d, s))
  await shipLine(d, s, s.line1, s.productId, 2, at(1))
  const refund = (returnWarehouseId: string | null, qty: number) => d.db.salesOrderRefund.create({
    data: { orderId: s.orderId, totalForeign: 10 * qty, totalBase: 10 * qty, returnWarehouseId, lines: { create: [{ salesOrderLineId: s.line1, productId: s.productId, description: 'Widget', qty, unitPriceBase: 10, totalBase: 10 * qty }] } },
    select: { id: true },
  })
  const back = (refundId: string, qty: number) => d.db.stockMovement.create({ data: { type: 'RETURN_INBOUND', productId: s.productId, toWarehouseId: s.warehouseId, qty, referenceType: 'SalesOrderRefund', referenceId: refundId } as never })
  const sent = async () => { const order = await orderFor(d, s, false); return [d.sweep.buildPushInput(order, '301').lines[0]!.quantity, d.sweep.sentLineSkusOf(order)[s.line1]!.qty] }
  // a cancellation (no return warehouse): 5 - 1 refunded - 2 shipped
  const cancelled = await refund(null, 1)
  assert.deepEqual(await sent(), [2, 2])
  await d.db.salesOrderRefundLine.deleteMany({ where: { refundId: cancelled.id } }); await d.db.salesOrderRefund.delete({ where: { id: cancelled.id } })
  // both shipped units came back and were refunded: 5 - 2 refunded - 0 shipped
  const returned = await refund(s.warehouseId, 2)
  await back(returned.id, 2)
  assert.deepEqual(await sent(), [3, 3])
  // only one of them has a return movement: 5 - 2 refunded - 1 shipped
  await d.db.stockMovement.deleteMany({ where: { referenceId: returned.id } })
  await back(returned.id, 1)
  assert.deepEqual(await sent(), [2, 2])
  // a restock whose return is not recorded yet cannot be told: fail closed
  await d.db.salesOrderRefund.update({ where: { id: returned.id }, data: { accountingRetryRequired: true } })
  const unreadable = await orderFor(d, s, false)
  assert.throws(() => d.sweep.buildPushInput(unreadable, '301'), /could not be counted/)
})

test('returned units: a return movement with no refund behind it, and a refund with no return, bring nothing back: the 2 shipped by hand stay counted and the push sends 3', { skip }, async (t) => {
  const d = await deps()
  const s = await seed(d, `ps${randomUUID().slice(0, 8)}`)
  t.after(async () => { await d.db.stockMovement.deleteMany({ where: { referenceId: `none-${s.tag}` } }); await cleanup(d, s) })
  await shipLine(d, s, s.line1, s.productId, 2, at(1))
  // returned but not refunded: stock came back against a refund that does not exist
  await d.db.stockMovement.create({ data: { type: 'RETURN_INBOUND', productId: s.productId, toWarehouseId: s.warehouseId, qty: 2, referenceType: 'SalesOrderRefund', referenceId: `none-${s.tag}` } as never })
  const order = await orderFor(d, s, false)
  assert.equal(d.sweep.buildPushInput(order, '301').lines.find((l) => l.sku === `P-${s.tag}`)!.quantity, 3)
  // refunded without a return (no return warehouse): 5 - 2 refunded - 2 shipped
  await d.db.salesOrderRefund.create({ data: { orderId: s.orderId, totalForeign: 20, totalBase: 20, lines: { create: [{ salesOrderLineId: s.line1, productId: s.productId, description: 'Widget', qty: 2, unitPriceBase: 10, totalBase: 20 }] } } })
  const refunded = await orderFor(d, s, false)
  assert.equal(d.sweep.buildPushInput(refunded, '301').lines.find((l) => l.sku === `P-${s.tag}`)!.quantity, 1)
})

test('despatch quantity check: units shipped by hand before the last send are not the warehouse\'s (ordered 5, 2 by hand, the warehouse holds and despatches 3); one shipped after the last send, and the warehouse order\'s own despatch, still count', { skip }, async (t) => {
  const d = await deps()
  const { findDespatchQuantityMismatch } = await import('../../lib/fulfillment/despatch-quantity-check.ts')
  const s = await seed(d, `ps${randomUUID().slice(0, 8)}`)
  t.after(() => cleanup(d, s))
  const linkId = await makeLink(d, s, { externalOrderId: 'wo-1', pushedAt: at(10) })
  await shipLine(d, s, s.line1, s.productId, 2, at(1)) // by hand before the send
  await d.db.shipment.create({ data: { orderId: s.orderId, warehouseId: s.warehouseId, status: 'PACKED', lines: { create: [{ lineId: s.line1, productId: s.productId, qty: 3 }] } } })
  const ask = (qty: number) => findDespatchQuantityMismatch({ orderId: s.orderId, wmsWarehouseId: s.warehouseId, wmsQuantities: [{ sku: `P-${s.tag}`, qty }] }, d.db)
  assert.deepEqual(await ask(3), { status: 'MATCH' })
  assert.deepEqual(await ask(5), { status: 'MISMATCH', mismatches: [{ sku: `P-${s.tag}`, wmsQty: 5, imsQty: 3 }] })
  // by hand AFTER the last send: the warehouse order may still hold it, so it stays counted (3 pending + 1)
  await shipLine(d, s, s.line1, s.productId, 1, at(20))
  assert.deepEqual(await ask(3), { status: 'MISMATCH', mismatches: [{ sku: `P-${s.tag}`, wmsQty: 3, imsQty: 4 }] })
  // a shipment the warehouse order's own despatch applied is the warehouse's: counted, never excluded as a hand shipment
  const driven = await shipLine(d, s, s.line1, s.productId, 1, at(5))
  await d.db.wmsDespatchApplication.create({ data: { linkId, scopeVersion: 0, idempotencyKey: `${linkId}:shipment:${driven.id}`, shipmentIds: [driven.id], externalOrderId: 'wo-1' } })
  assert.deepEqual(await ask(5), { status: 'MATCH' })
})
