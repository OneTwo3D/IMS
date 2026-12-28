import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test from 'node:test'
import { Prisma } from '../../app/generated/prisma/client'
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
/** As `refundGoodsMoneyOnly`, where the refund warns that it could not resolve the allocation basis. */
async function refundGoodsMoneyOnlyUnresolved(s: ShopRefundScenario) {
  const result = await s.rig.createSalesOrderRefund(s.db, {
    orderId: s.orderId, lines: [{ lineKind: 'sale', lineId: s.lineId, productId: s.productId, description: 'Price refund', qty: 0, totalBase: 50, totalForeign: 50 }], reason: 'Customer refund',
    creditNotePrefix: `FP${s.orderId.slice(-8)}-`, accountingSettings, activeAccountingConnector: 'xero',
  })
  assert.equal(result.success, true, result.success ? '' : result.error)
  if (!result.success) return
  await s.queueReversals(result.accountingSyncs)
  await s.db.salesOrderRefund.update({ where: { id: result.createdRefund.id }, data: { accountingRetryRequired: false } })
  await finishRelease(s, result.createdRefund.id)
}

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
    assert.deepEqual(await codes(s), [], 'no revenue on a shipment costed after reopening is correct')
  })
})

async function withRefundDelete(s: ShopRefundScenario, body: () => Promise<void>) {
  const previous = await s.db.setting.findUnique({ where: { key: 'refund_delete_enabled' } })
  await s.db.setting.upsert({ where: { key: 'refund_delete_enabled' }, create: { key: 'refund_delete_enabled', value: 'true' }, update: { value: 'true' } })
  try {
    await body()
  } finally {
    if (previous) await s.db.setting.update({ where: { key: 'refund_delete_enabled' }, data: { value: previous.value } })
    else await s.db.setting.delete({ where: { key: 'refund_delete_enabled' } })
  }
}

/** A full refund recorded in IMS with no goods back, whose journals were never queued, then deleted: the order is open again. */
async function fullRefundThenDelete(s: ShopRefundScenario) {
  const made = await s.request(5, { inIms: true, noWarehouse: true })
  assert.equal(made.success, true, made.success ? '' : made.error)
  if (!made.success) return
  await s.db.salesOrderRefund.update({ where: { id: made.createdRefund.id }, data: { accountingRetryRequired: false } })
  await finishRelease(s, made.createdRefund.id)
  assert.equal((await marks(s)).revenueDeferredDate, null, 'the full refund cleared the mark')
  const { deleteSalesOrderRefund } = await import('@/lib/domain/sales/refund-delete-service')
  const deleted = await deleteSalesOrderRefund(s.db, { refundId: made.createdRefund.id, actorUserId: null, reason: 'recorded in error' })
  assert.equal(deleted.success, true, JSON.stringify(deleted))
}

async function findings(s: ShopRefundScenario) {
  const { runAccountingInvariantReport } = await import('@/lib/domain/accounting/invariants')
  const report = await runAccountingInvariantReport({ client: s.db as never })
  return report.findings.filter((finding) => finding.orderId === s.orderId)
}
/** Credit notes are queued by the action layer, which this rig does not run. */
const codes = async (s: ShopRefundScenario) => (await findings(s)).map((finding) => finding.code).filter((code) => code !== 'refund_missing_credit_note_sync').sort()

/** Goods that left after payment and were journaled, then a full refund that is deleted again, then the next night. */
async function shippedRefundedReopened(s: ShopRefundScenario) {
  await s.batch()
  await s.ship()
  await s.batch()
  await fullRefundThenDelete(s)
  await s.batch()
}

test('the full refund is deleted: the order is not deferred a second time', { skip }, async () => {
  await withShopOrder({}, (s) => withRefundDelete(s, async () => {
    await shippedRefundedReopened(s)
    assert.equal((await marks(s)).refundStatus, 'NONE')
    assert.equal(await s.net('2100'), 0, 'nothing sits in Unearned Revenue')
    assert.equal((await marks(s)).revenueDeferredDate, null)
  }))
})

for (const units of [5, 2]) {
  test(`goods of ${units} units returned after reopening: their cost is reversed`, { skip }, async () => {
    await withShopOrder({}, (s) => withRefundDelete(s, async () => {
      await shippedRefundedReopened(s)
      await s.refund(units, { inIms: true })
      await s.batch()
      assert.deepEqual(await books(s), { unearned: 0, allocated: 0, cogs: 20 - units * 4 })
      assert.equal(await s.net('1200'), units * 4 - 20, 'the returned units are back in Inventory')
      assert.equal(await s.returnedOnHand(), units)
      assert.deepEqual(await codes(s), [], 'a correct reopened order raises nothing')
    }))
  })
}

