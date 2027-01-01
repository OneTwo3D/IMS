import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * THE GIFT-CARD FLAG OF A SALES ORDER LINE, against a real Postgres: the backfill from the shop (stubbed here), and that a clone and a draft edit carry it.
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/sales-order-line-gift-card.test.ts would have been skipped.')
}

const session = { user: { id: null, role: 'ADMIN' } }
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => session,
    requireFreshPermission: async () => session,
    freshAuthFailureResult: () => null,
    requireInternalUser: async () => session,
    requireAuth: async () => session,
    requireRole: async () => session,
    requireApiAuth: async () => session,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })

test('the backfill records the shop flag, and a clone and a draft edit keep it', { skip }, async () => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('../../lib/db')
  const { backfillGiftCardLines } = await import('../../lib/connectors/woocommerce/sync/gift-card-line-backfill')
  const { createSalesOrder, updateSalesOrder } = await import('../../app/actions/sales')
  const run = randomUUID().slice(0, 8)
  const card = await db.product.create({ data: { sku: `GC-${run}`, name: `Card ${run}`, type: 'NON_INVENTORY' } })
  const goods = await db.product.create({ data: { sku: `GD-${run}`, name: `Goods ${run}` } })
  const externalOrderId = `gc-${run}`
  const line = (productId: string, sku: string, externalLineItemId: number) => ({ productId, sku, externalLineItemId, description: sku, qty: 1, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10 })
  const order = await db.salesOrder.create({
    data: {
      status: 'COMPLETED', customerName: `Cards ${run}`, currency: 'GBP', subtotalForeign: 30, totalForeign: 30, subtotalBase: 30, totalBase: 30,
      shoppingLinks: { create: { connector: 'woocommerce', externalOrderId } },
      lines: { create: [line(card.id, card.sku, 1), line(goods.id, goods.sku, 2), line(goods.id, goods.sku, 3)] },
    },
  })
  const ids = [order.id]
  const flags = async (orderId: string) => (await db.salesOrderLine.findMany({ where: { orderId }, select: { productId: true, giftCard: true } }))
    .map((l) => `${l.productId === card.id ? 'card' : 'goods'}:${String(l.giftCard)}`).sort()
  try {
    const meta = (value: string) => [{ key: '_o3d_is_voucher', value }]
    const shop = async (path: string) => {
      assert.equal(path, `/orders/${externalOrderId}`)
      return { data: { id: externalOrderId, line_items: [{ id: 1, meta_data: meta('yes') }, { id: 2, meta_data: meta('no') }, { id: 3, meta_data: [] }] } }
    }
    const dry = await backfillGiftCardLines({ apply: false, fetch: shop, orderIds: ids })
    assert.equal(dry.written, 0)
    assert.equal(dry.rows.length, 3)
    assert.deepEqual(await flags(order.id), ['card:null', 'goods:null', 'goods:null'])
    assert.equal((await backfillGiftCardLines({ apply: true, fetch: shop, orderIds: ids })).written, 2)
    assert.deepEqual(await flags(order.id), ['card:true', 'goods:false', 'goods:null'])
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: card.id }, select: { giftCard: true } })).giftCard, true, 'the product is learned from the line')

    // What the Clone form sends: the source order, and each line naming the one it continues.
    const sourceLines = await db.salesOrderLine.findMany({ where: { orderId: order.id }, orderBy: { id: 'asc' } })
    const copied = await createSalesOrder({
      customerName: `Cards ${run}`, currency: 'GBP', shippingForeign: 0, isDraft: true, clonedFromOrderId: order.id,
      lines: sourceLines.map((l) => ({ orderLineId: l.id, productId: l.productId!, sku: l.sku!, description: l.description, qty: 1, unitPriceForeign: 10, discountAmount: 0 })),
    } as never)
    assert.equal(copied.success, true, copied.error)
    const clone = { newId: copied.order!.id }
    ids.push(clone.newId)
    assert.deepEqual(await flags(clone.newId!), ['card:true', 'goods:false', 'goods:null'])

    // The draft edit rewrites the rows.
    const saved = await db.salesOrderLine.findMany({ where: { orderId: clone.newId! }, orderBy: { id: 'asc' } })
    const version = (await db.salesOrder.findUniqueOrThrow({ where: { id: clone.newId! }, select: { updatedAt: true } })).updatedAt.toISOString()
    const edit = await updateSalesOrder(clone.newId!, {
      customerName: `Cards ${run}`, currency: 'GBP', fxRateToBase: 1, shippingForeign: 0,
      lines: saved.map((l) => ({ orderLineId: l.id, productId: l.productId!, sku: l.sku!, description: l.description, qty: 1, unitPriceForeign: 10, discountAmount: 0 })),
    } as never, version)
    assert.equal(edit.success, true, JSON.stringify(edit))
    assert.deepEqual(await flags(clone.newId!), ['card:true', 'goods:false', 'goods:null'])
  } finally {
    await db.salesOrder.updateMany({ where: { id: { in: ids } }, data: { status: 'CANCELLED' } })
    await db.$disconnect()
  }
})
