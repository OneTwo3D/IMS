/**
 * THE COUPON DISCOUNT EACH LINE OF A REFUND HANDS BACK, for an order whose invoice carries its coupon discount on the discount account (lib/domain/accounting/coupon-discount-shape.ts).
 *
 * Owner decision: a refund returns the refunded items' share of the coupon discount, proportionally, on the discount account at the line's own tax type. A refund line stores the NET the
 * customer got back (after the discount); its share is `couponRefundShare` of the order line's COUPON discount (a discount an operator added by hand is never handed back), from the net already refunded for that
 * order line by the EARLIER credit notes of the order (excluding deleted refunds, ordered by creation then id) and by the earlier lines of this refund.
 *
 * WHAT IS RETURNED IS WHAT WAS STORED. The share of a refund line is fixed the first time its credit note is built and kept on the refund line (`couponDiscountShare`). Every later refund takes the
 * discount already handed back from those stored amounts (an earlier refund that was never built is worked out in order, as it would have been), not from a recomputation of the refund nets: deleting an
 * earlier refund therefore removes its stored share and nothing else moves, and a retry rebuilds exactly what the first attempt built. Refunds that sum to the whole line hand back exactly the line's coupon
 * discount. Only a refund line tied to an order line (`lineId`) of kind sale can carry a share: a shipping, an order-level discount reversal and an amount-only refund stay as they were.
 */
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { couponRefundShare, postedCreditNoteLineNet } from '@/lib/domain/accounting/coupon-discount-shape'

type Num = { toString(): string } | number | string

type ShareReader = {
  salesOrderRefundLine: { findMany(args: { where: { refundId: string }; select: { id: true; couponDiscountShare: true } }): Promise<Array<{ id: string; couponDiscountShare: Num | null }>> }
  salesOrderLine: { findMany(args: { where: { orderId: string }; select: { id: true; qty: true; unitPriceForeign: true; discountAmount: true; couponDiscountAmount: true } }): Promise<Array<{ id: string; qty: Num; unitPriceForeign: Num; discountAmount: Num | null; couponDiscountAmount: Num | null }>> }
  salesOrderRefund: {
    findUnique(args: { where: { id: string }; select: { createdAt: true } }): Promise<{ createdAt: Date } | null>
    findMany(args: {
      where: { orderId: string; deletedAt: null; id: { not: string }; createdAt: { lte: Date } }
      select: { id: true; createdAt: true; lines: { select: { id: true; salesOrderLineId: true; qty: true; unitPriceBase: true; unitPriceForeign: true; totalBase: true; totalForeign: true; lineKind: true; couponDiscountShare: true } } }
    }): Promise<Array<{ id: string; createdAt: Date; lines: Array<{ id: string; salesOrderLineId: string | null; qty: Num; unitPriceBase: Num; unitPriceForeign: Num; totalBase: Num; totalForeign: Num; lineKind: string | null; couponDiscountShare: Num | null }> }>>
  }
}

const n = (value: Num | null | undefined): number => Number(value ?? 0)

/** A refund line as the credit note posts it: the quantity (1 for an amount-only line) and the unit amount in the document's currency. The one definition the payload builder and this module share. */
export function creditNoteLinePricing(line: { qty: number; unitPriceBase: number; unitPriceForeign: number; totalBase: number; totalForeign: number }, inBaseCurrency: boolean): { quantity: number; unitAmount: number } {
  return {
    quantity: line.qty > 0 ? line.qty : 1,
    unitAmount: inBaseCurrency ? (line.qty > 0 ? line.unitPriceBase : line.totalBase) : (line.qty > 0 ? line.unitPriceForeign : line.totalForeign),
  }
}

export type RefundCouponSharePlan = {
  /** refund line id -> the discount it hands back (only lines that hand back something are in the map). */
  shares: Map<string, Decimal>
  /** refund line id -> the share to store on it: every line of THIS refund whose share was not stored yet (zero included: decided, nothing handed back). */
  toStore: Map<string, Decimal>
  /** refund line id -> the share an EARLIER refund's line was worked out at (never stored yet) and that this refund's running total therefore relied on. Stored first, so every share a total depends on is fixed once. */
  earlierToStore: Map<string, Decimal>
}