test('goods returned after reopening with a refund that first fails: the retry reverses their cost', { skip }, async () => {
  await withShopOrder({}, (s) => withRefundDelete(s, async () => {
    await shippedRefundedReopened(s)
    const refundId = await s.refundWaiting(2, { inIms: true })
    await s.retry(refundId)
    assert.deepEqual(await books(s), { unearned: 0, allocated: 0, cogs: 12 })
    assert.equal(await s.net('1200'), -12)
  }))
})

test('goods partly booked in before the retry of a refund made after reopening: the rest is reversed once', { skip }, async () => {
  await withShopOrder({}, (s) => withRefundDelete(s, async () => {
    await shippedRefundedReopened(s)
    const refundId = await s.refundWaiting(2, { inIms: true })
    await s.arrive(1)
    await s.retry(refundId)
    assert.deepEqual(await s.restockJournal(), { '1200': 4, '4900': -4 }, 'the unit booked in by the warehouse')
    assert.equal(await s.net('5000'), 16, 'the other unit reversed out of COGS, once')
    assert.equal(await s.net('1200'), -16)
    assert.equal(await s.returnedOnHand(), 2)
  }))
})

/** The allocation record lost: a full refund cannot prove its Allocated Inventory basis and keeps the A2 mark. */
test('an order that kept its allocation mark is not costed out of Inventory a second time; it is named', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await s.batch()
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { allocationBatchSyncLogId: null, allocationBatchConnector: null, allocationBatchAccountCode: null, allocationBatchPasses: Prisma.DbNull } })
    await refundGoodsMoneyOnlyUnresolved(s)
    assert.notEqual((await marks(s)).inventoryAllocatedDate, null, 'the A2 mark stayed')
    assert.equal((await marks(s)).revenueDeferredDate, null)
    await addShipping(s)
    await refundShipping(s)
    await s.allocate()
    await s.ship()
    await s.batch()
    await s.batch()
    assert.equal(await s.net('1200'), -20, 'Inventory was credited once, by Group A2')
    assert.equal(await s.net('1210'), 20, 'the debit stands, and is named')
    const named = await s.activity('daily_batch_full_refund_return_not_costed')
    assert.ok(named.length > 0, 'the shipment no pass costs is reported')
  })
})

test('unshipped, the reversal never queued, the full refund deleted: the stuck Unearned amount is named', { skip }, async () => {
  await withShopOrder({ stock: 0 }, (s) => withRefundDelete(s, async () => {
    await s.batch()
    await fullRefundThenDelete(s)
    await s.batch()
    assert.equal(await s.net('2100'), -50, 'the deferral is still there')
    const stranded = (await findings(s)).find((finding) => finding.code === 'sales_order_deferred_revenue_stranded')
    assert.equal((stranded?.details as { openAmount?: number } | undefined)?.openAmount, 50)
  }))
})

test('a parked reversal is named once, by its own finding: only what is stuck beyond it is called stranded', { skip }, async () => {
  await withShopOrder({ stock: 0 }, (s) => withRefundDelete(s, async () => {
    await s.batch()
    await fullRefundThenDelete(s)
    await refundShipping(s)
    const refund = await s.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId, deletedAt: null }, select: { id: true } })
    const amounts = async () => {
      const all = await findings(s)
      const parked = all.find((finding) => finding.code === 'sales_order_refund_unearned_reversal_parked')
      const stranded = all.find((finding) => finding.code === 'sales_order_deferred_revenue_stranded')
      return {
        parked: (parked?.details as { unearnedReversalParkedAmount?: number } | undefined)?.unearnedReversalParkedAmount,
        stranded: (stranded?.details as { openAmount?: number } | undefined)?.openAmount,
      }
    }
    const park = (amount: number | null, reversed: number) => s.db.salesOrderRefund.update({ where: { id: refund.id }, data: { unearnedReversalParkedAmount: amount, unearnedReversedAmount: reversed } })
    await park(50, 0)
    assert.deepEqual(await amounts(), { parked: 50, stranded: undefined }, 'a journal by hand would post what the release posts')
    await park(30, 0)
    assert.deepEqual(await amounts(), { parked: 30, stranded: 20 })
    // Released for less than was parked (the balance is measured again then): the rest is stranded.
    await park(null, 25)
    assert.deepEqual(await amounts(), { parked: undefined, stranded: 25 })
  }))
})

/** A2 posts, then the allocation record is lost: a full refund cannot prove the basis and keeps the A2 mark. */
async function batchThenLoseAllocationRecord(s: ShopRefundScenario) {
  await s.batch()
  await s.db.salesOrder.update({ where: { id: s.orderId }, data: { allocationBatchSyncLogId: null, allocationBatchConnector: null, allocationBatchAccountCode: null, allocationBatchPasses: Prisma.DbNull } })
}

