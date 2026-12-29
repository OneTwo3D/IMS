/**
 * Push credit notes to Xero.
 */

import { withSalesInvoiceAuthorization, type BeforeRemoteWrite, type ContactGate, type CouponTotalsMismatchHook } from './invoices'
import { couponTotalsMismatch } from './coupon-totals-check'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { createHash } from 'node:crypto'
import { LEDGER_STANDING_SELECT, mayHaveReachedLedger, type LedgerStandingRow } from '@/lib/domain/accounting/ledger-standing'
import { xeroGet, xeroPost, xeroPut, type RequiredXeroConnection, type XeroBoundedCall } from './api'
import { assertXeroLineQuantitiesKept, planXeroRoundingLine, xeroUnitDpFields, type XeroTaxRateOf } from './write-path'
import { resolveUnitDpRoundingAccount } from './unit-dp-rounding'
import { findOrCreateContact } from './contacts'
import { isXeroCouponDiscountShapeError, planCreditNoteCouponLines, type CreditNoteCouponSplit } from './coupon-discount-lines'
import { loadStoredXeroRateOf } from './tax-rate-lookup'
import { foreignCurrencyRateProblem, xeroCurrencyRateOrRefuse } from './fx'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { salesDocumentTaxTypeRefusal } from '@/lib/domain/accounting/sales-document-tax-types'
import { purchaseDocumentTaxTypeRefusal } from '@/lib/domain/accounting/purchase-document-tax-types'
import type { CreditNoteData, InvoiceLine } from '../types'
import { PAGE_SIZE } from './invoice-delta'
import { readAllocatedToInvoiceCents, readSingleXeroDocument, readXeroBalance } from './single-document'
import {
  MINTED_CREDIT_NOTE_NUMBER_PREFIX,
  decidePurchaseCreditNotePost,
  proveSupplierCreditNoteNumberIsMinted,
  type LedgerCreditNoteClaim,
  type PurchaseCreditNoteLookup,
} from '@/lib/domain/purchasing/supplier-credit-note'

type XeroCreditNoteResponse = {
  CreditNotes: Array<{
    CreditNoteID: string
    CreditNoteNumber: string
    Status: string
    Total?: number
    TotalTax?: number
  }>
}

export const XERO_SALES_CREDIT_NOTE_TYPE = 'ACCRECCREDIT'

/**
 * Create a sales credit note (ACCRECCREDIT) in Xero.
 *
 * POST, AND DELIBERATELY SO — o3d-tfri. `POST /CreditNotes` is create-or-update on
 * `CreditNoteNumber`, the same upsert-on-a-natural-key that made `pushPurchaseBill` unsafe
 * (o3d-6l3). This one keeps it, because THE PREMISE THAT MAKES THE UPSERT DANGEROUS IS ABSENT HERE,
 * and it is worth being explicit about which premise:
 *
 *   A sales credit note's number is MINTED BY US and is unique by construction.
 *   `nextCreditNoteNumber` (lib/domain/sales/refund-service.ts) takes a
 *   `pg_advisory_xact_lock` on a per-year counter key and increments a stored counter, so two
 *   refunds cannot be handed the same number even concurrently. There is therefore no such thing
 *   as two DIFFERENT sales credit notes arriving at one `CreditNoteNumber` — only the SAME
 *   credit note posting again.
 *
 * And for that case the upsert is the property we want. Xero's idempotency key expires after six
 * minutes, so a QUEUED retry is not protected by it; what stops a duplicate is the local
 * `externalTransactionId`, which is exactly what is missing when the response to the first post
 * was lost. Re-posting then REPLACES the credit note's own document with identical content and
 * returns its id, and the ledger converges. `PUT` would instead refuse the retry — Xero requires
 * ACCRECCREDIT numbers to be unique — leaving a credit note in the ledger that IMS has no id for
 * and an operator to reconcile by hand.
 *
 * THE SUPPLIER CREDIT NOTE BELOW IS ON THE SAME VERB AND NOT FOR THE SAME REASON, and the difference
 * is the sentence above: Xero REQUIRES ACCRECCREDIT numbers to be unique, which is what makes the
 * number a key it can match a re-post on. ACCPAYCREDIT numbers carry no such requirement, so nothing
 * there can be assumed to converge and the replay is caught by asking the ledger BEFORE the create
 * instead (o3d-tfri r3). What must not be converted by analogy is the premise — a poster whose
 * document number is not minted by us belongs on PUT.
 *
 * FLAGGED, and not closed here: this side's own lost-response case ends in a STRAND rather than a
 * duplicate — if the upsert premise is wrong for ACCRECCREDIT too, Xero refuses the second post on the
 * unique-number rule and an operator reconciles by hand. That is the recoverable direction, which is
 * why the fence was spent on the payable side first.
 */
