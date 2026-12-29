import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE ESTIMATED COST OF UNSHIPPED UNITS against a real Postgres: what has shipped, what was refunded before shipping, kit expansion and the
 * two ways a current unit cost is found. Read-only: the lines keep their null cost. Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/unshipped-cost-loader.test.ts would have been skipped.')
}

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  return { db }
}

test('[db] unshipped units are estimated from the open layers, the latest layer and the kit components', { skip }, async (t) => {
  const { db } = await load()
  const { loadUnshippedCostEstimates } = await import('@/lib/analytics/unshipped-cost-server')
  const sfx = randomUUID().slice(0, 8)
  const warehouse = await db.warehouse.create({ data: { code: `UC-${sfx}`, name: `UC ${sfx}` } })
  const product = async (name: string, type: 'SIMPLE' | 'KIT' | 'NON_INVENTORY' = 'SIMPLE') =>
    db.product.create({ data: { sku: `UC-${name}-${sfx}`, name, type } })
  const stocked = await product('stocked')
  const emptied = await product('emptied')
  const uncosted = await product('uncosted')
  const part = await product('part')
  const kit = await product('kit', 'KIT')
  const service = await product('service', 'NON_INVENTORY')
  const productIds = [stocked, emptied, uncosted, part, kit, service].map((p) => p.id)
  await db.productComponent.create({ data: { productId: kit.id, componentId: part.id, qty: 3 } })
  const layer = (productId: string, remainingQty: number, unitCostBase: number, receivedAt: string) =>
    db.costLayer.create({ data: { productId, warehouseId: warehouse.id, receivedQty: 40, remainingQty, unitCostBase, receivedAt: new Date(receivedAt) } })
  await layer(stocked.id, 10, 2, '2026-01-01')
  await layer(stocked.id, 30, 4, '2026-02-01')
  await layer(emptied.id, 0, 7, '2026-01-01')
  await layer(emptied.id, 0, 9, '2026-02-01')
  await layer(part.id, 5, 1.5, '2026-01-01')

  const orderIds: string[] = []
  async function order(name: string, lines: Array<{ productId: string; qty: number }>) {
    const created = await db.salesOrder.create({
      data: {
        orderNumber: `UC-${name}-${sfx}`, subtotalForeign: 100, totalForeign: 100, subtotalBase: 100, totalBase: 100,
        lines: { create: lines.map((line) => ({ ...line, description: name, unitPriceForeign: 1, unitPriceBase: 1, totalForeign: 1, totalBase: 1 })) },
      },
      include: { lines: true },
    })
    orderIds.push(created.id)
    return created
  }
  t.after(async () => {
    await db.shipmentLine.deleteMany({ where: { shipment: { orderId: { in: orderIds } } } })
    await db.shipment.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: { in: orderIds } } } })
    await db.salesOrderRefund.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
    await db.costLayer.deleteMany({ where: { productId: { in: productIds } } })
    await db.productComponent.deleteMany({ where: { productId: kit.id } })
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
  })

  const open = await order('open', [{ productId: stocked.id, qty: 2 }, { productId: emptied.id, qty: 1 }, { productId: kit.id, qty: 2 }, { productId: service.id, qty: 1 }])
  const partly = await order('partly', [{ productId: stocked.id, qty: 4 }])
  const shipment = await db.shipment.create({ data: { orderId: partly.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: new Date() } })
  await db.shipmentLine.create({ data: { shipmentId: shipment.id, lineId: partly.lines[0]!.id, productId: stocked.id, qty: 1 } })
  const refund = await db.salesOrderRefund.create({ data: { orderId: partly.id, totalForeign: 1, totalBase: 1 } })
  await db.salesOrderRefundLine.create({
    data: { refundId: refund.id, salesOrderLineId: partly.lines[0]!.id, productId: stocked.id, description: 'x', qty: 1, unitPriceBase: 1, totalBase: 1 },
  })
  const unknown = await order('unknown', [{ productId: stocked.id, qty: 1 }, { productId: uncosted.id, qty: 1 }])
  const services = await order('services', [{ productId: service.id, qty: 1 }])

  const estimates = await loadUnshippedCostEstimates([open, partly, unknown, services])
  const costs = (id: string, lines: Array<{ id: string; productId: string | null }>) => {
    const estimate = estimates.get(id)
    assert.equal(estimate?.kind, 'estimated')
    return lines.map((line) => (estimate?.kind === 'estimated' ? estimate.lines.get(line.id)?.cost : undefined))
  }
  const openLines = [stocked.id, emptied.id, kit.id].map((productId) => open.lines.find((line) => line.productId === productId)!)
  // 2 x 3.5 weighted average; 1 x 9 latest layer; 2 kits x 3 parts x 1.5.
  assert.deepEqual(costs(open.id, openLines), [7, 9, 9])
  // 4 ordered - 1 shipped - 1 refunded = 2 units to send.
  assert.deepEqual(costs(partly.id, partly.lines), [7])
  assert.equal(estimates.get(unknown.id)?.kind, 'unknown')
  assert.equal(estimates.has(services.id), false)
  assert.equal(await db.salesOrderLine.count({ where: { orderId: { in: orderIds }, cogsBase: { not: null } } }), 0)
})
