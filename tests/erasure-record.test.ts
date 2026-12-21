import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  defaultSystemVerdicts,
  identityFreeOrderToken,
  ERASURE_FAILURE_DESCRIPTION,
  ERASURE_RECORD_ACTION,
  ERASURE_RECORD_DESCRIPTION,
  ERASURE_RETAINED_ACTIONS,
  STOREFRONT_ERASURE_REQUEST_ACTION,
  buildErasureRecordMetadata,
} from '../lib/domain/erasure/erasure-record.ts'
import { sanitizeActivityLogMetadata } from '../lib/activity-log.ts'

const NAME = 'Zebediah Quillfeather'

test('the record names the request, date and scope, with the verdicts the trigger alone decides', () => {
  const meta = buildErasureRecordMetadata({
    requestId: 'req-1', erasedAt: new Date('2026-11-06T10:00:00Z'), trigger: 'ON_REQUEST', customerId: 'cust1', orderIds: ['o1', 'o2'],
    counts: { customers: 1, salesOrders: 2, shipments: 1, shoppingCustomerLinks: 1, shoppingOrderLinks: 2, wmsStatusSnapshots: 0, outboxRowsErased: 0, outboxRowsClaimedFenced: 0, activityRowsScrubbed: 0, accountingPayloadsScrubbed: 0, heldInvoicePayloadsScrubbed: 0, paymentNotesErased: 0, bounceRecordsDeleted: 0, linkedFreeTextScrubbed: 0, rawWebhookEventsProjected: 0, rawSyncLogsProjected: 0, rawReturnRecordsCleared: 0, storefrontIdMissing: 0, accountingEventCopiesScrubbed: 0, accountingErrorsScrubbed: 0, notifications: 0, orderAttachmentsDeleted: 0 },
  })
  assert.equal(meta.requestId, 'req-1')
  assert.equal(meta.trigger, 'ON_REQUEST')
  assert.deepEqual(meta.systems, { storefront: 'not-attempted', accounting: 'not-applicable', warehouse: 'not-applicable', carrierPortal: 'not-attempted' })
  assert.deepEqual(meta.warehouse, { linkedOrders: 0, despatched: 0, open: 0, cancelled: 0, notPushed: 0, ambiguous: 0, merged: 0, openOrders: [], ambiguousOrders: [] })
  // A mirrored or created-after-erasure order was erased at the storefront first.
  for (const trigger of ['MIRRORED_FROM_STOREFRONT', 'IMPORT_AFTER_ERASURE'] as const) assert.equal(defaultSystemVerdicts(trigger).storefront, 'erased-at-source')
  // The activity-log sanitiser must leave every value intact: a key that matched its sensitive pattern would be blanked.
  assert.deepEqual(sanitizeActivityLogMetadata(meta), JSON.parse(JSON.stringify(meta)))
})

test('the descriptions are fixed strings that carry no subject', () => {
  for (const text of [ERASURE_RECORD_DESCRIPTION, ERASURE_FAILURE_DESCRIPTION]) assert.ok(!text.includes('${') && !text.includes(NAME))
})

test('the retention exemption is one shared constant, spread by the cleanup and used by the writer', () => {
  assert.deepEqual([...ERASURE_RETAINED_ACTIONS], [ERASURE_RECORD_ACTION, STOREFRONT_ERASURE_REQUEST_ACTION])
  const cleanup = readFileSync(new URL('../lib/activity-log-cleanup.ts', import.meta.url), 'utf8')
  assert.match(cleanup, /\.\.\.ERASURE_RETAINED_ACTIONS/)
  assert.ok(!cleanup.includes(ERASURE_RECORD_ACTION), 'the cleanup must not retype the action name')
  const core = readFileSync(new URL('../lib/domain/erasure/erase-personal-data.ts', import.meta.url), 'utf8')
  assert.match(core, /action: ERASURE_RECORD_ACTION/)
  assert.ok(!core.includes(`'${ERASURE_RECORD_ACTION}'`), 'the writer must use the constant')
})

