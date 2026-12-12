import assert from 'node:assert/strict'
import test from 'node:test'

import {
  deferralAnchorDay,
  provenInvoiceBasisOrders,
  readInvoiceBasisDeferralSwitch,
  findProvenRedeferrals,
  findProvenInvoiceBasisCandidates,
  readUnpaidInvoiceBasisPreviewOrders,
  openInvoiceBasisDeferral,
} from '@/lib/domain/accounting/invoice-basis-deferral'

// unpaid-invoice deferral: the proof Group A1 needs before it defers an UNPAID order's revenue from its invoice.

const SINCE = new Date('2026-12-01T09:00:00.000Z')
const order = { id: 'so-1', accountingInvoiceId: 'INV-1' }
const good = {
  type: 'SALES_INVOICE', referenceId: 'so-1', externalTransactionId: 'INV-1', status: 'SYNCED', settlementBasis: null, abandonedBeforeRemoteCall: false,
  syncedAt: new Date('2026-12-02T10:00:00.000Z'), payload: { _postingMode: 'submitted', date: '2026-11-30' },
}

test('a connector-confirmed AUTHORISED invoice posted at or after switch-on is proof, dated on its document day', () => {
  const proven = provenInvoiceBasisOrders([order], [good], SINCE)
  assert.equal(proven.get('so-1')?.eventAt.toISOString(), '2026-11-30T00:00:00.000Z', 'the document day, even when it predates switch-on')
  assert.ok(provenInvoiceBasisOrders([order], [{ ...good, syncedAt: SINCE }], SINCE).has('so-1'), 'exactly at the switch-on instant counts')
})

test('anything less is not proof: the order stays in Sales', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['posted before switch-on (no backfill)', { syncedAt: new Date(SINCE.getTime() - 1) }],
    ['DRAFT mode', { payload: { _postingMode: 'draft', date: '2026-11-30' } }],
    ['no posting mode recorded', { payload: { date: '2026-11-30' } }],
    ['no document date', { payload: { _postingMode: 'submitted' } }],
    ['not synced', { status: 'PENDING', externalTransactionId: null }],
    ['operator assertion, not a connector confirmation', { settlementBasis: 'OPERATOR_ASSERTION' }],
    ['another document', { externalTransactionId: 'INV-OTHER' }],
    ['another order', { referenceId: 'so-2' }],
    ['no sync time', { syncedAt: null }],
  ]
  for (const [label, override] of cases) {
    assert.equal(provenInvoiceBasisOrders([order], [{ ...good, ...override } as typeof good], SINCE).has('so-1'), false, label)
  }
  assert.equal(provenInvoiceBasisOrders([{ id: 'so-1', accountingInvoiceId: null }], [good], SINCE).size, 0, 'no invoice id')
  const draftUpdate = { ...good, type: 'SALES_INVOICE_UPDATE', payload: { _postingMode: 'draft', date: '2026-11-30' } }
  assert.equal(provenInvoiceBasisOrders([order], [good, draftUpdate], SINCE).has('so-1'), false, 'any synced draft-mode row refuses the order')
})

test('the switch reads ON only for exactly "true" with a readable switch-on instant', async () => {
  const reader = (rows: Record<string, string>) => ({ setting: { findUnique: async ({ where }: { where: { key: string } }) => (where.key in rows ? { value: rows[where.key] } : null) } }) as never
  const KEY = 'xero_defer_unpaid_invoiced_revenue_enabled'
  const AT = 'xero_defer_unpaid_invoiced_revenue_enabled_at'
  assert.deepEqual(await readInvoiceBasisDeferralSwitch(reader({})), { on: false })
  assert.deepEqual(await readInvoiceBasisDeferralSwitch(reader({ [KEY]: 'true' })), { on: false }, 'no instant: off, never "every open invoice"')
  assert.deepEqual(await readInvoiceBasisDeferralSwitch(reader({ [KEY]: 'true', [AT]: 'garbage' })), { on: false })
  for (const v of ['TRUE', '1', 'false']) assert.deepEqual(await readInvoiceBasisDeferralSwitch(reader({ [KEY]: v, [AT]: SINCE.toISOString() })), { on: false }, v)
  assert.deepEqual(await readInvoiceBasisDeferralSwitch(reader({ [KEY]: 'true', [AT]: SINCE.toISOString() })), { on: true, since: SINCE })
})

