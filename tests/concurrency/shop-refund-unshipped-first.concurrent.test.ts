import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { withShopOrder, type ShopRefundScenario } from './shop-refund-fixtures'

/**
 * A SHOP refund cancels units that have not shipped first, except those a logged return covers. Against a real Postgres, through the app's
 * own allocation, shipment, daily batch, refund, retry, returns-inbox restock and netting code. 5 ordered at 10, cost 4.
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

mock.module('next/cache', { namedExports: { revalidatePath: () => undefined } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { role: 'ADMIN' } }),
  },
})

test.after(async () => {
  if (skip) return
  const { db } = await import('@/lib/db')
  await db.$disconnect()
})

/** A1 and A2, then 3 of 5 ship and are journaled. */
async function threeShipped(s: ShopRefundScenario) {
  await s.batch()
  await s.ship(3)
  await s.batch()
}

for (const kit of [false, true]) {
  test(`returns in transit, ${kit ? 'kit' : 'single product'}: a refund that adopted a restocked parcel still owes the two unshipped units`, { skip }, async () => {
    await withShopOrder({ kit, transit: true }, async (s) => {
      await threeShipped(s)
      await s.arrive(1)
      const result = await s.refund(1)
      assert.equal(await s.db.salesOrderRefundInboxAdoption.count({ where: { refundId: result.createdRefund.id } }), kit ? 2 : 1, 'PRECONDITION: the refund adopted the arrival')
      assert.deepEqual(await s.netted(), [0], 'the unit came back, so it cancels no demand')
      await s.ship()
      assert.equal(await s.shippedUnits(), 5, 'both owed units were drafted and dispatched')
      await s.batch()
      assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 20, sales: 40 })
      // The adopted unit's cost stays expensed (the reclass task asks a person to move it).
      assert.equal((await s.activity('refund_adoption_reclass_owed')).length + (await s.activity('refund_adopted_returns_inbox')).length >= 1, true)
    })
  })
}

test('a refund that adopts its arrival in Retry Accounting does not end the peg while units are still owed', { skip }, async () => {
  await withShopOrder({ stock: 3 }, async (s) => {
    await s.batch()
    await s.ship(3)
    await s.batch()
    const suffix = randomUUID()
    const supplier = await s.db.supplier.create({ data: { name: `shop peg ${suffix}` }, select: { id: true } })
    const po = await s.db.purchaseOrder.create({
      data: {
        reference: `SHP-${suffix.slice(0, 12)}`, supplierId: supplier.id, status: 'PO_SENT', currency: 'GBP', fxRateToBase: 1,
        subtotalForeign: 8, subtotalBase: 8, totalForeign: 8, totalBase: 8, destinationWarehouseId: s.mainId,
        lines: { create: [{ productId: s.productId, qty: 2, unitCostForeign: 4, unitCostBase: 4, totalForeign: 8, totalBase: 8 }] },
      },
      select: { id: true, lines: { select: { id: true } } },
    })
    try {
      const pegging = await import('@/app/actions/pegging')
      const pegService = await import('@/lib/domain/sales/peg-service')
      assert.deepEqual(await pegging.createPeg({ salesOrderLineId: s.lineId, purchaseOrderLineId: po.lines[0]!.id, qty: 2 }), { success: true })
      const peg = () => s.db.salesOrderLinePeg.findFirstOrThrow({ where: { salesOrderLineId: s.lineId } })

      // The returned unit is logged before the refund, restocked after it, so Retry Accounting is where the refund adopts it.
      const parcel = await s.parcel(1)
      const refundId = await s.refundFailingStaging(1)
      await s.restock(parcel)
      await s.retry(refundId)
      assert.equal(await s.db.salesOrderRefundInboxAdoption.count({ where: { refundId } }), 1, 'PRECONDITION: the retry adopted the arrival')
      assert.deepEqual(await s.netted(), [0])
      await pegService.sweepPegs(s.db)
      assert.equal((await peg()).endedAt, null)

      // One unit lands: the pegged order takes it, and is still owed the other.
      const land = async () => {
        await s.db.purchaseOrderLine.update({ where: { id: po.lines[0]!.id }, data: { qtyReceived: { increment: 1 } } })
        await s.addStock(1)
        await s.rig.allocateSalesOrder(s.db, { orderId: s.orderId, capPeggedLines: true } as never)
        await pegService.sweepPegs(s.db)
      }
      await land()
      assert.equal((await peg()).endedAt, null, 'one unit is still owed, so the peg stays')
      await land()
      assert.equal((await peg()).endReason, 'FULLY_ALLOCATED')
    } finally {
      await s.db.salesOrderLinePeg.deleteMany({ where: { purchaseOrderLineId: po.lines[0]!.id } })
      await s.db.purchaseOrderLine.deleteMany({ where: { poId: po.id } })
      await s.db.activityLog.deleteMany({ where: { entityId: po.id } })
      await s.db.purchaseOrder.delete({ where: { id: po.id } })
      await s.db.supplier.delete({ where: { id: supplier.id } })
    }
  })
})