export async function planRefundCouponShares(client: ShareReader, input: {
  orderId: string
  refundId: string
  /** This refund's lines, in the order the credit note posts them. */
  lines: ReadonlyArray<{ id: string; lineId: string | null; lineKind: string; qty: number; unitPriceBase: number; unitPriceForeign: number; totalBase: number; totalForeign: number}>
  inBaseCurrency: boolean
}): Promise<RefundCouponSharePlan> {
  const shares = new Map<string, Decimal>()
  const toStore = new Map<string, Decimal>()
  const earlierToStore = new Map<string, Decimal>()
  if (!input.lines.some((line) => line.lineKind === 'sale' && line.lineId)) return { shares, toStore, earlierToStore }
  const [orderLines, thisRefund, ownStored] = await Promise.all([
    client.salesOrderLine.findMany({ where: { orderId: input.orderId }, select: { id: true, qty: true, unitPriceForeign: true, discountAmount: true, couponDiscountAmount: true } }),
    client.salesOrderRefund.findUnique({ where: { id: input.refundId }, select: { createdAt: true } }),
    // What a first attempt already stored on this refund's own lines (a retry keeps it, never recomputes).
    client.salesOrderRefundLine.findMany({ where: { refundId: input.refundId }, select: { id: true, couponDiscountShare: true } }),
  ])
  const ownStoredById = new Map(ownStored.map((row) => [row.id, row.couponDiscountShare] as const))
  if (!thisRefund) throw new Error('Refund not found')
  const earlier = (await client.salesOrderRefund.findMany({
    where: { orderId: input.orderId, deletedAt: null, id: { not: input.refundId }, createdAt: { lte: thisRefund.createdAt } },
    select: { id: true, createdAt: true, lines: { select: { id: true, salesOrderLineId: true, qty: true, unitPriceBase: true, unitPriceForeign: true, totalBase: true, totalForeign: true, lineKind: true, couponDiscountShare: true } } },
  })).filter((r) => r.createdAt.getTime() < thisRefund.createdAt.getTime() || (r.createdAt.getTime() === thisRefund.createdAt.getTime() && r.id < input.refundId))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))
  const orderLineById = new Map(orderLines.map((line) => [line.id, line] as const))
  const refundedNet = new Map<string, Decimal>()
  const returned = new Map<string, Decimal>()
  const addTo = (map: Map<string, Decimal>, orderLineId: string, amount: Decimal) => map.set(orderLineId, (map.get(orderLineId) ?? toDecimal(0)).add(amount))
  const shareOf = (orderLineId: string, net: Decimal, stored: Num | null | undefined): { share: Decimal; wasStored: boolean } | null => {
    const orderLine = orderLineById.get(orderLineId)
    if (!orderLine) return null
    // What was stored is what was handed back. Only a line never decided is worked out, from the net and the discount already handed back.
    if (stored !== null && stored !== undefined) return { share: toDecimal(stored.toString()), wasStored: true }
    return {
      share: couponRefundShare({
        quantity: n(orderLine.qty), unitAmount: n(orderLine.unitPriceForeign), discountAmount: n(orderLine.discountAmount),
        couponDiscountAmount: orderLine.couponDiscountAmount === null ? null : n(orderLine.couponDiscountAmount),
        refundedBefore: refundedNet.get(orderLineId) ?? 0, refunding: net, returnedBefore: returned.get(orderLineId) ?? 0,
      }),
      wasStored: false,
    }
  }
  const netOf = (line: { qty: Num; unitPriceBase: Num; unitPriceForeign: Num; totalBase: Num; totalForeign: Num }): Decimal =>
    postedCreditNoteLineNet(creditNoteLinePricing({ qty: n(line.qty), unitPriceBase: n(line.unitPriceBase), unitPriceForeign: n(line.unitPriceForeign), totalBase: n(line.totalBase), totalForeign: n(line.totalForeign) }, input.inBaseCurrency))
  for (const refund of earlier) {
    for (const line of refund.lines) {
      if (!line.salesOrderLineId || (line.lineKind ?? 'sale') !== 'sale') continue
      const net = netOf(line)
      const decided = shareOf(line.salesOrderLineId, net, line.couponDiscountShare)
      if (decided) {
        if (!decided.wasStored) earlierToStore.set(line.id, decided.share)
        addTo(returned, line.salesOrderLineId, decided.share)
      }
      addTo(refundedNet, line.salesOrderLineId, net)
    }
  }
  for (const line of input.lines) {
    if (line.lineKind !== 'sale' || !line.lineId) continue
    const net = netOf(line)
    const decided = shareOf(line.lineId, net, ownStoredById.get(line.id))
    if (decided) {
      if (decided.share.gt(0)) shares.set(line.id, decided.share)
      if (!decided.wasStored) toStore.set(line.id, decided.share)
      addTo(returned, line.lineId, decided.share)
    }
    addTo(refundedNet, line.lineId, net)
  }
  return { shares, toStore, earlierToStore }
}

