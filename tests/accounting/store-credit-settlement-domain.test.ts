import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildSettlementPlan,
  buildStoreCreditLines,
  decideCreditOrigin,
  isMarkedStoreCreditLine,
  planCreditNoteAllocation,
  positiveWholeNumber,
  readSettlementPlan,
  splitSettlementPlan,
  STORE_CREDIT_ISSUED_ACCOUNT_KEY,
  STORE_CREDIT_LINE_MARKER,
  STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY,
  STORE_CREDIT_SETTLEMENT_SWITCH_KEY,
  STORE_CREDIT_SOLD_ACCOUNT_KEY,
  storeCreditNoteNumber,
  storeCreditUnknownOriginRefusal,
  type CreditNoteFacts,
} from '@/lib/domain/accounting/store-credit-settlement'
import {
  STORE_CREDIT_ISSUED_ACCOUNT_KEY as REGISTRY_ISSUED_KEY,
  STORE_CREDIT_SETTLEMENT_SWITCH_KEY as REGISTRY_SWITCH_KEY,
  STORE_CREDIT_SOLD_ACCOUNT_KEY as REGISTRY_SOLD_KEY,
  SYSTEM_SWITCHES,
  crossKeyRefusal,
  effectiveValue,
  findSwitch,
} from '@/lib/domain/settings/system-switches'
import { SALES_NO_TAX_LINE_KINDS } from '@/lib/domain/accounting/sales-document-tax-types'
import { XERO_SETTING_KEYS } from '@/lib/connectors/xero/settings'
import { XERO_ACCOUNT_ROLE_KEYS } from '@/lib/connectors/xero/account-mapping-rebind'
import { xeroMissingAccountMappings } from '@/lib/connectors/xero/readiness-accounts'
import { ACCOUNT_FIELDS, isFieldAvailableForConnector } from '@/app/(dashboard)/sync/accounting-settings-fields'
import { toDecimal } from '@/lib/domain/math/decimal'

const meta = (entries: Record<string, unknown>) => Object.entries(entries).map(([key, value]) => ({ key, value }))

/* --------------------------------------------------------------------------------------------- origin */

test('origin (a): credit from a refund, from the order item stamp, or from the coupon post', () => {
  assert.deepEqual(decideCreditOrigin({ itemMeta: meta({ _o3d_credit_refund: '181546' }), couponPost: null }), { origin: 'refund', refundId: 181546 })
  assert.deepEqual(decideCreditOrigin({ itemMeta: [], couponPost: { meta: meta({ _o3d_origin_refund_id: '177656', _o3d_origin_order_id: '165952' }) } }), { origin: 'refund', refundId: 177656 })
  // The refund linkage wins over the issued marker the refund plugin also writes (it is the most specific evidence).
  assert.equal(decideCreditOrigin({ itemMeta: meta({ _o3d_credit_origin: 'issued', _o3d_credit_refund: 5 }), couponPost: 'gone' }).origin, 'refund')
})

test('origin (c): issued credit with no refund behind it', () => {
  assert.deepEqual(decideCreditOrigin({ itemMeta: meta({ _o3d_credit_origin: 'issued' }), couponPost: 'gone' }), { origin: 'issued' })
  for (const marker of ['auto_generate_coupon', 'sc_coupon_validity', 'sc_is_visible_storewide', '_o3d_origin_none']) {
    assert.deepEqual(decideCreditOrigin({ itemMeta: [], couponPost: { meta: meta({ [marker]: 'yes' }) } }), { origin: 'issued' }, marker)
  }
})

test('origin (d): a sold gift card, under every historical linkage key, and only for a real order id', () => {
  for (const key of ['generated_from_order_id', 'sc_generated_from_order', '_sc_order_id', 'wc_sc_generated_from_order']) {
    assert.deepEqual(decideCreditOrigin({ itemMeta: [], couponPost: { meta: meta({ [key]: '160561' }) } }), { origin: 'sold' }, key)
  }
  assert.deepEqual(decideCreditOrigin({ itemMeta: meta({ _o3d_credit_origin: 'sold' }), couponPost: 'gone' }), { origin: 'sold' })
  // '0', '', junk and fractions are not evidence of a sale; with no other evidence the origin is unknown, never "issued".
  for (const bad of ['0', '', 'abc', '12.5', -3, false]) {
    assert.equal(decideCreditOrigin({ itemMeta: [], couponPost: { meta: meta({ generated_from_order_id: bad }) } }).origin, 'unknown', String(bad))
  }
})