/** Ledger balances an order ends with. */
const books = (cogs: number, sales: number) => ({ unearned: 0, allocated: 0, cogs, sales })

/** Ships whatever is still to send, then lets the batch journal it. */
async function shipRest(s: ShopRefundScenario) {
  await s.ship()
  await s.batch()
  await s.batch() // a rerun adds nothing
}

async function nothingLeftToShip(s: ShopRefundScenario) {
  await assert.rejects(s.rig.confirmSalesOrderShipments(s.db, s.orderId), /already covered|No allocations/)
  await s.batch()
}

for (const transit of [false, true]) {
  for (const kit of [false, true]) {
    const label = `${transit ? 'transit on' : 'transit off'}, ${kit ? 'kit' : 'product'}`
    const on = (name: string, body: (s: ShopRefundScenario) => Promise<void>) =>
      test(`${name} (${label})`, { skip }, async () => {
        await withShopOrder({ kit, transit }, async (s) => {
          await threeShipped(s)
          await body(s)
        })
      })

    on('refund 2, no parcel: both cancelled, nothing booked, order closed', async (s) => {
      await s.refund(2)
      assert.deepEqual(await s.stored(), [2])
      assert.deepEqual(await s.netted(), [2])
      assert.deepEqual(await s.refundWarehouses(), [null], 'nothing came back, so no return warehouse is kept')
      await nothingLeftToShip(s)
      assert.deepEqual(await s.balances(), books(12, 30))
      assert.deepEqual(await s.stockOf(), { onHand: 2, layers: 2, reserved: 0 })
      assert.equal(await s.returnedOnHand(), 0)
    })

    on('refund 1, no parcel: one more unit ships', async (s) => {
      await s.refund(1)
      assert.deepEqual(await s.stored(), [1])
      await shipRest(s)
      assert.equal(await s.shippedUnits(), 4)
      assert.deepEqual(await s.balances(), books(16, 40))
      assert.deepEqual(await s.stockOf(), { onHand: 1, layers: 1, reserved: 0 })
    })

    on('refund 1 with no return warehouse: the same', async (s) => {
      await s.refund(1, { noWarehouse: true })
      assert.deepEqual(await s.stored(), [1])
      await shipRest(s)
      assert.deepEqual(await s.balances(), books(16, 40))
      assert.deepEqual(await s.stockOf(), { onHand: 1, layers: 1, reserved: 0 })
    })

    on('refund 3, no parcel: two cancelled, one returned', async (s) => {
      await s.refund(3)
      assert.deepEqual(await s.stored(), [2])
      assert.deepEqual(await s.refundWarehouses(), ['returns'])
      await nothingLeftToShip(s)
      assert.deepEqual(await s.balances(), books(8, 20))
      // In transit the returned unit is expected, not yet on hand.
      assert.equal(await s.returnedOnHand(), transit ? 0 : 1)
      if (transit) assert.equal(await s.net('1250'), 4)
      assert.equal((await s.stockOf()).reserved, 0)
    })

    on('a parcel logged and still open before the refund: a return, and both unshipped units still ship', async (s) => {
      const parcel = await s.parcel(1)
      await s.refund(1)
      assert.deepEqual(await s.stored(), [0])
      assert.deepEqual(await s.netted(), [0], 'a logged parcel came back, so it cancels no demand')
      if (transit) await s.restock(parcel)
      else await assert.rejects(s.restock(parcel), /already/i, 'the refund already booked this unit')
      assert.deepEqual(await s.netted(), [0])
      assert.equal(await s.returnedOnHand(), 1, 'one unit, once')
      await shipRest(s)
      assert.equal(await s.shippedUnits(), 5)
      assert.deepEqual(await s.balances(), books(16, 40))
    })

    on('a parcel already restocked before the refund: the refund adopts it, the unit is in stock once', async (s) => {
      await s.arrive(1)
      await s.refund(1)
      assert.deepEqual(await s.stored(), [0])
      assert.deepEqual(await s.netted(), [0])
      assert.equal(await s.returnedOnHand(), 1)
      assert.equal(await s.db.salesOrderRefundInboxAdoption.count({ where: { refund: { orderId: s.orderId } } }), kit ? 2 : 1)
      await shipRest(s)
      assert.equal(await s.shippedUnits(), 5)
      assert.deepEqual(await s.balances(), books(20, 40))
    })

    on('a parcel that arrives after its unit was cancelled can still be booked into stock', async (s) => {
      await s.refund(1)
      assert.deepEqual(await s.stored(), [1])
      const parcel = await s.parcel(1)
      await s.restock(parcel)
      assert.equal(await s.returnedOnHand(), 1)
      const journal = await s.restockJournal()
      assert.deepEqual(journal, { '1200': 4, '4900': -4 }, 'Dr Inventory / Cr the stock-gain account')
      await assert.rejects(s.restock(parcel), /already/i, 'the same row twice')
      await s.restock(await s.parcel(1))
      assert.equal(await s.returnedOnHand(), 2, 'a second real parcel books in')
      assert.deepEqual(await s.stored(), [1], 'a later parcel never changes the number')
      await shipRest(s)
      assert.deepEqual(await s.balances(), books(16, 40))
    })

    on('partial refunds 1 then 1: both cancelled', async (s) => {
      await s.refund(1)
      await s.refund(1)
      assert.deepEqual(await s.stored(), [1, 1])
      await nothingLeftToShip(s)
      assert.deepEqual(await s.balances(), books(12, 30))
      assert.deepEqual(await s.stockOf(), { onHand: 2, layers: 2, reserved: 0 })
    })

    on('partial refunds 3 then 1: two cancelled, then two returned', async (s) => {
      await s.refund(3)
      await s.refund(1)
      assert.deepEqual(await s.stored(), [2, 0])
      await nothingLeftToShip(s)
      assert.deepEqual(await s.balances(), books(4, 10))
      assert.equal(await s.returnedOnHand(), transit ? 0 : 2)
    })

    on('a restocked parcel of 2, then two refunds of 1: two units in stock, not four', async (s) => {
      await s.arrive(2)
      await s.refund(1)
      await s.refund(1)
      assert.deepEqual(await s.stored(), [0, 0])
      assert.equal(await s.returnedOnHand(), 2)
      await shipRest(s)
      assert.equal(await s.shippedUnits(), 5)
    })

    on('staging fails, the rest ships, then Retry Accounting: the number stands', async (s) => {
      const refundId = await s.refundFailingStaging(1)
      await s.ship()
      await s.batch()
      await s.retry(refundId)
      await s.batch()
      assert.deepEqual(await s.stored(), [1])
      assert.deepEqual(await s.balances(), books(16, 40))
      assert.deepEqual(await s.stockOf(), { onHand: 1, layers: 1, reserved: 0 })
    })

    on('a redelivered refund after more has shipped changes nothing', async (s) => {
      const externalRefundId = 900_000_000 + Math.floor(Math.random() * 90_000_000)
      const first = await s.refund(1, { externalRefundId })
      await shipRest(s)
      const again = await s.request(1, { externalRefundId })
      assert.equal(again.success && again.createdRefund.id, first.createdRefund.id, JSON.stringify(again))
      assert.deepEqual(await s.stored(), [1])
      assert.deepEqual(await s.balances(), books(16, 40))
    })

    on('a packed unit counts as unshipped: the old parcel is refused', async (s) => {
      const packed = await s.draft()
      await s.move(packed, ['PICKING', 'PACKED'])
      await s.refund(1)
      assert.deepEqual(await s.stored(), [1])
      const refused = await s.rig.transitionShipmentStatus(s.db, { shipmentId: packed, targetStatus: 'SHIPPED' })
      assert.equal(refused.success, false)
      assert.match(refused.success ? '' : refused.error, /Reopen for repack/)
      assert.equal(await s.shippedUnits(), 3)
      // The way out beside a dispatched shipment: reopen, which releases the cancelled unit, then build the parcel again.
      await repackAndShipRest(s, packed)
      assert.equal(await s.shippedUnits(), 4)
      assert.deepEqual(await s.balances(), books(16, 40))
      assert.equal((await s.stockOf()).reserved, 0)
    })

    test(`nothing shipped, a packed unit: refused, then repacked (${label})`, { skip }, async () => {
      await withShopOrder({ kit, transit }, async (s) => {
        await s.batch()
        const packed = await s.draft()
        await s.move(packed, ['PICKING', 'PACKED'])
        await s.refund(1)
        assert.deepEqual(await s.stored(), [1])
        const refused = await s.rig.transitionShipmentStatus(s.db, { shipmentId: packed, targetStatus: 'SHIPPED' })
        assert.match(refused.success ? '' : refused.error, /Reopen for repack/)
        // The button on the shipment: reopen, re-allocate and release the refunded reservation.
        const { reopenShipmentForRepackAction } = await import('@/app/actions/allocation')
        const reopened = await reopenShipmentForRepackAction(packed)
        assert.equal(reopened.success, true, JSON.stringify(reopened))
        await shipRest(s)
        assert.equal(await s.shippedUnits(), 4)
        assert.deepEqual(await s.balances(), books(16, 40))
        assert.equal((await s.stockOf()).reserved, 0)
      })
    })

    on('a fraction: 1.5 cancelled, 0.5 ships', async (s) => {
      if (kit) return // a kit ships in whole kits
      await s.refund(1.5)
      assert.deepEqual(await s.stored(), [1.5])
      await shipRest(s)
      assert.equal(await s.shippedUnits(), 3.5)
      assert.deepEqual(await s.balances(), books(14, 35))
    })

    on('with no return warehouse only a restocked parcel counts', async (s) => {
      await s.parcel(1)
      await s.refund(1, { noWarehouse: true })
      assert.deepEqual(await s.stored(), [1], 'an open parcel has nowhere to be booked')
      await s.arrive(1)
      await s.refund(1, { noWarehouse: true })
      assert.deepEqual(await s.stored(), [1, 0])
    })

    on('a dismissed, replaced or inspect parcel proves nothing', async (s) => {
      for (const status of ['DISMISSED', 'REPLACED', 'INSPECT'] as const) await s.parcel(1, status)
      await s.refund(2)
      assert.deepEqual(await s.stored(), [2])
    })

    on('a parcel closed as Refunded only is used once', async (s) => {
      await s.parcel(1, 'REFUNDED_ONLY')
      await s.refund(1)
      await s.refund(1)
      assert.deepEqual(await s.stored(), [0, 1])
    })
  }
}

