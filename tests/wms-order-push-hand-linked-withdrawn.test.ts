import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A HAND-LINKED ORDER WHOSE WOOCOMMERCE ORDER WAS WITHDRAWN BEFORE THE LINK IS STILL PUSHED TO THE WAREHOUSE.
 *
 * The refused WooCommerce order keeps its withdrawal status after the operator links a hand-made order to it. That status must only surface an exception
 * for the operator: the live withdrawal screen, the post-create read, the local evidence screen and the tombstone read must not treat the order as withdrawn.
 * The real withdrawal readers and the real push sweep run here against a fake database that APPLIES the `handLinked` filter.
 */

type Link = { orderId: string; externalOrderId: string; handLinked: boolean }
const links: Link[] = [
  { orderId: 'so-hand', externalOrderId: '920', handLinked: true },
  { orderId: 'so-woo', externalOrderId: '921', handLinked: false },
]
const tombstones: string[] = []
const openRows: Array<{ entityId: string; recordKind: string; status: string }> = []
const surfaced: Array<Record<string, unknown>> = []
const liveStatus: Record<string, string> = { '920': 'pending-wdraw', '921': 'pending-wdraw' }

const tx = {
  $queryRaw: async () => [],
  shoppingSyncLog: {
    findFirst: async () => null,
    update: async () => undefined,
    deleteMany: async () => undefined,
    create: async (a: { data: Record<string, unknown> }) => { surfaced.push(a.data) },
  },
}
function matches(link: Link, where: { orderId?: string | { in: string[] }; handLinked?: boolean }) {
  const o = where.orderId
  if (typeof o === 'string' && link.orderId !== o) return false
  if (o && typeof o === 'object' && !o.in.includes(link.orderId)) return false
  if (where.handLinked !== undefined && link.handLinked !== where.handLinked) return false
  return true
}
mock.module('@/lib/db', {
  namedExports: {
    db: {
      shoppingOrderLink: {
        findMany: async ({ where }: { where: { orderId: { in: string[] }; handLinked?: boolean } }) => links.filter((l) => matches(l, where)),
        findFirst: async ({ where }: { where: { orderId: string; handLinked?: boolean } }) => links.find((l) => matches(l, where)) ?? null,
        findUnique: async ({ where }: { where: { connector_externalOrderId: { externalOrderId: string } } }) =>
          links.find((l) => l.externalOrderId === where.connector_externalOrderId.externalOrderId) ?? null,
      },
      wcWithdrawalSuppression: {
        upsert: async ({ create }: { create: { externalOrderId: string } }) => { tombstones.push(create.externalOrderId); return create },
        findUnique: async () => null,
        findMany: async () => [],
      },
      shoppingSyncLog: {
        findMany: async ({ where }: { where: { entityId: { in: string[] }; recordKind: string; status: string } }) =>
          openRows.filter((r) => where.entityId.in.includes(r.entityId) && r.recordKind === where.recordKind && r.status === where.status),
      },
      salesOrder: { findMany: async () => [] },
      $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
    },
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('@/lib/settings-store', { namedExports: { getSettingValues: async () => new Map<string, string>(), getSettingValue: async () => null } })
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string, params: Record<string, string> = {}) => {
      if (path === '/orders') {
        const ids = (params.include ?? '').split(',').filter(Boolean)
        const wanted = (params.status ?? '').split(',').filter(Boolean)
        return { data: ids.filter((id) => wanted.includes(liveStatus[id])).map((id) => ({ id: Number(id), number: id, status: liveStatus[id] })), error: null }
      }
      const byId = path.match(/^\/orders\/(\d+)$/)
      if (byId) return { data: { id: Number(byId[1]), number: byId[1], status: liveStatus[byId[1]] }, error: null }
      return { data: [], error: null }
    },
    wcPost: async () => ({ data: null, error: null }),
    wcPut: async () => ({ data: null, error: null }),
  },
})

function reset() { tombstones.length = 0; surfaced.length = 0; openRows.length = 0 }

test('the live screen leaves a hand-linked order pushable, still fences an imported one, and surfaces nothing for the screen alone', async () => {
  reset()
  const { screenLiveWithdrawals } = await import('../lib/connectors/woocommerce/sync/withdrawal.ts')
  const { withdrawn } = await screenLiveWithdrawals(['so-hand', 'so-woo'])
  assert.deepEqual([...withdrawn], ['so-woo'])
  assert.deepEqual(tombstones, ['921'], 'no tombstone for the hand-linked order')
})

test('the post-create live read and the standing tombstone read say not withdrawn for a hand-linked order', async () => {
  reset()
  const { readLiveWithdrawalForOrder, readStandingWithdrawalTombstone } = await import('../lib/connectors/woocommerce/sync/withdrawal.ts')
  assert.deepEqual(await readLiveWithdrawalForOrder('so-hand'), { withdrawn: false, approved: false })
  assert.deepEqual(await readStandingWithdrawalTombstone('so-hand'), { standing: false })
  assert.equal((await readLiveWithdrawalForOrder('so-woo'))?.withdrawn, true)
})

