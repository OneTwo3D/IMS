import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * "BOOK ONLY, NO GOODS-IN NOTICE" ON A TRANSFER, AGAINST A REAL POSTGRES.
 *
 * A returns warehouse (RXT) -> the bound warehouse (MIL) transfer with the flag set books exactly the stock and cost movement an ordinary transfer
 * does (the flag is read by nothing in dispatch or receipt); it only stops the ASN producers. Asserted here:
 *  - the flag and who set it are stored, and the activity log carries the entry;
 *  - a non-qualifying pair is refused and nothing is written (no transfer row);
 *  - dispatch + receive of a flagged transfer leave the same stock levels, movements (type, qty, value) and cost layers as an unflagged twin;
 *  - the connector-neutral ASN facade refuses to create an ASN for the flagged transfer and the unflagged twin is not refused (the state read and the dispatch re-check are unit-tested in tests/transfer-skip-wms-goods-in-asn.test.ts and tests/transfer-skip-wms-goods-in-dispatch.test.ts).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

const activity: Array<{ action: string; entityId?: string; description: string }> = []
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'skip-op-1', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'skip-op-1', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'skip-op-1' } }),
    freshAuthFailureResult: () => null,
  },
})
mock.module('@/lib/activity-log', {
  namedExports: {
    logActivity: async (entry: { action: string; entityId?: string; description: string }) => { activity.push(entry) },
    logActivityPersisted: async () => true,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined } })

async function world() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db/index.ts')
  const actions = await import('../../app/actions/transfers.ts')
  const wmsAsn = await import('../../app/actions/wms-asn.ts')
  return { db, actions, wmsAsn }
}

