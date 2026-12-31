import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'
import { purge } from '../helpers/purge-rows'

/**
 * A storefront order held PENDING_PAYMENT that the store reports straight as `completed` (a virtual-only order never passes through `processing`), on a real
 * database, delivered the way the order webhook delivers it: import first, then the status sync.
 *
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db). Needs a scratch database; no network. Rows are committed and removed in `after`.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/wc-pending-to-completed.test.ts would have been skipped. Fix the invocation (npm run test:db).')
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

const STAMP = '2026-11-10T10:00:00'
const PAID = '2026-11-10T10:05:00'

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const { Prisma } = await import('../../app/generated/prisma/client')
  const { importWcOrder } = await import('../../lib/connectors/woocommerce/sync/order-import')
  const { syncWcOrderStatus } = await import('../../lib/connectors/woocommerce/sync/order-status')
  const { openWcCompletionRefusalWhere } = await import('../../lib/domain/sales/wc-sync-row-families')
  return { db: db as Any, Prisma, importWcOrder, syncWcOrderStatus, openWcCompletionRefusalWhere }
}

type Env = Awaited<ReturnType<typeof load>>
type Kind = 'gift' | 'goods' | 'unmatched'

/** One order of the given lines (quantity 1, 10.00 each) with its own warehouse and products; goods have 5 on hand. Removed after the test. */
async function seed(env: Env, t: { after: (fn: () => Promise<void>) => void }, kinds: Kind[], fee = false) {
  const { db, Prisma } = env
  const suffix = randomUUID().slice(0, 8)
  const warehouse = await db.warehouse.create({ data: { code: `PC${suffix}`, name: `pc ${suffix}`, active: true, syncToStore: true, isDefault: true }, select: { id: true } })
  const products: Array<{ id: string; sku: string; type: string }> = []
  const lines: Any[] = []
  const wcId = 800_000_000 + Math.floor(Math.random() * 90_000_000)
  for (const [index, kind] of kinds.entries()) {
    let sku = `PC-none-${suffix}-${index}`
    if (kind !== 'unmatched') {
      const product = await db.product.create({ data: { sku: `PC-${suffix}-${index}`, name: `pc ${kind}`, type: kind === 'gift' ? 'NON_INVENTORY' : 'SIMPLE' }, select: { id: true, sku: true, type: true } })
      products.push(product)
      sku = product.sku
      if (kind === 'goods') {
        await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: new Prisma.Decimal(5), reservedQty: new Prisma.Decimal(0) } })
        await db.costLayer.create({ data: { productId: product.id, warehouseId: warehouse.id, receivedQty: new Prisma.Decimal(5), remainingQty: new Prisma.Decimal(5), unitCostBase: new Prisma.Decimal(3), receivedAt: new Date('2026-10-01T00:00:00Z') } })
      }
    }
    lines.push({ id: wcId + index + 1, name: kind, product_id: 1, variation_id: 0, quantity: 1, subtotal: '10', subtotal_tax: '0', total: '10', total_tax: '0', sku, price: 10, taxes: [], meta_data: kind === 'gift' ? [{ key: '_o3d_is_voucher', value: 'yes' }] : [] })
  }
  const total = String(10 * kinds.length + (fee ? 2 : 0))
  const order = (status: string, paid: string | null, modified = STAMP): Any => ({
    id: wcId, number: String(wcId), status, currency: 'GBP', total, total_tax: '0', discount_total: '0', shipping_total: '0', shipping_tax: '0', cart_tax: '0', prices_include_tax: false,
    date_created_gmt: STAMP, date_modified_gmt: modified, date_paid_gmt: paid, customer_id: 0,
    billing: { first_name: 'Ada', last_name: 'Test', email: `pc-${suffix}@example.invalid`, country: 'GB' }, shipping: { country: 'GB' },
    payment_method: 'x', payment_method_title: 'X', meta_data: [], tax_lines: [], shipping_lines: [], coupon_lines: [], refunds: [],
    fee_lines: fee ? [{ id: wcId + 90, name: 'Handling', total: '2', total_tax: '0', tax_status: 'none', taxes: [], meta_data: [] }] : [],
    line_items: lines,
  })
  t.after(async () => {
    const links: Array<{ orderId: string }> = await db.shoppingOrderLink.findMany({ where: { connector: 'woocommerce', externalOrderId: String(wcId) }, select: { orderId: true } })
    const orderIds = links.map((row) => row.orderId)
    await db.activityLog.deleteMany({ where: { entityId: { in: orderIds } } })
    await db.shoppingSyncLog.deleteMany({ where: { OR: [{ entityId: { in: orderIds } }, { externalId: String(wcId) }] } })
    await purge(db, 'sales_orders', 'id', orderIds)
    const customers: Array<{ id: string }> = await db.customer.findMany({ where: { email: `pc-${suffix}@example.invalid` }, select: { id: true } })
    await purge(db, 'customers', 'id', customers.map((row) => row.id))
    await purge(db, 'products', 'id', products.map((row) => row.id))
    await purge(db, 'warehouses', 'id', [warehouse.id])
  })

  const admitted = { createAdmission: 'preauthorised-by-status-query' } as never
  /** As the webhook does: import (or update), then apply the status. */
  const deliver = async (payload: Any) => {
    const imported = await env.importWcOrder(payload, admitted)
    assert.equal(imported.success, true, JSON.stringify(imported))
    return env.syncWcOrderStatus(payload)
  }
  const state = async () => {
    const link = await db.shoppingOrderLink.findFirstOrThrow({ where: { connector: 'woocommerce', externalOrderId: String(wcId) }, select: { orderId: true } })
    const so = await db.salesOrder.findUniqueOrThrow({
      where: { id: link.orderId },
      select: { id: true, status: true, paidAt: true, shippedAt: true, payments: { select: { id: true } }, shipments: { select: { status: true, lines: { select: { qty: true } } } } },
    })
    const refusals = await db.shoppingSyncLog.findMany({ where: { ...env.openWcCompletionRefusalWhere(), entityId: so.id }, select: { payload: true, errorMessage: true } })
    const goodsOnHand: number[] = []
    for (const product of products.filter((row) => row.type === 'SIMPLE')) {
      goodsOnHand.push(Number((await db.stockLevel.findFirstOrThrow({ where: { productId: product.id } })).quantity))
    }
    return { so, refusals, goodsOnHand }
  }
  /** Import the order while the store still holds it unpaid. */
  const hold = async () => {
    const imported = await env.importWcOrder(order('pending', null), admitted)
    assert.equal(imported.success, true, JSON.stringify(imported))
    assert.equal((await state()).so.status, 'PENDING_PAYMENT', 'precondition: held unpaid')
  }
  return { order, deliver, state, hold }
}