export async function pushCreditNote(
  data: CreditNoteData,
  status: string = 'AUTHORISED',
  opts?: { idempotencyKey?: string; customerId?: string; contactGate?: ContactGate; beforePost?: BeforeRemoteWrite; onCouponTotalsMismatch?: CouponTotalsMismatchHook },
): Promise<{ success: boolean; creditNoteId?: string; error?: string }> {
  // Xero mandates a TaxType on every line, and there is NO default: a missing one is refused, an explicit NONE only
  // where the line names why it carries no tax (lib/domain/accounting/sales-document-tax-types.ts). BEFORE every round trip.
  const taxTypeRefusal = salesDocumentTaxTypeRefusal(`Credit note ${data.creditNoteNumber ?? '(no number)'}`, data)
  if (taxTypeRefusal) return { success: false, error: taxTypeRefusal }

  // o3d-q0x56.3: BEFORE the contact round trip, which creates a contact in Xero. A foreign credit note with no usable rate leaves no trace.
  const baseCurrency = await getBaseCurrencyCode()
  const rateProblem = foreignCurrencyRateProblem({
    currency: data.currency, baseCurrency, rateToBase: data.currencyRateToBase, what: `Credit note ${data.creditNoteNumber ?? '(no number)'}`,
  })
  if (rateProblem) return { success: false, error: rateProblem }
  const resolveRounding = (orderTotal: number | null) => resolveUnitDpRoundingAccount({ lines: data.lines, lineAmountsIncludeTax: Boolean(data.lineAmountsIncludeTax), orderTotal, what: `Credit note ${data.creditNoteNumber ?? '(no number)'}` })
  let orderTotal = data.orderTotal ?? null
  let rounding: Awaited<ReturnType<typeof resolveRounding>>
  if (data.closingTarget) {
    // A closing target may only add a Rounding line, never stop the document: what cannot be planned for it posts as it would without it.
    try { rounding = await resolveRounding(orderTotal) } catch (error) { rounding = { ok: false, error: String(error) } }
    if (!rounding.ok) {
      console.warn(`Credit note ${data.creditNoteNumber ?? '(no number)'} posts without its closing rounding line: ${rounding.error}`)
      orderTotal = data.closingTarget.previous
      rounding = await resolveRounding(orderTotal)
    }
  } else {
    rounding = await resolveRounding(orderTotal)
  }
  if (!rounding.ok) return { success: false, error: rounding.error }

  // THE COUPON DISCOUNT SHAPE (credit note recorded in it): a line that hands back a share of the coupon discount returns it on the discount account, the document's total and tax unchanged.
  // Planned BEFORE the contact round trip, which creates something in Xero: a tax type whose rate is unknown, or a line that cannot be priced exactly, leaves no trace.
  let couponSplits: CreditNoteCouponSplit[] = []
  if (data.couponDiscountToAccount === true && data.lines.some((line) => (line.couponDiscountShare ?? 0) > 0)) {
    if ((data.discountAccountCode ?? '').trim() === '') {
      return { success: false, error: `Credit note ${data.creditNoteNumber ?? '(no number)'} was built to return its coupon discount to the discount account, but no discount account came with it. Nothing was sent.` }
    }
    const rates = await loadStoredXeroRateOf()
    if (!rates.ok) return { success: false, error: `Credit note ${data.creditNoteNumber ?? '(no number)'} cannot be posted with its coupon discount on the discount account: ${rates.error} Nothing was sent.` }
    try {
      couponSplits = planCreditNoteCouponLines({ lines: data.lines, inclusive: Boolean(data.lineAmountsIncludeTax), discountAccountCode: (data.discountAccountCode as string).trim(), rateOf: rates.rateOf, what: `Credit note ${data.creditNoteNumber ?? '(no number)'}` })
    } catch (error) {
      if (isXeroCouponDiscountShapeError(error)) return { success: false, error: error.message }
      throw error
    }
  }

  // Find or create the contact
  let contactName = data.contactName
  let contactEmail = data.contactEmail
  if (opts?.contactGate) {
    // The erasure gate, asked immediately before the contact is looked up or created (see ContactGate in invoices.ts).
    const gated = await opts.contactGate()
    if (!gated.ok) return { success: false, error: gated.error }
    contactName = gated.contactName
    contactEmail = gated.contactEmail
  }
  const contactResult = await findOrCreateContact(contactName, contactEmail, false, { customerId: opts?.customerId })
  if (!contactResult.success || !contactResult.contactId) {
    return { success: false, error: `Contact error: ${contactResult.error}` }
  }

  // Validate account codes up front.
  for (const line of data.lines) {
    if (!line.accountCode) {
      return {
        success: false,
        error: `Line "${line.description}" is missing a sales account code. Configure Account Mapping → Sales Revenue in the Xero integration settings.`,
      }
    }
  }

  // Build line items
  const splitByIndex = new Map(couponSplits.map((split) => [split.lineIndex, split] as const))
  const lineItems = data.lines.map((line: InvoiceLine, lineIndex: number) => {
    const xeroLine: Record<string, unknown> = {
      Description: line.description,
        ...(splitByIndex.get(lineIndex)?.goods ?? xeroUnitDpFields(line.quantity, line.unitAmount)),
      AccountCode: line.accountCode,
      TaxType: line.taxType,
    }
    if (line.itemCode) xeroLine.ItemCode = line.itemCode
    return xeroLine
  })
  // The coupon discount lines follow the goods lines (the first `data.lines.length` items stay the IMS lines, in order). The rounding plan below is of the NETTED lines: the pair's total is theirs.
  for (const split of couponSplits) lineItems.push(split.discountLine)
  const roundingLine = planXeroRoundingLine({ lines: data.lines, lineAmountsIncludeTax: Boolean(data.lineAmountsIncludeTax), orderTotal, account: rounding.account, rateOf: rounding.rateOf, what: `Credit note ${data.creditNoteNumber ?? '(no number)'}` })
  if (roundingLine) lineItems.push(roundingLine)
  assertXeroLineQuantitiesKept(data.lines, lineItems)

  const creditNote: Record<string, unknown> = {
    Type: XERO_SALES_CREDIT_NOTE_TYPE,
    Contact: { ContactID: contactResult.contactId },
    CreditNoteNumber: data.creditNoteNumber,
    Date: data.date,
    LineItems: lineItems,
    LineAmountTypes: data.lineAmountsIncludeTax ? 'Inclusive' : 'Exclusive',
    Status: status,
    CurrencyCode: data.currency,
  }
  // Stamp the IMS rate so Xero doesn't apply its own daily XE rate. Already proven usable (foreign) above; a base-currency note omits it as before.
  const xeroCurrencyRate = xeroCurrencyRateOrRefuse({
    currency: data.currency, baseCurrency, rateToBase: data.currencyRateToBase, what: `Credit note ${data.creditNoteNumber ?? '(no number)'}`,
  })
  if (xeroCurrencyRate != null) creditNote.CurrencyRate = xeroCurrencyRate
  if (data.reference) creditNote.Reference = data.reference

  // The pre-socket authorization (the EU scheme proof and the recorded regime policy) runs INSIDE the request, as the last statement before it leaves, exactly as it does for a sales invoice. Without one the post is the plain call it always was.
  const res = await withSalesInvoiceAuthorization(opts?.beforePost, () => xeroPost<XeroCreditNoteResponse>('CreditNotes', creditNote, opts))
  if (!res.ok || !res.data?.CreditNotes?.length) {
    return { success: false, error: res.error ?? 'Failed to create credit note' }
  }

  // A coupon-discount-shaped credit note: Xero's returned totals are compared with the model's prediction for what was sent; a difference is made visible, never reversed.
  if (couponSplits.length > 0 && opts?.onCouponTotalsMismatch) {
    try {
      const detail = await couponTotalsMismatch(`Credit note ${data.creditNoteNumber ?? '(no number)'}`, creditNote, res.data.CreditNotes[0])
      if (detail) await opts.onCouponTotalsMismatch(detail)
    } catch { /* a visibility check must never fail a posted document */ }
  }

  return { success: true, creditNoteId: res.data.CreditNotes[0].CreditNoteID }
}

/**
 * o3d-ngmt.22: void a SALES credit note (ACCRECCREDIT) in Xero, because the refund it was raised for was deleted in IMS as recorded in error.
 *
 * IDEMPOTENT AND RESUMABLE. The document is READ first and the write is decided from what is there, so a retry after a lost response, or
 * after a partial failure further up the chain, converges on the same end state instead of erroring on the second attempt:
 *   VOIDED / DELETED  -> already done: success, nothing is sent.
 *   allocated or paid -> REFUSED (permanent): money is attached to it in Xero, so voiding it would unwind a settlement IMS does not own.
 *                        The operator reverses the allocation or payment in Xero first, then retries the row.
 *   DRAFT / SUBMITTED -> DELETED (Xero only allows a delete on an unapproved document).
 *   AUTHORISED        -> VOIDED.
 *   any other status  -> refused with the status named, never guessed at.
 * The status write is a POST to the document's own id (an update, never a create), so a repeat cannot mint a second document.
 *
 * NUMBER REUSE DOES NOT ARISE: credit note numbers are minted from a never-decreasing per-year counter (`nextCreditNoteNumber`), so a
 * voided number is never handed to a later refund and the number is left on the voided document as its audit trail. (If that ever stops
 * being true, the number must be suffixed here BEFORE the void, because Xero keeps a voided ACCRECCREDIT number occupied.)
 */
export type CreditNoteVoidReadback = {
  CreditNoteID?: unknown
  CreditNoteNumber?: unknown
  Type?: unknown
  Status?: unknown
  RemainingCredit?: unknown
  Total?: unknown
  Allocations?: unknown
  Payments?: unknown
}

type CreditNoteVoidDeps = {
  get: <T>(path: string, opts?: { bounded?: XeroBoundedCall }) => Promise<{ ok: boolean; status: number; data?: T; error?: string; notSent?: string }>
  post: <T>(path: string, body: unknown, opts?: { idempotencyKey?: string; bounded?: XeroBoundedCall }) => Promise<{ ok: boolean; status: number; data?: T; error?: string; notSent?: string }>
}

/** The decision half of the void, pure so it is tested without a ledger. */
export function decideCreditNoteVoid(note: CreditNoteVoidReadback | undefined, expectedId: string, expectedNumber?: string | null):
  | { action: 'already-done' }
  | { action: 'set-status'; status: 'VOIDED' | 'DELETED' }
  | { action: 'refuse'; permanent: boolean; error: string } {
  if (!note || typeof note.CreditNoteID !== 'string' || note.CreditNoteID !== expectedId) {
    return { action: 'refuse', permanent: false, error: 'the ledger did not return the credit note under its recorded id, so nothing was changed' }
  }
  if (note.Type !== undefined && note.Type !== XERO_SALES_CREDIT_NOTE_TYPE) {
    return { action: 'refuse', permanent: true, error: `the document under that id is not a sales credit note (type ${String(note.Type)}), so it was not touched` }
  }
  if (expectedNumber && typeof note.CreditNoteNumber === 'string' && note.CreditNoteNumber !== expectedNumber) {
    return { action: 'refuse', permanent: true, error: `the credit note under that id carries number ${note.CreditNoteNumber}, not ${expectedNumber}, so it was not touched` }
  }
  const status = typeof note.Status === 'string' ? note.Status : ''
  if (status === 'VOIDED' || status === 'DELETED') return { action: 'already-done' }
  const allocated = Array.isArray(note.Allocations) && note.Allocations.length > 0
  const paid = Array.isArray(note.Payments) && note.Payments.length > 0
  if (allocated || paid || status === 'PAID') {
    return {
      action: 'refuse',
      permanent: true,
      error: withLedgerCheck('the credit note has been allocated to an invoice or paid out in the ledger, so it cannot be voided from IMS. Reverse the allocation or payment in the ledger, then retry this entry.'),
    }
  }
  if (status === 'DRAFT' || status === 'SUBMITTED') return { action: 'set-status', status: 'DELETED' }
  if (status === 'AUTHORISED') return { action: 'set-status', status: 'VOIDED' }
  return { action: 'refuse', permanent: false, error: `the credit note is in status ${status || '(unknown)'}, which IMS does not void` }
}