test('the same product on two lines: each line is split by its own despatch', { skip }, async () => {
  await withShopOrder({ lines: [3, 2] }, async (s) => {
    const byQty = await s.db.salesOrderLine.findMany({ where: { orderId: s.orderId }, select: { id: true, qty: true } })
    const lineA = byQty.find((l) => Number(l.qty) === 3)!.id
    const lineB = byQty.find((l) => Number(l.qty) === 2)!.id
    await s.batch()
    const draft = await s.draft()
    await s.db.shipmentLine.deleteMany({ where: { shipmentId: draft, lineId: lineB } })
    await s.dispatch(draft)
    await s.batch()
    await s.refund(1, { lines: [{ lineId: lineB, qty: 1 }] })
    await s.refund(1, { lines: [{ lineId: lineA, qty: 1 }] })
    assert.deepEqual(await s.stored(), [1, 0])
    await shipRest(s)
    assert.equal(await s.shippedUnits(), 4)
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 12, sales: 30 })
  })
})

test('restocked parcels that cover only part of the return: booked, with a warning naming the units', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await s.batch()
    await s.ship(5)
    await s.batch()
    await s.arrive(1)
    await s.refund(2)
    assert.equal(await s.returnedOnHand(), 3, 'the known limit: the parcel and the refund both book a unit')
    const warnings = await s.activity('refund_return_possibly_counted_twice')
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0]!.level, 'WARNING')
    assert.match(warnings[0]!.description, /1 x /)
  })
})

