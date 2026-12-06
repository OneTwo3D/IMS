import assert from 'node:assert/strict'
import test from 'node:test'

import {
  COUPON_DISCOUNT_PAYLOAD_KEY,
  couponRefundShare,
  couponShapePostingRefusal,
  postedCreditNoteLineNet,
  resolveOrderCouponShape,
} from '@/lib/domain/accounting/coupon-discount-shape'
import { planRefundCouponShares } from '@/lib/domain/sales/refund-coupon-shares'
import { toDecimal } from '@/lib/domain/math/decimal'

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// The refunded items' share of the coupon discount (pure).
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

const r2 = (x: number): number => Math.round(x * 100 + 1e-9) / 100

/** Refund a line in the given net amounts, in order; the shares each credit note hands back. */
function sharesFor(line: { quantity: number; unitAmount: number; discountAmount: number }, nets: number[]): number[] {
  let before = toDecimal(0)
  return nets.map((net) => {
    const share = couponRefundShare({ ...line, refundedBefore: before, refunding: net })
    before = before.add(toDecimal(net))
    return share.toNumber()
  })
}

test('a full refund of a discounted line hands back the whole discount; a line with no discount hands back nothing', () => {
  assert.deepEqual(sharesFor({ quantity: 2, unitAmount: 50, discountAmount: 10 }, [90]), [10])
  assert.deepEqual(sharesFor({ quantity: 2, unitAmount: 50, discountAmount: 0 }, [100]), [0])
})

test('a line discounted to nothing (a free item) is not a discount and hands back nothing', () => {
  assert.deepEqual(sharesFor({ quantity: 1, unitAmount: 10, discountAmount: 10 }, [0]), [0])
})

test('a partial refund is proportional to the refunded net', () => {
  // 2 x 50 = 100, discount 10, net 90: a unit refunded is 45 of 90 = half the discount.
  assert.deepEqual(sharesFor({ quantity: 2, unitAmount: 50, discountAmount: 10 }, [45]), [5])
  // a quarter of the net is a quarter of the discount.
  assert.deepEqual(sharesFor({ quantity: 1, unitAmount: 100, discountAmount: 20 }, [20]), [5])
})

test('refunds that sum to the whole line hand back EXACTLY the discount, in any order and any split (no penny lost or invented)', () => {
  const cases = [
    { quantity: 3, unitAmount: 33.33, discountAmount: 10.01 },
    { quantity: 7, unitAmount: 14.2857, discountAmount: 9.99 },
    { quantity: 1, unitAmount: 0.99, discountAmount: 0.33 },
    { quantity: 5, unitAmount: 19.99, discountAmount: 24.97 },
    { quantity: 2, unitAmount: 1234.5678, discountAmount: 617.28 },
  ]
  let seed = 12345
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
  for (const line of cases) {
    const gross = postedCreditNoteLineNet({ quantity: line.quantity, unitAmount: line.unitAmount })
    const net = gross.sub(toDecimal(line.discountAmount)).toNumber()
    for (let trial = 0; trial < 200; trial++) {
      // a random split of the whole net into 1-6 refunds, each to the penny
      const parts = 1 + Math.floor(rand() * 6)
      const cuts = Array.from({ length: parts - 1 }, () => Math.floor(rand() * net * 100) / 100).sort((a, b) => a - b)
      const pieces: number[] = []
      let last = 0
      for (const cut of cuts) { pieces.push(r2(cut - last)); last = cut }
      pieces.push(r2(net - last))
      const shares = sharesFor(line, pieces.filter((p) => p > 0))
      const total = shares.reduce((a, b) => a + b, 0)
      assert.equal(r2(total), line.discountAmount, `${JSON.stringify(line)} split ${pieces.join(' + ')}`)
      assert.ok(shares.every((s) => s >= 0), 'never a negative share')
    }
  }
})

test('rounding pennies: three equal thirds of a 10.01 discount hand back 3.34 + 3.33 + 3.34 style running totals that add to 10.01', () => {
  // 3 x 33.33 = 99.99, discount 10.01, net 89.98; each unit refunded posts 29.99 (89.98/3 = 29.9933 -> 29.99).
  const shares = sharesFor({ quantity: 3, unitAmount: 33.33, discountAmount: 10.01 }, [29.99, 29.99, 29.99])
  assert.equal(r2(shares.reduce((a, b) => a + b, 0)), 10.01)
  // the last refund brings the line to within a penny of fully refunded, so it takes the rest.
})

