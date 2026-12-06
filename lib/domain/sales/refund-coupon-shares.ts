/**
 * THE COUPON DISCOUNT EACH LINE OF A REFUND HANDS BACK, for an order whose invoice carries its coupon discount on the discount account (lib/domain/accounting/coupon-discount-shape.ts).
 *
 * Owner decision: a refund returns the refunded items' share of the coupon discount, proportionally, on the discount account at the line's own tax type. A refund line stores the NET the
 * customer got back (after the discount); its share is `couponRefundShare` of the order line's own discount, from the net already refunded for that order line by the EARLIER credit notes of
 * the order (excluding deleted refunds, ordered by creation then id, so a retry rebuilds exactly what the first attempt built) and by the earlier lines of this refund. Refunds that sum to
 * the whole line therefore hand back exactly the line's discount. Only a refund line tied to an order line (`lineId`) of kind sale can carry a share: a shipping, an order-level discount
 * reversal and an amount-only refund stay as they were.
 */
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { couponRefundShare, postedCreditNoteLineNet } from '@/lib/domain/accounting/coupon-discount-shape'

type Num = { toString(): string } | number | string

type ShareReader = {
  salesOrderLine: { findMany(args: { where: { orderId: string }; select: { id: true; qty: true; unitPriceForeign: true; discountAmount: true } }): Promise<Array<{ id: string; qty: Num; unitPriceForeign: Num; discountAmount: Num | null }>> }
  salesOrderRefund: {
    findUnique(args: { where: { id: string }; select: { createdAt: true } }): Promise<{ createdAt: Date } | null>
    findMany(args: {
      where: { orderId: string; deletedAt: null; id: { not: string }; createdAt: { lte: Date } }
      select: { id: true; createdAt: true; lines: { select: { salesOrderLineId: true; qty: true; unitPriceBase: true; unitPriceForeign: true; totalBase: true; totalForeign: true; lineKind: true } } }
    }): Promise<Array<{ id: string; createdAt: Date; lines: Array<{ salesOrderLineId: string | null; qty: Num; unitPriceBase: Num; unitPriceForeign: Num; totalBase: Num; totalForeign: Num; lineKind: string | null }> }>>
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

/** refund line id -> the discount it hands back (only lines that hand back something are in the map). */
export async function planRefundCouponShares(client: ShareReader, input: {
  orderId: string
  refundId: string
  /** This refund's lines, in the order the credit note posts them. */
  lines: ReadonlyArray<{ id: string; lineId: string | null; lineKind: string; qty: number; unitPriceBase: number; unitPriceForeign: number; totalBase: number; totalForeign: number }>
  inBaseCurrency: boolean
}): Promise<Map<string, Decimal>> {
  const shares = new Map<string, Decimal>()
  if (!input.lines.some((line) => line.lineKind === 'sale' && line.lineId)) return shares
  const [orderLines, thisRefund] = await Promise.all([
    client.salesOrderLine.findMany({ where: { orderId: input.orderId }, select: { id: true, qty: true, unitPriceForeign: true, discountAmount: true } }),
    client.salesOrderRefund.findUnique({ where: { id: input.refundId }, select: { createdAt: true } }),
  ])
  if (!thisRefund) throw new Error('Refund not found')
  const earlier = (await client.salesOrderRefund.findMany({
    where: { orderId: input.orderId, deletedAt: null, id: { not: input.refundId }, createdAt: { lte: thisRefund.createdAt } },
    select: { id: true, createdAt: true, lines: { select: { salesOrderLineId: true, qty: true, unitPriceBase: true, unitPriceForeign: true, totalBase: true, totalForeign: true, lineKind: true } } },
  })).filter((r) => r.createdAt.getTime() < thisRefund.createdAt.getTime() || (r.createdAt.getTime() === thisRefund.createdAt.getTime() && r.id < input.refundId))
  const refundedNet = new Map<string, Decimal>()
  const add = (orderLineId: string, net: Decimal) => refundedNet.set(orderLineId, (refundedNet.get(orderLineId) ?? toDecimal(0)).add(net))
  for (const refund of earlier) {
    for (const line of refund.lines) {
      if (!line.salesOrderLineId || (line.lineKind ?? 'sale') !== 'sale') continue
      add(line.salesOrderLineId, postedCreditNoteLineNet(creditNoteLinePricing({ qty: n(line.qty), unitPriceBase: n(line.unitPriceBase), unitPriceForeign: n(line.unitPriceForeign), totalBase: n(line.totalBase), totalForeign: n(line.totalForeign) }, input.inBaseCurrency)))
    }
  }
  const orderLineById = new Map(orderLines.map((line) => [line.id, line] as const))
  for (const line of input.lines) {
    if (line.lineKind !== 'sale' || !line.lineId) continue
    const orderLine = orderLineById.get(line.lineId)
    if (!orderLine) continue
    const net = postedCreditNoteLineNet(creditNoteLinePricing(line, input.inBaseCurrency))
    const share = couponRefundShare({
      quantity: n(orderLine.qty), unitAmount: n(orderLine.unitPriceForeign), discountAmount: n(orderLine.discountAmount),
      refundedBefore: refundedNet.get(line.lineId) ?? 0, refunding: net,
    })
    if (share.gt(0)) shares.set(line.id, share)
    add(line.lineId, net)
  }
  return shares
}
