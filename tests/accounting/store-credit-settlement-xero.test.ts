import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { buildSalesInvoicePayload } from '@/lib/connectors/xero/invoices'
import {
  prepareStoreCreditSettlement,
  settleStoreCreditAllocations,
  type StoreCreditSettlementDeps,
} from '@/lib/connectors/xero/store-credit-settlement'
import {
  buildSettlementPlan,
  STORE_CREDIT_LINE_MARKER,
  type CreditNoteFacts,
  type CreditOriginDecision,
} from '@/lib/domain/accounting/store-credit-settlement'
import { toDecimal } from '@/lib/domain/math/decimal'

/**
 * What the poster does with a store-credit invoice, one case per origin, against a fake ledger: the extra lines the invoice carries, what is allocated after it posts,
 * and what is raised for a person. The real Xero reads and the idempotent allocation call are exercised in store-credit-settlement-allocation.test.ts.
 */

const ACCOUNTS = { issued: '813', sold: '816', rounding: '860' }
const CN = (over: Partial<CreditNoteFacts> = {}): CreditNoteFacts => ({
  creditNoteId: 'cn-181546', number: 'SC-181546', type: 'ACCRECCREDIT', status: 'AUTHORISED', currency: 'GBP', contactId: 'contact-1',
  total: toDecimal('62.47'), remaining: toDecimal('62.47'), allocated: toDecimal('0'), ...over,
})

function fakeDeps(over: { notes?: Record<string, CreditNoteFacts | null>; contact?: string | null; readError?: string; contactError?: string; accounts?: StoreCreditSettlementDeps['accounts'] } = {}) {
  const calls = { notesRead: [] as string[], allocations: [] as Array<{ creditNoteId: string; invoiceId: string; amount: number; date: string; operation: string }>, contactReads: 0 }
  const deps: StoreCreditSettlementDeps = {
    accounts: over.accounts ?? ACCOUNTS,
    async readInvoiceContact() {
      calls.contactReads += 1
      return over.contactError ? { ok: false, error: over.contactError } : { ok: true, contactId: over.contact === undefined ? 'contact-1' : over.contact }
    },
    async readCreditNote(number) {
      calls.notesRead.push(number)
      if (over.readError) return { ok: false, error: over.readError }
      return { ok: true, facts: (over.notes ?? { 'SC-181546': CN() })[number] ?? null }
    },
    async allocate(params) {
      calls.allocations.push(params)
      return { success: true, allocatedAmount: params.amount }
    },
  }
  return { deps, calls }
}

const plan = (...entries: Array<[string, string, CreditOriginDecision]>) => buildSettlementPlan(entries.map(([code, gross, decision]) => ({ code, gross: toDecimal(gross), decision })))
const context = { currency: 'GBP', existingLines: [{ description: 'Widget' }] }

test('(a) refund-origin credit: the credit note is allocated for the gross credit and the invoice carries NO credit line', async () => {
  const { deps, calls } = fakeDeps()
  const prepared = await prepareStoreCreditSettlement(plan(['gift-a', '62.47', { origin: 'refund', refundId: 181546 }]), context, deps)
  assert.ok(prepared.ok)
  if (!prepared.ok) return
  assert.deepEqual(prepared.extraLines, [])
  assert.deepEqual(prepared.fallbacks, [])
  assert.deepEqual(prepared.allocations.map((a) => [a.refundId, a.creditNoteId, a.creditNoteNumber, a.amount, a.codes]), [[181546, 'cn-181546', 'SC-181546', 62.47, ['gift-a']]])
  assert.deepEqual(calls.notesRead, ['SC-181546'])
  assert.equal(calls.allocations.length, 0, 'nothing is allocated BEFORE the invoice exists')

  const outcomes = await settleStoreCreditAllocations(prepared.allocations, { invoiceId: 'inv-1', date: '2026-11-29' }, deps)
  assert.deepEqual(outcomes, [{ creditNoteNumber: 'SC-181546', amount: 62.47, ok: true }])
  assert.deepEqual(calls.allocations, [{ creditNoteId: 'cn-181546', invoiceId: 'inv-1', amount: 62.47, date: '2026-11-29', operation: 'sc-alloc-181546' }])
})

