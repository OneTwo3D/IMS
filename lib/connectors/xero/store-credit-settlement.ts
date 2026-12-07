/**
 * THE XERO HALF OF STORE-CREDIT SETTLEMENT (lib/domain/accounting/store-credit-settlement.ts says what is decided; this reads Xero and does it).
 *
 *   prepareStoreCreditSettlement  BEFORE the invoice is posted: reads the refund credit notes the plan names and the invoice's contact, decides per credit
 *                                 (allocate / marked 813 fallback), and returns the extra lines the invoice carries. Writes nothing; a refusal sends nothing.
 *   settleStoreCreditAllocations  AFTER the invoice is posted: allocates each credit note to it. Idempotent: the allocation call reads what the note has
 *                                 already allocated to this invoice and sends only what is missing, so a retry never allocates twice.
 *
 * Every Xero read and write goes through `deps`, so the decisions are tested without a ledger.
 */

import {
  buildStoreCreditLines,
  isMarkedStoreCreditLine,
  planCreditNoteAllocation,
  splitSettlementPlan,
  storeCreditNoteNumber,
  storeCreditUnknownOriginRefusal,
  type CreditNoteFacts,
  type StoreCreditInvoiceLine,
  type StoreCreditSettlementPlan,
} from '@/lib/domain/accounting/store-credit-settlement'
import { addMoney, toDecimal, type Decimal } from '@/lib/domain/math/decimal'

export type StoreCreditSettlementDeps = {
  /** The approved customer credit note numbered `number`, with what Xero holds on it. `facts: null` = Xero answered and holds none (or several). ok:false = unanswered. */
  readCreditNote(number: string): Promise<{ ok: true; facts: CreditNoteFacts | null } | { ok: false; error: string }>
  /** The invoice's Xero contact (read only, never created). contactId null = Xero holds none. */
  readInvoiceContact(): Promise<{ ok: true; contactId: string | null } | { ok: false; error: string }>
  /** Allocates (idempotently) a credit note to the invoice. */
  allocate(params: { creditNoteId: string; invoiceId: string; amount: number; date: string; operation: string }): Promise<{ success: boolean; allocatedAmount?: number; error?: string }>
  accounts: { issued: string | null | undefined; sold: string | null | undefined; fx: string | null | undefined }
}

export type PlannedAllocation = {
  refundId: number
  creditNoteId: string
  creditNoteNumber: string
  amount: number
  codes: string[]
}

export type StoreCreditFallback = { refundId: number; codes: string[]; gross: Decimal; reason: string }

export type PreparedStoreCreditSettlement =
  | { ok: false; error: string }
  | { ok: true; extraLines: StoreCreditInvoiceLine[]; allocations: PlannedAllocation[]; fallbacks: StoreCreditFallback[] }

