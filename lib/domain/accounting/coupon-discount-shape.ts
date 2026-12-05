/**
 * COUPON DISCOUNTS ON THE DISCOUNT ACCOUNT (the "discount shape" of a sales invoice).
 *
 * Until this switch, the per-line coupon discount of a storefront order reached the ledger as the invoice line's `DiscountAmount`, so it was NETTED into the sales account
 * (200); only the order-level residual went to the discount account (`xero_discount_account`, 220). With the switch ON (and its effective date reached) a coupon line is
 * posted GROSS on the sales account and its coupon discount is a separate negative line on the discount account at the line's own tax type; the tax of the document does
 * not change (lib/connectors/xero/coupon-discount-lines.ts).
 *
 * THE SHAPE IS RECORDED PER INVOICE. The importer stamps `_couponDiscountToAccount: true` on the invoice payload it builds, and that stamp (not the switch as it stands later)
 * decides how the connector posts it, how a held invoice is released, and whether a refund or credit note may be raised against it (PR 2 teaches refunds the new shape; until then
 * they REFUSE). An invoice built before the switch has no stamp and keeps its posted (netted) shape for life, so a credit note against it is unchanged.
 *
 * SCOPE (owner decisions): coupons only (a manual or CSV line discount is never reclassified: only the storefront importer stamps the payload); the existing
 * `xero_discount_account` setting is reused; a line discounted to nothing (a free warranty replacement or giveaway) is not a discount and stays netted; an order using one of
 * EXCLUDED_COUPON_CODES, store credit or a coupon of unknown type stays wholly on the old shape; an order with no coupon behind its line reductions (a hand-edited price) too.
 */

import { roundQuantity, toDecimal } from '@/lib/domain/math/decimal'

export const COUPON_DISCOUNT_SWITCH_KEY = 'xero_coupon_discount_account_enabled'
/** Stamped with the ISO instant when the switch is turned ON (system-switches `stampOnKey`): the effective date. An invoice is built in the new shape only at or after it. */
export const COUPON_DISCOUNT_ENABLED_AT_KEY = 'xero_coupon_discount_account_enabled_at'
/**
 * THE REFUSAL HOOK for the related reclass work: the coupon-discount reclass journals (May to October, 200 to 220) are posted by a tool outside IMS, so IMS holds no state for
 * them. An operator records here, once they are posted and approved in the ledger, that they are; turning the switch ON is refused while this is not `true`
 * (system-switches `requires`), so the new shape cannot double-count discounts the journals also move.
 */
export const COUPON_RECLASS_JOURNALS_POSTED_KEY = 'xero_coupon_reclass_journals_posted'
/** The payload key that records the shape of an invoice. */
export const COUPON_DISCOUNT_PAYLOAD_KEY = '_couponDiscountToAccount'

/** Coupons that are 100% warranty replacements or giveaways: an order using one is never reclassified (the reclass journals leave them out for the same reason). Lower case. */
export const EXCLUDED_COUPON_CODES: readonly string[] = ['warranty100', 'discount100']

type SettingsReader = { setting: { findUnique(args: { where: { key: string } }): Promise<{ value: string } | null> } }

/** Pure: the switch is ON, and its stamped effective instant is a valid date that has been reached. A missing or unreadable stamp is OFF (never guess a date). */
export function couponDiscountShapeEffective(rows: ReadonlyArray<{ key: string; value: string }>, now: Date): boolean {
  const byKey = new Map(rows.map((r) => [r.key, r.value] as const))
  if (byKey.get(COUPON_DISCOUNT_SWITCH_KEY) !== 'true') return false
  const stamp = byKey.get(COUPON_DISCOUNT_ENABLED_AT_KEY)
  if (!stamp) return false
  const at = Date.parse(stamp)
  return Number.isFinite(at) && at <= now.getTime()
}

/** Whether an invoice built NOW takes the new shape. Read once per build, by the importer; the result is stamped on the payload. */
export async function readCouponDiscountShapeEffective(client: SettingsReader, now: Date = new Date()): Promise<boolean> {
  // The switch first: while it is off (the default) nothing else is read.
  const sw = await client.setting.findUnique({ where: { key: COUPON_DISCOUNT_SWITCH_KEY } })
  if (sw?.value !== 'true') return false
  const at = await client.setting.findUnique({ where: { key: COUPON_DISCOUNT_ENABLED_AT_KEY } })
  const rows = [{ key: COUPON_DISCOUNT_SWITCH_KEY, value: sw.value }, ...(at ? [{ key: COUPON_DISCOUNT_ENABLED_AT_KEY, value: at.value }] : [])]
  return couponDiscountShapeEffective(rows, now)
}

