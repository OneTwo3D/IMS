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
async function seedSale(label: string, opts: { paid: boolean; soldQty: number }) {
  const { db } = await import('@/lib/db')
  const { Prisma } = await import('@/app/generated/prisma/client')
  const D = (v: number | string) => new Prisma.Decimal(String(v))
  const world = await seedWorld(label, { lineQty: 10, unitCost: 10, freightAmount: 20, transferQty: 0 })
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
      orderId: order.id, lineId, productId: world.productId, warehouseId: world.w1, qty: D(opts.soldQty),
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
  return { world, orderId: order.id, ship }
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
})
