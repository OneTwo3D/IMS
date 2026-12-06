import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * planAndStoreRefundCouponShares against a real database: attempts for one order take turns under the per-order advisory lock, and the second plans from what the first stored. Gated like the other tests/db files
 * (RUN_DB_RETENTION_TESTS, `npm run test:db`). Rows are committed and removed again in `after`.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/refund-coupon-share-concurrency.test.ts would have been skipped.')
}

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db, DB_POOL_ACQUISITION_TIMEOUT_MS } = await import('../../lib/db')
  const mod = await import('../../lib/domain/sales/refund-coupon-shares')
  return { db, mod, DB_POOL_ACQUISITION_TIMEOUT_MS }
}
type Db = Awaited<ReturnType<typeof load>>['db']
type Runner = Parameters<Awaited<ReturnType<typeof load>>['mod']['planAndStoreRefundCouponShares']>[0]

// One order line: 4 x 25 = 100 gross, 20 coupon discount (80 net). Two refunds of 40 net each, so each hands back 10 and the two sum to the 20.
async function seed(db: Db) {
  const suffix = randomUUID().slice(0, 8)
  const product = await db.product.create({ data: { sku: `CS-${suffix}`, name: 'cs', type: 'SIMPLE' }, select: { id: true } })
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `CS-${suffix}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: '1',
      subtotalForeign: '100', totalForeign: '80', subtotalBase: '100', taxBase: '0', totalBase: '80',
      lines: { create: [{ productId: product.id, sku: `CS-${suffix}`, description: 'l', qty: '4', unitPriceForeign: '25', unitPriceBase: '25', discountAmount: '20', couponDiscountAmount: '20', taxForeign: '0', taxBase: '0', totalForeign: '80', totalBase: '80' }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const wh = await db.warehouse.create({ data: { code: `CS${suffix}`, name: 'cs' }, select: { id: true } })
  const lineId = order.lines[0]!.id
  const mk = (minutes: number) => db.salesOrderRefund.create({
    data: {
      orderId: order.id, totalForeign: '40', totalBase: '40', returnWarehouseId: wh.id, createdAt: new Date(Date.UTC(2026, 11, 1, 10, minutes)),
      lines: { create: [{ salesOrderLineId: lineId, productId: product.id, description: 'r', qty: '2', unitPriceBase: '20', totalBase: '40' }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const a = await mk(0)
  const b = await mk(5)
  const input = (refund: { id: string; lines: Array<{ id: string }> }) => ({
    orderId: order.id, refundId: refund.id, inBaseCurrency: true,
    lines: [{ id: refund.lines[0]!.id, lineId, lineKind: 'sale', qty: 2, unitPriceBase: 20, unitPriceForeign: 20, totalBase: 40, totalForeign: 40 }],
  })
  const fx = { orderId: order.id, productId: product.id, warehouseId: wh.id }
  return { fx, a, b, inputA: input(a), inputB: input(b), lineA: a.lines[0]!.id, lineB: b.lines[0]!.id }
}

async function cleanup(db: Db, fx: { orderId: string; productId: string; warehouseId: string }) {
  await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: fx.orderId } } })
  await db.salesOrderRefund.deleteMany({ where: { orderId: fx.orderId } })
  await db.salesOrderLine.deleteMany({ where: { orderId: fx.orderId } })
  await db.salesOrder.deleteMany({ where: { id: fx.orderId } })
  await db.warehouse.deleteMany({ where: { id: fx.warehouseId } })
  await db.product.deleteMany({ where: { id: fx.productId } })
}

const stored = async (db: Db, ids: string[]) => Object.fromEntries((await db.salesOrderRefundLine.findMany({ where: { id: { in: ids } }, select: { id: true, couponDiscountShare: true } })).map((r) => [r.id, r.couponDiscountShare === null ? null : Number(r.couponDiscountShare)]))

test('[db] coupon shares: two concurrent attempts for the same refund store one set and return the same shares', { skip }, async (t) => {
  const { db, mod } = await load()
  const s = await seed(db)
  t.after(() => cleanup(db, s.fx))
  const [x, y] = await Promise.all([
    mod.planAndStoreRefundCouponShares(db as unknown as Runner, s.inputB),
    mod.planAndStoreRefundCouponShares(db as unknown as Runner, s.inputB),
  ])
  assert.deepEqual([...x.entries()].map(([k, v]) => [k, v.toNumber()]), [...y.entries()].map(([k, v]) => [k, v.toNumber()]), 'both attempts return the same shares')
  assert.equal(x.get(s.lineB)?.toNumber(), 10)
  // The earlier refund A was never built: B's attempt fixed A's share first, so the two sum to the whole coupon discount.
  assert.deepEqual(await stored(db, [s.lineA, s.lineB]), { [s.lineA]: 10, [s.lineB]: 10 })
})

test('[db] coupon shares: concurrent attempts for two refunds of one order line store shares that sum to the coupon, the second reading the first\'s', { skip }, async (t) => {
  const { db, mod } = await load()
  const s = await seed(db)
  t.after(() => cleanup(db, s.fx))
  const [b, a] = await Promise.all([
    mod.planAndStoreRefundCouponShares(db as unknown as Runner, s.inputB),
    mod.planAndStoreRefundCouponShares(db as unknown as Runner, s.inputA),
  ])
  assert.equal(a.get(s.lineA)?.toNumber(), 10)
  assert.equal(b.get(s.lineB)?.toNumber(), 10)
  assert.deepEqual(await stored(db, [s.lineA, s.lineB]), { [s.lineA]: 10, [s.lineB]: 10 })
})

test('[db] coupon shares: an attempt waits for the order lock a first attempt holds, then reads what that attempt stored', { skip }, async (t) => {
  const { db, mod } = await load()
  const s = await seed(db)
  t.after(() => cleanup(db, s.fx))
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let locked!: () => void
  const lockTaken = new Promise<void>((resolve) => { locked = resolve })
  // The "first attempt": takes the same per-order lock, stores refund A's share (as a first attempt would), and keeps the transaction open.
  const holder = db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`refund-coupon-shares:${s.fx.orderId}`}, 0))`
    await tx.salesOrderRefundLine.updateMany({ where: { id: s.lineA, couponDiscountShare: null }, data: { couponDiscountShare: '10.0000' } })
    locked()
    await gate
  }, { maxWait: 11_000, timeout: 30_000 })
  await lockTaken
  let done = false
  const second = mod.planAndStoreRefundCouponShares(db as unknown as Runner, s.inputB).then((r) => { done = true; return r })
  // Longer than Prisma's default 2 s start wait would matter for the lock, shorter than the test budget: the second attempt is still waiting, not failed.
  await new Promise((resolve) => setTimeout(resolve, 6_000))
  assert.equal(done, false, 'the second attempt waits on the lock, past the 5 s default body timeout')
  release()
  await holder
  const shares = await second
  assert.equal(shares.get(s.lineB)?.toNumber(), 10, 'planned from the first attempt\'s stored share of refund A (10), leaving 10 of the 20')
  assert.deepEqual(await stored(db, [s.lineA, s.lineB]), { [s.lineA]: 10, [s.lineB]: 10 })
})

test('[db] coupon shares: the transaction bounds sit above the pool bound and the body timeout above the default', { skip }, async () => {
  const { mod, DB_POOL_ACQUISITION_TIMEOUT_MS } = await load()
  assert.ok(mod.REFUND_COUPON_SHARE_TX_OPTIONS.maxWait > DB_POOL_ACQUISITION_TIMEOUT_MS)
  assert.ok(mod.REFUND_COUPON_SHARE_TX_OPTIONS.timeout > 5_000)
})