test('the anchor day: payment day for PAID / NULL (switch-off behaviour unchanged), invoice document day for INVOICE', () => {
  const paidAt = new Date('2026-12-05T12:00:00.000Z')
  const eventAt = new Date('2026-11-30T00:00:00.000Z')
  assert.equal(deferralAnchorDay({ paidAt }), '2026-12-05')
  assert.equal(deferralAnchorDay({ paidAt, revenueDeferralBasis: null, revenueDeferralEventAt: null }), '2026-12-05')
  assert.equal(deferralAnchorDay({ paidAt, revenueDeferralBasis: 'PAID', revenueDeferralEventAt: eventAt }), '2026-12-05')
  assert.equal(deferralAnchorDay({ paidAt, revenueDeferralBasis: 'INVOICE', revenueDeferralEventAt: eventAt }), '2026-11-30', 'a later payment does not move it')
  assert.equal(deferralAnchorDay({ paidAt: null, revenueDeferralBasis: 'INVOICE', revenueDeferralEventAt: eventAt }), '2026-11-30')
})

test('the open deferral: stored, less journaled shipments, less recorded refund reversals, less any unwind; unprovable refunds refuse', async () => {
  const { openInvoiceBasisDeferral } = await import('@/lib/domain/accounting/invoice-basis-deferral')
  const base = { unearnedRevenueAmount: '400', shipments: [], refunds: [] }
  assert.equal((openInvoiceBasisDeferral(base) as { open: { toFixed(n: number): string } }).open.toFixed(2), '400.00')
  const partial = openInvoiceBasisDeferral({
    ...base,
    shipments: [{ shipmentJournalDate: new Date(), revenueRecognizedAmount: '200' }, { shipmentJournalDate: null, revenueRecognizedAmount: '100' }],
    refunds: [
      { id: 'r1', unearnedReversedAmount: '50' },
      { id: 'r2', deferralAdjustmentRef: 'A1-x', unearnedReversedAmount: null },
      { id: 'r3', unearnedReversedAmount: null, reversalStagingState: 'NOT_STAGED' },
    ],
  })
  assert.equal(partial.ok && partial.open.toFixed(2), '150.00', 'an unjournaled shipment and a netted or never-staged refund take nothing')
  assert.equal((openInvoiceBasisDeferral({ ...base, revenueDeferralUnwoundAmount: '400' }) as { open: { toFixed(n: number): string } }).open.toFixed(2), '0.00')
  assert.equal(openInvoiceBasisDeferral({ ...base, refunds: [{ id: 'r4', unearnedReversedAmount: null }] }).ok, false, 'a reversal not durably recorded')
  assert.equal(openInvoiceBasisDeferral({ ...base, refunds: [{ id: 'r5', unearnedReversedAmount: '10', accountingRetryRequired: true }] }).ok, false, 'a refund still owing a retry')
  assert.equal((openInvoiceBasisDeferral({ ...base, shipments: [{ shipmentJournalDate: new Date(), revenueRecognizedAmount: '500' }] }) as { open: { toFixed(n: number): string } }).open.toFixed(2), '0.00', 'never negative')
})

test('the stranded-deferral invariant: INVOICE basis only, not yet unwound, and only with no invoice, a voided one, or a cancelled order', async () => {
  const { evaluateAccountingInvariantRows } = await import('@/lib/domain/accounting/invariants')
  const row = (over: Record<string, unknown>) => ({
    id: 'so-1', orderNumber: 'SO-1', externalOrderNumber: null, status: 'ALLOCATED', accountingInvoiceId: 'INV-1', revenueDeferralBasis: 'INVOICE',
    unearnedRevenueAmount: '400', revenueDeferralUnwoundAmount: null, revenueDeferralUnwindOwedAt: null, revenueDeferralUnwindReason: null,
    shipments: [], refunds: [], ...over,
  })
  const codes = (over: Record<string, unknown>) => evaluateAccountingInvariantRows({
    salesOrders: [], postedShipments: [], syncLogs: [], unresolvedAllocationBasisRefunds: [], reversalNeverRecordedRefunds: [],
    strandedInvoiceBasisDeferrals: [row(over) as never],
  }).filter((f) => f.code === 'invoice_basis_deferral_stranded')
  assert.equal(codes({}).length, 0, 'an ordinary deferred order with its invoice')
  assert.equal(codes({ status: 'CANCELLED' }).length, 1, 'cancelled orders are included')
  assert.equal(codes({ accountingInvoiceId: null }).length, 1, 'no invoice')
  assert.equal(codes({ revenueDeferralUnwindOwedAt: new Date(), revenueDeferralUnwindReason: 'INVOICE_VOIDED' }).length, 1, 'voided, unwind not posted yet')
  assert.equal(codes({ status: 'CANCELLED', revenueDeferralUnwoundAmount: '400' }).length, 0, 'unwound')
  assert.equal(codes({ status: 'CANCELLED', revenueDeferralBasis: 'PAID' }).length, 0, 'a PAID-basis deferral is not this check')
  assert.equal(codes({ status: 'CANCELLED', revenueDeferralBasis: null }).length, 0)
  assert.equal(codes({ status: 'CANCELLED', shipments: [{ shipmentJournalDate: new Date(), revenueRecognizedAmount: '400' }] }).length, 0, 'fully released')
})

