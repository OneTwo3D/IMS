import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * THE "AWAITING PAYMENT" BADGE AGREES WITH THE FULFILMENT REFUSAL WHEN AN ORDER HAS SEVERAL SHOPPING LINKS, AGAINST A REAL POSTGRES.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'apb-op-1', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'apb-op-1', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'apb-op-1' } }),
    freshAuthFailureResult: () => null,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

test('an older hand-made link does not hide a later imported one: list and page say awaiting payment, as the fulfilment refusal does', { skip }, async () => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('../../lib/db/index.ts')
  const { getSalesOrder, getSalesOrders } = await import('../../app/actions/sales.ts')
  const { awaitingShopPaymentRefusal } = await import('../../lib/domain/sales/awaiting-payment.ts')
  const tag = randomUUID().slice(0, 8).toUpperCase()
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `APB-${tag}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: 1, subtotalForeign: 0, subtotalBase: 0, taxForeign: 0, taxBase: 0, totalForeign: 0, totalBase: 0,
      shoppingLinks: { create: { connector: 'woocommerce', externalOrderId: `h-${tag}`, handLinked: true, createdAt: new Date(Date.now() - 3_600_000) } },
    },
    select: { id: true },
  })
  const badges = async () => [
    (await getSalesOrder(order.id))!.awaitingPayment,
    (await getSalesOrders({ q: `APB-${tag}` })).rows[0]!.awaitingPayment,
    (await awaitingShopPaymentRefusal(db, order.id)) !== null,
  ]
  try {
    assert.deepEqual(await badges(), [false, false, false], 'control: hand-linked only is a manual order')
    await db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'shopify', externalOrderId: `i-${tag}` } })
    assert.deepEqual(await badges(), [true, true, true])
  } finally {
    await db.salesOrder.delete({ where: { id: order.id } })
  }
})