export async function voidCreditNote(
  data: { creditNoteId: string; creditNoteNumber?: string | null },
  /** `bounded` (o3d-0syfq): both calls without in-request sleeps or retries and with a hard timeout each (see XeroBoundedCall). */
  opts?: {
    idempotencyKey?: string
    bounded?: XeroBoundedCall
    /**
     * #1132: asked after the read decided a void is needed and immediately before the void request: a sentence (or a throw) and nothing is
     * sent. The refund delete's books-lock re-check and its attempt stamp.
     */
    beforePost?: () => Promise<string | null>
  },
  deps: CreditNoteVoidDeps = { get: (path, o) => xeroGet(path, o), post: (path, body, o) => xeroPost(path, body, o) },
): Promise<{
  success: boolean
  alreadyDone?: boolean
  error?: string
  permanent?: boolean
  /**
   * #1132 R2-MED-2: PROVEN NOT SENT, so the caller may hand the work back without spending a retry. Set only when no void request reached
   * Xero: the read before the void failed (a read cannot void anything), the transport refused the void with a named not-sent reason, or Xero
   * answered the void 429 (rejected, not applied). Absent for a refusal decided from the document (allocated, paid, wrong type): nothing was
   * sent there either, but it is not a wait, so it fails as before. Absent for every case the void may have reached Xero.
   */
  notSent?: true
}> {
  if (!data.creditNoteId || /[^A-Za-z0-9-]/.test(data.creditNoteId)) {
    return { success: false, permanent: true, error: 'the credit note carries no usable ledger id to void' }
  }
  let read: { ok: boolean; status: number; data?: { CreditNotes?: CreditNoteVoidReadback[] }; error?: string }
  try {
    read = await deps.get<{ CreditNotes?: CreditNoteVoidReadback[] }>(`CreditNotes/${data.creditNoteId}`, opts?.bounded ? { bounded: opts.bounded } : undefined)
  } catch (error) {
    return { success: false, notSent: true, error: `the credit note could not be read before voiding, so no void was sent: ${String(error)}` }
  }
  if (!read.ok) return { success: false, notSent: true, error: `${read.error ?? `reading the credit note failed with HTTP ${read.status}`}; no void was sent` }
  const decision = decideCreditNoteVoid(read.data?.CreditNotes?.[0], data.creditNoteId, data.creditNoteNumber)
  if (decision.action === 'already-done') return { success: true, alreadyDone: true }
  if (decision.action === 'refuse') return { success: false, permanent: decision.permanent, error: decision.error }
  if (opts?.beforePost) {
    let refusal: string | null
    try {
      refusal = await opts.beforePost()
    } catch (error) {
      refusal = `the check before the void could not be made (${String(error)})`
    }
    if (refusal) return { success: false, notSent: true, error: `${refusal}; the void was not sent` }
  }
  let res: { ok: boolean; status: number; error?: string; notSent?: string }
  try {
    res = await deps.post<XeroCreditNoteResponse>(
      `CreditNotes/${data.creditNoteId}`,
      { CreditNotes: [{ CreditNoteID: data.creditNoteId, Status: decision.status }] },
      { ...(opts?.idempotencyKey !== undefined ? { idempotencyKey: opts.idempotencyKey } : {}), ...(opts?.bounded ? { bounded: opts.bounded } : {}) },
    )
  } catch (error) {
    // A timeout or a reset after the request may have left: the outcome is unknown. Reported as a failure; the next attempt reads the document first.
    return { success: false, error: `voiding the credit note did not complete (the outcome in Xero is not known until it is read again): ${String(error)}` }
  }
  // Refused before the socket (a named not-sent reason), or rejected by Xero's rate limit (a 429 is not applied): no void reached Xero.
  if (!res.ok && (res.notSent !== undefined || res.status === 429)) return { success: false, notSent: true, error: `${res.error ?? `voiding the credit note was refused with HTTP ${res.status}`}; the void was not sent` }
  if (!res.ok) return { success: false, error: res.error ?? `voiding the credit note failed with HTTP ${res.status}` }
  return { success: true }
}

/**
 * o3d-0syfq: READ ONLY. The credit note's status in Xero (`VOIDED`, `AUTHORISED`, ...), or null when it cannot be read. Used to tell whether an
 * earlier attempt's void reached Xero before IMS reports that it did not.
 */
export async function readCreditNoteStatus(
  creditNoteId: string,
  bounded?: XeroBoundedCall,
  get: CreditNoteVoidDeps['get'] = (path, o) => xeroGet(path, o),
): Promise<string | null> {
  if (!creditNoteId || /[^A-Za-z0-9-]/.test(creditNoteId)) return null
  try {
    const read = await get<{ CreditNotes?: CreditNoteVoidReadback[] }>(`CreditNotes/${creditNoteId}`, bounded ? { bounded } : undefined)
    if (!read.ok) return null
    const status = (read.data?.CreditNotes?.[0] as { Status?: unknown } | undefined)?.Status
    return typeof status === 'string' ? status.toUpperCase() : null
  } catch {
    return null
  }
}

export const XERO_PURCHASE_CREDIT_NOTE_TYPE = 'ACCPAYCREDIT'

/**
 * audit-g5u2: pure builder for the Xero ACCPAYCREDIT (supplier/purchase credit
 * note) request body. Extracted so the payload shape is unit-tested without the
 * network. Mirrors the ACCRECCREDIT builder but flips Type to ACCPAYCREDIT.
 */
export function buildXeroPurchaseCreditNote(
  data: CreditNoteData,
  status: string,
  contactId: string,
  /** The organisation's base currency. REQUIRED: whether a missing CurrencyRate is allowed depends on it (o3d-q0x56.3). */
  baseCurrency: string,
  /** The Rounding account the unitdp=4 penny posts to; required only when the lines need one. */
  roundingAccount?: string | null,
  /** The effective rate of a Xero tax type, to predict the document's total with tax; needed only when the lines need a rounding adjustment. */
  taxRateOf?: XeroTaxRateOf,
): Record<string, unknown> {
  // No default tax type: a line with none is refused, an explicit NONE only where the line names why (lib/domain/accounting/purchase-document-tax-types.ts).
  const taxTypeRefusal = purchaseDocumentTaxTypeRefusal(`Supplier credit note ${data.creditNoteNumber ?? '(no number)'}`, data)
  if (taxTypeRefusal) throw new Error(taxTypeRefusal)
  // o3d-q0x56.3: decided FIRST. A foreign supplier credit note with no usable IMS rate THROWS; a base-currency one with none omits the field.
  const xeroCurrencyRate = xeroCurrencyRateOrRefuse({
    currency: data.currency, baseCurrency, rateToBase: data.currencyRateToBase, what: `Supplier credit note ${data.creditNoteNumber ?? '(no number)'}`,
  })
  const lineItems = data.lines.map((line: InvoiceLine) => {
      const xeroLine: Record<string, unknown> = {
        Description: line.description,
        ...xeroUnitDpFields(line.quantity, line.unitAmount),
        AccountCode: line.accountCode,
        TaxType: line.taxType,
      }
      // Per-event purchase FX: a return credit split into its stock and price-variance parts carries the exact amount and tax IMS decided for each part.
      if (typeof line.lineAmount === 'number') xeroLine.LineAmount = line.lineAmount
      if (typeof line.taxAmount === 'number') xeroLine.TaxAmount = line.taxAmount
      if (line.itemCode) xeroLine.ItemCode = line.itemCode
      return xeroLine
  })
  const roundingLine = planXeroRoundingLine({ lines: data.lines, lineAmountsIncludeTax: Boolean(data.lineAmountsIncludeTax), account: roundingAccount, rateOf: taxRateOf, what: `Supplier credit note ${data.creditNoteNumber ?? '(no number)'}` })
  if (roundingLine) lineItems.push(roundingLine)
  assertXeroLineQuantitiesKept(data.lines, lineItems)
  const creditNote: Record<string, unknown> = {
    Type: XERO_PURCHASE_CREDIT_NOTE_TYPE,
    Contact: { ContactID: contactId },
    CreditNoteNumber: data.creditNoteNumber,
    Date: data.date,
    LineItems: lineItems,
    LineAmountTypes: data.lineAmountsIncludeTax ? 'Inclusive' : 'Exclusive',
    Status: status,
    CurrencyCode: data.currency,
  }
  if (xeroCurrencyRate != null) creditNote.CurrencyRate = xeroCurrencyRate
  if (data.reference) creditNote.Reference = data.reference
  return creditNote
}

/**
 * Re-exported from the MINT (o3d-tfri r4). The prefix used to be declared here, a second copy of a
 * fact owned by `buildSupplierCreditNoteSyncPayload`; it now travels with the function that mints
 * the number, so the two cannot drift.
 */
export { MINTED_CREDIT_NOTE_NUMBER_PREFIX }