test('the superseded action name is not exempted, so name-bearing legacy rows still age out', () => {
  assert.ok(!ERASURE_RETAINED_ACTIONS.includes('gdpr_anonymised'))
})

test('the failure path never logs or returns the exception text', () => {
  const core = readFileSync(new URL('../lib/domain/erasure/erase-personal-data.ts', import.meta.url), 'utf8')
  assert.ok(!/String\(e\)/.test(core) && !/e\.message/.test(core))
})

test('only a plain token may be written to the record as an order number', () => {
  for (const ok of ['MS-123', 'SO-2026/45', 'A_B.C#1', 'MS-5+MS-6', 'x'.repeat(40)]) assert.equal(identityFreeOrderToken(ok), ok)
  for (const bad of ['Zebediah Quillfeather', 'z@example.test', 'a b', '', 'x'.repeat(41), 'Zeb\n1', null, undefined, 5]) assert.equal(identityFreeOrderToken(bad), null)
})

// ---- Xero verdict: retained under legal obligation (UK GDPR Art 17(3)(b)), replacing "refused pending legal advice" ----
import {
  ERASURE_SYSTEM_VERDICTS,
  ACCOUNTING_RETENTION_YEARS,
  computeAccountingRetainUntil,
} from '../lib/domain/erasure/erasure-record.ts'
import { decideSystemVerdicts } from '../lib/domain/erasure/warehouse-obligations.ts'
import { readErasureRecord } from '../lib/domain/erasure/erasure-record-view.ts'

test('a ledger that holds the subject gets the FINAL verdict retained-legal-obligation; the pending verdict is never written again', () => {
  const warehouse = { linkedOrders: 0, despatched: 0, open: 0, cancelled: 0, notPushed: 0, ambiguous: 0, merged: 0, openOrders: [], ambiguousOrders: [] }
  assert.equal(decideSystemVerdicts({ trigger: 'ON_REQUEST', warehouse, accountingTraces: true }).accounting, 'retained-legal-obligation')
  assert.equal(decideSystemVerdicts({ trigger: 'ON_REQUEST', warehouse, accountingTraces: false }).accounting, 'not-applicable')
  assert.ok((ERASURE_SYSTEM_VERDICTS as readonly string[]).includes('retained-legal-obligation'))
  assert.ok(!(ERASURE_SYSTEM_VERDICTS as readonly string[]).includes('refused-pending-legal'))
})

test('retain-until is the end of the financial year holding the latest posted document, plus six years', () => {
  assert.equal(ACCOUNTING_RETENTION_YEARS, 6)
  // UK year end 31 March: a document of 2026-11-20 sits in the year ending 2027-03-31.
  assert.deepEqual(computeAccountingRetainUntil({ documentDate: new Date('2026-11-20T10:00:00Z'), financialYearEnd: '03-31' }), { retainUntil: '2033-03-31', basis: 'financial-year-end' })
  // On the year-end day itself the document is still inside that year.
  assert.equal(computeAccountingRetainUntil({ documentDate: new Date('2026-03-31T23:00:00Z'), financialYearEnd: '03-31' }).retainUntil, '2032-03-31')
  // The day after starts the next year.
  assert.equal(computeAccountingRetainUntil({ documentDate: new Date('2026-04-01T00:00:00Z'), financialYearEnd: '03-31' }).retainUntil, '2033-03-31')
  // 29 Feb year end ends on 28 Feb in a non-leap year.
  assert.equal(computeAccountingRetainUntil({ documentDate: new Date('2026-06-01T00:00:00Z'), financialYearEnd: '02-29' }).retainUntil, '2033-02-28')
})

test('with no usable financial-year end the document date plus six years is used, and the basis says so', () => {
  for (const fy of [null, undefined, '', 'garbage', '13-40']) {
    assert.deepEqual(computeAccountingRetainUntil({ documentDate: new Date('2026-11-20T10:00:00Z'), financialYearEnd: fy }), { retainUntil: '2032-11-20', basis: 'document-date' })
  }
  assert.equal(computeAccountingRetainUntil({ documentDate: new Date('2024-02-29T00:00:00Z'), financialYearEnd: null }).retainUntil, '2030-02-28')
})