test('the stranded-Allocated invariant: a CANCELLED INVOICE-basis order with its invoice gone and A2 debit still open', async () => {
  const { evaluateAccountingInvariantRows } = await import('@/lib/domain/accounting/invariants')
  const codes = (over: Record<string, unknown>) => evaluateAccountingInvariantRows({
    salesOrders: [], postedShipments: [], syncLogs: [], unresolvedAllocationBasisRefunds: [], reversalNeverRecordedRefunds: [],
    strandedInvoiceBasisDeferrals: [{
      id: 'so-1', orderNumber: 'SO-1', externalOrderNumber: null, status: 'CANCELLED', accountingInvoiceId: null, revenueDeferralBasis: 'INVOICE',
      unearnedRevenueAmount: '400', revenueDeferralUnwoundAmount: '400', revenueDeferralUnwindOwedAt: new Date(), revenueDeferralUnwindReason: 'INVOICE_DELETED',
      inventoryAllocatedDate: new Date(), allocationBatchAmount: '40', allocationDebitStanding: 'CONFIRMED_POSTED', allocationReversalAmount: null,
      shipments: [], refunds: [], allocationShipmentRelief: [], allocationRefundRelief: [], ...over,
    } as never],
  }).filter((f) => f.code === 'invoice_basis_allocation_stranded')
  assert.equal(codes({}).length, 1, 'open A2 debit on a cancelled, invoice-gone order')
  assert.equal(codes({ allocationReversalAmount: '40' }).length, 0, 'reversed')
  assert.equal(codes({ allocationReversalAmount: '40', allocationRefundRelief: [{ allocatedReliefAmount: '10' }] }).length, 1, 'over-relieved: a NEGATIVE open balance is flagged too')
  assert.equal(codes({ allocationReversalAmount: '30', allocationRefundRelief: [{ allocatedReliefAmount: '10' }] }).length, 0, 'reversal plus refund relief exactly cover the debit')
  // o3d-04dyj R3-4: a NOT cancelled order whose deferral is UNWOUND is reported too (a partly shipped voided order cannot be cancelled).
  assert.equal(codes({ status: 'ALLOCATED' }).length, 1, 'not cancelled but unwound: reported, with the relief-aware figure')
  assert.equal(codes({ status: 'SHIPPED', shipments: [], allocationShipmentRelief: [{ allocatedReliefAmount: '40' }] }).length, 0, 'every unit shipped: nothing open')
  assert.equal(codes({ status: 'ALLOCATED', revenueDeferralUnwoundAmount: null, revenueDeferralUnwindOwedAt: new Date() }).length, 0, 'owed but not yet unwound: the batch will reverse it with the unwind or the order still ships')
  assert.equal(codes({ status: 'CANCELLED', revenueDeferralUnwoundAmount: null, revenueDeferralUnwindOwedAt: new Date() }).length, 0, 'CANCELLED, unwind still owed: the nightly unwind reverses the debit, a finding would invite a double credit')
  assert.equal(codes({ status: 'CANCELLED', revenueDeferralUnwoundAmount: '400', revenueDeferralUnwindOwedAt: new Date() }).length, 1, 'once unwound and the debit still stands, it is reported')
  assert.equal(codes({ accountingInvoiceId: 'INV-1', revenueDeferralUnwoundAmount: null, revenueDeferralUnwindOwedAt: null }).length, 0, 'invoice still standing: the refund owns it')
  assert.equal(codes({ revenueDeferralBasis: 'PAID' }).length, 0)
})