test('origin (e): unknown when the coupon is gone or unreadable with no stamp, carries no marker, or the evidence disagrees', () => {
  assert.equal(decideCreditOrigin({ itemMeta: [], couponPost: 'gone' }).origin, 'unknown')
  assert.equal(decideCreditOrigin({ itemMeta: [], couponPost: null }).origin, 'unknown')
  assert.equal(decideCreditOrigin({ itemMeta: [], couponPost: { meta: [] } }).origin, 'unknown')
  // The refund plugin's order id on its own (the refund link is missing) is NOT evidence of issued credit: it is a refund credit whose link is gone.
  assert.equal(decideCreditOrigin({ itemMeta: [], couponPost: { meta: meta({ _o3d_origin_order_id: '165952' }) } }).origin, 'unknown')
  for (const marker of ['auto_generate_coupon', 'sc_coupon_validity', 'sc_is_visible_storewide', '_o3d_origin_none']) {
    assert.equal(decideCreditOrigin({ itemMeta: [], couponPost: { meta: meta({ _o3d_origin_order_id: '165952', [marker]: 'yes' }) } }).origin, 'unknown', `the plugin's own provenance key overrules ${marker}`)
  }
  assert.equal(decideCreditOrigin({ itemMeta: [], couponPost: { meta: meta({ _o3d_origin_order_id: '165952', generated_from_order_id: '9' }) } }).origin, 'unknown')
  assert.equal(decideCreditOrigin({ itemMeta: [], couponPost: { meta: meta({ _o3d_origin_refund_id: '12', generated_from_order_id: '99' }) } }).origin, 'unknown', 'refund and sale at once')
  assert.equal(decideCreditOrigin({ itemMeta: meta({ _o3d_credit_refund: '12', _o3d_credit_origin: 'sold' }), couponPost: null }).origin, 'unknown')
  assert.equal(decideCreditOrigin({ itemMeta: meta({ _o3d_credit_refund: 'abc' }), couponPost: null }).origin, 'unknown', 'a refund stamp that is not an id')
  assert.equal(decideCreditOrigin({ itemMeta: [], couponPost: { meta: meta({ _o3d_origin_refund_id: '0' }) } }).origin, 'unknown')
  const why = decideCreditOrigin({ itemMeta: [], couponPost: 'gone' })
  assert.ok(why.origin === 'unknown' && /no longer exists/.test(why.why))
})

test('positiveWholeNumber reads only digits that are a positive id', () => {
  assert.equal(positiveWholeNumber('181546'), 181546)
  assert.equal(positiveWholeNumber(7), 7)
  for (const bad of ['0', '', ' ', '-1', '1.5', '01', 'x', null, undefined, 0, 1.5, {}]) assert.equal(positiveWholeNumber(bad), null, String(bad))
})

/* --------------------------------------------------------------------------------------------- the plan on the payload */

test('the plan round-trips through the payload; a malformed plan is never trusted', () => {
  const plan = buildSettlementPlan([
    { code: 'a', gross: toDecimal('62.47'), decision: { origin: 'refund', refundId: 181546 } },
    { code: 'b', gross: toDecimal('5'), decision: { origin: 'unknown', why: 'gone' } },
  ])
  const payload = { [STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY]: JSON.parse(JSON.stringify(plan)) }
  assert.deepEqual(readSettlementPlan(payload), plan)
  assert.equal(readSettlementPlan({}), null)
  for (const bad of [null, 'x', {}, { version: 2, credits: [{}] }, { version: 1, credits: [] }, { version: 1, credits: [{ code: 'a', gross: '0', origin: 'issued' }] },
    { version: 1, credits: [{ code: 'a', gross: '5', origin: 'refund' }] }, { version: 1, credits: [{ code: 'a', gross: '5', origin: 'wallet' }] }, { version: 1, credits: [{ code: 'a', gross: 'x', origin: 'issued' }] }]) {
    assert.equal(readSettlementPlan({ [STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY]: bad }), null, JSON.stringify(bad))
  }
})

