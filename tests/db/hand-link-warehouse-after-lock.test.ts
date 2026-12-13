import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * A HAND-LINKED ORDER'S "ALREADY IN THE WAREHOUSE" DECISION IS TAKEN AFTER THE ORDER LOCK, AGAINST A REAL POSTGRES.
 *
 *  - an order whose create is in flight, DEAD_LETTERed or ambiguous may be in the warehouse: the operator task is raised;
 *  - RACE: the cancellation arrives while the push holds the order lock and is committing the order into the warehouse; the surface call waits for the lock and then
 *    SEES the committed link, so the task is raised (read before the lock, it saw "not in the warehouse" and raised nothing);
 *  - the same status surfaced again after the order got there raises the task once;
 *  - the one-off backfill raises the missing task for a moved row, and a second run does nothing.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

function loadEnv() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
}

async function world() {
  loadEnv()
  const { db } = await import('../../lib/db/index.ts')
  const hand = await import('../../lib/connectors/woocommerce/sync/hand-link.ts')
  const backfill = await import('../../lib/connectors/woocommerce/sync/hand-link-backfill.ts')
  return { db, hand, backfill }
}
type World = Awaited<ReturnType<typeof world>>

async function seed(w: World, tag: string, pushLink: Record<string, unknown> | null) {
  const order = await w.db.salesOrder.create({
    data: {
      orderNumber: `HL-${tag}`, status: 'PROCESSING', paidAt: new Date('2026-06-10T00:00:00Z'), customerName: 'Pat Example', customerEmail: 'pat@example.com', currency: 'GBP',
      shippingAddress: { line1: '1 Test Street', city: 'Leeds', postcode: 'LS1 1AA', country: 'GB' },
      subtotalForeign: 10, totalForeign: 10, subtotalBase: 10, totalBase: 10,
      lines: { create: [{ description: 'Widget', sku: `SKU-${tag}`, qty: 1, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10 }] },
    },
    select: { id: true },
  })
  const externalOrderId = `9${Math.floor(Math.random() * 1e8)}`
  await w.db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'woocommerce', externalOrderId, externalOrderNumber: externalOrderId, handLinked: true } })
  if (pushLink) await w.db.wmsOrderPushLink.create({ data: { orderId: order.id, connector: 'mintsoft', ...pushLink } as never })
  return { orderId: order.id, externalOrderId }
}

async function cleanup(w: World, orderId: string) {
  await w.db.wmsOperatorTask.deleteMany({ where: { orderId } })
  await w.db.shoppingSyncLog.deleteMany({ where: { entityId: orderId } })
  await w.db.wmsOrderPushLink.deleteMany({ where: { orderId } })
  await w.db.shoppingOrderLink.deleteMany({ where: { orderId } })
  await w.db.salesOrderLine.deleteMany({ where: { orderId } })
  await w.db.salesOrder.deleteMany({ where: { id: orderId } })
}

const surface = (w: World, externalOrderId: string, status = 'cancelled') => w.hand.surfaceHandLinkedWooStatusChange({ id: externalOrderId, number: externalOrderId, status })
const tasks = (w: World, orderId: string) => w.db.wmsOperatorTask.findMany({ where: { orderId } })
const openRows = (w: World, orderId: string) => w.db.shoppingSyncLog.findMany({ where: { entityId: orderId, recordKind: 'wc_hand_linked_status_change', status: 'QUARANTINED' } })

test('a create in flight, a DEAD_LETTER link and an AMBIGUOUS_CREATE link may be in the warehouse: the task is raised; a never-dispatched queue entry and no link raise none', { skip }, async (t) => {
  const w = await world()
  const cases: Array<[string, Record<string, unknown> | null, number]> = [
    ['in flight', { state: 'PENDING_CREATE', lastAttemptAt: new Date() }, 1],
    ['dead letter', { state: 'DEAD_LETTER', dispatchedCallFloor: 1 }, 1],
    ['ambiguous', { state: 'AMBIGUOUS_CREATE', dispatchedCallFloor: 1 }, 1],
    ['queued', { state: 'PENDING_CREATE' }, 0],
    ['no link', null, 0],
  ]
  for (const [name, link, expected] of cases) {
    const s = await seed(w, `${name.replace(/\W/g, '')}-${randomUUID().slice(0, 8)}`, link)
    t.after(() => cleanup(w, s.orderId))
    await surface(w, s.externalOrderId)
    const raised = await tasks(w, s.orderId)
    assert.equal(raised.length, expected, name)
    if (expected) assert.equal(raised[0]!.reason, 'HAND_LINKED_WC_CANCEL', name)
    assert.equal(((await openRows(w, s.orderId))[0]!.payload as { inWarehouse: boolean }).inWarehouse, expected === 1, name)
  }
})