/** Goods back with no money left to give: a shop refund of units only, returned in transit. */
async function returnUnits(s: ShopRefundScenario, units: number, totalBase: number) {
  const result = await s.rig.createSalesOrderRefund(s.db, {
    orderId: s.orderId, lines: [{ lineKind: 'sale', lineId: s.lineId, productId: s.productId, description: 'Goods back', qty: units, totalBase, totalForeign: totalBase }],
    reason: 'Customer refund', creditNotePrefix: `FP${s.orderId.slice(-8)}-`, returnWarehouseId: s.returnsId,
    accountingSettings, activeAccountingConnector: 'xero',
  })
  assert.equal(result.success, true, result.success ? '' : result.error)
  if (!result.success) return
  await s.queueReversals(result.accountingSyncs)
  await s.db.salesOrderRefund.update({ where: { id: result.createdRefund.id }, data: { accountingRetryRequired: false } })
  await finishRelease(s, result.createdRefund.id)
}

test('kept allocation mark, goods returned in transit: no cost is reversed that no batch ever booked', { skip }, async () => {
  await withShopOrder({ transit: true }, (s) => withRefundDelete(s, async () => {
    await batchThenLoseAllocationRecord(s)
    const made = await s.request(5, { inIms: true, noWarehouse: true })
    assert.equal(made.success, true, made.success ? '' : made.error)
    if (!made.success) return
    await s.db.salesOrderRefund.update({ where: { id: made.createdRefund.id }, data: { accountingRetryRequired: false } })
    await finishRelease(s, made.createdRefund.id)
    const { deleteSalesOrderRefund } = await import('@/lib/domain/sales/refund-delete-service')
    assert.equal((await deleteSalesOrderRefund(s.db, { refundId: made.createdRefund.id, actorUserId: null, reason: 'recorded in error' })).success, true)
    await s.allocate()
    await s.ship()
    await s.batch()
    await returnUnits(s, 2, 20)
    await s.batch()
    assert.equal(await s.net('5000'), 0, 'nothing was booked to COGS, so nothing is reversed')
    assert.equal(await s.net('1250'), 0)
    assert.equal(await s.net('1210'), 20)
  }))
})

test('kept allocation mark, money given back before the goods: their return reverses no unbooked cost', { skip }, async () => {
  await withShopOrder({ transit: true }, async (s) => {
    await batchThenLoseAllocationRecord(s)
    await refundGoodsMoneyOnlyUnresolved(s)
    await addShipping(s)
    await refundShipping(s)
    await s.allocate()
    await s.ship()
    await s.batch()
    await returnUnits(s, 5, 0)
    await s.batch()
    assert.equal(await s.net('5000'), 0)
    assert.equal(await s.net('1250'), 0)
  })
})

/** Payment removed in Xero: what the poller asks first. */
async function chargeback(s: ShopRefundScenario) {
  const { raiseChargebackForReversedOrder } = await import('@/app/actions/sales')
  const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
  return raiseChargebackForReversedOrder(s.orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS })
}

test('chargeback of a shipment no batch pass will cost: handed to a person, not deferred for ever', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await batchThenLoseAllocationRecord(s)
    await refundGoodsMoneyOnlyUnresolved(s)
    await addShipping(s)
    await refundShipping(s)
    await s.allocate()
    await s.ship()
    await s.batch()
    const result = await chargeback(s)
    assert.equal(result.manualResolutionRequired, true, JSON.stringify(result))
  })
})

test('chargeback of a shipment the batch has still to cost: deferred, as before', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await s.batch()
    await s.ship()
    const result = await chargeback(s)
    assert.match(result.error ?? '', /deferring chargeback/)
    assert.equal(result.manualResolutionRequired, undefined)
  })
})

test('shipments costed before payment count as recognised: nothing is called stranded', { skip }, async () => {
  await withShopOrder({}, (s) => withRefundDelete(s, async () => {
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { paidAt: null } })
    await s.ship(2)
    await s.batch()
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { paidAt: new Date() } })
    await s.batch()
    await s.ship()
    await s.batch()
    assert.equal(await s.net('2100'), 0)
    await fullRefundThenDelete(s)
    assert.equal(await s.net('2100'), 0)
    assert.deepEqual(await codes(s), [])
  }))
})