/** Waits until `count` backends are blocked behind `pid`, directly or through each other. */
async function waitForBlocked(s: ShopRefundScenario, count: number) {
  for (let i = 0; i < 400; i += 1) {
    const rows = await s.db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0`
    if (rows[0]!.n >= count) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(`PRECONDITION: ${count} transactions are waiting on the order`)
}

for (const first of ['refund', 'despatch'] as const) {
  test(`a refund against the despatch of the last unit, ${first} first, 10 times`, { skip }, async () => {
    for (let round = 0; round < 10; round += 1) {
      await withShopOrder({}, async (s) => {
        await s.batch()
        await s.ship(4)
        await s.batch()
        const last = await s.draft()
        await s.move(last, ['PICKING', 'PACKED'])
        let release!: () => void
        const released = new Promise<void>((resolve) => { release = resolve })
        let held!: () => void
        const holding = new Promise<void>((resolve) => { held = resolve })
        const blocker = s.db.$transaction(async (tx) => {
          await s.rig.lockSalesOrder(tx, s.orderId)
          held()
          await released
        }, { timeout: 30_000 })
        await holding
        const refund = () => s.request(1)
        const despatch = () => s.rig.transitionShipmentStatus(s.db, { shipmentId: last, targetStatus: 'SHIPPED' })
        const one = first === 'refund' ? refund() : despatch()
        await waitForBlocked(s, 1)
        const two = first === 'refund' ? despatch() : refund()
        await waitForBlocked(s, 2)
        release()
        const [a, b] = await Promise.all([one, two, blocker])
        const refunded = (first === 'refund' ? a : b) as Awaited<ReturnType<typeof refund>>
        const moved = (first === 'refund' ? b : a) as Awaited<ReturnType<typeof despatch>>
        assert.equal(refunded.success, true, JSON.stringify(refunded))
        if (first === 'refund') {
          assert.equal(moved.success, false, 'the cancelled unit does not leave')
          assert.deepEqual(await s.stored(), [1])
          assert.equal(await s.returnedOnHand(), 0)
        } else {
          assert.equal(moved.success, true, JSON.stringify(moved))
          assert.deepEqual(await s.stored(), [0])
          assert.equal(await s.returnedOnHand(), 1)
        }
      })
    }
  })
}

test('a full shop refund that returned 3 and cancelled 2: the warehouse reporting the whole order sent gets one warning for 2 units', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await threeShipped(s)
    await s.refund(5)
    assert.deepEqual(await s.stored(), [2])
    assert.deepEqual(await s.refundWarehouses(), ['returns'])
    const { applyExternalFulfillmentUpdate } = await import('@/lib/fulfillment/external-fulfillment')
    const outcome = await applyExternalFulfillmentUpdate({ source: 'mintsoft', lookup: { orderId: s.orderId }, targetShipmentStatus: 'SHIPPED' })
    assert.equal(outcome.success, true, outcome.success ? '' : outcome.error)
    const rows = await s.activity('external_fulfillment_cancelled_units_check')
    assert.equal(rows.length, 1)
    assert.match(String(rows[0]!.description), /2 x /)
  })
})

test('a refund that adopted its parcel still owes the unshipped units to a warehouse despatch', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await threeShipped(s)
    await s.arrive(1)
    await s.refund(1)
    assert.deepEqual(await s.refundWarehouses(), [null], 'PRECONDITION: the refund adopted the arrival')
    const { findExternalFulfillmentShortfall } = await import('@/lib/fulfillment/external-fulfillment')
    assert.deepEqual((await findExternalFulfillmentShortfall(s.orderId)).map((row) => Number(row.demandQty)), [5])
  })
})

/** What the sync would say and do about a refund's units: the split, the activity note and whether a no-warehouse task is raised. */
async function reported(result: { unitSplit?: unknown; returnedRows: Array<{ qty: number }> }, hasWarehouse: boolean) {
  const sync = await import('@/lib/connectors/woocommerce/sync/refund-sync')
  const returnStock = { bookedUnits: result.returnedRows.reduce((sum, row) => sum + Number(row.qty), 0), notBooked: false, ...(result.unitSplit as object) }
  return { split: result.unitSplit, note: sync.refundSyncedNote(true, hasWarehouse, returnStock), task: hasWarehouse ? false : sync.needsReturnWarehouseTask?.(returnStock) }
}
const split = (cancelledUnits: number, returnedUnits: number, adoptedUnits: number, unmatchedUnits = 0) => ({ cancelledUnits, returnedUnits, adoptedUnits, unmatchedUnits })

for (const noWarehouse of [false, true]) {
  const label = noWarehouse ? 'no return warehouse' : 'return warehouse'
  for (const cancelled of [0, 2]) {
    test(`an unmatched line${cancelled ? ' beside cancelled units' : ' only'} is counted and named (${label})`, { skip }, async () => {
      await withShopOrder({}, async (s) => {
        await threeShipped(s)
        const lines = [...(cancelled ? [{ lineId: s.lineId, qty: cancelled }] : []), { lineId: s.lineId, qty: 1, unmatched: true }]
        const got = await reported(await s.refund(cancelled + 1, { noWarehouse, lines }), !noWarehouse)
        assert.deepEqual(got.split, split(cancelled, 0, 0, 1))
        assert.match(got.note, /1 unit\(s\) are on lines IMS could not match to a product/)
        assert.equal(got.task, noWarehouse)
      })
    })
  }

  for (const kit of [false, true]) {
    const what = `${kit ? 'kit' : 'product'}, ${label}`
    test(`an adopted parcel that covers every returned unit (${what})`, { skip }, async () => {
      await withShopOrder({ kit }, async (s) => {
        await threeShipped(s)
        await s.arrive(3)
        const got = await reported(await s.refund(5, { noWarehouse }), !noWarehouse)
        assert.deepEqual(got.split, split(2, 3, 3))
        assert.match(got.note, /3 returned unit\(s\) were already restocked/)
        assert.doesNotMatch(got.note, /NO default return warehouse|check the order/)
        assert.equal(got.task, false)
      })
    })

    // Adoption takes every unit the refund would book, or none. It can still cover only part of what came back: a unit
    // whose issued cost is not on record is returned, but is never booked or asked of the returns inbox.
    test(`an adopted parcel that covers only part of the returned units (${what})`, { skip }, async () => {
      await withShopOrder({ kit }, async (s) => {
        await s.batch()
        await s.ship(2)
        const last = await s.draft(1)
        await s.dispatch(last)
        await s.batch()
        await s.arrive(2)
        await s.db.shipmentLine.updateMany({ where: { shipmentId: last }, data: { costLayerSnapshot: [] } })
        const layers = await s.db.costLayer.findMany({ where: { product: { OR: [{ id: s.productId }, { sku: { startsWith: 'SHC' } }] } }, select: { id: true } })
        await s.db.cogsEntry.deleteMany({ where: { costLayerId: { in: layers.map((layer) => layer.id) } } })
        const result = await s.refund(5, { noWarehouse })
        const got = await reported(result, !noWarehouse)
        assert.deepEqual(got.split, split(2, 3, 2))
        assert.match(got.note, /2 returned unit\(s\) were already restocked/)
        assert.match(got.note, noWarehouse ? /for 1 returned unit\(s\), NO default return warehouse/ : /booked no stock for 1 returned unit\(s\)/)
        assert.equal(got.task, noWarehouse)
      })
    })

    test(`a restocked parcel too small to adopt leaves every returned unit uncovered (${what})`, { skip }, async () => {
      await withShopOrder({ kit }, async (s) => {
        await threeShipped(s)
        await s.arrive(1)
        const got = await reported(await s.refund(5, { noWarehouse }), !noWarehouse)
        assert.deepEqual(got.split, split(2, 3, 0))
        assert.doesNotMatch(got.note, /already restocked from the returns inbox/)
        assert.equal(got.task, noWarehouse)
      })
    })
  }
}

// With accounting off there is no staging, so the stock is booked from the rows built at creation: they must honour the same number.
for (const transit of [false, true]) {
  for (const kit of [false, true]) {
    test(`with accounting off, refund 3 returns one unit, not three (${transit ? 'transit on' : 'transit off'}, ${kit ? 'kit' : 'product'})`, { skip }, async () => {
      await withShopOrder({ kit, transit }, async (s) => {
        await s.ship(3)
        const result = await s.request(3, {}, null as never)
        assert.equal(result.success, true)
        if (!result.success) return
        assert.deepEqual(await s.stored(), [2])
        if (transit) {
          const expected = await s.db.returnExpectationLine.aggregate({ where: { expectation: { refundId: result.createdRefund.id } }, _sum: { qty: true } })
          assert.equal(Number(expected._sum.qty ?? 0), kit ? 3 : 1, 'component units expected back')
          assert.equal(await s.returnedOnHand(), 0)
        } else {
          assert.equal(await s.returnedOnHand(), 1)
        }
      })
    })
  }
}

// A unit an earlier refund returned belongs to the parcel that refund used, not to whichever parcel was restocked.
for (const transit of [false, true]) {
  for (const kit of [false, true]) {
    const label = `${transit ? 'transit on' : 'transit off'}, ${kit ? 'kit' : 'product'}`

    test(`a refund used an open parcel; a second parcel restocked later is still free for the next refund (${label})`, { skip }, async () => {
      await withShopOrder({ kit, transit }, async (s) => {
        await threeShipped(s)
        await s.parcel(1)
        await s.refund(1)
        await s.arrive(1)
        await s.refund(1)
        assert.deepEqual(await s.stored(), [0, 0], 'two logged parcels, two returned units')
        await shipRest(s)
        assert.equal(await s.shippedUnits(), 5)
      })
    })

    test(`a parcel of 3 that stood for a refund of 2 still offers its third unit once restocked (${label})`, { skip }, async () => {
      await withShopOrder({ kit, transit }, async (s) => {
        await threeShipped(s)
        const parcel = await s.parcel(3)
        await s.refund(2)
        await s.restock(parcel)
        await s.refund(1)
        assert.deepEqual(await s.stored(), [0, 0], 'the parcel held three units')
        await shipRest(s)
        assert.equal(await s.shippedUnits(), 5)
      })
    })
  }
}

for (const kit of [false, true]) {
  test(`6 shipped, parcel of 3, refund 2, restock, refund 4: the unit that is in stock twice is named (${kit ? 'kit' : 'product'})`, { skip }, async () => {
    await withShopOrder({ kit, ordered: 6 }, async (s) => {
      await s.batch()
      await s.ship(6)
      await s.batch()
      const parcel = await s.parcel(3)
      await s.refund(2)
      await s.restock(parcel)
      await s.refund(4)
      assert.equal(await s.returnedOnHand(), 7, 'adoption is all or nothing: one unit is booked twice')
      const warnings = await s.activity('refund_return_possibly_counted_twice')
      assert.equal(warnings.length, 1, 'and a person is told')
      assert.match(warnings[0]!.description, kit ? /1 x .*2 x |2 x .*1 x / : /1 x /)
    })
  })
}

/** Reopens a parcel through the button's action, then builds and dispatches what is still owed. */
async function repackAndShipRest(s: ShopRefundScenario, shipmentId: string) {
  const { reopenShipmentForRepackAction } = await import('@/app/actions/allocation')
  const reopened = await reopenShipmentForRepackAction(shipmentId)
  assert.equal(reopened.success, true, JSON.stringify(reopened))
  await shipRest(s)
  return reopened
}
const settled = async (s: ShopRefundScenario, shipped: number, sales = shipped * 10) => {
  assert.equal(await s.shippedUnits(), shipped)
  assert.deepEqual(await s.balances(), books(shipped * 4, sales))
  assert.equal((await s.stockOf()).reserved, 0)
  assert.equal(await s.db.orderAllocation.count({ where: { orderId: s.orderId, qty: { lte: 0 } } }), 0)
}

for (const kit of [false, true]) {
  for (const status of ['PICKING', 'PACKED'] as const) {
    test(`a ${status} parcel holding cancelled units beside a dispatched one is repacked and sent (${kit ? 'kit' : 'product'})`, { skip }, async () => {
      await withShopOrder({ kit }, async (s) => {
        await threeShipped(s)
        const parcel = await s.draft()
        await s.move(parcel, status === 'PICKING' ? ['PICKING'] : ['PICKING', 'PACKED'])
        await s.db.shipment.update({ where: { id: parcel }, data: { trackingNumber: 'TRACK-1' } })
        await s.refund(1)
        await repackAndShipRest(s, parcel)
        await settled(s, 4)
        const trail = JSON.stringify([...await s.activity('shipment_reopened_for_repack'), ...await s.activity('pending_shipments_retired'), ...await s.activity('pending_shipments_replaced'), ...await s.db.shipment.findMany({ where: { orderId: s.orderId }, select: { trackingNumber: true } })])
        assert.match(trail, /TRACK-1/, 'the label is kept or named')
      })
    })
  }
}

test('a parcel is not reopened beside a dispatched one while a refund still owes its accounting', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await threeShipped(s)
    const parcel = await s.draft()
    await s.move(parcel, ['PICKING', 'PACKED'])
    const refundId = await s.refundFailingStaging(1)
    const { reopenShipmentForRepackAction } = await import('@/app/actions/allocation')
    const refused = await reopenShipmentForRepackAction(parcel)
    assert.equal(refused.success, false)
    assert.match(String(refused.error), /accounting to finish.*Retry Accounting/)
    assert.equal((await s.db.shipment.findUnique({ where: { id: parcel }, select: { status: true } }))?.status, 'PACKED')
    await s.retry(refundId)
    await repackAndShipRest(s, parcel)
    await settled(s, 4)
  })
})

test('a packed parcel that holds nothing cancelled, beside a dispatched one, still cannot be reopened', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await threeShipped(s)
    const parcel = await s.draft(1)
    await s.move(parcel, ['PICKING', 'PACKED'])
    await s.refund(1)
    const reopened = await s.rig.reopenShipmentForRepack(s.db, parcel)
    assert.equal(reopened.success === false && reopened.code, 'UNREOPENABLE_SIBLING')
    await s.dispatch(parcel).catch(() => {})
    const moved = await s.rig.transitionShipmentStatus(s.db, { shipmentId: parcel, targetStatus: 'SHIPPED' })
    assert.equal(await s.shippedUnits(), 4, JSON.stringify(moved))
  })
})

test('a packed parcel of two lines of which only one holds a cancelled unit is repacked', { skip }, async () => {
  await withShopOrder({ lines: [3, 2] }, async (s) => {
    const byQty = await s.db.salesOrderLine.findMany({ where: { orderId: s.orderId }, select: { id: true, qty: true } })
    const lineB = byQty.find((l) => Number(l.qty) === 2)!.id
    await s.batch()
    const first = await s.draft()
    await s.db.shipmentLine.updateMany({ where: { shipmentId: first }, data: { qty: 1 } })
    await s.dispatch(first)
    await s.batch()
    const parcel = await s.draft()
    await s.move(parcel, ['PICKING', 'PACKED'])
    await s.refund(1, { lines: [{ lineId: lineB, qty: 1 }] })
    await repackAndShipRest(s, parcel)
    await settled(s, 4)
  })
})

for (const which of ['the packed one', 'the picking one'] as const) {
  test(`a third parcel in picking: ${which} can be repacked, the other stays`, { skip }, async () => {
    await withShopOrder({}, async (s) => {
      await s.batch()
      await s.ship(2)
      await s.batch()
      const picking = await s.draft(1)
      await s.move(picking, ['PICKING'])
      const packed = await s.draft(2)
      await s.move(packed, ['PICKING', 'PACKED'])
      await s.refund(1)
      const [again, other] = which === 'the packed one' ? [packed, picking] : [picking, packed]
      const { reopenShipmentForRepackAction } = await import('@/app/actions/allocation')
      assert.equal((await reopenShipmentForRepackAction(again)).success, true)
      assert.notEqual((await s.db.shipment.findUnique({ where: { id: other }, select: { status: true } }))?.status, 'PENDING')
      await s.move(other, which === 'the packed one' ? ['PACKED', 'SHIPPED'] : ['SHIPPED'])
      // The packed parcel alone is everything still owed; the picking one was one of the two it left to rebuild.
      if (which === 'the packed one') await shipRest(s)
      else { await nothingLeftToShip(s); await s.batch() }
      await settled(s, 4)
    })
  })
}

for (const against of ['despatch', 'refund'] as const) {
  test(`repacking against a ${against} at the same time, 6 times`, { skip }, async () => {
    for (let round = 0; round < 6; round += 1) {
      await withShopOrder({}, async (s) => {
        await threeShipped(s)
        const parcel = await s.draft()
        await s.move(parcel, ['PICKING', 'PACKED'])
        await s.refund(1)
        const { reopenShipmentForRepackAction } = await import('@/app/actions/allocation')
        const other = against === 'despatch'
          ? s.rig.transitionShipmentStatus(s.db, { shipmentId: parcel, targetStatus: 'SHIPPED' }).catch((e: Error) => ({ success: false as const, error: e.message }))
          : s.request(1)
        const [first, result] = await Promise.all([reopenShipmentForRepackAction(parcel), other])
        if (against === 'despatch') assert.equal(first.success, true, JSON.stringify(first))
        else if (!first.success) assert.match(String(first.error), /accounting to finish/)
        if (against === 'despatch') assert.equal(result.success, false, 'the over-full parcel never leaves')
        else {
          assert.equal(result.success, true, JSON.stringify(result))
          const made = result as Awaited<ReturnType<typeof s.request>>
          if (made.success) {
            await s.queueReversals(made.accountingSyncs)
            await s.db.salesOrderRefund.update({ where: { id: made.createdRefund.id }, data: { accountingRetryRequired: false } })
            await s.release()
          }
          // Refused while the second refund was still queueing its accounting: the same click works afterwards.
          if (!first.success) assert.equal((await reopenShipmentForRepackAction(parcel)).success, true)
        }
        await shipRest(s).catch(async (e: Error) => { if (against === 'despatch') throw e; await nothingLeftToShip(s) })
        // The harness does not count the second refund's credit note, so the sales figure stays at the first one's.
        await settled(s, against === 'despatch' ? 4 : 3, 40)
      })
    }
  })
}

/** The harness releases the reservation itself, so the refunds' release jobs are closed as the app's release closes them. */
async function resolveReleases(s: ShopRefundScenario) {
  const { resolveRefundReservationReleaseOutbox } = await import('@/lib/domain/sales/refund-reservation-release-outbox')
  for (const refund of await s.db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })) await resolveRefundReservationReleaseOutbox(refund.id, { client: s.db })
}

for (const shippedBefore of [0, 3]) {
  test(`a partial refund that retired a draft, ${shippedBefore} shipped before: the warehouse reporting the order sent asks about the cancelled unit`, { skip }, async () => {
    await withShopOrder({}, async (s) => {
      await s.batch()
      if (shippedBefore) { await s.ship(shippedBefore); await s.batch() }
      await s.draft()
      await s.refund(1)
      assert.equal((await s.activity('pending_shipments_retired')).length, 1, 'PRECONDITION: the refund retired the draft')
      await resolveReleases(s)
      // With a dispatched shipment on the order the operator builds the new one; with none the despatch builds it.
      if (shippedBefore) await s.draft()
      const { applyExternalFulfillmentUpdate } = await import('@/lib/fulfillment/external-fulfillment')
      const outcome = await applyExternalFulfillmentUpdate({ source: 'mintsoft', lookup: { orderId: s.orderId }, targetShipmentStatus: 'SHIPPED' })
      assert.equal(outcome.success, true, outcome.success ? '' : outcome.error)
      assert.equal(await s.shippedUnits(), 4)
      const rows = await s.activity('external_fulfillment_cancelled_units_check')
      assert.equal(rows.length, 1)
      assert.match(String(rows[0]!.description), /1 x /)
    })
  })
}

test('a partial refund before any shipment existed: a warehouse despatch asks nothing', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await s.batch()
    await s.refund(1)
    await resolveReleases(s)
    const { applyExternalFulfillmentUpdate } = await import('@/lib/fulfillment/external-fulfillment')
    const outcome = await applyExternalFulfillmentUpdate({ source: 'mintsoft', lookup: { orderId: s.orderId }, targetShipmentStatus: 'SHIPPED' })
    assert.equal(outcome.success, true, outcome.success ? '' : outcome.error)
    assert.equal((await s.activity('external_fulfillment_cancelled_units_check')).length, 0)
  })
})

test('no return warehouse and a restocked parcel too small to adopt: the task says how many are already in stock', { skip }, async () => {
  await withShopOrder({}, async (s) => {
    await threeShipped(s)
    await s.arrive(1)
    const result = await s.refund(5, { noWarehouse: true })
    const sync = await import('@/lib/connectors/woocommerce/sync/refund-sync')
    const returnStock = { bookedUnits: 0, notBooked: false, ...(result.unitSplit as object), alreadyInStock: (result as { alreadyInStock?: Array<{ sku: string; qty: number }> }).alreadyInStock }
    const written: string[] = []
    const wcRefundId = 800_000_000 + Math.floor(Math.random() * 90_000_000)
    await sync.recordRefundWithoutReturnWarehouse({
      client: s.db, orderId: s.orderId, orderNumber: 'N', externalOrderId: 1, wcRefundId, amount: '50',
      writeActivity: (async (entry: { description: string }) => { written.push(entry.description) }) as never,
      units: sync.returnWarehouseTaskUnits?.(returnStock),
    })
    const task = await s.db.wmsOperatorTask.findFirst({ where: { orderId: s.orderId }, select: { queryText: true } })
    const sku = (await s.db.product.findUniqueOrThrow({ where: { id: s.productId }, select: { sku: true } })).sku
    const expected = `1 of these unit(s) (1 x ${sku}) are already in stock from the Returns inbox. Add only the other 2 by stock adjustment.`
    assert.ok(written[0]?.includes(expected), written[0])
    assert.ok(task?.queryText.includes(expected), task?.queryText)
    assert.equal((await s.activity('refund_return_possibly_counted_twice')).length, 1)
  })
})