test('stranded-Allocated: a still-owed unwind holds the finding back only for the window, and only for an OPEN debit', async () => {
  const { evaluateAccountingInvariantRows, UNWIND_OWED_SUPPRESSION_DAYS } = await import('@/lib/domain/accounting/invariants')
  const now = new Date('2026-12-01T12:00:00Z')
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000)
  const findings = (over: Record<string, unknown>) => evaluateAccountingInvariantRows({
    salesOrders: [], postedShipments: [], syncLogs: [], unresolvedAllocationBasisRefunds: [], reversalNeverRecordedRefunds: [],
    strandedInvoiceBasisDeferrals: [{
      id: 'so-1', orderNumber: 'SO-1', externalOrderNumber: null, status: 'CANCELLED', accountingInvoiceId: null, revenueDeferralBasis: 'INVOICE',
      unearnedRevenueAmount: '400', revenueDeferralUnwoundAmount: null, revenueDeferralUnwindOwedAt: daysAgo(1), revenueDeferralUnwindReason: 'INVOICE_DELETED',
      inventoryAllocatedDate: new Date(), allocationBatchAmount: '40', allocationDebitStanding: 'CONFIRMED_POSTED', allocationReversalAmount: null,
      shipments: [], refunds: [], allocationShipmentRelief: [], allocationRefundRelief: [], ...over,
    } as never],
  }, { now }).filter((f) => f.code === 'invoice_basis_allocation_stranded')
  assert.equal(UNWIND_OWED_SUPPRESSION_DAYS, 3)
  assert.equal(findings({}).length, 0, 'owed one day: the nightly unwind will reverse it')
  assert.equal(findings({ revenueDeferralUnwindOwedAt: daysAgo(3) }).length, 0, 'exactly at the window: still quiet')
  const overdue = findings({ revenueDeferralUnwindOwedAt: daysAgo(4) })
  assert.equal(overdue.length, 1, 'owed past the window: the unwind is failing, so the debit is reported again')
  assert.equal(overdue[0].severity, 'warning')
  assert.match(overdue[0].message, /unwind for this order has been owed since/)
  assert.match(overdue[0].message, /the Group A1 unwind error on the daily-sync result names it/)
  assert.match(overdue[0].message, /do NOT post DR Inventory \/ CR Allocated Inventory by hand/)
  assert.match(overdue[0].message, /the nightly unwind reverses this debit itself and is the only path for it/)
  assert.match(overdue[0].message, /allocation_reversal_\* record/, 'the usual causes are named')
  assert.match(overdue[0].message, /owed since 2026-11-27 /, 'the date is the business day (London), not a raw UTC slice')
  assert.doesNotMatch(overdue[0].message, /only once you have confirmed|Nothing will relieve it|no refund is involved/)
  assert.doesNotMatch(overdue[0].message, /\bwait for it\b/, 'not re-invoiced: no refund clause')
  const reinvoicedOverdue = findings({ revenueDeferralUnwindOwedAt: daysAgo(4), accountingInvoiceId: 'INV-2' })
  assert.match(reinvoicedOverdue[0].message, /refund \(credit note\) of its new live invoice also relieves the debit: if one is coming, wait for it/, 'the re-invoiced clause is kept on the overdue branch')
  // The window boundary: 3 days + 1 ms is overdue, exactly 3 days is not.
  assert.equal(findings({ revenueDeferralUnwindOwedAt: new Date(daysAgo(3).getTime() - 1) }).length, 1, '3 days + 1 ms: reported')
  assert.equal(findings({ revenueDeferralUnwindOwedAt: daysAgo(3) }).length, 0, 'exactly 3 days: quiet')
  // LOW-1: an over-credit (negative open) is never something the unwind reverses: it always reports, however fresh the owed stamp.
  const overCredit = findings({ allocationReversalAmount: '60' })
  assert.equal(overCredit.length, 1, 'over-credited while the unwind is owed: still reported')
  assert.equal(overCredit[0].severity, 'critical')
  assert.match(overCredit[0].message, /MORE has been credited out of Allocated Inventory/)
})

