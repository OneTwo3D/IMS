import assert from 'node:assert/strict'
import test, { beforeEach, mock } from 'node:test'

/**
 * The credit-note allocation of a store-credit invoice against a STATEFUL fake ledger, through the real production reads and the real idempotent allocation call
 * (lib/connectors/xero/store-credit-settlement-live.ts -> credit-notes.ts allocatePurchaseCreditNote): the retry of an allocation never allocates twice.
 */

type Ledger = {
  note: { CreditNoteID: string; CreditNoteNumber: string; Type: string; Status: string; CurrencyCode: string; Contact: { ContactID: string }; Total: number; RemainingCredit: number; Allocations: Array<{ Amount: number; Invoice: { InvoiceID: string } }> }
  invoice: { InvoiceID: string; AmountDue: number }
  listed: Array<Record<string, unknown>> | null
  puts: Array<{ path: string; body: { Allocations: Array<{ Amount: number; Invoice: { InvoiceID: string } }> }; key: string | undefined }>
  /** 'ok' = answered; 'lose-response' = Xero APPLIES the allocation and the answer never reaches IMS. */
  putMode: 'ok' | 'lose-response' | 'reject'
}
let ledger: Ledger

const freshLedger = (): Ledger => ({
  note: { CreditNoteID: 'cn-1', CreditNoteNumber: 'SC-1', Type: 'ACCRECCREDIT', Status: 'AUTHORISED', CurrencyCode: 'GBP', Contact: { ContactID: 'contact-1' }, Total: 62.47, RemainingCredit: 62.47, Allocations: [] },
  invoice: { InvoiceID: 'inv-1', AmountDue: 62.47 },
  listed: null,
  puts: [],
  putMode: 'ok',
})
const allocatedTotal = () => Math.round(ledger.note.Allocations.reduce((s, a) => s + a.Amount, 0) * 100) / 100

mock.module('@/lib/connectors/xero/api', {
  namedExports: {
    xeroGet: async (path: string) => {
      if (path.startsWith('CreditNotes?where=')) return { ok: true, status: 200, data: { CreditNotes: ledger.listed ?? [{ ...ledger.note, Allocations: undefined }] } }
      if (path === `CreditNotes/${ledger.note.CreditNoteID}`) return { ok: true, status: 200, data: { CreditNotes: [ledger.note] } }
      if (path === `Invoices/${ledger.invoice.InvoiceID}`) return { ok: true, status: 200, data: { Invoices: [ledger.invoice] } }
      return { ok: false, status: 404, error: `not stubbed: ${path}` }
    },
    xeroPost: async () => ({ ok: false, status: 500, error: 'not expected' }),
    xeroPut: async (path: string, body: Ledger['puts'][number]['body'], opts?: { idempotencyKey?: string }) => {
      ledger.puts.push({ path, body, key: opts?.idempotencyKey })
      if (ledger.putMode === 'reject') return { ok: false, status: 400, error: 'rejected' }
      for (const a of body.Allocations) {
        ledger.note.Allocations.push({ Amount: a.Amount, Invoice: { InvoiceID: a.Invoice.InvoiceID } })
        ledger.note.RemainingCredit = Math.round((ledger.note.RemainingCredit - a.Amount) * 100) / 100
        ledger.invoice.AmountDue = Math.round((ledger.invoice.AmountDue - a.Amount) * 100) / 100
      }
      if (ledger.putMode === 'lose-response') return { ok: false, status: 0, error: 'socket hang up' }
      return { ok: true, status: 200, data: { Allocations: body.Allocations.map((a) => ({ Amount: a.Amount, Invoice: { InvoiceID: a.Invoice.InvoiceID } })) } }
    },
  },
})
mock.module('@/lib/connectors/xero/contacts', { namedExports: { findOrCreateContact: async () => 'contact-1', findXeroContactReadOnly: async () => ({ success: true, contactId: 'contact-1' }) } })
mock.module('@/lib/db', { namedExports: { db: {} } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => undefined } })

beforeEach(() => { ledger = freshLedger() })

const ALLOCATION = { refundId: 1, creditNoteId: 'cn-1', creditNoteNumber: 'SC-1', amount: 62.47, codes: ['gift'] }
const INVOICE = { invoiceId: 'inv-1', date: '2026-11-29' }

async function liveDeps() {
  const { liveStoreCreditSettlementDeps } = await import('@/lib/connectors/xero/store-credit-settlement-live')
  return liveStoreCreditSettlementDeps({ contact: { name: 'C' }, accounts: { issued: '813', sold: '816', fx: null }, idempotencyKey: (op) => `key-${op}` })
}