/**
 * Ask the ledger whether credit note `number` is ALREADY there as an ACCPAYCREDIT (o3d-tfri r3).
 *
 * The one live read that licenses the supplier credit-note create. The decision it feeds is
 * `decidePurchaseCreditNotePost` in lib/domain/purchasing/supplier-credit-note.ts — that file carries
 * the reasoning for why a create needs a fence at all; this one is only the wire call, kept separate
 * so the rule can be tested without a ledger. Same split, and deliberately the same shape, as
 * `lookupXeroInvoiceNumberClaim` on the sales-invoice fence (o3d-k26m.5).
 *
 * EVERY UNEXPECTED SHAPE IS A LOOKUP FAILURE, NOT AN EMPTY RESULT. A 200 with no body, or a body with
 * no `CreditNotes` key, tells us nothing about whether the document is there — and "nothing" is what
 * the caller would otherwise turn into permission to create a second one.
 *
 * THE ANSWER MUST BE COMPLETE. An unpaged Xero list response silently stops at 100 rows (verified
 * live, see PAGE_SIZE), so the request is explicitly paged and a page that FILLS is a lookup failure
 * rather than a result: a short page proves nothing follows it, a full one proves nothing at all.
 *
 * AND THE QUESTION MUST BE ASKABLE. The filter is a quoted `where` clause, so a number containing a
 * double quote or a backslash would change the clause's meaning rather than its value. `SCN-<cuid>`
 * never contains either — the guard is what makes that a checked fact instead of an assumption, and
 * it refuses as `unaskable` (no retry can clear it) rather than sending a question with two readings.
 *
 * THE NUMBER MUST ALSO BE OURS, AND A PREFIX IS NOT THAT (o3d-tfri r4). The whole fence rests on
 * `SCN-<primary key>` being unique by construction, which is what makes a document found under it
 * necessarily THIS credit note. The proof belongs where the primary key is —
 * `proveSupplierCreditNoteNumberIsMinted`, called by the poster BEFORE this function is reached — and
 * the shape test kept here is only a backstop for a caller that has no id to prove against. It is
 * deliberately not sufficient on its own: an operator's own `SCN-2026-114`, or a purchase-order
 * reference typed as `SCN-1` and shared by every credit against that PO, passes a prefix test while
 * breaking the premise entirely.
 *
 * The number is compared again on the way back rather than trusted from the filter: an ownership
 * fence that accepts "close enough" is not a fence.
 */
/** The two characters that would re-punctuate the quoted where-clause rather than sit inside it. */
const WHERE_CLAUSE_HAZARDS = ['"', '\\']

type XeroCreditNoteLookupResponse = {
  CreditNotes?: Array<{
    CreditNoteID?: unknown
    CreditNoteNumber?: unknown
    Type?: unknown
    Status?: unknown
  }>
  /** Returned alongside a paged request. Used only to fail closed, never to widen. */
  pagination?: { pageCount?: unknown }
}

type CreditNoteLookupDeps = {
  get: <T>(path: string) => Promise<{ ok: boolean; status: number; data?: T; error?: string }>
}

function asLookupString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export async function lookupXeroPurchaseCreditNoteByNumber(
  creditNoteNumber: string,
  deps: CreditNoteLookupDeps = { get: (path) => xeroGet(path) },
): Promise<PurchaseCreditNoteLookup> {
  const wanted = creditNoteNumber.trim()
  if (!wanted) return { ok: false, unaskable: true, error: 'the credit note carries no ledger number to look up' }

  if (!wanted.startsWith(MINTED_CREDIT_NOTE_NUMBER_PREFIX)) {
    return {
      ok: false,
      unaskable: true,
      error:
        `credit note number ${JSON.stringify(wanted)} was not minted by IMS (it does not start with `
        + `"${MINTED_CREDIT_NOTE_NUMBER_PREFIX}"), so a document found under it need not be this credit note — `
        + 'several credits against one purchase order used to share the PO reference. Re-record the credit note '
        + 'so it is queued under its own minted number',
    }
  }
  for (const hazard of WHERE_CLAUSE_HAZARDS) {
    if (wanted.includes(hazard)) {
      return {
        ok: false,
        unaskable: true,
        error:
          `credit note number ${JSON.stringify(wanted)} contains ${JSON.stringify(hazard)}, which would change `
          + "the meaning of Xero's quoted where-clause rather than be matched by it, so IMS cannot ask whether "
          + 'THIS number is already in the ledger',
      }
    }
  }

  const where = `Type=="${XERO_PURCHASE_CREDIT_NOTE_TYPE}" AND CreditNoteNumber=="${wanted}"`
  let res: { ok: boolean; status: number; data?: XeroCreditNoteLookupResponse; error?: string }
  try {
    res = await deps.get<XeroCreditNoteLookupResponse>(
      `CreditNotes?where=${encodeURIComponent(where)}&page=1&pageSize=${PAGE_SIZE}`,
    )
  } catch (error) {
    // A throw is a lookup failure like any other; letting it propagate would abort the entry with a
    // stack trace instead of the fail-closed refusal the caller knows how to describe.
    return { ok: false, error: `the credit-note lookup threw: ${String(error)}` }
  }

  if (!res.ok) return { ok: false, error: res.error ?? `credit-note lookup failed with HTTP ${res.status}` }
  if (!res.data || !Array.isArray(res.data.CreditNotes)) {
    return { ok: false, error: 'the credit-note lookup returned no CreditNotes array' }
  }

  const rows = res.data.CreditNotes
  if (rows.length >= PAGE_SIZE) {
    return {
      ok: false,
      error:
        `the credit-note lookup filled its page (${rows.length} documents at pageSize ${PAGE_SIZE}) for ${wanted}, `
        + 'so it cannot show that it saw every document under that number',
    }
  }
  const pageCount = res.data.pagination?.pageCount
  if (typeof pageCount === 'number' && pageCount > 1) {
    return { ok: false, error: `the credit-note lookup for ${wanted} spans ${pageCount} pages, so one page is not the whole answer` }
  }

  const claims: LedgerCreditNoteClaim[] = []
  for (const row of rows) {
    const number = asLookupString(row?.CreditNoteNumber)
    if (!number || number.toLowerCase() !== wanted.toLowerCase()) continue
    const type = asLookupString(row?.Type)
    // An absent Type is treated as a match: the endpoint returns it, so a missing one is a shape we do
    // not understand, and on this fence an unknown document counts.
    if (type !== undefined && type.toUpperCase() !== XERO_PURCHASE_CREDIT_NOTE_TYPE) continue
    const creditNoteId = asLookupString(row?.CreditNoteID)
    if (!creditNoteId) {
      // Something holds the number and the ledger did not say what. The least safe possible state to guess in.
      return { ok: false, error: `a document holds credit note number ${wanted} but the lookup returned no CreditNoteID` }
    }
    claims.push({ creditNoteId, creditNoteNumber: number, status: (asLookupString(row?.Status) ?? 'UNKNOWN').toUpperCase() })
  }

  return { ok: true, claims }
}

/**
 * audit-g5u2: create a SUPPLIER (purchase) credit note (ACCPAYCREDIT) in Xero — e.g. crediting a
 * duplicate freight bill. Resolves the SUPPLIER contact (vs the customer contact the sales credit
 * note uses).
 *
 * THE VERB IS NOT WHAT MAKES THIS SAFE, and both previous rounds thought it was.
 *
 * `POST /CreditNotes` is create-or-update on `CreditNoteNumber`. On the purchase side that number
 * USED NOT TO BE OURS — it was the supplier's own reference, or the PURCHASE ORDER's reference when
 * the operator left the optional field blank. Several credit notes against ONE purchase order is a
 * supported flow, so two blank-numbered credits carried the SAME number and the second overwrote the
 * first: payables understated by every credit but the last, no error on either side.
 *
 * ROUND 1 fixed that twice over — the number became `SCN-<primary key>`, and this poster was switched
 * to `PUT` (create-only) so a collision would be refused rather than absorbed. ROUND 2 undid the
 * second half, because create-only DUPLICATES after a lost response: Xero's `Idempotency-Key` lasts
 * six minutes, so a queued retry is unprotected, and ACCPAYCREDIT numbers are not required to be
 * unique, so a create-only replay does not collide — it creates a second document.
 *
 * ROUND 3: THAT DIAGNOSIS WAS RIGHT AND THE REMEDY DID NOT FOLLOW FROM IT. Round 2's answer was to go
 * back to POST and rely on it upserting, which is the SAME paragraph's premise turned around: a number
 * Xero does not require to be unique is not a key Xero can be assumed to match on. Whether POST
 * upserts an ACCPAYCREDIT by number cannot be established without a live call against an organisation
 * holding real payables, and o3d-batch-invnum already settled what to do with a premise like that —
 * it must not carry the irreversible write.
 *
 * So the replay is caught BEFORE the create, by asking the ledger whether the document is already
 * there ({@link lookupXeroPurchaseCreditNoteByNumber}), and that question is answerable only because
 * of round 1's surviving half: the number is ours and unique by construction, so a document under it
 * can only be this credit note. Found → its id is ADOPTED and nothing is sent. Absent, on a first
 * attempt → created. Absent on a REPLAY, or unanswerable → REFUSED, with the remedy named. There is
 * no guarantee on that last branch and none is claimed: refusing is recoverable by a person, a second
 * ACCPAYCREDIT is a mis-stated payables balance nobody is looking for.
 *
 * The verb STAYS POST, now that nothing rests on it: if Xero does upsert by number, a replay that
 * somehow got past the fence converges instead of duplicating, and if it does not, the fence is what
 * was doing the work anyway. What is NOT converged is the rule: a poster whose document number is not
 * minted by us belongs on PUT — `pushPurchaseBill` (o3d-6l3) still does, and must.
 *
 * The supplier's own reference is not lost and never was: it travels as `Reference`.
 *
 * `firstAttempt` IS REQUIRED AND HAS NO DEFAULT, on purpose. It is the only thing that turns "the
 * ledger shows nothing" into permission to create, so a caller that has not established whether IMS
 * already dispatched a create for this credit note must not be able to reach this by omission.
 *
 * `creditNote` IS REQUIRED FOR THE SAME REASON (o3d-tfri r4). The fence's premise is that the number
 * is OURS and unique by construction; the only thing that can establish that is the IMS credit note
 * the number is minted from, so the caller must name it. The proof runs FIRST — before the contact is
 * resolved, before the lookup, and before any request at all — because a number IMS cannot prove it
 * minted is a number no answer from the ledger can be trusted about, in either direction: a document
 * found under it might be somebody else's (adopting it links the wrong ledger row), and one not found
 * proves nothing about a replay of ours. Refusing is the only safe reading, and it costs nothing.
 */
