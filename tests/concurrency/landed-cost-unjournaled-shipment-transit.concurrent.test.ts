import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import {
  INVENTORY_ACCOUNT, TRANSIT_ACCOUNT, loadEnv, postJournals, recalculate, seedWorld, setJournalPosting, uid,
} from './in-transit-residue-fixtures'

/**
 * LATE LANDED COST ON SOLD UNITS OF A SHIPMENT THE DAILY BATCH HAS NOT JOURNALED YET, ON A REAL DATABASE.
 *
 * The freight bill debits Stock in Transit for the whole freight (here 20). A landed-cost revaluation that
 * lands after some units were sold must clear the whole 20 out of Transit: the remaining units' share to
 * Inventory (DR Inventory / CR Transit) and the sold units' share to cost of sales (DR COGS / CR Transit).
 * For a JOURNALED shipment the revaluation journal posts its own DR COGS / CR Transit. For an UN-journaled
 * shipment the revaluation hands the delta to the daily batch (cogsBatchAmount is rewritten and the amount
 * is dropped from the landed-cost COGS journal), and the batch used to post DR COGS / CR Allocated Inventory
 * (or CR Inventory) for the whole revalued amount, so nothing ever credited Transit for the sold units' share.
 *
 * Every journal here is produced by production code; the freight bill is the only hand-written leg (the
 * freight bill is posted by the purchase-bill flow, not by landed cost): DR Transit for the freight amount.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

const COGS = '5000'
const ALLOCATED = '1210'

type Line = { accountCode?: string; debit?: number; credit?: number }

async function configure() {
  const { db } = await import('@/lib/db')
  for (const [key, value] of [
    ['xero_cogs_account', COGS], ['xero_allocated_inventory_account', ALLOCATED],
    ['xero_daily_batch_enabled', 'true'], ['xero_unearned_revenue_account', '2100'], ['xero_sales_account', '4000'],
  ] as Array<[string, string]>) {
    await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  }
}

/** The goods order's world plus a sales order whose first `soldQty` units were sold from its layer. */
async function seedSale(label: string, opts: { paid: boolean; soldQty: number; freightAmount?: number; allocatedQty?: number }) {
  const { db } = await import('@/lib/db')
  const { Prisma } = await import('@/app/generated/prisma/client')
  const D = (v: number | string) => new Prisma.Decimal(String(v))
  const world = await seedWorld(label, { lineQty: 10, unitCost: 10, freightAmount: opts.freightAmount ?? 20, transferQty: 0 })
  await db.stockLevel.create({ data: { productId: world.productId, warehouseId: world.w1, quantity: D(10), reservedQty: D(opts.soldQty) } })
  const total = opts.soldQty * 100
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `LCT-${uid()}`, status: 'ALLOCATED', currency: 'GBP', fxRateToBase: D(1),
      subtotalForeign: D(total), totalForeign: D(total), subtotalBase: D(total), taxBase: D(0), totalBase: D(total),
      accountingInvoiceId: `INV-${uid()}`,
      ...(opts.paid ? { paidAt: new Date() } : {}),
      lines: { create: [{ productId: world.productId, description: 'lct', qty: D(opts.soldQty), unitPriceForeign: D(100), unitPriceBase: D(100), taxForeign: D(0), taxBase: D(0), totalForeign: D(total), totalBase: D(total) }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const lineId = order.lines[0]!.id
  await db.orderAllocation.create({
    data: {
      orderId: order.id, lineId, productId: world.productId, warehouseId: world.w1, qty: D(opts.allocatedQty ?? opts.soldQty),
    },
  })
  const ship = async () => {
    // Dispatch consumes the units from the layer (an allocation only reserves them).
    await db.costLayer.update({ where: { id: world.layerId }, data: { remainingQty: D(10 - opts.soldQty) } })
    await db.stockLevel.update({ where: { productId_warehouseId: { productId: world.productId, warehouseId: world.w1 } }, data: { quantity: D(10 - opts.soldQty), reservedQty: D(0) } })
    return (await db.shipment.create({
    data: {
      orderId: order.id, warehouseId: world.w1, status: 'SHIPPED', shippedAt: new Date(), cogsBatchAmount: D(opts.soldQty * 10),
      lines: { create: [{ lineId, productId: world.productId, qty: D(opts.soldQty), costLayerSnapshot: [{ costLayerId: world.layerId, qty: String(opts.soldQty), unitCostBase: '10' }] }] },
    },
    select: { id: true },
  })).id
  }
  return { world, orderId: order.id, lineId, ship }
}

/**
 * The sales side of the scenario, removed. A JOURNALED shipment whose sync-log rows are gone is a lost batch to the
 * batch's recreate sweep, which would rebuild it into the next test file's run, so the shipment goes with its logs.
 */
async function removeSale(orderId: string, shipmentId: string | undefined) {
  const { db } = await import('@/lib/db')
  const shipment = shipmentId ? await db.shipment.findUnique({ where: { id: shipmentId }, select: { shipmentJournalBatchRef: true } }) : null
  const order = await db.salesOrder.findUnique({ where: { id: orderId }, select: { inventoryAllocatedBatchRef: true, revenueDeferredBatchRef: true } })
  const refs = [shipment?.shipmentJournalBatchRef, order?.inventoryAllocatedBatchRef, order?.revenueDeferredBatchRef].filter((ref): ref is string => Boolean(ref))
  if (refs.length > 0) await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: refs } } })
  if (shipmentId) {
    await db.cogsSubledgerMovement.deleteMany({ where: { sourceRef: shipmentId } })
    await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: shipmentId } })
    await db.shipmentLine.deleteMany({ where: { shipmentId } })
    await db.shipment.deleteMany({ where: { id: shipmentId } })
  }
  await db.orderAllocation.deleteMany({ where: { orderId } })
  await db.salesOrderLine.deleteMany({ where: { orderId } })
  await db.salesOrder.deleteMany({ where: { id: orderId } })
}

