import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A HAND-LINKED ORDER IS HANDLED OUTSIDE IMPORT.
 *
 * An operator linked a hand-made sales order to a WooCommerce order the strict store-credit check refused. These drive the SHIPPED modules (the withdrawal
 * wrapper every import route goes through, the update path, the status sync, both refund routes, the outbound status push) against a database that
 * answers ONLY the link read and throws on any other access, so "the order is untouched" is proved by the absence of every other read and write.
 */

const calls: string[] = []
let handLinked = true

const link = () => ({ handLinked, order: { id: 'so-hand', externalOrderNumber: '920', status: 'PROCESSING', withdrawalHoldAt: null, withdrawalApprovedAt: null } })
const linkDelegate = {
  findUnique: async () => { calls.push('shoppingOrderLink.findUnique'); return link() },
  findFirst: async () => { calls.push('shoppingOrderLink.findFirst'); return { handLinked, externalOrderId: '920', externalOrderNumber: '920' } },
}
const surfaceLog = {
  findFirst: async () => null,
  update: async () => { calls.push('surface:update') },
  create: async () => { calls.push('surface:create') },
  deleteMany: async () => { calls.push('surface:deleteMany'); return { count: 0 } },
}
const forbidden = (name: string) => new Proxy({}, { get: (_t, prop) => { throw new Error(`unexpected database access: ${name}.${String(prop)}`) } })
const fakeDb = new Proxy({} as Record<string, unknown>, {
  get: (_t, prop) => {
    if (prop === 'shoppingOrderLink') return linkDelegate
    if (prop === 'salesOrder') return { findUnique: async () => { calls.push('salesOrder.findUnique'); return { externalOrderNumber: '920', trackingNumber: null, shippingService: null, shoppingLinks: [{ externalOrderId: '920', externalOrderNumber: '920', handLinked }] } } }
    if (prop === 'then') return undefined
    // The ONE thing a hand-linked delivery may still write: the operator-facing status row (surfaced or re-armed). Recorded as 'surface:*' and kept out of the
    // "nothing else touched" assertions below, which are about the ORDER.
    if (prop === 'shoppingSyncLog') return surfaceLog
    if (prop === 'wmsOrderPushLink') return { findUnique: async () => null }
    if (prop === '$transaction') return async (fn: (t: unknown) => unknown) => fn({ $queryRaw: async () => [], wmsOrderPushLink: { findUnique: async () => null }, shoppingSyncLog: surfaceLog, wmsOperatorTask: { createMany: async () => ({ count: 0 }) } })
    return forbidden(String(prop))
  },
})

const fetched: string[] = []
mock.module('@/lib/db', { namedExports: { db: fakeDb } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => { calls.push('surface:logActivity') } } })
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP', resolveBaseCurrencyCode: async () => 'GBP' } })
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    MAX_WC_PAGE_WALK_PAGES: 5,
    wcFetch: async (path: string) => { fetched.push(path); return { data: null, error: 'unreadable', totalPages: 0, totalItems: 0 } },
    wcPut: async (path: string) => { fetched.push(`PUT ${path}`); return { data: null } },
    wcPost: async (path: string) => { fetched.push(`POST ${path}`); return { data: null } },
    describeUnendedWcPageWalk: (what: string) => what,
    describeUnreadWcPage: (what: string) => what,
  },
})

/** The ORIGINAL payload the strict check refused: store credit, a contribution, and (paid variant) a payment date. */
function creditPayload(overrides: Record<string, unknown> = {}) {
  return {
    id: 920, number: '920', status: 'processing', order_key: 'wc_order_920', currency: 'GBP', total: '110.02', prices_include_tax: false,
    date_created_gmt: '2026-08-01T09:00:00', date_modified_gmt: '2026-08-01T10:00:00', billing: { first_name: 'A', last_name: 'B' }, shipping: {},
    line_items: [{ id: 1, total: '100.00', total_tax: '20.00' }], fee_lines: [], tax_lines: [], shipping_lines: [], customer_note: 'a note',
    coupon_lines: [{ id: 1, code: 'sc', discount: '10.00', discount_tax: '0.00', meta_data: [{ id: 1, key: 'coupon_info', value: '[1,"sc","smart_coupon","10"]' }] }],
    meta_data: [{ id: 2, key: 'smart_coupons_contribution', value: { sc: 10 } }],
    ...overrides,
  }
}

/** What the delivery did to the ORDER side: everything but the status row's own writes. */
const orderCalls = () => calls.filter((c) => !c.startsWith('surface:'))

function reset(linked = true) {
  calls.length = 0
  fetched.length = 0
  handLinked = linked
}

