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
/** The outbound write hold shadows the completion enqueue: there is no job and no key. */
let completionShadowed = false
/** What the immediate tracking attempt answers. */
let tracking: { success: boolean; skipped?: boolean; error?: string } = { success: true }
/** The orders whose tracking numbers were sent to the shop, one entry per push. */
const trackingPushes: string[] = []

test.before(async () => {
  if (skip) return
  const real = await import('@/lib/shopping')
  const record = (kind: 'status' | 'completion') => async (options?: { idempotencyKeys?: string[] }) => {
    attempts.push({ kind, keys: options?.idempotencyKeys ?? [] })
    if (kind === 'status') await gate
  }
  mock.module('@/lib/shopping', {
    namedExports: {
      ...real, processShoppingOrderStatusPushes: record('status'), processShoppingOrderCompletions: record('completion'), pushOrderDeliveryMetadata: async (orderId: string) => { trackingPushes.push(orderId); return tracking },
      scheduleShoppingOrderCompletion: async (...args: Parameters<typeof real.scheduleShoppingOrderCompletion>) => completionShadowed ? null : real.scheduleShoppingOrderCompletion(...args),
    },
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

type Waiting = 'PROCESSING' | 'ON_HOLD' | 'ALLOCATED'

const forgetOutbox = (s: ShopRefundScenario) => s.db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: s.orderId } } })

/** An order (linked to the shop unless `manual`), 2 of 5 shipped, put into `status`. */
async function partShipped(t: TestContext, s: ShopRefundScenario, status: Waiting, manual = false) {
  if (!manual) {
    const link = await s.db.shoppingOrderLink.create({ data: { orderId: s.orderId, connector: 'woocommerce', externalOrderId: `wc-${s.orderId}` }, select: { id: true } })
    t.after(() => s.db.shoppingOrderLink.deleteMany({ where: { id: link.id } }))
  }
  // A shop order allocates only from storefront-synced warehouses.
  await s.db.warehouse.update({ where: { id: s.mainId }, data: { syncToStore: true } })
  await s.batch()
  await s.ship(2)
  await s.batch()
  if (status !== 'ALLOCATED') {
    const moved = await (await actions()).updateSalesOrderStatus(s.orderId, status)
    assert.equal(moved.success, true, moved.error)
  }
  assert.equal((await orderOf(s)).status, status)
  await forgetOutbox(s)
  attempts.length = 0
  gate = Promise.resolve()
  tracking = { success: true }
  completionShadowed = false
  trackingPushes.length = 0
}

/** ...with the other 3 refunded. */
async function partShippedRestRefunded(t: TestContext, s: ShopRefundScenario, status: Waiting, manual = false) {
  await partShipped(t, s, status, manual)
  await s.refund(3)
  assert.equal((await orderOf(s)).status, status)
  await forgetOutbox(s)
}

const approve = (s: ShopRefundScenario) => s.db.salesOrder.update({
  where: { id: s.orderId },
  data: { withdrawalHoldAt: new Date('2026-01-02T00:00:00Z'), withdrawalApprovedAt: new Date('2026-01-03T00:00:00Z') },
})
const checkShopWarnings = (s: ShopRefundScenario) => s.activity('withdrawal_finished_check_shop_status')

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
        const warnings = await checkShopWarnings(s)
        assert.deepEqual(warnings.map((row) => row.level), ['WARNING'])
        assert.match(warnings[0]!.description, /Check the status of the order in WooCommerce/)
        await finish(s)
        assert.equal((await checkShopWarnings(s)).length, 1, 'once per finish, not on a repeat')
        assert.deepEqual(await s.activity('withdrawal_tracking_not_sent'), [])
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
      assert.match(String(refused.error), /EU withdrawal hold.*Release withdrawal hold.*decide it in WooCommerce/)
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
      assert.match(String(refused.error), /EU withdrawal hold/)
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

