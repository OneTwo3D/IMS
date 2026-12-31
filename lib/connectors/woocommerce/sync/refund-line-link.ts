/**
 * The ORDER line item a WooCommerce refund line refers to.
 *
 * WooCommerce records it as the `_refunded_item_id` meta on the refund line; the line's own `id` is a
 * fresh order-item id and matches nothing on our side. Falls back to `rl.id` so a store (or a stub)
 * that does not emit the meta still behaves as before rather than losing the link entirely.
 *
 * o3d-w00 (Codex r7 #3): its own module because TWO paths resolve the link now — the automatic sync,
 * and the exception inbox's hand-recording path, which reads the refunded QUANTITIES out of the parked
 * payload so a quarantine no longer loses them. Keeping it in refund-sync would make the inbox depend
 * on the whole sync (its WooCommerce client, its db reads), which in turn is what forces a test double
 * to stand in for this pure function and get it subtly wrong.
 */
import { cleanShopName } from '@/lib/products/shop-name'
import type { WcRefundLineItem } from './types'

export function refundedOrderLineId(rl: WcRefundLineItem): number {
  const meta = (rl.meta_data ?? []).find((m) => m.key === '_refunded_item_id')
  const id = Number(meta?.value)
  return Number.isFinite(id) && id > 0 ? id : rl.id
}

/** The part of a refunded WooCommerce fee line the match reads. `meta_data` carries `_refunded_item_id`, the ORDER fee item the refund line refers to. */
export type WcRefundFeeLineLike = { name?: string | null; total?: string | number | null; total_tax?: string | number | null; meta_data?: ReadonlyArray<{ key?: string; value?: unknown }> | null }

/** The part of an IMS order line the fee match reads. `externalFeeItemId` is the WooCommerce fee item id stored at import (null on a line imported before it was stored). */
export type FeeMatchOrderLine = { id: string; productId: string | null; externalLineItemId: number | null; externalFeeItemId?: number | null; description: string; totalForeign?: unknown }

/** The ORDER fee item id a refunded fee line names in its `_refunded_item_id` meta, or null when it carries none. (Its own `id` is a fresh refund item id and matches nothing.) */
export function refundedFeeItemId(fee: WcRefundFeeLineLike): number | null {
  const meta = (fee.meta_data ?? []).find((m) => m.key === '_refunded_item_id')
  const id = Number(meta?.value)
  return Number.isInteger(id) && id > 0 ? id : null
}

/**
 * The ORIGINAL ORDER FEE LINE each refunded WooCommerce fee line refers to.
 *
 * BY ID when it can: the importer stores the WooCommerce fee item id on a fee line (`externalFeeItemId`, kept apart from `externalLineItemId` whose null is what marks a line as a fee), and a refunded fee line names the order fee it refunds in its `_refunded_item_id` meta.
 * A refund line whose id equals a stored id links to that line, whatever the fee is now called and however many fees share its name.
 * A second refunded line naming the same order fee in one refund is unmatched (a fee is never matched twice).
 *
 * BY NAME only when the id cannot decide: the refund line carries no `_refunded_item_id`, or the order holds no stored fee id at all (imported before the id was stored). The link is then the fee's NAME on a fee-shaped order line (no product, no item id), and ONLY when exactly ONE fee-shaped line on the order has that name.
 * Several same-named fees are never told apart, not even by amount (a partial refund of a larger fee can equal a smaller fee in full), so they are UNMATCHED. A refund line that names an id while the order holds stored fee ids but none is that one is UNMATCHED too (never guessed at by name).
 * The caller parks an unmatched fee: a refunded fee is never dropped and never guessed at.
 * Returns, per input fee line (same order), the matched order line id or null.
 */
export function matchRefundedFeeLines(feeLines: readonly WcRefundFeeLineLike[], orderLines: readonly FeeMatchOrderLine[]): Array<string | null> {
  const used = new Set<string>()
  // Names are compared cleaned on BOTH sides (the stored fee text is cleaned at import; an older one holds the shop's HTML codes).
  const name = (value: string | null | undefined) => cleanShopName(value).toLowerCase()
  const feeShaped = orderLines.filter((line) => line.productId === null && line.externalLineItemId === null)
  const orderHasStoredFeeIds = feeShaped.some((line) => line.externalFeeItemId != null)
  return feeLines.map((fee) => {
    const refundedId = refundedFeeItemId(fee)
    let target: FeeMatchOrderLine | null = null
    if (refundedId !== null && orderHasStoredFeeIds) {
      target = feeShaped.find((line) => line.externalFeeItemId === refundedId) ?? null
    } else {
      const wanted = name(fee.name)
      if (wanted === '') return null
      const sameName = feeShaped.filter((line) => name(line.description) === wanted || (line.description ?? '').trim().toLowerCase() === wanted)
      target = sameName.length === 1 ? sameName[0]! : null
    }
    if (target === null || used.has(target.id)) return null
    used.add(target.id)
    return target.id
  })
}
