import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test from 'node:test'
import { BATCH_TYPES, accountingSettings, withShopOrder, type ShopRefundScenario } from './shop-refund-fixtures'

/**
 * AN ORDER THAT STOPS BEING FULLY REFUNDED IS NOT DEFERRED A SECOND TIME. A full refund clears the order's "revenue deferred"
 * mark (the stored amount stays); when a later refund that leaves something, or a deleted refund, takes the order off FULL, the
 * nightly batch must not select it for Group A1 again, and goods still to be sent are costed by the direct pass. 5 ordered at
 * 10, cost 4. Real Postgres, the app's own refund, delete, allocation, shipment and daily batch.
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 *
 * "An amount left on a fully refunded order" is made here by adding shipping to the order after the full refund: the same
 * state as an order closed by the older, looser "fully refunded" rule.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

test.after(async () => {
  if (skip) return
  const { db } = await import('@/lib/db')
  await db.$disconnect()
})

const SHIPPING = 10

const marks = (s: ShopRefundScenario) => s.db.salesOrder.findUniqueOrThrow({
  where: { id: s.orderId },
  select: { refundStatus: true, revenueDeferredDate: true, inventoryAllocatedDate: true },
})
const batchJournals = (s: ShopRefundScenario) => s.db.accountingSyncLog.count({ where: { type: { in: [...BATCH_TYPES] } } })
const books = async (s: ShopRefundScenario) => ({ unearned: await s.net('2100'), allocated: await s.net('1210'), cogs: await s.net('5000') })

async function addShipping(s: ShopRefundScenario) {
  await s.db.salesOrder.update({ where: { id: s.orderId }, data: { shippingForeign: SHIPPING, shippingBase: SHIPPING, totalForeign: 50 + SHIPPING, totalBase: 50 + SHIPPING } })
}

/** A refund through the refund service, with the after-commit reservation release the app runs. */
async function refundLine(s: ShopRefundScenario, line: Parameters<ShopRefundScenario['rig']['createSalesOrderRefund']>[1]['lines'][number]) {
  const result = await s.rig.createSalesOrderRefund(s.db, {
    orderId: s.orderId, lines: [line], reason: 'Customer refund', creditNotePrefix: `FP${s.orderId.slice(-8)}-`,
    accountingSettings, activeAccountingConnector: 'xero',
  })
  assert.equal(result.success, true, result.success ? '' : result.error)
  if (!result.success) throw new Error('unreachable')
  assert.equal(result.accountingWarning, undefined)
  await s.queueReversals(result.accountingSyncs)
  await s.db.salesOrderRefund.update({ where: { id: result.createdRefund.id }, data: { accountingRetryRequired: false } })
  await finishRelease(s, result.createdRefund.id)
}

async function finishRelease(s: ShopRefundScenario, refundId: string) {
  await s.release()
  const { resolveRefundReservationReleaseOutbox } = await import('@/lib/domain/sales/refund-reservation-release-outbox')
  await resolveRefundReservationReleaseOutbox(refundId, { client: s.db as never })
}

/** Part of the shipping charge only, as the dialog records it. */
const refundShipping = (s: ShopRefundScenario) => refundLine(s, { lineKind: 'shipping', productId: null, description: 'Shipping', qty: 0, totalBase: 4, totalForeign: 4 })
/** All the goods' money given back with no units: the goods are still to be sent. */
const refundGoodsMoneyOnly = (s: ShopRefundScenario) => refundLine(s, { lineKind: 'sale', lineId: s.lineId, productId: s.productId, description: 'Price refund', qty: 0, totalBase: 50, totalForeign: 50 })