test('approved withdrawal on a manual order: finished without a shop-status warning', { skip }, async (t) => {
  await withShopOrder({}, async (s) => {
    await partShippedRestRefunded(t, s, 'ALLOCATED', true)
    await approve(s)
    const shipped = await finish(s)
    assert.equal(shipped.success, true, shipped.error)
    assert.deepEqual(await checkShopWarnings(s), [])
  })
})

test('a shop order with no withdrawal: finished without a shop-status warning', { skip }, async (t) => {
  await withShopOrder({}, async (s) => {
    await partShippedRestRefunded(t, s, 'ALLOCATED')
    const shipped = await finish(s)
    assert.equal(shipped.success, true, shipped.error)
    assert.deepEqual(await checkShopWarnings(s), [])
  })
})

test('approved withdrawal: tracking the shop did not take is said on the order', { skip }, async (t) => {
  await withShopOrder({}, async (s) => {
    await partShippedRestRefunded(t, s, 'ALLOCATED')
    await approve(s)
    await s.db.shipment.updateMany({ where: { orderId: s.orderId }, data: { trackingNumber: 'T1' } })
    tracking = { success: false, error: 'the shop is away' }
    const shipped = await finish(s)
    assert.equal(shipped.success, true, shipped.error)
    const warnings = await s.activity('withdrawal_tracking_not_sent')
    assert.deepEqual(warnings.map((row) => row.level), ['WARNING'])
    assert.match(warnings[0]!.description, /the shop is away/)
  })
})

// Every staff move to SHIPPED, not only the finish through ALLOCATED.
for (const through of ['finish', 'status change'] as const) {
  test(`undecided withdrawal, On Hold, then Allocated, then Shipped by ${through}: refused`, { skip }, async (t) => {
    await withShopOrder({}, async (s) => {
      await partShippedRestRefunded(t, s, 'ON_HOLD')
      await s.db.salesOrder.update({ where: { id: s.orderId }, data: { withdrawalHoldAt: new Date() } })
      const allocated = await (await actions()).updateSalesOrderStatus(s.orderId, 'ALLOCATED')
      assert.equal(allocated.success, true, allocated.error)
      assert.equal(await buttonShown(s), false)
      const refused = through === 'finish' ? await finish(s) : await (await actions()).updateSalesOrderStatus(s.orderId, 'SHIPPED')
      assert.equal(refused.success, false)
      assert.match(String(refused.error), /EU withdrawal hold/)
      assert.equal((await orderOf(s)).status, 'ALLOCATED')
    })
  })
}

/** What runs when a parcel that has already left is recorded as shipped again, and on a warehouse's retried despatch. */
const recordAgain = async (s: ShopRefundScenario) => {
  const parcel = await s.db.shipment.findFirstOrThrow({ where: { orderId: s.orderId }, select: { id: true } })
  return (await import('@/app/actions/allocation')).updateShipmentStatus(parcel.id, 'SHIPPED')
}

for (const status of ['ALLOCATED', 'PROCESSING'] as const) {
  test(`undecided withdrawal, ${status}: recording a shipped parcel again does not ship the order, until the hold is released`, { skip }, async (t) => {
    await withShopOrder({}, async (s) => {
      await partShippedRestRefunded(t, s, status)
      await s.db.salesOrder.update({ where: { id: s.orderId }, data: { withdrawalHoldAt: new Date() } })
      const refused = await recordAgain(s)
      assert.equal(refused.success, false)
      assert.match(String(refused.error), /EU withdrawal hold/)
      assert.equal((await orderOf(s)).status, status)
      assert.deepEqual(await operations(s), [])

      // "Record despatch" releases the hold first, and the order is then closed as before.
      await s.db.salesOrder.update({ where: { id: s.orderId }, data: { withdrawalHoldAt: null } })
      const recorded = await recordAgain(s)
      assert.equal(recorded.success, true, recorded.error)
      assert.equal((await orderOf(s)).status, 'SHIPPED')
      assert.deepEqual(await operations(s), ['order.complete'])
      assert.deepEqual(await checkShopWarnings(s), [])
    })
  })

  test(`approved withdrawal, ${status}: recording a shipped parcel again ships the order without a completion`, { skip }, async (t) => {
    await withShopOrder({}, async (s) => {
      await partShippedRestRefunded(t, s, status)
      await approve(s)
      const recorded = await recordAgain(s)
      assert.equal(recorded.success, true, recorded.error)
      assert.equal((await orderOf(s)).status, 'SHIPPED')
      assert.deepEqual(await operations(s), [])
      const warnings = await checkShopWarnings(s)
      assert.deepEqual(warnings.map((row) => row.level), ['WARNING'])
      assert.match(warnings[0]!.description, /Check the status of the order in WooCommerce/)
      assert.deepEqual(trackingPushes, [s.orderId], 'the tracking numbers are sent, once')
      await recordAgain(s)
      assert.equal((await checkShopWarnings(s)).length, 1)
      assert.equal(trackingPushes.length, 1, 'and not again on a repeat')
    })
  })
}