export async function pushPurchaseCreditNote(
  data: CreditNoteData,
  status: string,
  opts: {
    /** True only when IMS has NEVER dispatched a create for this credit note. */
    firstAttempt: boolean
    /**
     * The IMS supplier credit note this row posts, as the sync row names it. The number on `data`
     * must be exactly the one this row's primary key mints, or nothing is sent (o3d-tfri r4).
     */
    creditNote: { referenceType: string; referenceId: string }
    idempotencyKey?: string
    supplierId?: string
    /** Seam for tests; production uses the live lookup. */
    lookup?: (creditNoteNumber: string) => Promise<PurchaseCreditNoteLookup>
  },
): Promise<{ success: boolean; creditNoteId?: string; error?: string; adopted?: boolean }> {
  // BEFORE ANY REQUEST — including the contact resolve, which CREATES a Xero contact as a side
  // effect. A number IMS cannot prove it minted must leave no trace in the ledger at all.
  const minted = proveSupplierCreditNoteNumberIsMinted({
    creditNoteNumber: data.creditNoteNumber,
    referenceType: opts.creditNote.referenceType,
    referenceId: opts.creditNote.referenceId,
  })
  if (!minted.ok) return { success: false, error: minted.reason }

  // A line with no decided tax type is refused BEFORE the contact round trip: nothing is created in the ledger.
  const taxTypeRefusal = purchaseDocumentTaxTypeRefusal(`Supplier credit note ${data.creditNoteNumber ?? '(no number)'}`, data)
  if (taxTypeRefusal) return { success: false, error: taxTypeRefusal }

  // o3d-q0x56.3: before the contact round trip and the ledger lookup. A foreign supplier credit note with no usable rate leaves no trace.
  const baseCurrency = await getBaseCurrencyCode()
  const rateProblem = foreignCurrencyRateProblem({
    currency: data.currency, baseCurrency, rateToBase: data.currencyRateToBase, what: `Supplier credit note ${data.creditNoteNumber ?? '(no number)'}`,
  })
  if (rateProblem) return { success: false, error: rateProblem }
  const rounding = await resolveUnitDpRoundingAccount({ lines: data.lines, lineAmountsIncludeTax: Boolean(data.lineAmountsIncludeTax), what: `Supplier credit note ${data.creditNoteNumber ?? '(no number)'}` })
  if (!rounding.ok) return { success: false, error: rounding.error }

  const contactResult = await findOrCreateContact(data.contactName, data.contactEmail, true, { supplierId: opts.supplierId })
  if (!contactResult.success || !contactResult.contactId) {
    return { success: false, error: `Contact error: ${contactResult.error}` }
  }
  for (const line of data.lines) {
    if (!line.accountCode) {
      return {
        success: false,
        error: `Line "${line.description}" is missing a purchase/expense account code for the supplier credit note.`,
      }
    }
  }

  // The fence, and it runs on EVERY attempt — including the first. A first attempt cannot have a
  // replay to find, but it can find a document a PREVIOUS sync row created, and it costs one read.
  const lookup = await (opts.lookup ?? lookupXeroPurchaseCreditNoteByNumber)(data.creditNoteNumber)
  const decision = decidePurchaseCreditNotePost({
    creditNoteNumber: data.creditNoteNumber,
    lookup,
    firstAttempt: opts.firstAttempt,
  })
  if (decision.action === 'refuse') return { success: false, error: decision.reason }
  if (decision.action === 'adopt') {
    return { success: true, creditNoteId: decision.creditNoteId, adopted: true, error: undefined }
  }

  const creditNote = buildXeroPurchaseCreditNote(data, status, contactResult.contactId, baseCurrency, rounding.account, rounding.rateOf)
  const res = await xeroPost<XeroCreditNoteResponse>('CreditNotes', creditNote, { idempotencyKey: opts.idempotencyKey })
  if (!res.ok || !res.data?.CreditNotes?.length) {
    return { success: false, error: res.error ?? 'Failed to create purchase credit note' }
  }
  return { success: true, creditNoteId: res.data.CreditNotes[0].CreditNoteID }
}

/**
 * audit-v08m: how much of a supplier credit note to allocate to a bill. The
 * allocation can never exceed (a) what the credit still has un-allocated
 * (RemainingCredit) or (b) what the bill still owes (AmountDue) — Xero rejects an
 * over-allocation, which would otherwise retry to permanent failure. Capping here
 * also makes a retry-after-success a safe no-op: once the credit is fully applied
 * RemainingCredit is 0, so this returns 0 and the caller skips the PUT. Rounded to
 * 2dp so floating-point noise can't push a cent over Xero's limit.
 */
export function resolveCreditNoteAllocationAmount(params: {
  requested: number
  remainingCredit: number
  amountDue: number
}): number {
  const capped = Math.min(params.requested, params.remainingCredit, params.amountDue)
  if (!Number.isFinite(capped) || capped <= 0) return 0
  return Math.round(capped * 100) / 100
}

/**
 * The decision table (o3d-h9pb, Codex round 2). R = requested, A = already allocated to THIS bill per the
 * credit note's own Allocations, RC = RemainingCredit, AD = AmountDue.
 *   A >= R                       -> already-allocated: idempotent success, no PUT (whatever RC / AD say).
 *   A <  R, min(R-A, RC, AD) > 0 -> put that residual.
 *   A <  R, RC = 0, AD > 0       -> refuse: credit exhausted (allocated to another document or refunded).
 *   A <  R, RC > 0, AD = 0       -> refuse: the bill has nothing due (settled by something else).
 *   A <  R, RC = 0, AD = 0       -> refuse: both, and none of it is our allocation.
 * Refusals never PUT and never report success.
 */
export function decideCreditNoteAllocation(p: {
  requested: number
  remainingCredit: number
  amountDue: number
  allocatedCents: number
  /** What the invoice-side document is called in the refusal text: 'bill' (supplier side, the default) or 'invoice' (sales side). */
  noun?: string
}): { action: 'put'; amount: number } | { action: 'already-allocated' } | { action: 'refuse'; reason: string } {
  const requestedCents = Math.round(p.requested * 100)
  if (p.allocatedCents >= requestedCents) return { action: 'already-allocated' }
  const need = (requestedCents - p.allocatedCents) / 100
  const amount = resolveCreditNoteAllocationAmount({ requested: need, remainingCredit: p.remainingCredit, amountDue: p.amountDue })
  if (amount > 0) return { action: 'put', amount }
  const noun = p.noun ?? 'bill'
  const have = `${(p.allocatedCents / 100).toFixed(2)} of the ${p.requested.toFixed(2)} requested is allocated to this ${noun}`
  const cause = p.remainingCredit <= 0 && p.amountDue <= 0
    ? `the credit note has no credit remaining and the ${noun} has nothing due (neither is explained by an allocation to this ${noun})`
    : p.remainingCredit <= 0
      ? `the credit note has no credit remaining (it was allocated to another document or refunded) while the ${noun} still has an amount due`
      : `the ${noun} has nothing due (it was settled by something other than this credit note) while the credit note still has credit`
  return { action: 'refuse', reason: `Nothing was allocated: ${cause}; ${have}. Resolve in Xero, then retry.` }
}

