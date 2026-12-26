/**
 * COUPON DISCOUNTS ON THE DISCOUNT ACCOUNT (the "discount shape" of a sales invoice).
 *
 * Until this switch, the per-line coupon discount of a storefront order reached the ledger as the invoice line's `DiscountAmount`, so it was NETTED into the sales account
 * (200); only the order-level residual went to the discount account (`xero_discount_account`, 220). With the switch ON (and its effective date reached) a coupon line is
 * posted GROSS on the sales account and its coupon discount is a separate negative line on the discount account at the line's own tax type; the tax of the document does
 * not change (lib/connectors/xero/coupon-discount-lines.ts).
 *
 * THE SHAPE IS RECORDED PER INVOICE. The importer (and, for a webshop order, the first queueing of its invoice) stamps `_couponDiscountToAccount: true` on the invoice payload it builds, and that stamp (not the switch as it stands later)
 * decides how the connector posts it, how a held invoice is released, and whether a refund or credit note may be raised against it (refunds, credit notes, chargebacks and invoice updates all take the shape of the invoice they act on, see below). An invoice built before the switch has no stamp and keeps its posted (netted) shape for life, so a credit note against it is unchanged.
 *
 * SCOPE (owner decisions): coupons only (a manual or CSV line discount is never reclassified: only the storefront importer and a webshop order's invoice are stamped); the existing
 * `xero_discount_account` setting is reused; a line discounted to nothing (a free warranty replacement or giveaway) is not a discount and stays netted; an order using one of
 * EXCLUDED_COUPON_CODES, store credit or a coupon of unknown type stays wholly on the old shape; an order with no coupon behind its line reductions (a hand-edited price) too.
 */