test('o3d-04dyj MED-5: the stranded-Allocated hand-post wording is safe for a not-cancelled or re-invoiced order', async () => {
  const { evaluateAccountingInvariantRows } = await import('@/lib/domain/accounting/invariants')
  const message = (over: Record<string, unknown>) => evaluateAccountingInvariantRows({
    salesOrders: [], postedShipments: [], syncLogs: [], unresolvedAllocationBasisRefunds: [], reversalNeverRecordedRefunds: [],
    strandedInvoiceBasisDeferrals: [{
      id: 'so-1', orderNumber: 'SO-1', externalOrderNumber: null, status: 'CANCELLED', accountingInvoiceId: null, revenueDeferralBasis: 'INVOICE',
      unearnedRevenueAmount: '400', revenueDeferralUnwoundAmount: '400', revenueDeferralUnwindOwedAt: new Date(), revenueDeferralUnwindReason: 'INVOICE_DELETED',
      inventoryAllocatedDate: new Date(), allocationBatchAmount: '40', allocationDebitStanding: 'CONFIRMED_POSTED', allocationReversalAmount: null,
      shipments: [], refunds: [], allocationShipmentRelief: [], allocationRefundRelief: [], ...over,
    } as never],
  }).filter((f) => f.code === 'invoice_basis_allocation_stranded').map((f) => f.message)[0] ?? ''
  const cancelled = message({})
  assert.match(cancelled, /retries the Allocated reversal for this order every night/)
  assert.match(cancelled, /Do NOT post DR Inventory \/ CR Allocated Inventory by hand/)
  assert.match(cancelled, /no refund is involved, as there is no invoice left to credit/)
  const partly = message({ status: 'ALLOCATED' })
  assert.match(partly, /do NOT post anything/, 'it may still ship: a hand-posted reversal would credit it twice')
  // HIGH-2: the way out for units that will never ship is the order's own Cancel / Close without refund, never a hand-post.
  assert.match(partly, /Cancel the order \(or Close it without a refund if it is partly shipped\): that reverses the open debit automatically/)
  assert.match(partly, /Do NOT post DR Inventory \/ CR Allocated Inventory by hand/)
  assert.doesNotMatch(partly, /Only if the units will never ship|Nothing will relieve it/)
  const reinvoiced = message({ status: 'ALLOCATED', accountingInvoiceId: 'INV-2' })
  assert.doesNotMatch(reinvoiced, /no invoice left to credit/, 'a re-invoiced order has a live invoice again')
  assert.doesNotMatch(reinvoiced, /no refund is involved/)
  // LOW-D: a re-invoiced order's debit is relieved by a refund or cancel of the new live invoice.
  assert.match(reinvoiced, /refund \(credit note\) of its new live invoice also relieves the debit: if one is coming, wait for it/)
  assert.doesNotMatch(reinvoiced, /or cancel/)
  const reinvoicedCancelled = message({ accountingInvoiceId: 'INV-2' })
  assert.match(reinvoicedCancelled, /refund \(credit note\) of its new live invoice also relieves the debit: if one is coming, wait for it/)
  assert.doesNotMatch(reinvoicedCancelled, /or cancel/)
  assert.doesNotMatch(reinvoicedCancelled, /Otherwise post DR Inventory/)
  assert.doesNotMatch(reinvoicedCancelled, /Nothing will relieve it/)
})

test('o3d-04dyj: the open deferral can be reckoned as if never unwound (what a re-deferral restores)', () => {
  const base = { unearnedRevenueAmount: '400', revenueDeferralUnwoundAmount: '300', shipments: [{ shipmentJournalDate: new Date(), revenueRecognizedAmount: '100' }], refunds: [] }
  assert.equal((openInvoiceBasisDeferral(base) as { open: { toFixed(n: number): string } }).open.toFixed(2), '0.00')
  assert.equal((openInvoiceBasisDeferral(base, { ignoreUnwind: true }) as { open: { toFixed(n: number): string } }).open.toFixed(2), '300.00')
  // A shipment journaled while unwound that stamped its share lowers the figure that goes back.
  const withHeld = { ...base, shipments: [...base.shipments, { shipmentJournalDate: new Date(), revenueRecognizedAmount: '100' }] }
  assert.equal((openInvoiceBasisDeferral(withHeld, { ignoreUnwind: true }) as { open: { toFixed(n: number): string } }).open.toFixed(2), '200.00')
})