test('the withdrawal wrapper every import route uses answers hand-linked and never runs the import', async () => {
  reset()
  const { importWcOrderGuarded } = await import('@/lib/connectors/woocommerce/sync/withdrawal')
  let ran = false
  const outcome = await importWcOrderGuarded(creditPayload() as never, async () => { ran = true; return { success: true } })
  assert.equal(outcome.outcome, 'hand-linked')
  assert.equal(ran, false)
  assert.deepEqual(orderCalls().filter((c, i, a) => a.indexOf(c) === i), ['shoppingOrderLink.findUnique'], 'only the link was read')
})

test('the update path writes nothing for the ORIGINAL credit payload, a paid payload and an edited payload: no hold, no receipt, no review', async () => {
  reset()
  const { updateExistingWcOrderFromPayload } = await import('@/lib/connectors/woocommerce/sync/order-import')
  for (const payload of [creditPayload(), creditPayload({ date_paid_gmt: '2026-08-02T09:00:00' }), creditPayload({ billing: { first_name: 'Changed' }, customer_note: 'edited', status: 'completed' })]) {
    const outcome = await updateExistingWcOrderFromPayload('so-hand', payload as never, 'pay-1')
    assert.deepEqual(outcome, { blocked: false })
  }
  assert.deepEqual([...new Set(orderCalls())], ['shoppingOrderLink.findUnique'], 'no transaction, no order read or write, no activity entry (an unexpected access throws)')
})

test('a status change is not applied (no transition, no withdrawal, no fulfilment flow)', async () => {
  reset()
  const { syncWcOrderStatus } = await import('@/lib/connectors/woocommerce/sync/order-status')
  assert.deepEqual(await syncWcOrderStatus(creditPayload({ status: 'completed' }) as never), { success: true })
  assert.deepEqual(await syncWcOrderStatus(creditPayload({ status: 'pending-wdraw' }) as never), { success: true })
  assert.deepEqual([...new Set(orderCalls())], ['shoppingOrderLink.findUnique'])
})

test('a refund is not replayed: the sweep reads nothing from the store, and a single refund delivery is a terminal, handled ending', async () => {
  reset()
  const { syncRefundsForOrder, syncWcRefund, refundIsInIms, refundOutcomeFailed } = await import('@/lib/connectors/woocommerce/sync/refund-sync')
  const sweep = await syncRefundsForOrder(920)
  assert.deepEqual(sweep, { synced: 0, fetched: 0, unapplied: 0, outstanding: 0, complete: true })
  assert.deepEqual(fetched, [], 'the store is not asked for refunds')

  let createdRefund = false
  const refundDb = {
    salesOrder: { findFirst: async () => ({ id: 'so-hand', shoppingLinks: [{ handLinked: true }] }) },
    salesOrderRefund: new Proxy({}, { get: () => { createdRefund = true; throw new Error('a refund row was touched') } }),
    warehouse: forbidden('warehouse'), shoppingSyncLog: forbidden('shoppingSyncLog'), wmsOperatorTask: forbidden('wmsOperatorTask'),
    $transaction: async () => { throw new Error('a transaction was opened') },
  }
  const result = await syncWcRefund(920, { id: 7001, parent_id: 920, amount: '5.00', line_items: [], shipping_lines: [], fee_lines: [] } as never, { db: refundDb as never })
  assert.equal(result.outcome, 'handled-unapplied-terminal')
  assert.equal(refundIsInIms(result.outcome), false)
  assert.equal(refundOutcomeFailed(result.outcome), false, 'not a failure: the delivery is acknowledged')
  assert.equal(createdRefund, false)
})

test('a withdrawal delivery for the order is answered as surfaced (not applied) and records no tombstone', async () => {
  reset()
  const { applyWithdrawalToLinkedOrder } = await import('@/lib/connectors/woocommerce/sync/withdrawal')
  assert.equal(await applyWithdrawalToLinkedOrder(creditPayload({ status: 'pending-wdraw' }) as never), 'surfaced')
  assert.deepEqual([...new Set(orderCalls())], ['shoppingOrderLink.findUnique'], 'no hold, no tombstone, nothing else read')
})

test('IMS never writes to the storefront order of a hand-linked order (completion write-back)', async () => {
  reset()
  const { pushImsStatusToWc } = await import('@/lib/connectors/woocommerce/sync/order-status')
  assert.deepEqual(await pushImsStatusToWc('so-hand', 'COMPLETED' as never), { kind: 'not-applicable' })
  assert.deepEqual(fetched, [], 'no read and no write on the storefront order')
})

test('the same calls DO act on an ordinary (not hand-linked) link: the guard is the link flag, nothing else', async () => {
  reset(false)
  const { syncRefundsForOrder } = await import('@/lib/connectors/woocommerce/sync/refund-sync')
  await syncRefundsForOrder(920).catch(() => undefined)
  assert.ok(fetched.length > 0 || calls.length > 1, 'an ordinary order still reaches the refund read')
})