test('[db] a gift-card-only order held unpaid and reported completed is released on the paid date and completed with no shipment', { skip }, async (t) => {
  const env = await load()
  const fx = await seed(env, t, ['gift'], true)
  await fx.hold()

  const result = await fx.deliver(fx.order('completed', PAID, PAID))
  assert.equal(result.success, true, JSON.stringify(result))
  const first = await fx.state()
  assert.equal(first.so.status, 'SHIPPED')
  assert.ok(first.so.shippedAt)
  assert.equal(first.so.paidAt?.toISOString(), `${PAID}.000Z`)
  assert.equal(first.so.shipments.length, 0, 'nothing physical, so no shipment')
  assert.equal(first.so.payments.length, 1)
  assert.equal(first.refusals.length, 0)
  // The gift-card flag is on the line: true on the card, nothing on the fee. A later delivery fills a line that has none.
  const flags = async () => (await env.db.salesOrderLine.findMany({ where: { orderId: first.so.id }, select: { giftCard: true, externalFeeItemId: true }, orderBy: { id: 'asc' } }))
    .map((line: Any) => [line.externalFeeItemId === null ? 'goods' : 'fee', line.giftCard]).sort()
  assert.deepEqual(await flags(), [['fee', null], ['goods', true]])
  await env.db.salesOrderLine.updateMany({ where: { orderId: first.so.id }, data: { giftCard: null } })
  assert.equal((await fx.deliver(fx.order('completed', PAID, '2026-11-10T10:06:00'))).success, true)
  assert.deepEqual(await flags(), [['fee', null], ['goods', true]])

  // The same delivery again, and twice at once: nothing moves and nothing is recorded twice.
  const completed = fx.order('completed', PAID, PAID)
  for (const again of [await fx.deliver(completed), ...await Promise.all([fx.deliver(completed), fx.deliver(completed)])]) {
    assert.equal(again.success, true, JSON.stringify(again))
  }
  const after = await fx.state()
  assert.equal(after.so.status, 'SHIPPED')
  assert.equal(after.so.shippedAt?.getTime(), first.so.shippedAt?.getTime())
  assert.equal(after.so.payments.length, 1)
  assert.equal(after.so.shipments.length, 0)
})

