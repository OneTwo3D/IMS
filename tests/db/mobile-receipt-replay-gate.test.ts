import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * A REPEATED SCANNER RECEIPT is always acknowledged, and finishes follow-up work only while writes are accepted.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/mobile-receipt-replay-gate.test.ts would have been skipped')
}

const synced: string[][] = []
mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async (ids: string[]) => { synced.push(ids) } } })

test('repeated scanner receipt: follow-up work only while writes are accepted', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct, qtyAt, setSwitch, signIn } = fx
  const receive = await import('../../app/api/mobile/v1/pos/[id]/receive/route.ts')

  const warehouse = await mkWarehouse('in')
  const product = await mkProduct('item')
  const supplier = await db.supplier.create({ data: { name: `${run} supplier`, currency: 'GBP' } })
  const po = await db.purchaseOrder.create({
    data: {
      reference: `${run}-PO`, supplierId: supplier.id, status: 'PO_SENT', currency: 'GBP', fxRateToBase: 1,
      subtotalForeign: 0, subtotalBase: 0, totalForeign: 0, totalBase: 0, destinationWarehouseId: warehouse.id,
      lines: { create: [{ productId: product.id, qty: 5, unitCostForeign: 2, unitCostBase: 2, totalForeign: 10, totalBase: 10, sortOrder: 0 }] },
    },
    include: { lines: true },
  })
  t.after(async () => {
    await fx.restore()
    const movements = await db.stockMovement.findMany({ where: { productId: product.id }, select: { id: true } })
    await db.activityLog.deleteMany({ where: { entityId: { in: [po.id, product.id, ...movements.map((m) => m.id)] } } })
    await db.stockMovement.deleteMany({ where: { productId: product.id } })
    await db.costLayerSourceLine.deleteMany({ where: { costLayer: { productId: product.id } } })
    await db.costLayer.deleteMany({ where: { productId: product.id } })
    await db.purchaseReceiptLine.deleteMany({ where: { receipt: { poId: po.id } } })
    await db.purchaseReceipt.deleteMany({ where: { poId: po.id } })
    await db.purchaseOrderLine.deleteMany({ where: { poId: po.id } })
    await db.purchaseOrder.delete({ where: { id: po.id } })
    await db.stockLevel.deleteMany({ where: { productId: product.id } })
    await db.product.delete({ where: { id: product.id } })
    await db.supplier.delete({ where: { id: supplier.id } })
    await db.warehouse.delete({ where: { id: warehouse.id } })
  })

  const device = await mkDevice({ requirePin: false })
  const body = { requestId: randomUUID(), lines: [{ poLineId: po.lines[0].id, qty: 2 }] }
  const send = () => call(receive.POST, device.token, { body, params: { id: po.id } })
  const acknowledged = [200, { requestId: body.requestId, warnings: [] }]

  const first = await send()
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.ok(synced.length > 0, 'the booking queues the sync')

  synced.length = 0
  await setSwitch(false)
  const off = await send()
  assert.deepEqual([off.status, off.body], acknowledged)
  assert.equal(synced.length, 0, 'nothing is done while the API is off')

  await setSwitch(true)
  const on = await send()
  assert.deepEqual([on.status, on.body], acknowledged)
  assert.ok(synced.some((ids) => ids.includes(product.id)), 'the repeat finishes the follow-ups once writes are accepted')
  assert.equal(await qtyAt(product.id, warehouse.id), 2)

  // A scanner that asks for a PIN books nothing until someone has signed in, and still acknowledges what it booked.
  const pinned = await mkDevice({ requirePin: true, suffix: 'Pin' })
  const next = { requestId: randomUUID(), lines: [{ poLineId: po.lines[0].id, qty: 1 }] }
  const sendPinned = () => call(receive.POST, pinned.token, { body: next, params: { id: po.id } })
  const refused = await sendPinned()
  assert.deepEqual([refused.status, refused.body.error.code], [403, 'pin_required'])
  assert.equal(await qtyAt(product.id, warehouse.id), 2, 'nothing is booked without the sign-in')

  await signIn(pinned.deviceId, pinned.user.id)
  const booked = await sendPinned()
  assert.equal(booked.status, 200, JSON.stringify(booked.body))
  assert.equal(await qtyAt(product.id, warehouse.id), 3)

  await db.mobileDevice.update({ where: { id: pinned.deviceId }, data: { operatorUserId: null, operatorSessionVersion: null, operatorSeenAt: null } })
  synced.length = 0
  const repeated = await sendPinned()
  assert.deepEqual([repeated.status, repeated.body], [200, { requestId: next.requestId, warnings: [] }])
  assert.equal(synced.length, 0, 'the repeat does no follow-up work without the sign-in')
  assert.equal(await qtyAt(product.id, warehouse.id), 3)
})
