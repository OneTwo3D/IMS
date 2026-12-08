import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * o3d-hqvrp.84 against a real database: an order edited in WooCommerce after import is recorded as ONE open row
 * (own recordKind) that the exception inbox reads, replaced when the difference changes, refreshed (not duplicated)
 * on a redelivery, and cleared when the orders agree again. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/wc-order-edit-drift.test.ts would have been skipped')
}

async function setup() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const { Prisma } = await import('@/app/generated/prisma/client')
  return { db, D: (v: string) => new Prisma.Decimal(v) }
}

const payload = (id: number, lines: Array<{ id: number; quantity: number; sku: string }>, total: string, modifiedGmt?: string) => ({ id, number: String(id), total, line_items: lines, ...(modifiedGmt ? { date_modified_gmt: modifiedGmt } : {}) }) as never

test('edit drift: recorded once, replaced on change, refreshed on redelivery, cleared on agreement', { skip }, async (t) => {
  const { db, D } = await setup()
  const { surfaceWcOrderEditDrift, wcOrderEditDriftWhere } = await import('@/lib/connectors/woocommerce/sync/order-edit-drift')
  const suffix = randomUUID().slice(0, 8)
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `ED-${suffix}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: D('1'),
      subtotalForeign: D('20'), totalForeign: D('24'), subtotalBase: D('20'), taxBase: D('4'), totalBase: D('24'),
      lines: { create: [{ description: 'Red M', sku: 'RED-M', externalLineItemId: 11, qty: D('2'), unitPriceForeign: D('10'), unitPriceBase: D('10'), taxForeign: D('4'), taxBase: D('4'), totalForeign: D('24'), totalBase: D('24') }] },
    },
    select: { id: true },
  })
  t.after(async () => {
    await db.shoppingSyncLog.deleteMany({ where: { entityId: order.id } })
    await db.activityLog.deleteMany({ where: { entityId: order.id } })
    await db.salesOrderLine.deleteMany({ where: { orderId: order.id } })
    await db.salesOrder.delete({ where: { id: order.id } })
  })
  const open = () => db.shoppingSyncLog.findMany({ where: { ...wcOrderEditDriftWhere(), entityId: order.id } })
  const wcId = 900000 + Math.floor(Math.random() * 90000)

  await surfaceWcOrderEditDrift(order.id, payload(wcId, [{ id: 11, quantity: 2, sku: 'RED-M' }], '24.00'))
  assert.equal((await open()).length, 0, 'an unedited order records nothing')

  await surfaceWcOrderEditDrift(order.id, payload(wcId, [{ id: 12, quantity: 2, sku: 'RED-L' }], '24.00'))
  const first = await open()
  assert.equal(first.length, 1)
  assert.match(String(first[0].errorMessage), /line 12 \(RED-L\) x 2 is not on the IMS order/)
  assert.match(String(first[0].errorMessage), /line 11 \(RED-M\) x 2 is no longer on the WooCommerce order/)
  assert.equal(await db.activityLog.count({ where: { entityId: order.id, action: 'wc_order_edited_after_import' } }), 1)

  await surfaceWcOrderEditDrift(order.id, payload(wcId, [{ id: 12, quantity: 2, sku: 'RED-L' }], '24.00'))
  const again = await open()
  assert.equal(again.length, 1, 'a redelivery does not duplicate the row')
  assert.equal(again[0].id, first[0].id)
  assert.equal(await db.activityLog.count({ where: { entityId: order.id, action: 'wc_order_edited_after_import' } }), 1, 'nor repeat the notice')

  await surfaceWcOrderEditDrift(order.id, payload(wcId, [{ id: 11, quantity: 3, sku: 'RED-M' }], '30.00'))
  const changed = await open()
  assert.equal(changed.length, 1)
  assert.match(String(changed[0].errorMessage), /x 3; IMS holds x 2/)
  assert.match(String(changed[0].errorMessage), /total is 30\.00; IMS holds 24\.00/)

  await surfaceWcOrderEditDrift(order.id, payload(wcId, [{ id: 11, quantity: 2, sku: 'RED-M' }], '24.00', '2026-11-16T10:00:00'))
  assert.equal((await open()).length, 0, 'edited back: the row clears itself')
})

async function fixture() {
  const { db, D } = await setup()
  const mod = await import('@/lib/connectors/woocommerce/sync/order-edit-drift')
  const suffix = randomUUID().slice(0, 8)
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `EDS-${suffix}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: D('1'),
      subtotalForeign: D('20'), totalForeign: D('24'), subtotalBase: D('20'), taxBase: D('4'), totalBase: D('24'),
      lines: { create: [{ description: 'Red M', sku: 'RED-M', externalLineItemId: 11, qty: D('2'), unitPriceForeign: D('10'), unitPriceBase: D('10'), taxForeign: D('4'), taxBase: D('4'), totalForeign: D('24'), totalBase: D('24') }] },
    },
    select: { id: true },
  })
  const cleanup = async () => {
    await db.shoppingSyncLog.deleteMany({ where: { entityId: order.id } })
    await db.activityLog.deleteMany({ where: { entityId: order.id } })
    await db.salesOrderLine.deleteMany({ where: { orderId: order.id } })
    await db.salesOrder.delete({ where: { id: order.id } })
  }
  const open = () => db.shoppingSyncLog.findMany({ where: { ...mod.wcOrderEditDriftWhere(), entityId: order.id } })
  const wcId = 900000 + Math.floor(Math.random() * 90000)
  return { db, mod, order, cleanup, open, wcId }
}
const AGREES = [{ id: 11, quantity: 2, sku: 'RED-M' }]
const DRIFTS = [{ id: 11, quantity: 3, sku: 'RED-M' }]

