/**
 * WARRANTY REPLACEMENT ORDERS (an order whose discount comes from a warranty coupon is a replacement, not a sale).
 *
 * Two settings, both empty/off by default so nothing changes until the owner sets them:
 *   - `xero_warranty_coupon_codes`  comma/space/semicolon separated coupon codes, matched case-insensitively. Empty = the feature is off.
 *   - `xero_warranty_cost_account`  the account the dispatch cost of a warranty line is debited to instead of COGS (default 360, Support & Warranty).
 *
 * WHICH LINE IS A WARRANTY LINE. IMS stores each line's own coupon discount (`SalesOrderLine.couponDiscountAmount`), but not WHICH coupon gave it, so a line is a warranty line when
 * the order carries a configured warranty coupon AND the line is a goods line discounted to nothing (its coupon discount covers its whole gross value). A paid line on the same
 * order (even one discounted by another coupon) is never a warranty line. The decision is stamped on the line at import (`warrantyReplacement`) so the dispatch journal and a later
 * return read the stamp, never the settings as they stand later.
 *
 * WHAT IT CHANGES. The sales invoice keeps the line at zero value on the sales account (never grossed up, no discount line, never reclassified to the discount account); the
 * dispatch cost of the line is debited to the warranty account instead of COGS; a return of the line credits the warranty account instead of COGS.
 */

import { roundQuantity, toDecimal } from '@/lib/domain/math/decimal'

export const WARRANTY_COUPON_CODES_KEY = 'xero_warranty_coupon_codes'
export const WARRANTY_COST_ACCOUNT_KEY = 'xero_warranty_cost_account'
export const WARRANTY_COST_ACCOUNT_DEFAULT = '360'

/** Pure: the configured codes, trimmed and lower-cased, de-duplicated. */
export function parseWarrantyCouponCodes(raw: string | null | undefined): string[] {
  if (!raw) return []
  return [...new Set(raw.split(/[\s,;]+/).map((c) => c.trim().toLowerCase()).filter((c) => c.length > 0))]
}

/** Pure: the account warranty cost is booked to; a blank setting falls back to the default. */
export function resolveWarrantyCostAccount(raw: string | null | undefined): string {
  const v = (raw ?? '').trim()
  return v || WARRANTY_COST_ACCOUNT_DEFAULT
}

/** Pure: does any coupon on the order match a configured warranty code (case-insensitive)? */
export function orderHasWarrantyCoupon(couponCodes: ReadonlyArray<string>, warrantyCodes: ReadonlyArray<string>): boolean {
  if (warrantyCodes.length === 0) return false
  const set = new Set(warrantyCodes.map((c) => c.trim().toLowerCase()))
  return couponCodes.some((c) => set.has(c.trim().toLowerCase()))
}

/**
 * Pure: is this goods line fully discounted by its coupon? Gross = qty x unit price (as the invoice prices it, 4dp unit, 2dp line), discount = the line's coupon discount.
 * A zero-priced line, or one with any value left after the discount, is not.
 */
export function lineIsFullyCouponDiscounted(line: { qty: number; unitPriceForeign: number; discountAmount: number; couponDiscountAmount?: number | null }): boolean {
  const unit = roundQuantity(toDecimal(line.unitPriceForeign), 4)
  const gross = roundQuantity(toDecimal(line.qty).mul(unit), 2)
  if (!gross.gt(0)) return false
  const coupon = line.couponDiscountAmount === undefined || line.couponDiscountAmount === null ? line.discountAmount : Math.min(line.discountAmount, line.couponDiscountAmount)
  const discount = roundQuantity(toDecimal(Math.round(coupon * 100) / 100), 2)
  return !gross.sub(discount).gt(0)
}

type SettingsReader = { setting: { findUnique(args: { where: { key: string } }): Promise<{ value: string } | null> } }

/** Reads both settings. The codes first: with none configured (the default) the account is never read. */
export async function readWarrantySettings(client: SettingsReader): Promise<{ codes: string[]; account: string }> {
  const codesRow = await client.setting.findUnique({ where: { key: WARRANTY_COUPON_CODES_KEY } })
  const codes = parseWarrantyCouponCodes(codesRow?.value)
  if (codes.length === 0) return { codes, account: WARRANTY_COST_ACCOUNT_DEFAULT }
  const accountRow = await client.setting.findUnique({ where: { key: WARRANTY_COST_ACCOUNT_KEY } })
  return { codes, account: resolveWarrantyCostAccount(accountRow?.value) }
}

/**
 * Pure: the warranty part of a set of cost snapshots. `lines` pairs each line's warranty stamp with its cost (any consistent unit); returns [warrantyCost, totalCost],
 * the warranty cost never above the total.
 */
export function splitWarrantyCost(lines: ReadonlyArray<{ warranty: boolean; cost: number }>): { warranty: number; total: number } {
  let warranty = 0
  let total = 0
  for (const l of lines) {
    total += l.cost
    if (l.warranty) warranty += l.cost
  }
  return { warranty: Math.min(warranty, total), total }
}

/**
 * Pure: the part of a shipment's COGS that belongs to warranty lines, rounded to the pennies the journal posts and never above the shipment's COGS.
 * Each line carries its own cost from the shipment's cost snapshots. A shipment whose lines carry no snapshot cost at all (only the stored batch amount is known) is split by quantity.
 */
export function warrantyCostOfShipment(totalCogs: number, lines: ReadonlyArray<{ warranty: boolean; cost: number; qty: number }>): number {
  if (!lines.some((l) => l.warranty) || !(totalCogs > 0)) return 0
  const costed = lines.reduce((sum, l) => sum + l.cost, 0)
  let warranty: number
  if (costed > 0) {
    warranty = lines.reduce((sum, l) => sum + (l.warranty ? l.cost : 0), 0)
  } else {
    const qty = lines.reduce((sum, l) => sum + l.qty, 0)
    warranty = qty > 0 ? totalCogs * (lines.reduce((sum, l) => sum + (l.warranty ? l.qty : 0), 0) / qty) : 0
  }
  return Math.min(Math.round(warranty * 100) / 100, totalCogs)
}

/**
 * THE ONE RULE for a storefront line's warranty stamp, shared by the importer and the unpaid-order rewrite: a configured warranty coupon on the order, a goods line (not a fee),
 * and the line discounted to nothing by its coupon.
 */
export function deriveWarrantyStamp(p: { orderHasWarrantyCoupon: boolean; isFeeLine?: boolean; qty: number; unitPriceForeign: number; discountAmount: number }): boolean {
  return p.orderHasWarrantyCoupon && p.isFeeLine !== true && lineIsFullyCouponDiscounted({ qty: p.qty, unitPriceForeign: p.unitPriceForeign, discountAmount: p.discountAmount, couponDiscountAmount: p.discountAmount })
}

/** Pure: does a line KEEP its warranty stamp after an edit? Only while it is still discounted to nothing by its coupon (an edit that charges for it clears the stamp). */
export function warrantyStampAfterEdit(p: { wasWarranty: boolean; qty: number; unitPriceForeign: number; discountAmount: number; couponDiscountAmount: number }): boolean {
  return p.wasWarranty && lineIsFullyCouponDiscounted({ qty: p.qty, unitPriceForeign: p.unitPriceForeign, discountAmount: p.discountAmount, couponDiscountAmount: p.couponDiscountAmount })
}