function fakeClient(options: { orders: Array<{ id: string; accountingInvoiceId: string | null; revenueDeferralUnwindOwedAt?: Date | null }>; rows: Array<Record<string, unknown>>; failOrders?: boolean }) {
  const seen: Array<Record<string, unknown>> = []
  return {
    seen,
    client: {
      salesOrder: {
        findMany: async (args: { where?: Record<string, unknown>; take?: number; cursor?: { id: string }; skip?: number }) => {
          seen.push(args as never)
          if (options.failOrders) throw new Error('boom')
          const ids = (args.where?.id as { in?: string[] } | undefined)?.in
          let list = [...options.orders].sort((a, b) => (a.id < b.id ? -1 : 1))
          if (ids) list = list.filter((order) => ids.includes(order.id))
          if (args.cursor) list = list.slice(list.findIndex((order) => order.id === args.cursor?.id) + (args.skip ?? 0))
          return list.slice(0, args.take ?? list.length).map((order) => ({ revenueDeferralUnwindOwedAt: null, totalBase: 1, taxBase: 0, orderNumber: null, externalOrderNumber: null, ...order }))
        },
      },
      accountingSyncLog: {
        findMany: async (args: { where?: { referenceId?: { in?: string[] } } }) => options.rows.filter((row) => (args.where?.referenceId?.in ?? []).includes(row.referenceId as string)),
      },
    } as never,
  }
}
const proofRow = (orderId: string) => ({
  type: 'SALES_INVOICE', referenceId: orderId, externalTransactionId: `INV-${orderId}`, status: 'SYNCED', settlementBasis: null, abandonedBeforeRemoteCall: false,
  syncedAt: new Date('2026-12-05T10:00:00.000Z'), payload: { _postingMode: 'submitted', date: '2026-12-04' },
})

test('o3d-04dyj R3-2: re-deferral candidates are scanned past the first unproven ones, in pages, until the limit is proven', async () => {
  // 1200 unwound orders not yet re-invoiced (ids a000..), then three that are. A fixed window of the first 500 by id would starve them.
  const unproven = Array.from({ length: 1200 }, (_, i) => ({ id: `a${String(i).padStart(4, '0')}`, accountingInvoiceId: `X${i}` }))
  const late = ['z1', 'z2', 'z3'].map((id) => ({ id, accountingInvoiceId: `INV-${id}` }))
  const { client, seen } = fakeClient({ orders: [...unproven, ...late], rows: late.map((order) => proofRow(order.id)) })
  const proven = await findProvenRedeferrals(client, new Date('2026-12-01T00:00:00.000Z'), 2)
  assert.deepEqual([...proven.keys()], ['z1', 'z2'], 'the limit bounds the result, in id order')
  assert.ok(seen.length >= 3, 'it paged')
  assert.equal((await findProvenRedeferrals(client, new Date('2026-12-01T00:00:00.000Z'), 10)).size, 3)
  // Proved from the later of switch-on and the instant the unwind was owed.
  const owedLater = fakeClient({ orders: [{ ...late[0], revenueDeferralUnwindOwedAt: new Date('2026-12-06T00:00:00.000Z') }], rows: [proofRow('z1')] })
  assert.equal((await findProvenRedeferrals(owedLater.client, new Date('2026-12-01T00:00:00.000Z'), 5)).size, 0, 'an invoice synced before the unwind was owed is the old one')
})

test('o3d-04dyj R2-4: the preview read lists EVERY proven order (no silent slice) and a failure is returned, not thrown', async () => {
  const orders = Array.from({ length: 1500 }, (_, i) => ({ id: `o${String(i).padStart(5, '0')}`, accountingInvoiceId: `INV-o${String(i).padStart(5, '0')}` }))
  const { client } = fakeClient({ orders, rows: orders.map((order) => proofRow(order.id)) })
  const result = await readUnpaidInvoiceBasisPreviewOrders(client, new Date('2026-12-01T00:00:00.000Z'))
  assert.equal(result.error, null)
  assert.equal(result.rows.length, 1500)
  const failed = await readUnpaidInvoiceBasisPreviewOrders(fakeClient({ orders: [], rows: [], failOrders: true }).client, new Date())
  assert.equal(failed.rows.length, 0)
  assert.match(failed.error ?? '', /could not be read/)
})

