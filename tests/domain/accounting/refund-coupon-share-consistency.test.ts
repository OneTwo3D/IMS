import assert from 'node:assert/strict'
import test from 'node:test'

import { planAndStoreRefundCouponShares } from '@/lib/domain/sales/refund-coupon-shares'

// A stateful in-memory stand-in for the database. `$transaction` runs one transaction at a time (the per-order advisory lock the real call takes) and every read yields, so
// attempts that are not serialised interleave.
type Line = { id: string; salesOrderLineId: string | null; qty: number; unitPriceBase: number; unitPriceForeign: number; totalBase: number; totalForeign: number; lineKind: string; couponDiscountShare: number | null }
type Refund = { id: string; createdAt: Date; lines: Line[] }

function fakeDb(refunds: Refund[], orderLine: Record<string, unknown>, opts: { serialise: boolean }) {
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const all = () => refunds.flatMap((r) => r.lines)
  const client = {
    $executeRaw: async () => 0,
    salesOrderLine: { findMany: async () => { await tick(); return [{ couponDiscountAmount: null, ...orderLine }] } },
    salesOrderRefund: {
      findUnique: async ({ where }: { where: { id: string } }) => { await tick(); const r = refunds.find((x) => x.id === where.id); return r ? { createdAt: r.createdAt } : null },
      findMany: async ({ where }: { where: { id: { not: string }; createdAt: { lte: Date } } }) => {
        await tick()
        return refunds.filter((r) => r.id !== where.id.not && r.createdAt <= where.createdAt.lte).map((r) => ({ id: r.id, createdAt: r.createdAt, lines: r.lines.map((l) => ({ ...l })) }))
      },
    },
    salesOrderRefundLine: {
      findMany: async ({ where }: { where: { refundId?: string; id?: { in: string[] } } }) => {
        await tick()
        const rows = where.refundId ? (refunds.find((r) => r.id === where.refundId)?.lines ?? []) : all().filter((l) => where.id!.in.includes(l.id))
        return rows.map((l) => ({ id: l.id, couponDiscountShare: l.couponDiscountShare }))
      },
      updateMany: async ({ where, data }: { where: { id: string }; data: { couponDiscountShare: string } }) => {
        await tick()
        const line = all().find((l) => l.id === where.id)
        if (!line || line.couponDiscountShare !== null) return { count: 0 }
        line.couponDiscountShare = Number(data.couponDiscountShare)
        return { count: 1 }
      },
    },
  }
  let chain: Promise<unknown> = Promise.resolve()
  return {
    $transaction: async <T>(fn: (tx: typeof client) => Promise<T>): Promise<T> => {
      if (!opts.serialise) return fn(client)
      const run = chain.then(() => fn(client))
      chain = run.catch(() => undefined)
      return run
    },
  } as unknown as Parameters<typeof planAndStoreRefundCouponShares>[0]
}

const line = (id: string, net: number, share: number | null = null): Line => ({ id, salesOrderLineId: 'ol-1', qty: 1, unitPriceBase: net, unitPriceForeign: net, totalBase: net, totalForeign: net, lineKind: 'sale', couponDiscountShare: share })
const orderLine = { id: 'ol-1', qty: 4, unitPriceForeign: 25, discountAmount: 20 } // 100 gross, 80 net, 20 coupon
const t = (n: number) => new Date(2026, 11, 1, 10, n)
const planInput = (refundId: string, lines: Array<{ id: string; net: number }>) => ({
  orderId: 'o1', refundId, inBaseCurrency: true,
  lines: lines.map((l) => ({ id: l.id, lineId: 'ol-1', lineKind: 'sale', qty: 1, unitPriceBase: l.net, unitPriceForeign: l.net, totalBase: l.net, totalForeign: l.net })),
})

test('a refund built before an earlier one that was never built stores the earlier refund\'s share too, so the two always sum to the coupon', async () => {
  const refunds: Refund[] = [{ id: 'a', createdAt: t(1), lines: [line('a-l', 40)] }, { id: 'b', createdAt: t(2), lines: [line('b-l', 40)] }]
  const db = fakeDb(refunds, orderLine, { serialise: true })
  const shares = await planAndStoreRefundCouponShares(db, planInput('b', [{ id: 'b-l', net: 40 }]))
  assert.equal(shares.get('b-l')!.toNumber(), 10)
  assert.equal(refunds[0]!.lines[0]!.couponDiscountShare, 10, 'A\'s share was fixed when B relied on it')
  assert.equal(refunds[1]!.lines[0]!.couponDiscountShare, 10)
  // A is built later, after the order line's coupon part was lowered: it takes its stored share, not a smaller recomputation.
  const clamped = { ...orderLine, discountAmount: 12, couponDiscountAmount: 12 }
  const aShares = await planAndStoreRefundCouponShares(fakeDb(refunds, clamped, { serialise: true }), planInput('a', [{ id: 'a-l', net: 40 }]))
  assert.equal(aShares.get('a-l')!.toNumber(), 10)
})

test('two simultaneous builds of one refund with several lines on one order line store one consistent set and post the same shares', async () => {
  const refunds: Refund[] = [{ id: 'r', createdAt: t(1), lines: [line('l1', 40), line('l2', 40)] }]
  const db = fakeDb(refunds, orderLine, { serialise: true })
  const input = planInput('r', [{ id: 'l1', net: 40 }, { id: 'l2', net: 40 }])
  const [x, y] = await Promise.all([planAndStoreRefundCouponShares(db, input), planAndStoreRefundCouponShares(db, input)])
  assert.deepEqual([...x].map(([k, v]) => [k, v.toNumber()]), [['l1', 10], ['l2', 10]])
  assert.deepEqual([...y].map(([k, v]) => [k, v.toNumber()]), [['l1', 10], ['l2', 10]])
  assert.deepEqual(refunds[0]!.lines.map((l) => l.couponDiscountShare), [10, 10])
})

test('a retry keeps what the first attempt stored and writes nothing new', async () => {
  const refunds: Refund[] = [{ id: 'r', createdAt: t(1), lines: [line('l1', 40, 7), line('l2', 40, 3)] }]
  const shares = await planAndStoreRefundCouponShares(fakeDb(refunds, orderLine, { serialise: true }), planInput('r', [{ id: 'l1', net: 40 }, { id: 'l2', net: 40 }]))
  assert.deepEqual([...shares].map(([k, v]) => [k, v.toNumber()]), [['l1', 7], ['l2', 3]])
})
