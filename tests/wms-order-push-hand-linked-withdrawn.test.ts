import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'

/**
 * A HAND-LINKED ORDER WHOSE WOOCOMMERCE ORDER IS CANCELLED OR WITHDRAWN IS NEVER SHIPPED UNSEEN (the risk is the warehouse despatching a cancelled order).
 *
 * The real withdrawal readers and the real push sweep run here against a fake database that APPLIES every `where` it is given. The fence is the OPEN
 * hand-linked status row: written by the delivery that carried the status, or from the sweep's own batched read when that delivery was lost; checked by the
 * pre-push screen, the claim fence and the claim under the order lock; released only by Mark handled.
 */

type Row = Record<string, unknown> & { id: string }
type Link = { orderId: string; connector: string; externalOrderId: string; handLinked: boolean }
const links: Link[] = [
  { orderId: 'so-hand', connector: 'woocommerce', externalOrderId: '920', handLinked: true },
  { orderId: 'so-woo', connector: 'woocommerce', externalOrderId: '921', handLinked: false },
]
const tombstones: string[] = []
const logs: Row[] = []
let nextId = 1
const liveStatus: Record<string, string> = { '920': 'pending-wdraw', '921': 'pending-wdraw' }
let failLogWrites = false

function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, want]) => {
    const have = row[key]
    if (want && typeof want === 'object' && 'in' in (want as object)) return ((want as { in: unknown[] }).in).includes(have)
    return have === want
  })
}
const logTable = {
  findFirst: async ({ where }: { where: Record<string, unknown> }) => logs.find((r) => matches(r, where)) ?? null,
  findMany: async ({ where }: { where: Record<string, unknown> }) => logs.filter((r) => matches(r, where)),
  create: async ({ data }: { data: Record<string, unknown> }) => { if (failLogWrites) throw new Error('pool timeout'); logs.push({ id: `log-${nextId++}`, ...data }) },
  update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => { Object.assign(logs.find((r) => r.id === where.id)!, data) },
  deleteMany: async ({ where }: { where: Record<string, unknown> }) => { const hit = logs.filter((r) => matches(r, where)); for (const r of hit) logs.splice(logs.indexOf(r), 1); return { count: hit.length } },
}
mock.module('@/lib/db', {
  namedExports: {
    db: {
      shoppingOrderLink: {
        findMany: async ({ where }: { where: Record<string, unknown> }) => links.filter((l) => matches(l, where)),
        findFirst: async ({ where }: { where: Record<string, unknown> }) => links.find((l) => matches(l, where)) ?? null,
        findUnique: async ({ where }: { where: { connector_externalOrderId: { externalOrderId: string } } }) =>
          links.find((l) => l.externalOrderId === where.connector_externalOrderId.externalOrderId) ?? null,
      },
      wcWithdrawalSuppression: {
        upsert: async ({ create }: { create: { externalOrderId: string } }) => { tombstones.push(create.externalOrderId); return create },
        findUnique: async () => null,
        findMany: async () => [],
      },
      shoppingSyncLog: logTable,
      wmsOrderPushLink: { findUnique: async () => null },
      wmsOperatorTask: { createMany: async () => ({ count: 0 }) },
      salesOrder: { findMany: async () => [] },
      $transaction: async (fn: (t: unknown) => unknown) => fn({ $queryRaw: async () => [], wmsOrderPushLink: { findUnique: async () => null }, shoppingSyncLog: logTable, wmsOperatorTask: { createMany: async () => ({ count: 0 }) } }),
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

function reset() {
  tombstones.length = 0; logs.length = 0; failLogWrites = false
  liveStatus['920'] = 'pending-wdraw'; liveStatus['921'] = 'pending-wdraw'
}
const open = () => logs.filter((r) => r.recordKind === 'wc_hand_linked_status_change' && r.status === 'QUARANTINED')
const wd = () => import('../lib/connectors/woocommerce/sync/withdrawal.ts')
const markHandled = () => { for (const r of open()) r.status = 'SYNCED' }
const openRow = (orderId = 'so-hand') => ({ id: `seed-${nextId++}`, connector: 'woocommerce', direction: 'FROM_CONNECTOR', entityType: 'SalesOrderHandLinkedStatus', recordKind: 'wc_hand_linked_status_change', status: 'QUARANTINED', entityId: orderId, externalId: '920', payload: { fingerprint: '["cancelled","cancelled"]', kind: 'cancelled' } })

/** The real sweep against the real readers. `claim` lets a test stand in for claimForCreate (the real one is a DB transaction). */
async function sweep(claim?: (orderId: string) => Promise<'CLAIMED' | 'SKIPPED'>, afterFence?: () => void) {
  const { runWmsOrderPushSweepCore } = await import('../lib/domain/wms/order-push-sweep.ts')
  const w = await wd()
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
    claimForCreate: async (orderId: string) => { claims.push(orderId); return claim ? claim(orderId) : ('CLAIMED' as const) },
    recordValidationFailure: async () => { throw new Error('not expected') },
    verifiableLinks: async () => [], updatableLinks: async () => [], holdableLinks: async () => [], cancellableLinks: async () => [],
    upsertByOrder: async () => undefined, updateLink: async () => undefined, updateLinkIfState: async () => { throw new Error('not expected') },
    updateLinkByOrder: async () => undefined,
    readWithdrawalState: async () => ({ withdrawalHoldAt: null, withdrawalApprovedAt: null }),
    verifyWithdrawalFence: async (id: string) => { const ok = await w.verifyWithdrawalFenceForPush(id); afterFence?.(); return ok },
    recordEvent: async () => undefined,
    screenLiveWithdrawals: w.screenLiveWithdrawalsForPush,
    readLiveWithdrawal: w.readLiveWithdrawalForOrder,
    readWithdrawalTombstone: w.readStandingWithdrawalTombstone,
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

test('the live screen holds a hand-linked order whose Woo order is withdrawn or cancelled even when the delivery was LOST (no row): it raises the row from the sweep itself', async () => {
  for (const status of ['pending-wdraw', 'cancelled']) {
    reset()
    liveStatus['920'] = status
    const { withdrawn } = await (await wd()).screenLiveWithdrawals(['so-hand', 'so-woo'])
    assert.ok(withdrawn.has('so-hand'), `${status}: held`)
    assert.equal(open().length, 1, `${status}: the row was raised for the operator`)
    assert.deepEqual(tombstones.filter((t) => t === '920'), [], 'no tombstone is ever written for the hand-linked order')
  }
})

test('the imported order in the same batch is still fenced by its tombstone path, unchanged', async () => {
  reset()
  const { withdrawn } = await (await wd()).screenLiveWithdrawals(['so-hand', 'so-woo'])
  assert.ok(withdrawn.has('so-woo'))
  assert.deepEqual(tombstones, ['921'])
})

test('the sweep does NOT push a held hand-linked order (withdrawal or cancel), and pushes it once the operator has marked it handled', async () => {
  for (const status of ['pending-wdraw', 'cancelled']) {
    reset()
    liveStatus['920'] = status
    liveStatus['921'] = 'processing'
    const held = await sweep()
    assert.equal(held.pushed, 0, `${status}: nothing reached the warehouse`)
    assert.deepEqual(held.claims, [])
    assert.equal(open().length, 1)

    markHandled() // the operator decided; Woo still says the same status
    const released = await sweep()
    assert.equal(released.pushed, 1, `${status}: released once handled, and the same status does not hold it again`)
    assert.equal(open().length, 0, 'no new row for the unchanged status')
  }
})

test('a hand-linked order whose Woo status is ordinary is pushed like any IMS order', async () => {
  reset()
  liveStatus['920'] = 'processing'
  assert.equal((await sweep()).pushed, 1)
})

test('FAIL CLOSED: when the row cannot be written the order is held for this sweep, not pushed', async () => {
  reset()
  failLogWrites = true
  const held = await sweep()
  assert.equal(held.pushed, 0)
  assert.equal(open().length, 0)
})

test('RACE: a row written AFTER the screen and the fence read and BEFORE the claim stops the push (the claim honours the row under the order lock)', async () => {
  reset()
  liveStatus['920'] = 'processing' // the screen sees nothing wrong
  // The claim stands in for claimForCreate, which checks the open row under the sales_orders lock.
  const claimHonouringRow = async (orderId: string) => (open().some((r) => r.entityId === orderId) ? ('SKIPPED' as const) : ('CLAIMED' as const))
  const raced = await sweep(claimHonouringRow, () => { logs.push(openRow()) }) // the webhook commits between the fence read and the claim
  assert.equal(raced.pushed, 0, 'not pushed')
  assert.deepEqual(raced.claims, ['so-hand'], 'the claim was attempted and refused')
})

test('the REAL claimForCreate re-checks the open row inside the order lock, before any claim write', () => {
  const src = readFileSync(new URL('../lib/domain/wms/order-push-sweep.ts', import.meta.url), 'utf8')
  const start = src.indexOf('async claimForCreate(')
  const body = src.slice(start, start + 12000)
  const lock = body.indexOf('FOR UPDATE')
  const check = body.indexOf('wcHandLinkedStatusWhere()')
  const write = body.indexOf('wmsOrderPushLink.upsert')
  assert.ok(lock > 0 && check > lock, 'the check follows the lock')
  assert.ok(write < 0 || check < write, 'and precedes the claim write')
  assert.match(body.slice(check, check + 200), /SKIPPED/)
})

test('post-create and verify re-checks HOLD (reversibly, never cancel) a hand-linked order with an open row, and read clean without one', async () => {
  reset()
  const w = await wd()
  assert.deepEqual(await w.readLiveWithdrawalForOrder('so-hand'), { withdrawn: false, approved: false })
  assert.deepEqual(await w.readStandingWithdrawalTombstone('so-hand'), { standing: false })
  logs.push(openRow())
  assert.deepEqual(await w.readLiveWithdrawalForOrder('so-hand'), { withdrawn: true, approved: false }, 'approved:false is the reversible hold, never a cancel')
  assert.deepEqual(await w.readStandingWithdrawalTombstone('so-hand'), { standing: true })
  assert.equal(await w.verifyWithdrawalFenceForPush('so-hand'), false)
})
