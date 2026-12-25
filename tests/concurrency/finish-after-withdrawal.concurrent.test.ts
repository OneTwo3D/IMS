import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock, type TestContext } from 'node:test'
import { canMarkShipped } from '@/lib/domain/sales/fulfilment-summary'
import { withShopOrder, type ShopRefundScenario } from './shop-refund-fixtures'

/**
 * "Mark as shipped" on a part-shipped order with an EU withdrawal request: an APPROVED one (whose cancellation is refused because a
 * parcel has left) is finished once nothing is owed, without any status being written to the shop order; an UNDECIDED one is not.
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

const signedIn = async () => ({ user: { id: undefined, role: 'ADMIN' } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: signedIn, requireInternalUser: signedIn, requireRole: signedIn, requireFreshPermission: signedIn } })
mock.module('@/lib/auth', { namedExports: { auth: signedIn } })

/** The immediate storefront attempts, recorded instead of made. `gate` holds the status push open. */
const attempts: Array<{ kind: 'status' | 'completion'; keys: string[] }> = []
let gate: Promise<void> = Promise.resolve()

test.before(async () => {
  if (skip) return
  const real = await import('@/lib/shopping')
  const record = (kind: 'status' | 'completion') => async (options?: { idempotencyKeys?: string[] }) => {
    attempts.push({ kind, keys: options?.idempotencyKeys ?? [] })
    if (kind === 'status') await gate
  }
  mock.module('@/lib/shopping', {
    namedExports: { ...real, processShoppingOrderStatusPushes: record('status'), processShoppingOrderCompletions: record('completion') },
  })
})

test.after(async () => {
  if (skip) return
  const { db } = await import('@/lib/db')
  await db.$disconnect()
})

const actions = () => import('@/app/actions/sales')
const finish = async (s: ShopRefundScenario) => (await actions()).markSalesOrderShipped(s.orderId)
const orderOf = (s: ShopRefundScenario) => s.db.salesOrder.findUniqueOrThrow({
  where: { id: s.orderId },
  select: { status: true, withdrawalHoldAt: true, withdrawalApprovedAt: true, confirmationOnReleasePendingAt: true },
})
const outbox = async (s: ShopRefundScenario) => s.db.integrationOutbox.findMany({
  where: { payloadJson: { path: ['orderId'], equals: s.orderId } },
  select: { operation: true, idempotencyKey: true },
})
const operations = async (s: ShopRefundScenario) => (await outbox(s)).map((row) => row.operation).sort()
const tick = () => new Promise((resolve) => setTimeout(resolve, 50))

/** A linked shop order, 2 of 5 shipped, put into `status`, with the other 3 refunded. */
async function partShippedRestRefunded(t: TestContext, s: ShopRefundScenario, status: 'PROCESSING' | 'ON_HOLD' | 'ALLOCATED') {
  const link = await s.db.shoppingOrderLink.create({ data: { orderId: s.orderId, connector: 'woocommerce', externalOrderId: `wc-${s.orderId}` }, select: { id: true } })
  t.after(() => s.db.shoppingOrderLink.deleteMany({ where: { id: link.id } }))
  // A shop order allocates only from storefront-synced warehouses.
  await s.db.warehouse.update({ where: { id: s.mainId }, data: { syncToStore: true } })
  await s.batch()
  await s.ship(2)
  await s.batch()
  if (status !== 'ALLOCATED') {
    const moved = await (await actions()).updateSalesOrderStatus(s.orderId, status)
    assert.equal(moved.success, true, moved.error)
  }
  await s.refund(3)
  assert.equal((await orderOf(s)).status, status)
  await s.db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: s.orderId } } })
  attempts.length = 0
  gate = Promise.resolve()
}

async function buttonShown(s: ShopRefundScenario) {
  const order = (await (await actions()).getSalesOrder(s.orderId))!
  const shipments = await s.db.shipment.findMany({ where: { orderId: s.orderId }, select: { status: true } })
  return canMarkShipped({
    status: order.status, shipmentStatuses: shipments.map((row) => row.status), outstandingQty: order.shipmentOutstandingQty,
    archived: order.archived, withdrawalUndecided: Boolean(order.withdrawalHoldAt) && !order.withdrawalApproved,
  })
}