test('edit drift fence: an older or same-second agreeing payload does not clear a newer exception; a strictly newer one does', { skip }, async (t) => {
  const { mod, cleanup, open, order, wcId } = await fixture()
  t.after(cleanup)
  await mod.surfaceWcOrderEditDrift(order.id, payload(wcId, DRIFTS, '36.00', '2026-11-16T12:00:00'))
  const raised = await open()
  assert.equal(raised.length, 1)
  assert.equal((raised[0].payload as { wcModifiedAt?: string }).wcModifiedAt, '2026-11-16T12:00:00.000Z')

  await mod.surfaceWcOrderEditDrift(order.id, payload(wcId, AGREES, '24.00', '2026-11-16T11:59:59'))
  assert.equal((await open()).length, 1, 'older agreeing payload: exception stays')

  await mod.surfaceWcOrderEditDrift(order.id, payload(wcId, [{ id: 11, quantity: 4, sku: 'RED-M' }], '48.00', '2026-11-16T11:00:00'))
  const still = await open()
  assert.equal(still.length, 1)
  assert.equal(still[0].id, raised[0].id, 'an older differing payload does not replace it either')

  await mod.surfaceWcOrderEditDrift(order.id, payload(wcId, AGREES, '24.00', '2026-11-16T12:00:00'))
  assert.equal((await open()).length, 1, 'an agreeing payload from the SAME second may be the older save of that second: it does not clear')

  await mod.surfaceWcOrderEditDrift(order.id, payload(wcId, [{ id: 11, quantity: 4, sku: 'RED-M' }], '48.00', '2026-11-16T12:00:00'))
  assert.equal((await open()).length, 1, 'an equal-time differing payload replaces it')

  await mod.surfaceWcOrderEditDrift(order.id, payload(wcId, AGREES, '24.00', '2026-11-16T12:00:01'))
  assert.equal((await open()).length, 0, 'a strictly newer agreeing payload clears it')
})

test('edit drift fence: a newer agreeing payload clears; a payload without a timestamp does not', { skip }, async (t) => {
  const { mod, cleanup, open, order, wcId } = await fixture()
  t.after(cleanup)
  await mod.surfaceWcOrderEditDrift(order.id, payload(wcId, DRIFTS, '36.00', '2026-11-16T12:00:00'))
  assert.equal((await open()).length, 1)

  await mod.surfaceWcOrderEditDrift(order.id, payload(wcId, AGREES, '24.00'))
  assert.equal((await open()).length, 1, 'no timestamp: exception stays')
  await mod.surfaceWcOrderEditDrift(order.id, payload(wcId, AGREES, '24.00', 'not a date'))
  assert.equal((await open()).length, 1, 'an unreadable timestamp: exception stays')

  await mod.surfaceWcOrderEditDrift(order.id, payload(wcId, AGREES, '24.00', '2026-11-16T12:00:01'))
  assert.equal((await open()).length, 0, 'newer agreeing payload: cleared')
})

