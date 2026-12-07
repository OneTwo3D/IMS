/**
 * STORE CREDIT IS SETTLED, NOT REFUSED (behind `xero_store_credit_settlement_enabled`, default off).
 *
 * The importer keeps Smart Coupons store credit out of the discount, so the sales invoice states the FULL goods value with its normal VAT and the
 * WooCommerce order total is what the customer paid in cash. What settles the difference is decided PER CREDIT COUPON LINE, by where that credit came from:
 *
 *   refund   credit that a refund issued (the store-credit refund plugin stamps `_o3d_origin_refund_id` on the coupon and `_o3d_credit_refund` on the order's
 *            coupon item): the refund already raised credit note `SC-<refund id>` against the original sale, so that note is ALLOCATED to the invoice for the
 *            gross credit REDEEMED ON THIS ORDER, and never more: a note redeemed in parts is normal, the rest of it stays open. A same-currency shortfall of at most 0.01
 *            (rounding) is absorbed. No liability line. If the note cannot be allocated (missing, not approved, another currency or contact, too little credit left) the credit is booked
 *            on the issued-credit account as a marked No-VAT negative line AND an operator-visible review item is raised.
 *   issued   credit with no refund behind it (goodwill, a manual grant): one marked No-VAT negative line on the issued-credit account (813).
 *   sold     a gift card someone paid for: one marked No-VAT negative line on the gift-card account (816).
 *   unknown  the origin cannot be established: the invoice is REFUSED and NOTHING IS SENT.
 *
 * The cash payment is registered for the WooCommerce order total only; no Xero payment is ever posted to 813 or 816.
 *
 * THE INVARIANTS (each was a real defect found in the storefront plugin this reproduces): one marked line per liability account (credits of one kind are
 * summed into it); the two liability accounts are different accounts; the line is marked, so an unmarked line on the account cannot pass for it; every
 * line is built from its own entry's origin, never from the order as a whole.
 *
 * This module is pure (no database, no network) except for the switch reader. The origin EVIDENCE is gathered by the importer (it needs WooCommerce reads),
 * recorded in the invoice payload under `STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY`, and used by the poster.
 */

import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { addMoney, currencyMinorUnits, roundMoney, toDecimal, type Decimal } from '@/lib/domain/math/decimal'

export const STORE_CREDIT_SETTLEMENT_SWITCH_KEY = 'xero_store_credit_settlement_enabled'
/** Account role setting: the issued-credit liability ("Customer Credits", 813 in the OneTwo3D chart). */
export const STORE_CREDIT_ISSUED_ACCOUNT_KEY = 'xero_store_credit_issued_account'
/** Account role setting: the sold-gift-card liability ("Gift Card Sales", 816 in the OneTwo3D chart). */
export const STORE_CREDIT_SOLD_ACCOUNT_KEY = 'xero_store_credit_sold_account'

/** The key under which the importer records the settlement plan on the invoice payload. */
export const STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY = '_storeCreditSettlement'

/** Reserved marker in the description of every line this module writes: the only thing that makes a liability line ours. */
export const STORE_CREDIT_LINE_MARKER = '[o3d-store-credit]'
/** The sales no-tax line kind of the lines above (lib/domain/accounting/sales-document-tax-types.ts). */
export const STORE_CREDIT_NO_TAX_KIND = 'store-credit-no-tax' as const

/** ActivityLog actions written once a posted store-credit invoice's credit has been dealt with: all allocated, or fallen back to the 813 line, or failed (the last two also raise an Exceptions row). A posted credit invoice with a refund credit and none of them is one whose allocation was lost (the worker died between the post and the allocation): the nightly check raises it. */
export const STORE_CREDIT_ALLOCATED_ACTION = 'xero_store_credit_allocated'
export const STORE_CREDIT_FALLBACK_ACTION = 'xero_store_credit_fallback_line'
export const STORE_CREDIT_ALLOCATION_FAILED_ACTION = 'xero_store_credit_allocation_failed'