for (const status of ['PROCESSING', 'ON_HOLD', 'ALLOCATED'] as const) {
  // `held`: the request was submitted first, so the hold marker is still on the order beside the approval.
  for (const held of [true, false]) {
    test(`approved withdrawal, ${status}, ${held ? 'hold marker kept' : 'approved directly'}: finished, and no status goes to the shop`, { skip }, async (t) => {
      await withShopOrder({}, async (s) => {
        await partShippedRestRefunded(t, s, status)
        const approvedAt = new Date('2026-01-03T00:00:00Z')
        const holdAt = held ? new Date('2026-01-02T00:00:00Z') : null
        await s.db.salesOrder.update({ where: { id: s.orderId }, data: { withdrawalHoldAt: holdAt, withdrawalApprovedAt: approvedAt } })
        // What leaves the order here: the approval's cancellation is refused, because a parcel has left.
        const { applySalesOrderStatusTransition } = await actions()
        const { INTERNAL_STATUS_TRANSITION_AUTH_ONLY } = await import('@/lib/sales/status-transition-bypass')
        const cancelled = await applySalesOrderStatusTransition(s.orderId, 'CANCELLED', undefined, { pushStatusToWooCommerce: false, internalBypassToken: INTERNAL_STATUS_TRANSITION_AUTH_ONLY })
        assert.equal(cancelled.success, false)
        assert.equal(await buttonShown(s), true)

        const shipped = await finish(s)
        assert.equal(shipped.success, true, shipped.error)
        assert.deepEqual(await orderOf(s), { status: 'SHIPPED', withdrawalHoldAt: holdAt, withdrawalApprovedAt: approvedAt, confirmationOnReleasePendingAt: null })
        assert.deepEqual(await operations(s), [], 'neither a completion nor a hold release is queued')
        await tick()
        assert.deepEqual(attempts, [])
        assert.equal((await s.stockOf()).reserved, 0)
      })
    })
  }
}

for (const status of ['PROCESSING', 'ON_HOLD'] as const) {
  test(`undecided withdrawal, ${status}: the button is hidden and the finish refused`, { skip }, async (t) => {
    await withShopOrder({}, async (s) => {
      await partShippedRestRefunded(t, s, status)
      await s.db.salesOrder.update({ where: { id: s.orderId }, data: { withdrawalHoldAt: new Date() } })
      assert.equal(await buttonShown(s), false)
      const refused = await finish(s)
      assert.equal(refused.success, false)
      assert.match(String(refused.error), /EU withdrawal request that is not decided yet/)
      assert.equal((await orderOf(s)).status, status)
    })
  })

  test(`${status}: a request filed while the finish waits for the order row is seen`, { skip }, async (t) => {
    await withShopOrder({}, async (s) => {
      await partShippedRestRefunded(t, s, status)
      const { lockSalesOrder } = await import('@/lib/domain/sales/allocation-service')
      let pending: ReturnType<typeof finish> | undefined
      await s.db.$transaction(async (tx) => {
        await lockSalesOrder(tx, s.orderId)
        await tx.salesOrder.update({ where: { id: s.orderId }, data: { withdrawalHoldAt: new Date() } })
        pending = finish(s)
        // Commit only once the finish is queued behind this row lock.
        for (let i = 0; ; i++) {
          const [{ waiting }] = await s.db.$queryRaw<Array<{ waiting: number }>>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
          if (waiting > 0) break
          assert.ok(i < 100, 'the finish never waited for the order row')
          await tick()
        }
      }, { timeout: 20_000 })
      const refused = await pending!
      assert.equal(refused.success, false)
      assert.match(String(refused.error), /EU withdrawal request/)
      assert.equal((await orderOf(s)).status, status)
    })
  })
}

test('On Hold: the hold release is attempted straight after the commit, and the completion only when it has ended', { skip }, async (t) => {
  await withShopOrder({}, async (s) => {
    await partShippedRestRefunded(t, s, 'ON_HOLD')
    let release = () => {}
    gate = new Promise<void>((resolve) => { release = resolve })
    t.after(() => release())
    const shipped = await finish(s)
    assert.equal(shipped.success, true, shipped.error)
    const keys = new Map((await outbox(s)).map((row) => [row.operation, row.idempotencyKey]))
    await tick()
    assert.deepEqual(attempts, [{ kind: 'status', keys: [keys.get('order.release-hold')] }])
    release()
    await tick()
    assert.deepEqual(attempts.slice(1), [{ kind: 'completion', keys: [keys.get('order.complete')] }])
  })
})

for (const status of ['ON_HOLD', 'ALLOCATED'] as const) {
  test(`${status} to Shipped: a confirmation still waiting for the release is dropped, nothing is queued`, { skip }, async (t) => {
    await withShopOrder({}, async (s) => {
      await partShippedRestRefunded(t, s, status)
      await s.db.salesOrder.update({ where: { id: s.orderId }, data: { confirmationOnReleasePendingAt: new Date() } })
      const shipped = await finish(s)
      assert.equal(shipped.success, true, shipped.error)
      assert.equal((await orderOf(s)).confirmationOnReleasePendingAt, null)
      const { STOREFRONT_CONFIRMATION_KIND } = await import('@/lib/domain/storefront-customer-email/constants')
      assert.equal(await s.db.emailOutbox.count({ where: { kind: STOREFRONT_CONFIRMATION_KIND, referenceId: s.orderId } }), 0)
    })
  })
}