test('an unknown origin is split out so the poster refuses; the rest splits by origin and sums', () => {
  const plan = buildSettlementPlan([
    { code: 'i1', gross: toDecimal('10'), decision: { origin: 'issued' } },
    { code: 'i2', gross: toDecimal('2.50'), decision: { origin: 'issued' } },
    { code: 's1', gross: toDecimal('7'), decision: { origin: 'sold' } },
    { code: 'r1', gross: toDecimal('33.04'), decision: { origin: 'refund', refundId: 177656 } },
  ])
  const split = splitSettlementPlan(plan)
  assert.ok(!('unknown' in split))
  if (!('unknown' in split)) {
    assert.equal(split.issued.toString(), '12.5')
    assert.equal(split.sold.toString(), '7')
    assert.deepEqual(split.refunds.map((r) => [r.code, r.refundId, r.gross.toString()]), [['r1', 177656, '33.04']])
  }
  const withUnknown = buildSettlementPlan([{ code: 'x', gross: toDecimal('1'), decision: { origin: 'unknown', why: 'the coupon no longer exists' } }, { code: 'i1', gross: toDecimal('10'), decision: { origin: 'issued' } }])
  const refused = splitSettlementPlan(withUnknown)
  assert.ok('unknown' in refused && refused.unknown.length === 1)
  assert.match(storeCreditUnknownOriginRefusal(withUnknown), /NOTHING WAS SENT\..*x \(the coupon no longer exists\)/)
})

/* --------------------------------------------------------------------------------------------- allocation of the refund's credit note */

const CN: CreditNoteFacts = {
  creditNoteId: 'cn-1', number: 'SC-181546', type: 'ACCRECCREDIT', status: 'AUTHORISED', currency: 'GBP', contactId: 'C-1',
  total: toDecimal('62.47'), remaining: toDecimal('62.47'), allocated: toDecimal('0'),
}
const planFor = (overrides: Partial<CreditNoteFacts> | null, extra: { gross?: string; currency?: string; contact?: string | null } = {}) =>
  planCreditNoteAllocation({
    gross: toDecimal(extra.gross ?? '62.47'), currency: extra.currency ?? 'GBP', invoiceContactId: extra.contact === undefined ? 'c-1' : extra.contact,
    creditNote: overrides === null ? null : { ...CN, ...overrides },
  })

test('allocation: the note holds exactly the gross credit, so that amount is allocated and nothing else is on the invoice (the live 181547 pattern)', () => {
  const plan = planFor({})
  assert.equal(plan.kind, 'allocate')
  if (plan.kind === 'allocate') {
    assert.equal(plan.amount.toString(), '62.47')
    assert.equal(plan.creditNoteNumber, 'SC-181546')
  }
  assert.equal(storeCreditNoteNumber(181546), 'SC-181546')
})

test('allocation: a PARTIAL redemption allocates exactly the gross redeemed and never more; the rest of the note stays open', () => {
  // A 50 note, 47 redeemed (3 stays on the coupon): allocate 47, not 50, with no other line.
  const small = planFor({ total: toDecimal('50'), remaining: toDecimal('50') }, { gross: '47' })
  assert.ok(small.kind === 'allocate' && small.amount.toString() === '47')
  // A 50 note redeemed 20 at a time: every redemption allocates its own gross.
  const first = planFor({ total: toDecimal('50'), remaining: toDecimal('50') }, { gross: '20' })
  const second = planFor({ total: toDecimal('50'), remaining: toDecimal('30'), allocated: toDecimal('20') }, { gross: '20' })
  assert.ok(first.kind === 'allocate' && first.amount.toString() === '20')
  assert.ok(second.kind === 'allocate' && second.amount.toString() === '20')
  // Larger than any rounding difference the other way is never an "exchange gain".
  const much = planFor({ total: toDecimal('80'), remaining: toDecimal('80') })
  assert.ok(much.kind === 'allocate' && much.amount.toString() === '62.47')
})

