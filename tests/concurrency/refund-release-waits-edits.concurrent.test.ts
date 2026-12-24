import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { WAITING_REFUND_JOURNAL_UNSETTLED as UNSETTLED } from '@/lib/domain/sales/waiting-refund-text'
import { WAITING_REFUND_RETRY_CURSOR_KEY } from '@/lib/domain/sales/waiting-refund-retry'
import { openShopRefundRig, shopRefundScenario, BATCH_TYPES, type ShopRefundScenario } from './shop-refund-fixtures'

/**
 * THE ALLOCATION EDITOR WHILE A REFUND WAITS. The batch has posted the order's Allocated Inventory, the refund's staging
 * fails, a person edits the reservation, then the retry runs, at once. While the edit's reversal journal has not posted the
 * retry refuses and changes nothing. Finished, the order must end as it does without the edit: nothing in 1210 or Unearned, the COGS of what shipped, and no reservation left. This is why neither the editor nor
 * "add allocation" waits for the refund, unlike the allocator and "deallocate". After a shipment the editor refuses by
 * its own rule, so the matrix with one unit shipped only checks that the order still ends at zero.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

const session = { user: { id: 'refund-edit-user', role: 'ADMIN' } }
const permitted = async () => session
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: permitted, requireInternalUser: permitted, requireRole: permitted, requireFreshPermission: permitted } })
mock.module('@/lib/auth', { namedExports: { auth: async () => session } })

test.after(async () => {
  if (!RUN) return
  const { db } = await import('@/lib/db')
  await db.$disconnect()
})

const editor = () => import('@/app/actions/allocation')

type Edit = {
  name: string
  /** Line units on the main and second warehouse before the batch posts (all 5 on main when not given). */
  before?: [number, number]
  run: (w: World) => Promise<{ success: boolean; error?: string } | null>
}

type World = {
  s: ShopRefundScenario
  second: string
  /** The editor on every component row in `warehouse`: `units` line units at `to`. */
  update: (warehouse: string, to: string, units: number) => Promise<{ success: boolean; error?: string }>
  held: (warehouse: string) => Promise<number>
  add: (warehouse: string, units: number) => Promise<{ success: boolean; error?: string }>
}

const EDITS: Edit[] = [
  { name: 'no edit', run: async () => null },
  { name: 'reduce by 1', run: async (w) => w.update(w.s.mainId, w.s.mainId, (await w.held(w.s.mainId)) - 1) },
  { name: 'reduce by 2', run: async (w) => w.update(w.s.mainId, w.s.mainId, (await w.held(w.s.mainId)) - 2) },
  { name: 'move all to the second warehouse', run: async (w) => w.update(w.s.mainId, w.second, await w.held(w.s.mainId)) },
  { name: 'move into the row already there', before: [3, 2], run: async (w) => w.update(w.s.mainId, w.second, await w.held(w.s.mainId)) },
  { name: 'remove', run: async (w) => w.update(w.s.mainId, w.s.mainId, 0) },
  { name: 'add 2 (to 3 held)', before: [3, 0], run: async (w) => w.add(w.second, 2) },
]

const post = (db: ShopRefundScenario['db']) => db.accountingSyncLog.updateMany({ where: { status: 'PENDING' }, data: { status: 'SYNCED' } })

