import assert from 'node:assert/strict'
import test from 'node:test'
import { toDecimal } from '@/lib/domain/math/decimal'
import {
  decideXeroCreditNoteWitness,
  planCreditNoteSettlement,
  refundPaymentCap,
  settledCashOutFacts,
  attributeCreditNotesToSiblings,
  withXeroCashOut,
  type CreditNoteSettlementFacts,
  type WitnessCreditNote,
} from '@/lib/domain/accounting/credit-note-allocation'
import type { DuplicateContext, OrderRefundKey } from '@/lib/connectors/xero/order-credit-notes'
import {
  CREDIT_NOTE_DUPLICATE_CHECK_SETTING_KEY,
  creditNoteBelongsTo,
  creditNoteCreateDuplicates,
  creditNotePaidOutCents,
  creditNotePayloadGrossCents,
  duplicateVerdict,
  lookupSalesCreditNoteByNumber,
  MAX_MATCHED_CREDIT_NOTES,
  readOrderCreditNoteKeys,
  xeroDocumentDate,
  matchOrderCreditNote,
  digitRuns,
  orderCreditNoteSearchWhere,
  readOrderCreditNotesFromXero,
  isCreditNoteDuplicateCheckEnabled,
  namedIds,
  readSalesCreditNoteStatus,
} from '@/lib/connectors/xero/order-credit-notes'
import { SYSTEM_SWITCH_KEYS } from '@/lib/domain/settings/system-switches'

/**
 * o3d-0lpnb (sales credit-note refunds before xero_credit_note_allocation_enabled is turned on), the pure parts: the cap, the merge of what Xero shows paid out on the
 * order's other credit notes (MED-3), the duplicate test (o3d-pnc8p note 1), and the order-credit-note reader against a fake Xero.
 */

const facts = (over: Partial<CreditNoteSettlementFacts> = {}): CreditNoteSettlementFacts => ({
  refund: { id: 'r-self', orderId: 'o-1', deleted: false, creditNoteId: 'cn-self', creditNoteConnector: 'xero', shopRefund: true, createdAt: new Date('2026-11-02'), storeCreditRefund: false, storefrontAmountForeign: null },
  order: { id: 'o-1', currency: 'GBP', invoiceId: 'inv-1', invoiceConnector: 'xero', paidAt: new Date('2026-11-01'), fxRateToBase: toDecimal(1), paymentMethod: 'stripe' },
  creditNotePosted: true,
  invoicePosted: true,
  receiptCount: 1,
  receiptTotal: toDecimal(50),
  invoicePaymentRows: 1,
  recordedRefundCash: toDecimal(0),
  refundPaymentMethod: null,
  refundPaymentPaidAt: null,
  originalReceiptMethod: 'stripe',
  refundedViaGateway: true,
  priorCashOut: toDecimal(0),
  siblingSettled: false,
  ...over,
})

// ---------------------------------------------------------------------------------------------------------------------------------------------
// L8: refundPaymentCap had no unit test. L1: AmountPaid is cash receipts only (applied credit is AmountCredited).
// ---------------------------------------------------------------------------------------------------------------------------------------------

test('[0lpnb L8] refundPaymentCap: min(IMS receipts, Xero AmountPaid) less the cash already out; unreadable AmountPaid is ZERO, never the IMS figure', () => {
  assert.equal(refundPaymentCap(facts(), 50).toNumber(), 50)
  assert.equal(refundPaymentCap(facts(), 10).toNumber(), 10, 'Xero holds less than IMS recorded: held to Xero')
  assert.equal(refundPaymentCap(facts({ receiptTotal: toDecimal(30) }), 50).toNumber(), 30, 'IMS holds less: held to IMS')
  assert.equal(refundPaymentCap(facts({ priorCashOut: toDecimal(40) }), 50).toNumber(), 10, 'the other refunds\' cash comes off')
  assert.equal(refundPaymentCap(facts({ priorCashOut: toDecimal(60) }), 50).toNumber(), -10, 'and may go negative (the caller refuses)')
  assert.equal(refundPaymentCap(facts(), null).toNumber(), 0)
  assert.equal(refundPaymentCap(facts(), Number.NaN).toNumber(), 0)
  assert.equal(refundPaymentCap(facts(), Number.POSITIVE_INFINITY).toNumber(), 0)
})

test('[0lpnb L1] the cap documents AmountPaid as payments only, and the balances reader no longer calls it "cash receipts and applied credit"', async () => {
  const { readFile } = await import('node:fs/promises')
  const domain = await readFile('lib/domain/accounting/credit-note-allocation.ts', 'utf8')
  const reader = await readFile('lib/connectors/xero/credit-notes.ts', 'utf8')
  assert.match(domain, /sum of payments received for invoice/)
  assert.match(domain, /AmountCredited/)
  assert.doesNotMatch(domain, /AmountPaid also counts credit applied/)
  assert.doesNotMatch(reader, /cash receipts and applied credit/)
})

// ---------------------------------------------------------------------------------------------------------------------------------------------
// MED-1 / MED-2: the re-checks count only cash that is out or may be
// ---------------------------------------------------------------------------------------------------------------------------------------------

test('[0lpnb MED-1] settledCashOutFacts drops the in-flight arm (an older sibling PROCESSING and unattempted) and keeps everything else', () => {
  const f = facts({ priorCashOut: toDecimal(40), priorCashOutSettled: toDecimal(0), cashOutByRefund: new Map([['r-older', toDecimal(40)]]), cashOutSettledByRefund: new Map() })
  const settled = settledCashOutFacts(f)
  assert.equal(settled.priorCashOut.toNumber(), 0)
  assert.equal(settled.cashOutByRefund?.size, 0)
  assert.equal(planCreditNoteSettlement(f).kind, 'REFUND_PAYMENT')
  assert.equal(refundPaymentCap(f, 50).toNumber(), 10, 'the first sizing still sees the claimed 40 ...')
  assert.equal(refundPaymentCap(settled, 50).toNumber(), 50, '... and the order-locked re-check does not')
  // A hand-built fact set without the split reads as before.
  assert.equal(settledCashOutFacts(facts({ priorCashOut: toDecimal(7) })).priorCashOut.toNumber(), 7)
})

test('[0lpnb MED-2] with receipts 40 and an older sibling claiming 40 in flight, the plan is NOT_NOW, but the settled plan is a refund payment: the caller waits rather than retires', () => {
  const f = facts({ receiptTotal: toDecimal(40), priorCashOut: toDecimal(40), priorCashOutSettled: toDecimal(0) })
  const plan = planCreditNoteSettlement(f)
  assert.equal(plan.kind, 'NOT_NOW')
  assert.equal((plan as { reason: string }).reason, 'NO_RECEIPT_CAPACITY')
  assert.equal(planCreditNoteSettlement(settledCashOutFacts(f)).kind, 'REFUND_PAYMENT')
})

// ---------------------------------------------------------------------------------------------------------------------------------------------
// MED-3: Xeroom-era / hand-raised credit notes
// ---------------------------------------------------------------------------------------------------------------------------------------------

const cn = (over: Partial<WitnessCreditNote>): WitnessCreditNote => ({ creditNoteId: 'x', creditNoteNumber: 'CN-1', reference: null, status: 'AUTHORISED', total: 40, date: '2026-11-12', byOrder: [], byRefund: [], paidOutCents: 0, ...over })
const refundKey = (over: Partial<OrderRefundKey>): OrderRefundKey => ({ id: 'r-self', externalRefundId: '158700', creditNoteId: 'cn-self', grossCents: 4000, refundedOn: '2026-11-12', notDuplicateOf: [], ...over })
const ctx = (over: { self?: Partial<DuplicateContext['self']>; refunds?: OrderRefundKey[] } = {}): DuplicateContext => ({
  self: { refundId: 'r-self', externalRefundId: '158700', totalCents: 4000, refundedOn: '2026-11-12', creditNoteNumber: null, ...over.self },
  imsCreditNotes: new Map([['cn-self', 'r-self']]),
  refunds: over.refunds ?? [refundKey({})],
})
const witness = (creditNotes: WitnessCreditNote[], c: DuplicateContext = ctx()) => decideXeroCreditNoteWitness({
  creditNotes, settlingCreditNoteId: 'cn-self', imsCreditNotes: c.imsCreditNotes, isDuplicate: (x) => duplicateVerdict({ ...x, date: x.date ?? null }, c) === 'duplicate',
})

test('[0lpnb MED-3] 40 + 40 against 50: a Xeroom-era credit note paid out 40 in Xero (invisible to AmountPaid) is counted, so the second refund is held to 10', () => {
  const decision = witness([cn({ creditNoteId: 'xeroom-1', creditNoteNumber: 'CN-11001', reference: '158671-Jane Doe', byOrder: ['158671'], total: 39.5, paidOutCents: 4000 })])
  assert.ok(decision.kind === 'ok')
  const merged = withXeroCashOut(facts(), decision.witness)
  assert.equal(merged.priorCashOut.toNumber(), 40)
  assert.equal(refundPaymentCap(merged, 50).toNumber(), 10)
})

test('[0lpnb MED-3] Xero\'s payments on ANOTHER IMS refund\'s credit note merge per refund (the larger figure), never added on top of IMS\'s own record of the same payment', () => {
  const w = { paidOutByRefund: new Map([['r-other', toDecimal(30)]]), unattributedPaidOut: toDecimal(5) }
  const f = facts({ priorCashOut: toDecimal(40), priorCashOutSettled: toDecimal(40), cashOutByRefund: new Map([['r-other', toDecimal(40)]]), cashOutSettledByRefund: new Map([['r-other', toDecimal(40)]]) })
  const merged = withXeroCashOut(f, w)
  assert.equal(merged.priorCashOut.toNumber(), 45, 'max(40, 30) + 5 unattributed')
  assert.equal(merged.priorCashOutSettled!.toNumber(), 45)
  const xeroLarger = withXeroCashOut(facts({ priorCashOut: toDecimal(10), cashOutByRefund: new Map([['r-other', toDecimal(10)]]) }), { paidOutByRefund: new Map([['r-other', toDecimal(30)]]), unattributedPaidOut: toDecimal(0) })
  assert.equal(xeroLarger.priorCashOut.toNumber(), 30, 'an operator\'s manual Xero refund of an IMS credit note is now visible')
})