/** Credit notes the refund plugin's credit comes from are numbered like this (lib/domain/sales/refund-cn-parity.ts). */
export const STORE_CREDIT_NOTE_NUMBER_PREFIX = 'SC-'
export function storeCreditNoteNumber(refundId: number | string): string {
  return `${STORE_CREDIT_NOTE_NUMBER_PREFIX}${refundId}`
}

/** The most a credit note may hold LESS than the credit redeemed and still be allocated (a rounding penny). Anything larger falls back to the 813 line and a review item. */
export const STORE_CREDIT_ROUNDING_TOLERANCE = toDecimal('0.01')

type SettingReader = { setting: { findUnique(args: { where: { key: string } }): Promise<{ value: string } | null> } }

/** ON only for the exact string `true`, like every system switch. */
export async function isStoreCreditSettlementEnabled(client: SettingReader): Promise<boolean> {
  const row = await client.setting.findUnique({ where: { key: STORE_CREDIT_SETTLEMENT_SWITCH_KEY } })
  return row?.value === 'true'
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Origin evidence
// ---------------------------------------------------------------------------------------------------------------------------------------

export type CreditMeta = ReadonlyArray<{ key?: unknown; value?: unknown }>

/** Meta keys Smart Coupons has used to link a generated coupon to the order that bought it (the key changed across plugin versions). */
export const SOLD_LINKAGE_META_KEYS: readonly string[] = ['generated_from_order_id', 'sc_generated_from_order', '_sc_order_id', 'wc_sc_generated_from_order']

/**
 * Meta Smart Coupons writes on a credit CREATED directly (coupon editor, bulk generate), and the explicit no-refund marker. Never on a gift card sold on an order.
 * `_o3d_origin_order_id` is deliberately NOT here: the refund plugin writes it beside `_o3d_origin_refund_id`, so on its own it means a refund credit whose refund link is missing, which is not evidence of issued credit.
 */
export const ISSUED_MARKER_META_KEYS: readonly string[] = ['auto_generate_coupon', 'sc_coupon_validity', 'sc_is_visible_storewide', '_o3d_origin_none']

/** The refund that created the credit, on the coupon post and stamped on the order's coupon item. */
export const COUPON_ORIGIN_REFUND_META_KEY = '_o3d_origin_refund_id'
export const ITEM_CREDIT_REFUND_META_KEY = '_o3d_credit_refund'
/** An origin recorded on the order's coupon item while the coupon still existed: `sold` or `issued`. */
export const ITEM_CREDIT_ORIGIN_META_KEY = '_o3d_credit_origin'

/** What the importer could read about one store-credit coupon line. `couponPost`: null = not looked up / unreadable; 'gone' = WooCommerce says it no longer exists. */
export type CreditOriginEvidence = {
  itemMeta: CreditMeta
  couponPost: { meta: CreditMeta } | 'gone' | null
}

export type CreditOriginDecision =
  | { origin: 'refund'; refundId: number }
  | { origin: 'issued' }
  | { origin: 'sold' }
  | { origin: 'unknown'; why: string }

function metaValues(meta: CreditMeta, key: string): unknown[] {
  return meta.filter((m) => m.key === key).map((m) => m.value)
}
function firstMeta(meta: CreditMeta, key: string): unknown {
  return metaValues(meta, key)[0]
}

/** A positive whole number written as digits (string or number), or null: '0', '', junk, fractions and negatives are not evidence of anything. */
export function positiveWholeNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!/^[1-9]\d{0,14}$/.test(trimmed)) return null
  return Number(trimmed)
}

function nonEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (Array.isArray(value)) return value.length > 0
  return true
}

/**
 * WHERE DID THIS CREDIT COME FROM? Three positive answers and an honest fourth. The order item is read first (once an origin has been established
 * while the coupon existed it is stamped there, so deleting the coupon cannot destroy the evidence), then the coupon post. A coupon whose post is gone with
 * no stamp is UNKNOWN, never "issued": reading absence as issuance would clear 813 for a redeemed gift card that belongs on 816, in balance and unnoticed.
 * Evidence that disagrees with itself (a refund linkage beside a sold linkage, a stamp beside a contrary linkage) is UNKNOWN too.
 */
