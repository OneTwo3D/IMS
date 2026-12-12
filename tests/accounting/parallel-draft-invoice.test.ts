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
import { decideInvoiceNumberPost } from '@/lib/domain/accounting/invoice-number-ownership'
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
  assert.match(followUps.slice(0, followUps.indexOf("if (type === 'PURCHASE_INVOICE')")), /type === 'SALES_INVOICE' && isParallelDraftPayload\(payload\)\) return \{ enqueued: true/)
  const backRef = src.slice(src.indexOf('async function updateBackReference('))
  assert.match(backRef.slice(0, backRef.indexOf('completeAccountingDocumentDeletion')), /type === 'SALES_INVOICE' && isParallelDraftPayload\(postedPayload\)\) return/)
  // the claim boundary asks the switch NOW, before the seam and the delivery gate
  assert.match(src, /isParallelDraftPayload\(payload\) \? await parallelDraftSwitchNow\(\) : false/)
  const sweep = readFileSync('lib/domain/accounting/back-reference-sweep.ts', 'utf8')
  assert.match(sweep, /row\.type === 'SALES_INVOICE' && isParallelDraftPayload\(row\.payload\)/)
})

test('the payload of a draft never asks for a payment, so no INVOICE_PAYMENT or allocation can be derived from it', () => {
  const payload = { ...realPayload(), _registerPayment: true, _paymentId: 'pay-1' }
  const built = buildParallelDraftPayload(payload, 'IMS-')!
  assert.equal(built._registerPayment, undefined)
})
