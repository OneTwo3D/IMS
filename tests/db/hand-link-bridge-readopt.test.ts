import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * (follow-ups) A HAND-LINKED ORDER'S "ALREADY IN THE WAREHOUSE" DECISION IS TAKEN AFTER THE ORDER LOCK, AGAINST A REAL POSTGRES.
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
  const bridge = await import('../../lib/connectors/mintsoft/legacy-bridge-import/ports.ts')
  const sweep = await import('../../lib/domain/wms/order-push-sweep.ts')
  return { db, hand, backfill, bridge, sweep }
}
type World = Awaited<ReturnType<typeof world>>

async function seed(w: World, tag: string, pushLink: Record<string, unknown> | null) {
  const order = await w.db.salesOrder.create({
    data: {
      orderNumber: `HF-${tag}`, status: 'PROCESSING', paidAt: new Date('2026-06-10T00:00:00Z'), customerName: 'Pat Example', customerEmail: 'pat@example.com', currency: 'GBP',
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
  await w.db.activityLog.deleteMany({ where: { entityId: orderId } })
  await w.db.wmsOrderPushLink.deleteMany({ where: { orderId } })
  await w.db.shoppingOrderLink.deleteMany({ where: { orderId } })
  await w.db.salesOrderLine.deleteMany({ where: { orderId } })
  await w.db.salesOrder.deleteMany({ where: { id: orderId } })
}

const surface = (w: World, externalOrderId: string, status = 'cancelled', extra: Record<string, unknown> = {}) => w.hand.surfaceHandLinkedWooStatusChange({ id: externalOrderId, number: externalOrderId, status, ...extra })
const tasks = (w: World, orderId: string) => w.db.wmsOperatorTask.findMany({ where: { orderId } })
const openRows = (w: World, orderId: string) => w.db.shoppingSyncLog.findMany({ where: { entityId: orderId, recordKind: 'wc_hand_linked_status_change', status: 'QUARANTINED' } })
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('M1: the legacy bridge adopting a Mintsoft order for a hand-linked order that was cancelled while it had no push link raises the warehouse task with the real order id, in the same transaction, without touching the row time', { skip }, async (t) => {
  const w = await world()
  for (const [name, existing] of [['create', null], ['adopt placeholder', { state: 'PENDING_CREATE' }]] as const) {
    const s = await seed(w, `br-${name.replace(/\W/g, '')}-${randomUUID().slice(0, 8)}`, existing)
    t.after(() => cleanup(w, s.orderId))
    await surface(w, s.externalOrderId)
    assert.equal((await tasks(w, s.orderId)).length, 0, `${name}: no link yet, nothing in the warehouse`)
    const before = (await openRows(w, s.orderId))[0]!
    assert.equal((before.payload as { inWarehouse: boolean }).inWarehouse, false)
    await sleep(30)
    const outcome = await w.bridge.createLegacyImportPorts({ connector: 'mintsoft' }).writeLink({
      orderId: s.orderId, connector: 'mintsoft', shipFromWarehouseId: null, now: new Date(),
      desired: { kind: 'link', state: 'SYNCED', externalOrderId: 'M-BRIDGE', externalOrderNumber: 'M-BRIDGE-N', lastError: null },
    })
    assert.equal(outcome, existing ? 'adopted' : 'created', name)
    const raised = await tasks(w, s.orderId)
    assert.equal(raised.length, 1, `${name}: the task is raised`)
    assert.equal(raised[0]!.reason, 'HAND_LINKED_WC_CANCEL')
    assert.equal(raised[0]!.externalOrderId, 'M-BRIDGE')
    assert.match(raised[0]!.queryText, /M-BRIDGE-N/)
    const after = (await openRows(w, s.orderId))[0]!
    assert.equal((after.payload as { inWarehouse: boolean }).inWarehouse, true)
    assert.equal(after.createdAt.getTime(), before.createdAt.getTime(), 'the arrival time is kept')
    // Idempotent: the same status arriving again raises nothing more.
    await surface(w, s.externalOrderId)
    assert.equal((await tasks(w, s.orderId)).length, 1)
  }
})

test('M1 control: adopting an order with no open hand-linked row raises nothing', { skip }, async (t) => {
  const w = await world()
  const plain = await seed(w, `brc-${randomUUID().slice(0, 8)}`, null)
  t.after(() => cleanup(w, plain.orderId))
  await w.bridge.createLegacyImportPorts({ connector: 'mintsoft' }).writeLink({ orderId: plain.orderId, connector: 'mintsoft', shipFromWarehouseId: null, now: new Date(), desired: { kind: 'link', state: 'SYNCED', externalOrderId: 'M-C1', externalOrderNumber: null, lastError: null } })
  assert.equal((await tasks(w, plain.orderId)).length, 0)
})

const bridgeLink = (w: World, orderId: string, desired: Record<string, unknown>) => w.bridge.createLegacyImportPorts({ connector: 'mintsoft' }).writeLink({ orderId, connector: 'mintsoft', shipFromWarehouseId: null, now: new Date(), desired: desired as never })
const synced = { kind: 'link', state: 'SYNCED', externalOrderId: 'M-U1', externalOrderNumber: 'M-U1-N', lastError: null }

test('M1 (follow-up): adopting a Mintsoft order for an order with an open "not verified" hold rewrites the row to in-the-warehouse and raises the check-it task with the real id, keeping the arrival time', { skip }, async (t) => {
  const w = await world()
  for (const [name, existing] of [['create', null], ['adopt placeholder', { state: 'PENDING_CREATE' }]] as const) {
    const s = await seed(w, `bru-${name.replace(/\W/g, '')}-${randomUUID().slice(0, 8)}`, existing)
    t.after(() => cleanup(w, s.orderId))
    await w.db.$transaction((tx) => w.hand.writeHandLinkedStatusRow(tx, { orderId: s.orderId, externalOrderId: s.externalOrderId, label: 'WooCommerce order X', kind: 'unverified', status: 'unverified' }))
    const before = (await openRows(w, s.orderId))[0]!
    assert.equal((before.payload as { inWarehouse: boolean }).inWarehouse, false)
    assert.match(before.errorMessage ?? '', /held from the warehouse/)
    await sleep(30)
    await bridgeLink(w, s.orderId, synced)
    const raised = await tasks(w, s.orderId)
    assert.equal(raised.length, 1, name)
    assert.equal(raised[0]!.reason, 'HAND_LINKED_WC_CANCEL')
    assert.equal(raised[0]!.externalOrderId, 'M-U1')
    assert.match(raised[0]!.queryText, /M-U1-N/)
    assert.match(raised[0]!.queryText, /Check the order in WooCommerce/)
    const after = (await openRows(w, s.orderId))[0]!
    assert.equal((after.payload as { inWarehouse: boolean }).inWarehouse, true)
    assert.match(after.errorMessage ?? '', /IN THE WAREHOUSE \(status not verified\)/)
    assert.doesNotMatch(after.errorMessage ?? '', /held from the warehouse/)
    assert.equal(after.createdAt.getTime(), before.createdAt.getTime())
    assert.equal(((await tasks(w, s.orderId))).length, 1, 'once')
  }
})

test('L2: a bridge link in state CANCELLED raises no task; a DEAD_LETTER link raises one that says to search by the order reference', { skip }, async (t) => {
  const w = await world()
  const cancelled = await seed(w, `l2c-${randomUUID().slice(0, 8)}`, null)
  t.after(() => cleanup(w, cancelled.orderId))
  await surface(w, cancelled.externalOrderId)
  await bridgeLink(w, cancelled.orderId, { ...synced, state: 'CANCELLED' })
  assert.equal((await tasks(w, cancelled.orderId)).length, 0, 'nothing left to stop')
  const dead = await seed(w, `l2d-${randomUUID().slice(0, 8)}`, null)
  t.after(() => cleanup(w, dead.orderId))
  await surface(w, dead.externalOrderId)
  await bridgeLink(w, dead.orderId, { kind: 'dead-letter', attempts: 3, lastError: 'legacy sync failed' })
  const raised = await tasks(w, dead.orderId)
  assert.equal(raised.length, 1)
  assert.match(raised[0]!.queryText, /search the warehouse system by the order reference/)
  assert.match(raised[0]!.queryText, /outcome IMS never saw/)
})

test('L3: a hold the operator already marked handled while the order was not in the warehouse raises the task when the bridge adopts the order, once', { skip }, async (t) => {
  const w = await world()
  const s = await seed(w, `l3-${randomUUID().slice(0, 8)}`, null)
  t.after(() => cleanup(w, s.orderId))
  await surface(w, s.externalOrderId)
  await w.db.shoppingSyncLog.updateMany({ where: { entityId: s.orderId, recordKind: 'wc_hand_linked_status_change' }, data: { status: 'SYNCED' } })
  assert.equal((await openRows(w, s.orderId)).length, 0)
  await bridgeLink(w, s.orderId, synced)
  const raised = await tasks(w, s.orderId)
  assert.equal(raised.length, 1)
  assert.equal(raised[0]!.externalOrderId, 'M-U1')
  assert.match(raised[0]!.queryText, /marked handled while the order was not in the warehouse/)
  const row = (await w.db.shoppingSyncLog.findMany({ where: { entityId: s.orderId, recordKind: 'wc_hand_linked_status_change' } }))[0]!
  assert.equal(row.status, 'SYNCED')
  assert.equal((row.payload as { inWarehouse: boolean }).inWarehouse, true)
  assert.equal((await w.db.$transaction((tx) => w.hand.resurfaceHandLinkedHoldAfterLinkWrite(tx, s.orderId))), false, 'a second resurface raises nothing')
  assert.equal((await tasks(w, s.orderId)).length, 1)
})

test('L4: a re-surface that replaces the row (fingerprint differs) carries the old arrival time', { skip }, async (t) => {
  const w = await world()
  const s = await seed(w, `l4-${randomUUID().slice(0, 8)}`, { state: 'SYNCED', externalOrderId: 'M-L4', pushedAt: new Date() })
  t.after(() => cleanup(w, s.orderId))
  const arrived = new Date('2026-12-01T10:00:00Z')
  await w.db.shoppingSyncLog.create({
    data: {
      connector: 'woocommerce', direction: 'FROM_CONNECTOR', status: 'QUARANTINED', entityType: 'SalesOrderHandLinkedStatus', recordKind: 'wc_hand_linked_status_change',
      entityId: s.orderId, externalId: s.externalOrderId, errorMessage: 'WooCommerce order 1 was cancelled in WooCommerce, but this order is linked by hand.', createdAt: arrived,
      payload: { fingerprint: 'legacy-shape', kind: 'cancelled', differences: [], handLinkedStatus: 'cancelled' },
    },
  })
  await w.db.$transaction((tx) => w.hand.writeHandLinkedStatusRow(tx, { orderId: s.orderId, externalOrderId: s.externalOrderId, label: 'WooCommerce order 1', kind: 'cancelled', status: 'cancelled', keepCreatedAt: true }))
  const rows = await openRows(w, s.orderId)
  assert.equal(rows.length, 1)
  assert.equal((rows[0]!.payload as { fingerprint: string }).fingerprint, JSON.stringify(['cancelled', 'cancelled']), 'the row was replaced')
  assert.equal(rows[0]!.createdAt.getTime(), arrived.getTime())
})

test('L1: the push sweep recording the real warehouse id points the in-flight task at it, without a redelivery', { skip }, async (t) => {
  const w = await world()
  const s = await seed(w, `l1-${randomUUID().slice(0, 8)}`, { state: 'PENDING_CREATE', lastAttemptAt: new Date() })
  t.after(() => cleanup(w, s.orderId))
  await surface(w, s.externalOrderId)
  const placeholder = await tasks(w, s.orderId)
  assert.equal(placeholder.length, 1)
  assert.equal(placeholder[0]!.externalOrderId, s.orderId)
  const port = w.sweep.createPrismaWmsOrderPushPort()
  const link = { connector: 'mintsoft', externalOrderId: 'M-LANDED', externalOrderNumber: 'M-LANDED-N', state: 'SYNCED', attempts: 0, pushedAt: new Date(), lastAttemptAt: new Date() } as never
  await port.upsertCreatedLinkWithItems!(s.orderId, link, link, 'M-LANDED', null)
  const healed = await tasks(w, s.orderId)
  assert.equal(healed.length, 1)
  assert.equal(healed[0]!.externalOrderId, 'M-LANDED')
  assert.match(healed[0]!.queryText, /M-LANDED-N/)
  assert.doesNotMatch(healed[0]!.queryText, /not yet known/)
})

for (const [label, claimFirst] of [['claim wins the lock', true], ['cancel wins the lock', false]] as const) {
  test(`L7 race: the real claimForCreate against a cancellation, ${label}`, { skip }, async (t) => {
    const w = await world()
    const s = await seed(w, `race-${claimFirst ? 'c' : 'x'}-${randomUUID().slice(0, 8)}`, null)
    t.after(() => cleanup(w, s.orderId))
    const port = w.sweep.createPrismaWmsOrderPushPort()
    let claim: Promise<string> | null = null
    let cancel: Promise<boolean> | null = null
    const startClaim = () => { claim = port.claimForCreate(s.orderId, 'mintsoft', new Date()) as Promise<string> }
    const startCancel = () => { cancel = surface(w, s.externalOrderId) }
    // Hold the order lock so both contenders queue on it, started in a known order (Postgres grants a row lock in arrival order).
    await w.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${s.orderId} FOR UPDATE`
      if (claimFirst) { startClaim(); await sleep(500); startCancel() } else { startCancel(); await sleep(500); startClaim() }
      await sleep(500)
    }, { timeout: 20_000 })
    const claimResult = await claim!
    await cancel!
    const link = await w.db.wmsOrderPushLink.findUnique({ where: { orderId: s.orderId } })
    const raised = await tasks(w, s.orderId)
    if (claimFirst) {
      assert.equal(claimResult, 'CLAIMED')
      assert.ok(link?.lastAttemptAt, 'the claim stamped the link')
      assert.equal(raised.length, 1, 'the cancel then saw the stamped claim and raised the task')
      assert.equal(raised[0]!.reason, 'HAND_LINKED_WC_CANCEL')
      // L4: the warehouse id is not known yet. The task says so and does not pass the IMS id off as a warehouse order.
      assert.match(raised[0]!.queryText, /not yet known/)
      assert.doesNotMatch(raised[0]!.queryText, new RegExp(`warehouse order ${s.orderId}`))
      assert.equal(raised[0]!.externalOrderId, s.orderId, 'a placeholder, flagged in the payload')
      // The create lands: the next delivery of the same status points the task at the real warehouse order.
      await w.db.wmsOrderPushLink.update({ where: { orderId: s.orderId }, data: { state: 'SYNCED', externalOrderId: 'M-LANDED', externalOrderNumber: 'M-LANDED-N', pushedAt: new Date() } })
      await surface(w, s.externalOrderId)
      const healed = await tasks(w, s.orderId)
      assert.equal(healed.length, 1)
      assert.equal(healed[0]!.externalOrderId, 'M-LANDED')
      assert.match(healed[0]!.queryText, /M-LANDED-N/)
      assert.doesNotMatch(healed[0]!.queryText, /not yet known/)
    } else {
      assert.equal(claimResult, 'SKIPPED', 'the claim re-read the open row under the lock and stood down')
      assert.equal(link, null, 'no link was stamped')
      assert.equal(raised.length, 0)
      assert.equal((await openRows(w, s.orderId)).length, 1)
    }
  })
}

test('L2: a "not verified" hold is cleared only by proof: a newer ordinary delivery or the live read; never by stale, undated, refunded, failed or trash; and it is logged', { skip }, async (t) => {
  const w = await world()
  const s = await seed(w, `l2-${randomUUID().slice(0, 8)}`, null)
  t.after(() => cleanup(w, s.orderId))
  await w.db.$transaction((tx) => w.hand.writeHandLinkedStatusRow(tx, { orderId: s.orderId, externalOrderId: s.externalOrderId, label: 'WooCommerce order X', kind: 'unverified', status: 'unverified' }))
  const heldAt = (await openRows(w, s.orderId))[0]!.createdAt
  const older = new Date(heldAt.getTime() - 60_000).toISOString().replace(/Z$/, '')
  const newer = new Date(heldAt.getTime() + 60_000).toISOString().replace(/Z$/, '')
  await surface(w, s.externalOrderId, 'processing')
  await surface(w, s.externalOrderId, 'processing', { date_modified_gmt: older })
  for (const status of ['refunded', 'failed', 'trash']) await surface(w, s.externalOrderId, status, { date_modified_gmt: newer })
  assert.equal((await openRows(w, s.orderId)).length, 1, 'undated, stale and non-clearing deliveries leave the hold')
  assert.equal(await w.hand.clearUnverifiedHandLinkedStatusRow(s.orderId, { status: 'trash', live: true }), false)
  await surface(w, s.externalOrderId, 'processing', { date_modified_gmt: newer })
  assert.equal((await openRows(w, s.orderId)).length, 0, 'a newer ordinary delivery clears it')
  const logged = await w.db.activityLog.findMany({ where: { entityId: s.orderId, action: 'wc_hand_linked_unverified_hold_cleared' } })
  assert.equal(logged.length, 1, 'one activity entry')
  // The live read clears it too.
  await w.db.$transaction((tx) => w.hand.writeHandLinkedStatusRow(tx, { orderId: s.orderId, externalOrderId: s.externalOrderId, label: 'WooCommerce order X', kind: 'unverified', status: 'unverified' }))
  assert.equal(await w.hand.clearUnverifiedHandLinkedStatusRow(s.orderId, { status: 'on-hold', live: true }), true)
  assert.equal((await openRows(w, s.orderId)).length, 0)
})

test('L5: the backfill counts only tasks really raised, lists a not-verified in-warehouse row as a manual check, and keeps the row arrival time', { skip }, async (t) => {
  const w = await world()
  const cancelled = await seed(w, `l5a-${randomUUID().slice(0, 8)}`, { state: 'SYNCED', externalOrderId: 'M-L5A', pushedAt: new Date() })
  const unverified = await seed(w, `l5b-${randomUUID().slice(0, 8)}`, { state: 'SYNCED', externalOrderId: 'M-L5B', pushedAt: new Date() })
  t.after(() => cleanup(w, cancelled.orderId))
  t.after(() => cleanup(w, unverified.orderId))
  const arrived = new Date('2026-12-01T10:00:00Z')
  const row = (s: { orderId: string; externalOrderId: string }, kind: string, status: string) => w.db.shoppingSyncLog.create({
    data: {
      connector: 'woocommerce', direction: 'FROM_CONNECTOR', status: 'QUARANTINED', entityType: 'SalesOrderHandLinkedStatus', recordKind: 'wc_hand_linked_status_change',
      entityId: s.orderId, externalId: s.externalOrderId, errorMessage: 'WooCommerce order 1 was cancelled in WooCommerce, but this order is linked by hand.', createdAt: arrived,
      payload: { fingerprint: JSON.stringify([kind, status]), kind, differences: [], handLinkedStatus: status },
    },
  })
  await row(cancelled, 'cancelled', 'cancelled')
  await row(unverified, 'unverified', 'unverified')
  const dry = await w.backfill.backfillHandLinkedWarehouseState({ apply: false })
  assert.equal(dry.raised, 0)
  assert.ok(dry.needsManualCheck >= 1)
  const applied = await w.backfill.backfillHandLinkedWarehouseState({ apply: true })
  assert.ok(applied.raised >= 1)
  assert.equal((await tasks(w, cancelled.orderId)).length, 1)
  assert.equal((await tasks(w, unverified.orderId)).length, 0)
  assert.equal((await openRows(w, cancelled.orderId))[0]!.createdAt.getTime(), arrived.getTime(), 'arrival time kept')
  const again = await w.backfill.backfillHandLinkedWarehouseState({ apply: true })
  assert.equal(again.raised, 0, 'a second run raises nothing and reports nothing raised')
})

test('L1 (low fixes): adopting a parked AMBIGUOUS_CREATE link points the placeholder task at the adopted warehouse id', { skip }, async (t) => {
  const w = await world()
  const s = await seed(w, `la1-${randomUUID().slice(0, 8)}`, { state: 'AMBIGUOUS_CREATE', lastAttemptAt: new Date() })
  t.after(() => cleanup(w, s.orderId))
  await surface(w, s.externalOrderId)
  const placeholder = await tasks(w, s.orderId)
  assert.equal(placeholder.length, 1)
  assert.equal(placeholder[0]!.externalOrderId, s.orderId)
  const link = await w.db.wmsOrderPushLink.findUniqueOrThrow({ where: { orderId: s.orderId }, select: { id: true } })
  const port = w.sweep.createPrismaWmsOrderPushPort()
  const bind = await port.bindAdoptedCreate!({ linkId: link.id, connector: 'mintsoft', externalOrderId: 'M-ADOPT', externalOrderNumber: 'M-ADOPT-N', items: null, at: new Date() })
  assert.equal(bind.bound, true)
  const healed = await tasks(w, s.orderId)
  assert.equal(healed.length, 1)
  assert.equal(healed[0]!.externalOrderId, 'M-ADOPT')
  assert.match(healed[0]!.queryText, /M-ADOPT-N/)
})

test('L2 (low fixes): recording a created id for an order that is not hand-linked never queues on the order lock', { skip }, async (t) => {
  const w = await world()
  const s = await seed(w, `la2-${randomUUID().slice(0, 8)}`, { state: 'SYNCED', externalOrderId: 'M-NOTASK', pushedAt: new Date() })
  t.after(() => cleanup(w, s.orderId))
  // An ordinary (not hand-linked) order: the pre-check is "is this order hand-linked", so it must not queue on the lock.
  await w.db.shoppingOrderLink.updateMany({ where: { orderId: s.orderId }, data: { handLinked: false } })
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  let locked!: () => void
  const lockTaken = new Promise<void>((resolve) => { locked = resolve })
  const holder = w.db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${s.orderId} FOR UPDATE`
    locked()
    await held
  }, { timeout: 30_000 })
  await lockTaken
  try {
    const started = Date.now()
    await w.hand.healHandLinkedWarehouseIdTasks(s.orderId)
    assert.ok(Date.now() - started < 2_000, 'returned without waiting for the lock')
  } finally {
    release()
    await holder
  }
})

test('L3 (low fixes): a handled hold whose payload has no inWarehouse field raises the task when the bridge adopts the order', { skip }, async (t) => {
  const w = await world()
  const s = await seed(w, `la3-${randomUUID().slice(0, 8)}`, null)
  t.after(() => cleanup(w, s.orderId))
  await surface(w, s.externalOrderId)
  const row = (await openRows(w, s.orderId))[0]!
  const rest = { ...(row.payload as Record<string, unknown>) }
  delete rest.inWarehouse
  await w.db.shoppingSyncLog.update({ where: { id: row.id }, data: { status: 'SYNCED', payload: rest as never } })
  await bridgeLink(w, s.orderId, synced)
  const raised = await tasks(w, s.orderId)
  assert.equal(raised.length, 1)
  assert.match(raised[0]!.queryText, /marked handled while the order was not in the warehouse/)
})

test('L4 (low fixes): a link-time "not verified" hold of an order already in the warehouse gets its check-it task, once', { skip }, async (t) => {
  const w = await world()
  const s = await seed(w, `la4-${randomUUID().slice(0, 8)}`, { state: 'SYNCED', externalOrderId: 'M-INWH', externalOrderNumber: 'M-INWH-N', pushedAt: new Date() })
  t.after(() => cleanup(w, s.orderId))
  await w.db.$transaction((tx) => w.hand.writeHandLinkedStatusRow(tx, { orderId: s.orderId, externalOrderId: s.externalOrderId, label: 'WooCommerce order X', kind: 'unverified', status: 'unverified' }))
  assert.equal((await tasks(w, s.orderId)).length, 0, 'the link transaction itself raises nothing')
  assert.equal((await openRows(w, s.orderId)).length, 1)
  assert.equal(await w.hand.raiseTaskForStandingUnverifiedHold(s.orderId), true)
  const raised = await tasks(w, s.orderId)
  assert.equal(raised.length, 1)
  assert.equal(raised[0]!.externalOrderId, 'M-INWH')
  assert.match(raised[0]!.queryText, /Check the order in WooCommerce first/)
  assert.equal(await w.hand.raiseTaskForStandingUnverifiedHold(s.orderId), false, 'a second call raises nothing')
  assert.equal((await tasks(w, s.orderId)).length, 1)
})

test('L1 (lows2): the heal waits for a raiser that is mid-transaction under the order lock, then points the placeholder task it committed at the real id', { skip }, async (t) => {
  const w = await world()
  const s = await seed(w, `lh1-${randomUUID().slice(0, 8)}`, { state: 'PENDING_CREATE', lastAttemptAt: new Date() })
  t.after(() => cleanup(w, s.orderId))
  const ops = await import('../../lib/domain/wms/operator-tasks.ts')
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  let locked!: () => void
  const lockTaken = new Promise<void>((resolve) => { locked = resolve })
  // The raiser: took the order lock, read "id unknown", and is still writing the placeholder task (not committed).
  const raiser = w.db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${s.orderId} FOR UPDATE`
    locked()
    await held
    await ops.raiseWmsOperatorTask(tx as never, {
      connector: 'mintsoft', orderId: s.orderId, externalOrderId: s.orderId, reason: 'HAND_LINKED_WC_CANCEL', queryText: 'placeholder',
      dedupeBasis: `race:${Date.now()}`,
      payload: { orderNumber: null, externalOrderNumber: null, handLinked: { kind: 'cancelled', wcOrderId: s.externalOrderId, fingerprint: '["cancelled","cancelled"]', warehouseIdUnknown: true } },
    })
  }, { timeout: 30_000 })
  await lockTaken
  // The sweep commits the real id while the raiser is still open, then runs the heal: its pre-check sees NO task yet.
  await w.db.wmsOrderPushLink.update({ where: { orderId: s.orderId }, data: { state: 'SYNCED', externalOrderId: 'M-RACE', externalOrderNumber: 'M-RACE-N', pushedAt: new Date() } })
  let healDone = false
  const heal = w.hand.healHandLinkedWarehouseIdTasks(s.orderId).then(() => { healDone = true })
  await sleep(500)
  assert.equal(healDone, false, 'the heal queued on the order lock instead of returning on an empty pre-check')
  release()
  await raiser
  await heal
  const after = await tasks(w, s.orderId)
  assert.equal(after.length, 1)
  assert.equal(after[0]!.externalOrderId, 'M-RACE', 'the placeholder committed by the raiser was healed')
})

test('L1b (lows2): freshlyLinked: a committed placeholder task is healed to the recorded warehouse id', { skip }, async (t) => {
  const w = await world()
  const s = await seed(w, `lf1-${randomUUID().slice(0, 8)}`, { state: 'SYNCED', externalOrderId: 'M-FRESH', externalOrderNumber: 'M-FRESH-N', pushedAt: new Date() })
  t.after(() => cleanup(w, s.orderId))
  const ops = await import('../../lib/domain/wms/operator-tasks.ts')
  await w.db.$transaction(async (tx) => {
    await ops.raiseWmsOperatorTask(tx as never, {
      connector: 'mintsoft', orderId: s.orderId, externalOrderId: s.orderId, reason: 'HAND_LINKED_WC_CANCEL', queryText: 'placeholder',
      dedupeBasis: `fresh:${Date.now()}`,
      payload: { orderNumber: null, externalOrderNumber: null, handLinked: { kind: 'cancelled', wcOrderId: s.externalOrderId, fingerprint: '["cancelled","cancelled"]', warehouseIdUnknown: true } },
    })
  })
  await w.hand.healHandLinkedWarehouseIdTasks(s.orderId, { freshlyLinked: true })
  const after = await tasks(w, s.orderId)
  assert.equal(after.length, 1)
  assert.equal(after[0]!.externalOrderId, 'M-FRESH', 'the placeholder was pointed at the recorded warehouse id')
})

test('L1c (lows2): freshlyLinked: with no open placeholder task the heal is a no-op and never takes the order lock', { skip }, async (t) => {
  const w = await world()
  const s = await seed(w, `lf2-${randomUUID().slice(0, 8)}`, { state: 'SYNCED', externalOrderId: 'M-FRESH2', externalOrderNumber: 'M-FRESH2-N', pushedAt: new Date() })
  t.after(() => cleanup(w, s.orderId))
  // handLinked stays TRUE: the default path would queue on the lock; the freshlyLinked path asks only for the task.
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  let locked!: () => void
  const lockTaken = new Promise<void>((resolve) => { locked = resolve })
  const holder = w.db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${s.orderId} FOR UPDATE`
    locked()
    await held
  }, { timeout: 30_000 })
  await lockTaken
  try {
    const started = Date.now()
    await w.hand.healHandLinkedWarehouseIdTasks(s.orderId, { freshlyLinked: true })
    assert.ok(Date.now() - started < 2_000, 'returned without waiting for the lock')
    assert.equal((await tasks(w, s.orderId)).length, 0)
  } finally {
    release()
    await holder
  }
})