test('part shipped before payment, the full refund deleted: the stuck amount is what the ledger holds, without the early share', { skip }, async () => {
  await withShopOrder({ stock: 2 }, (s) => withRefundDelete(s, async () => {
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { paidAt: null } })
    await s.ship(2)
    await s.batch()
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { paidAt: new Date() } })
    await s.batch()
    const stored = await s.db.salesOrder.findUniqueOrThrow({ where: { id: s.orderId }, select: { unearnedRevenueAmount: true } })
    assert.equal(Number(stored.unearnedRevenueAmount), 50, 'the order keeps the whole figure')
    assert.equal(await s.net('2100'), -30, 'the journal deferred only what had not shipped')
    await fullRefundThenDelete(s)
    assert.equal(await s.net('2100'), -30)
    const stranded = (await findings(s)).find((finding) => finding.code === 'sales_order_deferred_revenue_stranded')
    assert.equal((stranded?.details as { openAmount?: number } | undefined)?.openAmount, 30)
  }))
})

test('a shipment costed before payment that recorded no revenue is still reported after a full refund is deleted', { skip }, async () => {
  await withShopOrder({}, (s) => withRefundDelete(s, async () => {
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { paidAt: null } })
    await s.ship(2)
    await s.batch()
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { paidAt: new Date() } })
    await s.batch()
    await s.ship()
    await s.batch()
    await fullRefundThenDelete(s)
    assert.ok(!(await codes(s)).includes('shipment_posted_missing_revenue_amount'))
    const early = await s.db.shipment.updateMany({ where: { orderId: s.orderId, cogsRelievedFromInventoryAt: { not: null } }, data: { revenueRecognizedAmount: 0 } })
    assert.equal(early.count, 1, 'only the shipment made before payment was costed straight from Inventory')
    assert.ok((await codes(s)).includes('shipment_posted_missing_revenue_amount'))
  }))
})

test('the stuck Unearned amount is still named after the goods are then shipped', { skip }, async () => {
  await withShopOrder({ stock: 0 }, (s) => withRefundDelete(s, async () => {
    await s.batch()
    await fullRefundThenDelete(s)
    await s.addStock(5)
    await s.allocate()
    await s.ship()
    await s.batch()
    assert.equal(await s.net('2100'), -50)
    const stranded = (await findings(s)).find((finding) => finding.code === 'sales_order_deferred_revenue_stranded')
    assert.equal((stranded?.details as { openAmount?: number } | undefined)?.openAmount, 50)
  }))
})

test('invariants: a reopened order whose shipment has no record of ever being deferred is still reported', { skip }, async () => {
  await withShopOrder({}, (s) => withRefundDelete(s, async () => {
    await shippedRefundedReopened(s)
    assert.deepEqual(await codes(s), [])
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { unearnedRevenueAmount: null } })
    assert.ok((await codes(s)).includes('sales_order_shipment_posted_without_prior_stage'))
  }))
})

test('invariants: shipped, fully refunded and partly refunded again raises nothing; goods back with no journal still does', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await s.batch()
    await s.ship()
    await s.batch()
    await s.refund(5, { noWarehouse: true })
    await addShipping(s)
    await refundShipping(s)
    await s.batch()
    assert.deepEqual(await codes(s), [])
  })
  await withShopOrder({}, (s) => withRefundDelete(s, async () => {
    await shippedRefundedReopened(s)
    await s.refund(2, { inIms: true })
    await s.db.accountingSyncLog.deleteMany({ where: { type: { in: ['COGS_REVERSAL', 'CREDIT_NOTE'] }, referenceType: 'SalesOrderRefund', referenceId: { in: (await s.db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })).map((r) => r.id) } } })
    // As after the queueing the app does: the refund no longer carries the list of what it had to queue.
    await s.db.salesOrderRefund.updateMany({ where: { orderId: s.orderId }, data: { accountingRetrySyncs: Prisma.DbNull } })
    assert.ok((await codes(s)).includes('refund_missing_reversal_sync'))
  }))
})

test('a reopened order is offered by neither the preview nor the batch', { skip }, async () => {
  await withShopOrder({ stock: 0 }, async (s) => {
    await s.batch()
    await s.refund(5)
    await addShipping(s)
    await refundShipping(s)
    const { computeDailyBatchA1A2Preview } = await import('@/lib/domain/accounting/daily-batch-preview')
    const preview = await computeDailyBatchA1A2Preview()
    assert.equal(preview.groupA1.orders.some((order) => order.id === s.orderId), false)
    assert.equal(preview.groupA2.orders.some((order) => order.id === s.orderId), false)
    const journals = await batchJournals(s)
    await s.batch()
    assert.equal(await batchJournals(s), journals)
  })
})

test('the batch racing the refund that reopens the order: not deferred a second time', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await s.batch()
    await s.ship()
    await s.batch()
    await s.refund(5, { noWarehouse: true })
    await addShipping(s)
    await Promise.all([s.batch(), refundShipping(s)])
    await s.batch()
    assert.equal((await marks(s)).revenueDeferredDate, null)
    assert.deepEqual(await books(s), { unearned: 0, allocated: 0, cogs: 20 })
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