export function decideCreditOrigin(evidence: CreditOriginEvidence): CreditOriginDecision {
  const stampedRefundValues = metaValues(evidence.itemMeta, ITEM_CREDIT_REFUND_META_KEY).filter(nonEmpty)
  const stampedRefunds = stampedRefundValues.map(positiveWholeNumber)
  if (stampedRefundValues.length > 0 && stampedRefunds.some((r) => r === null)) {
    return { origin: 'unknown', why: `the order's coupon item records the refund the credit came from, but not as a refund id (${JSON.stringify(stampedRefundValues[0])})` }
  }
  const distinctStamped = [...new Set(stampedRefunds as number[])]
  if (distinctStamped.length > 1) return { origin: 'unknown', why: 'the order’s coupon item names more than one refund as the origin of the credit' }
  const stampedOrigin = firstMeta(evidence.itemMeta, ITEM_CREDIT_ORIGIN_META_KEY)
  const stampedKind = typeof stampedOrigin === 'string' ? stampedOrigin.trim().toLowerCase() : ''
  if (distinctStamped.length === 1) {
    if (stampedKind === 'sold') return { origin: 'unknown', why: 'the order’s coupon item records both a refund and a sold gift card as the origin of the credit' }
    return { origin: 'refund', refundId: distinctStamped[0] }
  }
  if (stampedKind === 'sold') return { origin: 'sold' }
  if (stampedKind === 'issued') return { origin: 'issued' }

  if (evidence.couponPost === null) return { origin: 'unknown', why: 'the coupon could not be read from WooCommerce and the order records no origin for it' }
  if (evidence.couponPost === 'gone') return { origin: 'unknown', why: 'the coupon no longer exists in WooCommerce and the order records no origin for it' }
  const meta = evidence.couponPost.meta

  const refundValues = metaValues(meta, COUPON_ORIGIN_REFUND_META_KEY).filter(nonEmpty)
  const refundIds = refundValues.map(positiveWholeNumber)
  const soldLinked = SOLD_LINKAGE_META_KEYS.some((key) => metaValues(meta, key).some((v) => positiveWholeNumber(v) !== null))
  if (refundValues.length > 0) {
    if (refundIds.some((r) => r === null)) return { origin: 'unknown', why: `the coupon records the refund it came from, but not as a refund id (${JSON.stringify(refundValues[0])})` }
    if (soldLinked) return { origin: 'unknown', why: 'the coupon records both a refund and a purchase as its origin' }
    const distinct = [...new Set(refundIds as number[])]
    if (distinct.length !== 1) return { origin: 'unknown', why: 'the coupon names more than one refund as its origin' }
    return { origin: 'refund', refundId: distinct[0] }
  }
  // The refund plugin's own provenance key without the refund it came from is a refund credit whose link is gone: it overrules every generic marker, sold linkage included.
  if (metaValues(meta, '_o3d_origin_order_id').some(nonEmpty)) return { origin: 'unknown', why: 'the coupon carries the refund plugin\u2019s order id but not the refund it came from, so it cannot be told from a gift card or issued credit' }
  if (soldLinked) return { origin: 'sold' }
  if (ISSUED_MARKER_META_KEYS.some((key) => metaValues(meta, key).some(nonEmpty))) return { origin: 'issued' }
  return { origin: 'unknown', why: 'the coupon carries neither a purchase linkage nor any marker of having been issued, so IMS cannot tell a gift card from issued credit' }
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The plan recorded on the payload
// ---------------------------------------------------------------------------------------------------------------------------------------

export type StoreCreditPlanEntry = {
  code: string
  /** GROSS credit (discount + discount_tax) of this coupon line, in the order currency, as a decimal string. */
  gross: string
  origin: 'refund' | 'issued' | 'sold' | 'unknown'
  refundId?: number
  /** Why the origin is unknown. */
  why?: string
}

export type StoreCreditSettlementPlan = { version: 1; credits: StoreCreditPlanEntry[] }

export function buildSettlementPlan(entries: ReadonlyArray<{ code: string; gross: Decimal; decision: CreditOriginDecision }>): StoreCreditSettlementPlan {
  return {
    version: 1,
    credits: entries.map(({ code, gross, decision }) => ({
      code,
      gross: gross.toString(),
      origin: decision.origin,
      ...(decision.origin === 'refund' ? { refundId: decision.refundId } : {}),
      ...(decision.origin === 'unknown' ? { why: decision.why } : {}),
    })),
  }
}

/** Reads the plan back from an invoice payload; null when the payload carries none, or one that is not well formed (a malformed plan is never trusted). */
export function readSettlementPlan(payload: Record<string, unknown>): StoreCreditSettlementPlan | null {
  const raw = payload[STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY]
  if (typeof raw !== 'object' || raw === null || (raw as { version?: unknown }).version !== 1) return null
  const credits = (raw as { credits?: unknown }).credits
  if (!Array.isArray(credits) || credits.length === 0) return null
  const out: StoreCreditPlanEntry[] = []
  for (const c of credits) {
    if (typeof c !== 'object' || c === null) return null
    const e = c as Record<string, unknown>
    if (typeof e.code !== 'string' || typeof e.gross !== 'string' || !['refund', 'issued', 'sold', 'unknown'].includes(e.origin as string)) return null
    let gross: Decimal
    try { gross = toDecimal(e.gross) } catch { return null }
    if (!gross.isFinite() || !gross.gt(0)) return null
    if (e.origin === 'refund' && positiveWholeNumber(e.refundId) === null) return null
    out.push({
      code: e.code,
      gross: e.gross,
      origin: e.origin as StoreCreditPlanEntry['origin'],
      ...(e.origin === 'refund' ? { refundId: positiveWholeNumber(e.refundId)! } : {}),
      ...(typeof e.why === 'string' ? { why: e.why } : {}),
    })
  }
  return { version: 1, credits: out }
}

/** The sentence a refused (unknown-origin) invoice carries. Said as what happened: nothing was sent. */
export function storeCreditUnknownOriginRefusal(plan: StoreCreditSettlementPlan): string {
  const unknown = plan.credits.filter((c) => c.origin === 'unknown')
  const which = unknown.map((c) => `${c.code} (${c.why ?? 'origin not established'})`).join('; ')
  // The remedy is the real one: a re-import does NOT rebuild an invoice that is already queued, and IMS has no re-plan action, so the invoice is raised by hand.
  return withLedgerCheck('NOTHING WAS SENT. IMS cannot tell where the store credit on this order came from, so it cannot tell which liability it clears '
    + `(813 Customer Credits for credit that was issued, 816 Gift Card Sales for a gift card that was paid for) and will not guess: ${which}. `
    + 'Establish from WooCommerce which liability each coupon named clears, then post this invoice by hand in Xero with that credit settled, and mark the sync row handled on Sync > Sync exceptions. '
    + 'IMS cannot rebuild it: a re-import does not change an invoice that is already queued.')
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Allocation of a refund credit note
// ---------------------------------------------------------------------------------------------------------------------------------------

/** What Xero holds for the credit note `SC-<refund id>` and the invoice's contact, read before the invoice is posted. */
export type CreditNoteFacts = {
  creditNoteId: string
  number: string
  type: string
  status: string
  currency: string
  contactId: string | null
  total: Decimal
  remaining: Decimal
  /** Allocations already made from this note, in total. */
  allocated: Decimal
}

export type CreditNoteAllocationPlan =
  | { kind: 'allocate'; creditNoteId: string; creditNoteNumber: string; /** What is allocated to the invoice: the credit redeemed on this order, never more. */ amount: Decimal; /** A shortfall of at most 0.01 the note could not cover: carried on one marked line on the rounding account (the live pattern, 860), so the invoice nets to the cash paid. Null = none. */ roundingShortfall: Decimal | null }
  | { kind: 'fallback'; reason: string }

/**
 * CAN THE REFUND'S CREDIT NOTE SETTLE THIS CREDIT, AND FOR HOW MUCH? Pure.
 *
 * Every condition that is not met is a fallback with its own reason, never a guess: the note has to be an approved customer credit note in the invoice's currency and
 * contact with credit left. The amount allocated is EXACTLY the gross credit redeemed on this order and never more: a note redeemed in parts is normal, the rest of it
 * stays open for the next redemption. When the note holds less than that, a shortfall of at most 0.01 is allocated as what it holds PLUS one marked negative line of the shortfall on the rounding account (as live did on 860), so
 * the invoice nets to the cash paid; with no rounding account mapped it falls back; any larger
 * shortfall is somebody's money and falls back to the 813 line and a review item. There is no exchange-difference handling: a currency difference is a fallback.
 */
export function planCreditNoteAllocation(input: {
  gross: Decimal
  currency: string
  invoiceContactId: string | null
  creditNote: CreditNoteFacts | null
  /** The mapped rounding account (xero_rounding_difference_account). A shortfall is absorbed only when one is mapped; without it the credit falls back to the 813 line. */
  roundingAccount?: string | null
}): CreditNoteAllocationPlan {
  const { gross, currency, creditNote: cn } = input
  const digits = currencyMinorUnits(currency)
  const fallback = (reason: string): CreditNoteAllocationPlan => ({ kind: 'fallback', reason })
  if (cn === null) return fallback('Xero holds no such credit note, or holds more than one approved note under that number')
  if (cn.type !== 'ACCRECCREDIT') return fallback(`Xero does not hold ${cn.number} as a customer credit note (${cn.type || 'no type'})`)
  if (cn.status !== 'AUTHORISED') return fallback(`${cn.number} is ${cn.status || 'in an unknown state'} in Xero, not approved, so it cannot be applied`)
  if (cn.currency !== currency) return fallback(`${cn.number} is in ${cn.currency || 'an unknown currency'} and the invoice is in ${currency}; Xero only applies a credit note in its own currency`)
  if (input.invoiceContactId === null || cn.contactId === null || cn.contactId.toLowerCase() !== input.invoiceContactId.toLowerCase()) {
    return fallback(`${cn.number} belongs to a different Xero contact than the invoice, or its contact could not be established, so it cannot be applied to it`)
  }
  if (cn.remaining.lte(0)) return fallback(`Xero shows no credit left on ${cn.number}`)
  const wanted = roundMoney(gross, currency)
  if (cn.remaining.gte(wanted)) return { kind: 'allocate', creditNoteId: cn.creditNoteId, creditNoteNumber: cn.number, amount: wanted, roundingShortfall: null }
  const shortfall = roundMoney(wanted.sub(cn.remaining), currency)
  if (shortfall.lte(STORE_CREDIT_ROUNDING_TOLERANCE)) {
    if (!input.roundingAccount || input.roundingAccount.trim() === '') return fallback(`${cn.number} has ${cn.remaining.toFixed(digits)} ${currency} left and ${wanted.toFixed(digits)} was redeemed, and no rounding account is mapped to carry the ${shortfall.toFixed(digits)} difference`)
    return { kind: 'allocate', creditNoteId: cn.creditNoteId, creditNoteNumber: cn.number, amount: roundMoney(cn.remaining, currency), roundingShortfall: shortfall }
  }
  return fallback(`${cn.number} has ${cn.remaining.toFixed(digits)} ${currency} left and ${wanted.toFixed(digits)} was redeemed, so the credit note cannot cover it`)
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The lines
// ---------------------------------------------------------------------------------------------------------------------------------------

export type StoreCreditInvoiceLine = {
  description: string
  quantity: 1
  unitAmount: number
  accountCode: string
  taxType: 'NONE'
  noTaxKind: typeof STORE_CREDIT_NO_TAX_KIND
}

function creditLine(description: string, account: string, amount: Decimal, currency: string): StoreCreditInvoiceLine {
  return { description, quantity: 1, unitAmount: roundMoney(amount, currency).toNumber(), accountCode: account.trim(), taxType: 'NONE', noTaxKind: STORE_CREDIT_NO_TAX_KIND }
}

export type StoreCreditLinesResult =
  | { ok: true; lines: StoreCreditInvoiceLine[] }
  | { ok: false; error: string }

/**
 * THE MARKED LIABILITY LINES. One line per account, summing the credits that clear it: `issued` is the sum of issued credit and of every refund credit that
 * could not be allocated, `sold` the sum of gift cards. Both are negative (they reduce what the customer owes) and carry no VAT. Refuses, never guesses, when an
 * account that is needed is not mapped, or when the two accounts are the same.
 */
export function buildStoreCreditLines(input: {
  issued: Decimal
  sold: Decimal
  currency: string
  issuedAccount: string | null | undefined
  soldAccount: string | null | undefined
  /** The rounding shortfalls carried with allocated credit notes (summed, positive), and the rounding account they post to. */
  rounding?: Decimal
  roundingAccount?: string | null
}): StoreCreditLinesResult {
  const issuedAccount = (input.issuedAccount ?? '').trim()
  const soldAccount = (input.soldAccount ?? '').trim()
  if (issuedAccount !== '' && soldAccount !== '' && issuedAccount === soldAccount) {
    return { ok: false, error: `the issued-credit account (${STORE_CREDIT_ISSUED_ACCOUNT_KEY}) and the gift-card account (${STORE_CREDIT_SOLD_ACCOUNT_KEY}) are both ${issuedAccount}; the two liabilities must be different accounts` }
  }
  const lines: StoreCreditInvoiceLine[] = []
  if (input.issued.gt(0)) {
    if (issuedAccount === '') return { ok: false, error: `the issued-credit liability account is not mapped (${STORE_CREDIT_ISSUED_ACCOUNT_KEY})` }
    lines.push(creditLine(`Store credit ${STORE_CREDIT_LINE_MARKER}`, issuedAccount, input.issued.neg(), input.currency))
  }
  if (input.sold.gt(0)) {
    if (soldAccount === '') return { ok: false, error: `the gift-card liability account is not mapped (${STORE_CREDIT_SOLD_ACCOUNT_KEY})` }
    lines.push(creditLine(`Gift card ${STORE_CREDIT_LINE_MARKER}`, soldAccount, input.sold.neg(), input.currency))
  }
  const rounding = input.rounding ?? toDecimal(0)
  if (rounding.gt(0)) {
    const roundingAccount = (input.roundingAccount ?? '').trim()
    if (roundingAccount === '') return { ok: false, error: 'the rounding account is not mapped (xero_rounding_difference_account), which a rounding shortfall on a credit note needs' }
    lines.push(creditLine(`Store credit rounding ${STORE_CREDIT_LINE_MARKER}`, roundingAccount, rounding.neg(), input.currency))
  }
  return { ok: true, lines }
}

/** Does an invoice line (already on a payload) carry this module's marker? Used to refuse a payload that arrives with a marked line it did not get from here. */
export function isMarkedStoreCreditLine(line: { description?: unknown }): boolean {
  return typeof line.description === 'string' && line.description.includes(STORE_CREDIT_LINE_MARKER)
}

export type StoreCreditSplit = {
  /** Credit settled by a marked liability line, by account kind. */
  issued: Decimal
  sold: Decimal
  /** Refund-origin credit: one entry per coupon, to be allocated or to fall back. */
  refunds: Array<{ code: string; refundId: number; gross: Decimal }>
}

/** The plan split by origin. Refuses an unknown-origin entry (the caller refuses the invoice before this is asked). */
export function splitSettlementPlan(plan: StoreCreditSettlementPlan): StoreCreditSplit | { unknown: StoreCreditPlanEntry[] } {
  const unknown = plan.credits.filter((c) => c.origin === 'unknown')
  if (unknown.length > 0) return { unknown }
  let issued = toDecimal(0)
  let sold = toDecimal(0)
  const refunds: StoreCreditSplit['refunds'] = []
  for (const c of plan.credits) {
    const gross = toDecimal(c.gross)
    if (c.origin === 'issued') issued = addMoney(issued, gross)
    else if (c.origin === 'sold') sold = addMoney(sold, gross)
    else refunds.push({ code: c.code, refundId: c.refundId!, gross })
  }
  return { issued, sold, refunds }
}