/** o3d-h9pb: the Idempotency-Key for ONE allocation PUT (see allocatePurchaseCreditNote). <= 128 chars. */
export function deriveAllocationIdempotencyKey(
  rowKey: string, creditNoteId: string, invoiceId: string, amountCents: number, alreadyAllocatedCents: number,
): string {
  const digest = createHash('sha256')
    .update([rowKey, creditNoteId.toLowerCase(), invoiceId.toLowerCase(), amountCents, alreadyAllocatedCents].join('|'))
    .digest('hex')
  return `ims-pcna-${digest}`
}

/** What every "PUT answered OK but did not confirm the allocation" failure starts with; the retry's completion proof is gated on it. */
export const ALLOCATION_NOT_CONFIRMED_MARK = 'Allocation not confirmed'

/**
 * Does the PUT response itself show THIS amount allocated to THIS bill? Requires an Allocation whose
 * Invoice.InvoiceID is the bill (case-insensitive) and whose Amount equals what was sent, to the cent.
 */
export function allocationConfirmedByResponse(allocations: unknown, invoiceId: string, sentCents: number): boolean {
  if (!Array.isArray(allocations)) return false
  const wanted = invoiceId.trim().toLowerCase()
  return allocations.some((entry) => {
    if (typeof entry !== 'object' || entry === null) return false
    const e = entry as { Amount?: unknown; Invoice?: { InvoiceID?: unknown } | null }
    const id = e.Invoice && typeof e.Invoice === 'object' ? e.Invoice.InvoiceID : undefined
    const amount = readXeroBalance(e.Amount)
    return typeof id === 'string' && id.trim().toLowerCase() === wanted && amount !== null && Math.round(amount * 100) === sentCents
  })
}

/**
 * A Xero allocation date as a calendar day. Xero's allocation `Date` is `/Date(1796947200000+0000)/` on a real
 * response (captured from the Demo company) and plain ISO on some reads; both read, anything else is null.
 */
export function allocationDay(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  // ISO: the calendar day AS WRITTEN, in the offset it carries (an `...T23:00:00-05:00` is the 12th, not the 13th UTC).
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(text)
  if (iso) {
    const day = `${iso[1]}-${iso[2]}-${iso[3]}`
    const parsed = new Date(`${day}T00:00:00Z`)
    return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day ? null : day
  }
  // .NET: `ms` is a UTC instant and `+hhmm` the offset it is written in, so the calendar day is that of ms + offset.
  const dotNet = /^\/Date\((-?\d+)(?:([+-])(\d{2})(\d{2}))?\)\/$/.exec(text)
  if (!dotNet) return null
  const ms = Number(dotNet[1])
  if (!Number.isFinite(ms)) return null
  const offsetMin = dotNet[2] ? (dotNet[2] === '-' ? -1 : 1) * (Number(dotNet[3]) * 60 + Number(dotNet[4])) : 0
  const shifted = new Date(ms + offsetMin * 60_000)
  return Number.isNaN(shifted.getTime()) ? null : shifted.toISOString().slice(0, 10)
}

/**
 * Cents allocated to `invoiceId` by allocations DATED `day`, or null when the collection is unreadable
 * (same fail-closed reading as `readAllocatedToInvoiceCents`).
 */
export function readAllocatedOnDayCents(allocations: unknown, invoiceId: string, day: string): number | null {
  if (readAllocatedToInvoiceCents(allocations, invoiceId) === null) return null
  const wanted = invoiceId.trim().toLowerCase()
  let cents = 0
  for (const entry of allocations as Array<{ Amount?: unknown; Date?: unknown; IsDeleted?: unknown; Invoice?: { InvoiceID?: string } }>) {
    if (entry.IsDeleted === true) continue
    if (entry.Invoice?.InvoiceID?.trim().toLowerCase() !== wanted) continue
    if (allocationDay(entry.Date) !== day) continue
    cents += Math.round((readXeroBalance(entry.Amount) ?? 0) * 100)
  }
  return cents
}

/**
 * On a RETRY of an allocation row, is the whole requested allocation already in Xero, from this
 * attempt's earlier PUT? Xero may apply the allocation and answer 200 without the fields that confirm it
 * (allocatePurchaseCreditNote reports that as a failure and promises the retry re-reads the credit note). The
 * ledger fence, which runs before that re-read, would see the applied allocation (requested amount and date) as an
 * earlier attempt and refuse the retry, so the row would end FAILED although the bill is fully allocated.
 *
 * True ONLY when a fresh read of THE credit note (identity-bound) shows allocations to THIS bill, dated the day this
 * post sends, adding up to at least the requested amount. Anything unreadable or short is false: the fence then
 * judges the retry exactly as before. It only ever reads; it never sends a second PUT.
 */
export async function creditNoteAllocationAlreadyComplete(
  params: { creditNoteId: string; invoiceId: string; amount: number; date: string },
): Promise<boolean> {
  const requestedCents = Math.round(Math.round(params.amount * 100))
  if (!Number.isFinite(requestedCents) || requestedCents <= 0) return false
  const res = await xeroGet<{ CreditNotes?: unknown }>(`CreditNotes/${params.creditNoteId}`)
  if (!res.ok) return false
  const read = readSingleXeroDocument<{ Allocations?: unknown }>(res.data, 'CreditNotes', 'CreditNoteID', params.creditNoteId)
  if (read.status === 'unreadable') return false
  const onDay = readAllocatedOnDayCents(read.document.Allocations, params.invoiceId, params.date.slice(0, 10))
  return onDay !== null && onDay >= requestedCents
}

/**
 * The wiring of the PURCHASE_CREDIT_NOTE_ALLOCATION completion proof, in one exported place so the processor and the
 * tests run the SAME code. The returned proof is true ONLY when ALL of these hold:
 *
 *  1. THIS row's own `allocationPutSentAt` is set: the durable record, written immediately before the PUT and never
 *     cleared, that an earlier attempt was about to send it. It is NOT read from the row's last error text, which any
 *     later transient failure (a rate limit during the read-back) rewrites. `remoteAttemptedAt` is not enough either: it
 *     is written before the ledger fence decides, so a first attempt the fence REFUSED carries it too, and that
 *     refusal must stay a refusal.
 *  2. No OTHER row of this credit note and bill is one IMS cannot prove never reached Xero (ledger-standing.ts: a row
 *     that is anything but proven-not-posted, a never-attempted cancelled row without that proof included). The
 *     one-allocation-per-credit-note-and-bill assumption is checked, not assumed: with such a row the allocations in
 *     Xero cannot be attributed to this one. This fails safe: the fence then judges the retry as before.
 *  3. A fresh read of the credit note shows the whole requested amount allocated to the bill on the posting date.
 *  4. The claim fence passes, so a row an operator cancelled or moved while this worker held a stale claim is not flipped
 *     to SYNCED. When it does not, the fence's own result is RETURNED (`{ refused }`), so the row is handed back as that
 *     result says, not marked failed by a second ledger probe.
 *
 * Anything else, a throw included, is false and the fence judges the retry exactly as before.
 */
export type AllocationProofDb = {
  accountingSyncLog: {
    findUnique: (args: { where: { id: string }; select: { allocationPutSentAt: true } }) => Promise<{ allocationPutSentAt: Date | null } | null>
    findMany: (args: {
      where: {
        connector: string; type: 'PURCHASE_CREDIT_NOTE_ALLOCATION'; id: { not: string }
        OR: Array<{ referenceType: string; referenceId: string } | { payload: { path: string[]; string_contains: string; mode: 'insensitive' } }>
      }
      select: typeof LEDGER_STANDING_SELECT & { id: true; payload: true }
    }) => Promise<Array<LedgerStandingRow & { id: string; payload: unknown }>>
  }
}

export function purchaseCreditNoteAllocationCompletionProof(params: {
  db: AllocationProofDb
  connector: string
  entryId: string
  referenceType: string
  referenceId: string
  payload: unknown
  creditNoteId: string
  invoiceId: string
  amount: number
  date: string
  /** The claim fence (`lease.fenceBeforeRemoteWrite`), run before a success is returned; its refusal is passed back as is. */
  fence: () => Promise<{ ok: true } | { ok: false; result: { success: boolean; error?: string } }>
}): () => Promise<boolean | { refused: { success: boolean; error?: string } }> {
  return async () => {
    const row = await params.db.accountingSyncLog.findUnique({ where: { id: params.entryId }, select: { allocationPutSentAt: true } })
    if (!row?.allocationPutSentAt) return false

    const { settlementDocumentAnchorFilters } = await import('@/lib/domain/accounting/money-post-document')
    const { attemptCouldBeTheSameDocument } = await import('@/lib/domain/accounting/followup-retry-guard')
    const type = 'PURCHASE_CREDIT_NOTE_ALLOCATION' as const
    const others = await params.db.accountingSyncLog.findMany({
      where: {
        connector: params.connector, type, id: { not: params.entryId },
        OR: [
          { referenceType: params.referenceType, referenceId: params.referenceId },
          ...settlementDocumentAnchorFilters(type, params.payload).map((filter) => ({ payload: filter })),
        ],
      },
      select: { ...LEDGER_STANDING_SELECT, id: true, payload: true },
    })
    // Any other row that MAY have reached the ledger (ledger-standing.ts decides what that means: attempted, synced, live work, unknown).
    const rival = others.some((o) => mayHaveReachedLedger(o) && attemptCouldBeTheSameDocument(type, o.payload, params.payload))
    if (rival) return false

    const complete = await creditNoteAllocationAlreadyComplete({ creditNoteId: params.creditNoteId, invoiceId: params.invoiceId, amount: params.amount, date: params.date })
    if (!complete) return false
    const fence = await params.fence()
    return fence.ok ? true : { refused: fence.result }
  }
}

