import { WAITING_REFUND_JOURNAL_UNSETTLED } from '@/lib/domain/sales/waiting-refund-text'
import { Prisma } from '@/app/generated/prisma/client'
import assert from 'node:assert/strict'
import test from 'node:test'

import { SHADOWED_OBLIGATION_WHERE, ledgerStanding } from '@/lib/domain/accounting/ledger-standing'
import { OPERATOR_CLOSED_PRE_CUTOFF_WHERE } from '@/lib/domain/accounting/pre-cutoff-closed-row'
import {
  collectAccountingInvariantRows,
  STRANDED_DEFERRAL_PAGE,
  evaluateAccountingInvariantRows,
  emptyAllocationDebitPassTally,
  tallyAllocationDebitPasses,
  type AllocationDebitPassCheckRow,
  type AccountingInvariantRows,
} from '@/lib/domain/accounting/invariants'
import {
  REVERSAL_STAGING_NOT_STAGED,
  REVERSAL_STAGING_STAGED,
} from '@/lib/domain/sales/refund-reversal-record'

const A1_DATE = new Date('2026-01-01T10:00:00.000Z')
const A2_DATE = new Date('2026-01-01T11:00:00.000Z')
const B_DATE = new Date('2026-01-02T10:00:00.000Z')

function cleanRows(): AccountingInvariantRows {
  return {
    salesOrders: [{
      id: 'order-1',
      orderNumber: 'SO-1',
      externalOrderNumber: null,
      status: 'SHIPPED',
      revenueDeferredDate: A1_DATE,
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: A2_DATE,
      allocationBatchAmount: 30,
      shipments: [{
        id: 'shipment-1',
        status: 'SHIPPED',
        shipmentJournalDate: B_DATE,
        revenueRecognizedAmount: 100,
        cogsBatchAmount: 30,
      }],
      refunds: [{
        id: 'refund-1',
        creditNoteNumber: 'CN-1',
        accountingCreditNoteId: 'xero-credit-note-1',
        totalBase: 10,
        accountingRetryRequired: false,
        accountingWarning: null,
        accountingRetrySyncs: null,
      }],
    }],
    postedShipments: [{
      id: 'shipment-1',
      orderId: 'order-1',
      status: 'SHIPPED',
      shipmentJournalDate: B_DATE,
      revenueRecognizedAmount: 100,
      cogsBatchAmount: 30,
      order: {
        id: 'order-1',
        orderNumber: 'SO-1',
        status: 'SHIPPED',
        revenueDeferredDate: A1_DATE,
        inventoryAllocatedDate: A2_DATE,
      },
    }],
    syncLogs: [
      {
        id: 'daily-a1',
        connector: 'xero',
        type: 'DAILY_BATCH_REVENUE_DEFERRAL',
        status: 'SYNCED',
        referenceType: 'DailyBatch',
        referenceId: 'A1-2026-01-01',
        externalTransactionId: 'journal-a1',
        payload: { date: '2026-01-01' },
        errorMessage: null,
        retryCount: 0,
        createdAt: A1_DATE,
        syncedAt: A1_DATE, settlementBasis: null, abandonedBeforeRemoteCall: null,
      },
      {
        id: 'daily-a2',
        connector: 'xero',
        type: 'DAILY_BATCH_INVENTORY_ALLOC',
        status: 'SYNCED',
        referenceType: 'DailyBatch',
        referenceId: 'A2-2026-01-01',
        externalTransactionId: 'journal-a2',
        payload: { date: '2026-01-01' },
        errorMessage: null,
        retryCount: 0,
        createdAt: A2_DATE,
        syncedAt: A2_DATE, settlementBasis: null, abandonedBeforeRemoteCall: null,
      },
      {
        id: 'daily-b',
        connector: 'xero',
        type: 'DAILY_BATCH_GROUP_B',
        status: 'SYNCED',
        referenceType: 'DailyBatch',
        referenceId: 'B-2026-01-02',
        externalTransactionId: 'journal-b',
        payload: { date: '2026-01-02' },
        errorMessage: null,
        retryCount: 0,
        createdAt: B_DATE,
        syncedAt: B_DATE, settlementBasis: null, abandonedBeforeRemoteCall: null,
      },
      {
        id: 'credit-note',
        connector: 'xero',
        type: 'CREDIT_NOTE',
        status: 'SYNCED',
        referenceType: 'SalesOrderRefund',
        referenceId: 'refund-1',
        externalTransactionId: 'credit-note-1',
        payload: { _idempotencyKey: 'cn1' },
        errorMessage: null,
        retryCount: 0,
        createdAt: B_DATE,
        syncedAt: B_DATE, settlementBasis: null, abandonedBeforeRemoteCall: null,
      },
      {
        id: 'cogs-reversal',
        connector: 'xero',
        type: 'COGS_REVERSAL',
        status: 'SYNCED',
        referenceType: 'SalesOrderRefund',
        referenceId: 'refund-1',
        externalTransactionId: 'journal-refund-1',
        payload: { _idempotencyKey: 'rv1' },
        errorMessage: null,
        retryCount: 0,
        createdAt: B_DATE,
        syncedAt: B_DATE, settlementBasis: null, abandonedBeforeRemoteCall: null,
      },
    ],
    // o3d-o97 r4: the refusals arrive as their OWN row set, loaded by a query with none of the
    // filters the sales-order query carries — that is the whole point of the field existing.
    unresolvedAllocationBasisRefunds: [],
    // o3d-2sm1: same reasoning — the "staged and never recorded" refunds are their own row set.
    reversalNeverRecordedRefunds: [],
  }
}

test('clean accounting rows produce no findings', () => {
  assert.deepEqual(evaluateAccountingInvariantRows(cleanRows()), [])
})

test('digest-suffixed daily-batch logs satisfy the bare-key sync-evidence check (scjz.37)', () => {
  const rows = cleanRows()
  // Live Xero daily-batch posting stamps `<group>-<date>-<8 hex>`; the invariant
  // expects the bare `<group>-<date>`. The digest-suffixed log must still count as
  // evidence — no shipment_posted_without_sync_evidence false-positive.
  rows.syncLogs = rows.syncLogs.map((log) =>
    log.type === 'DAILY_BATCH_GROUP_B'
      ? { ...log, referenceId: 'B-2026-01-02-abcd1234' }
      : log.type === 'DAILY_BATCH_REVENUE_DEFERRAL'
        ? { ...log, referenceId: 'A1-2026-01-01-deadbeef' }
        : log.type === 'DAILY_BATCH_INVENTORY_ALLOC'
          ? { ...log, referenceId: 'A2-2026-01-01-0badf00d' }
          : log,
  )

  const codes = evaluateAccountingInvariantRows(rows).map((f) => f.code)
  assert.ok(!codes.includes('shipment_posted_without_sync_evidence'),
    'digest-suffixed Group-B log should satisfy the sync-evidence check')
})