test('recording a suppression for a hand-linked order surfaces it, writes no tombstone and answers not withdrawn; applying reports surfaced', async () => {
  reset()
  const { recordWithdrawalSuppressionIfWithdrawn, applyWithdrawalToLinkedOrder } = await import('../lib/connectors/woocommerce/sync/withdrawal.ts')
  const wc = { id: 920, number: '920', status: 'pending-wdraw' }
  assert.equal(await recordWithdrawalSuppressionIfWithdrawn(wc), false)
  assert.deepEqual(tombstones, [])
  assert.equal(surfaced.length, 1)
  assert.equal(await applyWithdrawalToLinkedOrder(wc as never), 'surfaced')
})

async function sweep() {
  const { runWmsOrderPushSweepCore } = await import('../lib/domain/wms/order-push-sweep.ts')
  const wd = await import('../lib/connectors/woocommerce/sync/withdrawal.ts')
  const claims: string[] = []
  let pushed = 0
  const cand = {
    id: 'so-hand', orderNumber: 'SO-H', externalOrderNumber: null, currency: 'GBP', customerName: 'Jane Doe', customerEmail: 'jane@example.com',
    customerVatNumber: null, shippingAddress: { line1: '1 St', city: 'Leeds', postcode: 'LS1', country: 'GB' }, shippingService: 'Royal Mail',
    subtotalForeign: 10, shippingForeign: 0, taxForeign: 0, taxRatePercent: null, pricesIncludeVat: false, discountAmount: 0, totalForeign: 10,
    shipFromWarehouseId: 'wh-1', pushAttempts: 0, lines: [{ sku: 'A', qty: 1, taxForeign: 0, totalForeign: 10, description: 'Widget' }],
  }
  const port = {
    activeBindings: async () => [{ warehouseId: 'wh-1', externalWarehouseId: '301' }],
    releasableHeldOrders: async () => [],
    createCandidates: async () => [cand],
    claimForCreate: async (orderId: string) => { claims.push(orderId); return 'CLAIMED' as const },
    recordValidationFailure: async () => { throw new Error('not expected') },
    verifiableLinks: async () => [], updatableLinks: async () => [], holdableLinks: async () => [], cancellableLinks: async () => [],
    upsertByOrder: async () => undefined, updateLink: async () => undefined, updateLinkIfState: async () => { throw new Error('not expected') },
    updateLinkByOrder: async () => undefined,
    readWithdrawalState: async () => ({ withdrawalHoldAt: null, withdrawalApprovedAt: null }),
    verifyWithdrawalFence: wd.verifyWithdrawalFenceForPush,
    recordEvent: async () => undefined,
    screenLiveWithdrawals: wd.screenLiveWithdrawalsForPush,
    readLiveWithdrawal: wd.readLiveWithdrawalForOrder,
    readWithdrawalTombstone: wd.readStandingWithdrawalTombstone,
  }
  const connector = {
    verifyPushedOrder: undefined,
    pushOrder: async () => { pushed += 1; return { externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW' as const } },
    updateOrder: async () => ({ updated: true, status: 'NEW' }),
    cancelOrder: async () => ({ cancelled: true, status: 'CANCELLED' }),
    addOrderComment: undefined,
  }
  await runWmsOrderPushSweepCore(connector as never, 'mintsoft', port as never, { now: () => new Date('2026-08-20T00:00:00.000Z') })
  return { pushed, claims }
}

test('the push sweep pushes a hand-linked order whose WooCommerce order was withdrawn before the link (no open row)', async () => {
  reset()
  const { pushed, claims } = await sweep()
  assert.equal(pushed, 1, 'the order reached the warehouse')
  assert.deepEqual(claims, ['so-hand'])
})

test('an OPEN hand-linked status row (a withdrawal or a cancel, before or after the link) holds the push; Mark handled releases it', async () => {
  for (const status of ['pending-wdraw', 'cancelled']) {
    reset()
    liveStatus['920'] = status
    openRows.push({ entityId: 'so-hand', recordKind: 'wc_hand_linked_status_change', status: 'QUARANTINED' })
    const wd = await import('../lib/connectors/woocommerce/sync/withdrawal.ts')
    assert.equal(await wd.verifyWithdrawalFenceForPush('so-hand'), false, `the claim fence holds a ${status} order`)
    assert.ok((await wd.screenLiveWithdrawalsForPush(['so-hand'])).has('so-hand'))
    const held = await sweep()
    assert.equal(held.pushed, 0, `${status}: nothing was sent to the warehouse`)
    assert.deepEqual(held.claims, [])

    openRows.length = 0 // Mark handled: the row is resolved (no longer QUARANTINED)
    assert.equal(await wd.verifyWithdrawalFenceForPush('so-hand'), true)
    const released = await sweep()
    assert.equal(released.pushed, 1, `${status}: released once handled`)
  }
  liveStatus['920'] = 'pending-wdraw'
})