/** An order of 5 on two stocked warehouses, with the editor to hand; everything it made is removed afterwards. */
async function withWorld(body: (w: World) => Promise<void>) {
  const s = await shopRefundScenario(await openShopRefundRig(), {})
  const db = s.db
  const added: { rate?: string; warehouse?: string } = {}
  try {
    await db.user.upsert({ where: { id: session.user.id }, create: { id: session.user.id, email: 'refund-edit@example.invalid', name: 'refund edit', passwordHash: 'x' }, update: {} })
    const zero = await db.taxRate.create({ data: { name: `zero ${s.orderId}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' }, select: { id: true } })
    added.rate = zero.id
    await db.salesOrderLine.updateMany({ where: { orderId: s.orderId }, data: { taxRateId: zero.id } })
    // The fixture clears the batch and return rows of earlier files; the editor's own reversals are cleared here.
    await db.accountingSyncLog.deleteMany({ where: { type: 'ALLOCATION_REVERSAL' } })
    const second = (await db.warehouse.create({ data: { code: `E2${s.orderId.slice(-8)}`, name: `edit second ${s.orderId}`, availableForSale: true }, select: { id: true } })).id
    added.warehouse = second
    for (const part of s.parts) {
      await db.costLayer.create({ data: { productId: part.productId, warehouseId: second, receivedQty: 10 * part.factor, remainingQty: 10 * part.factor, unitCostBase: part.unitCost } })
      await db.stockLevel.create({ data: { productId: part.productId, warehouseId: second, quantity: 10 * part.factor, reservedQty: 0 } })
    }
    const rowsIn = (warehouseId: string) => db.orderAllocation.findMany({ where: { orderId: s.orderId, warehouseId } })
    await body({
      s, second,
      held: async (warehouseId) => Number((await rowsIn(warehouseId)).find((row) => row.productId === s.parts[0]!.productId)?.qty ?? 0) / s.parts[0]!.factor,
      update: async (from, to, units) => {
        let result: { success: boolean; error?: string } = { success: false, error: 'no row' }
        for (const part of s.parts) {
          const row = (await rowsIn(from)).find((candidate) => candidate.productId === part.productId)
          assert.ok(row, 'there is a row to edit')
          result = await (await editor()).updateAllocation(row.id, to, units * part.factor)
          if (!result.success) return result
        }
        return result
      },
      add: async (warehouseId, units) => (await editor()).addAllocation(s.orderId, s.lineId, s.productId, warehouseId, units),
    })
  } finally {
    await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: s.orderId } } })
    await db.accountingSyncLog.deleteMany({ where: { type: 'ALLOCATION_REVERSAL' } })
    await db.setting.deleteMany({ where: { key: WAITING_REFUND_RETRY_CURSOR_KEY } })
    await s.clean()
    // Rows no order owns: none may be left for a later file in the same database.
    if (added.warehouse) {
      await db.costLayer.deleteMany({ where: { warehouseId: added.warehouse } })
      await db.stockLevel.deleteMany({ where: { warehouseId: added.warehouse } })
      await db.warehouse.deleteMany({ where: { id: added.warehouse } })
    }
    if (added.rate) await db.taxRate.delete({ where: { id: added.rate } })
    await db.user.deleteMany({ where: { id: session.user.id } })
  }
}

const retry = async (refundId: string) => (await import('@/app/actions/sales')).retryRefundAccounting(refundId)

const stillWaiting = (s: ShopRefundScenario, refundId: string) => s.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { accountingRetryRequired: true, reversalStagingState: true, accountingWarning: true } })
const WAITING = { accountingRetryRequired: true, reversalStagingState: 'NOT_STAGED', accountingWarning: UNSETTLED }

/** Allocate what the order still owes, ship it and journal it: nothing may stay open, and only what shipped is COGS. */
async function finishAtZero(s: ShopRefundScenario, refunded: number, sent: number) {
  const db = s.db
  await post(db)
  await s.rig.allocateSalesOrder(db, { orderId: s.orderId })
  await post(db)
  await s.batch()
  const owed = 5 - refunded
  if (owed > sent) {
    const { createdShipments } = await s.rig.confirmSalesOrderShipments(db, s.orderId)
    for (const shipment of createdShipments) await s.dispatch(shipment.id)
    await s.batch()
  }
  const refunds = await db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })
  const rows = await db.accountingSyncLog.findMany({
    where: { type: { not: 'CREDIT_NOTE' }, OR: [{ type: { in: [...BATCH_TYPES, 'ALLOCATION_REVERSAL'] } }, { referenceId: { in: refunds.map((refund) => refund.id) } }] },
    select: { payload: true, settlementBasis: true },
  })
  const lines = rows.filter((row) => row.settlementBasis !== 'HELD_SHADOW').flatMap((row) => (row.payload as { lines?: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines ?? [])
  const net = (code: string) => Math.round(lines.filter((l) => l.accountCode === code).reduce((sum, l) => sum + (l.debit ?? 0) - (l.credit ?? 0), 0) * 100) / 100
  const stock = await s.stockNow()
  assert.deepEqual({
    '1210': net('1210'), '2100': net('2100'), cogs: net('5000'), shipped: await s.shippedUnits(),
    onHand: stock.map((part) => part.onHand), reserved: stock.map((part) => part.reserved),
  }, {
    '1210': 0, '2100': 0, cogs: owed * 4, shipped: owed,
    onHand: s.parts.map(() => 15 - owed), reserved: s.parts.map(() => 0),
  })
}

/** Ship `sent` units from the main warehouse (when any), then run the batch, so 1210 carries what is reserved. */
async function batched(w: World, sent: number) {
  const { s } = w
  const db = s.db
  if (sent > 0) {
    const { createdShipments } = await s.rig.confirmSalesOrderShipments(db, s.orderId)
    const mine = (await db.shipment.findMany({ where: { id: { in: createdShipments.map((row) => row.id) }, warehouseId: s.mainId }, select: { id: true } }))[0]!
    await db.shipmentLine.updateMany({ where: { shipmentId: mine.id }, data: { qty: sent } })
    await db.shipment.deleteMany({ where: { orderId: s.orderId, id: { not: mine.id } } })
    await s.dispatch(mine.id)
  }
  await s.batch()
}

const reversalsPending = (s: ShopRefundScenario) => s.db.accountingSyncLog.count({ where: { type: 'ALLOCATION_REVERSAL', status: 'PENDING' } })

// A kit's reservation cannot be edited one component row at a time (the editor's own rule), so the matrix is on a product.
for (const sent of [0, 1]) {
  for (const refunded of [5 - sent, 2]) {
    for (const when of ['retry', 'batch then retry'] as const) {
      for (const edit of EDITS) {
        test(`${edit.name}: ${sent} shipped, refund ${refunded} of 5, ${when}`, { skip }, async () => {
          await withWorld(async (w) => {
            const { s } = w
            if (edit.before) {
              const [main, other] = edit.before
              assert.equal((await w.update(s.mainId, s.mainId, main)).success, true)
              if (other) assert.equal((await w.add(w.second, other)).success, true)
            }
            await batched(w, sent)
            const posted = (await s.db.accountingSyncLog.findMany({ where: { type: 'DAILY_BATCH_INVENTORY_ALLOC' }, select: { payload: true } }))
              .flatMap((row) => (row.payload as { lines?: Array<{ accountCode: string; debit?: number }> }).lines ?? []).filter((line) => line.accountCode === '1210').reduce((sum, line) => sum + (line.debit ?? 0), 0)
            assert.ok(posted > 0, 'the batch posted the Allocated amount before the refund')
            const refundId = await s.refundWaiting(refunded, { inIms: true, noWarehouse: true })
            const edited = await edit.run(w)
            if (when === 'batch then retry') await s.batch()
            // THE RETRY BEFORE THE EDIT'S REVERSAL HAS POSTED.
            const unsettled = await reversalsPending(s)
            let retried = await retry(refundId)
            // It refuses wherever the refund would otherwise be finished without its Allocated Inventory. Where the edit
            // took out no more than the units still owed, the refund has nothing of its own left to credit there.
            const alreadyCredited = refunded === 2 && sent === 0 && (edit.name === 'reduce by 2' || edit.name === 'remove')
            assert.equal(retried.success, unsettled === 0 || alreadyCredited, `${unsettled} reversal(s) pending: ${retried.error}`)
            if (!retried.success) {
              assert.deepEqual(retried, { success: false, error: UNSETTLED })
              assert.deepEqual(await stillWaiting(s, refundId), WAITING)
              await post(s.db)
              retried = await retry(refundId)
            }
            const outcome = edited === null ? 'none' : edited.success ? 'made' : `refused: ${edited.error?.slice(0, 60)}`
            if (sent === 0) assert.ok(edited === null || edited.success, `the edit is made (${outcome})`)
            assert.equal(retried.success, true, retried.error)
            await finishAtZero(s, refunded, sent)
          })
        })
      }
    }
  }
}

test('an edit and the retry at the same moment, several rounds: finished, nothing stays in 1210', { skip }, async () => {
  for (let round = 0; round < 8; round++) {
    await withWorld(async (w) => {
      const { s } = w
      await batched(w, 0)
      const refundId = await s.refundWaiting(5, { inIms: true, noWarehouse: true })
      const [edited, first] = await Promise.all([w.update(s.mainId, s.mainId, 3), retry(refundId)])
      if (!first.success) {
        assert.equal(first.error, UNSETTLED)
        await post(s.db)
        assert.equal((await retry(refundId)).success, true)
      }
      // The edit may lose: the retry's release can remove the row it was made on.
      void edited
      await finishAtZero(s, 5, 0)
    })
  }
})

test('the stock-decrease rebalancer releasing a unit while the refund waits: refused until its reversal posts', { skip }, async () => {
  await withWorld(async (w) => {
    const { s } = w
    await batched(w, 0)
    const refundId = await s.refundWaiting(5, { inIms: true, noWarehouse: true })
    // What a stock decrease runs, inside its own transaction.
    const { releaseReservationsForRemovalInTx } = await import('@/lib/fulfillment/overallocation-rebalancer')
    const item = { productId: s.parts[0]!.productId, warehouseId: s.mainId }
    const { quantity } = await s.db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: item }, select: { quantity: true } })
    const outcome = await s.db.$transaction((tx) => releaseReservationsForRemovalInTx(tx, item, Number(quantity) - 4, { source: 'stock_adjustment' }, [s.orderId]))
    assert.equal(outcome.releases.reduce((sum, entry) => sum + Number(entry.qty), 0), 1)
    assert.equal(await reversalsPending(s), 1)
    assert.deepEqual(await retry(refundId), { success: false, error: UNSETTLED })
    assert.deepEqual(await stillWaiting(s, refundId), WAITING)
    await post(s.db)
    assert.equal((await retry(refundId)).success, true)
    await finishAtZero(s, 5, 0)
  })
})

test('two automatic runs while the reversal is on its way change nothing and log once; the run after it posts finishes', { skip }, async () => {
  await withWorld(async (w) => {
    const { s } = w
    await batched(w, 0)
    const refundId = await s.refundWaiting(2, { inIms: true, noWarehouse: true })
    assert.equal((await w.update(s.mainId, s.mainId, 4)).success, true)
    await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { createdAt: new Date(Date.now() - 10 * 60_000) } })
    const { retryWaitingRefundAccounting } = await import('@/lib/domain/sales/waiting-refund-retry')
    const logged = () => s.db.activityLog.count({ where: { action: 'refund_accounting_retry_failed', entityId: s.orderId } })
    for (let run = 0; run < 2; run++) {
      assert.deepEqual(await retryWaitingRefundAccounting(), { attempted: 1, succeeded: 0, refused: 1 })
      assert.deepEqual(await stillWaiting(s, refundId), WAITING)
    }
    assert.equal(await logged(), 1)
    assert.equal(await s.db.accountingSyncLog.count({ where: { referenceId: refundId, type: { not: 'CREDIT_NOTE' } } }), 0, 'no reversal was queued')
    assert.equal(await s.db.accountingSyncLog.count({ where: { referenceId: refundId, type: 'CREDIT_NOTE' } }), 1, 'the credit note it never had is queued, once')
    await post(s.db)
    assert.deepEqual(await retryWaitingRefundAccounting(), { attempted: 1, succeeded: 1, refused: 0 })
    await post(s.db)
    await finishAtZero(s, 2, 0)
  })
})

// A journal that can no longer post: waiting could not help, so the retry finishes as it did before, saying what it left.
for (const [name, data] of [
  ['failed', { status: 'FAILED' }],
  ['cancelled', { status: 'CANCELLED' }],
] as const) {
  test(`the edit's reversal ${name}: ${name === 'failed' ? 'the refund waits, it can still be retried from the sync page' : 'the retry does not wait for it'}`, { skip }, async () => {
    await withWorld(async (w) => {
      const { s } = w
      await batched(w, 0)
      const refundId = await s.refundWaiting(5, { inIms: true, noWarehouse: true })
      assert.equal((await w.update(s.mainId, s.mainId, 3)).success, true)
      await s.db.accountingSyncLog.updateMany({ where: { type: 'ALLOCATION_REVERSAL' }, data })
      const result = await retry(refundId)
      if (name === 'failed') assert.deepEqual(result, { success: false, error: UNSETTLED })
      else assert.equal(result.success, true, result.error)
    })
  })
}

test('with the connector\'s sync switched off the retry still waits for the reversal', { skip }, async () => {
  await withWorld(async (w) => {
    const { s } = w
    await batched(w, 0)
    const refundId = await s.refundWaiting(5, { inIms: true, noWarehouse: true })
    assert.equal((await w.update(s.mainId, s.mainId, 3)).success, true)
    await s.db.setting.update({ where: { key: 'xero_sync_enabled' }, data: { value: 'false' } })
    try {
      assert.deepEqual(await retry(refundId), { success: false, error: UNSETTLED })
    } finally {
      await s.db.setting.update({ where: { key: 'xero_sync_enabled' }, data: { value: 'true' } })
    }
  })
})