test('[o3d-1e7sl D5] the Group-B evidence check and the operator-asserted report, one batch log per standing', () => {
  // EXISTENCE (D2): the shipment is "evidenced" iff its batch log holds the work slot (PENDING / PROCESSING /
  // SYNCED) - an operator-typed SYNCED log counts, and is REPORTED once as `accounting_sync_evidence_operator_asserted`
  // (info) so the claim is never silent. A FAILED row, an asserted-not-posted CANCELLED row and a proven-unsent
  // one are not evidence of a posting at all.
  type Case = { name: string; standing: string; over: Record<string, unknown>; evidenced: boolean; reported: boolean }
  const cases: Case[] = [
    { name: 'CONFIRMED_POSTED', standing: 'CONFIRMED_POSTED', over: {}, evidenced: true, reported: false },
    { name: 'ASSERTED_POSTED', standing: 'ASSERTED_POSTED', over: { settlementBasis: 'OPERATOR_ASSERTION' }, evidenced: true, reported: true },
    { name: 'LIVE_WORK (PENDING)', standing: 'LIVE_WORK', over: { status: 'PENDING', externalTransactionId: null }, evidenced: true, reported: false },
    { name: 'UNKNOWN (FAILED)', standing: 'UNKNOWN', over: { status: 'FAILED', externalTransactionId: null }, evidenced: false, reported: false },
    { name: 'ASSERTED_NOT_POSTED', standing: 'ASSERTED_NOT_POSTED', over: { status: 'CANCELLED', externalTransactionId: null, settlementBasis: 'OPERATOR_ASSERTION' }, evidenced: false, reported: false },
    // CLOSED BY AN OPERATOR through the pre-cut-off exit (proven never sent): the same standing as the row above it, and explained like a shadow.
    { name: 'OPERATOR-CLOSED PRE-CUTOFF', standing: 'ASSERTED_NOT_POSTED', over: { status: 'CANCELLED', externalTransactionId: null, settlementBasis: 'OPERATOR_ASSERTION', abandonedBeforeRemoteCall: true }, evidenced: true, reported: false },
    { name: 'PROVEN_NOT_POSTED', standing: 'PROVEN_NOT_POSTED', over: { status: 'CANCELLED', externalTransactionId: null, abandonedBeforeRemoteCall: true }, evidenced: false, reported: false },
    // THE PRODUCER-SIDE HOLD'S SHADOW: the same standing as the row above and the opposite answer. The batch was shadowed,
    // not lost: the shadow is the record that the obligation was seen and deliberately not produced, so the shipment is
    // not "posted with nothing behind it". The two rows differ only in settlementBasis, which isolates the rule.
    { name: 'SHADOW (HELD_SHADOW)', standing: 'SHADOW_NOT_SENT_BY_IMS', over: { status: 'CANCELLED', externalTransactionId: null, settlementBasis: 'HELD_SHADOW', abandonedBeforeRemoteCall: true }, evidenced: true, reported: false },
  ]
  let reported = 0
  for (const c of cases) {
    const rows = cleanRows()
    rows.syncLogs = rows.syncLogs.map((log) => (log.type === 'DAILY_BATCH_GROUP_B' ? { ...log, ...c.over } : log))
    const group = rows.syncLogs.find((log) => log.type === 'DAILY_BATCH_GROUP_B')!
    const standing = ledgerStanding({
      status: String(group.status), externalTransactionId: group.externalTransactionId,
      settlementBasis: group.settlementBasis, abandonedBeforeRemoteCall: group.abandonedBeforeRemoteCall,
    })
    console.log(`# D5 precondition: ${c.name}: standing ${standing}`)
    assert.equal(standing, c.standing, `fixture is not the standing it names: ${c.name}`)
    const findings = evaluateAccountingInvariantRows(rows)
    const codes = findings.map((f) => f.code)
    assert.equal(!codes.includes('shipment_posted_without_sync_evidence'), c.evidenced, `${c.name}: evidence`)
    const report = findings.filter((f) => f.code === 'accounting_sync_evidence_operator_asserted')
    assert.equal(report.length, c.reported ? 1 : 0, `${c.name}: operator-asserted report`)
    if (c.reported) {
      reported += 1
      assert.equal(report[0]!.severity, 'info')
      assert.equal(report[0]!.syncLogId, group.id)
      assert.match(report[0]!.message, /only on an operator's assertion[\s\S]*did not verify it against the ledger/)
      assert.equal((report[0]!.details as { standing?: string }).standing, 'ASSERTED_POSTED')
    }
  }
  console.log(`# D5 cases: ${cases.length}; reported ${reported}`)
  assert.equal(reported, 1)
})

test('still flags a posted shipment with no Group-B sync evidence at all (scjz.37)', () => {
  const rows = cleanRows()
  rows.syncLogs = rows.syncLogs.filter((log) => log.type !== 'DAILY_BATCH_GROUP_B')

  const codes = evaluateAccountingInvariantRows(rows).map((f) => f.code)
  assert.ok(codes.includes('shipment_posted_without_sync_evidence'),
    'a shipment with no Group-B log must still be flagged')
})

test('flags posted revenue whose payment was reversed with no compensating credit note', () => {
  const rows = cleanRows()
  // Payment reversed (paidAt cleared) on an order with A1 revenue posted, and the
  // refund/credit-note that would compensate it is absent (scjz.72).
  rows.salesOrders[0] = { ...rows.salesOrders[0], paidAt: null, refunds: [] }

  const findings = evaluateAccountingInvariantRows(rows)
  const finding = findings.find((f) => f.code === 'revenue_posted_without_payment')
  assert.ok(finding, 'expected a revenue_posted_without_payment finding')
  assert.equal(finding?.severity, 'critical')
  assert.equal(finding?.orderId, 'order-1')
})

// unpaid-invoice deferral: an order Group A1 deferred from its invoice while unpaid has revenue and no payment by design (an open receivable).
test('does not flag an INVOICE-basis deferral with no payment as revenue posted without payment', () => {
  const rows = cleanRows()
  rows.salesOrders[0] = { ...rows.salesOrders[0], paidAt: null, refunds: [], revenueDeferralBasis: 'INVOICE' }
  const codes = evaluateAccountingInvariantRows(rows).map((f) => f.code)
  assert.ok(!codes.includes('revenue_posted_without_payment'))
  // The PAID basis (and NULL, every deferral made with the switch off) is still checked.
  for (const basis of ['PAID', null]) {
    const paidBasis = cleanRows()
    paidBasis.salesOrders[0] = { ...paidBasis.salesOrders[0], paidAt: null, refunds: [], revenueDeferralBasis: basis }
    assert.ok(evaluateAccountingInvariantRows(paidBasis).some((f) => f.code === 'revenue_posted_without_payment'), String(basis))
  }
})

test('does not flag reversed payment when a credit note fully covers the posted revenue', () => {
  const rows = cleanRows()
  const order = rows.salesOrders[0]
  // paidAt cleared but a credit note covers the full posted revenue (100).
  rows.salesOrders[0] = {
    ...order,
    paidAt: null,
    unearnedRevenueAmount: 100,
    refunds: [{ ...order.refunds[0], totalBase: 100 }],
  }

  const codes = evaluateAccountingInvariantRows(rows).map((f) => f.code)
  assert.ok(!codes.includes('revenue_posted_without_payment'))
})

test('flags reversed payment when the credit note has no durable accounting id (only a local number)', () => {
  const rows = cleanRows()
  const order = rows.salesOrders[0]
  // A credit-note number was generated locally but the credit note never synced
  // (no accountingCreditNoteId) — that is not durable evidence of compensation.
  rows.salesOrders[0] = {
    ...order,
    paidAt: null,
    unearnedRevenueAmount: 100,
    refunds: [{ ...order.refunds[0], creditNoteNumber: 'CN-1', accountingCreditNoteId: null, totalBase: 100 }],
  }

  const codes = evaluateAccountingInvariantRows(rows).map((f) => f.code)
  assert.ok(codes.includes('revenue_posted_without_payment'))
})

test('flags reversed payment when only a partial credit note covers the posted revenue', () => {
  const rows = cleanRows()
  const order = rows.salesOrders[0]
  // Posted revenue 100, but the only credit note covers 10 — the remaining 90 is
  // recognized revenue with no cash, so the finding must NOT be suppressed.
  rows.salesOrders[0] = {
    ...order,
    paidAt: null,
    unearnedRevenueAmount: 100,
    refunds: [{ ...order.refunds[0], totalBase: 10 }],
  }

  const codes = evaluateAccountingInvariantRows(rows).map((f) => f.code)
  assert.ok(codes.includes('revenue_posted_without_payment'))
})

// Held by the parallel run: a shadowed batch stamps the order, and a shadowed credit note never sets a credit-note id.
function heldRows(durable: string[] | undefined, over: Record<string, unknown> = {}): AccountingInvariantRows {
  const rows = cleanRows()
  rows.salesOrders[0] = {
    ...rows.salesOrders[0],
    paidAt: null,
    refunds: [],
    shipments: [],
    revenueDeferredBatchRef: 'A1-2026-12-01',
    inventoryAllocatedBatchRef: 'A2-2026-12-01',
    allocationBatchPasses: [{ amount: 30, syncLogId: null, connector: 'xero', accountCode: '1', batchRef: 'A2-2026-12-01', at: '2026-12-01T00:00:00.000Z' }],
    ...over,
  }
  rows.postedShipments = []
  rows.syncLogs = []
  if (durable) rows.durablyShadowedBatchRefs = durable
  return rows
}

test('a reversed payment on an order whose every batch is durably shadowed is a held warning, not a critical', () => {
  const finding = evaluateAccountingInvariantRows(heldRows(['A1-2026-12-01', 'A2-2026-12-01'])).find((f) => f.code === 'revenue_posted_without_payment')
  assert.ok(finding, 'still reported')
  assert.equal(finding?.severity, 'warning')
  assert.match(finding?.message ?? '', /held as shadows/)
})

test('the held downgrade needs the durable record for EVERY posting leg', () => {
  for (const durable of [undefined, [], ['A1-2026-12-01'], ['A2-2026-12-01']]) {
    const finding = evaluateAccountingInvariantRows(heldRows(durable)).find((f) => f.code === 'revenue_posted_without_payment')
    assert.equal(finding?.severity, 'critical', JSON.stringify(durable))
  }
  const noRef = evaluateAccountingInvariantRows(heldRows(['A1-2026-12-01', 'A2-2026-12-01'], { revenueDeferredBatchRef: null })).find((f) => f.code === 'revenue_posted_without_payment')
  assert.equal(noRef?.severity, 'critical')
})

test('an EARLIER live A2 pass keeps the finding critical; so does a missing or unreadable pass history', () => {
  const pass = (batchRef: string | null, amount = 30) => ({ amount, syncLogId: null, connector: 'xero', accountCode: '1', batchRef, at: '2026-11-30T00:00:00.000Z' })
  const durable = ['A1-2026-12-01', 'A2-2026-12-01']
  const sev = (over: Record<string, unknown>) => evaluateAccountingInvariantRows(heldRows(durable, over)).find((f) => f.code === 'revenue_posted_without_payment')?.severity
  assert.equal(sev({ allocationBatchPasses: [pass('A2-2026-11-30'), pass('A2-2026-12-01')] }), 'critical')
  assert.equal(sev({ allocationBatchPasses: undefined }), 'critical')
  assert.equal(sev({ allocationBatchPasses: 'garbage' }), 'critical')
  assert.equal(sev({ allocationBatchPasses: [pass(null)] }), 'critical')
  // Every pass shadowed: held.
  const all = evaluateAccountingInvariantRows(heldRows([...durable, 'A2-2026-11-30'], { allocationBatchPasses: [pass('A2-2026-11-30'), pass('A2-2026-12-01')] })).find((f) => f.code === 'revenue_posted_without_payment')
  assert.equal(all?.severity, 'warning')
})

test('an A2 debit kept after the stamp was cleared (allocation reset) still counts as an A2 leg: live pass R1 keeps it critical', () => {
  const pass = (batchRef: string) => ({ amount: 30, syncLogId: null, connector: 'xero', accountCode: '1', batchRef, at: '2026-11-30T00:00:00.000Z' })
  const reset = { inventoryAllocatedDate: null, inventoryAllocatedBatchRef: null, allocationBatchAmount: 30, allocationBatchPasses: [pass('A2-2026-11-30')] }
  const sev = (durable: string[], over: Record<string, unknown>) => evaluateAccountingInvariantRows(heldRows(durable, { ...reset, ...over })).find((f) => f.code === 'revenue_posted_without_payment')?.severity
  // A1 shadowed, R1 not in the durable record (posted live): critical.
  assert.equal(sev(['A1-2026-12-01'], {}), 'critical')
  // History gone but the debit amount kept: unprovable, critical.
  assert.equal(sev(['A1-2026-12-01'], { allocationBatchPasses: null }), 'critical')
  // R1 itself durably shadowed: held.
  assert.equal(sev(['A1-2026-12-01', 'A2-2026-11-30'], {}), 'warning')
})

test('an inventory-costed shipment with a posted journal keeps the finding critical', () => {
  const rows = heldRows(['A1-2026-12-01', 'A2-2026-12-01'])
  const shipment = { id: 's1', status: 'SHIPPED', shipmentJournalDate: B_DATE, revenueRecognizedAmount: 0, cogsBatchAmount: 5, cogsRelievedFromInventoryAt: B_DATE }
  rows.salesOrders[0] = { ...rows.salesOrders[0], shipments: [shipment] }
  assert.equal(evaluateAccountingInvariantRows(rows).find((f) => f.code === 'revenue_posted_without_payment')?.severity, 'critical')
})

test('a shipment journal resting on the order keeps the finding critical even when the batches are shadowed', () => {
  const rows = cleanRows()
  rows.salesOrders[0] = { ...rows.salesOrders[0], paidAt: null, refunds: [], revenueDeferredBatchRef: 'A1-2026-12-01', inventoryAllocatedBatchRef: 'A2-2026-12-01' }
  rows.durablyShadowedBatchRefs = ['A1-2026-12-01', 'A2-2026-12-01']
  const finding = evaluateAccountingInvariantRows(rows).find((f) => f.code === 'revenue_posted_without_payment')
  assert.equal(finding?.severity, 'critical')
})

test('does not flag posted revenue while payment is still present', () => {
  const rows = cleanRows()
  rows.salesOrders[0] = { ...rows.salesOrders[0], paidAt: A1_DATE, refunds: [] }

  const codes = evaluateAccountingInvariantRows(rows).map((f) => f.code)
  assert.ok(!codes.includes('revenue_posted_without_payment'))
})

test('flags a live accounting journal whose debits and credits do not balance', () => {
  const rows = cleanRows()
  rows.syncLogs.push({
    id: 'unbalanced-journal',
    connector: 'xero',
    type: 'COGS_REVERSAL',
    status: 'SYNCED',
    referenceType: 'Shipment',
    referenceId: 'shipment-x',
    externalTransactionId: 'journal-x',
    payload: {
      _idempotencyKey: 'k-x',
      lines: [
        { accountCode: '120', description: 'a', debit: 10 },
        { accountCode: '500', description: 'b', credit: 7 },
      ],
    },
    errorMessage: null,
    retryCount: 0,
    createdAt: B_DATE,
    syncedAt: B_DATE, settlementBasis: null, abandonedBeforeRemoteCall: null,
  })

  const finding = evaluateAccountingInvariantRows(rows).find((f) => f.code === 'accounting_sync_journal_unbalanced')
  assert.ok(finding, 'expected an unbalanced-journal finding')
  assert.equal(finding?.severity, 'critical')
  assert.deepEqual([(finding?.details as { debit: number }).debit, (finding?.details as { credit: number }).credit], [10, 7])
})

test('does not flag a balanced journal or a non-journal metadata payload', () => {
  const rows = cleanRows()
  rows.syncLogs.push(
    {
      id: 'balanced-journal',
      connector: 'xero',
      type: 'COGS_REVERSAL',
      status: 'SYNCED',
      referenceType: 'Shipment',
      referenceId: 'shipment-y',
      externalTransactionId: 'journal-y',
      payload: {
        _idempotencyKey: 'k-y',
        lines: [
          { accountCode: '120', description: 'a', debit: 10 },
          { accountCode: '500', description: 'b', credit: 10 },
        ],
      },
      errorMessage: null,
      retryCount: 0,
      createdAt: B_DATE,
      syncedAt: B_DATE, settlementBasis: null, abandonedBeforeRemoteCall: null,
    },
  )

  const codes = evaluateAccountingInvariantRows(rows).map((f) => f.code)
  assert.ok(!codes.includes('accounting_sync_journal_unbalanced'))
})

test('does not balance-check a failed (unposted) journal', () => {
  const rows = cleanRows()
  rows.syncLogs.push({
    id: 'failed-unbalanced',
    connector: 'xero',
    type: 'COGS_REVERSAL',
    status: 'FAILED',
    referenceType: 'Shipment',
    referenceId: 'shipment-z',
    externalTransactionId: null,
    payload: {
      _idempotencyKey: 'k-z',
      lines: [
        { accountCode: '120', description: 'a', debit: 10 },
        { accountCode: '500', description: 'b', credit: 1 },
      ],
    },
    errorMessage: 'boom',
    retryCount: 1,
    createdAt: B_DATE,
    syncedAt: null, settlementBasis: null, abandonedBeforeRemoteCall: null,
  })

  const codes = evaluateAccountingInvariantRows(rows).map((f) => f.code)
  assert.ok(!codes.includes('accounting_sync_journal_unbalanced'))
})

test('posted shipments require live Group B sync evidence and batch amounts', () => {
  const rows = cleanRows()
  rows.postedShipments[0] = {
    ...rows.postedShipments[0],
    revenueRecognizedAmount: null,
    cogsBatchAmount: null,
  }
  rows.syncLogs = rows.syncLogs.filter((log) => log.type !== 'DAILY_BATCH_GROUP_B')

  const codes = evaluateAccountingInvariantRows(rows).map((finding) => finding.code)

  assert.ok(codes.includes('shipment_posted_without_sync_evidence'))
  assert.ok(codes.includes('shipment_posted_missing_revenue_amount'))
  assert.ok(codes.includes('shipment_posted_missing_cogs_amount'))
})

test('posted shipment amount checks report revenue and COGS gaps independently', () => {
  const revenueOnly = cleanRows()
  revenueOnly.postedShipments[0] = {
    ...revenueOnly.postedShipments[0],
    cogsBatchAmount: null,
  }
  const revenueOnlyCodes = evaluateAccountingInvariantRows(revenueOnly).map((finding) => finding.code)

  assert.equal(revenueOnlyCodes.includes('shipment_posted_missing_revenue_amount'), false)
  assert.ok(revenueOnlyCodes.includes('shipment_posted_missing_cogs_amount'))

  const cogsOnly = cleanRows()
  cogsOnly.postedShipments[0] = {
    ...cogsOnly.postedShipments[0],
    revenueRecognizedAmount: null,
  }
  const cogsOnlyCodes = evaluateAccountingInvariantRows(cogsOnly).map((finding) => finding.code)

  assert.ok(cogsOnlyCodes.includes('shipment_posted_missing_revenue_amount'))
  assert.equal(cogsOnlyCodes.includes('shipment_posted_missing_cogs_amount'), false)
})

test('a shipment costed straight from Inventory with no revenue is excused only when the deferral mark was already cleared', () => {
  const reported = (refunds: Array<{ createdAt: string; unearnedReversedAmount: number | null; unearnedReversalParkedAmount: number | null }>, order: Record<string, unknown> = {}) => {
    const rows = cleanRows()
    const shipment = rows.postedShipments[0]
    rows.postedShipments[0] = {
      ...shipment,
      revenueRecognizedAmount: 0,
      cogsRelievedFromInventoryAt: '2026-05-08T12:00:00Z',
      order: { ...shipment.order, revenueDeferredDate: null, unearnedRevenueAmount: 100, refunds, ...order },
    }
    return evaluateAccountingInvariantRows(rows).some((finding) => finding.code === 'shipment_posted_missing_revenue_amount')
  }
  const before = '2026-05-07T12:00:00Z'
  const after = '2026-05-09T12:00:00Z'
  assert.equal(reported([{ createdAt: before, unearnedReversedAmount: 100, unearnedReversalParkedAmount: null }]), false, 'costed after the full refund')
  assert.equal(reported([{ createdAt: before, unearnedReversedAmount: 0, unearnedReversalParkedAmount: 100 }]), false, 'costed after a full refund whose reversal is parked')
  assert.equal(reported([{ createdAt: after, unearnedReversedAmount: 100, unearnedReversalParkedAmount: null }]), true, 'costed before payment, refunded in full later')
  assert.equal(reported([{ createdAt: before, unearnedReversedAmount: 0, unearnedReversalParkedAmount: null }, { createdAt: after, unearnedReversedAmount: 100, unearnedReversalParkedAmount: null }]), true, 'an early partial refund took nothing back: the order was not deferred yet')
  assert.equal(reported([]), true, 'no refund on record')
  assert.equal(reported([{ createdAt: before, unearnedReversedAmount: 40, unearnedReversalParkedAmount: null }], { revenueDeferredDate: A1_DATE }), true, 'the mark still stands')
})

test('A1 and A2 stages require live daily batch sync evidence', () => {
  const rows = cleanRows()
  rows.syncLogs = rows.syncLogs.filter((log) => (
    log.type !== 'DAILY_BATCH_REVENUE_DEFERRAL' &&
    log.type !== 'DAILY_BATCH_INVENTORY_ALLOC'
  ))

  const codes = evaluateAccountingInvariantRows(rows).map((finding) => finding.code)

  assert.ok(codes.includes('sales_order_revenue_deferral_without_sync_evidence'))
  assert.ok(codes.includes('sales_order_inventory_allocation_without_sync_evidence'))
})

test('sync logs report missing reference metadata, missing idempotency keys, and failed entries', () => {
  const rows = cleanRows()
  rows.syncLogs.push(
    {
      id: 'missing-ref',
      connector: 'xero',
      type: 'CREDIT_NOTE',
      status: 'PENDING',
      referenceType: '',
      referenceId: '',
      externalTransactionId: null,
      payload: { _idempotencyKey: 'missing-ref' },
      errorMessage: null,
      retryCount: 0,
      createdAt: B_DATE,
      syncedAt: null, settlementBasis: null, abandonedBeforeRemoteCall: null,
    },
    {
      id: 'missing-idempotency',
      connector: 'xero',
      type: 'PURCHASE_INVOICE',
      status: 'PENDING',
      referenceType: 'PurchaseOrder',
      referenceId: 'po-1',
      externalTransactionId: null,
      payload: {},
      errorMessage: null,
      retryCount: 0,
      createdAt: B_DATE,
      syncedAt: null, settlementBasis: null, abandonedBeforeRemoteCall: null,
    },
    {
      id: 'failed-no-error',
      connector: 'xero',
      type: 'SALES_INVOICE',
      status: 'FAILED',
      referenceType: 'SalesOrder',
      referenceId: 'order-1',
      externalTransactionId: null,
      payload: {},
      errorMessage: '',
      retryCount: 5,
      createdAt: B_DATE,
      syncedAt: null, settlementBasis: null, abandonedBeforeRemoteCall: null,
    },
  )

  const findings = evaluateAccountingInvariantRows(rows)
  const codes = findings.map((finding) => finding.code)

  assert.ok(codes.includes('accounting_sync_missing_reference'))
  assert.ok(codes.includes('accounting_sync_missing_idempotency_key'))
  assert.ok(findings.some((finding) => (
    finding.code === 'accounting_sync_missing_idempotency_key' &&
    finding.syncLogId === 'failed-no-error'
  )))
  assert.ok(codes.includes('accounting_sync_failed'))
  assert.ok(codes.includes('accounting_sync_failed_without_error'))
})

test('sales order A1 A2 and B staging combinations are validated', () => {
  const rows = cleanRows()
  rows.salesOrders.push(
    {
      id: 'order-a2-only',
      orderNumber: 'SO-A2',
      externalOrderNumber: null,
      status: 'ALLOCATED',
      revenueDeferredDate: null,
      unearnedRevenueAmount: null,
      inventoryAllocatedDate: A2_DATE,
      allocationBatchAmount: 0,
      shipments: [],
      refunds: [],
    },
    {
      id: 'order-b-only',
      orderNumber: 'SO-B',
      externalOrderNumber: null,
      status: 'SHIPPED',
      revenueDeferredDate: A1_DATE,
      unearnedRevenueAmount: 0,
      inventoryAllocatedDate: null,
      allocationBatchAmount: null,
      shipments: [{
        id: 'shipment-b-only',
        status: 'SHIPPED',
        shipmentJournalDate: B_DATE,
        revenueRecognizedAmount: 10,
        cogsBatchAmount: 3,
      }],
      refunds: [],
    },
    {
      id: 'order-out-of-order',
      orderNumber: 'SO-DATES',
      externalOrderNumber: null,
      status: 'ALLOCATED',
      revenueDeferredDate: A2_DATE,
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: A1_DATE,
      allocationBatchAmount: 20,
      shipments: [],
      refunds: [],
    },
  )

  const codes = evaluateAccountingInvariantRows(rows).map((finding) => finding.code)

  assert.ok(codes.includes('sales_order_inventory_allocated_without_revenue_deferral'))
  assert.ok(codes.includes('sales_order_inventory_allocation_missing_amount'))
  assert.ok(codes.includes('sales_order_revenue_deferral_missing_amount'))
  assert.ok(codes.includes('sales_order_shipment_posted_without_prior_stage'))
  assert.ok(codes.includes('sales_order_stage_dates_out_of_order'))
})

test('posted-shipment refunds require visible credit note and reversal state', () => {
  const rows = cleanRows()
  rows.salesOrders[0].refunds = [
    {
      id: 'refund-missing-sync',
      creditNoteNumber: 'CN-MISSING',
      accountingCreditNoteId: null,
      totalBase: 25,
      accountingRetryRequired: false,
      accountingWarning: null,
      accountingRetrySyncs: null,
    },
    {
      id: 'refund-hidden-retry',
      creditNoteNumber: 'CN-HIDDEN',
      accountingCreditNoteId: null,
      totalBase: 25,
      accountingRetryRequired: true,
      accountingWarning: null,
      accountingRetrySyncs: null,
    },
  ]

  const codes = evaluateAccountingInvariantRows(rows).map((finding) => finding.code)

  assert.ok(codes.includes('refund_missing_credit_note_sync'))
  assert.ok(codes.includes('refund_missing_reversal_sync'))
  assert.ok(codes.includes('refund_accounting_retry_not_visible'))
})

test('a waiting refund whose credit note was marked handled is no hidden retry', () => {
  const rows = cleanRows()
  rows.salesOrders[0].refunds = [{
    id: 'refund-handled',
    creditNoteNumber: 'CN-HANDLED',
    accountingCreditNoteId: null,
    totalBase: 25,
    accountingRetryRequired: true,
    accountingWarning: WAITING_REFUND_JOURNAL_UNSETTLED,
    accountingRetrySyncs: null,
  }]
  const notVisible = () => evaluateAccountingInvariantRows(rows).filter((finding) => finding.code === 'refund_accounting_retry_not_visible').length
  assert.equal(notVisible(), 1, 'nothing shows its credit note was handed off')
  rows.markedHandledCreditNoteRefundIds = new Set(['another-refund'])
  assert.equal(notVisible(), 1, 'another refund\'s mark proves nothing')
  rows.markedHandledCreditNoteRefundIds = new Set(['refund-handled'])
  assert.equal(notVisible(), 0)
})

test('refund accounting retry sync payload counts as visible refund sync evidence', () => {
  const rows = cleanRows()
  rows.salesOrders[0].refunds = [{
    id: 'refund-retry',
    creditNoteNumber: 'CN-RETRY',
    accountingCreditNoteId: null,
    totalBase: 25,
    accountingRetryRequired: true,
    accountingWarning: 'Previous accounting staging failed',
    accountingRetrySyncs: [
      { type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: 'refund-retry', payload: {} },
      { type: 'COGS_REVERSAL', referenceType: 'SalesOrderRefund', referenceId: 'refund-retry', payload: {} },
    ],
  }]

  assert.deepEqual(evaluateAccountingInvariantRows(rows), [])
})

/* --------------------------------------------------------------------------------------------
 * o3d-2sm1 r6 — WHAT THE INVARIANT SEES NOW THAT THE FLAG IS HELD THROUGH QUEUEING.
 *
 * The staging transaction no longer clears `accountingRetryRequired`; the caller clears it after
 * `queueRefundAccountingActions` returns. That flag is this report's bound AND the tri-state
 * verdict's, so the widening has to be checked in both directions: a refund that finished cleanly
 * must not be reported at all, and the one row the widening admits — flag set, queueing landed,
 * clearing UPDATE lost to a crash — must be named as the stale flag it is and never as a reversal
 * that was staged and lost.
 * ------------------------------------------------------------------------------------------ */

test('o3d-2sm1 r6: a refund that finished cleanly under the new ordering is not reported at all', () => {
  const rows = cleanRows()
  // The end state of the create path: staging recorded its syncs, `queueRefundAccountingActions`
  // queued them, and `clearRefundAccountingRetryState` took the obligation down. The row is outside
  // the reversal query's bound and carries live credit-note evidence.
  rows.salesOrders[0].refunds = [{
    id: 'refund-clean',
    creditNoteNumber: 'CN-CLEAN',
    accountingCreditNoteId: 'xero-credit-note-clean',
    totalBase: 25,
    accountingRetryRequired: false,
    accountingWarning: null,
    accountingRetrySyncs: null,
  }]
  rows.syncLogs.push(
    {
      id: 'cn-clean', connector: 'xero', type: 'CREDIT_NOTE', status: 'SYNCED',
      referenceType: 'SalesOrderRefund', referenceId: 'refund-clean', externalTransactionId: 'xero-cn-1',
      payload: { _idempotencyKey: 'sales-order-refund:refund-clean:credit-note' }, errorMessage: null, retryCount: 0, createdAt: B_DATE, syncedAt: B_DATE, settlementBasis: null, abandonedBeforeRemoteCall: null,
    },
    {
      id: 'cogs-clean', connector: 'xero', type: 'COGS_REVERSAL', status: 'SYNCED',
      referenceType: 'SalesOrderRefund', referenceId: 'refund-clean', externalTransactionId: 'xero-j-1',
      payload: { _idempotencyKey: 'sales-order-refund:refund-clean:cogs-reversal' }, errorMessage: null, retryCount: 0, createdAt: B_DATE, syncedAt: B_DATE, settlementBasis: null, abandonedBeforeRemoteCall: null,
    },
  )
  // And it is not in the reversal set either, because the query is bounded by the flag it cleared.
  rows.reversalNeverRecordedRefunds = []

  assert.deepEqual(evaluateAccountingInvariantRows(rows), [], 'no finding of any kind on a clean refund')
})

test('o3d-2sm1 r6: a flag left set by a crash after queueing is a stale flag, never a lost reversal', () => {
  const rows = cleanRows()
  // The residual window: every sync is queued and posted, and the process died before the clearing
  // UPDATE. The row still carries the recorded sync list, which is what decides the verdict.
  const stranded = {
    id: 'refund-stale-flag',
    creditNoteNumber: 'CN-STALE',
    accountingCreditNoteId: null,
    totalBase: 25,
    accountingRetryRequired: true,
    // No warning, because nothing failed — this is exactly the shape r6 makes reachable.
    accountingWarning: null,
    accountingRetrySyncs: [
      { type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: 'refund-stale-flag', payload: {} },
      { type: 'COGS_REVERSAL', referenceType: 'SalesOrderRefund', referenceId: 'refund-stale-flag', payload: {} },
    ],
  }
  rows.salesOrders[0].refunds = [stranded]
  rows.reversalNeverRecordedRefunds = [{
    ...stranded,
    orderId: 'order-1',
    reversalStagingState: 'STAGED',
    order: { orderNumber: 'SO-1', status: 'SHIPPED', refundStatus: 'FULL', revenueDeferredDate: null },
  }]

  const codes = evaluateAccountingInvariantRows(rows).map((finding) => finding.code)

  // NOT accused of losing a staged reversal — the recorded list answers `nothing-lost` before the
  // witness is ever consulted, so the critical that means "these reversals are gone" stays true.
  assert.ok(!codes.includes('refund_reversal_staged_never_recorded'))
  assert.ok(!codes.includes('refund_reversal_record_undecidable'))
  // But it IS named, which is the intended trade: the state r6 replaces was silent and
  // unrecoverable, and this one is loud and one retry away from resolved.
  assert.ok(codes.includes('refund_accounting_retry_not_visible'))
})

test('refund accounting retry details must cover all missing refund accounting actions', () => {
  const rows = cleanRows()
  rows.salesOrders[0].refunds = [{
    id: 'refund-partial-retry',
    creditNoteNumber: 'CN-PARTIAL',
    accountingCreditNoteId: null,
    totalBase: 25,
    accountingRetryRequired: true,
    accountingWarning: 'Previous accounting staging failed',
    accountingRetrySyncs: [
      { type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: 'refund-partial-retry', payload: {} },
    ],
  }]

  const findings = evaluateAccountingInvariantRows(rows)
  const finding = findings.find((entry) => entry.code === 'refund_accounting_retry_incomplete')

  assert.ok(finding)
  assert.equal(finding.refundId, 'refund-partial-retry')
})

test('credit-note retry evidence does not satisfy refund reversal evidence', () => {
  const rows = cleanRows()
  rows.salesOrders[0].refunds = [{
    id: 'refund-credit-only',
    creditNoteNumber: 'CN-CREDIT',
    accountingCreditNoteId: null,
    totalBase: 25,
    accountingRetryRequired: false,
    accountingWarning: null,
    accountingRetrySyncs: [
      { type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: 'refund-credit-only', payload: {} },
    ],
  }]

  const codes = evaluateAccountingInvariantRows(rows).map((finding) => finding.code)

  assert.equal(codes.includes('refund_missing_credit_note_sync'), false)
  assert.ok(codes.includes('refund_missing_reversal_sync'))
})

test('accounting row collection selects staged orders, posted shipments, and sync logs', async () => {
  const calls: Record<string, unknown> = {}
  const client = {
    salesOrder: {
      async findMany(args: unknown) {
        calls.salesOrder = args
        return []
      },
    },
    shipment: {
      async findMany(args: unknown) {
        calls.shipment = args
        return []
      },
    },
    accountingSyncLog: {
      async findMany(args: unknown) {
        calls.accountingSyncLog = args
        return []
      },
    },
    salesOrderRefund: {
      async findMany(args: unknown) {
        calls.salesOrderRefund = args
        return []
      },
    },
  }

  const now = new Date('2026-08-31T00:00:00.000Z')
  await collectAccountingInvariantRows(client, { now, syncLogRetentionMonths: 6 })

  assert.ok(calls.salesOrder)
  assert.ok(calls.shipment)
  assert.ok(calls.accountingSyncLog)
  assert.ok(calls.salesOrderRefund)
  assert.deepEqual(
    (calls.salesOrder as { where: { status: unknown; refundStatus: unknown } }).where.status,
    { not: 'CANCELLED' },
  )
  assert.deepEqual(
    (calls.salesOrder as { where: { status: unknown; refundStatus: unknown } }).where.refundStatus,
    { not: 'FULL' },
  )
  assert.deepEqual(
    (calls.shipment as { where: unknown }).where,
    {
      shipmentJournalDate: { gte: new Date('2026-02-28T00:00:00.000Z') },
      order: { status: { not: 'CANCELLED' }, refundStatus: { not: 'FULL' } },
    },
  )
  assert.deepEqual(
    (calls.accountingSyncLog as { where: unknown }).where,
    {
      createdAt: { gte: new Date('2026-02-28T00:00:00.000Z') },
      OR: [
        { status: 'FAILED' },
        { status: { in: ['PENDING', 'PROCESSING', 'SYNCED'] } },
        SHADOWED_OBLIGATION_WHERE,
        OPERATOR_CLOSED_PRE_CUTOFF_WHERE,
      ],
    },
  )
})

test('the collector asks the durable shadow record only for the unpaid orders batches, and a failed read proves nothing', async () => {
  const order = { id: 'o1', paidAt: null, revenueDeferredBatchRef: 'A1-x', inventoryAllocatedBatchRef: ' A2-x ', allocationBatchPasses: [{ amount: 1, syncLogId: null, connector: 'xero', accountCode: '1', batchRef: 'A2-old', at: 'x' }] }
  const paid = { id: 'o2', paidAt: new Date(), revenueDeferredBatchRef: 'A1-paid', inventoryAllocatedBatchRef: null }
  const make = (queryRaw?: (...args: unknown[]) => Promise<unknown>) => ({
    salesOrder: { findMany: async () => [order, paid] },
    shipment: { findMany: async () => [] },
    accountingSyncLog: { findMany: async () => [] },
    salesOrderRefund: { findMany: async () => [] },
    ...(queryRaw ? { $queryRaw: queryRaw } : {}),
  }) as unknown as Parameters<typeof collectAccountingInvariantRows>[0]
  let sql = ''
  const ok = await collectAccountingInvariantRows(make(async (query: unknown) => {
    sql = JSON.stringify(query)
    return [{ id: 'w1', operation: 'inventory.journals', subject_type: 'DailyBatch', subject_id: 'A1-x', occurrences: 1 }]
  }), { syncLogRetentionMonths: 6 })
  assert.deepEqual(ok.durablyShadowedBatchRefs, ['A1-x'])
  assert.ok(sql.includes('A1-x') && sql.includes('A2-x') && sql.includes('A2-old') && !sql.includes('A1-paid'))
  assert.ok(sql.includes('inventory.journals'), 'the read carries the operation filter')
  const failed = await collectAccountingInvariantRows(make(async () => { throw new Error('no table') }), { syncLogRetentionMonths: 6 })
  assert.deepEqual(failed.durablyShadowedBatchRefs, [])
  const none = await collectAccountingInvariantRows(make(), { syncLogRetentionMonths: 6 })
  assert.deepEqual(none.durablyShadowedBatchRefs, [])
})

// --- scjz.75: A1 deferred revenue == Group-B recognized revenue tie-out ---

function fullyShippedNoRefundRows(): AccountingInvariantRows {
  // A fully-shipped terminal order with all shipments posted and no refunds,
  // recognized revenue tying out exactly to the A1 deferred amount.
  return {
    salesOrders: [{
      id: 'order-tie',
      orderNumber: 'SO-TIE',
      externalOrderNumber: null,
      status: 'COMPLETED',
      paidAt: B_DATE,
      revenueDeferredDate: A1_DATE,
      unearnedRevenueAmount: 100,
      inventoryAllocatedDate: A2_DATE,
      allocationBatchAmount: 30,
      shipments: [
        { id: 's1', status: 'SHIPPED', shipmentJournalDate: B_DATE, revenueRecognizedAmount: 60, cogsBatchAmount: 18 },
        { id: 's2', status: 'SHIPPED', shipmentJournalDate: B_DATE, revenueRecognizedAmount: 40, cogsBatchAmount: 12 },
      ],
      refunds: [],
    }],
    postedShipments: [],
    syncLogs: [
      {
        id: 'a1', connector: 'xero', type: 'DAILY_BATCH_REVENUE_DEFERRAL', status: 'SYNCED',
        referenceType: 'DailyBatch', referenceId: 'A1-2026-01-01', externalTransactionId: 'j-a1',
        payload: { date: '2026-01-01' }, errorMessage: null, retryCount: 0, createdAt: A1_DATE, syncedAt: A1_DATE, settlementBasis: null, abandonedBeforeRemoteCall: null,
      },
      {
        id: 'a2', connector: 'xero', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: 'SYNCED',
        referenceType: 'DailyBatch', referenceId: 'A2-2026-01-01', externalTransactionId: 'j-a2',
        payload: { date: '2026-01-01' }, errorMessage: null, retryCount: 0, createdAt: A2_DATE, syncedAt: A2_DATE, settlementBasis: null, abandonedBeforeRemoteCall: null,
      },
      {
        id: 'b', connector: 'xero', type: 'DAILY_BATCH_GROUP_B', status: 'SYNCED',
        referenceType: 'DailyBatch', referenceId: 'B-2026-01-02', externalTransactionId: 'j-b',
        payload: { date: '2026-01-02' }, errorMessage: null, retryCount: 0, createdAt: B_DATE, syncedAt: B_DATE, settlementBasis: null, abandonedBeforeRemoteCall: null,
      },
    ],
    unresolvedAllocationBasisRefunds: [],
    // o3d-2sm1: same reasoning — the "staged and never recorded" refunds are their own row set.
    reversalNeverRecordedRefunds: [],
  }
}

test('scjz.75: fully-shipped order whose recognized revenue ties out to deferral produces no mismatch', () => {
  const codes = evaluateAccountingInvariantRows(fullyShippedNoRefundRows()).map((f) => f.code)
  assert.ok(!codes.includes('sales_order_recognized_revenue_deferral_mismatch'))
})

test('scjz.75: flags a fully-shipped order whose recognized revenue does not tie out to deferral', () => {
  const rows = fullyShippedNoRefundRows()
  // Strand £10: only £90 recognized against £100 deferred.
  rows.salesOrders[0].shipments[1].revenueRecognizedAmount = 30
  const finding = evaluateAccountingInvariantRows(rows)
    .find((f) => f.code === 'sales_order_recognized_revenue_deferral_mismatch')
  assert.ok(finding, 'expected a deferral mismatch finding')
  assert.equal(finding!.severity, 'warning')
  assert.equal((finding!.details as { difference: number }).difference, -10)
})

test('scjz.75: does not flag an order still mid-recognition (a SHIPPED shipment not yet posted)', () => {
  const rows = fullyShippedNoRefundRows()
  // s2 is shipped but its Group-B batch has not run yet — recognized < deferred is expected.
  rows.salesOrders[0].shipments[1].shipmentJournalDate = null
  rows.salesOrders[0].shipments[1].revenueRecognizedAmount = 0
  const codes = evaluateAccountingInvariantRows(rows).map((f) => f.code)
  assert.ok(!codes.includes('sales_order_recognized_revenue_deferral_mismatch'))
})

test('scjz.75: skips the tie-out for refunded orders (reversal adjusts deferral outside this sum)', () => {
  const rows = fullyShippedNoRefundRows()
  rows.salesOrders[0].shipments[1].revenueRecognizedAmount = 30 // would otherwise mismatch
  rows.salesOrders[0].refunds = [{
    id: 'r1', creditNoteNumber: 'CN-9', accountingCreditNoteId: 'xc-9', totalBase: 10,
    accountingRetryRequired: false, accountingWarning: null, accountingRetrySyncs: null,
  }]
  const codes = evaluateAccountingInvariantRows(rows).map((f) => f.code)
  assert.ok(!codes.includes('sales_order_recognized_revenue_deferral_mismatch'))
})

test('o3d-hqvrp.35: a NET refund entered BEFORE the deferral is netted into it, so the tie-out still applies and flags stranded revenue', () => {
  const rows = fullyShippedNoRefundRows()
  rows.salesOrders[0].shipments[1].revenueRecognizedAmount = 30 // strands 10 against the 100 deferral
  rows.salesOrders[0].refunds = [{
    id: 'r1', creditNoteNumber: 'CN-9', accountingCreditNoteId: 'xc-9', totalBase: 10,
    accountingRetryRequired: false, accountingWarning: null, accountingRetrySyncs: null,
    totalsBasis: 'NET', refundedAt: new Date(new Date(rows.salesOrders[0].revenueDeferredDate as Date).getTime() - 60_000),
  }]
  const codes = evaluateAccountingInvariantRows(rows).map((f) => f.code)
  assert.ok(codes.includes('sales_order_recognized_revenue_deferral_mismatch'))
})

test('o3d-hqvrp.35: a refund entered AFTER the deferral (or of unknown time or legacy gross basis) keeps the old skip', () => {
  for (const extra of [
    { totalsBasis: 'NET', refundedAt: new Date('2099-01-01T00:00:00.000Z') },
    { totalsBasis: null, refundedAt: new Date('2000-01-01T00:00:00.000Z') },
    { totalsBasis: 'NET', refundedAt: null },
  ]) {
    const rows = fullyShippedNoRefundRows()
    rows.salesOrders[0].shipments[1].revenueRecognizedAmount = 30
    rows.salesOrders[0].refunds = [{
      id: 'r1', creditNoteNumber: 'CN-9', accountingCreditNoteId: 'xc-9', totalBase: 10,
      accountingRetryRequired: false, accountingWarning: null, accountingRetrySyncs: null, ...extra,
    }]
    const codes = evaluateAccountingInvariantRows(rows).map((f) => f.code)
    assert.ok(!codes.includes('sales_order_recognized_revenue_deferral_mismatch'))
  }
})

test('o3d-hqvrp.35: a refund netted by an adjustment journal with no live sync row is reported; with the row it is not', () => {
  const rows = fullyShippedNoRefundRows()
  rows.salesOrders[0].refunds = [{
    id: 'r1', creditNoteNumber: 'CN-9', accountingCreditNoteId: 'xc-9', totalBase: 10,
    accountingRetryRequired: false, accountingWarning: null, accountingRetrySyncs: null,
    totalsBasis: 'NET', deferralAdjustmentRef: 'A1-2026-01-01-ffffffff',
  }]
  const missing = evaluateAccountingInvariantRows(rows).find((f) => f.code === 'refund_deferral_adjustment_without_sync_evidence')
  assert.ok(missing, 'expected a finding for the lost adjustment')
  rows.syncLogs.push({
    id: 'adj', connector: 'xero', type: 'DAILY_BATCH_REVENUE_DEFERRAL', status: 'SYNCED',
    referenceType: 'DailyBatch', referenceId: 'A1-2026-01-01-ffffffff', externalTransactionId: 'j-adj',
    payload: { date: '2026-01-01' }, errorMessage: null, retryCount: 0, createdAt: A1_DATE, syncedAt: A1_DATE, settlementBasis: null, abandonedBeforeRemoteCall: null,
  })
  assert.ok(!evaluateAccountingInvariantRows(rows).some((f) => f.code === 'refund_deferral_adjustment_without_sync_evidence'))
})

test('scjz.75: does not flag a non-terminal (still-shipping) order even if sums differ', () => {
  const rows = fullyShippedNoRefundRows()
  rows.salesOrders[0].status = 'ALLOCATED' // not a fully-shipped terminal status
  rows.salesOrders[0].shipments[1].revenueRecognizedAmount = 30
  const codes = evaluateAccountingInvariantRows(rows).map((f) => f.code)
  assert.ok(!codes.includes('sales_order_recognized_revenue_deferral_mismatch'))
})

// --- o3d-0qoo: persisted daily-batch referenceIds ---

const A1_REF = 'A1-2026-01-01-abcd1234'
const A2_REF = 'A2-2026-01-01-0badf00d'
const B_REF = 'B-2026-01-02-beefcafe'

const SYNC_EVIDENCE_CODES = [
  'shipment_posted_without_sync_evidence',
  'sales_order_revenue_deferral_without_sync_evidence',
  'sales_order_inventory_allocation_without_sync_evidence',
]

/**
 * cleanRows(), but each row carries the exact referenceId its batch wrote and the
 * stage stamps land just after UTC midnight on the day AFTER the batch date —
 * exactly what a run that crosses midnight leaves behind (batch date captured once
 * at run start, stamps written with later new Date() calls). Deriving the reference
 * from the stamp here looks for a batch that does not exist.
 */
function midnightCrossingRows(): AccountingInvariantRows {
  const rows = cleanRows()
  const a1Stamp = new Date('2026-01-02T00:00:03.000Z')
  const a2Stamp = new Date('2026-01-02T00:00:07.000Z')
  const bStamp = new Date('2026-01-03T00:00:04.000Z')
  rows.salesOrders[0] = {
    ...rows.salesOrders[0],
    revenueDeferredDate: a1Stamp,
    revenueDeferredBatchRef: A1_REF,
    inventoryAllocatedDate: a2Stamp,
    inventoryAllocatedBatchRef: A2_REF,
    shipments: rows.salesOrders[0].shipments.map((shipment) => ({ ...shipment, shipmentJournalDate: bStamp })),
  }
  rows.postedShipments[0] = {
    ...rows.postedShipments[0],
    shipmentJournalDate: bStamp,
    shipmentJournalBatchRef: B_REF,
    order: {
      ...rows.postedShipments[0].order,
      revenueDeferredDate: a1Stamp,
      inventoryAllocatedDate: a2Stamp,
    },
  }
  rows.syncLogs = withDailyBatchReferenceIds(rows.syncLogs, A1_REF, A2_REF, B_REF)
  return rows
}

function withDailyBatchReferenceIds(
  syncLogs: AccountingInvariantRows['syncLogs'],
  a1: string,
  a2: string,
  b: string,
): AccountingInvariantRows['syncLogs'] {
  return syncLogs.map((log) => (
    log.type === 'DAILY_BATCH_REVENUE_DEFERRAL'
      ? { ...log, referenceId: a1 }
      : log.type === 'DAILY_BATCH_INVENTORY_ALLOC'
        ? { ...log, referenceId: a2 }
        : log.type === 'DAILY_BATCH_GROUP_B'
          ? { ...log, referenceId: b }
          : log
  ))
}

test('o3d-0qoo: persisted batch refs match the log a midnight-crossing batch wrote', () => {
  const codes = evaluateAccountingInvariantRows(midnightCrossingRows()).map((finding) => finding.code)
  for (const code of SYNC_EVIDENCE_CODES) {
    assert.ok(!codes.includes(code), `${code} must not fire when the persisted ref names a live log`)
  }
})

test('o3d-0qoo: legacy rows without a persisted ref still match via the derived date key', () => {
  const rows = cleanRows()
  // Pre-migration shape: stamps only, no persisted refs — and live Xero logs still
  // digest-suffixed, so the derived bare key only matches through the digest bridge.
  rows.salesOrders[0] = {
    ...rows.salesOrders[0],
    revenueDeferredBatchRef: null,
    inventoryAllocatedBatchRef: null,
  }
  rows.postedShipments[0] = { ...rows.postedShipments[0], shipmentJournalBatchRef: null }
  rows.syncLogs = withDailyBatchReferenceIds(rows.syncLogs, A1_REF, A2_REF, B_REF)

  const codes = evaluateAccountingInvariantRows(rows).map((finding) => finding.code)
  for (const code of SYNC_EVIDENCE_CODES) {
    assert.ok(!codes.includes(code), `${code} must not fire for a legacy row whose derived key matches`)
  }
})

test('o3d-0qoo: a Xero digest-suffixed persisted ref is matched exactly', () => {
  const rows = cleanRows()
  // Stamps and batch dates agree here; the point is that the digest-shaped ref is
  // matched as written, with no stripping and no date arithmetic.
  rows.salesOrders[0] = {
    ...rows.salesOrders[0],
    revenueDeferredBatchRef: A1_REF,
    inventoryAllocatedBatchRef: A2_REF,
  }
  rows.postedShipments[0] = { ...rows.postedShipments[0], shipmentJournalBatchRef: B_REF }
  rows.syncLogs = withDailyBatchReferenceIds(rows.syncLogs, A1_REF, A2_REF, B_REF)

  const codes = evaluateAccountingInvariantRows(rows).map((finding) => finding.code)
  for (const code of SYNC_EVIDENCE_CODES) {
    assert.ok(!codes.includes(code), `${code} must not fire when the persisted digest ref matches exactly`)
  }
})

test('o3d-0qoo: a persisted batch ref whose log is absent still reports missing sync evidence', () => {
  const rows = midnightCrossingRows()
  // The A1 batch this row names is gone; a DIFFERENT A1 batch ran on the stamp's
  // date. Deriving from the stamp (plus the digest bridge) would accept that decoy
  // and make the finding vacuous — the persisted ref must not match it.
  rows.syncLogs = rows.syncLogs.map((log) => (
    log.type === 'DAILY_BATCH_REVENUE_DEFERRAL' ? { ...log, referenceId: 'A1-2026-01-02-99999999' } : log
  ))
  // ...and the Group-B batch left no live log at all.
  rows.syncLogs = rows.syncLogs.filter((log) => log.type !== 'DAILY_BATCH_GROUP_B')

  const findings = evaluateAccountingInvariantRows(rows)
  const a1Finding = findings.find((finding) => finding.code === 'sales_order_revenue_deferral_without_sync_evidence')
  assert.ok(a1Finding, 'expected the A1 sync-evidence finding to still be reported')
  assert.equal((a1Finding!.details as { expectedReferenceId: string }).expectedReferenceId, A1_REF)
  assert.equal((a1Finding!.details as { referenceSource: string }).referenceSource, 'persisted')

  const bFinding = findings.find((finding) => finding.code === 'shipment_posted_without_sync_evidence')
  assert.ok(bFinding, 'expected the Group-B sync-evidence finding to still be reported')
  assert.equal((bFinding!.details as { expectedReferenceId: string }).expectedReferenceId, B_REF)
})

test('o3d-o97 r4: a refusal is reported from its own row set, with NO posted shipment on the order', () => {
  // The refusal's remedy. The refund path deliberately reverses nothing when it cannot establish
  // what A2 debited, and the commonest shape is an ALLOCATED, never-shipped order — which has no
  // posted shipment at all, so it can never be reached through the per-order refund checks that sit
  // behind the posted-shipment guard. Without this the pounds sit in Allocated Inventory with
  // nothing anywhere pointing at them: both daily-batch windows exclude a fully-refunded order.
  const rows = cleanRows()
  rows.unresolvedAllocationBasisRefunds = [{
    id: 'refund-unresolved',
    orderId: 'order-unresolved',
    creditNoteNumber: 'CN-UNRESOLVED',
    allocatedReliefAmount: 0,
    allocationBasisUnresolved: 'the A2 journal this order was staged into is CANCELLED, not SYNCED. Recorded A2 debit £40.00; this refund credited Allocated Inventory £0.00.',
    order: {
      orderNumber: 'SO-UNRESOLVED',
      externalOrderNumber: null,
      status: 'ALLOCATED',
      refundStatus: 'FULL',
      inventoryAllocatedDate: A2_DATE,
      allocationBatchAmount: 40,
    },
  }]

  const findings = evaluateAccountingInvariantRows(rows)
  const finding = findings.find((row) => row.code === 'sales_order_refund_allocation_basis_unresolved')
  assert.ok(finding, 'the refusal is reported')
  assert.equal(finding.severity, 'critical')
  assert.equal(finding.refundId, 'refund-unresolved')
  assert.equal(finding.orderId, 'order-unresolved')
  assert.match(finding.message, /Recorded A2 debit £40\.00/)
  assert.equal((finding.details as { allocationBatchAmount: number }).allocationBatchAmount, 40)
  assert.equal(
    findings.filter((row) => row.code === 'sales_order_refund_allocation_basis_unresolved').length,
    1,
    'and only for the refund that carries the note',
  )
})

test('owner decision C: a parked unearned revenue reversal is a standing critical finding that names the amount and the remedy; a refund with nothing parked adds none', () => {
  const rows = cleanRows()
  rows.unresolvedAllocationBasisRefunds = [{
    id: 'refund-parked',
    orderId: 'order-parked',
    creditNoteNumber: 'CN-PARKED',
    allocationBasisUnresolved: null,
    unearnedReversalParkedAmount: 70,
    order: { orderNumber: 'SO-PARKED', externalOrderNumber: null, status: 'SHIPPED', refundStatus: 'FULL', inventoryAllocatedDate: null, allocationBatchAmount: 0 },
  }]
  const findings = evaluateAccountingInvariantRows(rows)
  const parked = findings.filter((row) => row.code === 'sales_order_refund_unearned_reversal_parked')
  assert.equal(parked.length, 1)
  assert.equal(parked[0].severity, 'critical')
  assert.equal(parked[0].refundId, 'refund-parked')
  assert.match(parked[0].message, /£70\.00 of unearned revenue reversal PARKED/)
  assert.match(parked[0].message, /Confirm in Xero/)
  assert.equal(findings.filter((row) => row.code === 'sales_order_refund_allocation_basis_unresolved').length, 0, 'it is not an allocation refusal')
  rows.unresolvedAllocationBasisRefunds = []
  assert.equal(evaluateAccountingInvariantRows(rows).filter((row) => row.code === 'sales_order_refund_unearned_reversal_parked').length, 0)
})

test('o3d-o97 r4: a refusal on a FULLY-REFUNDED order is still reported — the per-order query never returns one', () => {
  // THE FINDING THIS ROUND FIXES. `allocationBasisUnresolved` is written when the refusal COST
  // something, and it only costs something on a FULL refund — that is the last moment anything in
  // IMS looks at the order's A2 posting. The sales-order query the per-order checks are fed from
  // excludes `refundStatus: 'FULL'` and `status: 'CANCELLED'`, so r3's version reported the refusal
  // from inside a loop that could not, in production, ever contain it. Here the order is absent
  // from `salesOrders` entirely — exactly what that query returns — and the finding still lands.
  const rows = cleanRows()
  rows.unresolvedAllocationBasisRefunds = [{
    id: 'refund-full',
    orderId: 'order-gone',
    creditNoteNumber: 'CN-FULL',
    allocatedReliefAmount: 0,
    allocationBasisUnresolved: 'the A2 journal this order was staged into is PENDING, not SYNCED. Recorded A2 debit £40.00; this refund credited Allocated Inventory £0.00.',
    order: {
      orderNumber: 'SO-GONE',
      externalOrderNumber: null,
      status: 'CANCELLED',
      refundStatus: 'FULL',
      inventoryAllocatedDate: A2_DATE,
      allocationBatchAmount: 40,
    },
  }]
  assert.equal(rows.salesOrders.some((order) => order.id === 'order-gone'), false)

  const finding = evaluateAccountingInvariantRows(rows)
    .find((row) => row.code === 'sales_order_refund_allocation_basis_unresolved')
  assert.ok(finding, 'a refusal outside the per-order query is still reported')
  assert.equal(finding.orderId, 'order-gone')
  assert.equal((finding.details as { refundStatus: string }).refundStatus, 'FULL')
  assert.equal((finding.details as { orderStatus: string }).orderStatus, 'CANCELLED')
})

test('o3d-2sm1: a reversal that was staged and never recorded is reported, on a FULLY-REFUNDED order', () => {
  // The state the whole issue is about: staging committed — `allocatedReliefAmount` is written in
  // the same transaction as the un-stage, so the order's A1/A2 stamps are already gone — and the
  // syncs it produced were never recorded. Nothing else in this report can see it: the order is
  // `refundStatus: 'FULL'`, which the per-order query excludes, and the reconciliation's own refund
  // scan is windowed by `refundedAt` and needs a posted shipment. Here the order is absent from
  // `salesOrders` entirely, exactly as production returns it.
  const rows = cleanRows()
  rows.reversalNeverRecordedRefunds = [{
    id: 'refund-lost',
    orderId: 'order-gone',
    creditNoteNumber: 'CN-LOST',
    totalBase: 100,
    accountingRetryRequired: true,
    accountingRetrySyncs: null,
    accountingWarning: null,
    allocatedReliefAmount: 20,
    // o3d-2sm1 (Codex r1): the witness the staging transaction wrote one statement before the
    // un-stage. THIS is what makes the row a confirmed loss; the nullable amount above cannot,
    // because it is NULL on every row written before it existed.
    reversalStagingState: REVERSAL_STAGING_STAGED,
    order: {
      orderNumber: 'SO-GONE',
      externalOrderNumber: null,
      status: 'SHIPPED',
      refundStatus: 'FULL',
      revenueDeferredDate: null,
      unearnedRevenueAmount: 100,
    },
  }]
  assert.equal(rows.salesOrders.some((order) => order.id === 'order-gone'), false)

  const finding = evaluateAccountingInvariantRows(rows)
    .find((row) => row.code === 'refund_reversal_staged_never_recorded')
  assert.ok(finding, 'the lost reversal is reported')
  assert.equal(finding.severity, 'critical')
  assert.equal(finding.refundId, 'refund-lost')
  assert.equal(finding.orderId, 'order-gone')
  assert.equal((finding.details as { allocatedReliefAmount: number }).allocatedReliefAmount, 20)
})

test('o3d-2sm1: a refund that recorded an EMPTY stage, or never staged at all, is NOT reported', () => {
  // The two rows that share the same missing deferral date and owe nothing. Reporting either would
  // make the finding noise — and the finding has to be trusted, because it is the only thing that
  // says a reversal was lost.
  const rows = cleanRows()
  rows.reversalNeverRecordedRefunds = [
    {
      // Staging ran and staged nothing (a fully-shipped chargeback), then the credit-note enqueue
      // failed and re-flagged the row. `[]` is the written record of that.
      id: 'refund-empty-stage',
      orderId: 'order-a',
      creditNoteNumber: 'CN-A',
      totalBase: 100,
      accountingRetryRequired: true,
      accountingRetrySyncs: [],
      accountingWarning: 'Refund was created, but accounting queueing failed',
      allocatedReliefAmount: 0,
      reversalStagingState: REVERSAL_STAGING_STAGED,
      order: { orderNumber: 'SO-A', externalOrderNumber: null, status: 'SHIPPED', refundStatus: 'FULL', revenueDeferredDate: null },
    },
    {
      // Staging never ran: the order was never revenue-deferred, so the null date means what it
      // looks like — and the row SAYS so, because the witness written at INSERT is still standing.
      id: 'refund-never-staged',
      orderId: 'order-b',
      creditNoteNumber: 'CN-B',
      totalBase: 100,
      accountingRetryRequired: true,
      accountingRetrySyncs: null,
      accountingWarning: 'Refund was created, but accounting queueing failed',
      allocatedReliefAmount: undefined,
      reversalStagingState: REVERSAL_STAGING_NOT_STAGED,
      order: { orderNumber: 'SO-B', externalOrderNumber: null, status: 'SHIPPED', refundStatus: 'PARTIAL', revenueDeferredDate: null },
    },
    {
      // Staging committed and its syncs were lost — but the order is still A1-deferred, so nothing
      // was un-staged and a retry re-derives the reversal from stamps that are still there. Lost
      // and RECOVERABLE are different findings, and this one is not this finding.
      id: 'refund-recoverable',
      orderId: 'order-c',
      creditNoteNumber: 'CN-C',
      totalBase: 100,
      accountingRetryRequired: true,
      accountingRetrySyncs: null,
      accountingWarning: null,
      allocatedReliefAmount: 20,
      reversalStagingState: REVERSAL_STAGING_STAGED,
      order: { orderNumber: 'SO-C', externalOrderNumber: null, status: 'SHIPPED', refundStatus: 'PARTIAL', revenueDeferredDate: A1_DATE },
    },
  ]

  const findings = evaluateAccountingInvariantRows(rows)
  assert.deepEqual(findings.filter((row) => row.code === 'refund_reversal_staged_never_recorded'), [])
  // o3d-2sm1 (Codex r1): and not as the undecidable warning either. Every row here CARRIES a
  // witness, so each one is decided on evidence — the third state is for rows that have none.
  assert.deepEqual(findings.filter((row) => row.code === 'refund_reversal_record_undecidable'), [])
})

test('o3d-o97 r4 + o3d-2sm1: the refund queries carry no refundStatus, status or retention filter', async () => {
  // The row sets are only as visible as their queries. Every filter on the sales-order query is
  // right there and fatal here, so this pins each predicate to exactly the one condition that
  // bounds it. A window or a status filter added to either would silence its report again.
  // The ONE added predicate is the soft-delete exclusion (`deletedAt: null`, owner decision 2026-11-18): a deleted refund is a kept audit row whose
  // lines and ledger effects were reversed, so reporting it would raise findings against a refund that no longer exists. It is not a status,
  // refundStatus or retention filter, so a live refund of ANY status or age is still visible.
  const refundQueries: Array<{ where: unknown; select?: Record<string, unknown> }> = []
  const client = {
    salesOrder: { async findMany() { return [] } },
    shipment: { async findMany() { return [] } },
    accountingSyncLog: { async findMany() { return [] } },
    stockMovement: { async findFirst() { return { createdAt: new Date('2026-01-01T00:00:00.000Z') } }, async findMany() { return [] } },
    shipmentLine: { async findMany() { return [] } },
    salesOrderRefund: {
      async findMany(args: unknown) {
        refundQueries.push(args as { where: unknown; select?: Record<string, unknown> })
        return []
      },
    },
  }

  await collectAccountingInvariantRows(client, {
    now: new Date('2026-08-31T00:00:00.000Z'),
    syncLogRetentionMonths: 6,
  })

  assert.deepEqual(
    refundQueries.map((query) => query.where),
    [
      { OR: [{ allocationBasisUnresolved: { not: null } }, { unearnedReversalParkedAmount: { not: null } }], deletedAt: null },
      // o3d-2sm1: the flag o3d-mrwu made durable is the bound. Nothing else — a FULL refund is
      // exactly the row this set exists for, so the per-order query's `refundStatus` exclusion
      // would remove every one of them.
      { accountingRetryRequired: true, deletedAt: null },
      // Restocks that never happened although the accounting was released: bounded to rows with no restock record.
      {
        deletedAt: null, returnWarehouseId: { not: null }, returnInTransit: false, chargeback: false, accountingRetryRequired: { equals: false },
        returnShipmentQty: { equals: Prisma.DbNull },
        createdAt: { gt: new Date('2026-01-01T00:00:00.000Z') },
        lines: { some: { salesOrderLineId: { not: null }, qty: { gt: 0 } } },
      },
    ],
  )

  // o3d-2sm1 (Codex r1): AND THE WITNESS IS READ, NOT FILTERED ON. A row carrying no witness is
  // exactly the one that has to be reported as undecidable, so narrowing the query by it — the
  // obvious "only look at rows we can decide" optimisation — would drop the whole third state and
  // recreate the silence. It belongs in the select and nowhere near the where.
  assert.equal(refundQueries[1]?.select?.reversalStagingState, true, 'the witness is selected')
  assert.equal(
    Object.keys(refundQueries[1]?.where as Record<string, unknown>).includes('reversalStagingState'),
    false,
    'and never used to bound the set',
  )
})

// ---------------------------------------------------------------------------
// o3d-2sm1, Codex r1 (CRITICAL) — THE PRE-WITNESS ROWS, NAMED WITHOUT BEING ACCUSED.
//
// Round 1 decided this from `allocatedReliefAmount != null && accountingRetrySyncs == null`, and
// both columns are NULL on every row written before they existed. So the genuinely lost legacy
// reversal answered "no finding" — the report was silent about the only rows that can still be in
// this state — and so did the legacy row that never staged anything.
//
// The rows below are byte-identical in the database and describe opposite histories. Neither may be
// reported as a confirmed loss (that would put a fabricated accusation on every historical row that
// still owes accounting, and the critical has to stay trustworthy) and neither may be dropped
// (that is the silence). They get their own code, at warning, and stay until an operator decides
// them against the ledger — which is the same act that clears the flag they are bounded by.
// ---------------------------------------------------------------------------

function preWitnessRefundRow(overrides: Partial<AccountingInvariantRows['reversalNeverRecordedRefunds'][number]>) {
  return {
    id: 'refund-pre-witness',
    orderId: 'order-pre-witness',
    creditNoteNumber: 'CN-OLD',
    totalBase: 100,
    accountingRetryRequired: true,
    // Both of the columns round 1 read. NULL on this row because neither existed when it was
    // written — not because either event happened.
    accountingRetrySyncs: null,
    allocatedReliefAmount: undefined,
    accountingWarning: null,
    ...overrides,
  }
}

test('o3d-2sm1 Codex r1: a PRE-WITNESS row whose reversal was genuinely lost is reported, not silently cleared', () => {
  // The order was A1-deferred and A2-staged, a FULL refund's staging un-staged it, and the syncs
  // were never recorded. Round 1 produced no finding at all for this — the exact row the report
  // exists to surface.
  const rows = cleanRows()
  rows.reversalNeverRecordedRefunds = [preWitnessRefundRow({
    id: 'refund-old-lost',
    orderId: 'order-old-lost',
    order: {
      orderNumber: 'SO-OLD-LOST',
      externalOrderNumber: null,
      status: 'SHIPPED',
      refundStatus: 'FULL',
      revenueDeferredDate: null,
      unearnedRevenueAmount: 100,
    },
  })]

  const findings = evaluateAccountingInvariantRows(rows)
  assert.deepEqual(
    findings.filter((row) => row.code === 'refund_reversal_staged_never_recorded'),
    [],
    'not asserted as a confirmed loss — nothing on the row can prove that',
  )
  const undecidable = findings.find((row) => row.code === 'refund_reversal_record_undecidable')
  assert.ok(undecidable, 'but reported, which round 1 did not do at all')
  assert.equal(undecidable.severity, 'warning')
  assert.equal(undecidable.refundId, 'refund-old-lost')
  assert.match(undecidable.message, /predates the record of whether its reversals were staged/)
})

test('o3d-2sm1 Codex r1: a PRE-WITNESS row that never staged anything gets the same warning, on its own fixture', () => {
  // The converse history — a PARTIAL refund on an order that was never revenue-deferred, flagged
  // only by a failed credit-note enqueue, so no reversal was ever owed. Identical in the database
  // to the row above, which is why the report must describe the ambiguity rather than resolve it:
  // calling this one a lost reversal would be the cry-wolf the critical cannot afford.
  const rows = cleanRows()
  rows.reversalNeverRecordedRefunds = [preWitnessRefundRow({
    id: 'refund-old-never-staged',
    orderId: 'order-old-never-staged',
    accountingWarning: 'Refund was created, but accounting queueing failed',
    order: {
      orderNumber: 'SO-OLD-CLEAN',
      externalOrderNumber: null,
      status: 'SHIPPED',
      refundStatus: 'PARTIAL',
      revenueDeferredDate: null,
      unearnedRevenueAmount: null,
    },
  })]

  const findings = evaluateAccountingInvariantRows(rows)
  assert.deepEqual(findings.filter((row) => row.code === 'refund_reversal_staged_never_recorded'), [])
  const undecidable = findings.find((row) => row.code === 'refund_reversal_record_undecidable')
  assert.ok(undecidable, 'named rather than dropped — an operator still has to decide it')
  assert.equal(undecidable.severity, 'warning')
  assert.equal((undecidable.details as { reversalStagingState: unknown }).reversalStagingState, null)
})

// o3d-gzfm: the A2 evidence invariant asked only about the LATEST pass's batch.
test('o3d-gzfm: an EARLIER A2 pass whose journal is missing is reported, with its own batch reference', () => {
  const rows = midnightCrossingRows()
  const EARLIER_A2 = 'A2-2025-12-30-0ddba115'
  rows.salesOrders[0] = {
    ...rows.salesOrders[0],
    allocationBatchPasses: [
      { amount: 5, syncLogId: 'log-early', connector: 'xero', accountCode: '631', batchRef: EARLIER_A2, at: '2025-12-30T01:00:00.000Z' },
      { amount: 5, syncLogId: 'log-late', connector: 'xero', accountCode: '631', batchRef: A2_REF, at: '2026-01-01T01:00:00.000Z' },
    ],
  }
  // The latest pass's journal is live (midnightCrossingRows); the earlier one has no log at all.
  const missing = evaluateAccountingInvariantRows(rows)
    .filter((f) => f.code === 'sales_order_inventory_allocation_without_sync_evidence')
  assert.equal(missing.length, 1, 'exactly the earlier pass is reported')
  assert.equal((missing[0].details as { expectedReferenceId: string }).expectedReferenceId, EARLIER_A2)

  // Control: with the earlier journal live too, nothing fires.
  rows.syncLogs = [...rows.syncLogs, { ...rows.syncLogs.find((l) => l.type === 'DAILY_BATCH_INVENTORY_ALLOC')!, referenceId: EARLIER_A2 }]
  assert.equal(
    evaluateAccountingInvariantRows(rows).filter((f) => f.code === 'sales_order_inventory_allocation_without_sync_evidence').length,
    0,
  )
})

test('o3d-gzfm: an earlier A2 pass older than the retention window is not asked about', () => {
  const rows = midnightCrossingRows()
  rows.historicalBatchCutoff = new Date('2026-01-01T00:00:00.000Z')
  rows.salesOrders[0] = {
    ...rows.salesOrders[0],
    allocationBatchPasses: [
      { amount: 5, syncLogId: 'log-early', connector: 'xero', accountCode: '631', batchRef: 'A2-2025-12-30-0ddba115', at: '2025-12-30T01:00:00.000Z' },
    ],
  }
  assert.equal(
    evaluateAccountingInvariantRows(rows).filter((f) => f.code === 'sales_order_inventory_allocation_without_sync_evidence').length,
    0,
    'its log may have been pruned, so absence proves nothing',
  )
})

test('o3d-gzfm R1: an earlier A2 pass that raised no journal by design (no log id, zero amount) is not a finding', () => {
  const rows = midnightCrossingRows()
  rows.salesOrders[0] = {
    ...rows.salesOrders[0],
    allocationBatchPasses: [
      { amount: 0, syncLogId: null, connector: 'xero', accountCode: '631', batchRef: 'A2-2025-12-30-0ddba115', at: '2025-12-30T01:00:00.000Z' },
      { amount: 5, syncLogId: 'log-late', connector: 'xero', accountCode: '631', batchRef: A2_REF, at: '2026-01-01T01:00:00.000Z' },
    ],
  }
  assert.equal(
    evaluateAccountingInvariantRows(rows).filter((f) => f.code === 'sales_order_inventory_allocation_without_sync_evidence').length,
    0,
  )
})

test('the stranded invoice-basis deferral read is paged by id and returns every row in id order', async () => {
  const total = STRANDED_DEFERRAL_PAGE * 2 + 7
  const all = Array.from({ length: total }, (_, i) => ({
    id: `o-${String(i).padStart(5, '0')}`, orderNumber: `SO-${i}`, shipments: [], refunds: [],
  }))
  const calls: Array<{ take?: number; cursor?: { id: string }; skip?: number; orderBy?: unknown }> = []
  const client = {
    salesOrder: {
      async findMany(args: { where?: { revenueDeferralBasis?: string }; take?: number; cursor?: { id: string }; skip?: number; orderBy?: unknown }) {
        if (args.where?.revenueDeferralBasis !== 'INVOICE') return []
        calls.push({ take: args.take, cursor: args.cursor, skip: args.skip, orderBy: args.orderBy })
        const start = args.cursor ? all.findIndex((row) => row.id === args.cursor!.id) + (args.skip ?? 0) : 0
        return all.slice(start, start + (args.take as number))
      },
    },
    shipment: { async findMany() { return [] } },
    accountingSyncLog: { async findMany() { return [] } },
    salesOrderRefund: { async findMany() { return [] } },
  }
  const rows = await collectAccountingInvariantRows(client as never, { now: new Date('2026-08-31T00:00:00.000Z'), syncLogRetentionMonths: 6 })
  const got = rows.strandedInvoiceBasisDeferrals ?? []
  assert.deepEqual(got.map((row) => row.id), all.map((row) => row.id), 'identical rows, id order, none dropped or doubled')
  assert.equal(calls.length, 3)
  assert.ok(calls.every((call) => call.take === STRANDED_DEFERRAL_PAGE), 'every read is bounded')
  assert.deepEqual(calls[0].orderBy, { id: 'asc' })
  assert.equal(calls[1].cursor?.id, all[STRANDED_DEFERRAL_PAGE - 1].id)
})

test('the stranded read stops after a short page and after an exactly full last page', async () => {
  for (const total of [0, STRANDED_DEFERRAL_PAGE - 1, STRANDED_DEFERRAL_PAGE]) {
    const all = Array.from({ length: total }, (_, i) => ({ id: `o-${i}`, shipments: [], refunds: [] }))
    let reads = 0
    const client = {
      salesOrder: {
        async findMany(args: { where?: { revenueDeferralBasis?: string }; take?: number; cursor?: { id: string }; skip?: number }) {
          if (args.where?.revenueDeferralBasis !== 'INVOICE') return []
          reads += 1
          const start = args.cursor ? all.findIndex((row) => row.id === args.cursor!.id) + 1 : 0
          return all.slice(start, start + (args.take as number))
        },
      },
      shipment: { async findMany() { return [] } },
      accountingSyncLog: { async findMany() { return [] } },
      salesOrderRefund: { async findMany() { return [] } },
    }
    const rows = await collectAccountingInvariantRows(client as never, { now: new Date('2026-08-31T00:00:00.000Z'), syncLogRetentionMonths: 6 })
    assert.equal((rows.strandedInvoiceBasisDeferrals ?? []).length, total)
    assert.equal(reads, total === STRANDED_DEFERRAL_PAGE ? 2 : 1)
  }
})

test('o3d-9su94: the loader stamps allocationDebitStanding from the ledger standing of EVERY A2 pass journal', async () => {
  const synced = { status: 'SYNCED', externalTransactionId: 'MJ-1', abandonedBeforeRemoteCall: null, settlementBasis: null }
  const shadow = { status: 'CANCELLED', externalTransactionId: null, abandonedBeforeRemoteCall: null, settlementBasis: 'HELD_SHADOW' }
  const logsById: Record<string, Record<string, unknown>> = {
    'log-posted': { id: 'log-posted', ...synced },
    'log-shadow': { id: 'log-shadow', ...shadow },
    'log-posted-2': { id: 'log-posted-2', ...synced },
  }
  const pass = (syncLogId: string | null, amount: number) => ({ amount, syncLogId, connector: 'xero', accountCode: '631', batchRef: 'A2-x', at: null })
  const base = { shipments: [], refunds: [], inventoryAllocatedDate: A2_DATE }
  const orders = [
    { ...base, id: 'o-posted', allocationBatchAmount: '40', allocationBatchPasses: [pass('log-posted', 40)], allocationBatchSyncLogId: 'log-posted' },
    { ...base, id: 'o-shadow', allocationBatchAmount: '40', allocationBatchPasses: [pass('log-shadow', 40)], allocationBatchSyncLogId: 'log-shadow' },
    { ...base, id: 'o-mixed', allocationBatchAmount: '50', allocationBatchPasses: [pass('log-posted', 40), pass('log-shadow', 10)], allocationBatchSyncLogId: 'log-shadow' },
    { ...base, id: 'o-two-posted', allocationBatchAmount: '50', allocationBatchPasses: [pass('log-posted', 40), pass('log-posted-2', 10)], allocationBatchSyncLogId: 'log-posted-2' },
    { ...base, id: 'o-no-history', allocationBatchAmount: '40', allocationBatchPasses: null, allocationBatchSyncLogId: 'log-posted' },
    { ...base, id: 'o-unnamed', allocationBatchAmount: '40', allocationBatchPasses: [pass(null, 40)], allocationBatchSyncLogId: null },
    { ...base, id: 'o-missing-log', allocationBatchAmount: '40', allocationBatchPasses: [pass('log-gone', 40)], allocationBatchSyncLogId: 'log-gone' },
    { ...base, id: 'o-sum-mismatch', allocationBatchAmount: '60', allocationBatchPasses: [pass('log-posted', 40)], allocationBatchSyncLogId: 'log-posted' },
  ]
  const client = {
    salesOrder: { async findMany(args: { where?: { revenueDeferralBasis?: string }; cursor?: unknown }) { return args.where?.revenueDeferralBasis === 'INVOICE' && !args.cursor ? orders : [] } },
    shipment: { async findMany() { return [] } },
    accountingSyncLog: {
      async findMany(args: { where?: { id?: { in: string[] } } }) {
        return args.where?.id ? args.where.id.in.flatMap((id) => (logsById[id] ? [logsById[id]] : [])) : []
      },
    },
    salesOrderRefund: { async findMany() { return [] } },
  }
  const rows = await collectAccountingInvariantRows(client as never, { now: new Date('2026-08-31T00:00:00.000Z'), syncLogRetentionMonths: 6 })
  const standing = Object.fromEntries((rows.strandedInvoiceBasisDeferrals ?? []).map((r) => [r.id, r.allocationDebitStanding]))
  assert.deepEqual(standing, {
    'o-posted': 'CONFIRMED_POSTED',
    'o-shadow': 'NOT_POSTED',
    'o-mixed': 'NOT_POSTED',
    'o-two-posted': 'CONFIRMED_POSTED',
    'o-no-history': 'CONFIRMED_POSTED',
    'o-unnamed': 'NOT_POSTED',
    'o-missing-log': 'NOT_POSTED',
    'o-sum-mismatch': 'NOT_POSTED',
  })
})

const PASSES_CODE = 'sales_order_allocation_passes_do_not_account_for_amount'

function passRow(overrides: Record<string, unknown>) {
  return {
    id: 'o-x', orderNumber: 'SO-X', externalOrderNumber: null, status: 'ALLOCATED',
    createdAt: new Date('2026-12-01T00:00:00.000Z'), inventoryAllocatedDate: new Date('2026-12-02T00:00:00.000Z'),
    allocationBatchAmount: 55, allocationBatchPasses: null, ...overrides,
  } as never
}
const passTally = (orders: AllocationDebitPassCheckRow[]) => tallyAllocationDebitPasses(emptyAllocationDebitPassTally(), orders)
const onePass = (amount: string) => ({ amount, syncLogId: 'L1', connector: 'xero', accountCode: '1', batchRef: 'B1', at: null })

test('allocation passes invariant: reports absent, illegible and non-summing histories as critical; passes that sum (within half a penny) are clean', () => {
  const rows = cleanRows()
  rows.allocationDebitPasses = passTally([
    passRow({ id: 'ok', allocationBatchPasses: [onePass('50.0000'), onePass('5.0000')] }),
    passRow({ id: 'ok-tolerance', allocationBatchPasses: [onePass('55.0040')] }),
    passRow({ id: 'absent' }),
    passRow({ id: 'illegible', allocationBatchPasses: [{ amount: 'x' }] }),
    passRow({ id: 'short', allocationBatchPasses: [onePass('50.0000')] }),
    passRow({ id: 'edge', allocationBatchPasses: [onePass('55.0060')] }),
  ])
  const found = evaluateAccountingInvariantRows(rows).filter((f) => f.code === PASSES_CODE)
  assert.deepEqual(found.map((f) => f.orderId), ['absent', 'illegible', 'short', 'edge'])
  assert.ok(found.every((f) => f.severity === 'critical'))
  assert.deepEqual(found.map((f) => (f.details as { reason: string }).reason), ['absent', 'illegible', 'short_of_amount', 'does_not_sum'])
  assert.equal((found[0].details as { population: string }).population, 'post_migration_bypassed_writer')
})

test('allocation passes invariant: pre-migration NULL histories are one counted info finding, not one per order', () => {
  const rows = cleanRows()
  const old = { createdAt: new Date('2026-05-01T00:00:00.000Z'), inventoryAllocatedDate: new Date('2026-05-02T00:00:00.000Z') }
  rows.allocationDebitPasses = passTally([
    passRow({ id: 'old-1', ...old, allocationBatchAmount: 10 }),
    passRow({ id: 'old-2', ...old, allocationBatchAmount: 20 }),
    passRow({ id: 'old-3', ...old, allocationBatchAmount: 5 }),
    passRow({ id: 'old-illegible', ...old, allocationBatchPasses: 'junk' }),
    passRow({ id: 'new-null' }),
  ])
  const found = evaluateAccountingInvariantRows(rows).filter((f) => f.code === PASSES_CODE)
  const info = found.filter((f) => f.severity === 'info')
  assert.equal(info.length, 1)
  assert.equal(info[0].orderId, undefined)
  const details = info[0].details as { population: string; count: number; totalAllocationBatchAmount: number; sampleOrderIds: string[] }
  assert.equal(details.population, 'pre_migration_no_history')
  assert.equal(details.count, 3)
  assert.equal(details.totalAllocationBatchAmount, 35)
  assert.deepEqual(details.sampleOrderIds, ['old-1', 'old-2', 'old-3'])
  assert.deepEqual(found.filter((f) => f.severity === 'critical').map((f) => f.orderId), ['old-illegible', 'new-null'])
})

test('allocation passes invariant: a null or zero recorded amount is out of scope, and an absent field checks nothing', () => {
  const rows = cleanRows()
  assert.equal(evaluateAccountingInvariantRows(rows).filter((f) => f.code === PASSES_CODE).length, 0)
  rows.allocationDebitPasses = passTally([passRow({ id: 'n', allocationBatchAmount: null }), passRow({ id: 'z', allocationBatchAmount: 0 })])
  assert.equal(evaluateAccountingInvariantRows(rows).filter((f) => f.code === PASSES_CODE).length, 0)
})

test('allocation passes invariant: the loader reads every order with a positive recorded debit, paged by id', async () => {
  const all = Array.from({ length: STRANDED_DEFERRAL_PAGE + 3 }, (_, i) => ({ id: `p-${String(i).padStart(5, '0')}`, allocationBatchAmount: 1, allocationBatchPasses: null }))
  const wheres: unknown[] = []
  const client = {
    salesOrder: {
      async findMany(args: { where?: { allocationBatchAmount?: unknown }; take?: number; cursor?: { id: string }; skip?: number }) {
        if (!args.where?.allocationBatchAmount) return []
        wheres.push(args.where.allocationBatchAmount)
        const start = args.cursor ? all.findIndex((row) => row.id === args.cursor!.id) + (args.skip ?? 0) : 0
        return all.slice(start, start + (args.take as number))
      },
    },
    shipment: { async findMany() { return [] } },
    accountingSyncLog: { async findMany() { return [] } },
    salesOrderRefund: { async findMany() { return [] } },
  }
  const rows = await collectAccountingInvariantRows(client as never, { now: new Date('2026-12-21T00:00:00.000Z'), syncLogRetentionMonths: 6 })
  const passes = rows.allocationDebitPasses
  assert.ok(passes)
  assert.equal('allocationDebitPassRows' in rows, false, 'the loader retains no rows')
  assert.deepEqual(passes.findings.map((f) => f.orderId), all.map((r) => r.id), 'every order of every page is judged, in id order')
  assert.equal(passes.preMigrationCount, 0)
  assert.deepEqual(wheres, [{ gt: 0 }, { gt: 0 }])
})

test('allocation passes invariant: a short legible history is a per-order warning on an old order (possible legacy portion) and critical on a new one; nothing is aggregated', () => {
  const rows = cleanRows()
  const old = { createdAt: new Date('2026-05-01T00:00:00.000Z'), inventoryAllocatedDate: new Date('2026-12-02T00:00:00.000Z') }
  rows.allocationDebitPasses = passTally([
    passRow({ id: 'legacy-inc', ...old, allocationBatchPasses: [onePass('5.0000')] }),
    passRow({ id: 'legacy-inc-2', ...old, allocationBatchAmount: 20, allocationBatchPasses: [onePass('5.0000'), onePass('5.0000')] }),
    passRow({ id: 'over', ...old, allocationBatchPasses: [onePass('60.0000')] }),
    passRow({ id: 'empty', ...old, allocationBatchPasses: [] }),
    passRow({ id: 'new-short', allocationBatchPasses: [onePass('5.0000')] }),
  ])
  const found = evaluateAccountingInvariantRows(rows).filter((f) => f.code === PASSES_CODE)
  assert.equal(found.filter((f) => f.severity === 'info').length, 0, 'no aggregate hides a short history')
  assert.deepEqual(found.filter((f) => f.severity === 'warning').map((f) => f.orderId), ['legacy-inc', 'legacy-inc-2'])
  const warn = found.find((f) => f.orderId === 'legacy-inc')!.details as { reason: string; shortfall: number; possibleLegacyPortion: boolean }
  assert.equal(warn.reason, 'short_of_amount')
  assert.equal(warn.shortfall, 50)
  assert.equal(warn.possibleLegacyPortion, true)
  assert.deepEqual(found.filter((f) => f.severity === 'critical').map((f) => f.orderId), ['over', 'empty', 'new-short'])
  const fresh = found.find((f) => f.orderId === 'new-short')!.details as { reason: string; possibleLegacyPortion: boolean }
  assert.equal(fresh.reason, 'short_of_amount')
  assert.equal(fresh.possibleLegacyPortion, false)
})

test('allocation passes invariant: a null staging date is not filled in from createdAt: an old order is its own finding, not pre-migration, and does not claim a bypass', () => {
  const rows = cleanRows()
  const created = new Date('2026-05-01T00:00:00.000Z')
  rows.allocationDebitPasses = passTally([
    passRow({ id: 'old-no-stamp', createdAt: created, inventoryAllocatedDate: null }),
    passRow({ id: 'new-no-stamp', inventoryAllocatedDate: null }),
    passRow({ id: 'old-order-staged-later', createdAt: created }),
    passRow({ id: 'old-no-stamp-illegible', createdAt: created, inventoryAllocatedDate: null, allocationBatchPasses: 'junk' }),
  ])
  const found = evaluateAccountingInvariantRows(rows).filter((f) => f.code === PASSES_CODE)
  assert.deepEqual(found.map((f) => f.orderId), ['old-no-stamp', 'new-no-stamp', 'old-order-staged-later', 'old-no-stamp-illegible'])
  assert.ok(found.every((f) => f.severity === 'critical'))
  const population = (f: (typeof found)[number]) => (f.details as { population: string }).population
  assert.equal(population(found[0]), 'no_history_staging_time_unknown')
  assert.match(found[0].message, /cannot be established/)
  assert.doesNotMatch(found[0].message, /something wrote the amount/)
  for (const bypass of found.slice(1)) {
    assert.equal(population(bypass), 'post_migration_bypassed_writer', bypass.orderId)
    assert.match(bypass.message, /something wrote the amount without going through the single A2 writer/, bypass.orderId)
  }
})

test('allocation passes invariant: a possible legacy shortfall does not assert a bypass; a shortfall that cannot be legacy still does', () => {
  const rows = cleanRows()
  rows.allocationDebitPasses = passTally([
    passRow({ id: 'legacy-inc', createdAt: new Date('2026-05-01T00:00:00.000Z'), allocationBatchPasses: [onePass('5.0000')] }),
    passRow({ id: 'new-short', allocationBatchPasses: [onePass('5.0000')] }),
  ])
  const [legacy, fresh] = evaluateAccountingInvariantRows(rows).filter((f) => f.code === PASSES_CODE)
  assert.doesNotMatch(legacy.message, /something wrote the amount/)
  assert.match(legacy.message, /may be a debit recorded before the pass history existed/)
  assert.match(legacy.message, /bypassed the single A2 writer/, 'the other explanation is still named')
  assert.equal(fresh.severity, 'critical')
  assert.match(fresh.message, /something wrote the amount without going through the single A2 writer/)
})

test('a refund made before the deferral owes no reversal, unless booked goods came back with it', () => {
  const codes = (change: (rows: ReturnType<typeof cleanRows>) => void) => {
    const rows = cleanRows()
    const order = rows.salesOrders[0]
    order.revenueDeferredDate = '2026-05-10T12:00:00Z'
    order.refunds = [{
      id: 'refund-netted', creditNoteNumber: 'CN-NET', accountingCreditNoteId: 'x', totalBase: 25, totalsBasis: 'NET',
      refundedAt: '2026-05-09T12:00:00Z', accountingRetryRequired: false, accountingWarning: null, accountingRetrySyncs: null,
    }]
    change(rows)
    return evaluateAccountingInvariantRows(rows).map((finding) => finding.code).filter((code) => code === 'refund_missing_reversal_sync')
  }
  const warned = ['refund_missing_reversal_sync']
  const costed = (rows: ReturnType<typeof cleanRows>) => { rows.salesOrders[0].shipments[0].cogsRelievedFromInventoryAt = '2026-05-08T12:00:00Z' }
  const shipmentId = cleanRows().salesOrders[0].shipments[0].id
  assert.deepEqual(codes(() => {}), [])
  assert.deepEqual(codes((rows) => { rows.salesOrders[0].refunds[0].refundedAt = '2026-05-11T12:00:00Z' }), warned, 'after the deferral')
  assert.deepEqual(codes((rows) => { rows.salesOrders[0].refunds[0].totalsBasis = null }), warned, 'gross totals')
  assert.deepEqual(codes(costed), [], 'money only')
  assert.deepEqual(codes((rows) => { costed(rows); Object.assign(rows.salesOrders[0].refunds[0], { returnShipmentQty: [{ shipmentId, qty: 1 }] }) }), warned, 'booked goods came back')
  assert.deepEqual(codes((rows) => { costed(rows); Object.assign(rows.salesOrders[0].refunds[0], { returnShipmentQty: [{ shipmentId: 'another', qty: 1 }] }) }), [], 'the units that came back were not booked')
  assert.deepEqual(codes((rows) => { costed(rows); Object.assign(rows.salesOrders[0].refunds[0], { returnWarehouseId: 'wh' }) }), warned, 'a return with no record of its source')
})