export async function prepareStoreCreditSettlement(
  plan: StoreCreditSettlementPlan,
  context: { currency: string; existingLines: ReadonlyArray<{ description?: unknown }> },
  deps: StoreCreditSettlementDeps,
): Promise<PreparedStoreCreditSettlement> {
  // A marked line already on the payload did not come from here: two writers of one liability line is exactly how a credit is cleared twice.
  if (context.existingLines.some(isMarkedStoreCreditLine)) {
    return { ok: false, error: 'NOTHING WAS SENT. The invoice already carries a line with the store-credit marker, which only the settlement writes, so it is refused rather than clear the credit twice.' }
  }
  const split = splitSettlementPlan(plan)
  if ('unknown' in split) return { ok: false, error: storeCreditUnknownOriginRefusal(plan) }

  // One credit note can stand behind several coupons: group by refund, so each note is judged once, for the sum drawn from it.
  const byRefund = new Map<number, { gross: Decimal; codes: string[] }>()
  for (const r of split.refunds) {
    const entry = byRefund.get(r.refundId) ?? { gross: toDecimal(0), codes: [] }
    entry.gross = addMoney(entry.gross, r.gross)
    entry.codes.push(r.code)
    byRefund.set(r.refundId, entry)
  }

  let issued = split.issued
  let fxDifference = toDecimal(0)
  const allocations: PlannedAllocation[] = []
  const fallbacks: StoreCreditFallback[] = []

  if (byRefund.size > 0) {
    const contact = await deps.readInvoiceContact()
    // Unanswered is not "no contact": nothing is posted on a guess. A retry asks again.
    if (!contact.ok) return { ok: false, error: `NOTHING WAS SENT. The invoice's Xero contact could not be read, so whether the refund credit note can be applied to it is unknown (${contact.error}). The row is retried.` }
    for (const [refundId, entry] of byRefund) {
      const number = storeCreditNoteNumber(refundId)
      const read = await deps.readCreditNote(number)
      if (!read.ok) return { ok: false, error: `NOTHING WAS SENT. Credit note ${number} could not be read from Xero, so whether it can be applied to the invoice is unknown (${read.error}). The row is retried.` }
      const decision = planCreditNoteAllocation({ gross: entry.gross, currency: context.currency, invoiceContactId: contact.contactId, creditNote: read.facts, fxAccount: deps.accounts.fx ?? null })
      if (decision.kind === 'allocate') {
        allocations.push({ refundId, creditNoteId: decision.creditNoteId, creditNoteNumber: decision.creditNoteNumber, amount: decision.amount.toNumber(), codes: entry.codes })
        if (decision.fxDifference !== null) fxDifference = addMoney(fxDifference, decision.fxDifference)
      } else {
        fallbacks.push({ refundId, codes: entry.codes, gross: entry.gross, reason: `credit note ${number}: ${decision.reason}` })
        issued = addMoney(issued, entry.gross)
      }
    }
  }

  const built = buildStoreCreditLines({ issued, sold: split.sold, currency: context.currency, issuedAccount: deps.accounts.issued, soldAccount: deps.accounts.sold, fxDifference, fxAccount: deps.accounts.fx })
  if (!built.ok) return { ok: false, error: `NOTHING WAS SENT. Store credit cannot be settled on this invoice: ${built.error}.` }
  return { ok: true, extraLines: built.lines, allocations, fallbacks }
}

export type StoreCreditAllocationOutcome = { creditNoteNumber: string; amount: number; ok: boolean; error?: string }

/**
 * AFTER THE INVOICE IS POSTED: apply each planned credit note to it. Never throws, and never fails the posted invoice: an allocation that did not go through is
 * reported to the caller, which raises a review item (the invoice stands at the full value and the note stays open until a person applies it). Retrying is safe:
 * `deps.allocate` is idempotent, so a note already allocated to this invoice is a no-op, not a second allocation.
 */
export async function settleStoreCreditAllocations(
  allocations: ReadonlyArray<PlannedAllocation>,
  invoice: { invoiceId: string; date: string },
  deps: Pick<StoreCreditSettlementDeps, 'allocate'>,
  /** Asked before EACH allocation is sent (the processor's claim fence): a refusal means nothing is sent for that note and it is reported like any failed allocation. */
  fence?: () => Promise<{ ok: true } | { ok: false; error: string }>,
): Promise<StoreCreditAllocationOutcome[]> {
  const out: StoreCreditAllocationOutcome[] = []
  for (const a of allocations) {
    if (fence) {
      const allowed = await fence()
      if (!allowed.ok) {
        out.push({ creditNoteNumber: a.creditNoteNumber, amount: a.amount, ok: false, error: `not sent: ${allowed.error}` })
        continue
      }
    }
    try {
      const res = await deps.allocate({ creditNoteId: a.creditNoteId, invoiceId: invoice.invoiceId, amount: a.amount, date: invoice.date, operation: `sc-alloc-${a.refundId}` })
      out.push({ creditNoteNumber: a.creditNoteNumber, amount: a.amount, ok: res.success, ...(res.success ? {} : { error: res.error ?? 'the allocation failed' }) })
    } catch (error) {
      out.push({ creditNoteNumber: a.creditNoteNumber, amount: a.amount, ok: false, error: String(error) })
    }
  }
  return out
}