test('edit drift fence: a legacy open row with no stored timestamp is cleared or replaced by a timestamped payload', { skip }, async (t) => {
  const { db, mod, cleanup, open, order, wcId } = await fixture()
  t.after(cleanup)
  const legacy = () => db.shoppingSyncLog.create({
    data: {
      connector: 'woocommerce', direction: 'FROM_CONNECTOR', status: 'QUARANTINED', entityType: mod.WC_ORDER_EDIT_DRIFT_ENTITY_TYPE, recordKind: mod.WC_ORDER_EDIT_DRIFT_RECORD_KIND,
      entityId: order.id, externalId: String(wcId), errorMessage: 'Edited in WooCommerce after import: legacy', payload: { fingerprint: '["legacy"]', differences: ['legacy'] },
    },
  })
  await legacy()
  await mod.surfaceWcOrderEditDrift(order.id, payload(wcId, AGREES, '24.00'))
  assert.equal((await open()).length, 1, 'an undated payload still does not clear a legacy row')
  await mod.surfaceWcOrderEditDrift(order.id, payload(wcId, AGREES, '24.00', '2020-01-01T00:00:00'))
  assert.equal((await open()).length, 0, 'a timestamped payload clears a legacy row')

  await legacy()
  await mod.surfaceWcOrderEditDrift(order.id, payload(wcId, DRIFTS, '36.00', '2020-01-01T00:00:00'))
  const replaced = await open()
  assert.equal(replaced.length, 1)
  assert.equal((replaced[0].payload as { wcModifiedAt?: string }).wcModifiedAt, '2020-01-01T00:00:00.000Z')
})

test('edit drift fence: concurrent deliveries of an older agreeing and a newer differing payload leave the newer exception', { skip }, async (t) => {
  const { mod, cleanup, open, order, wcId } = await fixture()
  t.after(cleanup)
  await Promise.all([
    mod.surfaceWcOrderEditDrift(order.id, payload(wcId, AGREES, '24.00', '2026-11-16T10:00:00')),
    mod.surfaceWcOrderEditDrift(order.id, payload(wcId, DRIFTS, '36.00', '2026-11-16T12:00:00')),
  ])
  const rows = await open()
  assert.equal(rows.length, 1)
  assert.equal((rows[0].payload as { wcModifiedAt?: string }).wcModifiedAt, '2026-11-16T12:00:00.000Z')
})

test('edit drift: a failing transaction is retried once and logged with the order id; a second failure is logged, never thrown', { skip }, async (t) => {
  const { db, mod, cleanup, open, order, wcId } = await fixture()
  t.after(cleanup)
  const real = db.$transaction.bind(db)
  const logged: unknown[][] = []
  const origError = console.error
  console.error = (...args: unknown[]) => { logged.push(args) }
  let calls = 0
  let failFirst = 1
  ;(db as unknown as { $transaction: unknown }).$transaction = (...args: unknown[]) => {
    calls += 1
    if (failFirst > 0) { failFirst -= 1; return Promise.reject(new Error('lock wait timeout')) }
    return (real as (...a: unknown[]) => Promise<unknown>)(...args)
  }
  try {
    await mod.surfaceWcOrderEditDrift(order.id, payload(wcId, DRIFTS, '36.00', '2026-11-16T12:00:00'))
    assert.equal(calls, 2, 'retried once')
    assert.equal((await open()).length, 1, 'the retry recorded the exception')
    assert.ok(logged.some((a) => JSON.stringify(a).includes(order.id)), 'the first failure is logged with the order id')

    logged.length = 0; calls = 0; failFirst = 2
    await mod.surfaceWcOrderEditDrift(order.id, payload(wcId, AGREES, '24.00', '2026-11-16T13:00:00'))
    assert.equal(calls, 2)
    assert.equal((await open()).length, 1, 'unchanged when both attempts fail')
    assert.ok(logged.some((a) => String(a[0]).includes('could not record') && JSON.stringify(a).includes(order.id)), 'the final failure is logged with the order id')
  } finally {
    console.error = origError
    ;(db as unknown as { $transaction: unknown }).$transaction = real
  }
})
