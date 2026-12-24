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
 * (return-expectation-writeoff.ts loadProof, which reads the shared parcel ledger the backorder gate and the arrival read too) has proven back. Written-off
 * units never came back and so count for nothing.
 *
 * Returns units per `refundId|productId` (the key `refundProductKey` builds), for the given refunds only.
 */
export const refundProductKey = (refundId: string, productId: string) => `${refundId}\u0000${productId}`

/** The key `loadProvenReturnedUnitsByRefundLine` uses: one return-document line is one (refund line, COMPONENT product). */
export const refundLineProductKey = (refundLineId: string, productId: string) => `${refundLineId}\u0000${productId}`

type ProvenLine = { refundId: string; refundLineId: string | null; productId: string; back: Decimal }

async function loadProvenLines(client: unknown, refundIds: readonly string[]): Promise<ProvenLine[]> {
  const ids = [...new Set(refundIds.filter(Boolean))]
  if (ids.length === 0) return []
  const c = client as Client
  const mine = await c.returnExpectationLine.findMany({
    where: { expectation: { refundId: { in: ids } } },
    select: { expectation: { select: { orderId: true } } },
  })
  const orderIds = [...new Set(mine.map((row) => row.expectation.orderId))]
  if (orderIds.length === 0) return []
  // Whole-order scope, closed documents included: the allocation has to match the arrival's.
  const lines = (await c.returnExpectationLine.findMany({
    where: { expectation: { orderId: { in: orderIds } } },
    select: LINE_SELECT,
    orderBy: LINE_ORDER,
  })) as unknown as LineRow[]
  const proven = await loadProof(c, lines)
  const wanted = new Set(ids)
  const out: ProvenLine[] = []
  for (const line of lines) {
    if (!wanted.has(line.expectation.refundId)) continue
    out.push({
      refundId: line.expectation.refundId,
      refundLineId: line.refundLineId ?? null,
      productId: line.productId,
      back: toDecimal(line.qtyReceived).add(proven.get(line.id) ?? toDecimal(0)),
    })
  }
  return out
}

export async function loadProvenReturnedUnitsByRefund(client: unknown, refundIds: readonly string[]): Promise<Map<string, Decimal>> {
  const out = new Map<string, Decimal>()
  for (const line of await loadProvenLines(client, refundIds)) {
    const key = refundProductKey(line.refundId, line.productId)
    out.set(key, (out.get(key) ?? toDecimal(0)).add(line.back))
  }
  return out
}

/**
 * The most that can still be proven back per `refundId|productId`: the return documents' units less what has been written off.
 * For readers asking what a refund may yet bring back (not what it has).
 */
export async function loadReturnableUnitsByRefund(client: unknown, refundIds: readonly string[]): Promise<Map<string, Decimal>> {
  const rows = await (client as Client).returnExpectationLine.findMany({
    where: { expectation: { refundId: { in: [...new Set(refundIds)] } } },
    select: { productId: true, qty: true, qtyWrittenOff: true, expectation: { select: { refundId: true } } },
  })
  const out = new Map<string, Decimal>()
  for (const row of rows) {
    const key = refundProductKey(row.expectation.refundId, row.productId)
    out.set(key, (out.get(key) ?? toDecimal(0)).add(toDecimal(row.qty).sub(toDecimal(row.qtyWrittenOff))))
  }
  return out
}

/**
 * The same proof per return-document line: units back per `refundLineId|componentProductId` (`refundLineProductKey`), in COMPONENT units.
 * A kit refund line carries one document line per component (the proof is keyed by the component, the refund line by the kit), so this is the
 * grain at which a refund line's cost-layer snapshot can be matched to its proof without pooling across lines.
 */
export async function loadProvenReturnedUnitsByRefundLine(client: unknown, refundIds: readonly string[]): Promise<Map<string, Decimal>> {
  const out = new Map<string, Decimal>()
  for (const line of await loadProvenLines(client, refundIds)) {
    if (!line.refundLineId) continue
    const key = refundLineProductKey(line.refundLineId, line.productId)
    out.set(key, (out.get(key) ?? toDecimal(0)).add(line.back))
  }
  return out
}