// A warehouse despatch retried after every parcel has left: it is the path that ships the order with no parcel to move.
for (const decided of [false, true]) {
  test(`warehouse despatch of a finished parcel set, withdrawal ${decided ? 'approved: ships the order without a completion' : 'undecided: refused until the hold is released'}`, { skip }, async (t) => {
    await withShopOrder({}, async (s) => {
      await partShippedRestRefunded(t, s, 'ALLOCATED')
      if (decided) await approve(s)
      else await s.db.salesOrder.update({ where: { id: s.orderId }, data: { withdrawalHoldAt: new Date() } })
      const { applyExternalFulfillmentUpdate } = await import('@/lib/fulfillment/external-fulfillment')
      const despatch = () => applyExternalFulfillmentUpdate({ source: 'mintsoft', lookup: { orderId: s.orderId }, targetShipmentStatus: 'SHIPPED' })
      const first = await despatch()
      if (!decided) {
        assert.equal(first.success, false)
        assert.equal(first.success ? '' : first.refusal, 'shipment_status_transition_failed')
        assert.match(first.success ? '' : first.error, /EU withdrawal hold/)
        assert.equal((await orderOf(s)).status, 'ALLOCATED')
        assert.deepEqual(await operations(s), [])
        await s.db.salesOrder.update({ where: { id: s.orderId }, data: { withdrawalHoldAt: null } })
        const retried = await despatch()
        assert.equal(retried.success, true, retried.success ? '' : retried.error)
      } else {
        assert.equal(first.success, true, first.success ? '' : first.error)
      }
      assert.equal((await orderOf(s)).status, 'SHIPPED')
      assert.deepEqual(await operations(s), decided ? [] : ['order.complete'])
      assert.equal((await checkShopWarnings(s)).length, decided ? 1 : 0)
      assert.deepEqual(trackingPushes, decided ? [s.orderId] : [], 'after an approval the tracking is sent here, once')
    })
  })
}

// The storefront's own sync and the delivery jobs carry an internal token: the refusal is for staff only.
for (const token of ['INTERNAL_STATUS_TRANSITION_BYPASS', 'INTERNAL_STATUS_TRANSITION_AUTH_ONLY'] as const) {
  test(`undecided withdrawal: a move carrying ${token} is not refused`, { skip }, async (t) => {
    await withShopOrder({}, async (s) => {
      await partShippedRestRefunded(t, s, 'ALLOCATED')
      await s.db.salesOrder.update({ where: { id: s.orderId }, data: { withdrawalHoldAt: new Date() } })
      const tokens = await import('@/lib/sales/status-transition-bypass')
      const moved = await (await actions()).applySalesOrderStatusTransition(s.orderId, 'SHIPPED', undefined, { pushStatusToWooCommerce: false, internalBypassToken: tokens[token] })
      assert.equal(moved.success, true, moved.error)
      assert.equal((await orderOf(s)).status, 'SHIPPED')
    })
  })
}