test('allocation: every condition that is not met is a fallback with its own reason', () => {
  const fb = (p: ReturnType<typeof planFor>) => (p.kind === 'fallback' ? p.reason : 'ALLOCATED')
  assert.match(fb(planFor(null)), /holds no such credit note/)
  assert.match(fb(planFor({ type: 'ACCPAYCREDIT' })), /does not hold SC-181546 as a customer credit note/)
  assert.match(fb(planFor({ status: 'DRAFT' })), /DRAFT in Xero, not approved/)
  assert.match(fb(planFor({ status: 'PAID' })), /PAID/)
  assert.match(fb(planFor({ currency: 'EUR' })), /in EUR and the invoice is in GBP/)
  assert.match(fb(planFor({ contactId: 'C-2' })), /different Xero contact/)
  assert.match(fb(planFor({}, { contact: null })), /different Xero contact|could not be established/)
  assert.match(fb(planFor({ remaining: toDecimal('0') })), /shows no credit left on SC-181546/)
  // Used up elsewhere: the note holds less than redeemed, by more than a rounding penny.
  assert.match(fb(planFor({ remaining: toDecimal('20'), allocated: toDecimal('42.47') })), /cannot cover it/)
  assert.match(fb(planFor({ total: toDecimal('62.00'), remaining: toDecimal('62.00') })), /cannot cover it/, 'a 0.47 shortfall is not rounding')
})

test('allocation: a same-currency shortfall of at most 0.01 allocates what the note holds and carries the penny on the rounding account; with none mapped it falls back; 0.02 always falls back', () => {
  const planWith = (remaining: string, roundingAccount: string | null) => planCreditNoteAllocation({ gross: toDecimal('62.47'), currency: 'GBP', invoiceContactId: 'c-1', creditNote: { ...CN, total: toDecimal(remaining), remaining: toDecimal(remaining) }, roundingAccount })
  const penny = planWith('62.46', '860')
  assert.ok(penny.kind === 'allocate' && penny.amount.toString() === '62.46' && penny.roundingShortfall?.toString() === '0.01')
  const exact = planWith('62.47', '860')
  assert.ok(exact.kind === 'allocate' && exact.roundingShortfall === null)
  const noAccount = planWith('62.46', null)
  assert.ok(noAccount.kind === 'fallback' && /no rounding account is mapped/.test(noAccount.reason))
  assert.equal(planWith('62.46', '  ').kind, 'fallback')
  assert.equal(planWith('62.45', '860').kind, 'fallback')
})

/* --------------------------------------------------------------------------------------------- the lines */

test('lines: one marked No-VAT negative line per liability account, credits of one kind summed; 813 and 816 stay apart', () => {
  const both = buildStoreCreditLines({ issued: toDecimal('12.50'), sold: toDecimal('7'), currency: 'GBP', issuedAccount: '813', soldAccount: '816' })
  assert.ok(both.ok)
  if (both.ok) {
    assert.deepEqual(both.lines.map((l) => [l.accountCode, l.unitAmount, l.quantity, l.taxType, l.noTaxKind]), [['813', -12.5, 1, 'NONE', 'store-credit-no-tax'], ['816', -7, 1, 'NONE', 'store-credit-no-tax']])
    assert.ok(both.lines.every(isMarkedStoreCreditLine))
    assert.ok(both.lines[0].description.includes(STORE_CREDIT_LINE_MARKER))
  }
  const issuedOnly = buildStoreCreditLines({ issued: toDecimal('33.04'), sold: toDecimal('0'), currency: 'EUR', issuedAccount: '813', soldAccount: '816' })
  assert.ok(issuedOnly.ok && issuedOnly.lines.length === 1 && issuedOnly.lines[0].unitAmount === -33.04)
  const none = buildStoreCreditLines({ issued: toDecimal('0'), sold: toDecimal('0'), currency: 'GBP', issuedAccount: null, soldAccount: null })
  assert.deepEqual(none, { ok: true, lines: [] }, 'nothing owed, nothing needed: unmapped accounts are no obstacle')
})