test('(a) a partial redemption allocates exactly the gross redeemed (the rest of the note stays open) and the invoice carries no line; the posted contact is the one checked', async () => {
  const { deps } = fakeDeps({ notes: { 'SC-181546': CN({ total: toDecimal('80'), remaining: toDecimal('80') }) } })
  const prepared = await prepareStoreCreditSettlement(plan(['c', '62.47', { origin: 'refund', refundId: 181546 }]), context, deps)
  assert.ok(prepared.ok)
  if (!prepared.ok) return
  assert.equal(prepared.allocations[0].amount, 62.47)
  assert.deepEqual(prepared.extraLines, [])
  assert.equal(prepared.contactId, 'contact-1', 'the invoice is posted to the contact the note was checked against')
})

test('(a) a one-penny shortfall: the note is applied in full and the invoice carries one marked -0.01 line on the rounding account, so total - allocation - cash is exactly 0; unmapped falls back to 813 with a review item', async () => {
  const short = { notes: { 'SC-181546': CN({ total: toDecimal('62.46'), remaining: toDecimal('62.46') }) } }
  const mapped = await prepareStoreCreditSettlement(plan(['c', '62.47', { origin: 'refund', refundId: 181546 }]), context, fakeDeps(short).deps)
  assert.ok(mapped.ok)
  if (mapped.ok) {
    assert.equal(mapped.allocations[0].amount, 62.46)
    assert.deepEqual(mapped.extraLines.map((l) => [l.accountCode, l.unitAmount, l.taxType, l.noTaxKind]), [['860', -0.01, 'NONE', 'store-credit-no-tax']])
  }
  const unmapped = await prepareStoreCreditSettlement(plan(['c', '62.47', { origin: 'refund', refundId: 181546 }]), context, fakeDeps({ ...short, accounts: { issued: '813', sold: '816' } }).deps)
  assert.ok(unmapped.ok)
  if (unmapped.ok) {
    assert.deepEqual(unmapped.allocations, [])
    assert.deepEqual(unmapped.extraLines.map((l) => [l.accountCode, l.unitAmount]), [['813', -62.47]])
    assert.equal(unmapped.fallbacks.length, 1)
  }
})

test('a DRAFT invoice with a credit note to allocate is refused with nothing sent; one with only liability lines is not', async () => {
  const refused = await prepareStoreCreditSettlement(plan(['c', '62.47', { origin: 'refund', refundId: 181546 }]), { ...context, draft: true }, fakeDeps().deps)
  assert.ok(!refused.ok && /NOTHING WAS SENT\.[\s\S]*DRAFT/.test(refused.error))
  const lines = await prepareStoreCreditSettlement(plan(['c', '10', { origin: 'issued' }]), { ...context, draft: true }, fakeDeps().deps)
  assert.ok(lines.ok)
})

test('(b) allocation impossible: a marked 813 No-VAT line instead, and the fallback is reported for review (credit note missing, used up, wrong amount, wrong contact)', async () => {
  const cases: Array<[string, Parameters<typeof fakeDeps>[0]]> = [
    ['missing', { notes: { 'SC-181546': null } }],
    ['already allocated elsewhere', { notes: { 'SC-181546': CN({ remaining: toDecimal('0'), allocated: toDecimal('62.47') }) } }],
    ['note holds less than redeemed', { notes: { 'SC-181546': CN({ total: toDecimal('62.00'), remaining: toDecimal('62.00') }) } }],
    ['another contact', { contact: 'someone-else' }],
    ['not approved', { notes: { 'SC-181546': CN({ status: 'DRAFT' }) } }],
    ['no contact in Xero', { contact: null }],
  ]
  for (const [name, over] of cases) {
    const { deps, calls } = fakeDeps(over)
    const prepared = await prepareStoreCreditSettlement(plan(['c', '62.47', { origin: 'refund', refundId: 181546 }]), context, deps)
    assert.ok(prepared.ok, name)
    if (!prepared.ok) continue
    assert.deepEqual(prepared.extraLines.map((l) => [l.accountCode, l.unitAmount, l.taxType, l.noTaxKind]), [['813', -62.47, 'NONE', 'store-credit-no-tax']], name)
    assert.ok(prepared.extraLines[0].description.includes(STORE_CREDIT_LINE_MARKER), name)
    assert.deepEqual(prepared.allocations, [], name)
    assert.equal(prepared.fallbacks.length, 1, `${name}: raised for review`)
    assert.match(prepared.fallbacks[0].reason, /SC-181546/, name)
    assert.equal(prepared.fallbacks[0].gross.toString(), '62.47', name)
    assert.equal(calls.allocations.length, 0, name)
  }
})

