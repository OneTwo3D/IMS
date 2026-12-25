import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * WmsOrderPushLink: `attempts` is the retry ladder, `dispatchedCallFloor` is "a create call MAY have been dispatched" (the real Prisma port, a real database).
 *
 * Before the second column existed, parking or converting a claim as ambiguous raised `attempts` to 1, so a link that in fact made no call dead-lettered one
 * retry early. These tests drive the REAL port writers (claimForCreate's park and recordValidationFailure's conversion) and the REAL hard-delete guard, and run
 * the migration's own backfill statement against rows shaped like the pre-migration ones. Fixtures are unique per run and removed afterwards.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/wms-dispatched-call-floor.test.ts would have been skipped.')
}

async function deps() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, sweep, guard] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/domain/wms/order-push-sweep.ts'),
    import('../../lib/domain/sales/order-delete-guard.ts'),
  ])
  return { db, sweep, guard }
}
type Deps = Awaited<ReturnType<typeof deps>>

const EXPIRED = new Date(Date.now() - 60 * 60 * 1000)

async function seed(d: Deps, tag: string, link: Record<string, unknown>) {
  const order = await d.db.salesOrder.create({
    data: {
      orderNumber: `DCF-${tag}`, status: 'PROCESSING', paidAt: new Date('2026-06-10T00:00:00Z'), customerName: 'Pat Example', customerEmail: 'pat@example.com',
      currency: 'GBP', shippingAddress: { line1: '1 Test Street', city: 'Leeds', postcode: 'LS1 1AA', country: 'GB' },
      subtotalForeign: 10, totalForeign: 10, subtotalBase: 10, totalBase: 10,
      lines: { create: [{ description: 'Widget', sku: `SKU-${tag}`, qty: 1, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10 }] },
    },
    select: { id: true },
  })
  await d.db.wmsOrderPushLink.create({ data: { orderId: order.id, connector: 'mintsoft', state: 'PENDING_CREATE', ...link } as never })
  return order.id
}
async function cleanup(d: Deps, orderId: string) {
  await d.db.wmsOrderPushLink.deleteMany({ where: { orderId } })
  await d.db.salesOrderLine.deleteMany({ where: { orderId } })
  await d.db.salesOrder.deleteMany({ where: { id: orderId } })
}
const tagOf = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const linkOf = (d: Deps, orderId: string) => d.db.wmsOrderPushLink.findUniqueOrThrow({ where: { orderId }, select: { state: true, attempts: true, dispatchedCallFloor: true, pushedAt: true, externalOrderId: true } })
const STAMPS = {
  revenueDeferredDate: null, inventoryAllocatedDate: null, revenueDeferredBatchRef: null, inventoryAllocatedBatchRef: null,
  allocationBatchSyncLogId: null, allocationBatchPasses: null,
}
const blockerOf = (d: Deps, orderId: string) => d.guard.findSalesOrderDeleteBlocker(d.db as never, orderId, STAMPS)

test('an expired claim PARKED as ambiguous raises the floor and spends NO retry', { skip }, async () => {
  const d = await deps()
  const orderId = await seed(d, tagOf(), { lastAttemptAt: EXPIRED })
  try {
    const port = d.sweep.createPrismaWmsOrderPushPort()
    assert.equal(await port.claimForCreate!(orderId, 'mintsoft', new Date()), 'PARKED_AMBIGUOUS')
    const parked = await linkOf(d, orderId)
    assert.equal(parked.state, 'AMBIGUOUS_CREATE')
    assert.equal(parked.attempts, 0, 'the park consumed no retry')
    assert.equal(parked.dispatchedCallFloor, d.sweep.AMBIGUOUS_DISPATCHED_CALL_FLOOR)
    assert.equal(d.sweep.wmsCreateOutcomeIsAmbiguous(parked), true)
  } finally { await cleanup(d, orderId) }
})

test('re-parking never LOWERS the floor and never touches attempts', { skip }, async () => {
  const d = await deps()
  const orderId = await seed(d, tagOf(), { lastAttemptAt: EXPIRED, attempts: 2, dispatchedCallFloor: 3 })
  try {
    assert.equal(await d.sweep.createPrismaWmsOrderPushPort().claimForCreate!(orderId, 'mintsoft', new Date()), 'PARKED_AMBIGUOUS')
    const parked = await linkOf(d, orderId)
    assert.deepEqual([parked.attempts, parked.dispatchedCallFloor], [2, 3])
  } finally { await cleanup(d, orderId) }
})