test('the retention block is identity-free and survives the activity-log sanitiser', () => {
  const meta = buildErasureRecordMetadata({
    requestId: 'req-2', erasedAt: new Date('2026-12-12T10:00:00Z'), trigger: 'ON_REQUEST', customerId: 'c1', orderIds: ['o1'],
    counts: {} as never, systems: { storefront: 'not-attempted', accounting: 'retained-legal-obligation', warehouse: 'not-applicable', carrierPortal: 'not-attempted' },
    retention: { accounting: { retainUntil: '2033-03-31', basis: 'financial-year-end' } },
  })
  assert.deepEqual(meta.retention, { accounting: { retainUntil: '2033-03-31', basis: 'financial-year-end' } })
  assert.deepEqual(sanitizeActivityLogMetadata(meta), JSON.parse(JSON.stringify(meta)))
})

test('a record written under the old pending verdict reads as retained-legal-obligation with a conservative retain-until (erasure date + 6 years); the stored row is not rewritten', () => {
  const stored = { requestId: 'r-old', erasedAt: '2026-11-20T09:00:00.000Z', trigger: 'ON_REQUEST', orderIds: ['o1'], systems: { accounting: 'refused-pending-legal', storefront: 'not-attempted' } }
  const before = JSON.stringify(stored)
  const row = readErasureRecord(stored, new Date('2026-11-20T09:00:00Z'), 'log1')!
  assert.equal(row.systems.accounting, 'retained-legal-obligation')
  assert.equal(row.systems.storefront, 'not-attempted')
  assert.deepEqual(row.retention?.accounting, { retainUntil: '2032-11-20', basis: 'erasure-date' })
  assert.equal(JSON.stringify(stored), before)
})

test('a new record reads back its own retention block, and a malformed one is dropped', () => {
  const ok = readErasureRecord({ requestId: 'r', systems: { accounting: 'retained-legal-obligation' }, retention: { accounting: { retainUntil: '2033-03-31', basis: 'financial-year-end' } } }, new Date())!
  assert.deepEqual(ok.retention?.accounting, { retainUntil: '2033-03-31', basis: 'financial-year-end' })
  const bad = readErasureRecord({ requestId: 'r', systems: { accounting: 'retained-legal-obligation' }, retention: { accounting: { retainUntil: 'tomorrow', basis: 'x' } } }, new Date())!
  assert.equal(bad.retention?.accounting, undefined)
})

test('the records page labels every verdict the writer can produce, and the help page explains the retained verdict', () => {
  const page = readFileSync(new URL('../app/(dashboard)/settings/erasure/page.tsx', import.meta.url), 'utf8')
  const labels = readFileSync(new URL('../lib/domain/erasure/verdict-label.ts', import.meta.url), 'utf8')
  for (const v of ERASURE_SYSTEM_VERDICTS) assert.ok(labels.includes(v), `no label for ${v}`)
  assert.ok(!page.includes('pending legal'))
  const help = readFileSync(new URL('../help-docs/erasure.md', import.meta.url), 'utf8')
  assert.ok(!/pending legal/i.test(help))
  assert.match(help, /six years/i)
  assert.match(help, /delete-by|retain until|keep until/i)
})

import { accountingRetentionInTx, hasStorefrontHistory, postedLedgerDocumentsInTx } from '../lib/domain/erasure/accounting-retention.ts'