/** Every journal line the scenario produced, by account: net DR - CR, from the queued sync-log payloads. */
async function ledger(refs: { goodsId: string; shipmentId: string; orderId: string }) {
  const { db } = await import('@/lib/db')
  const shipment = await db.shipment.findUniqueOrThrow({ where: { id: refs.shipmentId }, select: { shipmentJournalBatchRef: true } })
  const order = await db.salesOrder.findUniqueOrThrow({ where: { id: refs.orderId }, select: { inventoryAllocatedBatchRef: true } })
  const rows = await db.accountingSyncLog.findMany({
    where: {
      OR: [
        ...(order.inventoryAllocatedBatchRef ? [{ referenceId: order.inventoryAllocatedBatchRef }] : []),
        { referenceId: { in: [refs.goodsId, refs.shipmentId] } },
        ...(shipment.shipmentJournalBatchRef ? [{ referenceId: shipment.shipmentJournalBatchRef }] : []),
      ],
    },
    select: { type: true, payload: true },
  })
  const net = new Map<string, number>()
  for (const row of rows) {
    for (const line of ((row.payload as { lines?: Line[] }).lines ?? [])) {
      if (!line.accountCode) continue
      net.set(line.accountCode, Math.round(((net.get(line.accountCode) ?? 0) + (line.debit ?? 0) - (line.credit ?? 0)) * 100) / 100)
    }
  }
  return { net, types: rows.map((row) => row.type as string) }
}