test('a refund beyond the line (a cap breach is refused elsewhere) never hands back more than the discount', () => {
  const shares = sharesFor({ quantity: 1, unitAmount: 100, discountAmount: 20 }, [80, 80])
  assert.equal(r2(shares.reduce((a, b) => a + b, 0)), 20)
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// planRefundCouponShares: earlier credit notes of the order and earlier lines of the refund count; deleted refunds do not.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

function shareReader(refunds: Array<{ id: string; createdAt: Date; deletedAt?: Date | null; lines: Array<Record<string, unknown>> }>, orderLines: Array<Record<string, unknown>>) {
  return {
    salesOrderLine: { findMany: async () => orderLines.map((l) => ({ couponDiscountAmount: null, ...l })) as never },
    salesOrderRefundLine: { findMany: async ({ where }: { where: { refundId: string } }) => (refunds.find((r) => r.id === where.refundId)?.lines ?? []).map((l) => ({ id: String(l.id), couponDiscountShare: (l.couponDiscountShare as never) ?? null })) as never },
    salesOrderRefund: {
      findUnique: async ({ where }: { where: { id: string } }) => { const r = refunds.find((x) => x.id === where.id); return r ? { createdAt: r.createdAt } : null },
      findMany: async ({ where }: { where: { id: { not: string }; createdAt: { lte: Date }; deletedAt: null } }) =>
        refunds.filter((r) => r.id !== where.id.not && r.createdAt <= where.createdAt.lte && !r.deletedAt).map((r) => ({ id: r.id, createdAt: r.createdAt, lines: r.lines })) as never,
    },
  } as unknown as Parameters<typeof planRefundCouponShares>[0]
}
const orderLine = { id: 'ol-1', qty: 4, unitPriceForeign: 25, discountAmount: 20 } // 100 gross, 80 net, 20 discount
const refundLine = (net: number, id = 'rl') => ({ salesOrderLineId: 'ol-1', qty: 1, unitPriceBase: net, unitPriceForeign: net, totalBase: net, totalForeign: net, lineKind: 'sale' as const, id })
const input = (refundId: string, net: number, extra: Record<string, unknown> = {}) => ({
  orderId: 'o1', refundId, inBaseCurrency: true,
  lines: [{ id: `${refundId}-l`, lineId: 'ol-1', lineKind: 'sale', qty: 1, unitPriceBase: net, unitPriceForeign: net, totalBase: net, totalForeign: net, ...extra }],
})

test('multiple refunds of one order line, raised one after another, sum to the whole discount; an earlier refund counts, a later one and a deleted one do not', async () => {
  const t = (n: number) => new Date(2026, 11, 1, 10, n)
  const refunds = [
    { id: 'r1', createdAt: t(1), lines: [refundLine(20)] },
    { id: 'r2', createdAt: t(2), lines: [refundLine(20)] },
    { id: 'r3', createdAt: t(3), lines: [refundLine(40)] },
    { id: 'rdel', createdAt: t(0), deletedAt: t(5), lines: [refundLine(80)] },
  ]
  const reader = shareReader(refunds, [orderLine])
  const s1 = (await planRefundCouponShares(reader, input('r1', 20))).shares.get('r1-l')!
  const s2 = (await planRefundCouponShares(reader, input('r2', 20))).shares.get('r2-l')!
  const s3 = (await planRefundCouponShares(reader, input('r3', 40))).shares.get('r3-l')!
  assert.deepEqual([s1.toNumber(), s2.toNumber(), s3.toNumber()], [5, 5, 10])
  // a RETRY of r2 after r3 exists rebuilds exactly what it was built with.
  assert.equal((await planRefundCouponShares(reader, input('r2', 20))).shares.get('r2-l')!.toNumber(), 5)
})

test('two lines of one refund against the same order line accumulate; shipping, discount-reversal and unlinked lines carry nothing', async () => {
  const refunds = [{ id: 'r1', createdAt: new Date(2026, 11, 1), lines: [] }]
  const reader = shareReader(refunds, [orderLine])
  const shares = await planRefundCouponShares(reader, {
    orderId: 'o1', refundId: 'r1', inBaseCurrency: true,
    lines: [
      { id: 'a', lineId: 'ol-1', lineKind: 'sale', qty: 1, unitPriceBase: 40, unitPriceForeign: 40, totalBase: 40, totalForeign: 40 },
      { id: 'b', lineId: 'ol-1', lineKind: 'sale', qty: 1, unitPriceBase: 40, unitPriceForeign: 40, totalBase: 40, totalForeign: 40 },
      { id: 'ship', lineId: null, lineKind: 'shipping', qty: 1, unitPriceBase: 5, unitPriceForeign: 5, totalBase: 5, totalForeign: 5 },
      { id: 'disc', lineId: null, lineKind: 'discount', qty: 1, unitPriceBase: -3, unitPriceForeign: -3, totalBase: -3, totalForeign: -3 },
      { id: 'free', lineId: null, lineKind: 'sale', qty: 0, unitPriceBase: 0, unitPriceForeign: 0, totalBase: 7, totalForeign: 7 },
    ],
  })
  assert.deepEqual([...shares.shares].map(([id, v]) => [id, v.toNumber()]), [['a', 10], ['b', 10]])
})

test('CHARGEBACK: the whole-order credit note returns every discounted line\'s whole discount, even when a base/foreign conversion leaves a line a fraction of a penny off its stored net', async () => {
  const reader = shareReader([{ id: 'cb', createdAt: new Date(2026, 11, 1), lines: [] }], [orderLine, { id: 'ol-2', qty: 3, unitPriceForeign: 33.33, discountAmount: 10.01 }, { id: 'ol-3', qty: 1, unitPriceForeign: 10, discountAmount: 0 }])
  const shares = await planRefundCouponShares(reader, {
    orderId: 'o1', refundId: 'cb', inBaseCurrency: false,
    lines: [
      { id: 'c1', lineId: 'ol-1', lineKind: 'sale', qty: 4, unitPriceBase: 16, unitPriceForeign: 20, totalBase: 64, totalForeign: 80 },
      // 89.98 net / 3 = 29.99333... stored at 6dp, posted at 4dp x 3 = 89.9799 -> 89.98
      { id: 'c2', lineId: 'ol-2', lineKind: 'sale', qty: 3, unitPriceBase: 23.9946, unitPriceForeign: 29.993333, totalBase: 71.98, totalForeign: 89.98 },
      { id: 'c3', lineId: 'ol-3', lineKind: 'sale', qty: 1, unitPriceBase: 8, unitPriceForeign: 10, totalBase: 8, totalForeign: 10 },
    ],
  })
  assert.deepEqual([...shares.shares].map(([id, v]) => [id, v.toNumber()]), [['c1', 20], ['c2', 10.01]])
})

// What was returned is what was stored: a deleted earlier refund must not move a later share. A line of 3 units, gross 4.00, discount 1.00 (net 3.00): refunding one unit at a time
// hands back 0.33, 0.34, 0.33. Recomputed from the refund nets, deleting the first refund would make the second unit's refund 0.34 and the third's 0.33 a refund too many.
test('LATER SHARES ARE BASED ON THE STORED SHARES OF EARLIER REFUNDS: deleting the first refund of a line moves nothing, and the refunds still sum to the whole discount', async () => {
  const t = (n: number) => new Date(2026, 11, 2, 10, n)
  const line = { id: 'ol-1', qty: 3, unitPriceForeign: 1.3333, discountAmount: 1 }
  const unit = 1
  const refund = (id: string, n: number, stored: Record<string, number>) => ({ id, createdAt: t(n), lines: [{ ...refundLine(unit, `${id}-l`), couponDiscountShare: stored[id] }] })
  const stored: Record<string, number> = {}
  const all = ['a', 'b', 'c']
  for (const [n, id] of all.entries()) {
    const plan = await planRefundCouponShares(shareReader(all.slice(0, n + 1).map((x, k) => refund(x, k + 1, stored)), [line]), input(id, unit) as never)
    stored[id] = plan.toStore.get(`${id}-l`)!.toNumber()
  }
  assert.deepEqual([stored.a, stored.b, stored.c], [0.33, 0.34, 0.33])
  // The first refund is deleted (it is not in the reader any more): C's retry keeps its stored 0.33 and writes nothing new.
  const afterDelete = [refund('b', 2, stored), refund('c', 3, stored)]
  const retryC = await planRefundCouponShares(shareReader(afterDelete, [line]), input('c', unit) as never)
  assert.equal(retryC.shares.get('c-l')!.toNumber(), 0.33)
  assert.equal(retryC.toStore.size, 0, 'a stored share is never written again')
  // A refund of the last unit after the deletion takes exactly what is left of the discount (1.00 less 0.34 and 0.33), so the line's discount comes back once.
  const d = await planRefundCouponShares(shareReader([...afterDelete, refund('d', 4, {})], [line]), input('d', unit) as never)
  assert.equal(d.toStore.get('d-l')!.toNumber(), 0.33)
  assert.equal(r2(stored.b! + stored.c! + d.toStore.get('d-l')!.toNumber()), 1)
})

test('a discount an operator added by hand after import is not handed back: only the coupon part of a line discount is shared', async () => {
  // 100 gross, 20 discount of which 12 is the coupon's (8 added by hand): a refund of the whole net 80 hands back exactly 12.
  const reader = shareReader([{ id: 'r1', createdAt: new Date(2026, 11, 1), lines: [] }], [{ ...orderLine, couponDiscountAmount: 12 }])
  const plan = await planRefundCouponShares(reader, input('r1', 80))
  assert.equal(plan.shares.get('r1-l')!.toNumber(), 12)
  const half = await planRefundCouponShares(shareReader([{ id: 'r1', createdAt: new Date(2026, 11, 1), lines: [] }], [{ ...orderLine, couponDiscountAmount: 12 }]), input('r1', 40))
  assert.equal(half.shares.get('r1-l')!.toNumber(), 6)
  // A line with no coupon part recorded at all (0) hands back nothing, though it carries a discount.
  const none = await planRefundCouponShares(shareReader([{ id: 'r1', createdAt: new Date(2026, 11, 1), lines: [] }], [{ ...orderLine, couponDiscountAmount: 0 }]), input('r1', 80))
  assert.equal(none.shares.size, 0)
  assert.equal(none.toStore.get('r1-l')!.toNumber(), 0, 'decided: nothing handed back')
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// THE ORDER'S INVOICE SHAPE: stamped rows, a HELD invoice, and the resolution of abandoned work.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

type Row = {
  id: string; type?: string; status: string; referenceId?: string; stamped: boolean; account?: string | null
  externalTransactionId?: string | null; abandonedBeforeRemoteCall?: boolean | null; settlementBasis?: string | null; at?: number
}
type Hold = { id: string; entityId: string; stamped: boolean; account?: string | null }

function client(rows: Row[], holds: Hold[] = []) {
  const payloadOf = (r: Row) => ({ lines: [], ...(r.stamped ? { [COUPON_DISCOUNT_PAYLOAD_KEY]: true } : {}), ...(r.account === undefined ? { discountAccountCode: '220' } : r.account === null ? {} : { discountAccountCode: r.account }) })
  const holdPayload = (h: Hold) => ({ reason: 'missing_wc_invoice_number', accountingPayload: { lines: [], ...(h.stamped ? { [COUPON_DISCOUNT_PAYLOAD_KEY]: true } : {}), ...(h.account === null ? {} : { discountAccountCode: h.account ?? '220' }) } })
  return {
    accountingSyncLog: {
      findFirst: async ({ where }: { where: { referenceId: string; type: string } }) => {
        const hit = rows.find((r) => (r.type ?? 'SALES_INVOICE') === where.type && (r.referenceId ?? 'o1') === where.referenceId && r.stamped)
        return hit ? { id: hit.id } : null
      },
      findMany: async ({ where }: { where: { referenceId: string; type: string } }) =>
        rows.filter((r) => (r.type ?? 'SALES_INVOICE') === where.type && (r.referenceId ?? 'o1') === where.referenceId)
          .sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
          .map((r) => ({ id: r.id, status: r.status, externalTransactionId: r.externalTransactionId ?? null, abandonedBeforeRemoteCall: r.abandonedBeforeRemoteCall ?? null, settlementBasis: r.settlementBasis ?? null, payload: payloadOf(r) })),
    },
    shoppingSyncLog: {
      findFirst: async ({ where }: { where: { entityId: string } }) => {
        const hit = holds.find((h) => h.entityId === where.entityId && h.stamped)
        return hit ? { id: hit.id } : null
      },
      findMany: async ({ where }: { where: { entityId: string } }) => holds.filter((h) => h.entityId === where.entityId).map((h) => ({ id: h.id, payload: holdPayload(h) })),
    },
  } as unknown as Parameters<typeof resolveOrderCouponShape>[0]
}

test('an order that never carried a stamp is netted, with two cheap reads and nothing walked', async () => {
  assert.deepEqual(await resolveOrderCouponShape(client([{ id: 'c1', status: 'SYNCED', stamped: false, externalTransactionId: 'x' }]), 'o1'), { shape: 'netted' })
  assert.deepEqual(await resolveOrderCouponShape(client([]), 'o1'), { shape: 'netted' })
})

test('a stamped invoice, queued, in flight or posted, is the new shape and names its discount account', async () => {
  for (const status of ['PENDING', 'PROCESSING', 'SYNCED']) {
    assert.deepEqual(await resolveOrderCouponShape(client([{ id: 'c1', status, stamped: true, ...(status === 'SYNCED' ? { externalTransactionId: 'x' } : {}) }]), 'o1'), { shape: 'new', discountAccountCode: '220' }, status)
  }
})

test('A HELD invoice (shoppingSyncLog, no accounting row yet) takes the shape it will post with: a refund during the hold is in the new shape', async () => {
  assert.deepEqual(await resolveOrderCouponShape(client([], [{ id: 'h1', entityId: 'o1', stamped: true }]), 'o1'), { shape: 'new', discountAccountCode: '220' })
  assert.deepEqual(await resolveOrderCouponShape(client([], [{ id: 'h1', entityId: 'o1', stamped: false }]), 'o1'), { shape: 'netted' })
  assert.deepEqual(await resolveOrderCouponShape(client([], [{ id: 'h1', entityId: 'other', stamped: true }]), 'o1'), { shape: 'netted' })
})

test('RESOLUTION: a stamped create that was cancelled, refused before any request, shadowed or settled as not posted never stood, so it does not block the order for ever', async () => {
  const abandoned: Row[] = [
    { id: 'cancelled', status: 'CANCELLED', stamped: true },
    { id: 'proven', status: 'CANCELLED', stamped: true, abandonedBeforeRemoteCall: true },
    { id: 'shadow', status: 'CANCELLED', stamped: true, settlementBasis: 'HELD_SHADOW' },
    { id: 'asserted-not-posted', status: 'CANCELLED', stamped: true, settlementBasis: 'OPERATOR_ASSERTION' },
  ]
  for (const row of abandoned) assert.deepEqual(await resolveOrderCouponShape(client([row]), 'o1'), { shape: 'netted' }, row.id)
  // and the rebuilt, unstamped invoice behind it is simply the netted shape.
  assert.deepEqual(await resolveOrderCouponShape(client([{ id: 'old', status: 'CANCELLED', stamped: true, at: 1 }, { id: 'new', status: 'SYNCED', stamped: false, externalTransactionId: 'x', at: 2 }]), 'o1'), { shape: 'netted' })
})

test('a stamped invoice that posted next to an unstamped one that also stands is UNRESOLVED (never guessed), naming the rows; settling one as not posted resolves it', async () => {
  const both: Row[] = [
    { id: 'stamped', status: 'SYNCED', stamped: true, externalTransactionId: 'x', at: 1 },
    { id: 'unstamped', status: 'PENDING', stamped: false, at: 2 },
  ]
  const r = await resolveOrderCouponShape(client(both), 'o1')
  assert.equal(r.shape, 'unresolved')
  assert.match(r.shape === 'unresolved' ? r.reason : '', /stamped|sync row/)
  assert.match(r.shape === 'unresolved' ? r.reason : '', /Settle the one that did not post/)
  // the operator settles the unstamped one as NOT posted: it is abandoned work, and the stamped invoice stands.
  const settled = both.map((row) => (row.id === 'unstamped' ? { ...row, status: 'CANCELLED', settlementBasis: 'OPERATOR_ASSERTION' } : row))
  assert.deepEqual(await resolveOrderCouponShape(client(settled), 'o1'), { shape: 'new', discountAccountCode: '220' })
  // a stamped hold beside a posted netted invoice is just as unresolved.
  assert.equal((await resolveOrderCouponShape(client([{ id: 'n', status: 'SYNCED', stamped: false, externalTransactionId: 'x' }], [{ id: 'h', entityId: 'o1', stamped: true }]), 'o1')).shape, 'unresolved')
})

test('a stamped invoice that states no (or two different) discount accounts is unresolved: the account the discount returns to cannot be established', async () => {
  assert.equal((await resolveOrderCouponShape(client([{ id: 'c', status: 'SYNCED', stamped: true, externalTransactionId: 'x', account: null }]), 'o1')).shape, 'unresolved')
  assert.equal((await resolveOrderCouponShape(client([
    { id: 'a', status: 'SYNCED', stamped: true, externalTransactionId: 'x', account: '220', at: 1 },
    { id: 'b', status: 'SYNCED', stamped: true, externalTransactionId: 'y', account: '225', at: 2 },
  ]), 'o1')).shape, 'unresolved')
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// THE POSTER'S CHECK: a mismatched credit note or update can never post.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

const stampedPayload = { [COUPON_DISCOUNT_PAYLOAD_KEY]: true, discountAccountCode: '220', lines: [] }

test('POSTER: a credit note built netted against a new-shape invoice (built while the invoice was held, say) is refused; so is a stamped one against a netted invoice', async () => {
  const newShape = client([{ id: 'c', status: 'SYNCED', stamped: true, externalTransactionId: 'x' }])
  const netted = client([{ id: 'c', status: 'SYNCED', stamped: false, externalTransactionId: 'x' }])
  assert.match((await couponShapePostingRefusal(newShape, { orderId: 'o1', payload: { lines: [] }, what: 'Credit note CN-1' })) ?? '', /netted into sales, but the order.s invoice carries it on the discount account \(220\)/)
  assert.match((await couponShapePostingRefusal(netted, { orderId: 'o1', payload: stampedPayload, what: 'Credit note CN-1' })) ?? '', /does not carry it/)
  // the matching shapes post
  assert.equal(await couponShapePostingRefusal(newShape, { orderId: 'o1', payload: stampedPayload, what: 'Credit note CN-1' }), null)
  assert.equal(await couponShapePostingRefusal(netted, { orderId: 'o1', payload: { lines: [] }, what: 'Credit note CN-1' }), null)
  // a held invoice counts: the credit note must be stamped for what the hold will post
  const held = client([], [{ id: 'h', entityId: 'o1', stamped: true }])
  assert.match((await couponShapePostingRefusal(held, { orderId: 'o1', payload: { lines: [] }, what: 'Credit note CN-1' })) ?? '', /netted into sales/)
  assert.equal(await couponShapePostingRefusal(held, { orderId: 'o1', payload: stampedPayload, what: 'Credit note CN-1' }), null)
})

test('POSTER: a document returning the discount to a different account than the invoice posted it on is refused; an unresolved order refuses every document', async () => {
  const newShape = client([{ id: 'c', status: 'SYNCED', stamped: true, externalTransactionId: 'x' }])
  assert.match((await couponShapePostingRefusal(newShape, { orderId: 'o1', payload: { ...stampedPayload, discountAccountCode: '225' }, what: 'The update' })) ?? '', /account 225, but the order.s invoice posted it to 220/)
  assert.match((await couponShapePostingRefusal(newShape, { orderId: 'o1', payload: { ...stampedPayload, discountAccountCode: undefined }, what: 'The update' })) ?? '', /account \(none\)/)
  const unresolved = client([{ id: 's', status: 'SYNCED', stamped: true, externalTransactionId: 'x', at: 1 }, { id: 'u', status: 'PENDING', stamped: false, at: 2 }])
  assert.match((await couponShapePostingRefusal(unresolved, { orderId: 'o1', payload: stampedPayload, what: 'The update' })) ?? '', /Nothing was posted/)
  assert.match((await couponShapePostingRefusal(unresolved, { orderId: 'o1', payload: { lines: [] }, what: 'The update' })) ?? '', /Nothing was posted/)
})

test('POSTER, UPDATE: the update row being processed is never a source of the shape: an unstamped update of a new-shape invoice is refused, a stamped one passes (the edit keeps its shape)', async () => {
  // only SALES_INVOICE creates are read; an in-flight SALES_INVOICE_UPDATE row carries no stamp and is ignored.
  const rows: Row[] = [
    { id: 'c1', status: 'SYNCED', stamped: true, externalTransactionId: 'x' },
    { id: 'u1', type: 'SALES_INVOICE_UPDATE', status: 'PROCESSING', stamped: false },
  ]
  assert.match((await couponShapePostingRefusal(client(rows), { orderId: 'o1', payload: { lines: [] }, what: 'The update of sales invoice INV-1' })) ?? '', /netted into sales/)
  assert.equal(await couponShapePostingRefusal(client(rows), { orderId: 'o1', payload: stampedPayload, what: 'The update of sales invoice INV-1' }), null)
})