test('(b) several coupons from one refund are judged once, for the sum drawn from the note; a mix of refund credit and issued credit shares the one 813 line', async () => {
  const { deps, calls } = fakeDeps({ notes: { 'SC-181546': CN({ total: toDecimal('40'), remaining: toDecimal('40') }) } })
  const prepared = await prepareStoreCreditSettlement(plan(
    ['a', '25', { origin: 'refund', refundId: 181546 }], ['b', '15', { origin: 'refund', refundId: 181546 }], ['g', '3', { origin: 'issued' }],
  ), context, deps)
  assert.ok(prepared.ok)
  if (!prepared.ok) return
  assert.deepEqual(calls.notesRead, ['SC-181546'], 'one read for one note')
  assert.deepEqual(prepared.allocations.map((a) => [a.amount, a.codes]), [[40, ['a', 'b']]])
  assert.deepEqual(prepared.extraLines.map((l) => [l.accountCode, l.unitAmount]), [['813', -3]])
})

test('(c) issued credit with no refund behind it: a marked 813 No-VAT line, no ledger read, no allocation, nothing to review', async () => {
  const { deps, calls } = fakeDeps()
  const prepared = await prepareStoreCreditSettlement(plan(['goodwill', '10', { origin: 'issued' }]), context, deps)
  assert.ok(prepared.ok)
  if (!prepared.ok) return
  assert.deepEqual(prepared.extraLines.map((l) => [l.accountCode, l.unitAmount, l.quantity, l.taxType]), [['813', -10, 1, 'NONE']])
  assert.deepEqual(prepared.allocations, [])
  assert.deepEqual(prepared.fallbacks, [])
  assert.deepEqual([calls.notesRead, calls.contactReads], [[], 0])
})

test('(d) a sold gift card: a marked 816 No-VAT line, never 813', async () => {
  const { deps } = fakeDeps()
  const prepared = await prepareStoreCreditSettlement(plan(['gift', '10.60', { origin: 'sold' }]), context, deps)
  assert.ok(prepared.ok)
  if (!prepared.ok) return
  assert.deepEqual(prepared.extraLines.map((l) => [l.accountCode, l.unitAmount, l.taxType, l.noTaxKind]), [['816', -10.6, 'NONE', 'store-credit-no-tax']])
  assert.ok(prepared.extraLines[0].description.includes(STORE_CREDIT_LINE_MARKER))
})

test('(c)+(d) both kinds on one order: one marked line per liability account, each from its own origin', async () => {
  const { deps } = fakeDeps()
  const prepared = await prepareStoreCreditSettlement(plan(['g1', '4', { origin: 'issued' }], ['g2', '6', { origin: 'issued' }], ['s1', '10.60', { origin: 'sold' }]), context, deps)
  assert.ok(prepared.ok)
  if (!prepared.ok) return
  assert.deepEqual(prepared.extraLines.map((l) => [l.accountCode, l.unitAmount]), [['813', -10], ['816', -10.6]])
})