type MockOrder = { id: string; externalUpdatedAt?: Date | null; outsideImsFulfilmentAt?: Date | null; paymentRemovedAt?: Date | null; accountingInvoiceId?: string | null; status?: string; paidAt?: Date | null; invoicedAt?: Date | null; shippedAt?: Date | null; cancelledAt?: Date | null; createdAt: Date }
type MockRefund = { id: string; orderId: string; accountingCreditNoteId?: string | null; refundedAt: Date }
type MockLink = { orderId: string; connector: string; externalOrderId: string }
// The mocks APPLY the where clauses the code sends (ids, connector, the refund OR), so a wrong filter fails a test rather than passing on a fixed fixture.
const mkLedger = (opts: { orders: MockOrder[]; refunds?: MockRefund[]; fy?: string | null; links?: MockLink[] }) => ({
  salesOrder: { findMany: async (a: { where: { id: { in: string[] } } }) => opts.orders.filter((o) => a.where.id.in.includes(o.id)).map((o) => ({ accountingInvoiceId: null, paidAt: null, invoicedAt: null, shippedAt: null, cancelledAt: null, externalUpdatedAt: null, outsideImsFulfilmentAt: null, paymentRemovedAt: null, ...o })) },
  salesOrderRefund: {
    findMany: async (a: { where: { id: { in: string[] }; OR: Array<{ accountingCreditNoteId?: unknown; orderId?: { in: string[] } }> } }) =>
      (opts.refunds ?? []).filter((r) => a.where.id.in.includes(r.id) && a.where.OR.some((c) => (c.accountingCreditNoteId !== undefined && (r.accountingCreditNoteId ?? null) !== null) || (c.orderId !== undefined && c.orderId.in.includes(r.orderId)))),
  },
  shoppingOrderLink: { findMany: async (a: { where: { connector: string; orderId: { in: string[] } } }) => (opts.links ?? []).filter((l) => l.connector === a.where.connector && a.where.orderId.in.includes(l.orderId)) },
  accountingAccountBalanceSnapshot: { findFirst: async () => (opts.fy ? { financialYearEnd: opts.fy } : null) },
}) as never
const woo = (orderId: string): MockLink => ({ orderId, connector: 'woocommerce', externalOrderId: `wc-${orderId}` })
const D = (iso: string) => new Date(iso)

test('the delete-by date follows the LATEST posted document and the stored year end; a contact-only ledger falls back to the erasure date', async () => {
  const erasedAt = D('2026-12-12T00:00:00Z')
  const a = await accountingRetentionInTx(mkLedger({ orders: [{ id: 'o', accountingInvoiceId: 'inv', invoicedAt: D('2025-01-10T00:00:00Z'), createdAt: D('2020-01-01T00:00:00Z') }], refunds: [{ id: 'r', orderId: 'o', accountingCreditNoteId: 'cn', refundedAt: D('2026-05-02T00:00:00Z') }], fy: '03-31' }), ['o'], ['r'], erasedAt)
  assert.deepEqual(a.accounting, { retainUntil: '2033-03-31', basis: 'financial-year-end' })
  const b = await accountingRetentionInTx(mkLedger({ orders: [{ id: 'o', accountingInvoiceId: 'inv', createdAt: D('2024-07-04T00:00:00Z') }] }), ['o'], [], erasedAt)
  assert.deepEqual(b.accounting, { retainUntil: '2030-07-04', basis: 'document-date' })
  const c = await accountingRetentionInTx(mkLedger({ orders: [], fy: '03-31' }), ['o'], [], erasedAt)
  assert.deepEqual(c.accounting, { retainUntil: '2033-03-31', basis: 'financial-year-end' })
})

test('EVERY linked WooCommerce order counts as posted, whatever its status or payment state, because Xeroom may have invoiced it', async () => {
  const created = D('2024-01-01T00:00:00Z')
  const posted = async (o: Partial<MockOrder>, links: MockLink[] = [woo('o')]) => (await postedLedgerDocumentsInTx(mkLedger({ orders: [{ id: 'o', createdAt: created, ...o }], links }), ['o'], [])).orders.length
  assert.equal(await posted({ paidAt: created }), 1)
  assert.equal(await posted({ status: 'COMPLETED' }), 1)
  assert.equal(await posted({ status: 'ON_HOLD' }), 1)
  assert.equal(await posted({ status: 'PENDING_PAYMENT' }), 1)
  assert.equal(await posted({ status: 'CANCELLED' }), 1, 'cancelled and unpaid')
  assert.equal(await posted({ status: 'CANCELLED', paidAt: created, cancelledAt: created }), 1, 'paid then cancelled')
  // not linked to the storefront, no IMS id: not posted. A link under another connector does not count. An IMS invoice id alone counts.
  assert.equal(await posted({}, []), 0)
  assert.equal(await posted({}, [{ orderId: 'o', connector: 'shopify', externalOrderId: '1' }]), 0)
  assert.equal(await posted({ accountingInvoiceId: 'x' }, []), 1)
  // an order that is not one of the subject's is never read
  assert.equal((await postedLedgerDocumentsInTx(mkLedger({ orders: [{ id: 'other', createdAt: created }], links: [woo('other')] }), ['o'], [])).orders.length, 0)
})