import type { db } from '@/lib/db'
import { ledgerStanding, LEDGER_STANDING_SELECT } from '@/lib/domain/accounting/ledger-standing'
import { heldSalesInvoiceQueueWhere } from '@/lib/connectors/woocommerce/sync/held-sales-invoice'
import { roundQuantity, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'

export const COUPON_DISCOUNT_SWITCH_KEY = 'xero_coupon_discount_account_enabled'
/** Stamped with the ISO instant when the switch is turned ON (system-switches `stampOnKey`): the effective date. An invoice is built in the new shape only at or after it. */
export const COUPON_DISCOUNT_ENABLED_AT_KEY = 'xero_coupon_discount_account_enabled_at'
/**
 * THE REFUSAL HOOK for the related reclass work: the coupon-discount reclass journals (May to October, 200 to 220) are posted by a tool outside IMS, so IMS holds no state for
 * them. An operator records here, once they are posted and approved in the ledger, that they are; turning the switch ON is refused while this is not `true`
 * (system-switches `requires`), so the new shape cannot double-count discounts the journals also move.
 */
export const COUPON_RECLASS_JOURNALS_POSTED_KEY = 'xero_coupon_reclass_journals_posted'
/**
 * THE SECOND REFUSAL HOOK: the operator's attestation that the Xero DEMO-ORGANISATION CHECKS were run and passed, so the new shape is proven before it touches the live ledger. Turning the
 * switch ON is refused while this is not `true` (system-switches `requires`), and it cannot be withdrawn while the switch is on. It attests that, on the demo organisation: (1) Xero honours
 * an explicit TaxAmount on a sales-invoice line AND on a credit-note line, on one VAT-inclusive and one VAT-exclusive document, and the returned Total and TotalTax equal the netted
 * document's (a partial and a full refund of a new-shape invoice included); (2) a foreign-currency invoice and credit note at 20% keep the base-currency VAT per tax type and the 200/220
 * split to the penny (or the shape has been limited to base-currency documents); (3) the Discounts Given account in `xero_discount_account` is the intended one (220).
 */
export const COUPON_DEMO_CHECKS_PASSED_KEY = 'xero_coupon_demo_checks_passed'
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
export function couponsAllowDiscountShape(coupons: ReadonlyArray<{ code: string; kind: string }>, warrantyCodes: ReadonlyArray<string> = []): boolean {
  if (coupons.length === 0) return false
  for (const c of coupons) {
    if (c.kind !== 'DISCOUNT') return false
    const code = c.code.trim().toLowerCase()
    // The configured warranty coupons are excluded like the built-in ones: a warranty replacement is never a discount.
    if (EXCLUDED_COUPON_CODES.includes(code) || warrantyCodes.includes(code)) return false
  }
  return true
}

/**
 * THE ONE RULE for whether a goods line takes the shape, shared by the importer's stamp and the connector's split so they can never disagree: a positive discount (whole pennies, as sent)
 * that leaves something to sell after the line is priced at the 4dp unit Xero keeps (a line discounted to nothing is a free item, not a discount).
 */
export function couponLineTakesDiscountShape(line: { quantity: number; unitAmount: number; discountAmount?: number | null; couponDiscountAmount?: number | null }): boolean {
  if (!line.discountAmount || line.discountAmount <= 0) return false
  const discount = toDecimal(Math.round(line.discountAmount * 100) / 100)
  if (discount.lte(0)) return false
  const unit = roundQuantity(toDecimal(line.unitAmount), 4)
  const gross = roundQuantity(toDecimal(line.quantity).mul(unit), 2)
  if (!gross.sub(discount).gt(0)) return false
  // The coupon-attributed part, when the line records one (an update of an invoice whose line carries a discount added by hand): nothing to move when it is nothing.
  if (line.couponDiscountAmount === undefined || line.couponDiscountAmount === null) return true
  return Math.round(line.couponDiscountAmount * 100) > 0
}

/**
 * THE ONE RULE for whether an order's invoice is built in the new shape, for the importer's and for a webshop order's first: the switch is effective, a
 * discount account is mapped, no store credit paid part of the order, every coupon on it is a genuine one (`couponsAllowDiscountShape`) and at least
 * one line is actually discounted.
 */
export function orderTakesCouponDiscountShape(order: {
  effective: boolean | undefined
  discountAccount: string | null | undefined
  hasStoreCredit: boolean
  coupons: ReadonlyArray<{ code: string; kind: string }>
  warrantyCodes: ReadonlyArray<string>
  lines: ReadonlyArray<Parameters<typeof couponLineTakesDiscountShape>[0]>
}): boolean {
  return order.effective === true
    && !!order.discountAccount
    && !order.hasStoreCredit
    && couponsAllowDiscountShape(order.coupons, order.warrantyCodes)
    && order.lines.some(couponLineTakesDiscountShape)
}

/**
 * The part of a line's discount the shape moves to the discount account, in whole pennies: the whole discount, or (a line that records the part that came from a coupon) that part,
 * never more than the discount itself. Zero when the line does not take the shape. A discount an operator added by hand stays in the remainder, netted into the goods line.
 */
export function couponSplitAmount(line: { quantity: number; unitAmount: number; discountAmount?: number | null; couponDiscountAmount?: number | null }): Decimal {
  if (!couponLineTakesDiscountShape(line)) return toDecimal(0)
  const discount = toDecimal(Math.round((line.discountAmount ?? 0) * 100) / 100)
  if (line.couponDiscountAmount === undefined || line.couponDiscountAmount === null) return discount
  const coupon = toDecimal(Math.round(line.couponDiscountAmount * 100) / 100)
  return coupon.lt(discount) ? coupon : discount
}

/**
 * The coupon part to store on a line whose discount an edit just set: it can only shrink with the discount, never outgrow it (a coupon that is gone leaves 0, so a later hand discount is not taken for it).
 * Returns `undefined` for "leave the column as it is": a row written before the column existed (NULL, "all of it is the coupon's") whose discount is still there, or a coupon already within the discount.
 */
export function clampCouponDiscountAmount(stored: { toString(): string } | number | string | null | undefined, newDiscount: number | null | undefined): number | undefined {
  const discount = Math.max(0, Number(newDiscount ?? 0))
  if (stored === null || stored === undefined) return discount > 0 ? undefined : 0
  const coupon = Number(stored)
  return coupon > discount ? discount : undefined
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// THE SHAPE OF AN ORDER'S INVOICE, AS IT STANDS (refunds, credit notes, chargebacks and updates all act on it).
//
// Read from the order's own SALES_INVOICE create rows and from its HELD invoice (a hold lives in shoppingSyncLog, not accountingSyncLog, until it is released), never from the switch as it
// stands later and never from "the current posted record" (which reads as null while an update is in flight or when nothing has posted yet).
//
// WHICH ROWS COUNT (the resolution of a cancelled, superseded or never-posted stamped create): a create row that PROVABLY never reached the ledger, a shadow IMS did not send, a row an
// operator settled as NOT posted, and a CANCELLED row that names no ledger document are all abandoned work and are IGNORED; everything else (posted, in flight, failed-but-possibly-sent,
// or a document an operator asserted) is the invoice, or will be. So a stamped create that was refused or cancelled and then rebuilt netted does not block the order for ever, and an
// operator can always clear a stuck one by settling its row as not posted in the sync inbox. Rows that remain and DISAGREE (a stamped and an unstamped invoice may both stand) are NOT
// guessed at: the order is `unresolved`, the refund, credit note or update is refused and parked, and the message names the rows.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

type ShapeRowReader = Pick<typeof db, 'accountingSyncLog' | 'shoppingSyncLog'>

/** Whether an invoice create row is abandoned work, which does not decide the order's shape (see "WHICH ROWS COUNT" above). */
export function isAbandonedInvoiceRow(row: Parameters<typeof ledgerStanding>[0]): boolean {
  const state = ledgerStanding(row)
  // Never stood in the ledger, or an operator settled it as not posted.
  if (state === 'PROVEN_NOT_POSTED' || state === 'SHADOW_NOT_SENT_BY_IMS' || state === 'ASSERTED_NOT_POSTED') return true
  // Cancelled, and it names no document: superseded or abandoned.
  return row.status === 'CANCELLED' && (row.externalTransactionId ?? '').trim() === ''
}

export type OrderCouponShape =
  /** The order's invoice (posted, queued or held) is in the new shape; `discountAccountCode` is the account it posts its coupon discount on. */
  | { shape: 'new'; discountAccountCode: string }
  /** No stamped invoice stands: the order keeps the netted shape (a pre-switch invoice, or no invoice yet). */
  | { shape: 'netted' }
  /** The order's invoice rows disagree or cannot be read: nothing may be raised against it until a person settles the rows named in `reason`. */
  | { shape: 'unresolved'; reason: string }

const STAMPED_CREATE_WHERE = (orderId: string) => ({
  connector: 'xero', type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: orderId,
} as const)
/** The order's HELD sales invoice(s): the family's own predicate (lib/connectors/woocommerce/sync/held-sales-invoice.ts), narrowed to the order. */
const heldWhere = (orderId: string) => heldSalesInvoiceQueueWhere({ salesOrderId: orderId })

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The shape of an order's invoice. Two cheap reads decide an order that has never carried a stamp (the whole of today's traffic, and everything while the switch is off); only an order with a
 * stamped invoice row or a stamped hold is walked.
 */
export async function resolveOrderCouponShape(client: ShapeRowReader, orderId: string): Promise<OrderCouponShape> {
  const stampedRow = await client.accountingSyncLog.findFirst({
    where: { ...STAMPED_CREATE_WHERE(orderId), payload: { path: [COUPON_DISCOUNT_PAYLOAD_KEY], equals: true } },
    select: { id: true },
  })
  const stampedHold = await client.shoppingSyncLog.findFirst({
    where: { ...heldWhere(orderId), payload: { path: ['accountingPayload', COUPON_DISCOUNT_PAYLOAD_KEY], equals: true } },
    select: { id: true },
  })
  if (stampedRow === null && stampedHold === null) return { shape: 'netted' }

  const rows = await client.accountingSyncLog.findMany({
    where: STAMPED_CREATE_WHERE(orderId),
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, ...LEDGER_STANDING_SELECT, payload: true },
    take: 50,
  })
  const holds = await client.shoppingSyncLog.findMany({ where: heldWhere(orderId), select: { id: true, payload: true }, take: 10 })

  const standing: Array<{ id: string; stamped: boolean; account: string | null; where: string }> = []
  for (const row of rows) {
    const asLedger = { status: row.status, externalTransactionId: row.externalTransactionId, abandonedBeforeRemoteCall: row.abandonedBeforeRemoteCall, settlementBasis: row.settlementBasis }
    if (isAbandonedInvoiceRow(asLedger)) continue
    const payload = isRecord(row.payload) ? row.payload : {}
    const account = typeof payload.discountAccountCode === 'string' && payload.discountAccountCode.trim() !== '' ? payload.discountAccountCode.trim() : null
    standing.push({ id: row.id, stamped: payloadHasCouponDiscountShape(payload), account, where: `sync row ${row.id} (${asLedger.status})` })
  }
  for (const hold of holds) {
    const payload = isRecord(hold.payload) && isRecord(hold.payload.accountingPayload) ? hold.payload.accountingPayload : {}
    const account = typeof payload.discountAccountCode === 'string' && payload.discountAccountCode.trim() !== '' ? payload.discountAccountCode.trim() : null
    standing.push({ id: hold.id, stamped: payloadHasCouponDiscountShape(payload), account, where: `held invoice ${hold.id}` })
  }
  const stamped = standing.filter((e) => e.stamped)
  const unstamped = standing.filter((e) => !e.stamped)
  if (stamped.length === 0) return { shape: 'netted' }
  if (unstamped.length > 0) {
    return {
      shape: 'unresolved',
      reason: `the order has an invoice built with its coupon discount on the discount account (${stamped.map((e) => e.where).join(', ')}) and another built with it netted (${unstamped.map((e) => e.where).join(', ')}), and IMS cannot tell which stands in the ledger. `
        + 'Settle the one that did not post as not posted in the sync inbox (or cancel it), then retry.',
    }
  }
  const accounts = new Set(stamped.map((e) => e.account))
  const account = [...accounts][0]
  if (accounts.size !== 1 || !account) {
    return { shape: 'unresolved', reason: 'the order’s coupon-discount invoice does not state (one) discount account, so the account its discount returns to cannot be established.' }
  }
  return { shape: 'new', discountAccountCode: account }
}