test('lines: refuses, never guesses, when a needed account is unmapped or the two liabilities share an account', () => {
  const unmappedIssued = buildStoreCreditLines({ issued: toDecimal('1'), sold: toDecimal('0'), currency: 'GBP', issuedAccount: ' ', soldAccount: '816' })
  assert.ok(!unmappedIssued.ok && /issued-credit liability account is not mapped/.test(unmappedIssued.error))
  const unmappedSold = buildStoreCreditLines({ issued: toDecimal('0'), sold: toDecimal('1'), currency: 'GBP', issuedAccount: '813', soldAccount: null })
  assert.ok(!unmappedSold.ok && /gift-card liability account is not mapped/.test(unmappedSold.error))
  const same = buildStoreCreditLines({ issued: toDecimal('1'), sold: toDecimal('1'), currency: 'GBP', issuedAccount: '813', soldAccount: '813' })
  assert.ok(!same.ok && /must be different accounts/.test(same.error))
})

test('lines: a rounding shortfall is one marked negative No-VAT line on the rounding account; unmapped refuses', () => {
  const ok = buildStoreCreditLines({ issued: toDecimal('0'), sold: toDecimal('0'), currency: 'GBP', issuedAccount: '813', soldAccount: '816', rounding: toDecimal('0.01'), roundingAccount: '860' })
  assert.ok(ok.ok && ok.lines.length === 1 && ok.lines[0].unitAmount === -0.01 && ok.lines[0].accountCode === '860' && ok.lines[0].taxType === 'NONE' && isMarkedStoreCreditLine(ok.lines[0]))
  const bad = buildStoreCreditLines({ issued: toDecimal('0'), sold: toDecimal('0'), currency: 'GBP', issuedAccount: '813', soldAccount: '816', rounding: toDecimal('0.01'), roundingAccount: '' })
  assert.ok(!bad.ok && /rounding account is not mapped/.test(bad.error))
})

test('an unmarked line is not ours: only the reserved marker identifies a settlement line', () => {
  assert.equal(isMarkedStoreCreditLine({ description: 'Store credit' }), false)
  assert.equal(isMarkedStoreCreditLine({ description: 'Anything [o3d-store-credit]' }), true)
  assert.equal(isMarkedStoreCreditLine({}), false)
})

/* --------------------------------------------------------------------------------------------- the switch and its settings */

test('the switch, the two account roles and the no-tax line kind are registered, and the registry literals equal the domain keys', () => {
  assert.equal(REGISTRY_SWITCH_KEY, STORE_CREDIT_SETTLEMENT_SWITCH_KEY)
  assert.equal(REGISTRY_ISSUED_KEY, STORE_CREDIT_ISSUED_ACCOUNT_KEY)
  assert.equal(REGISTRY_SOLD_KEY, STORE_CREDIT_SOLD_ACCOUNT_KEY)
  assert.equal(STORE_CREDIT_SETTLEMENT_SWITCH_KEY, 'xero_store_credit_settlement_enabled')
  assert.ok(SYSTEM_SWITCHES.some((s) => s.key === STORE_CREDIT_SETTLEMENT_SWITCH_KEY))
  assert.ok((SALES_NO_TAX_LINE_KINDS as readonly string[]).includes('store-credit-no-tax'))
  for (const key of [STORE_CREDIT_ISSUED_ACCOUNT_KEY, STORE_CREDIT_SOLD_ACCOUNT_KEY]) {
    assert.ok(XERO_SETTING_KEYS.includes(key), key)
    assert.ok(XERO_ACCOUNT_ROLE_KEYS.includes(key), `${key} is cleared and re-confirmed with the other account roles when the organisation changes`)
    const field = ACCOUNT_FIELDS.find((f) => `xero_${f.suffix}` === key)
    assert.ok(field, `${key} is on the accounting form`)
    assert.equal(isFieldAvailableForConnector(field, 'xero'), true)
    assert.equal(isFieldAvailableForConnector(field, 'quickbooks' as never), false)
  }
})