test('[0lpnb MED-3 / pnc8p note 1] a hand-raised credit note referenced by THIS refund\'s id (CN-11573 \'162752\') is a DUPLICATE: nothing is settled', () => {
  const c = ctx({ self: { externalRefundId: '162752', totalCents: null } })
  assert.equal(witness([cn({ creditNoteId: 'hand-1', creditNoteNumber: 'CN-11573', reference: '162752', byRefund: ['162752'] })], c).kind, 'duplicate')
})

test('[#1127 R1 M6] an order-only credit note of the same total is a duplicate ONLY when no other refund could own it, it is not dated before this refund, and nobody said it is not', () => {
  const orderOnly = cn({ creditNoteId: 'x1', byOrder: ['158671'], total: 40, paidOutCents: 4000, date: '2026-11-12' })
  assert.equal(duplicateVerdict(orderOnly, ctx()), 'duplicate')
  assert.equal(duplicateVerdict({ ...orderOnly, total: 12.79 }, ctx()), 'other', 'another total: another refund\'s credit')
  assert.equal(duplicateVerdict({ ...orderOnly, date: '2026-11-01' }, ctx()), 'other', 'dated before this refund was made: not its credit note')
  assert.equal(duplicateVerdict(orderOnly, ctx({ refunds: [refundKey({}), refundKey({ id: 'r-equal', externalRefundId: '158690', creditNoteId: null, grossCents: 4000 })] })), 'other', 'an equal partial refund without an IMS credit note could own it')
  assert.equal(duplicateVerdict(orderOnly, ctx({ refunds: [refundKey({}), refundKey({ id: 'r-other', externalRefundId: '158690', creditNoteId: null, grossCents: 1279 })] })), 'duplicate', 'a sibling of another total cannot own it')
  assert.equal(duplicateVerdict(orderOnly, ctx({ refunds: [refundKey({ notDuplicateOf: ['x1'] })] })), 'other', 'the operator\'s "not a duplicate" acknowledgement')
  assert.equal(duplicateVerdict({ ...orderOnly, byRefund: ['158690'] }, ctx()), 'other', 'it names another refund: that refund\'s')
  const other = witness([cn({ creditNoteId: 'x2', byOrder: ['158671'], total: 12.79, paidOutCents: 1279 })])
  assert.ok(other.kind === 'ok')
  assert.equal(other.witness.unattributedPaidOut.toNumber(), 12.79, 'its cash still counts')
})

test('[pnc8p IOSS case 6] a credit note ALLOCATED to a replacement order\'s invoice (CN-11394 -> 157026) moved no cash: nothing is counted; voided ones (162199\'s CN-11629) are ignored', () => {
  const decision = witness([
    cn({ creditNoteId: 'cn-11394', creditNoteNumber: 'CN-11394', reference: '157021-Name', byOrder: ['157021'], total: 43.16, paidOutCents: 0 }),
    cn({ creditNoteId: 'cn-11629', creditNoteNumber: 'CN-11629', byRefund: ['162199'], status: 'VOIDED', total: 39.71 }),
  ], ctx({ self: { externalRefundId: '162199', totalCents: 595 } }))
  assert.ok(decision.kind === 'ok')
  assert.equal(decision.witness.unattributedPaidOut.toNumber(), 0)
})

test('[pnc8p IOSS case 5] Woo double-recorded 157021 (a manual 49.10 "full" refund and a 5.95 gateway refund on a 49.11 order): only the gateway refund is cash; the manual one pays nothing out', () => {
  const manual = planCreditNoteSettlement(facts({ receiptTotal: toDecimal(49.11), refundedViaGateway: false }))
  assert.equal(manual.kind, 'NOT_NOW')
  assert.equal((manual as { reason: string }).reason, 'REFUND_NOT_PAID_BY_GATEWAY')
  const gateway = planCreditNoteSettlement(facts({ receiptTotal: toDecimal(49.11), refundedViaGateway: true }))
  assert.equal(gateway.kind, 'REFUND_PAYMENT')
  assert.equal(refundPaymentCap(facts({ receiptTotal: toDecimal(49.11) }), 49.11).toNumber(), 49.11, 'and it is capped by the money received, not by the refund totals')
})

test('[pnc8p note 1] matchOrderCreditNote: by a whole digit run (order id, any refund id) or SC-<refund id>; never a prefix, never a supplier credit', () => {
  const keys = { orderIds: ['158671'], refundIds: ['161212', '162752'] }
  assert.deepEqual(matchOrderCreditNote({ CreditNoteID: 'a', CreditNoteNumber: 'CN-11453', Reference: '161212', Type: 'ACCRECCREDIT' }, keys)?.byRefund, ['161212'])
  assert.deepEqual(matchOrderCreditNote({ CreditNoteID: 'b', CreditNoteNumber: 'CN-10001', Reference: '158671-Jane Doe' }, keys)?.byOrder, ['158671'])
  assert.deepEqual(matchOrderCreditNote({ CreditNoteID: 'c', CreditNoteNumber: 'SC-162752', Reference: null }, keys)?.byRefund, ['162752'])
  assert.equal(matchOrderCreditNote({ CreditNoteID: 'd', CreditNoteNumber: 'CN-1', Reference: '1586710' }, keys), null, '1586710 is not order 158671')
  assert.equal(matchOrderCreditNote({ CreditNoteID: 'e', CreditNoteNumber: 'CN-2', Reference: '161212', Type: 'ACCPAYCREDIT' }, keys), null)
  assert.equal(matchOrderCreditNote({ CreditNoteNumber: 'CN-3', Reference: '161212' }, keys), null, 'no id: not a document IMS can name')
})

test('[pnc8p note 1] the search asks Xero by the order id, every refund id and SC-<refund id> in ONE where-clause', () => {
  const where = orderCreditNoteSearchWhere({ orderIds: ['158671'], refundIds: ['161212', '162752'] })
  for (const term of ['Reference.Contains("158671")', 'Reference.Contains("161212")', 'Reference.Contains("162752")', 'CreditNoteNumber == "SC-161212"', 'CreditNoteNumber == "SC-162752"', 'Type == "ACCRECCREDIT"']) {
    assert.ok(where.includes(term), term)
  }
})

test('[0lpnb MED-3] creditNotePaidOutCents counts live payments only and is unreadable on a malformed one', () => {
  assert.equal(creditNotePaidOutCents(undefined), 0)
  assert.equal(creditNotePaidOutCents([{ Amount: 10, Status: 'AUTHORISED' }, { Amount: 5.95, Status: 'DELETED' }, { Amount: 0.05 }]), 1005)
  assert.equal(creditNotePaidOutCents([{ Amount: '10' }]), null)
  assert.equal(creditNotePaidOutCents('x'), null)
})

function fakeXero(search: unknown[] | { error: string } | 'full', docs: Record<string, unknown>) {
  const calls: string[] = []
  return {
    calls,
    get: async <T,>(path: string) => {
      calls.push(path)
      if (path.startsWith('CreditNotes?where=')) {
        if (search === 'full') return { ok: true, status: 200, data: { CreditNotes: Array.from({ length: 100 }, (_, i) => ({ CreditNoteID: `f${i}` })) } as T }
        if (!Array.isArray(search)) return { ok: false, status: 500, error: search.error }
        return { ok: true, status: 200, data: { CreditNotes: search } as T }
      }
      const id = decodeURIComponent(path.split('/')[1] ?? '')
      if (docs[id]) return { ok: true, status: 200, data: { CreditNotes: [docs[id]] } as T }
      return { ok: false, status: 404, error: 'not found' }
    },
  }
}

test('[0lpnb MED-3] readOrderCreditNotesFromXero: one search, then each live match read on its own for its payments; voided matches are not read', async () => {
  const xero = fakeXero(
    [
      { CreditNoteID: 'x1', CreditNoteNumber: 'CN-11001', Reference: '158671-Jane', Status: 'PAID', Type: 'ACCRECCREDIT', CurrencyCode: 'GBP', Total: 40 },
      { CreditNoteID: 'x2', CreditNoteNumber: 'CN-11629', Reference: '161212', Status: 'VOIDED', Type: 'ACCRECCREDIT', CurrencyCode: 'GBP', Total: 39.71 },
      { CreditNoteID: 'x3', CreditNoteNumber: 'CN-9', Reference: 'unrelated 999', Status: 'AUTHORISED', Type: 'ACCRECCREDIT' },
    ],
    { x1: { CreditNoteID: 'x1', CurrencyCode: 'GBP', Total: 40, Status: 'PAID', Payments: [{ Amount: 40, Status: 'AUTHORISED' }] } },
  )
  const read = await readOrderCreditNotesFromXero({ orderIds: ['158671'], refundIds: ['161212'] }, 'GBP', xero)
  assert.equal(read.ok, true)
  const notes = (read as { creditNotes: Array<{ creditNoteId: string; paidOutCents: number }> }).creditNotes
  assert.deepEqual(notes.map((n) => [n.creditNoteId, n.paidOutCents]).sort(), [['x1', 4000], ['x2', 0]])
  assert.deepEqual(xero.calls.filter((c) => !c.startsWith('CreditNotes?')), ['CreditNotes/x1'], 'only the live match is read on its own')
})