test('o3d-04dyj R2-5: the candidate read starts from the unpaid ORDERS touched since switch-on, never from every invoice row since', async () => {
  const { client, seen } = fakeClient({ orders: [{ id: 'u1', accountingInvoiceId: 'INV-u1' }], rows: [proofRow('u1')] })
  const proofs = await findProvenInvoiceBasisCandidates(client, new Date('2026-12-01T00:00:00.000Z'))
  assert.deepEqual([...proofs.keys()], ['u1'])
  const where = seen[0].where as Record<string, unknown>
  assert.equal(where.paidAt, null, 'unpaid only')
  assert.ok((where.updatedAt as { gte: Date }).gte instanceof Date, 'bounded by time')
})

test('the unwind refusal errors say the unwind also owes the Allocated reversal and that it is never posted by hand (CANCELLED order only)', async () => {
  const { unwindRefusalAllocatedDebitNote } = await import('@/lib/domain/accounting/invoice-basis-deferral')
  const cancelled = unwindRefusalAllocatedDebitNote({ status: 'CANCELLED' })
  assert.match(cancelled, /this order is cancelled, so the nightly unwind reverses any of its Allocated Inventory debit that is still open/)
  assert.match(cancelled, /do NOT post that reversal by hand/)
  assert.doesNotMatch(cancelled, /DR Allocated Inventory|CR Inventory|also stays standing/, 'no DR/CR pair an operator could read as the entry to post, and no unconditional "stays standing"')
  assert.equal(unwindRefusalAllocatedDebitNote({ status: 'ALLOCATED' }), '')
})

test('o3d-9su94: stranded-Allocated counts an order only when its A2 journal is CONFIRMED_POSTED; shadowed A2 orders are excluded and COUNTED', async () => {
  const { evaluateAccountingInvariantRows } = await import('@/lib/domain/accounting/invariants')
  const order = (id: string, standing: 'CONFIRMED_POSTED' | 'NOT_POSTED' | undefined) => ({
    id, orderNumber: `SO-${id}`, externalOrderNumber: null, status: 'CANCELLED', accountingInvoiceId: null, revenueDeferralBasis: 'INVOICE',
    unearnedRevenueAmount: '400', revenueDeferralUnwoundAmount: '400', revenueDeferralUnwindOwedAt: new Date(), revenueDeferralUnwindReason: 'INVOICE_DELETED',
    inventoryAllocatedDate: new Date(), allocationBatchAmount: '40', allocationReversalAmount: null,
    ...(standing ? { allocationDebitStanding: standing } : {}),
    shipments: [], refunds: [], allocationShipmentRelief: [], allocationRefundRelief: [],
  })
  const run = (orders: ReturnType<typeof order>[]) => evaluateAccountingInvariantRows({
    salesOrders: [], postedShipments: [], syncLogs: [], unresolvedAllocationBasisRefunds: [], reversalNeverRecordedRefunds: [],
    strandedInvoiceBasisDeferrals: orders as never,
  })
  const stranded = (orders: ReturnType<typeof order>[]) => run(orders).filter((f) => f.code === 'invoice_basis_allocation_stranded')
  const excluded = (orders: ReturnType<typeof order>[]) => run(orders).filter((f) => f.code === 'invoice_basis_allocation_unposted_excluded')

  // Shadowed A2 only: nothing stranded, and the exclusion is stated.
  assert.equal(stranded([order('shadow', 'NOT_POSTED')]).length, 0, 'a held (shadow) A2 debit never reached the ledger')
  const note = excluded([order('shadow', 'NOT_POSTED')])
  assert.equal(note.length, 1)
  assert.equal(note[0].severity, 'info')
  assert.match(note[0].message, /1 cancelled or unwound order\(s\)/)
  assert.match(note[0].message, /SO-shadow/)
  assert.equal((note[0].details as { excludedOrders: number }).excludedOrders, 1)

  // Confirmed A2: still reported, and no exclusion note.
  assert.equal(stranded([order('posted', 'CONFIRMED_POSTED')]).length, 1)
  assert.equal(excluded([order('posted', 'CONFIRMED_POSTED')]).length, 0)

  // Mixed: only the confirmed one is reported; the shadowed one is counted.
  const mixed = [order('posted', 'CONFIRMED_POSTED'), order('shadow', 'NOT_POSTED'), order('shadow2', 'NOT_POSTED')]
  assert.deepEqual(stranded(mixed).map((f) => f.orderId), ['posted'])
  assert.equal((excluded(mixed)[0].details as { excludedOrders: number }).excludedOrders, 2)

  // A row the loader did not stamp is not proved: excluded, not counted as a debit.
  assert.equal(stranded([order('unstamped', undefined)]).length, 0)
})