test('(e) origin unknown: the invoice is REFUSED with NOTHING SENT, even when other credits on the order are fine, and the ledger is not read', async () => {
  const { deps, calls } = fakeDeps()
  const prepared = await prepareStoreCreditSettlement(plan(['ok', '5', { origin: 'issued' }], ['mystery', '3', { origin: 'unknown', why: 'the coupon no longer exists in WooCommerce and the order records no origin for it' }]), context, deps)
  assert.ok(!prepared.ok)
  if (prepared.ok) return
  assert.match(prepared.error, /NOTHING WAS SENT\./)
  assert.match(prepared.error, /mystery \(the coupon no longer exists/)
  assert.deepEqual([calls.notesRead, calls.contactReads, calls.allocations], [[], 0, []])
})

test('an unreadable ledger is not "no credit note": nothing is sent and the row is retried; an unmapped account refuses too', async () => {
  const unreadable = await prepareStoreCreditSettlement(plan(['c', '62.47', { origin: 'refund', refundId: 181546 }]), context, fakeDeps({ readError: 'HTTP 503' }).deps)
  assert.ok(!unreadable.ok && /^NOTHING WAS SENT\..*could not be read from Xero.*HTTP 503/.test(unreadable.error))
  const contact = await prepareStoreCreditSettlement(plan(['c', '62.47', { origin: 'refund', refundId: 181546 }]), context, fakeDeps({ contactError: 'HTTP 500' }).deps)
  assert.ok(!contact.ok && /^NOTHING WAS SENT\..*contact could not be read/.test(contact.error))
  const unmapped = await prepareStoreCreditSettlement(plan(['c', '10', { origin: 'sold' }]), context, fakeDeps({ accounts: { issued: '813', sold: '' } }).deps)
  assert.ok(!unmapped.ok && /^NOTHING WAS SENT\..*gift-card liability account is not mapped/.test(unmapped.error))
  const same = await prepareStoreCreditSettlement(plan(['c', '10', { origin: 'sold' }]), context, fakeDeps({ accounts: { issued: '813', sold: '813' } }).deps)
  assert.ok(!same.ok && /must be different accounts/.test(same.error))
})

test('a marked line already on the payload is refused: only the settlement writes the marker, so a credit is never cleared twice', async () => {
  const { deps } = fakeDeps()
  const refused = await prepareStoreCreditSettlement(plan(['c', '10', { origin: 'issued' }]), { currency: 'GBP', existingLines: [{ description: 'Store credit [o3d-store-credit]' }] }, deps)
  assert.ok(!refused.ok && /NOTHING WAS SENT\./.test(refused.error))
})

test('a failed allocation never throws and is reported per credit note, so the posted invoice stands and a review item is raised', async () => {
  const { deps } = fakeDeps()
  deps.allocate = async () => ({ success: false, error: 'Allocation not confirmed' })
  const outcomes = await settleStoreCreditAllocations([{ refundId: 1, creditNoteId: 'cn', creditNoteNumber: 'SC-1', amount: 5, codes: ['a'] }], { invoiceId: 'inv', date: '2026-11-29' }, deps)
  assert.deepEqual(outcomes, [{ creditNoteNumber: 'SC-1', amount: 5, ok: false, error: 'Allocation not confirmed' }])
  deps.allocate = async () => { throw new Error('socket hang up') }
  const thrown = await settleStoreCreditAllocations([{ refundId: 1, creditNoteId: 'cn', creditNoteNumber: 'SC-1', amount: 5, codes: ['a'] }], { invoiceId: 'inv', date: '2026-11-29' }, deps)
  assert.equal(thrown[0].ok, false)
  assert.match(thrown[0].error ?? '', /socket hang up/)
})

/* --------------------------------------------------------------------------------------------- VAT */

test('VAT is unchanged: the settled invoice carries exactly the goods, shipping and VAT of a no-credit order of the same goods; every credit line is No-VAT', async () => {
  const goods = [
    { description: 'Printer', quantity: 1, unitAmount: 40, accountCode: '200', taxType: 'OUTPUT2' },
    { description: 'Filament', quantity: 2, unitAmount: 6.03, accountCode: '200', taxType: 'OUTPUT2' },
  ]
  const common = { contactName: 'C', date: '2026-11-29', currency: 'GBP', invoiceNumber: 'INV-1', shippingAmount: 4.16, shippingAccountCode: '260', shippingTaxType: 'OUTPUT2', lineAmountsIncludeTax: false }
  const rateOf = (type: string) => (type === 'OUTPUT2' ? 20 : 0)
  const taxOf = (invoice: Record<string, unknown>) => (invoice.LineItems as Array<{ UnitAmount: number; Quantity: number; TaxType: string }>)
    .reduce((sum, l) => sum + Math.round(l.UnitAmount * l.Quantity * rateOf(l.TaxType)) / 100, 0)
  const cash = buildSalesInvoicePayload({ ...common, lines: goods } as never, 'AUTHORISED', 'contact-1', new Set(), 'GBP')
  const { deps } = fakeDeps()
  const prepared = await prepareStoreCreditSettlement(plan(['a', '30', { origin: 'issued' }], ['b', '12', { origin: 'sold' }]), context, deps)
  assert.ok(prepared.ok)
  if (!prepared.ok) return
  const credited = buildSalesInvoicePayload({ ...common, lines: [...goods, ...prepared.extraLines] } as never, 'AUTHORISED', 'contact-1', new Set(), 'GBP')
  const goodsOf = (invoice: Record<string, unknown>) => (invoice.LineItems as Array<{ Description: string }>).filter((l) => !l.Description.includes(STORE_CREDIT_LINE_MARKER))
  assert.deepEqual(goodsOf(credited), goodsOf(cash), 'the goods, shipping and their tax codes are byte for byte the cash order’s')
  assert.equal(taxOf(credited), taxOf(cash), 'VAT is the cash order’s')
  const creditLines = (credited.LineItems as Array<{ Description: string; TaxType: string; UnitAmount: number; AccountCode: string }>).filter((l) => l.Description.includes(STORE_CREDIT_LINE_MARKER))
  assert.deepEqual(creditLines.map((l) => [l.AccountCode, l.TaxType, l.UnitAmount]), [['813', 'NONE', -30], ['816', 'NONE', -12]])
  assert.equal(credited.LineAmountTypes, 'Exclusive')
})

/* --------------------------------------------------------------------------------------------- wiring in the poster */

test('the poster wires it in the right order: plan read, guard, settlement prepared BEFORE the invoice is sent, allocation AFTER it stands; the update passes no plan', () => {
  const src = readFileSync('lib/connectors/xero/sync-processor.ts', 'utf8')
  const create = src.slice(src.indexOf("    case 'SALES_INVOICE': {"), src.indexOf("    case 'SALES_INVOICE_UPDATE': {"))
  const update = src.slice(src.indexOf("    case 'SALES_INVOICE_UPDATE': {"), src.indexOf("    case 'PURCHASE_INVOICE': {"))
  const at = (needle: string) => { const i = create.indexOf(needle); assert.ok(i >= 0, `${needle} must be in the create case`); return i }
  assert.ok(at('readSettlementPlan(') < at('guardCancelledSalesOrderInvoice('))
  assert.ok(at('guardCancelledSalesOrderInvoice(') < at('prepareStoreCreditForPost('))
  assert.ok(at('prepareStoreCreditForPost(') < at('lease.fenceBeforeRemoteWrite('), 'the settlement is decided before the pre-write fence')
  assert.ok(at('lease.fenceBeforeRemoteWrite(') < at('pushSalesInvoice({'))
  assert.ok(at('pushSalesInvoice({') < at('settleStoreCreditAllocations('), 'the credit notes are applied only once the invoice stands')
  assert.ok(at('storeCreditSettlement.extraLines') < at('settleStoreCreditAllocations('))
  assert.ok(at('if (!storeCreditPrep.ok) return { success: false, error: storeCreditPrep.error }') < at('pushSalesInvoice({'), 'a refusal sends nothing')
  const helper = src.slice(src.indexOf('async function prepareStoreCreditForPost('), src.indexOf('async function reportStoreCreditSettlement('))
  assert.ok(helper.includes('prepareStoreCreditSettlement(') && helper.includes('liveStoreCreditSettlementDeps('))
  assert.match(update, /guardCancelledSalesOrderInvoice\(attempt, referenceType, referenceId, lease\)/, 'an UPDATE of a store-credit invoice passes no plan, so it is still refused')
  assert.doesNotMatch(update, /prepareStoreCreditForPost|settleStoreCreditAllocations/)
})

test('the claim fence is asked before each allocation, and a refused fence sends nothing for that note and is reported', async () => {
  const { deps, calls } = fakeDeps()
  const asked: number[] = []
  const outcomes = await settleStoreCreditAllocations(
    [{ refundId: 1, creditNoteId: 'cn-1', creditNoteNumber: 'SC-1', amount: 5, codes: ['a'] }, { refundId: 2, creditNoteId: 'cn-2', creditNoteNumber: 'SC-2', amount: 6, codes: ['b'] }],
    { invoiceId: 'inv', date: '2026-11-29' }, deps,
    async () => { asked.push(asked.length); return asked.length === 1 ? { ok: true } : { ok: false, error: 'lease expired' } },
  )
  assert.equal(asked.length, 2)
  assert.deepEqual(calls.allocations.map((a) => a.creditNoteId), ['cn-1'], 'the refused one was never sent')
  assert.deepEqual(outcomes.map((o) => [o.creditNoteNumber, o.ok]), [['SC-1', true], ['SC-2', false]])
  assert.match(outcomes[1].error ?? '', /not sent: lease expired/)
})