test('[0lpnb MED-3] the reader FAILS CLOSED: a failed or full search, an unreadable match, cash in another currency, a non-numeric id', async () => {
  const keys = { orderIds: ['158671'], refundIds: ['161212'] }
  assert.equal((await readOrderCreditNotesFromXero(keys, 'GBP', fakeXero({ error: 'boom' }, {}))).ok, false)
  assert.equal((await readOrderCreditNotesFromXero(keys, 'GBP', fakeXero('full', {}))).ok, false)
  const match = [{ CreditNoteID: 'x1', Reference: '161212', Status: 'AUTHORISED' }]
  assert.equal((await readOrderCreditNotesFromXero(keys, 'GBP', fakeXero(match, {}))).ok, false, 'the match cannot be read on its own')
  assert.equal((await readOrderCreditNotesFromXero(keys, 'GBP', fakeXero(match, { x1: { CreditNoteID: 'x1', CurrencyCode: 'EUR', Payments: [{ Amount: 5 }] } }))).ok, false)
  assert.equal((await readOrderCreditNotesFromXero({ orderIds: ['15867"1'], refundIds: [] }, 'GBP', fakeXero([], {}))).ok, false)
  const none = await readOrderCreditNotesFromXero({ orderIds: [], refundIds: [] }, 'GBP', fakeXero({ error: 'never asked' }, {}))
  assert.deepEqual(none, { ok: true, creditNotes: [] }, 'an order with no storefront ids has nothing Xeroom could have raised: nothing is asked')
})

// ---------------------------------------------------------------------------------------------------------------------------------------------
// pnc8p note 1: before IMS CREATES a credit note
// ---------------------------------------------------------------------------------------------------------------------------------------------

test('[pnc8p note 1, #1127 R1 M4 / R2 MED-3] before a create: CN-11573 (reference = refund id) is found; IMS\'s own number converges only after an earlier claim or with IMS\'s own content', () => {
  const read = (over: Record<string, unknown>) => ({ creditNoteId: 'x', creditNoteNumber: 'CN-11573', reference: '162199', status: 'AUTHORISED', currency: 'GBP', total: 39.71, date: '2026-11-21', byOrder: [], byRefund: ['162199'], paidOutCents: 0, ...over })
  const base = ctx({ self: { externalRefundId: '162199', totalCents: 3971, creditNoteNumber: 'SC-162199', refundedOn: '2026-11-21', reference: 'Order 158671' }, refunds: [refundKey({ externalRefundId: '162199', creditNoteId: null, refundedOn: '2026-11-21' })] })
  const noIms = { ...base, imsCreditNotes: new Map<string, string>() }
  assert.equal(creditNoteCreateDuplicates([read({})], noIms).length, 1)
  assert.equal(creditNoteCreateDuplicates([read({ status: 'VOIDED' })], noIms).length, 0)
  const xeroomSc = read({ creditNoteNumber: 'SC-162199', reference: 'Xeroom 162199', byRefund: ['162199'] })
  assert.equal(duplicateVerdict(xeroomSc, noIms), 'duplicate', 'an SC-<id> Xeroom raised before the cut-over: IMS\'s POST would overwrite it, so it is held')
  assert.equal(duplicateVerdict(xeroomSc, { ...noIms, self: { ...noIms.self, earlierClaim: true } }), 'own', 'after an earlier claim it may be IMS\'s own, landed: converges')
  assert.equal(duplicateVerdict({ ...xeroomSc, reference: 'Order 158671', total: 39.71 }, noIms), 'own', 'IMS\'s own content (total and reference): converges')
  assert.equal(duplicateVerdict({ ...xeroomSc, reference: 'Order 158671', total: 40 }, noIms), 'duplicate', 'another total: not IMS\'s')
  assert.equal(creditNoteCreateDuplicates([read({ byRefund: [], byOrder: ['158671'], total: 12.79 })], noIms).length, 0, 'another refund\'s credit')
})

test('[#1127 R2 MED-4] another owner is a live refund IMS will never raise a credit note for: a deleted refund, or one with a live CREDIT_NOTE row, is not', () => {
  const orderOnly = cn({ creditNoteId: 'x1', byOrder: ['158671'], total: 40, date: '2026-11-12' })
  const sibling = (over: Partial<OrderRefundKey>) => ctx({ refunds: [refundKey({}), refundKey({ id: 'r-equal', externalRefundId: '158690', creditNoteId: null, grossCents: 4000, ...over })] })
  assert.equal(duplicateVerdict(orderOnly, sibling({})), 'other', 'a Xeroom-era sibling of the same amount could own it')
  assert.equal(duplicateVerdict(orderOnly, sibling({ deleted: true })), 'duplicate', 'a deleted refund owns nothing')
  assert.equal(duplicateVerdict(orderOnly, sibling({ imsRaisesCreditNote: true })), 'duplicate', 'IMS raises that sibling\'s own credit note')
})

test('[#1127 R2 L4] creditNoteBelongsTo: a credit note found by number belongs to the order or refund only when its number or reference names one of them', () => {
  const keys = { orderIds: ['158671'], refundIds: ['166130'] }
  assert.equal(creditNoteBelongsTo({ creditNoteId: 'a', creditNoteNumber: 'CN-11629', reference: '166130' }, keys), true)
  assert.equal(creditNoteBelongsTo({ creditNoteId: 'a', creditNoteNumber: 'CN-11629', reference: '158671-Jane' }, keys), true)
  assert.equal(creditNoteBelongsTo({ creditNoteId: 'a', creditNoteNumber: 'SC-166130', reference: null }, keys), true)
  assert.equal(creditNoteBelongsTo({ creditNoteId: 'a', creditNoteNumber: 'CN-11629', reference: '170000' }, keys), false)
})

test('[#1127 R1 M5] the create-time total comes from the refund\'s stated gross, else the payload\'s tax-inclusive lines, else orderTotal: a PARTIAL refund\'s duplicate is caught', () => {
  assert.equal(creditNotePayloadGrossCents({ lines: [] }, 20.86), 2086, 'the stated gross first')
  assert.equal(creditNotePayloadGrossCents({ lineAmountsIncludeTax: true, lines: [{ quantity: 1, unitAmount: 8.28 }, { quantity: 2, unitAmount: 4.79 }] }, null), 1786)
  assert.equal(creditNotePayloadGrossCents({ lineAmountsIncludeTax: false, lines: [{ quantity: 1, unitAmount: 10 }], orderTotal: 12 }, null), 1200)
  assert.equal(creditNotePayloadGrossCents({ lineAmountsIncludeTax: false, lines: [{ quantity: 1, unitAmount: 10 }] }, null), null, 'tax-exclusive lines with no total: unknown, the same-total test is not made')
  assert.equal(creditNotePayloadGrossCents({ lineAmountsIncludeTax: true, lines: [{ quantity: 'x', unitAmount: 1 }] }, null), null)
})

test('[pnc8p note 1] the create-time duplicate check is its own system switch, held equal to the literal in the registry', () => {
  assert.equal(CREDIT_NOTE_DUPLICATE_CHECK_SETTING_KEY, 'xero_credit_note_duplicate_check_enabled')
  assert.ok(SYSTEM_SWITCH_KEYS.includes(CREDIT_NOTE_DUPLICATE_CHECK_SETTING_KEY))
})

// ---------------------------------------------------------------------------------------------------------------------------------------------
// MED-5 / L5: the waits hand the row back without spending a retry
// ---------------------------------------------------------------------------------------------------------------------------------------------

test('[0lpnb MED-5 / L5] awaiting-receipt and awaiting-sibling are handed back unsent without spending a retry, after a delay; the settled reasons keep their own handling', async () => {
  const { handsBackUnsentWithoutAttempt, unsentHandBackDelayMs, AWAITING_RECEIPT_RETRY_DELAY_MS, AWAITING_SIBLING_RETRY_DELAY_MS } = await import('@/lib/connectors/xero/sync-processor')
  for (const reason of ['awaiting-receipt', 'awaiting-sibling', 'producer-held', 'transport-refused'] as const) assert.equal(handsBackUnsentWithoutAttempt(reason), true, reason)
  for (const reason of ['claim-lost', 'lease-expired', 'dispatch-unrecorded', 'producer-shadowed', 'before-cutoff'] as const) assert.equal(handsBackUnsentWithoutAttempt(reason), false, reason)
  assert.equal(unsentHandBackDelayMs('awaiting-receipt'), AWAITING_RECEIPT_RETRY_DELAY_MS)
  assert.equal(unsentHandBackDelayMs('awaiting-sibling'), AWAITING_SIBLING_RETRY_DELAY_MS)
  assert.ok(AWAITING_RECEIPT_RETRY_DELAY_MS >= 60_000 && AWAITING_SIBLING_RETRY_DELAY_MS >= 30_000, 'a wait is never re-offered every tick')
  assert.equal(unsentHandBackDelayMs('transport-refused'), 0)
})

// ---------------------------------------------------------------------------------------------------------------------------------------------
// #1127 R1: the bounded backoff (H1), the call budget (H1), and the surviving mutants (L7)
// ---------------------------------------------------------------------------------------------------------------------------------------------