test('the switch SHIPS OFF, and turning it on is refused while either liability account is unmapped, whatever Xero sync says', async () => {
  const def = findSwitch(STORE_CREDIT_SETTLEMENT_SWITCH_KEY)!
  assert.equal(def.defaultValue, 'false')
  assert.equal(effectiveValue(def, undefined), 'false')
  assert.equal(effectiveValue(def, 'TRUE'), 'false')
  assert.equal(def.adminOnly, true)
  const rows = new Map<string, string>()
  const client = { setting: { findUnique: async ({ where }: { where: { key: string } }) => (rows.has(where.key) ? { value: rows.get(where.key)! } : null) } }
  const refused = await crossKeyRefusal(client, def, 'true')
  assert.match(refused ?? '', /cannot be turned on while .*xero_store_credit_issued_account.*and .*xero_store_credit_sold_account.* are not mapped/)
  rows.set(STORE_CREDIT_ISSUED_ACCOUNT_KEY, '813')
  assert.match((await crossKeyRefusal(client, def, 'true')) ?? '', /xero_store_credit_sold_account/)
  rows.set(STORE_CREDIT_SOLD_ACCOUNT_KEY, '   ')
  assert.match((await crossKeyRefusal(client, def, 'true')) ?? '', /xero_store_credit_sold_account/, 'blank is unmapped')
  rows.set(STORE_CREDIT_SOLD_ACCOUNT_KEY, '816')
  assert.equal(await crossKeyRefusal(client, def, 'true'), null)
  assert.equal(await crossKeyRefusal(client, def, 'false'), null, 'turning it off is never refused')
})

test('readiness: while the switch is on, an unmapped liability account blocks ready; off, it is not even reported', () => {
  const base = Object.fromEntries(XERO_SETTING_KEYS.map((k) => [k, 'x'])) as never
  const settings = { ...(base as Record<string, string>), xero_store_credit_issued_account: '', xero_store_credit_sold_account: '' } as never
  assert.deepEqual(xeroMissingAccountMappings(settings, {}).missingAccounts, [])
  assert.deepEqual(xeroMissingAccountMappings(settings, { storeCreditSettlementEnabled: false }).missingAccounts, [])
  assert.deepEqual(xeroMissingAccountMappings(settings, { storeCreditSettlementEnabled: true }).missingAccounts.map((a) => a.key), ['xero_store_credit_issued_account', 'xero_store_credit_sold_account'])
})

test('turning the switch on is refused while sales invoices post as drafts (Xero does not apply a credit note to a draft); readiness says so too', async () => {
  const def = findSwitch(STORE_CREDIT_SETTLEMENT_SWITCH_KEY)!
  const rows = new Map<string, string>([[STORE_CREDIT_ISSUED_ACCOUNT_KEY, '813'], [STORE_CREDIT_SOLD_ACCOUNT_KEY, '816'], ['xero_sync_sales_invoice', 'draft']])
  const client = { setting: { findUnique: async ({ where }: { where: { key: string } }) => (rows.has(where.key) ? { value: rows.get(where.key)! } : null) } }
  assert.match((await crossKeyRefusal(client, def, 'true')) ?? '', /cannot be turned on while xero_sync_sales_invoice is draft/)
  rows.set('xero_sync_sales_invoice', 'submitted')
  assert.equal(await crossKeyRefusal(client, def, 'true'), null)
  const settings = Object.fromEntries(XERO_SETTING_KEYS.map((k) => [k, 'x'])) as never
  assert.deepEqual(xeroMissingAccountMappings(settings, { storeCreditSettlementEnabled: true, salesInvoiceDraft: true }).missingAccounts.map((a) => a.key), ['xero_sync_sales_invoice'])
  assert.deepEqual(xeroMissingAccountMappings(settings, { storeCreditSettlementEnabled: false, salesInvoiceDraft: true }).missingAccounts, [], 'switch off: draft posting is not this feature\u2019s business')
})