type ShareStore = {
  salesOrderRefundLine: {
    updateMany(args: { where: { id: string; couponDiscountShare: null }; data: { couponDiscountShare: string } }): Promise<{ count: number }>
    findMany(args: { where: { id: { in: string[] } }; select: { id: true; couponDiscountShare: true } }): Promise<Array<{ id: string; couponDiscountShare: Num | null }>>
  }
}

/**
 * Fixes the shares a plan worked out (written only where the line has none yet) and returns the shares the credit note must carry, READ BACK from what is stored. When the conditional write loses (a
 * concurrent attempt for the same refund stored a different amount first), the stored amount wins: the credit note is built from it, never from this attempt's in-memory share, so what is posted is what later refunds
 * take as returned. Lines of the plan that were already stored are re-read too. Only lines that hand back something are in the result.
 */
export async function storeAndReadRefundCouponShares(client: ShareStore, plan: RefundCouponSharePlan): Promise<Map<string, Decimal>> {
  const shares = new Map(plan.shares)
  if (plan.toStore.size === 0 && plan.earlierToStore.size === 0) return shares
  // The shares of earlier refunds this plan relied on first, then this refund's own: a later total never rests on an amount that only exists in memory.
  for (const [refundLineId, share] of [...plan.earlierToStore, ...plan.toStore]) {
    await client.salesOrderRefundLine.updateMany({ where: { id: refundLineId, couponDiscountShare: null }, data: { couponDiscountShare: share.toFixed(4) } })
  }
  const stored = await client.salesOrderRefundLine.findMany({ where: { id: { in: [...plan.toStore.keys()] } }, select: { id: true, couponDiscountShare: true } })
  for (const row of stored) {
    if (row.couponDiscountShare === null || row.couponDiscountShare === undefined) continue
    const value = toDecimal(row.couponDiscountShare.toString())
    if (value.gt(0)) shares.set(row.id, value)
    else shares.delete(row.id)
  }
  return shares
}

type ShareTransactionClient = ShareReader & ShareStore & { $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<unknown> }
type ShareTransactionOptions = { maxWait: number; timeout: number }
type ShareTransactionRunner = { $transaction<T>(fn: (tx: ShareTransactionClient) => Promise<T>, options?: ShareTransactionOptions): Promise<T> }

/**
 * The transaction bounds of the plan-and-store step. Prisma's defaults (2 s to start, 5 s for the body) are too short here: the body first WAITS on the per-order advisory lock behind another attempt for the same order, and
 * the start waits on the connection pool (bounded at 10 s, `DB_POOL_ACQUISITION_TIMEOUT_MS` in lib/db). `maxWait` sits just above that pool bound, as `POST_REMOTE_PERSIST_TX_OPTIONS` does, so the pool decides how long a caller
 * queues; `timeout` covers the lock wait plus a few small reads and writes. A transaction that still runs out throws and nothing is stored: the caller (queueRefundAccountingActions) fails, the refund is flagged for the
 * accounting retry, and the credit note is not posted without its shares. (Kept here rather than imported from lib/db so this module stays free of the database client.)
 */
export const REFUND_COUPON_SHARE_TX_OPTIONS: ShareTransactionOptions = { maxWait: 11_000, timeout: 30_000 }

/**
 * Plans and stores the shares of one refund as ONE unit under a per-order lock: two attempts for the same order (a retry racing the first build, or two refunds of one order line built together) take turns, the second
 * plans from what the first stored, and every line of the refund is written (or none) in one transaction, so a stored set is always one attempt's consistent set. The credit note is built from the returned map.
 */
export async function planAndStoreRefundCouponShares(runner: ShareTransactionRunner, input: Parameters<typeof planRefundCouponShares>[1]): Promise<Map<string, Decimal>> {
  return runner.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`refund-coupon-shares:${input.orderId}`}, 0))`
    const plan = await planRefundCouponShares(tx, input)
    return storeAndReadRefundCouponShares(tx, plan)
  }, REFUND_COUPON_SHARE_TX_OPTIONS)
}