test('[#1127 R1 H1] the wait backoff doubles from its base to a 12-hour cap; an episode ends after 3 days or 10 waits', async () => {
  const p = await import('@/lib/connectors/xero/sync-processor')
  assert.equal(p.settlementWaitDelayMs('awaiting-receipt', 1), 15 * 60_000)
  assert.equal(p.settlementWaitDelayMs('awaiting-receipt', 2), 30 * 60_000)
  assert.equal(p.settlementWaitDelayMs('awaiting-receipt', 7), 12 * 3_600_000, '15 min x 64 = 16 h is capped at 12 h')
  assert.equal(p.settlementWaitDelayMs('awaiting-sibling', 1), 60_000)
  assert.equal(p.settlementWaitDelayMs('awaiting-sibling', 20), 12 * 3_600_000)
  assert.equal(p.SETTLEMENT_WAIT_MAX_COUNT, 10)
  assert.equal(p.SETTLEMENT_WAIT_MAX_MS, 3 * 24 * 3_600_000)
  let total = 0
  for (let n = 1; n <= p.SETTLEMENT_WAIT_MAX_COUNT; n++) total += p.settlementWaitDelayMs('awaiting-receipt', n)
  assert.ok(total < p.SETTLEMENT_WAIT_MAX_MS, `10 receipt waits span ${Math.round(total / 3_600_000)} h, under the 3-day cap`)
  // About 10 Xero balance reads per row per episode, not ~500 a day.
  assert.deepEqual(p.readSettlementWait({ _settlementWait: { reason: 'awaiting-receipt', since: '2026-11-20T00:00:00.000Z', count: 3 } }), { reason: 'awaiting-receipt', since: '2026-11-20T00:00:00.000Z', count: 3 })
  assert.equal(p.readSettlementWait({ _settlementWait: { reason: 'nope', since: 'x', count: 1 } }), null)
})

test('[#1127 R2 MED-1] the Xero call budget is PER DAY and persistent: one atomic upsert that refuses (spending nothing) past the cap; the reader stops at it unasked', async () => {
  const p = await import('@/lib/connectors/xero/sync-processor')
  const statements: string[] = []
  let used = 0
  // A fake of the one statement: it adds n only while the day stays within the cap, as the WHERE on the conflict update does.
  const client = { $queryRaw: async (q: TemplateStringsArray, ...values: unknown[]) => {
    statements.push(q.join('?'))
    const n = values[0] as number
    const cap = values[values.length - 1] as number
    if (used + n > cap) return []
    used += n
    return [{ used }]
  } }
  assert.equal(await p.spendSettlementXeroCalls(2, client as never, 3), true)
  assert.equal(await p.spendSettlementXeroCalls(2, client as never, 3), false, 'one left: a 2-call read is refused')
  assert.equal(used, 2, 'and nothing was spent by the refusal')
  assert.equal(await p.spendSettlementXeroCalls(1, client as never, 3), true)
  assert.equal(await p.spendSettlementXeroCalls(5, client as never, 3), false, 'more than a day holds is never asked')
  assert.match(statements[0]!, /INSERT INTO "xero_settlement_call_budget"[\s\S]*\(now\(\) AT TIME ZONE 'UTC'\)::date[\s\S]*ON CONFLICT \("day"\) DO UPDATE[\s\S]*WHERE "xero_settlement_call_budget"\."used" \+ \? <= \?/)
  assert.ok(p.SETTLEMENT_XERO_CALL_BUDGET_PER_DAY <= 250, 'well clear of the organisation\'s 1,000-call allowance, which Xeroom shares')
  const calls: string[] = []
  const res = await readOrderCreditNotesFromXero({ orderIds: ['158671'], refundIds: [] }, 'GBP', { get: async () => { calls.push('x'); return { ok: true, status: 200, data: { CreditNotes: [] } } as never }, spend: async () => false })
  assert.equal(res.ok, false)
  assert.equal((res as { budget?: boolean }).budget, true)
  assert.deepEqual(calls, [], 'nothing was asked')
})

test('[#1127 R2 H-A] the lease renewal keeps stamping custody ONLY for CREDIT_NOTE_ALLOCATION; every other type gets the statement development always wrote', async () => {
  const p = await import('@/lib/connectors/xero/sync-processor')
  assert.deepEqual([...p.STAMPING_CUSTODY_KEPT_TYPES], ['CREDIT_NOTE_ALLOCATION'])
  assert.deepEqual(p.stampingCustodyOptionsFor('CREDIT_NOTE_ALLOCATION'), { keepStampingCustody: true })
  for (const type of ['INVOICE_PAYMENT', 'BILL_PAYMENT', 'PURCHASE_CREDIT_NOTE_ALLOCATION', 'CREDIT_NOTE', 'COGS_REVERSAL', 'SALES_INVOICE', 'MANUAL_JOURNAL']) {
    assert.equal(p.stampingCustodyOptionsFor(type), undefined, type)
  }
  const { readFile } = await import('node:fs/promises')
  const src = await readFile('lib/connectors/xero/sync-processor.ts', 'utf8')
  const fn = src.slice(src.indexOf('export async function renewClaimForRemoteWrite('), src.indexOf('What to say when a claim was lost before anything was sent'))
  const plain = fn.slice(fn.indexOf('keepCustody : {'))
  assert.match(plain, /where: \{ \.\.\.heldClaimWhere\(entryId, held\), connector: XERO_CONNECTOR, \.\.\.xeroNotBeforeCutoffWhere\(xeroCutoffFloor\(\)\) \},/, 'the default statement: development\'s where')
  assert.match(plain, /data: write \? \{ processingStartedAt: renewedAt, \.\.\.write \} : \{ processingStartedAt: renewedAt \},/, 'and development\'s data: custody is left to the trigger')
  assert.ok(fn.includes('updateMany(options?.keepStampingCustody ? keepCustody : {'), 'the custody statement is the opt-in branch of the one write')
  assert.equal(fn.split('accountingSyncLog.updateMany(').length - 1, 1, 'still exactly one write')
  for (const runner of ['openRemoteWriteLease(entry.id, claimedAt, undefined, undefined, stampingCustodyOptionsFor(entry.type))', 'openRemoteWriteLease(entry.id, claimedAt, job, undefined, stampingCustodyOptionsFor(entry.type))']) {
    assert.ok(src.includes(runner), runner)
  }
})

test('[#1127 R1 L7] the reader refuses a search that spans pages, and one with more live matches than it reads one by one', async () => {
  const keys = { orderIds: ['158671'], refundIds: [] }
  const paged = { get: async () => ({ ok: true, status: 200, data: { CreditNotes: [{ CreditNoteID: 'a', Reference: '158671' }], pagination: { pageCount: 2 } } }) as never }
  const r1 = await readOrderCreditNotesFromXero(keys, 'GBP', paged)
  assert.equal(r1.ok, false)
  assert.match((r1 as { error: string }).error, /filled its page/)
  const many = Array.from({ length: MAX_MATCHED_CREDIT_NOTES + 1 }, (_, i) => ({ CreditNoteID: `m${i}`, Reference: '158671', Status: 'AUTHORISED' }))
  const r2 = await readOrderCreditNotesFromXero(keys, 'GBP', { get: async () => ({ ok: true, status: 200, data: { CreditNotes: many } }) as never })
  assert.equal(r2.ok, false)
  assert.match((r2 as { error: string }).error, new RegExp(`more than IMS reads one by one \\(${MAX_MATCHED_CREDIT_NOTES}\\)`))
  const atCap = many.slice(0, MAX_MATCHED_CREDIT_NOTES)
  const r3 = await readOrderCreditNotesFromXero(keys, 'GBP', { get: async (path: string) => (path.startsWith('CreditNotes?') ? { ok: true, status: 200, data: { CreditNotes: atCap } } : { ok: true, status: 200, data: { CreditNotes: [{ CreditNoteID: decodeURIComponent(path.split('/')[1]!), Payments: [] }] } }) as never })
  assert.equal(r3.ok, true, 'exactly the cap is read')
})

test('[#1127 R1 L7] readOrderCreditNoteKeys: the order id, EVERY refund id (older and newer, deleted ones, parked ones), IMS credit notes, gross, date and acknowledgements', async () => {
  const client = {
    shoppingOrderLink: { findMany: async () => [{ externalOrderId: '158671' }] },
    salesOrderRefund: { findMany: async () => [
      { id: 'r1', externalRefundId: 158690, accountingCreditNoteId: 'cn-1', statedGrossForeign: { toString: () => '-12.79' }, refundedAt: new Date('2026-11-01T10:00:00Z'), creditNoteNotDuplicate: [{ creditNoteId: 'X9', creditNoteNumber: 'CN-9', by: 'Jan', reason: 'r', at: 'now' }], deletedAt: null },
      { id: 'r2', externalRefundId: 158700, accountingCreditNoteId: null, statedGrossForeign: null, refundedAt: new Date('2026-11-12T10:00:00Z'), creditNoteNotDuplicate: null, deletedAt: null },
      { id: 'r3', externalRefundId: null, accountingCreditNoteId: null, statedGrossForeign: null, refundedAt: new Date('2026-11-13T10:00:00Z'), creditNoteNotDuplicate: 'junk', deletedAt: new Date() },
    ] },
    shoppingSyncLog: { findMany: async () => [{ externalId: '158710' }, { externalId: 'not-a-number' }, { externalId: null }] },
    accountingSyncLog: { findMany: async () => [{ referenceId: 'r2' }] },
  }
  const out = await readOrderCreditNoteKeys(client as unknown as Parameters<typeof readOrderCreditNoteKeys>[0], 'o-1')
  assert.deepEqual(out.keys, { orderIds: ['158671'], refundIds: ['158690', '158700', '158710'] })
  assert.deepEqual([...out.imsCreditNotes], [['cn-1', 'r1']])
  assert.deepEqual(out.refunds.map((r) => [r.id, r.externalRefundId, r.grossCents, r.refundedOn, r.notDuplicateOf, r.deleted, r.imsRaisesCreditNote]), [
    ['r1', '158690', 1279, '2026-11-01', ['x9'], false, false], ['r2', '158700', null, '2026-11-12', [], false, true], ['r3', null, null, '2026-11-13', [], true, false],
  ])
})

