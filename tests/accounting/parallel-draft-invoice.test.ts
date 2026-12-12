import '../helpers/xero-attested.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  DEFAULT_PARALLEL_DRAFT_PREFIX,
  PARALLEL_DRAFT_PAYLOAD_KEY,
  PARALLEL_DRAFT_PREFIX_KEY,
  PARALLEL_DRAFT_SWITCH_KEY,
  buildParallelDraftPayload,
  isParallelDraftPayload,
  parallelDraftIdempotencyKey,
  parallelDraftSwitchIsOn,
  resolveParallelDraftPrefix,
} from '@/lib/domain/accounting/parallel-draft-invoice'
import { postedInvoicePayloadProjection, invoiceRowTombstonePayload } from '@/lib/domain/sales/posted-invoice-tax-codes'
import { STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY as REAL_STORE_CREDIT_KEY } from '@/lib/domain/accounting/store-credit-settlement'
import { findPostedSalesInvoiceSync } from '@/lib/domain/accounting/cancel-order-invoice-sync'
import { invoiceToReverse } from '@/lib/domain/accounting/eu-vat-credit-note'
import { heldOrderInvoiceObligation } from '@/lib/connectors/woocommerce/sync/held-order-invoice-obligation'
import { STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY, isParallelDraftSyncRow } from '@/lib/domain/accounting/parallel-draft-invoice'
import { decideInvoiceNumberPost } from '@/lib/domain/accounting/invoice-number-ownership'
import { provenInvoiceBasisOrders } from '@/lib/domain/accounting/invoice-basis-deferral'
import { recordDraftShadowEvidence } from '@/lib/domain/accounting/sync-log-row'
import { parallelDraftSalesInvoiceExempt, xeroHeldDeliveryTypes, xeroProducerSeamVerdict, xeroRowDeliveryHold } from '@/lib/domain/accounting/xero-producer-seam'
import { INVOICING_SYNC_TYPES, deriveInvoicingState, rowCountsAsInvoice, type InvoicingEvidenceRow } from '@/lib/domain/sales/invoicing-state'
import { SYSTEM_SWITCHES } from '@/lib/domain/settings/system-switches'

/**
 * PARALLEL-PHASE DRAFT SALES INVOICES (IMS beside Xeroom).
 *
 * Named mutations (each shown red in the PR): a  the draft keeps the per-type posting mode (AUTHORISED); b  the prefix is dropped; c  the switch is ignored
 * (a stamped payload is let through with it off); d  the exemption also covers a non-draft payload or another type; e  the draft counts as the order's invoice;
 * f  the registered payment survives on the payload.
 */