test('recordValidationFailure: a CONVERTED expired claim raises the floor, spends no retry, and the guard refuses the delete; a CREATED one proves no call', { skip }, async () => {
  const d = await deps()
  const converted = await seed(d, tagOf(), { lastAttemptAt: EXPIRED })
  const created = await seed(d, tagOf(), {}) // then removed below so the writer sees NO link
  await d.db.wmsOrderPushLink.deleteMany({ where: { orderId: created } })
  try {
    const port = d.sweep.createPrismaWmsOrderPushPort()
    assert.equal(await port.recordValidationFailure(converted, 'mintsoft', 'no SKU', new Date()), true)
    const c = await linkOf(d, converted)
    assert.deepEqual([c.state, c.attempts, c.dispatchedCallFloor], ['VALIDATION_FAILED', 0, d.sweep.AMBIGUOUS_DISPATCHED_CALL_FLOOR])
    assert.equal(d.sweep.provesNoRemoteWmsCall(c), false)
    assert.equal((await blockerOf(d, converted))?.code, 'wms_order_push_link', 'the hard-delete guard still refuses')

    assert.equal(await port.recordValidationFailure(created, 'mintsoft', 'no SKU', new Date()), true)
    const k = await linkOf(d, created)
    assert.deepEqual([k.state, k.attempts, k.dispatchedCallFloor], ['VALIDATION_FAILED', 0, 0])
    assert.equal(d.sweep.provesNoRemoteWmsCall(k), true)
    assert.equal(await blockerOf(d, created), null, 'a disposition minted from an absent link does not block the delete')
  } finally { await cleanup(d, converted); await cleanup(d, created) }
})

test('BACKFILL: the migration statement raises the floor from attempts, so rows the old rule treated as ambiguous keep refusing the delete', { skip }, async () => {
  const d = await deps()
  const sql = readFileSync('prisma/migrations/20261205120000_wms_push_link_dispatched_call_floor/migration.sql', 'utf8')
  const update = sql.split(';').map((s) => s.replace(/^(\s*--.*\n)+/gm, '').trim()).find((s) => /^UPDATE\s+"wms_order_push_links"/.test(s))
  assert.ok(update, 'the migration carries the backfill UPDATE')
  // Pre-migration shape: attempts carried the reading, the new column sits at its default 0.
  const spent = await seed(d, tagOf(), { state: 'VALIDATION_FAILED', attempts: 1, lastAttemptAt: EXPIRED })
  const failed = await seed(d, tagOf(), { state: 'DEAD_LETTER', attempts: 5, lastAttemptAt: EXPIRED })
  const clean = await seed(d, tagOf(), { state: 'VALIDATION_FAILED', attempts: 0, lastAttemptAt: EXPIRED })
  const ids = [spent, failed, clean]
  try {
    assert.equal((await linkOf(d, spent)).dispatchedCallFloor, 0, 'precondition: the new column defaults to 0')
    assert.equal(d.sweep.provesNoRemoteWmsCall(await linkOf(d, spent)), true, 'precondition: unbackfilled, the new reader would wrongly prove it')
    const scoped = update!.replace(/WHERE\s+"attempts"\s*>\s*0/, `WHERE "attempts" > 0 AND "orderId" IN (${ids.map((id) => `'${id}'`).join(',')})`)
    assert.notEqual(scoped, update, 'the backfill was scoped to this test\'s rows')
    await d.db.$executeRawUnsafe(scoped)
    assert.equal((await linkOf(d, spent)).dispatchedCallFloor, 1)
    assert.equal((await linkOf(d, failed)).dispatchedCallFloor, 5)
    assert.equal((await linkOf(d, clean)).dispatchedCallFloor, 0, 'a link that never spent an attempt stays provable')
    assert.equal((await blockerOf(d, spent))?.code, 'wms_order_push_link', 'backfilled: still refuses the delete')
    assert.equal((await blockerOf(d, failed))?.code, 'wms_order_push_link')
    assert.equal(await blockerOf(d, clean), null)
  } finally { for (const id of ids) await cleanup(d, id) }
})
