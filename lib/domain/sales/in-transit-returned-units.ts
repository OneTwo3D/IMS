import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { LINE_ORDER, LINE_SELECT, loadProof, type Client, type LineRow } from '@/lib/domain/sales/return-expectation-writeoff'

/**
 * RETURNS IN TRANSIT: how many units of an in-transit refund are PHYSICALLY back.
 *
 * A refund routed in transit (`returnInTransit`) has a return warehouse but books no stock movement, so the readers that measure a restocking
 * refund by its RETURN_INBOUND movements (demand netting, the external-fulfilment shortfall, the pre-shipped read, the cost-layer return
 * exclusion) see nothing for it. They must not read the refund's quantity or its return warehouse as "the goods came back" either. Owner rule
 * (2026-12-12): a unit is back only when it is booked into a quarantine or RESTOCK-type warehouse, or a non-dismissed Fulfillable return is logged for it.
 *
 * For a document line that is: the units the arrival already restocked (qtyReceived) plus the outstanding units the shared proof allocation
 * (return-expectation-writeoff.ts allocateProofToLines, the one the panel, the write-off and the arrival use) has proven back. Written-off
 * units never came back and so count for nothing.
 *
 * Returns units per `refundId|productId` (the key `refundProductKey` builds), for the given refunds only.
 */
export const refundProductKey = (refundId: string, productId: string) => `${refundId}\u0000${productId}`

export async function loadProvenReturnedUnitsByRefund(client: unknown, refundIds: readonly string[]): Promise<Map<string, Decimal>> {
  const out = new Map<string, Decimal>()
  const ids = [...new Set(refundIds.filter(Boolean))]
  if (ids.length === 0) return out
  const c = client as Client
  const mine = await c.returnExpectationLine.findMany({
    where: { expectation: { refundId: { in: ids } } },
    select: { expectation: { select: { orderId: true } } },
  })
  const orderIds = [...new Set(mine.map((row) => row.expectation.orderId))]
  if (orderIds.length === 0) return out
  // Whole-order scope, closed documents included: the allocation has to match the arrival's.
  const lines = (await c.returnExpectationLine.findMany({
    where: { expectation: { orderId: { in: orderIds } } },
    select: LINE_SELECT,
    orderBy: LINE_ORDER,
  })) as unknown as LineRow[]
  const proven = await loadProof(c, lines)
  const wanted = new Set(ids)
  for (const line of lines) {
    if (!wanted.has(line.expectation.refundId)) continue
    const key = refundProductKey(line.expectation.refundId, line.productId)
    const back = toDecimal(line.qtyReceived).add(proven.get(line.id) ?? toDecimal(0))
    out.set(key, (out.get(key) ?? toDecimal(0)).add(back))
  }
  return out
}