type XeroCreditNoteRemainingResponse = {
  CreditNotes?: Array<{ CreditNoteID: string; RemainingCredit?: number }>
}
type XeroInvoiceDueResponse = {
  Invoices?: Array<{ InvoiceID: string; AmountDue?: number }>
}

/**
 * audit-v08m: allocate a posted supplier credit note (ACCPAYCREDIT) against the
 * bill it offsets, so the bill stops showing as outstanding in Xero's AP aging.
 * Idempotent: re-reads the credit's RemainingCredit and the bill's AmountDue
 * first, so a retry after a partial/successful allocation only applies the
 * residual (or nothing). Returns allocatedAmount=0 when there is nothing left to
 * apply (already settled), which the caller treats as success.
 */
export async function allocatePurchaseCreditNote(
  params: { creditNoteId: string; invoiceId: string; amount: number; date: string },
  opts?: {
    idempotencyKey?: string; /** 'invoice' on the sales side; the supplier side says 'bill'. */ documentNoun?: string
    /**
     * Awaited immediately before the PUT, after every read and decision: the caller's durable record that the PUT is
     * about to leave. A throw means the record could not be made, and then NO PUT is sent. The record is conditional on the
     * caller still holding its claim: when it does not, the callback returns `{ refused }` and NO PUT is sent either.
     */
    beforePut?: () => Promise<void | { refused: string }>
  },
): Promise<{
  success: boolean
  allocatedAmount?: number
  error?: string
  /** Present when a PUT WAS made but did not cover the whole request. */
  partial?: { allocatedNow: number; totalAllocatedToThisBill: number; requested: number; shortfall: number }
}> {
  const noun = opts?.documentNoun ?? 'bill'
  const cnRes = await xeroGet<XeroCreditNoteRemainingResponse>(`CreditNotes/${params.creditNoteId}`)
  if (!cnRes.ok) {
    return { success: false, error: cnRes.error ?? 'Credit note not found in Xero for allocation' }
  }
  // o3d-h9pb: the allocation amount is sized from these two documents, so each must be the one asked
  // for. Unreadable is UNKNOWN: nothing is allocated, and it is reported as a failure, not as zero.
  const cnRead = readSingleXeroDocument<{ CreditNoteID?: string; RemainingCredit?: unknown; Allocations?: unknown }>(
    cnRes.data, 'CreditNotes', 'CreditNoteID', params.creditNoteId)
  if (cnRead.status === 'unreadable') {
    return { success: false, error: `Credit note not read from Xero for allocation: ${cnRead.reason}` }
  }
  const remainingCredit = readXeroBalance(cnRead.document.RemainingCredit)
  if (remainingCredit === null) {
    return { success: false, error: 'Credit note read from Xero states no readable RemainingCredit, so IMS cannot tell how much can be allocated' }
  }

  const billRes = await xeroGet<XeroInvoiceDueResponse>(`Invoices/${params.invoiceId}`)
  if (!billRes.ok) {
    return { success: false, error: billRes.error ?? `${noun === 'bill' ? 'Bill' : 'Invoice'} not found in Xero for allocation` }
  }
  const billRead = readSingleXeroDocument<{ InvoiceID?: string; AmountDue?: unknown }>(
    billRes.data, 'Invoices', 'InvoiceID', params.invoiceId)
  if (billRead.status === 'unreadable') {
    return { success: false, error: `${noun === 'bill' ? 'Bill' : 'Invoice'} not read from Xero for allocation: ${billRead.reason}` }
  }
  const amountDue = readXeroBalance(billRead.document.AmountDue)
  if (amountDue === null) {
    return { success: false, error: `${noun === 'bill' ? 'Bill' : 'Invoice'} read from Xero states no readable AmountDue, so IMS cannot tell how much can be allocated` }
  }

  // o3d-h9pb (Codex round 2): a ZERO computed amount is not "already allocated". RemainingCredit 0 can mean
  // the credit went to ANOTHER bill (or was refunded); AmountDue 0 can mean something ELSE settled this
  // bill. Only the credit note's own Allocations can say that OUR allocation exists.
  const requested = Math.round(params.amount * 100) / 100
  if (!Number.isFinite(requested) || requested <= 0) {
    return { success: false, error: `The requested allocation amount (${params.amount}) is not a positive amount, so nothing was allocated` }
  }
  const allocatedCents = readAllocatedToInvoiceCents(cnRead.document.Allocations, params.invoiceId)
  if (allocatedCents === null) {
    return { success: false, error: `Credit note read from Xero states no readable Allocations, so IMS cannot tell whether it is already allocated to this ${noun}` }
  }
  const decision = decideCreditNoteAllocation({ requested, remainingCredit, amountDue, allocatedCents, noun })
  if (decision.action === 'already-allocated') return { success: true, allocatedAmount: 0 }
  if (decision.action === 'refuse') return { success: false, error: decision.reason }
  const allocateAmount = decision.amount

  // o3d-h9pb (Codex round 5), half 1: ONE KEY PER DISTINCT ALLOCATION. The processor's key is derived from
  // the row, so a retry that sends a DIFFERENT residual would reuse it; inside Xero's idempotency window
  // Xero may replay the first response or reject the changed body. The key sent is therefore derived from
  // the row's key + credit note + bill + amount + what was already allocated: the same residual reuses its
  // key (a safe replay), a different residual gets its own.
  const sentCents = Math.round(allocateAmount * 100)
  const putOpts = opts?.idempotencyKey
    ? { ...opts, idempotencyKey: deriveAllocationIdempotencyKey(opts.idempotencyKey, params.creditNoteId, params.invoiceId, sentCents, allocatedCents) }
    : opts
  if (opts?.beforePut) {
    try {
      const recorded = await opts.beforePut()
      if (recorded && typeof recorded === 'object' && 'refused' in recorded) return { success: false, error: recorded.refused }
    } catch (error) {
      return { success: false, error: `Allocation not sent: the record that it was about to be sent could not be written (${error instanceof Error ? error.message : String(error)}). Nothing was sent to Xero; retry.` }
    }
  }
  const res = await xeroPut<{ Allocations?: unknown }>(
    `CreditNotes/${params.creditNoteId}/Allocations`,
    { Allocations: [{ Invoice: { InvoiceID: params.invoiceId }, Amount: allocateAmount, Date: params.date }] },
    putOpts,
  )
  if (!res.ok) {
    return { success: false, error: res.error ?? 'Failed to allocate credit note to bill' }
  }
  // Half 2: a 200 is not proof of WHAT was applied (a replayed response describes the FIRST request). Completion
  // is claimed only from the response's own Allocation for this bill and this amount. Strict by design: if the
  // response does not confirm it, the failure is safe, because the retry recomputes the residual from the
  // credit note's Allocations (an applied allocation is then seen as applied and the retry is a no-op).
  if (!allocationConfirmedByResponse(res.data?.Allocations, params.invoiceId, sentCents)) {
    return {
      success: false,
      error: `${ALLOCATION_NOT_CONFIRMED_MARK}: Xero answered OK but its response does not show ${allocateAmount.toFixed(2)} allocated to this ${noun}, `
        + 'so IMS cannot tell whether it was applied (a replayed or changed response looks like this). No completion is claimed; retry, which re-reads the credit note and sends only what is still missing.',
    }
  }
  // o3d-h9pb (Codex round 4): success means the bill now holds the WHOLE requested amount. A PUT capped by
  // the credit (or the bill's amount due) leaves a shortfall that nothing would otherwise retry or record,
  // so it is reported as a failure that says a PARTIAL allocation WAS made. The retry is safe: the
  // residual is computed from the credit note's own Allocations, so it sends only the remainder.
  const totalCents = allocatedCents + sentCents
  const requestedCents = Math.round(requested * 100)
  if (totalCents >= requestedCents) return { success: true, allocatedAmount: allocateAmount }
  const partial = {
    allocatedNow: allocateAmount,
    totalAllocatedToThisBill: totalCents / 100,
    requested,
    shortfall: (requestedCents - totalCents) / 100,
  }
  return {
    success: false,
    allocatedAmount: allocateAmount,
    partial,
    error: withLedgerCheck(`PARTIAL allocation: ${allocateAmount.toFixed(2)} was allocated to this ${noun} just now (${partial.totalAllocatedToThisBill.toFixed(2)} of the `
      + `${requested.toFixed(2)} requested is now allocated; ${partial.shortfall.toFixed(2)} is still outstanding) because the credit note's remaining credit `
      + `(${remainingCredit.toFixed(2)}) or the ${noun}'s amount due (${amountDue.toFixed(2)}) was smaller than the request. Allocate the rest in Xero or add credit, `
      + 'then retry: a retry sends only the remainder.'),
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// o3d-hqvrp.39 - SETTLING A POSTED SALES CREDIT NOTE (behind xero_credit_note_allocation_enabled; see lib/domain/accounting/credit-note-allocation.ts).
// ---------------------------------------------------------------------------------------------------------------------------------------------

export type CreditNoteSettlementBalances =
  | {
      ok: true
      remainingCredit: number
      amountDue: number | null
      /** The invoice's AmountPaid in Xero: "sum of payments received for invoice", cash receipts only (applied credit is AmountCredited, not read). Null when no invoice was asked for or it is unreadable. */
      amountPaid: number | null
      creditNoteStatus: string | null
      /** o3d-0lpnb: the credit note's Total (null when unreadable), so a credit note IMS did not raise that credits exactly this much can be held as a possible duplicate. */
      creditNoteTotal?: number | null
      /** o3d-pnc8p (IOSS case 2): the invoice's Status; a VOIDED invoice (a combined order) is never settled against. Null when not asked for or unreadable. */
      invoiceStatus?: string | null
    }
  | { ok: false; error: string }

/**
 * What a settlement is sized from, READ FROM XERO: the credit note's RemainingCredit (and Status) and, for an allocation, the invoice's AmountDue. Both
 * documents are read through `readSingleXeroDocument`, so a response about some OTHER document, or two of them, is UNKNOWN and nothing is sent - never a zero.
 * Reads only; it is called before the claim fence and writes nothing.
 */
export async function readCreditNoteSettlementBalances(creditNoteId: string, invoiceId: string | null): Promise<CreditNoteSettlementBalances> {
  const cnRes = await xeroGet<{ CreditNotes?: Array<{ CreditNoteID?: string; RemainingCredit?: unknown; Status?: unknown; Total?: unknown }> }>(`CreditNotes/${creditNoteId}`)
  if (!cnRes.ok) return { ok: false, error: cnRes.error ?? 'Credit note not found in Xero for allocation' }
  const cnRead = readSingleXeroDocument<{ CreditNoteID?: string; RemainingCredit?: unknown; Status?: unknown; Total?: unknown }>(cnRes.data, 'CreditNotes', 'CreditNoteID', creditNoteId)
  if (cnRead.status === 'unreadable') return { ok: false, error: `Credit note not read from Xero for settlement: ${cnRead.reason}` }
  const remainingCredit = readXeroBalance(cnRead.document.RemainingCredit)
  if (remainingCredit === null) return { ok: false, error: 'Credit note read from Xero states no readable RemainingCredit, so IMS cannot tell how much can be settled' }
  const creditNoteStatus = typeof cnRead.document.Status === 'string' ? cnRead.document.Status : null
  const creditNoteTotal = readXeroBalance(cnRead.document.Total)
  let amountDue: number | null = null
  let amountPaid: number | null = null
  let invoiceStatus: string | null = null
  if (invoiceId) {
    const invRes = await xeroGet<XeroInvoiceDueResponse>(`Invoices/${invoiceId}`)
    if (!invRes.ok) return { ok: false, error: invRes.error ?? 'Invoice not found in Xero for settlement' }
    const invRead = readSingleXeroDocument<{ InvoiceID?: string; AmountDue?: unknown; AmountPaid?: unknown; Status?: unknown }>(invRes.data, 'Invoices', 'InvoiceID', invoiceId)
    if (invRead.status === 'unreadable') return { ok: false, error: `Invoice not read from Xero for settlement: ${invRead.reason}` }
    amountDue = readXeroBalance(invRead.document.AmountDue)
    if (amountDue === null) return { ok: false, error: 'Invoice read from Xero states no readable AmountDue, so IMS cannot tell how much can be allocated' }
    // o3d-0olzx: what Xero says the invoice has RECEIVED. Unreadable is UNKNOWN (null), never zero: the refund path refuses on it, the allocation path does not need it.
    amountPaid = readXeroBalance(invRead.document.AmountPaid)
    invoiceStatus = typeof invRead.document.Status === 'string' ? invRead.document.Status.toUpperCase() : null
  }
  return { ok: true, remainingCredit, amountDue, amountPaid, creditNoteStatus, creditNoteTotal, invoiceStatus }
}

/** The Idempotency-Key for ONE refund payment (<= 128 chars): the row's key plus the exact request, so a changed request never reuses a key. */
export function deriveCreditNoteRefundIdempotencyKey(rowKey: string, creditNoteId: string, accountId: string, amountCents: number): string {
  const digest = createHash('sha256').update([rowKey, creditNoteId.toLowerCase(), accountId.toLowerCase(), amountCents].join('|')).digest('hex')
  return `ims-cnrf-${digest}`
}

/**
 * Pay a posted sales credit note OUT as a refund: a Xero Payment against the credit note (`CreditNote.CreditNoteID`, the refund shape of the Payments
 * API) from the bank or clearing account the original receipt used. `currencyRate` is IMS's settlement rate for the cash-out (the rate as is, 6 dp, never inverted; absent
 * for a base-currency refund), so Xero books the realised FX gain or loss at IMS's rate - the same field and the same rate source a receipt carries.
 *
 * Idempotent: the credit note's RemainingCredit is read first and a refund larger than it is REFUSED (nothing sent). A retry of a refund that
 * landed is answered by the ledger fence's probe before this runs, and carries the row's Idempotency-Key and IMS's own `Reference` mark besides.
 * The CALLER proves the claim immediately before this call (`lease.fenceBeforeRemoteWrite`).
 */
export async function refundSalesCreditNote(
  params: { creditNoteId: string; accountId: string; amount: number; date: string; currencyRate?: number; reference: string },
  opts: { idempotencyKey: string; requireConnection?: RequiredXeroConnection },
): Promise<{ success: boolean; paymentId?: string; error?: string }> {
  const amount = Math.round(params.amount * 100) / 100
  if (!Number.isFinite(amount) || amount <= 0) return { success: false, error: `The refund amount (${params.amount}) is not a positive amount, so nothing was paid` }
  const balances = await readCreditNoteSettlementBalances(params.creditNoteId, null)
  if (!balances.ok) return { success: false, error: balances.error }
  if (balances.creditNoteStatus !== 'AUTHORISED') {
    return { success: false, error: withLedgerCheck(`Nothing was paid: the credit note is ${balances.creditNoteStatus ?? 'in an unreadable status'} in Xero, and only an authorised credit note can be refunded. Authorise it in Xero, then retry.`) }
  }
  const amountCents = Math.round(amount * 100)
  if (Math.round(balances.remainingCredit * 100) < amountCents) {
    return { success: false, error: withLedgerCheck(`Nothing was paid: the credit note has ${balances.remainingCredit.toFixed(2)} credit remaining in Xero, less than the ${amount.toFixed(2)} refund (it was allocated or refunded already). Resolve in Xero, then retry.`) }
  }
  const res = await xeroPost<{ Payments?: Array<{ PaymentID: string }> }>('Payments', {
    CreditNote: { CreditNoteID: params.creditNoteId },
    Account: { AccountID: params.accountId },
    Date: params.date,
    Amount: amount,
    ...(params.currencyRate !== undefined ? { CurrencyRate: params.currencyRate } : {}),
    Reference: params.reference,
  }, {
    idempotencyKey: deriveCreditNoteRefundIdempotencyKey(opts.idempotencyKey, params.creditNoteId, params.accountId, amountCents),
    ...(opts.requireConnection ? { requireConnection: opts.requireConnection } : {}),
  })
  if (!res.ok) return { success: false, error: res.error ?? 'Failed to post the refund payment against the credit note' }
  const paymentId = res.data?.Payments?.[0]?.PaymentID
  if (!paymentId) return { success: false, error: 'Xero answered OK but returned no payment id for the refund, so IMS cannot tell whether it was applied. No completion is claimed; retry re-reads the credit note and the ledger probe looks for the payment first.' }
  return { success: true, paymentId }
}