test('[#1127 R1 L10] lookupSalesCreditNoteByNumber: one read-only GET by number; voided ones are not live; a number that would re-punctuate the query is refused unasked', async () => {
  const calls: string[] = []
  const get = async (path: string) => { calls.push(decodeURIComponent(path)); return { ok: true, status: 200, data: { CreditNotes: [{ CreditNoteID: 'a', CreditNoteNumber: 'CN-11629', Status: 'VOIDED' }, { CreditNoteID: 'b', CreditNoteNumber: 'cn-11573', Status: 'AUTHORISED', Total: 40 }] } } as never }
  assert.deepEqual(await lookupSalesCreditNoteByNumber('CN-11573', { get }), { ok: true, found: [{ creditNoteId: 'b', status: 'AUTHORISED', reference: null, total: 40, currency: null }] })
  assert.match(calls[0]!, /CreditNoteNumber == "CN-11573"/)
  assert.deepEqual(await lookupSalesCreditNoteByNumber('CN-11629', { get }), { ok: true, found: [] })
  assert.equal((await lookupSalesCreditNoteByNumber('CN"1 OR 1==1', { get })).ok, false)
  assert.equal(calls.length, 2)
})

test('[#1127 R1] xeroDocumentDate reads DateString, else the /Date(ms)/ form', () => {
  assert.equal(xeroDocumentDate({ DateString: '2026-11-10T00:00:00' }), '2026-11-10')
  assert.equal(xeroDocumentDate({ Date: '/Date(1762732800000+0000)/' }), '2025-11-10')
  assert.equal(xeroDocumentDate({}), null)
})

test('[#1127 R1 L6] BOTH runners route a settlement wait through its own hand-back BEFORE the transport-refusal guard, and the create path asks the duplicate check behind its switch', async () => {
  const { readFile } = await import('node:fs/promises')
  const src = await readFile('lib/connectors/xero/sync-processor.ts', 'utf8')
  const direct = src.slice(src.indexOf('async function processPendingXeroSyncDirect('), src.indexOf('async function processPendingXeroSyncViaOutbox('))
  const outbox = src.slice(src.indexOf('async function processPendingXeroSyncViaOutbox('), src.indexOf('async function guardCancelledSalesOrderInvoice('))
  for (const [name, block, call] of [['direct', direct, 'handBackSettlementWait({ entry, notPosted, lease, attempt })'], ['outbox', outbox, 'handBackSettlementWait({ entry, notPosted, lease, attempt, job })']] as const) {
    const branch = block.slice(block.indexOf('if (syncResult.notPosted) {'))
    const wait = branch.indexOf('if (isSettlementWait(notPosted.reason)) {')
    const guard = branch.indexOf("} else if (notPosted.reason === 'transport-refused' || notPosted.reason === 'producer-held') {")
    assert.ok(wait > 0 && guard > wait, `${name}: the wait branch comes first`)
    assert.ok(branch.slice(wait, guard).includes(call), `${name}: and calls the settlement hand-back`)
  }
  const create = src.slice(src.indexOf("case 'CREDIT_NOTE': {"), src.indexOf("case 'CREDIT_NOTE_VOID': {"))
  const check = create.indexOf('const duplicateRefusal = await salesCreditNoteDuplicateRefusal(entryId, referenceType, referenceId, payload)')
  assert.ok(check > 0 && check < create.indexOf("lease.fenceBeforeRemoteWrite('credit-note')"), 'the duplicate check runs before the fence')
  assert.ok(create.includes('if (duplicateRefusal) return duplicateRefusal'))
})

// ---------------------------------------------------------------------------------------------------------------------------------------------
// #1127 follow-ups
// ---------------------------------------------------------------------------------------------------------------------------------------------

const sibling = (over: Record<string, unknown> = {}) => ({ refundId: 'r-xeroom', externalRefundId: '158690', grossCents: 4000, refundedOn: '2026-11-05', hasImsCreditNote: false, ...over })
const SELF_GROSS = 2500
const selfSibling = () => ({ refundId: 'r-self', externalRefundId: '158700', grossCents: SELF_GROSS, refundedOn: '2026-11-12', hasImsCreditNote: true })
const siblingWitness = (creditNotes: WitnessCreditNote[], siblings: ReturnType<typeof sibling>[]) => {
  const all = [selfSibling(), ...siblings]
  const c = ctx({ refunds: [refundKey({ grossCents: SELF_GROSS }), ...siblings.map((x) => refundKey({ id: x.refundId, externalRefundId: x.externalRefundId, creditNoteId: null, grossCents: x.grossCents, refundedOn: x.refundedOn }))] })
  return decideXeroCreditNoteWitness({
    creditNotes, settlingCreditNoteId: 'cn-self', imsCreditNotes: c.imsCreditNotes, isDuplicate: (x) => duplicateVerdict({ ...x, date: x.date ?? null }, c) === 'duplicate',
    siblings: all, selfRefundId: 'r-self',
  })
}
const imsFacts = (map: Record<string, number>) => {
  const m = new Map(Object.entries(map).map(([k, v]) => [k, toDecimal(v)]))
  const total = Object.values(map).reduce((a, b) => a + b, 0)
  return facts({ priorCashOut: toDecimal(total), priorCashOutSettled: toDecimal(total), cashOutByRefund: m, cashOutSettledByRefund: m })
}
const xeroCn = (id: string, over: Partial<WitnessCreditNote> = {}) => cn({ creditNoteId: id, creditNoteNumber: `N-${id}`, byOrder: ['158671'], total: 40, date: '2026-11-06', paidOutCents: 4000, ...over })
const cashOut = (creditNotes: WitnessCreditNote[], siblings: ReturnType<typeof sibling>[], ims: Record<string, number>) => {
  const d = siblingWitness(creditNotes, siblings)
  assert.ok(d.kind === 'ok')
  return withXeroCashOut(imsFacts(ims), d.witness).priorCashOut.toNumber()
}

test('[M7] a Xeroom-era sibling whose credit note IMS does not know: IMS recorded its 40 payment AND Xero shows 40 on the one order-only credit note of that total: ONE 40 out, not two', () => {
  const one = xeroCn('xeroom-1')
  assert.equal(cashOut([one], [sibling()], { 'r-xeroom': 40 }), 40)
  const decided = siblingWitness([one], [sibling()])
  assert.ok(decided.kind === 'ok')
  assert.equal(refundPaymentCap(withXeroCashOut(imsFacts({ 'r-xeroom': 40 }), decided.witness), 50).toNumber(), 10)
  const unattributed = witness([one], ctx({ refunds: [refundKey({}), refundKey({ id: 'r-xeroom', externalRefundId: '158690', creditNoteId: null, grossCents: 1000 })] }))
  assert.ok(unattributed.kind === 'ok')
  assert.equal(withXeroCashOut(imsFacts({ 'r-xeroom': 40 }), unattributed.witness).priorCashOut.toNumber(), 80, 'PRECONDITION: with no sibling attribution the same payment is counted twice')
})

test('[HIGH-1 A] the accountant\'s order-only paid credit note of the same total as a sibling that has NO Xero credit note of its own does not hide that sibling\'s IMS-recorded payment where the figures differ', () => {
  // sibling paid 40 recorded in IMS; Xero's only 40-total CN shows 30 paid out (a different payment): the two ADD, never max
  assert.equal(cashOut([xeroCn('acct-1', { paidOutCents: 3000 })], [sibling()], { 'r-xeroom': 40 }), 70)
  // and the same figure on a credit note the sibling could not own (two eligible siblings): unattributed, in full
  assert.equal(cashOut([xeroCn('acct-1')], [sibling(), sibling({ refundId: 'r-b', externalRefundId: '158691' })], { 'r-xeroom': 40 }), 80)
})

test('[HIGH-1 B] a rounding difference (39.99 against 40.00) is not a match: the credit note is counted in full', () => {
  assert.equal(cashOut([xeroCn('c', { total: 39.99, paidOutCents: 3999 })], [sibling()], { 'r-xeroom': 40 }), 79.99)
})

test('[HIGH-1 C] a total that is ALSO the gross of the refund being settled is never attributed to a sibling', () => {
  const sib = sibling({ grossCents: SELF_GROSS })
  assert.equal(cashOut([xeroCn('c', { total: 25, paidOutCents: 2500 })], [sib], { 'r-xeroom': 25 }), 50)
})

test('[HIGH-1 D] two siblings of equal gross: nothing is paired by total, whatever order Xero lists the credit notes in', () => {
  const sibs = [sibling(), sibling({ refundId: 'r-b', externalRefundId: '158691', refundedOn: '2026-11-07' })]
  const a = xeroCn('a'), b = xeroCn('b', { paidOutCents: 1000 })
  assert.equal(cashOut([a, b], sibs, { 'r-xeroom': 40, 'r-b': 10 }), 100)
  assert.equal(cashOut([b, a], sibs, { 'r-xeroom': 40, 'r-b': 10 }), 100, 'the same sum in the other order')
})

test('[R2 HIGH-1] a sibling WITH its own IMS credit note paid 40 plus a hand credit note naming it paid 40 is 80 out, never merged', () => {
  const sib = sibling({ hasImsCreditNote: true })
  const hand = xeroCn('hand', { byOrder: [], byRefund: ['158690'] })
  assert.equal(attributeCreditNotesToSiblings([hand], [sib], SELF_GROSS).size, 0)
  assert.equal(cashOut([hand], [sib], { 'r-xeroom': 40 }), 80)
  assert.equal(cashOut([hand], [sibling()], { 'r-xeroom': 40 }), 40, 'without an IMS credit note the same figure is one payment')
})