test('RACE: the cancellation waits for the order lock held by the push, then sees the order committed into the warehouse and raises the task', { skip }, async (t) => {
  const w = await world()
  const s = await seed(w, `race-${randomUUID().slice(0, 8)}`, { state: 'PENDING_CREATE', lastAttemptAt: new Date() })
  t.after(() => cleanup(w, s.orderId))
  let surfaced: Promise<boolean> | null = null
  await w.db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${s.orderId} FOR UPDATE`
    surfaced = surface(w, s.externalOrderId) // blocks on the lock
    await new Promise((resolve) => setTimeout(resolve, 600))
    await tx.wmsOrderPushLink.update({ where: { orderId: s.orderId }, data: { state: 'SYNCED', externalOrderId: 'M-RACE', pushedAt: new Date() } })
  })
  assert.equal(await surfaced, true)
  const raised = await tasks(w, s.orderId)
  assert.equal(raised.length, 1, 'the warehouse task exists')
  assert.equal(raised[0]!.externalOrderId, 'M-RACE')
  assert.equal(((await openRows(w, s.orderId))[0]!.payload as { inWarehouse: boolean }).inWarehouse, true)
})

test('the same status surfaced again after the order reached the warehouse raises the task once', { skip }, async (t) => {
  const w = await world()
  const s = await seed(w, `again-${randomUUID().slice(0, 8)}`, null)
  t.after(() => cleanup(w, s.orderId))
  await surface(w, s.externalOrderId)
  assert.equal((await tasks(w, s.orderId)).length, 0)
  await w.db.wmsOrderPushLink.create({ data: { orderId: s.orderId, connector: 'mintsoft', state: 'SYNCED', externalOrderId: 'M-LATE', pushedAt: new Date() } })
  await surface(w, s.externalOrderId)
  await surface(w, s.externalOrderId)
  assert.equal((await tasks(w, s.orderId)).length, 1)
  assert.equal((await openRows(w, s.orderId)).length, 1)
})

test('the backfill fills a moved row that has no warehouse state: dry run writes nothing, apply raises the task once, a second apply does nothing', { skip }, async (t) => {
  const w = await world()
  const s = await seed(w, `bf-${randomUUID().slice(0, 8)}`, { state: 'SYNCED', externalOrderId: 'M-BF', pushedAt: new Date() })
  t.after(() => cleanup(w, s.orderId))
  const summary = 'WooCommerce order 1 was cancelled in WooCommerce, but this order is linked by hand and IMS did not cancel it. It is held from the warehouse until handled.'
  // The shape the data migration leaves: no inWarehouse key.
  await w.db.shoppingSyncLog.create({
    data: {
      connector: 'woocommerce', direction: 'FROM_CONNECTOR', status: 'QUARANTINED', entityType: 'SalesOrderHandLinkedStatus', recordKind: 'wc_hand_linked_status_change',
      entityId: s.orderId, externalId: s.externalOrderId, errorMessage: summary,
      payload: { fingerprint: JSON.stringify(['cancelled', 'cancelled']), kind: 'cancelled', differences: [summary], handLinkedStatus: 'cancelled' },
    },
  })
  const dry = await w.backfill.backfillHandLinkedWarehouseState({ apply: false })
  assert.ok(dry.orders.some((o) => o.orderId === s.orderId && o.inWarehouse))
  assert.equal((await tasks(w, s.orderId)).length, 0, 'dry run raises nothing')
  await w.backfill.backfillHandLinkedWarehouseState({ apply: true })
  const raised = await tasks(w, s.orderId)
  assert.equal(raised.length, 1)
  assert.equal(raised[0]!.reason, 'HAND_LINKED_WC_CANCEL')
  assert.equal(((await openRows(w, s.orderId))[0]!.payload as { inWarehouse: boolean }).inWarehouse, true)
  await w.backfill.backfillHandLinkedWarehouseState({ apply: true })
  assert.equal((await tasks(w, s.orderId)).length, 1, 'a second run raises nothing')
})
