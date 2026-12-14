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
  assert.deepEqual([...ERASURE_RETAINED_ACTIONS], [ERASURE_RECORD_ACTION])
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
  for (const v of ERASURE_SYSTEM_VERDICTS) assert.ok(page.includes(v), `no label for ${v}`)
  assert.ok(!page.includes('pending legal'))
  const help = readFileSync(new URL('../help-docs/erasure.md', import.meta.url), 'utf8')
  assert.ok(!/pending legal/i.test(help))
  assert.match(help, /six years/i)
  assert.match(help, /delete-by|retain until|keep until/i)
})

import { accountingRetentionInTx, postedLedgerDocumentsInTx } from '../lib/domain/erasure/accounting-retention.ts'

type MockOrder = { id?: string; accountingInvoiceId?: string | null; status?: string; paidAt?: Date | null; invoicedAt?: Date | null; createdAt: Date }
const mkLedger = (opts: { orders: MockOrder[]; refunds?: Array<{ refundedAt: Date }>; fy?: string | null; links?: Array<{ orderId: string; externalOrderId: string }>; marked?: string[] }) => ({
  salesOrder: { findMany: async () => opts.orders.map((o, i) => ({ id: `o${i}`, accountingInvoiceId: null, status: 'PROCESSING', paidAt: null, invoicedAt: null, ...o })) },
  salesOrderRefund: { findMany: async () => opts.refunds ?? [] },
  shoppingOrderLink: { findMany: async () => opts.links ?? [] },
  incumbentWriterEvidence: { findMany: async () => (opts.marked ?? []).map((externalOrderId) => ({ externalOrderId })) },
  accountingAccountBalanceSnapshot: { findFirst: async () => (opts.fy ? { financialYearEnd: opts.fy } : null) },
}) as never

test('the delete-by date follows the LATEST posted document and the stored year end; a contact-only ledger falls back to the erasure date', async () => {
  const erasedAt = new Date('2026-12-12T00:00:00Z')
  // invoicedAt wins over createdAt; the later refund beats the earlier invoice.
  const a = await accountingRetentionInTx(mkLedger({ orders: [{ accountingInvoiceId: 'inv', invoicedAt: new Date('2025-01-10T00:00:00Z'), createdAt: new Date('2020-01-01T00:00:00Z') }], refunds: [{ refundedAt: new Date('2026-05-02T00:00:00Z') }], fy: '03-31' }), ['o'], ['r'], erasedAt)
  assert.deepEqual(a.accounting, { retainUntil: '2033-03-31', basis: 'financial-year-end' })
  // createdAt is used when there is no invoice date; no stored year end -> document date.
  const b = await accountingRetentionInTx(mkLedger({ orders: [{ accountingInvoiceId: 'inv', createdAt: new Date('2024-07-04T00:00:00Z') }] }), ['o'], [], erasedAt)
  assert.deepEqual(b.accounting, { retainUntil: '2030-07-04', basis: 'document-date' })
  // contact only
  const c = await accountingRetentionInTx(mkLedger({ orders: [], fy: '03-31' }), ['o'], [], erasedAt)
  assert.deepEqual(c.accounting, { retainUntil: '2033-03-31', basis: 'financial-year-end' })
})

test('an order Xeroom posted (marker evidence, no IMS invoice id) counts as posted and dates the retention from its paid/created date', async () => {
  const erasedAt = new Date('2026-12-12T00:00:00Z')
  const ledger = mkLedger({ orders: [{ createdAt: new Date('2023-02-01T00:00:00Z'), paidAt: new Date('2023-02-03T00:00:00Z') }], links: [{ orderId: 'o0', externalOrderId: '555' }], marked: ['555'], fy: '03-31' })
  const docs = await postedLedgerDocumentsInTx(ledger, ['o0'], [])
  assert.equal(docs.orders.length, 1)
  const r = await accountingRetentionInTx(ledger, ['o0'], [], erasedAt)
  assert.deepEqual(r.accounting, { retainUntil: '2029-03-31', basis: 'financial-year-end' })
})

test('with no marker, a linked paid or fulfilled Woo order counts as posted (conservative); unpaid, cancelled or unlinked orders do not', async () => {
  const link = [{ orderId: 'o0', externalOrderId: '1' }]
  const posted = async (o: MockOrder, links = link) => (await postedLedgerDocumentsInTx(mkLedger({ orders: [o], links }), ['o0'], [])).orders.length
  const created = new Date('2024-01-01T00:00:00Z')
  assert.equal(await posted({ createdAt: created, paidAt: created }), 1)
  assert.equal(await posted({ createdAt: created, status: 'COMPLETED' }), 1)
  assert.equal(await posted({ createdAt: created, status: 'PROCESSING' }), 0)
  assert.equal(await posted({ createdAt: created, status: 'CANCELLED', paidAt: created }), 0)
  assert.equal(await posted({ createdAt: created, status: 'COMPLETED' }, []), 0)
  // an IMS invoice id alone still counts
  assert.equal(await posted({ createdAt: created, accountingInvoiceId: 'x' }, []), 1)
})

test('a refund counts as a posted document and sets the retention date when its order was posted by Xeroom', async () => {
  const erasedAt = new Date('2026-12-12T00:00:00Z')
  const ledger = mkLedger({ orders: [{ createdAt: new Date('2022-01-01T00:00:00Z'), status: 'COMPLETED' }], links: [{ orderId: 'o0', externalOrderId: '9' }], refunds: [{ refundedAt: new Date('2025-06-01T00:00:00Z') }], fy: '03-31' })
  const docs = await postedLedgerDocumentsInTx(ledger, ['o0'], ['r1'])
  assert.equal(docs.refunds.length, 1)
  const r = await accountingRetentionInTx(ledger, ['o0'], ['r1'], erasedAt)
  assert.deepEqual(r.accounting, { retainUntil: '2032-03-31', basis: 'financial-year-end' })
})