test('[ig7mb] a credit note naming a refund never falls through to a by-total pairing with another sibling: hand CN (total 30) names R (own IMS credit note) paid 30, Xeroom-era S of gross 30 IMS-paid 30 -> 60 out', () => {
  // the hand credit note's total (30) is NOT the gross of the refund being settled (SELF_GROSS 25), so the self-gross guard cannot hide a fall-through: without the
  // "names a refund" rule the by-total pairing would take S (30 = 30) and merge the two figures into one 30.
  const r = sibling({ refundId: 'r-r', externalRefundId: '158691', grossCents: 9000, hasImsCreditNote: true })
  const sib = sibling({ refundId: 'r-s', externalRefundId: '158692', grossCents: 3000 })
  const hand = xeroCn('hand', { byOrder: [], byRefund: ['158691'], total: 30, paidOutCents: 3000 })
  assert.notEqual(30 * 100, SELF_GROSS, 'PRECONDITION: the total is not the settling refund\'s gross')
  assert.equal(attributeCreditNotesToSiblings([hand], [r, sib], SELF_GROSS).size, 0)
  assert.equal(cashOut([hand], [r, sib], { 'r-r': 0, 'r-s': 30 }), 60)
  const unnamed = xeroCn('plain', { byOrder: ['158671'], total: 30, paidOutCents: 3000 })
  assert.equal(cashOut([unnamed], [r, sib], { 'r-r': 0, 'r-s': 30 }), 30, 'CONTROL: the same credit note naming no refund IS paired with S by total (one payment)')
})

test('[ta0oi MED-1/LOW-1] a credit note that NAMES a sibling without an IMS credit note is one payment with IMS\'s figure only when they reconcile (within a cent); any other pair ADDS', () => {
  const named = (paid: number, id = 'hand') => xeroCn(id, { byOrder: [], byRefund: ['158690'], total: 40, paidOutCents: paid })
  assert.equal(cashOut([named(4000)], [sibling()], { 'r-xeroom': 40 }), 40, 'equal: one payment')
  assert.equal(cashOut([named(3999)], [sibling()], { 'r-xeroom': 40 }), 40, '39.99 against 40: within a cent, one payment')
  assert.equal(cashOut([named(4001)], [sibling()], { 'r-xeroom': 40 }), 40.01, '40.01 against 40: one payment, the larger counts')
  // a genuine second payment: gateway refund 40 recorded in IMS, a separate 30 bank refund on the hand credit note naming it: 70 out, never 40
  assert.equal(cashOut([named(3000)], [sibling()], { 'r-xeroom': 40 }), 70)
  assert.equal(cashOut([named(5000)], [sibling()], { 'r-xeroom': 40 }), 90)
  assert.equal(cashOut([named(3000)], [sibling()], { 'r-xeroom': 0 }), 30, 'IMS recorded nothing: Xero\'s figure')
  assert.equal(cashOut([named(3000, 'a'), named(3000, 'b')], [sibling()], { 'r-xeroom': 40 }), 100)
  assert.equal(cashOut([xeroCn('t', { paidOutCents: 3000 })], [sibling()], { 'r-xeroom': 40 }), 70, 'by total: adds')
  assert.equal(cashOut([named(3000)], [sibling({ hasImsCreditNote: true })], { 'r-xeroom': 40 }), 70)
  const d = siblingWitness([named(3000)], [sibling()])
  assert.ok(d.kind === 'ok')
  assert.equal(withXeroCashOut(facts({ priorCashOut: toDecimal(40), priorCashOutSettled: toDecimal(40) }), d.witness).priorCashOut.toNumber(), 70)
})

test('[ta0oi L5] a credit note in another currency is never paired to a sibling by total; partial and one-cent-off credit notes stay unattributed and are listed', () => {
  const d = (cns: WitnessCreditNote[], orderCurrency?: string) => {
    const c = ctx({ refunds: [refundKey({ grossCents: SELF_GROSS }), refundKey({ id: 'r-xeroom', externalRefundId: '158690', creditNoteId: null, grossCents: 4000, refundedOn: '2026-11-05' })] })
    return decideXeroCreditNoteWitness({ creditNotes: cns, settlingCreditNoteId: 'cn-self', imsCreditNotes: c.imsCreditNotes, isDuplicate: () => false, siblings: [selfSibling(), sibling()], selfRefundId: 'r-self', ...(orderCurrency ? { orderCurrency } : {}) })
  }
  const eur = xeroCn('eur', { currency: 'EUR' })
  assert.equal(attributeCreditNotesToSiblings([eur], [sibling()], SELF_GROSS, new Set(), new Set(), 'GBP').size, 0, 'EUR credit note, GBP order')
  assert.equal(attributeCreditNotesToSiblings([xeroCn('gbp', { currency: 'GBP' })], [sibling()], SELF_GROSS, new Set(), new Set(), 'GBP').size, 1)
  assert.equal(attributeCreditNotesToSiblings([xeroCn('none', { currency: null })], [sibling()], SELF_GROSS, new Set(), new Set(), 'GBP').size, 1, 'no stated currency: not a reason to refuse (the reader refuses cash in another currency)')
  const partial = d([xeroCn('partial', { total: 12.5, paidOutCents: 1250 }), xeroCn('cent', { total: 39.99, paidOutCents: 3999 })], 'GBP')
  assert.ok(partial.kind === 'ok')
  assert.deepEqual(partial.witness.unattributedCreditNotes?.map((u) => [u.creditNoteId, u.paidOut.toNumber()]), [['cent', 39.99], ['partial', 12.5]].sort(), 'listed in the fixed (date, id) order')
  assert.equal(partial.witness.unattributedPaidOut.toNumber(), 52.49)
  const unpaid = d([xeroCn('unpaid', { total: 12.5, paidOutCents: 0 })], 'GBP')
  assert.ok(unpaid.kind === 'ok')
  assert.deepEqual(unpaid.witness.unattributedCreditNotes, [], 'a credit note that paid nothing has nothing to surface')
})

test('[ta0oi L5] the refund date a credit note is compared with is the UK business date, not the UTC one', async () => {
  const client = {
    shoppingOrderLink: { findMany: async () => [] },
    salesOrderRefund: { findMany: async () => [{ id: 'r1', externalRefundId: 1, accountingCreditNoteId: null, statedGrossForeign: null, refundedAt: new Date('2026-06-30T23:30:00Z'), creditNoteNotDuplicate: null, deletedAt: null }] },
    shoppingSyncLog: { findMany: async () => [] },
    accountingSyncLog: { findMany: async () => [] },
  }
  const out = await readOrderCreditNoteKeys(client as unknown as Parameters<typeof readOrderCreditNoteKeys>[0], 'o-1')
  assert.equal(out.refunds[0]!.refundedOn, '2026-07-01', '23:30 UTC on 30 June is 00:30 on 1 July in London (BST)')
})

test('[MED-3] credit notes that NAME a sibling are attributed first and claim it: a by-total credit note cannot take a sibling a named one owns', () => {
  const sibs = [sibling(), sibling({ refundId: 'r-b', externalRefundId: '158691', grossCents: 1200 })]
  const named = xeroCn('named', { byOrder: [], byRefund: ['158690'], total: 12, paidOutCents: 1200 })
  const byTotal = xeroCn('bytotal', { total: 40, paidOutCents: 4000 })
  const map = attributeCreditNotesToSiblings([byTotal, named], sibs, SELF_GROSS)
  assert.equal(map.get('named'), 'r-xeroom')
  assert.equal(map.has('bytotal'), false, 'the only sibling of gross 40 is claimed by the named one')
  assert.deepEqual([...attributeCreditNotesToSiblings([xeroCn('only')], [sibling()], SELF_GROSS)], [['only', 'r-xeroom']], 'a lone credit note and a lone sibling pair')
  assert.equal(attributeCreditNotesToSiblings([xeroCn('early', { date: '2026-11-01' })], [sibling()], SELF_GROSS).size, 0, 'dated before the refund')
  assert.equal(attributeCreditNotesToSiblings([xeroCn('x')], [sibling({ hasImsCreditNote: true })], SELF_GROSS).size, 0, 'a sibling with its own IMS credit note')
})

test('[LOW-2 / HIGH-2] a REFUND id matches on any whole digit run; an ORDER id on any run, except in replacement wording, where only the leading id counts', () => {
  const keys = { orderIds: ['162199'], refundIds: ['162752', '162760'] }
  const hit = (reference: string, number = 'CN-1') => matchOrderCreditNote({ CreditNoteID: 'x', CreditNoteNumber: number, Reference: reference }, keys)
  for (const [reference, order, refunds] of [
    ['Order 2 of 162199', ['162199'], []],
    ['Order 162199 Refund ID 162752', ['162199'], ['162752']],
    ['162199/162752', ['162199'], ['162752']],
    ['162199 - 162752', ['162199'], ['162752']],
    ['Ord 162199 refund no. 162752', ['162199'], ['162752']],
    ['WC162199 R162752', ['162199'], ['162752']],
    ['Order 162199 replacement refund 162752', ['162199'], ['162752']],
    ['Refunds 162752, 162760', [], ['162752', '162760']],
  ] as const) {
    const m = hit(reference)
    assert.deepEqual([m?.byOrder, m?.byRefund], [order, refunds], reference)
  }
  assert.equal(hit('162199-Jane replaced by 157026')?.byOrder.includes('157026'), false, 'order 162199 does not own 157026')
  assert.deepEqual(namedIds('Replacement 157026 for 157021'), ['157026', '157021'], 'replacement wording keeps EVERY id of five or more digits (dropping the second loses the order that owns it)')
  assert.deepEqual(namedIds('Order 2 of 162199 replacement 157026'), ['162199', '157026'], 'short runs are dropped, long ids kept')
  assert.deepEqual(namedIds('Orig 157021, replacement 157026 refund'), ['157021', '157026'])
  assert.deepEqual(namedIds('moved to 12'), ['12'], 'wording with no long id: the first run')
  assert.deepEqual(namedIds('Order 158671 refund 161212'), ['158671', '161212'])
  assert.deepEqual(namedIds(null), [])
  const other = { orderIds: ['157026'], refundIds: [] as string[] }
  assert.notEqual(matchOrderCreditNote({ CreditNoteID: 'c', CreditNoteNumber: 'CN-11394', Reference: '157021-Name replaced by 157026' }, other), null, 'order 157026 is named by the credit note for 157021: the credit note is shown for it (counted, never missed)')
  assert.deepEqual(matchOrderCreditNote({ CreditNoteID: 'e', CreditNoteNumber: 'sc-162752', Reference: null }, { orderIds: [], refundIds: ['162752'] })?.byRefund, ['162752'], 'SC- matches in any case when returned')
})