test('[db] a mixed order held unpaid and reported completed ships its goods once, like a processing order', { skip }, async (t) => {
  const env = await load()
  const fx = await seed(env, t, ['gift', 'goods'])
  await fx.hold()

  const completed = fx.order('completed', PAID, PAID)
  const results = await Promise.all([fx.deliver(completed), fx.deliver(completed)])
  assert.ok(results.some((result) => result.success), JSON.stringify(results))
  const again = await fx.deliver(completed)
  assert.equal(again.success, true, JSON.stringify(again))
  const { so, refusals, goodsOnHand } = await fx.state()
  assert.equal(so.status, 'SHIPPED')
  assert.deepEqual(so.shipments.map((row: Any) => [row.status, row.lines.map((line: Any) => Number(line.qty))]), [['SHIPPED', [1]]])
  assert.deepEqual(goodsOnHand, [4], 'the goods were consumed once')
  assert.equal(so.payments.length, 1)
  assert.equal(refusals.length, 0)
})

test('[db] with no paid date the order stays held, is acknowledged and listed once, and completes when the paid date arrives', { skip }, async (t) => {
  const env = await load()
  const fx = await seed(env, t, ['gift'])
  await fx.hold()

  const unpaid = fx.order('completed', null, PAID)
  for (let delivery = 0; delivery < 2; delivery++) {
    const result = await fx.deliver(unpaid)
    assert.equal(result.success, false)
    assert.equal(result.refusal, 'order_not_ready_to_ship')
    assert.equal(result.permanent, true, 'the webhook acknowledges it instead of retrying')
    assert.match(result.error ?? '', /no paid date/)
  }
  const held = await fx.state()
  assert.equal(held.so.status, 'PENDING_PAYMENT')
  assert.equal(held.so.paidAt, null)
  assert.equal(held.refusals.length, 1, 'one Sync > Exceptions entry')

  const result = await fx.deliver(fx.order('completed', PAID, '2026-11-10T10:06:00'))
  assert.equal(result.success, true, JSON.stringify(result))
  const done = await fx.state()
  assert.equal(done.so.status, 'SHIPPED')
  assert.equal(done.refusals.length, 0, 'the entry closed itself')
})

test('[db] a processing gift-card-only order completes, and an unmatched goods line is still not treated as nothing to ship', { skip }, async (t) => {
  const env = await load()
  const gift = await seed(env, t, ['gift'])
  await env.importWcOrder(gift.order('processing', PAID), { createAdmission: 'preauthorised-by-status-query' } as never)
  const done = await gift.deliver(gift.order('completed', PAID, PAID))
  assert.equal(done.success, true, JSON.stringify(done))
  assert.equal((await gift.state()).so.status, 'SHIPPED')

  const unmatched = await seed(env, t, ['unmatched'])
  await unmatched.hold()
  const refused = await unmatched.deliver(unmatched.order('completed', PAID, PAID))
  assert.equal(refused.success, false)
  assert.equal(refused.refusal, 'shipment_creation_failed')
  assert.notEqual((await unmatched.state()).so.status, 'SHIPPED')
})

test('[db] an on-hold order reported completed is refused as before, paid date or not', { skip }, async (t) => {
  const env = await load()
  const fx = await seed(env, t, ['gift'])
  await env.importWcOrder(fx.order('on-hold', null), { createAdmission: 'preauthorised-by-status-query' } as never)
  assert.equal((await fx.state()).so.status, 'ON_HOLD')
  const result = await fx.deliver(fx.order('completed', PAID, PAID))
  assert.equal(result.success, false)
  assert.equal(result.refusal, 'order_not_ready_to_ship')
  assert.notEqual(result.permanent, true)
  assert.equal((await fx.state()).so.status, 'ON_HOLD')
})
