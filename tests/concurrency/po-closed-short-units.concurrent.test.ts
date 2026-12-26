import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { enableStockReceiptPosting, loadEnv, uid } from './po-landed-fixtures'

/**
 * A PURCHASE ORDER LINE WITH UNITS CLOSED AS MISSING, ON REAL POSTGRES. Nothing in the application writes the two
 * columns yet, so each case writes them directly. The properties: the database holds the pair in range, and the
 * preview, the receipt, both landed-cost recalculations and the floored-credit figure all give the freight of the
 * closed units to the units that do arrive.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireRole: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

/** A goods order of the given lines, all sent, with its freight either on the order itself or on a linked freight order. */
async function seed(lines: Array<{ qty: number; unit: number }>, freight: { amount: number; method: 'BY_VALUE' | 'BY_QUANTITY'; on: 'linked' | 'order' }) {
  const { db } = await import('@/lib/db')
  const { createPurchaseOrder } = await import('@/app/actions/purchase-orders')
  const tag = `${uid()}-closed`
  const warehouse = await db.warehouse.create({ data: { code: `${uid()}-W`, name: `${tag} wh`, type: 'STANDARD' }, select: { id: true } })
  const supplier = await db.supplier.create({ data: { name: `${tag} supplier`, currency: 'GBP' }, select: { id: true } })
  const products: Array<{ id: string; sku: string }> = []
  for (let i = 0; i < lines.length; i += 1) {
    const sku = `${tag}-${i}`
    const product = await db.product.create({ data: { sku, name: sku, type: 'SIMPLE', countryOfOrigin: 'CN' }, select: { id: true } })
    await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: '0', reservedQty: '0' } })
    products.push({ id: product.id, sku })
  }
  const created = await createPurchaseOrder({
    reference: tag, supplierId: supplier.id, currency: 'GBP', destinationWarehouseId: warehouse.id, pricesIncludeVat: false, taxRateValue: 0,
    lines: products.map((p, i) => ({ productId: p.id, sku: p.sku, productName: p.sku, qty: lines[i]!.qty, unitCostForeign: lines[i]!.unit })),
  })
  assert.equal(created.success, true, `PRECONDITION: createPurchaseOrder must succeed: ${created.error}`)
  const po = await db.purchaseOrder.update({ where: { reference: tag }, data: { status: 'PO_SENT' }, select: { id: true, lines: { orderBy: { sortOrder: 'asc' }, select: { id: true } } } })
  const costLine = { description: 'freight', amountForeign: freight.amount.toFixed(4), amountBase: freight.amount.toFixed(4), vatable: false, distributionMethod: freight.method, sortOrder: 0 }
  let freightPoId: string | null = null
  if (freight.on === 'order') {
    await db.freightCostLine.create({ data: { ...costLine, poId: po.id } })
  } else {
    const order = await db.purchaseOrder.create({
      data: { reference: `${uid()}-F`, supplierId: supplier.id, status: 'PO_SENT', type: 'FREIGHT', currency: 'GBP', fxRateToBase: '1', subtotalForeign: freight.amount, subtotalBase: freight.amount, totalForeign: freight.amount, totalBase: freight.amount, freightCostLines: { create: [costLine] } },
      select: { id: true },
    })
    freightPoId = order.id
    await db.landedCostLink.create({ data: { primaryPoId: po.id, freightPoId: order.id, method: freight.method, allocated: false } })
  }
  return { poId: po.id, lineIds: po.lines.map((l) => l.id), warehouseId: warehouse.id, freightPoId }
}

test('the database keeps 0 <= billed closed <= closed <= ordered', SKIP, async () => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const po = await seed([{ qty: 10, unit: 10 }], { amount: 0, method: 'BY_VALUE', on: 'order' })
  const write = (qtyClosedShort: number, qtyClosedBilled: number) => db.purchaseOrderLine.update({ where: { id: po.lineIds[0]! }, data: { qtyClosedShort, qtyClosedBilled } })
  for (const [short, billed] of [[11, 0], [-1, 0], [2, 3], [2, -1]] as const) {
    await assert.rejects(write(short, billed), /purchase_order_lines_closed_short_check/, `${short}/${billed}`)
  }
  await write(10, 10)
  await write(0, 0)
})

