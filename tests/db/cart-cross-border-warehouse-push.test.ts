import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { crossBorderShop, EORI, SHOP_IOSS_NUMBER } from '../helpers/cart-cross-border-world'

/**
 * WHAT THE WAREHOUSE IS TOLD OF A WEBSHOP ORDER ACROSS A BORDER, against a real database: a cart IOSS order and a cart business order are placed, then
 * the order push sweep reads and pushes them itself. The warehouse is a stand-in that answers inside the test: no request leaves it.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-cross-border-warehouse-push.test.ts would have been skipped')
}
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

const created: string[] = []
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/connectors/mintsoft/api/client', {
  namedExports: {
    mintsoftRequest: async (path: string, init?: { method?: string; body?: string }) => {
      const pathname = path.split('?')[0]!
      if (pathname === '/api/Order' && init?.method === 'PUT') {
        created.push(init.body ?? '')
        const { OrderNumber } = JSON.parse(init.body!) as { OrderNumber: string }
        return { data: [{ Success: true, OrderId: 900 + created.length, OrderNumber }], status: 200 }
      }
      // The read-back after a create: the order as held, with no lines to record.
      const held = /^\/api\/Order\/(\d+)$/.exec(pathname)
      if (held) return { data: { ID: Number(held[1]), ClientId: 5, OrderStatusId: 1 }, status: 200 }
      return { data: [], status: 200 }
    },
  },
})

/** Settings the push reads, restored afterwards. */
const SETTINGS: [string, string][] = [['mintsoft_client_id', '5'], ['mintsoft_send_ioss_number', 'true']]

test('a cart IOSS order pushes the IOSS number and a cart B2B order does not', { skip }, async (t) => {
  const s = await crossBorderShop()
  const { db } = s
  const before = await db.setting.findMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
  let connectionId: string | null = null
  t.after(async () => {
    const orders = await s.world.orderIds()
    await db.wmsOrderPushLink.deleteMany({ where: { orderId: { in: orders } } })
    if (connectionId) {
      await db.externalWmsBinding.deleteMany({ where: { connectionId } })
      await db.wmsConnection.delete({ where: { id: connectionId } })
    }
    await db.setting.deleteMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
    if (before.length > 0) await db.setting.createMany({ data: before.map(({ key, value }) => ({ key, value })) })
    await s.cleanUp()
  })

  const ioss = await s.sold({ currency: 'EUR', country: 'DE', items: [{ price: '40.00' }] })
  const business = await s.sold({ currency: 'EUR', country: 'FR', business: true, items: [{ price: '40.00' }] })
  assert.deepEqual([ioss.order.euVatRegime, business.order.euVatRegime, business.order.customerEori], ['IOSS', null, EORI])

  for (const [key, value] of SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  const warehouseId = ioss.order.shipFromWarehouseId!
  assert.equal(business.order.shipFromWarehouseId, warehouseId)
  connectionId = (await db.wmsConnection.create({ data: { connector: 'mintsoft', label: ioss.order.orderNumber!, active: true }, select: { id: true } })).id
  await db.externalWmsBinding.create({ data: { connectionId, warehouseId, connector: 'mintsoft', externalWarehouseId: '3', active: true } })

  const { buildPushInput, createPrismaWmsOrderPushPort, runWmsOrderPushSweepCore } = await import('@/lib/domain/wms/order-push-sweep')
  const { getWmsConnector } = await import('@/lib/connectors/wms/registry')
  const port = createPrismaWmsOrderPushPort()

  // The sweep's own selection and reading: a webshop order is picked up although no shopping link says where it came from.
  const candidates = await port.createCandidates('mintsoft', [warehouseId], 10)
  assert.deepEqual(candidates.map((c) => c.id).sort(), [ioss.order.id, business.order.id].sort())
  const stamped = (id: string) => buildPushInput(candidates.find((c) => c.id === id)!, '3').iossStamped
  assert.deepEqual([stamped(ioss.order.id), stamped(business.order.id)], [true, undefined])

  const result = await runWmsOrderPushSweepCore(getWmsConnector('mintsoft'), 'mintsoft', port)
  assert.equal(result.created, 2, JSON.stringify(result))
  const sent = (number: string) => {
    const body = created.map((raw) => JSON.parse(raw) as Record<string, unknown>).find((b) => b.OrderNumber === number)
    assert.ok(body, `${number} was pushed`)
    return body
  }
  assert.equal(sent(ioss.order.orderNumber!).IOSSNumber, SHOP_IOSS_NUMBER)
  assert.equal('IOSSNumber' in sent(business.order.orderNumber!), false)
  // The business buyer's EORI is on the order in IMS and is not part of what the warehouse is sent.
  assert.ok(created.every((raw) => !raw.includes(EORI)))
})