test('a refund counts when it has a credit note id or its order is a linked storefront order; a refund of an unlinked, unposted order or outside the subject does not', async () => {
  const created = D('2022-01-01T00:00:00Z')
  const ledger = mkLedger({
    orders: [{ id: 'w', createdAt: created, status: 'CANCELLED', paidAt: created }, { id: 'm', createdAt: created }],
    links: [woo('w')],
    refunds: [{ id: 'r1', orderId: 'w', refundedAt: D('2025-06-01T00:00:00Z') }, { id: 'r2', orderId: 'm', refundedAt: D('2026-01-01T00:00:00Z') }, { id: 'r3', orderId: 'm', accountingCreditNoteId: 'cn', refundedAt: D('2024-01-01T00:00:00Z') }, { id: 'rX', orderId: 'w', refundedAt: D('2026-02-01T00:00:00Z') }],
  })
  const docs = await postedLedgerDocumentsInTx(ledger, ['w', 'm'], ['r1', 'r2', 'r3'])
  assert.deepEqual(docs.refunds.map((r) => r.date.toISOString()).sort(), ['2024-01-01T00:00:00.000Z', '2025-06-01T00:00:00.000Z'])
})

test('the retention date uses the LATEST of the order\'s dates, and the day in Europe/London', async () => {
  const erasedAt = D('2026-12-12T00:00:00Z')
  // Paid 30 March, cancelled 2 April: the cancellation (FY 2027) decides, not the payment.
  const late = await accountingRetentionInTx(mkLedger({ orders: [{ id: 'o', createdAt: D('2026-03-29T10:00:00Z'), paidAt: D('2026-03-30T10:00:00Z'), cancelledAt: D('2026-04-02T10:00:00Z') }], links: [woo('o')], fy: '03-31' }), ['o'], [], erasedAt)
  assert.deepEqual(late.accounting, { retainUntil: '2033-03-31', basis: 'financial-year-end' })
  // Shipped later than paid.
  const shipped = await accountingRetentionInTx(mkLedger({ orders: [{ id: 'o', createdAt: D('2026-03-29T10:00:00Z'), paidAt: D('2026-03-30T10:00:00Z'), shippedAt: D('2026-04-03T10:00:00Z') }], links: [woo('o')], fy: '03-31' }), ['o'], [], erasedAt)
  assert.equal(shipped.accounting?.retainUntil, '2033-03-31')
  // 31 March 23:30 UTC is 1 April 00:30 BST: financial year 2027. 31 March 12:00 UTC (13:00 BST) stays in 2026. In winter UTC is local.
  const bst = await accountingRetentionInTx(mkLedger({ orders: [{ id: 'o', createdAt: D('2026-03-31T23:30:00Z') }], links: [woo('o')], fy: '03-31' }), ['o'], [], erasedAt)
  assert.equal(bst.accounting?.retainUntil, '2033-03-31')
  const noon = await accountingRetentionInTx(mkLedger({ orders: [{ id: 'o', createdAt: D('2026-03-31T12:00:00Z') }], links: [woo('o')], fy: '03-31' }), ['o'], [], erasedAt)
  assert.equal(noon.accounting?.retainUntil, '2032-03-31')
  const winter = await accountingRetentionInTx(mkLedger({ orders: [{ id: 'o', createdAt: D('2026-01-10T23:30:00Z') }], links: [woo('o')], fy: '03-31' }), ['o'], [], erasedAt)
  assert.equal(winter.accounting?.retainUntil, '2032-03-31')
})

