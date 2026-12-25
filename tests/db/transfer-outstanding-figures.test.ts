import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * A transfer line a WMS stock-sync alignment has partly landed keeps `qtyReceived` at zero. The transfer list must still be told what is
 * outstanding, and a partial receipt asking for more than that must say it took less.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'outstanding-op', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'outstanding-op', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'outstanding-op' } }),
    freshAuthFailureResult: () => null,
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => undefined, logActivityPersisted: async () => true } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined } })
mock.module('@/lib/fulfillment/backorder-allocator', { namedExports: { allocateBackordersForProducts: async () => ({}) } })

test('an alignment-landed line reports what is outstanding and an over-entered partial receipt says so', { skip }, async () => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db/index.ts')
  const actions = await import('../../app/actions/transfers.ts')

  const tag = randomUUID().slice(0, 8).toUpperCase()
  const wh = (suffix: string) => db.warehouse.create({ data: { code: `OF-${suffix}-${tag}`, name: `${suffix} ${tag}`, type: 'STANDARD', availableForSale: false } })
  const [from, to] = await Promise.all([wh('A'), wh('B')])
  const product = await db.product.create({ data: { sku: `OFP-${tag}`, name: `outstanding ${tag}`, type: 'SIMPLE' }, select: { id: true } })
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: from.id, quantity: 10 } })
  await db.costLayer.create({ data: { productId: product.id, warehouseId: from.id, receivedQty: 10, remainingQty: 10, unitCostBase: 5 } })
  let transferId: string | null = null
  let asnId: string | null = null
  try {
    const created = await actions.createTransfer(from.id, to.id, [{ productId: product.id, sku: 'x', productName: 'x', qty: 10 }])
    assert.equal(created.success, true, created.message)
    transferId = created.transfer!.id
    const dispatched = await actions.dispatchTransfer(transferId)
    assert.equal(dispatched.success, true, dispatched.message)
    const lineId = created.transfer!.lines[0]!.id

    const externalAsnId = `of-${tag}`
    const asn = await db.wmsAsnMap.create({
      data: {
        connector: 'mintsoft', // wms-connector-boundary-ok: a test fixture row, not a core flow branch
        externalAsnId,
        sourceType: 'STOCK_TRANSFER',
        sourceId: transferId,
        warehouseId: to.id,
        status: 'OPEN',
        lines: { create: [{ externalAsnLineId: `${externalAsnId}-1`, sourceType: 'STOCK_TRANSFER_LINE', sourceLineId: lineId, productId: product.id, sku: 'x', expectedQty: '10', qtyAccountedViaSnapshot: '6' }] },
      },
      select: { id: true },
    })
    asnId = asn.id

    const listed = (await actions.getTransfers()).find((t) => t.id === transferId)!
    assert.equal(listed.lines[0]!.qtyReceived, 0)
    assert.equal(listed.lines[0]!.landedQty, 6)
    assert.equal(listed.lines[0]!.outstandingQty, 4)

    const received = await actions.receiveTransferPartial(transferId, [{ lineId, qty: 10 }], `of-${tag}`)
    assert.equal(received.success, true, received.message)
    assert.match(received.message ?? '', /10 entered, 4 still outstanding/)
    const line = await db.stockTransferLine.findUniqueOrThrow({ where: { id: lineId }, select: { qtyReceived: true } })
    assert.equal(Number(line.qtyReceived), 4)

    // Nothing is left to receive.
    const after = (await actions.getTransfers()).find((t) => t.id === transferId)!
    assert.equal(after.lines[0]!.outstandingQty, 0)
  } finally {
    if (asnId) await db.wmsAsnMap.delete({ where: { id: asnId } })
    await db.stockMovement.deleteMany({ where: { productId: product.id } })
    await db.costLayer.deleteMany({ where: { productId: product.id } })
    await db.stockLevel.deleteMany({ where: { productId: product.id } })
    await db.stockTransferLine.deleteMany({ where: { productId: product.id } })
    if (transferId) await db.stockTransfer.deleteMany({ where: { id: transferId } })
    await db.product.delete({ where: { id: product.id } }).catch(() => undefined)
    await db.warehouse.deleteMany({ where: { id: { in: [from.id, to.id] } } }).catch(() => undefined)
  }
})