test('[LOW-8] the credit note being settled is not read on its own (one Xero call saved), and stays out of the cash', async () => {
  const xero = fakeXero(
    [
      { CreditNoteID: 'self-cn', CreditNoteNumber: 'SC-161212', Reference: '161212', Status: 'AUTHORISED', Type: 'ACCRECCREDIT', Total: 40 },
      { CreditNoteID: 'x1', CreditNoteNumber: 'CN-11001', Reference: '158671-Jane', Status: 'PAID', Type: 'ACCRECCREDIT', CurrencyCode: 'GBP', Total: 40 },
    ],
    { x1: { CreditNoteID: 'x1', CurrencyCode: 'GBP', Total: 40, Status: 'PAID', Payments: [{ Amount: 40 }] } },
  )
  const read = await readOrderCreditNotesFromXero({ orderIds: ['158671'], refundIds: ['161212'] }, 'GBP', { ...xero, skipCreditNoteId: 'SELF-CN' })
  assert.equal(read.ok, true)
  assert.deepEqual(xero.calls.filter((c) => !c.startsWith('CreditNotes?')), ['CreditNotes/x1'])
})

test('[L1] the duplicate-check switch is read through the registry', async () => {
  const { resetCreditNoteDuplicateCheckCache } = await import('@/lib/connectors/xero/order-credit-notes')
  resetCreditNoteDuplicateCheckCache()
  const store = (value: string | null | Error) => ({ setting: { findUnique: async () => { if (value instanceof Error) throw value; return value === null ? null : { value } } } })
  assert.equal(await isCreditNoteDuplicateCheckEnabled(store(null)), false, 'unset: the registry default (off)')
  assert.equal(await isCreditNoteDuplicateCheckEnabled(store('true')), true)
  assert.equal(await isCreditNoteDuplicateCheckEnabled(store('TRUE')), false, 'exact string only')
  assert.equal(await isCreditNoteDuplicateCheckEnabled(store(new Error('connection reset'))), false, 'a failed read keeps the last good value (here the exact-string check of \'TRUE\', i.e. OFF); see the L1 test below for the never-read case')
})

test('[L3] the held credit note\'s Xero status is read by id (read only); unreadable is unknown, never a status', async () => {
  const get = (data: unknown, ok = true) => async <T,>() => ({ ok, status: ok ? 200 : 500, data: data as T, ...(ok ? {} : { error: 'boom' }) })
  assert.deepEqual(await readSalesCreditNoteStatus('cn-1', { get: get({ CreditNotes: [{ CreditNoteID: 'cn-1', Status: 'voided', CreditNoteNumber: 'CN-9' }] }) }), { ok: true, status: 'VOIDED', number: 'CN-9', type: null, total: null, reference: null })
  assert.equal((await readSalesCreditNoteStatus('cn-1', { get: get({}, false) })).ok, false)
  assert.equal((await readSalesCreditNoteStatus('cn-1', { get: get({ CreditNotes: [{ CreditNoteID: 'cn-1' }] }) })).ok, false, 'no status stated')
  assert.equal((await readSalesCreditNoteStatus('cn-1', { get: get({ CreditNotes: [{ CreditNoteID: 'other', Status: 'PAID' }] }) })).ok, false, 'another document is not this one')
})

test('[LOW-1] the where-clause stays within what the header says: Reference.Contains and the exact SC- number; the header no longer claims CN numbers are digit-searched', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync('lib/connectors/xero/order-credit-notes.ts', 'utf8')
  assert.match(src, /CREDIT NOTE NUMBER is NOT searched by digits/)
  assert.match(src, /new to the codebase and has not been verified against live Xero/)
  const where = orderCreditNoteSearchWhere({ orderIds: ['1'], refundIds: ['2'] })
  assert.ok(!/CreditNoteNumber\.Contains/.test(where))
})

test('[LOW-3] the in-flight settlements are read BEFORE the proven-or-attempted ones, and not in the same Promise.all', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync('lib/domain/accounting/credit-note-allocation.ts', 'utf8')
  const fn = src.slice(src.indexOf('export async function readCreditNoteSettlementFacts('))
  const inFlight = fn.indexOf('const inFlightSettlements = await')
  const posted = fn.indexOf('postedSettlements] = await Promise.all')
  assert.ok(inFlight > 0 && posted > inFlight, 'in-flight first')
  assert.ok(!fn.slice(posted).slice(0, 4000).includes('inFlightSettlements = await'), 'and not after')
})

test('[ta0oi LOW-1] replacement wording is wider (moved, applied to, new order), and a phone number is not an id', () => {
  for (const text of ['157021 moved to 157026', 'credit applied to 157026 (was 157021)', 'new order 157026 for 157021', 'Order 2 moved to 157026']) {
    assert.deepEqual(namedIds(text).filter((id) => id.length >= 5), text.match(/\d{5,}/g), text)
  }
  assert.deepEqual(namedIds('Order 2 moved to 157026'), ['157026'], 'wording present: the short run is dropped')
  assert.deepEqual(namedIds('Order 2 for 157026'), ['2', '157026'], 'no wording: every run')
  const keys = { orderIds: ['158671'], refundIds: ['162752'] }
  const hit = (reference: string) => matchOrderCreditNote({ CreditNoteID: 'x', CreditNoteNumber: 'CN-1', Reference: reference }, keys)
  // a phone-shaped span that carries a KNOWN id keeps it (a false hold is cheap, a missed credit note could credit twice); without a known id it is set aside
  assert.deepEqual(hit('Jane Smith +44 7700 158671')?.byOrder, ['158671'])
  assert.deepEqual(digitRuns('Jane Smith +44 7700 158671'), [])
  assert.deepEqual(digitRuns('Jane 07700 158671'), [])
  assert.equal(matchOrderCreditNote({ CreditNoteID: 'x', CreditNoteNumber: 'CN-1', Reference: 'Jane +44 7700 900123' }, keys), null)
  assert.deepEqual(hit('Order 158671 call 07700 900123')?.byOrder, ['158671'], 'the id beside a phone number still matches')
  assert.equal(hit('15867100'), null, 'a longer run is not the id')
  assert.deepEqual(hit('WC158671')?.byOrder, ['158671'])
})

test('[ta0oi r1 MED-1] the phone-number rule never eats a real id: bounded shapes, and a run equal to a known id is kept', () => {
  const ids = (reference: string, keys: { orderIds: string[]; refundIds: string[] }) => {
    const m = matchOrderCreditNote({ CreditNoteID: 'x', CreditNoteNumber: 'CN-1', Reference: reference }, keys)
    return m === null ? null : [...m.byOrder, ...m.byRefund].sort()
  }
  const k = { orderIds: [] as string[], refundIds: ['161212'] }
  for (const reference of ['Jane +44 7700 900123 161212', '+447700900123 / 161212', '+5 161212 161213', '0161 161212', 'Ref 012 161212 refund', '07700 900123 161212']) {
    assert.deepEqual(ids(reference, k), ['161212'], reference)
  }
  assert.deepEqual(ids('order 161212 +10.00/-5.00 162000', { orderIds: ['162000'], refundIds: ['161212'] }), ['161212', '162000'])
  assert.deepEqual(ids('+5 161212 161213', { orderIds: ['161213'], refundIds: ['161212'] }), ['161212', '161213'])
  // keep: an id that sits inside a phone-shaped span is still matched
  assert.deepEqual(ids('Jane +44 16121 161212', k), ['161212'])
  // the lookalike without a known id stays set aside
  assert.deepEqual(digitRuns('Jane +44 7700 900123 161212'), ['161212'])
  assert.deepEqual(digitRuns('Jane +44 7700 900123'), [])
  assert.deepEqual(digitRuns('call 01632 960 123'), [])
})

test('[ta0oi r1 LOW-5] replacement words are whole words', () => {
  assert.deepEqual(namedIds('Order 2 of 162199 reexchanged 157026x'), ['2', '162199', '157026'], 'no word boundary hit: every run')
  assert.deepEqual(namedIds('Order 2 of 162199 Replacement 157026'), ['162199', '157026'])
  assert.deepEqual(namedIds('Order 2 of 162199 unmoved 157026'), ['2', '162199', '157026'], '"unmoved" is not "moved"')
  assert.deepEqual(namedIds('Order 2 of 162199 moved 157026'), ['162199', '157026'])
})