test('shipped and journaled, fully refunded, then partly refunded again: not deferred a second time', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await s.batch()
    await s.ship()
    await s.batch()
    await s.refund(5)
    assert.equal((await marks(s)).refundStatus, 'FULL')
    assert.equal((await marks(s)).revenueDeferredDate, null, 'the full refund cleared the mark')
    await addShipping(s)
    await refundShipping(s)
    assert.equal((await marks(s)).refundStatus, 'PARTIAL')
    const journals = await batchJournals(s)
    await s.batch()
    assert.equal(await batchJournals(s), journals, 'the batch raised nothing more for this order')
    assert.equal(await s.net('2100'), 0, 'nothing sits in Unearned Revenue')
    assert.equal(await s.net('1210'), 0, 'nothing sits in Allocated Inventory')
    assert.equal((await marks(s)).revenueDeferredDate, null)
  })
})

test('unshipped, fully refunded, then partly refunded again: no second deferral, no demand for the refunded units', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await s.batch()
    await s.refund(5)
    assert.equal((await marks(s)).refundStatus, 'FULL')
    await addShipping(s)
    await refundShipping(s)
    const journals = await batchJournals(s)
    await s.allocate()
    await s.batch()
    assert.equal((await s.stockOf()).reserved, 0, 'the refunded units are not reserved again')
    assert.equal(await batchJournals(s), journals, 'the batch raised nothing more for this order')
    assert.equal(await s.net('2100'), 0)
    assert.equal(await s.net('1210'), 0)
    assert.equal((await marks(s)).refundStatus, 'PARTIAL')
  })
})

test('goods sent after a full refund of money only, then partly refunded again: their cost is booked once', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await s.batch()
    await refundGoodsMoneyOnly(s)
    assert.equal((await marks(s)).refundStatus, 'FULL')
    await addShipping(s)
    await refundShipping(s)
    await s.allocate()
    await s.ship()
    await s.batch()
    await s.batch()
    assert.deepEqual(await books(s), { unearned: 0, allocated: 0, cogs: 20 })
  })
})

test('the full refund is deleted: the order is not deferred a second time', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    const previous = await s.db.setting.findUnique({ where: { key: 'refund_delete_enabled' } })
    await s.db.setting.upsert({ where: { key: 'refund_delete_enabled' }, create: { key: 'refund_delete_enabled', value: 'true' }, update: { value: 'true' } })
    try {
      await s.batch()
      await s.ship()
      await s.batch()
      // Recorded in IMS, no warehouse; the credit note has not been queued, so the delete has nothing in the books to unwind.
      const made = await s.request(5, { inIms: true, noWarehouse: true })
      assert.equal(made.success, true, made.success ? '' : made.error)
      if (!made.success) return
      await s.db.salesOrderRefund.update({ where: { id: made.createdRefund.id }, data: { accountingRetryRequired: false } })
      assert.equal((await marks(s)).revenueDeferredDate, null)
      const { deleteSalesOrderRefund } = await import('@/lib/domain/sales/refund-delete-service')
      const deleted = await deleteSalesOrderRefund(s.db, { refundId: made.createdRefund.id, actorUserId: null, reason: 'recorded in error' })
      assert.equal(deleted.success, true, JSON.stringify(deleted))
      const journals = await batchJournals(s)
      await s.batch()
      assert.equal(await batchJournals(s), journals, 'the batch raised nothing more for this order')
      assert.equal((await marks(s)).refundStatus, 'NONE')
      assert.equal(await s.net('2100'), 0, 'nothing sits in Unearned Revenue')
    } finally {
      if (previous) await s.db.setting.update({ where: { key: 'refund_delete_enabled' }, data: { value: previous.value } })
      else await s.db.setting.delete({ where: { key: 'refund_delete_enabled' } })
    }
  })
})

test('an order never deferred before the full refund is still deferred by the batch once it is partly refunded', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await s.refund(5)
    assert.equal((await marks(s)).refundStatus, 'FULL')
    await addShipping(s)
    await refundShipping(s)
    await s.batch()
    assert.notEqual((await marks(s)).revenueDeferredDate, null, 'Group A1 takes it up')
    assert.equal(await s.net('2100'), -6, 'the shipping still owed to the customer is deferred')
  })
})
