/**
 * THE ORIGIN OF EACH STORE-CREDIT COUPON ON A WOOCOMMERCE ORDER, gathered at import (store-credit settlement, lib/domain/accounting/store-credit-settlement.ts).
 *
 * Smart Coupons CONSUMES store-credit coupons, so the evidence of where a credit came from has to be read while it is still there and recorded on the invoice payload:
 * the order's coupon item first (it carries a stamp once an origin was established), then the coupon post itself, and only when neither says, UNKNOWN. A coupon that
 * cannot be read is never assumed issued. The coupon read is one GET per credit coupon whose origin the order item does not already settle, and only while the switch is on.
 */

import { addMoney, type Decimal } from '@/lib/domain/math/decimal'
import {
  buildSettlementPlan,
  decideCreditOrigin,
  type CreditMeta,
  type CreditOriginDecision,
  type StoreCreditSettlementPlan,
} from '@/lib/domain/accounting/store-credit-settlement'

import { classifyWcCouponLines } from './coupon-classification'
import type { WcCouponLine, WcFeeLine, WcMeta } from './types'

export type CouponPostReader = (couponId: number) => Promise<{ kind: 'found'; meta: CreditMeta } | { kind: 'gone' } | { kind: 'unreadable' }>

/** The coupon id WooCommerce wrote in the coupon item's `coupon_info` ([id, code, discount_type, amount]), or null. */
export function couponIdOfLine(line: Pick<WcCouponLine, 'meta_data'>): number | null {
  for (const m of (line.meta_data ?? []).filter((x) => x.key === 'coupon_info')) {
    let value: unknown = m.value
    if (typeof value === 'string') {
      try { value = JSON.parse(value) } catch { continue }
    }
    if (Array.isArray(value)) {
      const id = Number(value[0])
      if (Number.isSafeInteger(id) && id > 0) return id
    }
  }
  return null
}

/** The coupon post reader the importer uses: REST v3 `/coupons/<id>`. A 404 is "gone"; any other failure is unreadable (a retry reads it again). */
export function wcCouponPostReader(fetcher: (path: string) => Promise<{ data: unknown; error?: string }>): CouponPostReader {
  return async (couponId) => {
    const { data, error } = await fetcher(`/coupons/${couponId}`)
    if (error !== undefined) return /\b404\b/.test(error) ? { kind: 'gone' } : { kind: 'unreadable' }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return { kind: 'unreadable' }
    const meta = (data as { meta_data?: unknown }).meta_data
    if (!Array.isArray(meta)) return { kind: 'unreadable' }
    return { kind: 'found', meta: meta as CreditMeta }
  }
}

/** The settlement plan of an order: one entry per store-credit coupon line, with its gross credit and its origin. Null when the order has no store-credit line. */
export async function buildWcStoreCreditSettlementPlan(
  order: { coupon_lines?: WcCouponLine[]; meta_data?: WcMeta[]; fee_lines?: WcFeeLine[] },
  readCouponPost: CouponPostReader,
): Promise<StoreCreditSettlementPlan | null> {
  const lines = order.coupon_lines ?? []
  const classified = classifyWcCouponLines(lines, order.meta_data, order.fee_lines)
  const entries: Array<{ code: string; gross: Decimal; decision: CreditOriginDecision }> = []
  for (let i = 0; i < classified.lines.length; i++) {
    const c = classified.lines[i]
    if (c.kind !== 'STORE_CREDIT') continue
    const itemMeta = (lines[i]?.meta_data ?? []) as CreditMeta
    // The order item settles it when it carries a stamp: no WooCommerce read is needed.
    let decision = decideCreditOrigin({ itemMeta, couponPost: null })
    if (decision.origin === 'unknown') {
      const couponId = couponIdOfLine(lines[i] ?? {})
      if (couponId !== null) {
        const read = await readCouponPost(couponId)
        decision = decideCreditOrigin({ itemMeta, couponPost: read.kind === 'found' ? { meta: read.meta } : read.kind === 'gone' ? 'gone' : null })
      }
    }
    entries.push({ code: c.code, gross: addMoney(c.net, c.tax), decision })
  }
  if (entries.length === 0) return null
  return buildSettlementPlan(entries)
}
