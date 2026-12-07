/**
 * The live Xero reads and the allocation call behind `StoreCreditSettlementDeps` (see ./store-credit-settlement.ts). Kept apart so the decisions can be
 * tested without the transport.
 */

import { allocatePurchaseCreditNote } from './credit-notes'
import { findXeroContactReadOnly } from './contacts'
import { xeroGet } from './api'
import { lookupSalesCreditNoteByNumber } from './order-credit-notes'
import { readSingleXeroDocument, readXeroBalance } from './single-document'
import { toDecimal } from '@/lib/domain/math/decimal'
import type { CreditNoteFacts } from '@/lib/domain/accounting/store-credit-settlement'
import type { StoreCreditSettlementDeps } from './store-credit-settlement'

type XeroCreditNoteBody = {
  CreditNoteID?: unknown; CreditNoteNumber?: unknown; Type?: unknown; Status?: unknown; CurrencyCode?: unknown
  Contact?: { ContactID?: unknown } | null; Total?: unknown; RemainingCredit?: unknown; Allocations?: unknown
}

function sumAllocations(allocations: unknown): number | null {
  if (!Array.isArray(allocations)) return null
  let cents = 0
  for (const entry of allocations) {
    if (typeof entry !== 'object' || entry === null) return null
    const amount = readXeroBalance((entry as { Amount?: unknown }).Amount)
    if (amount === null) return null
    cents += Math.round(amount * 100)
  }
  return cents / 100
}

export function liveStoreCreditSettlementDeps(input: {
  contact: { name: string; email?: string | null; customerId?: string }
  accounts: StoreCreditSettlementDeps['accounts']
  idempotencyKey: (operation: string) => string
}): StoreCreditSettlementDeps {
  return {
    accounts: input.accounts,
    async readInvoiceContact() {
      const read = await findXeroContactReadOnly(input.contact.name, input.contact.email, input.contact.customerId ? { customerId: input.contact.customerId } : undefined)
      return read.success ? { ok: true, contactId: read.contactId } : { ok: false, error: read.error }
    },
    async readCreditNote(number) {
      const looked = await lookupSalesCreditNoteByNumber(number)
      if (!looked.ok) return { ok: false, error: looked.error }
      // A voided note and its replacement share a number: only an approved one counts, as the plugin this reproduces does.
      const live = looked.found.length > 1 ? looked.found.filter((f) => f.status === 'AUTHORISED') : looked.found
      if (live.length !== 1) return { ok: true, facts: null }
      const id = live[0].creditNoteId
      const res = await xeroGet(`CreditNotes/${encodeURIComponent(id)}`)
      if (!res.ok) return { ok: false, error: res.error ?? `HTTP ${res.status}` }
      const read = readSingleXeroDocument<XeroCreditNoteBody>(res.data, 'CreditNotes', 'CreditNoteID', id)
      if (read.status === 'unreadable') return { ok: false, error: read.reason }
      const d = read.document
      const total = readXeroBalance(d.Total)
      const remaining = readXeroBalance(d.RemainingCredit)
      const allocated = sumAllocations(d.Allocations)
      if (total === null || remaining === null || allocated === null || typeof d.Status !== 'string' || typeof d.CurrencyCode !== 'string') {
        return { ok: false, error: 'Xero states no readable total, remaining credit, allocations, status or currency for the credit note' }
      }
      const facts: CreditNoteFacts = {
        creditNoteId: id,
        number,
        type: typeof d.Type === 'string' ? d.Type.toUpperCase() : '',
        status: d.Status.toUpperCase(),
        currency: d.CurrencyCode,
        contactId: d.Contact && typeof d.Contact.ContactID === 'string' ? d.Contact.ContactID : null,
        total: toDecimal(total),
        remaining: toDecimal(remaining),
        allocated: toDecimal(allocated),
      }
      return { ok: true, facts }
    },
    async allocate(params) {
      // The sales-side use of the one idempotent allocation call: it reads what the note has already allocated to THIS invoice and sends only what is missing.
      const res = await allocatePurchaseCreditNote(
        { creditNoteId: params.creditNoteId, invoiceId: params.invoiceId, amount: params.amount, date: params.date },
        { idempotencyKey: input.idempotencyKey(params.operation), documentNoun: 'invoice' },
      )
      return { success: res.success, allocatedAmount: res.allocatedAmount, error: res.error }
    },
  }
}