const TENANT = '4f7f0c6e-1111-4222-8333-944455556666'
const HELD_ENV = { PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero' }
// The grant is in force, no live-from instant (the parallel phase can run before step X): Xeroom still owns sales.invoice.
const GRANTED_ENV = { PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero', XERO_WRITE_ALLOWED_TENANT: TENANT }
// Fully live phase P2, owner still Xeroom for sales.invoice.
const P2_ENV = { ...GRANTED_ENV, XERO_WRITES_LIVE_FROM: '2020-01-01T00:00:00Z' }

const realPayload = (): Record<string, unknown> => ({
  invoiceNumber: '12345',
  date: '2026-12-13',
  currency: 'GBP',
  lines: [{ description: 'Widget', quantity: 1, unitAmount: 10, accountCode: '200' }],
  _postingMode: 'submitted',
  _registerPayment: true,
  _paymentMethod: 'stripe',
})
const draft = (prefix = DEFAULT_PARALLEL_DRAFT_PREFIX): Record<string, unknown> => buildParallelDraftPayload(realPayload(), prefix)!

test('the draft is forced to DRAFT even when the per-type setting is submitted, and carries the IMS prefix', () => {
  const built = draft()
  assert.equal(built._postingMode, 'draft')
  assert.equal(built.invoiceNumber, 'IMS-12345')
  assert.equal(isParallelDraftPayload(built), true)
  assert.equal(draft('IMS/').invoiceNumber, 'IMS/12345')
  // the input is never mutated
  const input = realPayload()
  buildParallelDraftPayload(input, 'IMS-')
  assert.equal(input._postingMode, 'submitted')
  assert.equal(input.invoiceNumber, '12345')
})

test('no payment request survives on a draft', () => {
  const built = draft()
  assert.equal('_registerPayment' in built, false)
})

test('a payload with no usable number, an unknown prefix or an existing stamp builds no draft', () => {
  assert.equal(buildParallelDraftPayload({ ...realPayload(), invoiceNumber: '  ' }, 'IMS-'), null)
  assert.equal(buildParallelDraftPayload({ ...realPayload(), invoiceNumber: undefined }, 'IMS-'), null)
  assert.equal(buildParallelDraftPayload(realPayload(), 'XER-'), null)
  assert.equal(buildParallelDraftPayload(draft(), 'IMS-'), null)
})

test('a payload that says one thing and carries another is not a draft', () => {
  assert.equal(isParallelDraftPayload(realPayload()), false)
  assert.equal(isParallelDraftPayload({ ...draft(), _postingMode: 'submitted' }), false)
  assert.equal(isParallelDraftPayload({ ...draft(), invoiceNumber: '12345' }), false)
  assert.equal(isParallelDraftPayload({ ...draft(), [PARALLEL_DRAFT_PAYLOAD_KEY]: { version: 2, prefix: 'IMS-', sourceInvoiceNumber: '12345' } }), false)
  assert.equal(isParallelDraftPayload({ ...draft(), [PARALLEL_DRAFT_PAYLOAD_KEY]: { version: 1, prefix: 'XER-', sourceInvoiceNumber: '12345' } }), false)
  assert.equal(isParallelDraftPayload(null), false)
  assert.equal(isParallelDraftPayload([]), false)
})

test('the switch reads on only for the exact string true; the prefix is an allowed one or the default; the draft key is kept apart', () => {
  assert.equal(parallelDraftSwitchIsOn('true'), true)
  for (const v of [null, undefined, '', 'TRUE', '1', 'yes', 'false']) assert.equal(parallelDraftSwitchIsOn(v), false)
  assert.equal(resolveParallelDraftPrefix(null), 'IMS-')
  assert.equal(resolveParallelDraftPrefix('IMS_'), 'IMS_')
  assert.equal(resolveParallelDraftPrefix('A,B'), 'IMS-')
  assert.equal(parallelDraftIdempotencyKey('wc-held-sales-invoice:o1:12345'), 'wc-held-sales-invoice:o1:12345:parallel-draft')
  assert.equal(parallelDraftIdempotencyKey(undefined), undefined)
})

test('the switch is registered, ADMIN and OFF by default; the prefix is an enum defaulting to IMS-', () => {
  const sw = SYSTEM_SWITCHES.find((s) => s.key === PARALLEL_DRAFT_SWITCH_KEY)!
  assert.equal(sw.defaultValue, 'false')
  assert.equal(sw.adminOnly, true)
  const prefix = SYSTEM_SWITCHES.find((s) => s.key === PARALLEL_DRAFT_PREFIX_KEY)!
  assert.equal(prefix.kind, 'enum')
  assert.equal(prefix.defaultValue, DEFAULT_PARALLEL_DRAFT_PREFIX)
  assert.deepEqual([...prefix.allowed], ['IMS-', 'IMS/', 'IMS_'])
})

// ---- the seam -----------------------------------------------------------------------------------------------------------------------------------------

const verdictOf = (payload: unknown, env: Record<string, string>, switchOn: boolean | undefined, type = 'SALES_INVOICE') =>
  xeroProducerSeamVerdict({ connector: 'xero', type, payload, env, ...(switchOn === undefined ? {} : { parallelDraftSwitchOn: switchOn }) }).kind

test('switch OFF (or never asked) is today: Xeroom-owned sales.invoice stays a shadow, stamped or not', () => {
  for (const env of [HELD_ENV, GRANTED_ENV, P2_ENV]) {
    assert.equal(verdictOf(realPayload(), env, undefined), 'shadow')
    assert.equal(verdictOf(draft(), env, false), 'shadow')
    assert.equal(verdictOf(draft(), env, undefined), 'shadow')
  }
})

test('switch ON lets a well-formed draft through before step X and in P2, but only with the destination grant', () => {
  assert.equal(verdictOf(draft(), GRANTED_ENV, true), 'live')
  assert.equal(verdictOf(draft(), P2_ENV, true), 'live')
  // no grant: the transport would refuse the write, so it stays a shadow
  assert.equal(verdictOf(draft(), HELD_ENV, true), 'shadow')
})

test('switch ON never exempts a non-draft payload, an unstamped payload or another type', () => {
  assert.equal(verdictOf(realPayload(), P2_ENV, true), 'shadow')
  assert.equal(verdictOf({ ...draft(), _postingMode: 'submitted' }, P2_ENV, true), 'shadow')
  assert.equal(verdictOf({ ...draft(), _postingMode: 'draft', invoiceNumber: '12345' }, P2_ENV, true), 'shadow')
  for (const type of ['SALES_INVOICE_UPDATE', 'CREDIT_NOTE', 'INVOICE_PAYMENT', 'SALES_INVOICE_DELETE']) {
    assert.equal(verdictOf(draft(), P2_ENV, true, type), 'shadow', type)
  }
})

test('with the producer hold not enforced for Xero nothing changes (legacy)', () => {
  assert.equal(verdictOf(realPayload(), {}, undefined), 'legacy')
  assert.equal(verdictOf(draft(), {}, true), 'legacy')
})

test('the delivery gate: a draft is delivered only with the switch on; a real invoice never is', () => {
  const hold = (payload: unknown, env: Record<string, string>, switchOn?: boolean) =>
    xeroRowDeliveryHold({ type: 'SALES_INVOICE', payload, env, ...(switchOn === undefined ? {} : { parallelDraftSwitchOn: switchOn }) })
  assert.notEqual(hold(draft(), P2_ENV), null)
  assert.notEqual(hold(draft(), P2_ENV, false), null)
  assert.equal(hold(draft(), P2_ENV, true), null)
  assert.equal(hold(draft(), GRANTED_ENV, true), null)
  assert.notEqual(hold(realPayload(), P2_ENV, true), null)
  assert.notEqual(hold(draft(), HELD_ENV, true), null)
  assert.equal(parallelDraftSalesInvoiceExempt({ type: 'SALES_INVOICE', payload: draft(), parallelDraftSwitchOn: true, env: GRANTED_ENV }), true)
})

test('a selection leaves SALES_INVOICE out only while the switch is off; other held types stay held either way', () => {
  const off = xeroHeldDeliveryTypes({ env: P2_ENV })
  const on = xeroHeldDeliveryTypes({ env: P2_ENV, parallelDraftSwitchOn: true })
  assert.ok(off.includes('SALES_INVOICE' as never))
  assert.equal(on.includes('SALES_INVOICE' as never), false)
  assert.deepEqual(off.filter((t) => t !== 'SALES_INVOICE'), on)
  assert.ok(on.includes('SALES_INVOICE_UPDATE' as never))
})

// ---- the number fence ------------------------------------------------------------------------------------------------------------------------------

const claim = (invoiceNumber: string) => ({ invoiceId: 'inv-1', invoiceNumber, status: 'AUTHORISED', type: 'ACCREC' })
const lookup = (claims: ReturnType<typeof claim>[]) => ({ ok: true as const, claims, tenantId: TENANT })

test('the fence accepts an IMS-prefixed number while Xeroom holds the unprefixed one, and still refuses an unprefixed collision', () => {
  const ims = decideInvoiceNumberPost({ invoiceNumber: 'IMS-12345', lookup: lookup([]), orderLabel: 'WC 12345' })
  assert.equal(ims.post, true)
  // the ledger's exact-number filter returns only documents holding THAT number: Xeroom's 12345 is not a claim on IMS-12345
  const unprefixed = decideInvoiceNumberPost({ invoiceNumber: '12345', lookup: lookup([claim('12345')]), orderLabel: 'WC 12345' })
  assert.equal(unprefixed.post, false)
  // and an IMS-prefixed number someone else already holds is refused as any other
  assert.equal(decideInvoiceNumberPost({ invoiceNumber: 'IMS-12345', lookup: lookup([claim('IMS-12345')]), orderLabel: 'WC 12345' }).post, false)
})

// ---- the order's own state -------------------------------------------------------------------------------------------------------------------------

test('a draft never makes the order count as invoiced; the real invoice row still does', () => {
  const row = (payload: unknown): InvoicingEvidenceRow => ({
    type: 'SALES_INVOICE', status: 'SYNCED', externalTransactionId: 'draft-1', abandonedBeforeRemoteCall: null, settlementBasis: null, createdAt: new Date('2026-12-13T10:00:00Z'), payload,
  })
  assert.equal(rowCountsAsInvoice(row(draft())), false)
  assert.equal(rowCountsAsInvoice(row(realPayload())), true)
  assert.ok((INVOICING_SYNC_TYPES as readonly string[]).includes('SALES_INVOICE'))
  const evidence = { accountingInvoiceId: null, invoiceNumber: null, linkedConnectors: [], orderedQuantity: 1 }
  assert.equal(deriveInvoicingState({ ...evidence, rows: [row(draft())] }), 'NOT_INVOICED')
  assert.equal(deriveInvoicingState({ ...evidence, rows: [row(realPayload())] }), 'FULLY_INVOICED')
})

// ---- no payment, no allocation, no follow-up, no link -----------------------------------------------------------------------------------------------

test('the processor raises no follow-up and writes no back-reference for a draft (source guard)', () => {
  const src = readFileSync('lib/connectors/xero/sync-processor.ts', 'utf8')
  const followUps = src.slice(src.indexOf('async function enqueueFollowUps('))
  assert.match(followUps.slice(0, followUps.indexOf("if (type === 'PURCHASE_INVOICE')")), /type === 'SALES_INVOICE' && isParallelDraftSyncRow\(\{ payload \}\)\) return \{ enqueued: true/)
  const backRef = src.slice(src.indexOf('async function updateBackReference('))
  assert.match(backRef.slice(0, backRef.indexOf('completeAccountingDocumentDeletion')), /type === 'SALES_INVOICE' && isParallelDraftSyncRow\(\{ payload: postedPayload \}\)\) return/)
  // the claim boundary asks the switch NOW, before the seam and the delivery gate
  assert.match(src, /isParallelDraftPayload\(payload\) \? await parallelDraftSwitchNow\(\) : false/)
  const sweep = readFileSync('lib/domain/accounting/back-reference-sweep.ts', 'utf8')
  assert.match(sweep, /row\.type === 'SALES_INVOICE' && isParallelDraftSyncRow\(row\)/)
})

test('the payload of a draft never asks for a payment, so no INVOICE_PAYMENT or allocation can be derived from it', () => {
  const payload = { ...realPayload(), _registerPayment: true, _paymentId: 'pay-1' }
  const built = buildParallelDraftPayload(payload, 'IMS-')!
  assert.equal(built._registerPayment, undefined)
})

// ---- fix round 1 ------------------------------------------------------------------------------------------------------------------------------------

const syncedRow = (payload: unknown, createdAt = '2026-12-13T10:00:00Z') => ({
  id: 'r', connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', externalTransactionId: 'doc-1', abandonedBeforeRemoteCall: null, settlementBasis: null, createdAt: new Date(createdAt), payload,
})

test('the marker is durable: a compacted projection and a tombstone are still drafts, and a compacted draft does not count as invoiced', () => {
  const projected = postedInvoicePayloadProjection({ ...draft(), accountingInvoiceId: 'doc-1', lines: [{ quantity: 1 }] })
  assert.equal(isParallelDraftSyncRow({ payload: projected }), true)
  const tomb = invoiceRowTombstonePayload({ connector: 'xero', referenceType: 'SalesOrder', type: 'SALES_INVOICE', payload: draft() })
  assert.ok(tomb)
  assert.equal(isParallelDraftSyncRow({ payload: tomb }), true)
  // a real invoice compacts exactly as before: not a draft, no stamp on its tombstone
  assert.equal(isParallelDraftSyncRow({ payload: postedInvoicePayloadProjection({ ...realPayload(), accountingInvoiceId: 'd' }) }), false)
  assert.equal(invoiceRowTombstonePayload({ connector: 'xero', referenceType: 'SalesOrder', type: 'SALES_INVOICE', payload: realPayload() }), null)
  assert.equal(rowCountsAsInvoice(syncedRow(projected)), false)
  assert.equal(rowCountsAsInvoice(syncedRow(tomb)), false)
  assert.equal(isParallelDraftSyncRow({ payload: {} }), false)
  assert.equal(isParallelDraftSyncRow(null), false)
})

test('a posted draft neither blocks a cancellation nor is picked as the invoice to reverse; a real invoice still is', async () => {
  const tx = (rows: unknown[]) => ({ accountingSyncLog: { findMany: async () => rows } }) as never
  const dr = { id: 'draft', connector: 'xero', type: 'SALES_INVOICE', payload: draft() }
  const real = { id: 'real', connector: 'xero', type: 'SALES_INVOICE', payload: realPayload() }
  assert.equal(await findPostedSalesInvoiceSync(tx([dr]), 'o1'), null)
  assert.deepEqual(await findPostedSalesInvoiceSync(tx([dr, real]), 'o1'), { id: 'real', connector: 'xero', type: 'SALES_INVOICE' })
  const rows = [syncedRow(draft(), '2026-12-14T10:00:00Z'), syncedRow(realPayload(), '2026-12-13T10:00:00Z')]
  assert.deepEqual(invoiceToReverse(rows), { ok: true, payload: realPayload() })
  assert.deepEqual(invoiceToReverse([syncedRow(draft())]), { ok: true, payload: null })
})

test('a draft does not meet the held-order invoice obligation', async () => {
  const mk = (rows: unknown[]) => ({
    salesOrder: { findUnique: async () => ({ salesInvoiceOwedAt: new Date() }), updateMany: async () => ({ count: 1 }) },
    shoppingSyncLog: { findFirst: async () => null },
    accountingSyncLog: { findMany: async () => rows },
  }) as never
  assert.equal(await heldOrderInvoiceObligation(mk([{ id: 'd', payload: draft() }]), { orderId: 'o' }), 'unmet')
  assert.equal(await heldOrderInvoiceObligation(mk([{ id: 'r', payload: realPayload() }]), { orderId: 'o' }), 'met')
})

test('a draft carries no store-credit plan and no payment key, whatever the real payload had', () => {
  assert.equal(STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY, REAL_STORE_CREDIT_KEY)
  const built = buildParallelDraftPayload({ ...realPayload(), [REAL_STORE_CREDIT_KEY]: { version: 1, credits: [] }, _paymentId: 'p', _paymentDate: 'd', _paymentAmount: 1, _paymentSettlementRateToBase: 1 }, 'IMS-')!
  for (const key of Object.keys(built)) assert.equal(key.startsWith('_payment'), false, key)
  assert.equal(REAL_STORE_CREDIT_KEY in built, false)
  assert.equal(isParallelDraftPayload(built), true)
})

test('source guards: number to record, edit gates, regime supersede retires a draft and never parks it', () => {
  const sales = readFileSync('app/actions/sales.ts', 'utf8')
  assert.match(sales, /\.filter\(\(row\) => !isParallelDraftSyncRow\(row\)\)/)
  assert.match(sales, /rows\.filter\(\(row\) => !isParallelDraftSyncRow\(row\)\)\.length/)
  assert.match(readFileSync('lib/connectors/woocommerce/sync/order-unpaid-rewrite.ts', 'utf8'), /isParallelDraftSyncRow/)
  const hold = readFileSync('lib/connectors/woocommerce/sync/regime-policy-hold.ts', 'utf8')
  const retire = hold.indexOf('retireSalesInvoiceForCancelledOrder(tx')
  const draftReturn = hold.indexOf("return { kind: 'draft_retired' }")
  const park = hold.indexOf('buildHeldSalesInvoicePayload({')
  assert.ok(retire > 0 && draftReturn > retire && draftReturn < park, 'a draft is retired, then returns before any held invoice is built')
  const proc = readFileSync('lib/connectors/xero/sync-processor.ts', 'utf8')
  assert.match(proc, /comparison draft only[^`]*nothing needs to be posted by hand/)
})

// ---- review round 2 -----------------------------------------------------------------------------------------------------------------------------------

test('a draft number held in the ledger is adopted only when this row set out under it and the holder is a DRAFT; the refusal never advises linking', () => {
  const held = (status: string) => lookup([{ ...claim('IMS-12345'), status }])
  const adopt = decideInvoiceNumberPost({ invoiceNumber: 'IMS-12345', lookup: held('DRAFT'), attemptedInvoiceNumber: 'IMS-12345', orderLabel: 'WC 12345', draft: true })
  assert.equal(adopt.post, true)
  for (const [status, attempted] of [['DRAFT', null], ['AUTHORISED', 'IMS-12345'], ['DRAFT', 'IMS-999']] as const) {
    const refused = decideInvoiceNumberPost({ invoiceNumber: 'IMS-12345', lookup: held(status), attemptedInvoiceNumber: attempted, orderLabel: 'WC 12345', draft: true, ownedInvoiceId: 'xeroom-real' })
    assert.equal(refused.post, false)
    if (!refused.post) {
      assert.match(refused.reason, /comparison draft/)
      assert.match(refused.reason, /do NOT link/)
      assert.doesNotMatch(refused.reason, /link the correct one to the order/)
    }
  }
  // a real (non-draft) invoice keeps its unchanged refusal
  const real = decideInvoiceNumberPost({ invoiceNumber: '12345', lookup: lookup([claim('12345')]), orderLabel: 'WC 12345' })
  assert.equal(real.post, false)
})

test('the invoice-basis deferral ignores a draft row: a draft neither spoils nor stands in for the proof', () => {
  const order = { id: 'o1', accountingInvoiceId: 'doc-real' }
  const since = new Date('2026-12-01T00:00:00Z')
  const base = { type: 'SALES_INVOICE', referenceId: 'o1', status: 'SYNCED', settlementBasis: null, abandonedBeforeRemoteCall: null, syncedAt: new Date('2026-12-14T00:00:00Z') }
  const real = { ...base, externalTransactionId: 'doc-real', payload: { ...realPayload(), _postingMode: 'submitted' } }
  const dr = { ...base, externalTransactionId: 'doc-draft', payload: draft() }
  assert.equal(provenInvoiceBasisOrders([order], [real], since).has('o1'), true, 'control: the real row proves')
  assert.equal(provenInvoiceBasisOrders([order], [real, dr], since).has('o1'), true)
  assert.equal(provenInvoiceBasisOrders([order], [dr], since).has('o1'), false)
})

test('a draft is written WITH the durable shadow record of the real invoice (evidence outlives the draft row)', async () => {
  const saved = { ...process.env }
  Object.assign(process.env, P2_ENV)
  try {
    const queries: Array<{ values: unknown[] }> = []
    const client = {
      $executeRawUnsafe: async () => 0,
      $queryRaw: async (sql: { values: unknown[] }) => { queries.push(sql); return [{ id: 'shadow-1', inserted: true, occurrences: 1, accounting_sync_log_id: null, sync_row_exists: false }] },
    }
    await recordDraftShadowEvidence(client as never, { connector: 'xero', type: 'SALES_INVOICE', status: 'PENDING', referenceType: 'SalesOrder', referenceId: 'order-1', payload: draft() as never })
    assert.equal(queries.length, 1, 'one outbound_shadow_writes upsert')
    assert.ok(queries[0].values.includes('SalesOrder') && queries[0].values.includes('order-1'), 'keyed on the order subject')
    // a payload with no stamp records nothing
    await recordDraftShadowEvidence(client as never, { connector: 'xero', type: 'SALES_INVOICE', status: 'PENDING', referenceType: 'SalesOrder', referenceId: 'order-1', payload: realPayload() as never })
    assert.equal(queries.length, 1)
  } finally {
    for (const key of Object.keys(P2_ENV)) { if (key in saved) process.env[key] = saved[key]; else delete process.env[key] }
  }
})

test('source guards: a draft is not mirrored into the accounting event log; the draft fence and guard are driven by the stamp', () => {
  assert.match(readFileSync('lib/connectors/xero/queue.ts', 'utf8'), /const baseCurrency = await getBaseCurrencyCode\(\)\n\s+if \(!parallelDraft\) await mirrorAccountingSyncLogToEvent/)
  assert.match(readFileSync('lib/accounting.ts', 'utf8'), /if \(!parallelDraft\) await mirrorAccountingSyncLogToEvent/)
  assert.match(readFileSync('lib/connectors/xero/sync-processor.ts', 'utf8'), /isParallelDraftSyncRow\(\{ payload \}\)\)\n\s+if \(!guard\.post\) return guard\.result/)
})