for (const on of ['linked', 'order'] as const) {
  test(`10 ordered, 2 closed: preview, receipt and recalculation give the 8 units the whole freight (${on} freight)`, SKIP, async () => {
    loadEnv()
    const { db } = await import('@/lib/db')
    await enableStockReceiptPosting()
    const po = await seed([{ qty: 10, unit: 10 }], { amount: 16, method: 'BY_VALUE', on })
    await db.purchaseOrderLine.update({ where: { id: po.lineIds[0]! }, data: { qtyClosedShort: 2 } })
    const { getPurchaseOrder, receivePurchaseOrder } = await import('@/app/actions/purchase-orders')
    // 10 + 16 / 8. With the closed units still counted it would be 10 + 16 / 10 = 11.6.
    assert.equal((await getPurchaseOrder(po.poId))!.lines[0]!.grossUnitCostBase, 12, 'preview')
    const received = await receivePurchaseOrder(po.poId, [{ poLineId: po.lineIds[0]!, qtyReceived: 8, warehouseId: po.warehouseId }])
    assert.equal(received.success, true, `the receipt must succeed: ${received.error}`)
    const layer = () => db.costLayer.findFirstOrThrow({ where: { poLineId: po.lineIds[0]! }, select: { unitCostBase: true } })
    assert.equal(Number((await layer()).unitCostBase), 12, 'receipt')
    assert.equal((await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.poId }, select: { status: true } })).status, 'RECEIVED', 'nothing more is expected')

    const service = await import('@/lib/domain/purchasing/landed-cost-service')
    const options = { triggeredById: null, reason: 'freight_purchase_order_costs_updated' as const, scheduleAdjustmentJournals: true }
    const recalculated = await db.$transaction((tx) => on === 'linked'
      ? service.recalculateLandedCosts(tx, po.freightPoId!, undefined, options)
      : service.recalculateDirectLandedCosts(tx, po.poId, undefined, options), { timeout: 60_000, maxWait: 10_000 })
    assert.deepEqual([recalculated.inventoryTransitAdjustments, recalculated.cogsAdjustments], [[], []], 'a recalculation of unchanged costs moves nothing')
    assert.equal(Number((await layer()).unitCostBase), 12, 'recalculation')
    const line = await db.purchaseOrderLine.findUniqueOrThrow({ where: { id: po.lineIds[0]! }, select: { landedUnitCostBase: true } })
    assert.equal(Number(line.landedUnitCostBase), 12)
  })
}

test('the floored-credit figure uses the same quantity: a credit of 24 over 8 and 8 expected units leaves 4 unabsorbed', SKIP, async (t) => {
  loadEnv()
  const { db } = await import('@/lib/db')
  await enableStockReceiptPosting()
  // Every DB test file shares one database: the floored-credit journal is not under test here, so hold its switch off and put it back.
  const { LANDED_FLOOR_COGS_SWITCH_KEY: key } = await import('@/lib/domain/purchasing/landed-floor-cogs')
  const before = await db.setting.findUnique({ where: { key } })
  await db.setting.upsert({ where: { key }, create: { key, value: 'false' }, update: { value: 'false' } })
  t.after(async () => {
    if (before) await db.setting.update({ where: { key }, data: { value: before.value } })
    else await db.setting.deleteMany({ where: { key } })
  })
  const po = await seed([{ qty: 10, unit: 1 }, { qty: 8, unit: 100 }], { amount: -24, method: 'BY_QUANTITY', on: 'linked' })
  await db.purchaseOrderLine.update({ where: { id: po.lineIds[0]! }, data: { qtyClosedShort: 2 } })
  const { receivePurchaseOrder } = await import('@/app/actions/purchase-orders')
  const received = await receivePurchaseOrder(po.poId, po.lineIds.map((poLineId) => ({ poLineId, qtyReceived: 8, warehouseId: po.warehouseId })))
  assert.equal(received.success, true, `the receipt must succeed: ${received.error}`)
  const { computeLandedFloorUnabsorbedTx } = await import('@/lib/domain/purchasing/landed-floor-cogs')
  const unabsorbed = await db.$transaction((tx) => computeLandedFloorUnabsorbedTx(tx, po.poId, { connector: 'xero' }))
  // 24 / 16 = 1.50 a unit on a unit cost of 1: 0.50 x 8. With the closed units counted it is (24 / 18 - 1) x 8 = 2.6667.
  assert.equal(Number(unabsorbed), 4)
})
