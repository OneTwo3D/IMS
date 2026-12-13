import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * Linking a hand-made order removes a withdrawal tombstone recorded for the refused WooCommerce order BEFORE the link, in the same transaction as the link,
 * so the order can still be pushed to the warehouse; and the push gates ignore a tombstone for a hand-linked order.
 */

const calls: string[] = []
let tombstones = 1

const tx = {
  shoppingSyncLog: {
    findUnique: async () => ({ id: 'row1', status: 'PENDING', payload: { queue: 'x', connector: 'woocommerce', externalOrderId: '920', externalOrderNumber: '920', reason: 'coupon_refused', manualImport: { currency: 'GBP', orderTotal: '110.00' } } }),
    update: async () => { calls.push('row.resolve') },
  },
  salesOrder: { findUnique: async () => ({ id: 'so-hand', orderNumber: 'SO-1', externalOrderNumber: null, currency: 'GBP', totalForeign: { toString: () => '110.00' }, customerName: null, customerEmail: null, customer: null }) },
  shoppingOrderLink: { findFirst: async () => null, create: async (a: { data: { handLinked: boolean } }) => { calls.push(`link.create handLinked=${a.data.handLinked}`) } },
  wcWithdrawalSuppression: { findUnique: async () => (tombstones > 0 ? { wcStatus: 'pending-wdraw' } : null), deleteMany: async (a: { where: { externalOrderId: string } }) => { calls.push(`tombstone.delete ${a.where.externalOrderId}`); const count = tombstones; tombstones = 0; return { count } } },
}
const logged: Array<{ description: string }> = []
mock.module('@/lib/db', { namedExports: { db: { $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx), ...tx } } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (e: { description: string }) => { logged.push(e) } } })
const surfaced: Array<Record<string, unknown>> = []
let live: { status: string } | null = null
mock.module('@/lib/connectors/woocommerce/sync/hand-link', { namedExports: { surfaceHandLinkedWooStatusChange: async (o: Record<string, unknown>) => { surfaced.push(o); return true } } })
mock.module('@/lib/connectors/woocommerce/sync/withdrawal', { namedExports: { readLiveWcOrder: async () => live } })
mock.module('@/lib/domain/sales/wc-sync-row-families', { namedExports: { WC_ADMISSION_REFUSAL_QUEUE_MARKER: 'x' } })

test('linking deletes the withdrawal tombstone of that WooCommerce order with the link, and tells the operator', async () => {
  const { linkHandMadeOrderToWcRefusal } = await import('@/lib/connectors/woocommerce/sync/order-admission')
  const result = await linkHandMadeOrderToWcRefusal({ rowId: 'row1', salesOrderId: 'so-hand' })
  assert.equal(result.success, true)
  assert.deepEqual(calls, ['link.create handLinked=true', 'tombstone.delete 920', 'row.resolve'])
  assert.match(logged[0].description, /withdrawal or cancellation.*before the link/)
  // SURFACING AT LINK TIME: the withdrawal recorded before the link raises the open row (so the order is held until handled), from the recorded status when the live read fails.
  assert.equal(surfaced.length, 1)
  assert.deepEqual(surfaced[0], { id: '920', number: '920', status: 'pending-wdraw' })
})

test('linking surfaces the LIVE status of the WooCommerce order when it can be read (a cancelled order with no tombstone)', async () => {
  calls.length = 0; surfaced.length = 0; tombstones = 0; live = { status: 'cancelled' }
  const { linkHandMadeOrderToWcRefusal } = await import('@/lib/connectors/woocommerce/sync/order-admission')
  assert.equal((await linkHandMadeOrderToWcRefusal({ rowId: 'row1', salesOrderId: 'so-hand' })).success, true)
  assert.equal(surfaced[0].status, 'cancelled')
})