test('L2 (lows2): a read error after a committed bind (the order lookup) does not fail the bind: it still reports bound, and the link stays bound', { skip }, async (t) => {
  const w = await world()
  const s = await seed(w, `lh2-${randomUUID().slice(0, 8)}`, { state: 'AMBIGUOUS_CREATE', lastAttemptAt: new Date() })
  t.after(() => cleanup(w, s.orderId))
  const link = await w.db.wmsOrderPushLink.findUniqueOrThrow({ where: { orderId: s.orderId }, select: { id: true } })
  const port = w.sweep.createPrismaWmsOrderPushPort()
  const original = w.db.wmsOrderPushLink.findUnique
  let failNext = false
  const errors: unknown[][] = []
  const realError = console.error
  console.error = (...args: unknown[]) => { errors.push(args) }
  // Fail only the post-bind order lookup (a select of just orderId by id), never the bind's own reads.
  ;(w.db.wmsOrderPushLink as { findUnique: unknown }).findUnique = (args: { select?: Record<string, boolean> }) => {
    if (failNext && args.select && Object.keys(args.select).length === 1 && args.select.orderId) { failNext = false; return Promise.reject(new Error('pool timeout')) }
    return (original as (a: unknown) => unknown).call(w.db.wmsOrderPushLink, args)
  }
  try {
    const bindPromise = (async () => {
      failNext = true
      return port.bindAdoptedCreate!({ linkId: link.id, connector: 'mintsoft', externalOrderId: 'M-RO', externalOrderNumber: 'M-RO-N', items: null, at: new Date() })
    })()
    const bind = await bindPromise
    assert.equal(bind.bound, true, 'a committed bind is reported as committed')
  } finally {
    console.error = realError
    ;(w.db.wmsOrderPushLink as { findUnique: unknown }).findUnique = original
  }
  assert.ok(errors.some((e) => /could not look up link/.test(String(e[0]))), 'the lookup failure is logged')
  t.after(() => w.db.activityLog.deleteMany({ where: { entityId: link.id, action: 'wms_hand_linked_task_heal_failed' } }))
  const warned = await w.db.activityLog.findMany({ where: { entityId: link.id, action: 'wms_hand_linked_task_heal_failed' }, select: { level: true, entityType: true } })
  assert.equal(warned.length, 1, 'the operator sees a WARNING activity entry, not only the console line')
  assert.equal(warned[0]!.level, 'WARNING')
  assert.equal(warned[0]!.entityType, 'SYSTEM')
  const row = await w.db.wmsOrderPushLink.findUniqueOrThrow({ where: { id: link.id }, select: { state: true, externalOrderId: true } })
  assert.equal(row.state, 'PENDING_VERIFY')
  assert.equal(row.externalOrderId, 'M-RO')
})