test('the retention date also follows externalUpdatedAt, outsideImsFulfilmentAt and paymentRemovedAt', async () => {
  const erasedAt = D('2026-12-12T00:00:00Z')
  const base = { id: 'o', createdAt: D('2026-03-29T10:00:00Z'), paidAt: D('2026-03-30T10:00:00Z') }
  const at = async (extra: Partial<MockOrder>) => (await accountingRetentionInTx(mkLedger({ orders: [{ ...base, ...extra }], links: [woo('o')], fy: '03-31' }), ['o'], [], erasedAt)).accounting?.retainUntil
  // paid 30 March, completed in WooCommerce 2 April (Xeroom invoices on completion), no IMS shipment
  assert.equal(await at({}), '2032-03-31')
  assert.equal(await at({ externalUpdatedAt: D('2026-04-02T10:00:00Z') }), '2033-03-31')
  assert.equal(await at({ outsideImsFulfilmentAt: D('2026-04-02T10:00:00Z') }), '2033-03-31')
  assert.equal(await at({ paymentRemovedAt: D('2026-04-02T10:00:00Z') }), '2033-03-31')
})

test('a customer with a storefront customer id counts as having a ledger trace (orders IMS never imported); one without does not', () => {
  assert.equal(hasStorefrontHistory([42]), true)
  assert.equal(hasStorefrontHistory([null, undefined, 7]), true)
  assert.equal(hasStorefrontHistory([]), false)
  assert.equal(hasStorefrontHistory([null, undefined]), false)
  assert.equal(hasStorefrontHistory([0, '0', 'abc', NaN, -3, '']), false, 'only a positive integer id counts')
  assert.equal(hasStorefrontHistory(['12']), true)
})

test('with a storefront history the retention is dated from the LATER of the posted documents and the erasure date', async () => {
  const erasedAt = D('2026-12-12T00:00:00Z')
  const ledger = () => mkLedger({ orders: [{ id: 'o', createdAt: D('2025-01-10T00:00:00Z'), paidAt: D('2025-01-10T00:00:00Z') }], links: [woo('o')], fy: '03-31' })
  assert.equal((await accountingRetentionInTx(ledger(), ['o'], [], erasedAt)).accounting?.retainUntil, '2031-03-31')
  assert.equal((await accountingRetentionInTx(ledger(), ['o'], [], erasedAt, true)).accounting?.retainUntil, '2033-03-31', 'runs from the erasure date, not the 2025 order')
  const later = mkLedger({ orders: [{ id: 'o', createdAt: D('2027-05-01T00:00:00Z') }], links: [woo('o')], fy: '03-31' })
  assert.equal((await accountingRetentionInTx(later, ['o'], [], erasedAt, true)).accounting?.retainUntil, '2034-03-31', 'a later document still wins')
})

test('the propagated verdict label names the system it belongs to, not always the storefront', async () => {
  const { erasureVerdictLabel } = await import('../lib/domain/erasure/verdict-label.ts')
  assert.equal(erasureVerdictLabel('storefront', 'propagated'), 'Erased at the storefront (request completed)')
  assert.equal(erasureVerdictLabel('warehouse', 'propagated'), 'Erased at the warehouse (request completed)')
  assert.ok(!/storefront/i.test(erasureVerdictLabel('accounting', 'propagated-items-kept')))
  assert.ok(!/storefront/i.test(erasureVerdictLabel('carrierPortal', 'addresses-skipped')))
  assert.equal(erasureVerdictLabel('storefront', 'addresses-skipped-items-kept'), 'Partly erased at the storefront: some order addresses or storefront accounts were not sent, and the shop kept some data')
  for (const v of ERASURE_SYSTEM_VERDICTS) assert.notEqual(erasureVerdictLabel('warehouse', v), v, `no label for ${v}`)
})