const trackingWarnings = (s: ShopRefundScenario) => s.activity('withdrawal_tracking_not_sent')
for (const manual of [false, true]) {
  test(`tracking failing on a ${manual ? 'manual order with an approved withdrawal' : 'shop order with no withdrawal'} raises no withdrawal warning`, { skip }, async (t) => {
    await withShopOrder({}, async (s) => {
      await partShippedRestRefunded(t, s, 'ALLOCATED', manual)
      await s.db.shipment.updateMany({ where: { orderId: s.orderId }, data: { trackingNumber: 'T1' } })
      if (manual) await approve(s)
      tracking = { success: false, error: 'the shop is away' }
      const shipped = await finish(s)
      assert.equal(shipped.success, true, shipped.error)
      assert.deepEqual(await trackingWarnings(s), [])
    })
  })
}

test('a shop order with no withdrawal and no completion job: tracking failing raises no withdrawal warning', { skip }, async (t) => {
  await withShopOrder({}, async (s) => {
    await partShippedRestRefunded(t, s, 'ALLOCATED')
    await s.db.shipment.updateMany({ where: { orderId: s.orderId }, data: { trackingNumber: 'T1' } })
    completionShadowed = true
    tracking = { success: false, error: 'the shop is away' }
    const shipped = await finish(s)
    assert.equal(shipped.success, true, shipped.error)
    assert.deepEqual(await operations(s), [], 'precondition: no completion job, so only the tracking was attempted')
    assert.deepEqual(await trackingWarnings(s), [])
  })
})

/** The guards of the SHIPPED step hold for an APPROVED order as for any other. */
const APPROVED_GUARDS: Array<{ name: string; arrange: (s: ShopRefundScenario) => Promise<unknown>; refusal: RegExp }> = [
  { name: 'units still owed', arrange: (s) => s.refund(2), refusal: /still owes units that have not shipped/ },
  { name: 'a parcel not yet shipped', arrange: async (s) => { await s.draft(1); await s.refund(2) }, refusal: /Ship individual shipments first/ },
  { name: 'a refund waiting for its accounting', arrange: (s) => s.refundWaiting(3), refusal: /still has accounting to finish/ },
]
for (const guard of APPROVED_GUARDS) {
  test(`approved withdrawal, ${guard.name}: the finish is refused`, { skip }, async (t) => {
    await withShopOrder({}, async (s) => {
      await partShipped(t, s, 'ALLOCATED')
      await guard.arrange(s)
      await approve(s)
      const refused = await finish(s)
      assert.equal(refused.success, false)
      assert.match(String(refused.error), guard.refusal)
      assert.equal((await orderOf(s)).status, 'ALLOCATED')
      assert.deepEqual(await checkShopWarnings(s), [])
    })
  })
}

test('approved withdrawal: tracking refused on a parcel recorded again is said on the order', { skip }, async (t) => {
  await withShopOrder({}, async (s) => {
    await partShippedRestRefunded(t, s, 'ALLOCATED')
    await approve(s)
    await s.db.shipment.updateMany({ where: { orderId: s.orderId }, data: { trackingNumber: 'T1' } })
    tracking = { success: false, error: 'the shop is away' }
    const recorded = await recordAgain(s)
    assert.equal(recorded.success, true, recorded.error)
    assert.equal((await trackingWarnings(s)).length, 1)
  })
})

test('approved withdrawal: a despatch the shop itself reported sends nothing back', { skip }, async (t) => {
  await withShopOrder({}, async (s) => {
    await partShippedRestRefunded(t, s, 'ALLOCATED')
    await approve(s)
    const { applyExternalFulfillmentUpdate } = await import('@/lib/fulfillment/external-fulfillment')
    const reported = await applyExternalFulfillmentUpdate({ source: 'woocommerce', lookup: { orderId: s.orderId }, targetShipmentStatus: 'SHIPPED', storefrontAlreadyCompleted: true })
    assert.equal(reported.success, true, reported.success ? '' : reported.error)
    assert.equal((await orderOf(s)).status, 'SHIPPED')
    assert.deepEqual(trackingPushes, [])
  })
})