test('the allocation is sent once, for the gross credit, to the posted invoice, with a stable idempotency key', async () => {
  const { settleStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement')
  const outcomes = await settleStoreCreditAllocations([ALLOCATION], INVOICE, await liveDeps())
  assert.deepEqual(outcomes, [{ creditNoteNumber: 'SC-1', amount: 62.47, ok: true }])
  assert.equal(ledger.puts.length, 1)
  assert.equal(ledger.puts[0].path, 'CreditNotes/cn-1/Allocations')
  assert.deepEqual(ledger.puts[0].body.Allocations, [{ Invoice: { InvoiceID: 'inv-1' }, Amount: 62.47, Date: '2026-11-29' }])
  assert.ok(ledger.puts[0].key?.startsWith('ims-pcna-'), 'the key is derived from the row key, note, invoice and amount')
  assert.equal(allocatedTotal(), 62.47)
  assert.equal(ledger.invoice.AmountDue, 0, 'the invoice is settled by the credit note; the cash payment is registered separately for the order total')
})

test('RETRY after success: no second allocation is sent (the note’s own Allocations show it is already applied to THIS invoice)', async () => {
  const { settleStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement')
  const deps = await liveDeps()
  await settleStoreCreditAllocations([ALLOCATION], INVOICE, deps)
  const again = await settleStoreCreditAllocations([ALLOCATION], INVOICE, deps)
  const thrice = await settleStoreCreditAllocations([ALLOCATION], INVOICE, deps)
  assert.deepEqual(again, [{ creditNoteNumber: 'SC-1', amount: 62.47, ok: true }])
  assert.deepEqual(thrice, [{ creditNoteNumber: 'SC-1', amount: 62.47, ok: true }])
  assert.equal(ledger.puts.length, 1, 'one PUT in total')
  assert.equal(allocatedTotal(), 62.47, 'the credit is applied exactly once')
})

test('RETRY after a LOST RESPONSE: Xero applied it but IMS was not told; the failure is reported, and the retry allocates nothing more', async () => {
  const { settleStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement')
  const deps = await liveDeps()
  ledger.putMode = 'lose-response'
  const first = await settleStoreCreditAllocations([ALLOCATION], INVOICE, deps)
  assert.equal(first[0].ok, false, 'the lost answer is a reported failure (a review item), never a claimed success')
  assert.equal(ledger.puts.length, 1)
  assert.equal(allocatedTotal(), 62.47, 'precondition: Xero really did apply it')
  ledger.putMode = 'ok'
  const retry = await settleStoreCreditAllocations([ALLOCATION], INVOICE, deps)
  assert.deepEqual(retry, [{ creditNoteNumber: 'SC-1', amount: 62.47, ok: true }])
  assert.equal(ledger.puts.length, 1, 'the retry sent nothing')
  assert.equal(allocatedTotal(), 62.47, 'no double allocation')
})

test('a REJECTED allocation is a reported failure, applies nothing, and a later retry can still apply it once', async () => {
  const { settleStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement')
  const deps = await liveDeps()
  ledger.putMode = 'reject'
  const first = await settleStoreCreditAllocations([ALLOCATION], INVOICE, deps)
  assert.equal(first[0].ok, false)
  assert.equal(allocatedTotal(), 0)
  ledger.putMode = 'ok'
  const retry = await settleStoreCreditAllocations([ALLOCATION], INVOICE, deps)
  assert.equal(retry[0].ok, true)
  assert.equal(allocatedTotal(), 62.47)
})

test('the live read of the credit note: the approved note by number, with its balances; a voided twin is ignored; none, or two approved, is "not found"', async () => {
  const deps = await liveDeps()
  const found = await deps.readCreditNote('SC-1')
  assert.ok(found.ok && found.facts !== null)
  if (found.ok && found.facts) {
    assert.deepEqual([found.facts.creditNoteId, found.facts.status, found.facts.currency, found.facts.contactId, found.facts.total.toString(), found.facts.remaining.toString(), found.facts.allocated.toString()], ['cn-1', 'AUTHORISED', 'GBP', 'contact-1', '62.47', '62.47', '0'])
  }
  ledger.listed = [{ CreditNoteID: 'old', CreditNoteNumber: 'SC-1', Status: 'VOIDED' }, { CreditNoteID: 'cn-1', CreditNoteNumber: 'SC-1', Status: 'AUTHORISED' }]
  const twin = await deps.readCreditNote('SC-1')
  assert.ok(twin.ok && twin.facts?.creditNoteId === 'cn-1')
  ledger.listed = []
  assert.deepEqual(await deps.readCreditNote('SC-1'), { ok: true, facts: null })
  ledger.listed = [{ CreditNoteID: 'a', CreditNoteNumber: 'SC-1', Status: 'AUTHORISED' }, { CreditNoteID: 'b', CreditNoteNumber: 'SC-1', Status: 'AUTHORISED' }]
  assert.deepEqual(await deps.readCreditNote('SC-1'), { ok: true, facts: null })
  // An unreadable balance is unknown, never zero.
  ledger.listed = null
  ledger.note.RemainingCredit = Number.NaN
  const unreadable = await deps.readCreditNote('SC-1')
  assert.equal(unreadable.ok, false)
})