test('flagged RXT -> MIL transfer: stored, logged, refused elsewhere, books like an ordinary transfer, no ASN', { skip }, async () => {
  const { db, actions, wmsAsn } = await world()
  const tag = randomUUID().slice(0, 8).toUpperCase()
  const wh = (suffix: string) => db.warehouse.create({ data: { code: `SK-${suffix}-${tag}`, name: `${suffix} ${tag}`, type: 'STANDARD', availableForSale: false } })
  const [mil, rxt, other] = await Promise.all([wh('MIL'), wh('RXT'), wh('OTH')])
  const product = await db.product.create({ data: { sku: `SKP-${tag}`, name: `skip ${tag}`, type: 'SIMPLE' }, select: { id: true } })
  const conn = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `sk-${tag}` } })
  const binding = await db.externalWmsBinding.create({ data: { connectionId: conn.id, warehouseId: mil.id, connector: 'mintsoft', externalWarehouseId: `x-${tag}`, returnsWarehouseId: rxt.id } })
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: rxt.id, quantity: 20 } })
  await db.costLayer.create({ data: { productId: product.id, warehouseId: rxt.id, receivedQty: 20, remainingQty: 20, unitCostBase: 5, receivedAt: new Date(Date.now() - 86_400_000) } })
  const line = { productId: product.id, sku: 'x', productName: 'x', qty: 3 }
  const transferIds: string[] = []
  try {
    // Refused: the reverse direction and an unrelated pair. Nothing is created.
    const before = await db.stockTransfer.count({ where: { fromWarehouseId: { in: [mil.id, rxt.id, other.id] } } })
    const reverse = await actions.createTransfer(mil.id, rxt.id, [line], undefined, undefined, { skipWmsGoodsIn: true })
    const unrelated = await actions.createTransfer(other.id, mil.id, [line], undefined, undefined, { skipWmsGoodsIn: true })
    assert.equal(reverse.success, undefined)
    assert.match(reverse.message ?? '', /Book only, no goods-in notice/)
    assert.match(unrelated.message ?? '', /Book only, no goods-in notice/)
    assert.equal(await db.stockTransfer.count({ where: { fromWarehouseId: { in: [mil.id, rxt.id, other.id] } } }), before)

    // Flagged transfer and its unflagged twin.
    activity.length = 0
    const flagged = await actions.createTransfer(rxt.id, mil.id, [line], undefined, undefined, { skipWmsGoodsIn: true })
    const plain = await actions.createTransfer(rxt.id, mil.id, [line])
    assert.equal(flagged.success, true, flagged.message)
    assert.equal(plain.success, true, plain.message)
    transferIds.push(flagged.transfer!.id, plain.transfer!.id)
    assert.equal(flagged.transfer!.skipWmsGoodsIn, true)
    assert.equal(plain.transfer!.skipWmsGoodsIn, false)
    const row = await db.stockTransfer.findUniqueOrThrow({ where: { id: flagged.transfer!.id }, select: { skipWmsGoodsIn: true, skipWmsGoodsInById: true } })
    assert.deepEqual(row, { skipWmsGoodsIn: true, skipWmsGoodsInById: 'skip-op-1' })
    assert.equal((await db.stockTransfer.findUniqueOrThrow({ where: { id: plain.transfer!.id }, select: { skipWmsGoodsInById: true } })).skipWmsGoodsInById, null)
    assert.equal(activity.filter((a) => a.action === 'skip_wms_goods_in' && a.entityId === flagged.transfer!.id).length, 1, 'one activity entry for the flagged transfer')
    assert.equal(activity.filter((a) => a.action === 'skip_wms_goods_in' && a.entityId === plain.transfer!.id).length, 0, 'none for the plain one')

    // Dispatch + receive both.
    for (const t of [flagged, plain]) {
      const d = await actions.dispatchTransfer(t.transfer!.id)
      assert.equal(d.success, true, d.message)
    }
    for (const t of [flagged, plain]) {
      const r = await actions.receiveTransfer(t.transfer!.id)
      assert.equal(r.success, true, r.message)
    }
    const shape = async (transferId: string) => {
      const movements = await db.stockMovement.findMany({ where: { referenceType: 'StockTransfer', referenceId: transferId }, orderBy: { type: 'asc' } })
      return {
        movements: movements.map((m) => ({ type: m.type, qty: m.qty.toString(), from: m.fromWarehouseId === rxt.id, to: m.toWarehouseId === mil.id, totalValue: m.totalValueBase?.toString() ?? null, unit: m.unitCostBase?.toString() ?? null })),
      }
    }
    const a = await shape(flagged.transfer!.id)
    const b = await shape(plain.transfer!.id)
    assert.deepEqual(a.movements, b.movements, 'the same movements, with the same values, as an ordinary transfer')
    assert.equal(a.movements.length, 2)
    const milLevel = await db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: product.id, warehouseId: mil.id } } })
    const rxtLevel = await db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: product.id, warehouseId: rxt.id } } })
    assert.equal(milLevel.quantity.toString(), '6')
    assert.equal(rxtLevel.quantity.toString(), '14')
    const milLayers = await db.costLayer.findMany({ where: { warehouseId: mil.id, productId: product.id }, select: { receivedQty: true, remainingQty: true, unitCostBase: true } })
    assert.equal(milLayers.reduce((s, l) => s + Number(l.remainingQty), 0), 6)
    assert.ok(milLayers.every((l) => Number(l.unitCostBase) === 5), 'cost moved with the stock at its FIFO cost')

    // No ASN for the flagged one; the twin is not refused by the flag.
    const asnFlagged = await wmsAsn.createWmsTransferAsn(flagged.transfer!.id, {})
    assert.equal(asnFlagged.success, false)
    assert.match(asnFlagged.error ?? '', /booked without a goods-in notice/)
    const asnPlain = await wmsAsn.createWmsTransferAsn(plain.transfer!.id, {})
    assert.doesNotMatch(asnPlain.error ?? '', /booked without a goods-in notice/)
    assert.equal(await db.wmsAsnMap.count({ where: { sourceType: 'STOCK_TRANSFER', sourceId: { in: transferIds } } }), 0)
  } finally {
    await db.wmsSyncJob.deleteMany({ where: { summary: { path: ['transferId'], string_contains: tag } } }).catch(() => undefined)
    await db.stockMovement.deleteMany({ where: { productId: product.id } })
    await db.costLayer.deleteMany({ where: { productId: product.id } })
    await db.stockLevel.deleteMany({ where: { productId: product.id } })
    await db.stockTransferLine.deleteMany({ where: { productId: product.id } })
    await db.stockTransfer.deleteMany({ where: { id: { in: transferIds } } })
    await db.externalWmsBinding.delete({ where: { id: binding.id } })
    await db.wmsConnection.delete({ where: { id: conn.id } })
    await db.product.delete({ where: { id: product.id } }).catch(() => undefined)
    await db.warehouse.deleteMany({ where: { id: { in: [mil.id, rxt.id, other.id] } } }).catch(() => undefined)
  }
})