test('late landed cost on sold units of a not-yet-journaled shipment clears Transit', { skip }, async (t) => {
  loadEnv()
  const { assertScratchDatabaseBeforeAnyWrite } = await import('./scratch-database-guard')
  await assertScratchDatabaseBeforeAnyWrite()
  await setJournalPosting(true)
  await configure()
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')

  /** 10 units @ 10, 3 sold, freight 20 -> layer 12: sold share 6, remaining share 14. The freight bill debited Transit 20. */
  const FREIGHT_BILL_TRANSIT_DEBIT = 20

  for (const variant of [
    { name: 'shipped before payment (cost relieved straight from Inventory)', paid: false, allocatedFirst: false },
    { name: 'paid and reclassified to Allocated Inventory before the late cost', paid: true, allocatedFirst: true },
    { name: 'paid, reclassified AFTER the late cost', paid: true, allocatedFirst: false },
  ]) {
    await t.test(variant.name, async () => {
      const { db } = await import('@/lib/db')
      const sale = await seedSale(`lct${uid().slice(0, 6)}`, { paid: variant.paid, soldQty: 3 })
      let shipmentId: string | undefined
      try {
        const settle = async () => {
          const run = await runDailyBatchSync()
          assert.deepEqual(run.errors, [], 'the batch ran clean')
        }
        if (variant.allocatedFirst) await settle() // A1 + A2 at the OLD cost, before the shipment exists
        shipmentId = await sale.ship()

        const { result } = await recalculate(sale.world)
        await postJournals(result)
        const shipment = await db.shipment.findUniqueOrThrow({ where: { id: shipmentId }, select: { cogsBatchAmount: true, shipmentJournalDate: true } })
        assert.equal(shipment.shipmentJournalDate, null, 'PRECONDITION: the shipment is not journaled when the late cost lands')
        assert.equal(Number(shipment.cogsBatchAmount), 36, 'PRECONDITION: the shipment was revalued 30 -> 36')

        await settle() // Group B (and A2 for the third variant)
        const after = await db.shipment.findUniqueOrThrow({ where: { id: shipmentId }, select: { shipmentJournalDate: true } })
        assert.ok(after.shipmentJournalDate, 'PRECONDITION: the batch journaled the shipment')

        const { net, types } = await ledger({ goodsId: sale.world.goodsId, shipmentId, orderId: sale.orderId })
        const transit = FREIGHT_BILL_TRANSIT_DEBIT + (net.get(TRANSIT_ACCOUNT) ?? 0)
        console.log(`${variant.name}: journals=${types.join(',')} net=${JSON.stringify(Object.fromEntries(net))} => Transit left = ${transit}`)
        assert.equal(net.get(COGS) ?? 0, 36, 'COGS carries the sold units at the landed cost')
        assert.equal(transit, 0, 'Transit is cleared: the whole freight went to Inventory (remaining units) and COGS (sold units)')
        // Allocated Inventory nets to zero once the sold units' cost has left it; Inventory holds exactly the 7 units left at 12.
        assert.equal(net.get(ALLOCATED) ?? 0, 0, 'Allocated Inventory nets to zero')
        assert.equal(net.get(INVENTORY_ACCOUNT) ?? 0, -16, 'Inventory ends at the 7 remaining units at 12: +14 reclass, -30 relief of the sold units at their received cost')
      } finally {
        await removeSale(sale.orderId, shipmentId)
      }
    })
  }

  await t.test('A2 posted part of the units at the old cost, an allocation change reset its stamp, and the late cost lands before the second A2 pass', async () => {
    // 10 units @ 10 sold; A2 pass 1 pins 6 (60). 4 more are allocated and the stamp is reset (as an allocation change does),
    // all 10 ship, then freight 10 lands (layer 11) before the next batch. A2 pass 2 records the other 4 at the revalued
    // cost (44), so A2 debited 104 in all: Group B must relieve 104 from Allocated Inventory (not 110), give 4 back to
    // Inventory, and clear the whole 10 from Transit. Reading "has A2 run" from the order's stamp at revaluation time
    // got this wrong in both directions (the stamp is null here although A2 already posted 6 units at the old cost).
    const { db } = await import('@/lib/db')
    const sale = await seedSale(`lct${uid().slice(0, 6)}`, { paid: true, soldQty: 10, allocatedQty: 6, freightAmount: 10 })
    let shipmentId: string | undefined
    try {
      assert.deepEqual((await runDailyBatchSync()).errors, [], 'pass 1 ran clean')
      const first = await db.salesOrder.findUniqueOrThrow({ where: { id: sale.orderId }, select: { inventoryAllocatedDate: true, allocationBatchAmount: true } })
      assert.ok(first.inventoryAllocatedDate, 'PRECONDITION: A2 pass 1 ran')
      assert.equal(Number(first.allocationBatchAmount), 60, 'PRECONDITION: A2 pass 1 posted 6 units at 10')
      await db.orderAllocation.updateMany({ where: { orderId: sale.orderId }, data: { qty: 10 } })
      await db.salesOrder.update({ where: { id: sale.orderId }, data: { inventoryAllocatedDate: null } })
      shipmentId = await sale.ship()
      const { result } = await recalculate(sale.world)
      await postJournals(result)
      assert.equal(await db.shipment.findUniqueOrThrow({ where: { id: shipmentId } }).then((row) => Number(row.cogsBatchAmount)), 110, 'PRECONDITION: revalued 100 -> 110')
      assert.deepEqual((await runDailyBatchSync()).errors, [], 'pass 2 ran clean')
      const after = await db.shipment.findUniqueOrThrow({ where: { id: shipmentId }, select: { shipmentJournalDate: true, allocatedReliefAmount: true, lateCostPostedTransitAmount: true, lateCostPostedInventoryRestoreAmount: true } })
      assert.ok(after.shipmentJournalDate, 'PRECONDITION: journaled')
      const { net, types } = await ledger({ goodsId: sale.world.goodsId, shipmentId, orderId: sale.orderId })
      const transit = 10 + (net.get(TRANSIT_ACCOUNT) ?? 0)
      console.log(`partial A2: journals=${types.join(',')} net=${JSON.stringify(Object.fromEntries(net))} => Transit left = ${transit}; relief=${after.allocatedReliefAmount} restore=${after.lateCostPostedInventoryRestoreAmount}`)
      assert.equal(transit, 0, 'Transit is cleared')
      assert.equal(net.get(ALLOCATED) ?? 0, 0, 'Allocated Inventory nets to zero: relieved exactly what A2 debited')
      assert.equal(Number(after.allocatedReliefAmount), 104, 'the recorded relief is what A2 debited')
      assert.equal(Number(after.lateCostPostedInventoryRestoreAmount), 4)
      assert.equal(net.get(INVENTORY_ACCOUNT) ?? 0, -100, 'Inventory ends at the old cost of the 10 units sold')
      assert.equal(net.get(COGS) ?? 0, 110)
    } finally {
      await removeSale(sale.orderId, shipmentId)
    }
  })

  await t.test('the Transit sub-ledger rows of the late cost are keyed to the funding purchase order and the transit schedule reads them', async () => {
    const { db } = await import('@/lib/db')
    const sale = await seedSale(`lct${uid().slice(0, 6)}`, { paid: false, soldQty: 3 })
    let shipmentId: string | undefined
    try {
      shipmentId = await sale.ship()
      const { result } = await recalculate(sale.world)
      await postJournals(result)
      assert.deepEqual((await runDailyBatchSync()).errors, [])
      const rows = await db.transitSubledgerMovement.findMany({ where: { sourceType: 'LANDED_COST_CONSUMED_OFFSET', idempotencyKey: { startsWith: `dispatch-late-cost:${shipmentId}:` } } })
      assert.equal(rows.length, 1)
      assert.equal(rows[0]!.sourceRef, sale.world.goodsId, 'keyed to the purchase order, not the shipment')
      assert.equal(Number(rows[0]!.baseDelta), -6)
      const readers = await import('@/lib/reconciliation-pack/ims-readers')
      const { default: pg } = await import('pg')
      const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
      await client.connect()
      try {
        // The tier shares one database with every other file, whose own transit rows (some keyed to shipments, as the
        // journaled revaluation writes them) would make the WHOLE schedule unreadable whatever this file does. So the
        // reader's own query is narrowed to this purchase order's rows; everything else it does is unchanged.
        const narrowed = {
          query: (sql: string, values?: unknown[]) => client.query(
            sql.replace('FROM transit_subledger_movements m', `FROM (SELECT * FROM transit_subledger_movements WHERE source_ref = '${sale.world.goodsId}') m`),
            values,
          ),
        }
        const read = await readers.readImsSnapshot(narrowed as never, { sections: ['transitSchedule'], asOf: new Date().toISOString().slice(0, 10) })
        assert.ok(read.ok, `the transit schedule is readable: ${JSON.stringify(read)}`)
        const section = read.sections.transitSchedule
        assert.ok(section?.ok, `the section is readable: ${JSON.stringify(section)}`)
        const entry = section.value.net.find((row) => row.poId === sale.world.goodsId && row.sourceType === 'LANDED_COST_CONSUMED_OFFSET')
        assert.ok(entry, 'the schedule shows the row under its purchase order')
        assert.equal(Number(entry.net), -6)
      } finally {
        await client.end()
      }
    } finally {
      await removeSale(sale.orderId, shipmentId)
    }
  })

  await t.test('a lost Group B journal is rebuilt from what it recorded posting, and not from today\'s Transit mapping', async () => {
    const { db } = await import('@/lib/db')
    const sale = await seedSale(`lct${uid().slice(0, 6)}`, { paid: false, soldQty: 3 })
    let shipmentId: string | undefined
    try {
      shipmentId = await sale.ship()
      const { result } = await recalculate(sale.world)
      await postJournals(result)
      assert.deepEqual((await runDailyBatchSync()).errors, [])
      const stamped = await db.shipment.findUniqueOrThrow({ where: { id: shipmentId }, select: { shipmentJournalBatchRef: true, lateCostPostedTransitAmount: true, cogsRelievedFromInventoryAmount: true } })
      assert.equal(Number(stamped.lateCostPostedTransitAmount), 6)
      assert.equal(Number(stamped.cogsRelievedFromInventoryAmount), 30)
      const original = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: stamped.shipmentJournalBatchRef! }, select: { payload: true } })
      const linesOf = (payload: unknown) => ((payload as { lines: Line[] }).lines).map((l) => [l.accountCode, l.debit ?? null, l.credit ?? null])
      await db.accountingSyncLog.deleteMany({ where: { referenceId: stamped.shipmentJournalBatchRef! } })
      // Today's mapping of Stock in Transit is gone: the rebuild must refuse by name, not post to a blank account.
      const transitSetting = await db.setting.findUniqueOrThrow({ where: { key: 'xero_transit_account' } })
      await db.setting.update({ where: { key: 'xero_transit_account' }, data: { value: '' } })
      try {
        const refused = await runDailyBatchSync()
        assert.ok(refused.errors.some((line) => line.includes('Stock in Transit account is not mapped now')), `refused by name: ${JSON.stringify(refused.errors)}`)
      } finally {
        await db.setting.update({ where: { key: 'xero_transit_account' }, data: { value: transitSetting.value } })
      }
      assert.deepEqual((await runDailyBatchSync()).errors, [])
      const rebuilt = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: stamped.shipmentJournalBatchRef! }, select: { payload: true } })
      assert.deepEqual(linesOf(rebuilt.payload).sort(), linesOf(original.payload).sort(), 'the rebuilt journal is the one that was posted')
    } finally {
      await removeSale(sale.orderId, shipmentId)
    }
  })

  await t.test('two shipments of one order whose pins differ in cost: the give-back is bounded by the late cost', async () => {
    // The row is pinned [5 @ 10, 5 @ 20] by A2 (150). S1 ships 5 units of the 20 layer (cogs 100, no late cost) and S2 ships
    // 5 from the world layer @ 10, on which freight of +2 a unit then lands (cogs 60, share 10). A FIFO slice by quantity hands
    // S2 the 20 pins (basis 100, so a raw give-back of 50 for a late cost of 10). The pin/dispatch spread is not this cost's to
    // correct: Inventory is given back exactly 10, S2 relieves 60, and the spread stays in Allocated Inventory as it always did.
    const { db } = await import('@/lib/db')
    const { Prisma } = await import('@/app/generated/prisma/client')
    const D = (v: number | string) => new Prisma.Decimal(String(v))
    const sale = await seedSale(`lct${uid().slice(0, 6)}`, { paid: true, soldQty: 10, freightAmount: 20 })
    const earlier = [
      { qty: 5, unit: 10, ago: 120_000 },
      { qty: 5, unit: 20, ago: 110_000 },
    ]
    const layers: string[] = []
    const shipmentIds: string[] = []
    try {
      for (const e of earlier) {
        layers.push((await db.costLayer.create({
          data: { productId: sale.world.productId, warehouseId: sale.world.w1, receivedQty: D(e.qty), remainingQty: D(e.qty), unitCostBase: D(e.unit), receivedAt: new Date(Date.now() - e.ago) },
          select: { id: true },
        })).id)
      }
      assert.deepEqual((await runDailyBatchSync()).errors, [], 'A2 ran clean')
      const order = await db.salesOrder.findUniqueOrThrow({ where: { id: sale.orderId }, select: { allocationBatchAmount: true } })
      assert.equal(Number(order.allocationBatchAmount), 150, 'PRECONDITION: A2 pinned 5 @ 10 and 5 @ 20')
      // Dispatch: the 10 layer was drained by other orders; S1 takes 5 from the 20 layer, S2 5 from the world layer.
      await db.costLayer.updateMany({ where: { id: { in: layers } }, data: { remainingQty: D(0) } })
      await db.costLayer.update({ where: { id: sale.world.layerId }, data: { remainingQty: D(5) } })
      for (const [layerId, unit] of [[layers[1]!, 20], [sale.world.layerId, 10]] as Array<[string, number]>) {
        shipmentIds.push((await db.shipment.create({
          data: {
            orderId: sale.orderId, warehouseId: sale.world.w1, status: 'SHIPPED', shippedAt: new Date(), cogsBatchAmount: D(5 * unit),
            lines: { create: [{ lineId: sale.lineId, productId: sale.world.productId, qty: D(5), costLayerSnapshot: [{ costLayerId: layerId, qty: '5', unitCostBase: String(unit) }] }] },
          },
          select: { id: true },
        })).id)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      const { result } = await recalculate(sale.world)
      await postJournals(result)
      // Held out of the closing of a finished order (an old order-level reversal does that), which would otherwise take the whole
      // open balance here: this case is about how far the late cost alone gives back.
      await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'UNEARNED_REV_REVERSAL', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: sale.orderId, payload: { lines: [] } } })
      assert.deepEqual((await runDailyBatchSync()).errors, [], 'Group B ran clean')
      const [s1, s2] = await Promise.all(shipmentIds.map((id) => db.shipment.findUniqueOrThrow({ where: { id } })))
      assert.equal(Number(s1!.allocatedReliefAmount), 100, 'S1 carries no late cost and relieves its cost')
      assert.equal(Number(s2!.cogsBatchAmount), 60)
      assert.equal(Number(s2!.allocatedReliefAmount), 60, 'S2 relieves its old-cost 50 plus the bounded give-back 10')
      assert.equal(Number(s2!.lateCostPostedInventoryRestoreAmount), 10)
      assert.equal(Number(s2!.lateCostPostedTransitAmount), 10)
      const { net } = await ledger({ goodsId: sale.world.goodsId, shipmentId: shipmentIds[0]!, orderId: sale.orderId })
      console.log(`two shipments: net=${JSON.stringify(Object.fromEntries(net))}`)
      assert.equal(net.get(COGS) ?? 0, 160)
      assert.equal(20 + (net.get(TRANSIT_ACCOUNT) ?? 0), 0, 'Transit is cleared: 10 to the sold units, 10 to the 5 units left')
      assert.equal(net.get(ALLOCATED) ?? 0, -10, 'only the pin/dispatch spread (150 debited, 160 relieved) is left in Allocated Inventory, as before')
      assert.equal(net.get(INVENTORY_ACCOUNT) ?? 0, -130, 'Inventory: -150 reclassified to Allocated, +10 reclass of the 5 left units, +10 give-back')
    } finally {
      await db.accountingSyncLog.deleteMany({ where: { type: 'UNEARNED_REV_REVERSAL', referenceType: 'SalesOrder', referenceId: sale.orderId } })
      for (const id of shipmentIds.slice(1)) {
        await db.cogsSubledgerMovement.deleteMany({ where: { sourceRef: id } })
        await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: id } })
        await db.shipmentLine.deleteMany({ where: { shipmentId: id } })
        await db.shipment.deleteMany({ where: { id } })
      }
      await removeSale(sale.orderId, shipmentIds[0])
      await db.costLayer.deleteMany({ where: { id: { in: layers } } }).catch(() => {})
    }
  })
})