/** Pure: does this (posted or queued) invoice payload carry the new shape? Only the exact boolean `true` does. */
export function payloadHasCouponDiscountShape(payload: unknown): boolean {
  return typeof payload === 'object' && payload !== null && (payload as Record<string, unknown>)[COUPON_DISCOUNT_PAYLOAD_KEY] === true
}

/**
 * Pure: may an order take the new shape, from its coupons? Needs at least one genuine coupon and none of: an excluded code, store credit, a coupon of unknown type.
 * `coupons` is the classified coupon list (kind DISCOUNT | STORE_CREDIT | UNKNOWN).
 */
export function couponsAllowDiscountShape(coupons: ReadonlyArray<{ code: string; kind: string }>): boolean {
  if (coupons.length === 0) return false
  for (const c of coupons) {
    if (c.kind !== 'DISCOUNT') return false
    if (EXCLUDED_COUPON_CODES.includes(c.code.trim().toLowerCase())) return false
  }
  return true
}

/**
 * THE ONE RULE for whether a goods line takes the shape, shared by the importer's stamp and the connector's split so they can never disagree: a positive discount (whole pennies, as sent)
 * that leaves something to sell after the line is priced at the 4dp unit Xero keeps (a line discounted to nothing is a free item, not a discount).
 */
export function couponLineTakesDiscountShape(line: { quantity: number; unitAmount: number; discountAmount?: number | null }): boolean {
  if (!line.discountAmount || line.discountAmount <= 0) return false
  const discount = toDecimal(Math.round(line.discountAmount * 100) / 100)
  if (discount.lte(0)) return false
  const unit = roundQuantity(toDecimal(line.unitAmount), 4)
  const gross = roundQuantity(toDecimal(line.quantity).mul(unit), 2)
  return gross.sub(discount).gt(0)
}

type StampedRowReader = {
  accountingSyncLog: { findFirst(args: { where: Record<string, unknown>; select: { id: true } }): Promise<{ id: string } | null> }
}

/**
 * Does ANY invoice document of this order carry the new shape? Read from the order's own stamped SALES_INVOICE rows (queued, in flight or posted; never the row being processed
 * for an update, which is unstamped), not from "the current posted record", so an unreadable or in-flight record cannot make a new-shape order look netted. Fails closed: ANY stamped row counts, whatever its status
 * (the ledger standing of a row is not asked here; a refused or cancelled create that was never rebuilt unstamped keeps the order refused).
 */
export async function orderHasCouponDiscountShapeInvoice(client: StampedRowReader, orderId: string): Promise<boolean> {
  const row = await client.accountingSyncLog.findFirst({
    where: {
      connector: 'xero',
      type: 'SALES_INVOICE',
      referenceType: 'SalesOrder',
      referenceId: orderId,
      payload: { path: [COUPON_DISCOUNT_PAYLOAD_KEY], equals: true },
    },
    select: { id: true },
  })
  return row !== null
}

/** The update guard: null to proceed, else the refusal. An update payload never carries the stamp, so the shape comes from the order's stamped create row. */
export async function couponShapeUpdateGuard(client: StampedRowReader, orderId: string, invoiceNumber: string): Promise<string | null> {
  return (await orderHasCouponDiscountShapeInvoice(client, orderId)) ? couponShapeUpdateRefusal(invoiceNumber) : null
}

/** The refusal a refund or credit note raises against an invoice posted in the new shape, until PR 2 returns the discount on the discount account. Nothing is posted. */
export function couponShapeCreditNoteRefusal(): string {
  return 'This order\'s invoice was posted with its coupon discount on the discount account. IMS cannot yet raise a credit note against such an invoice (the refunded items\' discount would be returned '
    + 'to the sales account instead), so nothing was posted. Credit notes for coupon-discount invoices are not supported yet.'
}

/** The refusal for an update to an invoice posted in the new shape (the rebuilt document would change its shape in the ledger). Nothing is sent. */
export function couponShapeUpdateRefusal(invoiceNumber: string): string {
  return `Sales invoice ${invoiceNumber} was posted with its coupon discount on the discount account, and an update would rebuild it with the discount netted into sales. `
    + 'Nothing was sent. Updates to coupon-discount invoices are not supported yet.'
}