test('[ta0oi r1 LOW-4] writeDuplicateHoldLocked: locks first, leaves out a credit note acknowledged meanwhile, clears when nothing is left', async () => {
  const { writeDuplicateHoldLocked } = await import('@/lib/connectors/xero/sync-processor')
  const run = async (acks: unknown, hold: Array<{ creditNoteId: string }>) => {
    const calls: string[] = []
    let written: unknown = 'unset'
    const tx = {
      $queryRaw: async (strings: TemplateStringsArray) => { calls.push(`lock:${strings.join('?')}`); return [] },
      salesOrderRefund: {
        findUnique: async () => { calls.push('read'); return { creditNoteNotDuplicate: acks } },
        updateMany: async (args: { data: { creditNoteDuplicateHold: unknown } }) => { calls.push('write'); written = args.data.creditNoteDuplicateHold; return {} },
      },
    }
    await writeDuplicateHoldLocked(tx as never, 'r1', hold)
    return { calls, written }
  }
  const ack = [{ creditNoteId: 'CN-A', creditNoteNumber: null, by: 'x', reason: 'r', at: 'now' }]
  const r1 = await run(ack, [{ creditNoteId: 'cn-a' }, { creditNoteId: 'cn-b' }])
  assert.match(r1.calls[0]!, /FOR UPDATE/)
  assert.deepEqual(r1.calls.slice(1), ['read', 'write'])
  assert.deepEqual(r1.written, [{ creditNoteId: 'cn-b' }], 'the acknowledged one (any case) is left out')
  const r2 = await run(ack, [{ creditNoteId: 'CN-A' }])
  assert.notDeepEqual(r2.written, [], 'nothing left: the hold is cleared (DbNull), not an empty list')
  const r3 = await run(null, [{ creditNoteId: 'cn-a' }])
  assert.deepEqual(r3.written, [{ creditNoteId: 'cn-a' }], 'no acknowledgements: written as computed')
})

test('[ta0oi L1] a failed switch read keeps the last good value; with none it is UNKNOWN (null): the create is held and retried, never run unchecked or checked blind', async () => {
  const { resetCreditNoteDuplicateCheckCache } = await import('@/lib/connectors/xero/order-credit-notes')
  const store = (value: string | null | Error) => ({ setting: { findUnique: async () => { if (value instanceof Error) throw value; return value === null ? null : { value } } } })
  resetCreditNoteDuplicateCheckCache()
  assert.equal(await isCreditNoteDuplicateCheckEnabled(store(new Error('reset'))), null, 'never read, unreadable: unknown')
  assert.equal(await isCreditNoteDuplicateCheckEnabled(store(null)), false, 'read off')
  assert.equal(await isCreditNoteDuplicateCheckEnabled(store(new Error('reset'))), false, 'unreadable after a good OFF reading: OFF, as last known')
  assert.equal(await isCreditNoteDuplicateCheckEnabled(store('true')), true)
  assert.equal(await isCreditNoteDuplicateCheckEnabled(store(new Error('reset'))), true, 'unreadable after a good ON reading: ON')
  resetCreditNoteDuplicateCheckCache()
})

const REFUSAL_NOW = Date.parse('2026-11-29T12:00:00Z')
const DAY = 86_400_000
const REFUSAL_ROW = { attemptRevision: 1, retryCount: 0 }
/** Deps that FAIL the test on any Xero read or any db read: the unknown-switch path must reach none of them. */
const noReads = (over: Record<string, unknown> = {}) => ({
  now: () => REFUSAL_NOW,
  readRefund: async () => { throw new Error('refund read while the switch is unknown') },
  readKeys: async () => { throw new Error('keys read while the switch is unknown') },
  readFromXero: async () => { throw new Error('LIVE XERO READ while the switch is unknown') },
  recordHold: async () => { throw new Error('hold written while the switch is unknown') },
  ...over,
}) as never

test('[rkqqb R2-LOW-2/LOW-4] create path, switch unknown: a dedicated awaiting-switch wait (no retry spent, 30 min), no Xero read, and it is a settlement wait with its own delay and evidence action', async () => {
  const p = await import('@/lib/connectors/xero/sync-processor')
  const r = await p.salesCreditNoteDuplicateRefusal('row-1', 'SalesOrderRefund', 'ref-1', {} as never, noReads({ readSwitch: async () => null, awaitingSwitchEvidence: async () => [] }))
  assert.equal(r?.success, false)
  assert.equal(r?.notPosted?.reason, 'awaiting-switch')
  assert.equal(r?.notPosted?.retryDelayMs, p.AWAITING_SWITCH_RETRY_DELAY_MS)
  assert.equal(r?.notPosted?.recordEvidence, true, 'the first wait leaves evidence')
  assert.equal(p.isSettlementWait('awaiting-switch'), true)
  assert.equal(p.handsBackUnsentWithoutAttempt('awaiting-switch'), true)
  assert.equal(p.unsentHandBackDelayMs('awaiting-switch'), p.AWAITING_SWITCH_RETRY_DELAY_MS)
  assert.equal(p.AWAITING_SWITCH_EVIDENCE_ACTION, 'xero_sync_awaiting_switch_before_post')
  // Off: nothing, no read either.
  assert.equal(await p.salesCreditNoteDuplicateRefusal('row-1', 'SalesOrderRefund', 'ref-1', {} as never, noReads({ readSwitch: async () => false })), null)
})

test('[rkqqb R2-LOW-1] unknown switch: evidence once a day, and after 3 days of continuous waiting the row FAILS for a person (no wait), still with no Xero read', async () => {
  const p = await import('@/lib/connectors/xero/sync-processor')
  const at = (hoursAgo: number) => new Date(REFUSAL_NOW - hoursAgo * 3_600_000)
  const run = (evidence: Date[]) => p.salesCreditNoteDuplicateRefusal('row-1', 'SalesOrderRefund', 'ref-1', {} as never, noReads({ readSwitch: async () => null, awaitingSwitchEvidence: async () => evidence }))
  const sameDay = await run([at(2)])
  assert.equal(sameDay?.notPosted?.reason, 'awaiting-switch')
  assert.equal(sameDay?.notPosted?.recordEvidence, false, 'evidence already written today')
  const nextDay = await run([at(25)])
  assert.equal(nextDay?.notPosted?.recordEvidence, true, 'a day on: one more evidence row')
  const young = await run([at(50), at(26), at(2)])
  assert.equal(young?.notPosted?.reason, 'awaiting-switch', 'under 3 days: still waiting')
  const old = await run([at(24 * 3 + 1), at(49), at(25)])
  assert.equal(old?.success, false)
  assert.equal(old?.notPosted, undefined, 'failed, not another wait')
  assert.match(old?.error ?? '', /3 days/)
  assert.match(old?.error ?? '', /retry this row/i)
  assert.deepEqual(p.unknownSwitchWaitVerdict([], REFUSAL_NOW), { fail: false, recordEvidence: true })
  assert.equal(p.unknownSwitchWaitVerdict([new Date(REFUSAL_NOW - 4 * DAY)], REFUSAL_NOW).fail, false, 'one old row alone is not continuous waiting')
})

test('[rkqqb R2-LOW-1] a missing switch definition is a programming error: the read throws instead of reporting unknown', async () => {
  const sw = await import('@/lib/domain/settings/system-switches')
  const o = await import('@/lib/connectors/xero/order-credit-notes')
  assert.ok(sw.findSwitch(o.CREDIT_NOTE_DUPLICATE_CHECK_SETTING_KEY), 'the definition exists')
  const src = (await import('node:fs')).readFileSync('lib/connectors/xero/order-credit-notes.ts', 'utf8')
  const fn = src.slice(src.indexOf('export async function isCreditNoteDuplicateCheckEnabled('))
  assert.match(fn.slice(0, 700), /if \(!def\) throw new Error\(/)
})

test('[rkqqb R2-LOW-4] the create path records the duplicate hold (found, or cleared) with the refund and row ids, and refuses naming the credit note', async () => {
  const p = await import('@/lib/connectors/xero/sync-processor')
  const held: Array<[string, string, unknown]> = []
  const xeroCn = { creditNoteId: 'cn-x', creditNoteNumber: 'CN-9', reference: 'SC-158700', status: 'AUTHORISED', total: 40, date: '2026-11-12', byOrder: [], byRefund: ['158700'] }
  const keys = { keys: {}, imsCreditNotes: new Map(), externalRefundIdOf: new Map([['ref-1', '158700']]), refunds: [refundKey({ id: 'ref-1', creditNoteId: null })] }
  const deps = (creditNotes: unknown[]) => ({
    now: () => REFUSAL_NOW, readSwitch: async () => true,
    readRefund: async () => ({ orderId: 'o-1', statedGrossForeign: null, order: { currency: 'GBP' } }),
    readKeys: async () => keys, readFromXero: async () => ({ ok: true, creditNotes }), readRow: async () => REFUSAL_ROW,
    recordHold: async (refundId: string, rowId: string, found: unknown) => { held.push([refundId, rowId, found]) },
  }) as never
  const dup = await p.salesCreditNoteDuplicateRefusal('row-1', 'SalesOrderRefund', 'ref-1', { orderTotal: 40 } as never, deps([xeroCn]))
  assert.equal(dup?.success, false)
  assert.match(dup?.error ?? '', /Xero already holds/)
  assert.equal(held.length, 1)
  assert.equal(held[0]![0], 'ref-1')
  assert.equal(held[0]![1], 'row-1')
  assert.deepEqual((held[0]![2] as Array<{ creditNoteId: string }>).map((c) => c.creditNoteId), ['cn-x'])
  const none = await p.salesCreditNoteDuplicateRefusal('row-1', 'SalesOrderRefund', 'ref-1', { orderTotal: 40 } as never, deps([]))
  assert.equal(none, null)
  assert.equal(held.length, 2)
  assert.deepEqual(held[1]![2], [], 'nothing found: the hold is cleared')
})

test('[ta0oi L3] recordDuplicateHold writes under the refund row lock, and leaves out a credit note acknowledged meanwhile', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync('lib/connectors/xero/sync-processor.ts', 'utf8')
  const fn = src.slice(src.indexOf('async function recordDuplicateHold('), src.indexOf('const DUPLICATE_HOLD_REMEDY'))
  assert.match(fn, /\$transaction\(\(tx\) => writeDuplicateHoldLocked\(tx, refundId, hold\)\)/)
})
