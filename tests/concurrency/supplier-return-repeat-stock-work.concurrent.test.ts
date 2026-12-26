import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * A SUPPLIER RETURN THAT STOPPED BETWEEN ITS COMMIT AND ITS STOCK WORK, then was sent again from the purchase order page. The
 * repeat books nothing, and does the stock work the scanner's repeat does. What can be lost is the shop stock sync: the
 * over-allocation release that runs with it has nothing to do after a return, because the database refuses a return that would
 * leave more reserved than is on hand (stock_levels_reserved_qty_lte_quantity). Real Postgres. The same for "supplier will
 * credit instead".
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
let syncs: string[][] = []
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async (ids: string[]) => { syncs.push(ids) } } })

test('a repeat of a supplier return does the stock work the first attempt may not have', { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' }, async (t) => {
  const { loadEnv } = await import('./po-landed-fixtures')
  loadEnv()
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures')
  const fx = await mobileFixtures()
  const { db, run, mkDevice, mkWarehouse, mkProduct, qtyAt } = fx
  const actions = await import('../../app/actions/purchase-orders')
  const engine = await import('../../lib/domain/purchasing/purchase-return')
  const conversion = await import('../../lib/domain/purchasing/replacement-conversion')
  const { getAccountingSettings } = await import('@/lib/accounting')
  const { runAsMobilePrincipal } = await import('@/lib/mobile/principal')

  const poIds: string[] = []
  const supplier = await db.supplier.create({ data: { name: `${run} supplier`, currency: 'GBP' } })
  t.after(async () => {
    const products = (await db.product.findMany({ where: { sku: { startsWith: run } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: products } }
    const byPo = { poId: { in: poIds } }
    const movements = (await db.stockMovement.findMany({ where: byProduct, select: { id: true } })).map((m) => m.id)
    const returnIds = (await db.purchaseReturn.findMany({ where: byPo, select: { id: true } })).map((r) => r.id)
    const entityIds = [...poIds, ...products, ...movements, ...returnIds]
    await db.activityLog.deleteMany({ where: { entityId: { in: entityIds } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: entityIds } } })
    await db.grirSubledgerMovement.deleteMany({ where: byPo })
    await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: { in: entityIds } } })
    await db.costLayerSourceLine.deleteMany({ where: { costLayer: byProduct } })
    await db.cogsEntry.deleteMany({ where: { costLayer: byProduct } })
    await db.costLayer.deleteMany({ where: byProduct })
    await db.stockMovement.deleteMany({ where: byProduct })
    await db.purchaseReturnReplacementValue.deleteMany({ where: { returnLine: { returnId: { in: returnIds } } } })
    await db.purchaseReturnLine.deleteMany({ where: { returnId: { in: returnIds } } })
    await db.purchaseReturn.deleteMany({ where: byPo })
    await db.purchaseReceiptLine.deleteMany({ where: { poLine: byPo } })
    await db.purchaseReceipt.deleteMany({ where: byPo })
    await db.purchaseOrderLine.deleteMany({ where: byPo })
    await db.purchaseOrder.deleteMany({ where: { id: { in: poIds } } })
    await db.supplier.deleteMany({ where: { id: supplier.id } })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { id: { in: products } } })
    await db.warehouse.deleteMany({ where: { code: { startsWith: run } } })
    await fx.restore()
  })

  const device = await mkDevice({ requirePin: false })
  const admin = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } } as never
  const asIms = <T,>(fn: () => Promise<T>) => runAsMobilePrincipal(admin, fn)
  const warehouse = await mkWarehouse('rep')

  let serial = 0
  /** An order of 4, all received. */
  async function seed() {
    serial += 1
    const product = await mkProduct(`p${serial}`)
    const po = await db.purchaseOrder.create({
      data: {
        reference: `${run}-PO${serial}`, supplierId: supplier.id, currency: 'GBP', fxRateToBase: 1, status: 'PO_SENT',
        subtotalForeign: 8, subtotalBase: 8, totalForeign: 8, totalBase: 8, destinationWarehouseId: warehouse.id,
        lines: { create: [{ productId: product.id, qty: 4, sortOrder: 0, unitCostForeign: 2, unitCostBase: 2, landedUnitCostBase: 2, totalForeign: 8, totalBase: 8 }] },
      },
      include: { lines: true },
    })
    poIds.push(po.id)
    const lineId = po.lines[0]!.id
    const received = await asIms(() => actions.receivePurchaseOrder(po.id, [{ poLineId: lineId, qtyReceived: 4, warehouseId: warehouse.id }]))
    assert.equal(received.success, true, received.error)
    syncs = []
    return { poId: po.id, productId: product.id, lineId }
  }
  type Seeded = Awaited<ReturnType<typeof seed>>

  const pageReturn = (po: Seeded, key: string, outcome?: 'REPLACEMENT') =>
    asIms(() => actions.returnPurchaseOrder(po.poId, [{ poLineId: po.lineId, qtyReturned: 3, warehouseId: warehouse.id }], 'faulty', undefined, key, outcome))
  const state = async (po: Seeded) => ({
    onHand: await qtyAt(po.productId, warehouse.id),
    returns: await db.purchaseReturn.count({ where: { poId: po.poId } }),
    movements: await db.stockMovement.count({ where: { productId: po.productId } }),
    credits: await db.supplierCreditNote.count({ where: { poId: po.poId } }),
    entries: await db.activityLog.count({ where: { entityId: po.poId } }),
  })
  /** Books the return and stops there, as a process that died after its commit. */
  async function bookAndStop(po: Seeded, key: string) {
    const order = await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.poId }, select: { id: true, reference: true, supplierId: true, currency: true, lines: { select: { id: true, productId: true } } } })
    const accountingSettings = await getAccountingSettings()
    await db.$transaction((tx) => engine.returnPurchaseOrderInTx(tx, {
      po: order, lines: [{ poLineId: po.lineId, qtyReturned: 3, warehouseId: warehouse.id }], reason: 'faulty',
      idempotencyKey: key, userId: device.user.id, accountingSettings,
    }), engine.PURCHASE_RETURN_TX_OPTIONS)
  }

  await t.test('stopped after the commit: the repeat queues the sync once and books nothing more', async () => {
    const po = await seed()
    const key = randomUUID()
    await bookAndStop(po, key)
    const stopped = await state(po)
    assert.deepEqual([stopped.onHand, stopped.returns], [1, 1])
    assert.deepEqual(syncs, [])

    assert.deepEqual(await pageReturn(po, key), { success: true })
    assert.deepEqual(await state(po), stopped)
    assert.deepEqual(syncs, [[po.productId]])
  })

  await t.test('after a complete call: the repeat changes nothing, and only asks for the sync again', async () => {
    const po = await seed()
    const key = randomUUID()
    const first = await pageReturn(po, key)
    assert.equal(first.success, true, first.error)
    const done = await state(po)
    assert.deepEqual([done.onHand, done.returns], [1, 1])
    syncs = []

    assert.deepEqual(await pageReturn(po, key), { success: true })
    assert.deepEqual(await state(po), done)
    // The shop queue keeps one job per product and skips an unchanged figure.
    assert.deepEqual(syncs, [[po.productId]])
  })

  await t.test('supplier will credit instead, stopped after the commit: the repeat queues the sync', async () => {
    const po = await seed()
    const booked = await pageReturn(po, randomUUID(), 'REPLACEMENT')
    assert.equal(booked.success, true, booked.error)
    const returned = await db.purchaseReturn.findFirstOrThrow({ where: { poId: po.poId }, select: { id: true } })
    const requestId = randomUUID()
    const accountingSettings = await getAccountingSettings()
    await db.$transaction((tx) => conversion.convertReplacementToCreditInTx(tx, {
      poId: po.poId, returnId: returned.id, units: 3, requestId, userId: device.user.id, accountingSettings,
    }), engine.PURCHASE_RETURN_TX_OPTIONS)
    const converted = await state(po)
    syncs = []

    assert.deepEqual(await asIms(() => actions.convertReplacementToCredit(po.poId, returned.id, requestId, 3)), { success: true })
    assert.deepEqual(syncs, [[po.productId]])
    assert.deepEqual(await state(po), converted)
  })
})