/** The sentence a refund, credit note or update is refused with while the order's invoice shape is unresolved. */
export function couponShapeUnresolvedRefusal(what: string, reason: string): string {
  return `${what} was not raised: ${reason} Nothing was posted.`
}

/**
 * THE POSTER'S CHECK (credit notes and invoice updates): the document in hand must be of the shape the order's invoice has, or it is refused and nothing is sent. A credit note or update built
 * before the shape was known (an invoice held, or still queued when it was built) and one built unstamped against a stamped invoice both end here, so a mismatched document can never post.
 * `payload` is the document's own payload: it carries the stamp when it was built in the new shape, and the discount account it returns the discount to.
 */
export async function couponShapePostingRefusal(
  client: ShapeRowReader,
  input: { orderId: string; payload: unknown; what: string },
): Promise<string | null> {
  return (await couponShapePostingCheck(client, input))?.refusal ?? null
}

/** As `couponShapePostingRefusal`, with whether the refusal is a MISMATCH of shape or account (`rebuildable`: true) rather than an order whose invoice rows disagree. Nothing is rebuilt or retired automatically either way. */
export async function couponShapePostingCheck(
  client: ShapeRowReader,
  input: { orderId: string; payload: unknown; what: string },
): Promise<{ refusal: string; rebuildable: boolean } | null> {
  const stampedPayload = payloadHasCouponDiscountShape(input.payload)
  const resolved = await resolveOrderCouponShape(client, input.orderId)
  if (resolved.shape === 'unresolved') return { refusal: couponShapeUnresolvedRefusal(input.what, resolved.reason), rebuildable: false }
  if (resolved.shape === 'new' && !stampedPayload) {
    return { refusal: `${input.what} was built with the coupon discount netted into sales, but the order\u2019s invoice carries it on the discount account (${resolved.discountAccountCode}). Nothing was sent.`, rebuildable: true }
  }
  if (resolved.shape === 'netted' && stampedPayload) {
    return { refusal: `${input.what} was built for an invoice with its coupon discount on the discount account, but the order\u2019s invoice does not carry it. Nothing was sent.`, rebuildable: true }
  }
  if (resolved.shape === 'new' && stampedPayload) {
    const account = isRecord(input.payload) && typeof input.payload.discountAccountCode === 'string' ? input.payload.discountAccountCode.trim() : ''
    if (account !== resolved.discountAccountCode) {
      return { refusal: `${input.what} would return the coupon discount to account ${account || '(none)'}, but the order\u2019s invoice posted it to ${resolved.discountAccountCode}. Nothing was sent.`, rebuildable: true }
    }
  }
  return null
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// THE REFUNDED ITEMS' SHARE OF THE COUPON DISCOUNT (owner decision: proportional, on the discount account, at the line's own tax type).
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

const money = (value: Decimal): Decimal => roundQuantity(value, 2)

/** The net a credit-note line is posted at: quantity (1 for an amount-only line) x the unit price Xero keeps (4dp), to the penny. The one definition the share and the credit note's own lines both use. */
export function postedCreditNoteLineNet(line: { quantity: number; unitAmount: number }): Decimal {
  return money(toDecimal(line.quantity).mul(roundQuantity(toDecimal(line.unitAmount), 4)))
}

/**
 * The coupon discount a refund of `refunding` (the net the credit note line posts, after the discount) hands back for one order line, given the net already refunded for the line before it.
 *
 * Proportional to the line's net: the share of the cumulative refunded net, taken as a running total rounded to the penny, so refunds that sum to the whole line hand back EXACTLY the line's
 * discount (no penny is lost or invented) and the order of the refunds never matters to the total. A refund that brings the line to within a penny of fully refunded takes the rest of the
 * discount (a base/foreign conversion can leave a line a penny short of its stored net). Zero for a line that took no discount shape on the invoice (a free item, no discount). Pure.
 */
export function couponRefundShare(input: {
  quantity: number
  unitAmount: number
  discountAmount: number
  /** The part of `discountAmount` that came from a coupon (a line recording it); absent = all of it. Only this part is handed back. */
  couponDiscountAmount?: number | null
  /** The net of this order line already refunded by earlier credit notes (and earlier lines of this refund). */
  refundedBefore: DecimalInput
  /** The net this credit note line posts. */
  refunding: DecimalInput
  /**
   * The coupon discount the earlier credit notes of the line ACTUALLY handed back (their stored shares). When given, the share is the running total up to this refund less what was returned
   * (never more than what is left), so a deleted earlier refund cannot move it and the shares still sum to exactly the line's coupon discount. Absent = the running total before this refund.
   */
  returnedBefore?: DecimalInput
}): Decimal {
  const coupon = couponSplitAmount({ quantity: input.quantity, unitAmount: input.unitAmount, discountAmount: input.discountAmount, couponDiscountAmount: input.couponDiscountAmount })
  if (coupon.lte(0)) return toDecimal(0)
  const discount = toDecimal(Math.round(input.discountAmount * 100) / 100)
  const gross = postedCreditNoteLineNet({ quantity: input.quantity, unitAmount: input.unitAmount })
  const lineNet = gross.sub(discount)
  const cumulative = (refunded: Decimal): Decimal => {
    if (refunded.lte(0)) return toDecimal(0)
    if (refunded.gte(lineNet.sub('0.01'))) return coupon
    return money(coupon.mul(refunded).div(lineNet))
  }
  const before = toDecimal(input.refundedBefore)
  const returned = input.returnedBefore === undefined ? cumulative(before) : toDecimal(input.returnedBefore)
  const share = cumulative(before.add(toDecimal(input.refunding))).sub(returned)
  const left = coupon.sub(returned)
  const capped = share.gt(left) ? left : share
  return capped.lt(0) ? toDecimal(0) : capped
}
